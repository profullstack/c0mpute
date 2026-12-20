//! HTTP to an app, from any gateway, over libp2p.
//!
//! A gateway that is not the app's primary wraps the request in an
//! [`HttpReq`] and sends it to the primary over the `apps.http` RPC (which
//! dials through NAT the same way chunk fetches do). The primary forwards it
//! to its container on loopback and returns an [`HttpResp`]. Bodies are
//! buffered and capped: this carries APIs, form posts and pages, not uploads
//! of gigabytes. WebSockets, server-sent events and other long-lived
//! responses go over a libp2p stream instead ([`super::stream`]), where the
//! holder and the gateway both support it.

use std::time::Duration;

use anyhow::{Result, bail};
use axum::body::Body;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

/// Largest request body carried to an app (libp2p's request cap is 1 MiB,
/// and the JSON envelope base64s the body).
pub const MAX_REQUEST_BODY: usize = 700 * 1024;
/// Largest response body carried back (the RPC response cap is 8 MiB).
pub const MAX_RESPONSE_BODY: usize = 5 * 1024 * 1024;
/// How long the primary waits on its container.
pub const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HttpReq {
    pub app_id: String,
    pub method: String,
    /// Path and query as the app should see them (`/v1/items?x=1`).
    pub path: String,
    pub headers: Vec<(String, String)>,
    #[serde(with = "serde_bytes_b64")]
    pub body: Vec<u8>,
    /// Epoch fence for a stateful app: the highest primary epoch the gateway
    /// knows. A holder at a lower epoch answers not-serving instead of
    /// running the request, so a gateway that tries more than one holder
    /// never writes to a primary that has been superseded. 0 (the default,
    /// and what an older gateway sends) fences nothing.
    #[serde(default)]
    pub min_epoch: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HttpResp {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    #[serde(with = "serde_bytes_b64")]
    pub body: Vec<u8>,
}

mod serde_bytes_b64 {
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(v: &[u8], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&STANDARD.encode(v))
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
        let s = String::deserialize(d)?;
        STANDARD.decode(s).map_err(serde::de::Error::custom)
    }
}

/// Set by a holder on its own 503 when it does not run the app (the request
/// never reached a container), so a gateway round-robining over holders
/// tries the next one. Dropped from container responses (an app cannot ask
/// for its requests to be repeated elsewhere) and from what visitors see.
pub const NOT_SERVING: &str = "x-c0mpute-not-serving";

/// The holder answered that it does not run the app.
pub fn not_serving(r: &HttpResp) -> bool {
    r.status == 503 && r.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case(NOT_SERVING))
}

/// Cookie a gateway sets to keep a visitor on the holder that served them
/// (sticky sessions): a stateless app may still keep sessions in memory.
/// Its value is the holder's peer id, which is public; a visitor who edits
/// it can only pick another holder that is serving the app.
pub const AFFINITY_COOKIE: &str = "c0mpute_app_aff";

