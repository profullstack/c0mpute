//! An operator's own vLLM: `[inference] url` (written with `/v1`, as OpenAI
//! clients take it), its API key from a file, and Qwen3 thinking off.

use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use c0mpute_core::config::InferenceConfig;
use c0mpute_core::inference;
use serde_json::{Value, json};

const MODEL: &str = "Qwen3.6-35B-A3B";

fn allowed(h: &HeaderMap) -> bool {
    h.get("authorization").and_then(|v| v.to_str().ok()) == Some("Bearer sk-local")
}

/// Answers as vLLM does: 401 without the key, and no content when a thinking
/// model was not told to stop.
async fn fake_vllm() -> String {
    let app = Router::new()
        .route(
            "/v1/models",
            get(|h: HeaderMap| async move {
                if !allowed(&h) {
                    return (StatusCode::UNAUTHORIZED, Json(json!({"error": "Unauthorized"})));
                }
                (StatusCode::OK, Json(json!({"object": "list", "data": [{"id": MODEL, "owned_by": "vllm", "root": "Qwen/Qwen3.6-35B-A3B"}]})))
            }),
        )
        .route(
            "/v1/chat/completions",
            post(|h: HeaderMap, Json(b): Json<Value>| async move {
                if !allowed(&h) {
                    return (StatusCode::UNAUTHORIZED, Json(json!({"error": "Unauthorized"})));
                }
                let content = if b["chat_template_kwargs"]["enable_thinking"] == json!(false) { json!("pong") } else { Value::Null };
                (StatusCode::OK, Json(json!({"choices": [{"message": {"role": "assistant", "content": content}, "finish_reason": "stop"}]})))
            }),
        );
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    format!("http://{addr}")
}

#[tokio::test]
async fn an_operators_vllm_is_served_with_its_key_and_without_thinking() {
    let base = fake_vllm().await;
    let dir = tempfile::tempdir().unwrap();
    let key = dir.path().join("vllm.key");
    std::fs::write(&key, "sk-local\n").unwrap();

    let no_key = InferenceConfig { url: Some(format!("{base}/v1")), ..Default::default() };
    inference::install_from(&no_key);
    assert_eq!(inference::runtime_url().as_deref(), Some(base.as_str()), "/v1 is stripped");
    assert!(inference::list_models(&base).await.is_err(), "the key is needed");

    inference::install_from(&InferenceConfig { api_key_file: Some(key), max_concurrent: Some(1), ..no_key });
    let ready = inference::list_models(&base).await.unwrap();
    assert_eq!(ready, vec![MODEL.to_string()]);
    let spec = json!({"v": 1, "model": MODEL, "messages": [{"role": "user", "content": "ping"}]});
    let out = inference::execute(&base, &spec, &ready).await;
    assert_eq!(out["text"], "pong", "{out}");

    // The key goes to the operator's address only.
    let other = fake_vllm().await;
    assert!(inference::list_models(&other).await.is_err());
}