fn header<'a>(req: &'a HttpReq, name: &str) -> impl Iterator<Item = &'a str> {
    req.headers
        .iter()
        .filter(move |(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

/// The value of cookie `name` on the request.
pub fn cookie(req: &HttpReq, name: &str) -> Option<String> {
    header(req, "cookie")
        .flat_map(|v| v.split(';'))
        .filter_map(|kv| kv.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v.trim().to_string())
}

/// Remove cookie `name` from the request (the app never sees ours).
pub fn strip_cookie(req: &mut HttpReq, name: &str) {
    for (k, v) in req.headers.iter_mut() {
        if k.eq_ignore_ascii_case("cookie") {
            *v = v
                .split(';')
                .map(str::trim)
                .filter(|kv| kv.split_once('=').map(|(k, _)| k) != Some(name) && !kv.is_empty())
                .collect::<Vec<_>>()
                .join("; ");
        }
    }
    req.headers
        .retain(|(k, v)| !(k.eq_ignore_ascii_case("cookie") && v.is_empty()));
}

/// The visitor's address as the gateway saw it (the first
/// `X-Forwarded-For` hop, which [`wrap`] sets), else empty.
pub fn client_key(req: &HttpReq) -> String {
    header(req, "x-forwarded-for")
        .next()
        .and_then(|v| v.split(',').next())
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

/// `Set-Cookie` pinning a visitor to `peer`, scoped to the app's path
/// (`X-Forwarded-Prefix`, or `/` on its own domain).
pub fn affinity_set_cookie(req: &HttpReq, peer: &str) -> String {
    let path = header(req, "x-forwarded-prefix")
        .next()
        .map(|p| format!("{}/", p.trim_end_matches('/')))
        .unwrap_or_else(|| "/".into());
    let secure = header(req, "x-forwarded-proto").next() == Some("https");
    format!(
        "{AFFINITY_COOKIE}={peer}; Path={path}; Max-Age=86400; HttpOnly; SameSite=Lax{}",
        if secure { "; Secure" } else { "" }
    )
}

/// Methods a gateway may send to another holder after a failed attempt,
/// which may still have reached the app (RFC 9110 idempotent methods).
pub fn idempotent(method: &str) -> bool {
    matches!(
        method.to_ascii_uppercase().as_str(),
        "GET" | "HEAD" | "OPTIONS" | "PUT" | "DELETE" | "TRACE"
    )
}

/// Hop-by-hop and spoofable headers that never cross the proxy.
pub(crate) fn dropped(name: &str) -> bool {
    matches!(
        name,
        NOT_SERVING
            | "connection"
            | "keep-alive"
            | "proxy-connection"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "host"
            | "content-length"
            | "x-forwarded-for"
            | "x-forwarded-host"
            | "x-forwarded-proto"
            | "x-real-ip"
            | "forwarded"
    )
}

/// Build the envelope a gateway sends. `client_ip` is what the gateway saw.
pub fn wrap(
    app_id: &str,
    method: &Method,
    path: &str,
    headers: &HeaderMap,
    body: Vec<u8>,
    host: Option<&str>,
    proto: &str,
    client_ip: Option<&str>,
) -> Result<HttpReq> {
    if body.len() > MAX_REQUEST_BODY {
        bail!("request body over {MAX_REQUEST_BODY} bytes");
    }
    let mut h: Vec<(String, String)> = headers
        .iter()
        .filter(|(k, _)| !dropped(k.as_str()))
        .filter_map(|(k, v)| {
            v.to_str()
                .ok()
                .map(|v| (k.as_str().to_string(), v.to_string()))
        })
        .take(100)
        .collect();
    if let Some(ip) = client_ip {
        h.push(("x-forwarded-for".into(), ip.to_string()));
    }
    if let Some(host) = host {
        h.push(("x-forwarded-host".into(), host.to_string()));
    }
    h.push(("x-forwarded-proto".into(), proto.to_string()));
    Ok(HttpReq {
        app_id: app_id.to_string(),
        method: method.as_str().to_string(),
        path: if path.starts_with('/') {
            path.to_string()
        } else {
            format!("/{path}")
        },
        headers: h,
        body,
        min_epoch: 0,
    })
}

/// Primary side: send the envelope to the container on loopback.
pub async fn forward_local(host_port: u16, req: &HttpReq) -> HttpResp {
    match forward_inner(host_port, req).await {
        Ok(r) => r,
        Err(e) => {
            // Never expose loopback ports, query parameters or transport
            // errors to visitors. Only replay a failed read on another host.
            let read = matches!(req.method.as_str(), "GET" | "HEAD");
            tracing::debug!(app = %req.app_id, port = host_port,
                connect = e.downcast_ref::<reqwest::Error>().is_some_and(|e| e.is_connect()),
                "apps: upstream failed");
            if read {
                super::not_serving("app temporarily unavailable")
            } else {
                HttpResp {
                    status: 502,
                    headers: vec![("content-type".into(), "text/plain; charset=utf-8".into())],
                    body: b"app temporarily unavailable".to_vec(),
                }
            }
        }
    }
}

async fn forward_inner(host_port: u16, req: &HttpReq) -> Result<HttpResp> {
    if !req.path.starts_with('/') || req.path.contains(['\r', '\n']) {
        bail!("bad path");
    }
    let method = Method::from_bytes(req.method.as_bytes())?;
    let client = reqwest::Client::builder()
        .timeout(UPSTREAM_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let mut rb = client.request(method, format!("http://127.0.0.1:{host_port}{}", req.path));
    for (k, v) in &req.headers {
        if !dropped(k) || k.starts_with("x-forwarded-") {
            rb = rb.header(k.as_str(), v.as_str());
        }
    }
    let res = rb.body(req.body.clone()).send().await?;
    let status = res.status().as_u16();
    let headers: Vec<(String, String)> = res
        .headers()
        .iter()
        .filter(|(k, _)| !dropped(k.as_str()))
        .filter_map(|(k, v)| {
            v.to_str()
                .ok()
                .map(|v| (k.as_str().to_string(), v.to_string()))
        })
        .collect();
    let mut body = Vec::new();
    let mut res = res;
    while let Some(chunk) = res.chunk().await? {
        if body.len() + chunk.len() > MAX_RESPONSE_BODY {
            bail!("response over {MAX_RESPONSE_BODY} bytes");
        }
        body.extend_from_slice(&chunk);
    }
    Ok(HttpResp {
        status,
        headers,
        body,
    })
}

/// Turn the envelope back into an axum response at the gateway.
pub fn into_response(r: HttpResp) -> Response {
    let mut resp = Response::new(Body::from(r.body));
    *resp.status_mut() = StatusCode::from_u16(r.status).unwrap_or(StatusCode::BAD_GATEWAY);
    let h = resp.headers_mut();
    for (k, v) in r.headers {
        if dropped(&k) {
            continue;
        }
        if let (Ok(k), Ok(v)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(&v),
        ) {
            h.append(k, v);
        }
    }
    h.insert("x-served-by", HeaderValue::from_static("c0mpute-apps"));
    resp
}

pub fn unavailable(msg: &str) -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [
            ("retry-after", "10"),
            ("content-type", "text/plain; charset=utf-8"),
        ],
        msg.to_string(),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn not_serving_marker_is_ours_alone() {
        let ours = HttpResp {
            status: 503,
            headers: vec![(NOT_SERVING.into(), "1".into())],
            body: vec![],
        };
        assert!(not_serving(&ours));
        let app_503 = HttpResp {
            status: 503,
            headers: vec![],
            body: vec![],
        };
        assert!(!not_serving(&app_503), "an app's own 503 is its answer");
        // Never shown to a visitor, and an app cannot set it: container
        // headers pass the same filter.
        assert!(dropped(NOT_SERVING));
        let resp = into_response(ours);
        assert!(resp.headers().get(NOT_SERVING).is_none());
    }

    #[test]
    fn affinity_cookie_is_read_stripped_and_scoped() {
        let mut req = HttpReq {
            app_id: "a".into(),
            method: "GET".into(),
            path: "/".into(),
            headers: vec![
                ("cookie".into(), format!("sid=1; {AFFINITY_COOKIE}=12D3peer; theme=dark")),
                ("x-forwarded-for".into(), "203.0.113.9, 10.0.0.1".into()),
                ("x-forwarded-proto".into(), "https".into()),
                ("x-forwarded-prefix".into(), "/a/abc".into()),
            ],
            body: vec![],
            min_epoch: 0,
        };
        assert_eq!(cookie(&req, AFFINITY_COOKIE).as_deref(), Some("12D3peer"));
        assert_eq!(cookie(&req, "sid").as_deref(), Some("1"));
        assert_eq!(client_key(&req), "203.0.113.9");
        let sc = affinity_set_cookie(&req, "12D3other");
        assert!(sc.starts_with(&format!("{AFFINITY_COOKIE}=12D3other; Path=/a/abc/;")), "{sc}");
        assert!(sc.ends_with("; Secure"));
        strip_cookie(&mut req, AFFINITY_COOKIE);
        assert_eq!(cookie(&req, AFFINITY_COOKIE), None);
        assert_eq!(cookie(&req, "theme").as_deref(), Some("dark"), "the app's cookies stay");
        // Only ours: the header goes.
        let mut only = req.clone();
        only.headers = vec![("cookie".into(), format!("{AFFINITY_COOKIE}=x"))];
        strip_cookie(&mut only, AFFINITY_COOKIE);
        assert!(only.headers.is_empty());
    }

    #[test]
    fn only_idempotent_methods_are_retried_elsewhere() {
        for m in ["GET", "head", "OPTIONS", "PUT", "DELETE"] {
            assert!(idempotent(m), "{m}");
        }
        for m in ["POST", "PATCH", "CONNECT"] {
            assert!(!idempotent(m), "{m}");
        }
    }

    #[test]
    fn wrap_strips_hop_by_hop_and_spoofed_forwarding() {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", "6.6.6.6".parse().unwrap());
        h.insert("connection", "upgrade".parse().unwrap());
        h.insert("authorization", "Bearer t".parse().unwrap());
        h.insert("host", "evil".parse().unwrap());
        let r = wrap(
            "a",
            &Method::POST,
            "v1/x?y=1",
            &h,
            b"{}".to_vec(),
            Some("api.example"),
            "https",
            Some("1.2.3.4"),
        )
        .unwrap();
        assert_eq!(r.path, "/v1/x?y=1");
        let get = |k: &str| {
            r.headers
                .iter()
                .filter(|(n, _)| n == k)
                .map(|(_, v)| v.as_str())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            get("x-forwarded-for"),
            vec!["1.2.3.4"],
            "the client's own header is replaced"
        );
        assert!(get("connection").is_empty() && get("host").is_empty());
        assert_eq!(get("authorization"), vec!["Bearer t"]);
        assert_eq!(get("x-forwarded-host"), vec!["api.example"]);
        let json = serde_json::to_vec(&r).unwrap();
        let back: HttpReq = serde_json::from_slice(&json).unwrap();
        assert_eq!(back.body, b"{}");
        assert!(
            wrap(
                "a",
                &Method::POST,
                "/",
                &h,
                vec![0; MAX_REQUEST_BODY + 1],
                None,
                "http",
                None
            )
            .is_err()
        );
    }

    #[tokio::test]
    async fn forwards_to_a_loopback_server() {
        let app = axum::Router::new().route(
            "/echo",
            axum::routing::post(|headers: HeaderMap, body: String| async move {
                let fwd = headers
                    .get("x-forwarded-for")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                (
                    StatusCode::CREATED,
                    [("x-app", "yes")],
                    format!("{fwd}|{body}"),
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let req = wrap(
            "a",
            &Method::POST,
            "/echo",
            &HeaderMap::new(),
            b"hi".to_vec(),
            None,
            "http",
            Some("9.9.9.9"),
        )
        .unwrap();
        let r = forward_local(port, &req).await;
        assert_eq!(r.status, 201);
        assert_eq!(r.body, b"9.9.9.9|hi");
        assert!(r.headers.iter().any(|(k, v)| k == "x-app" && v == "yes"));
        let dead = forward_local(1, &req).await;
        assert_eq!(dead.status, 502);
        assert!(!not_serving(&dead));
        assert!(!String::from_utf8_lossy(&dead.body).contains("127.0.0.1"));
        let mut read = req;
        read.method = "GET".into();
        let dead = forward_local(1, &read).await;
        assert!(not_serving(&dead));
        assert!(!String::from_utf8_lossy(&dead.body).contains("127.0.0.1"));
    }
}
