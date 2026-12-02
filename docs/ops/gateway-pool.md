# One hostname, several gateways (round robin)

`gateway.c0mpute.com` serves hosted sites from a pool of three c0mpute gateways
instead of one, round robin, so a gateway restarting (a worker takes 25 s to
160 s to bind `:7777` again after an auto-upgrade or a watchdog restart) or
failing no longer takes every site down.

Any gateway can serve any site: it reads the signed record, fetches the chunks
from the site's holders and checks every byte against its blake3. So the pool
does not need to know which nodes hold which site.

## The pool (dev2 nginx, 2026-12-02)

```nginx
upstream c0mpute_site_gateways {
    zone c0mpute_site_gateways 64k;   # one rotation across all nginx workers
    server 127.0.0.1:7777       max_fails=2 fail_timeout=20s;  # dev2
    server 100.115.66.111:7777  max_fails=2 fail_timeout=20s;  # vienna (tailnet)
    server 100.116.140.122:7777 max_fails=2 fail_timeout=20s;  # vienna2 (tailnet)
    keepalive 32;
}

# inside the gateway.c0mpute.com TLS server, before `location /`
location ~ ^/(s|p|hosting/v1)/ {
    limit_except GET HEAD { deny all; }
    proxy_pass http://c0mpute_site_gateways;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    proxy_connect_timeout 5s;
    proxy_read_timeout 300s;
    proxy_buffering off;
    proxy_next_upstream error timeout http_502 http_503 http_504;
    proxy_next_upstream_tries 3;
    proxy_next_upstream_timeout 30s;
    add_header X-C0mpute-Gateway $upstream_addr always;
}
```

- **`zone` is required.** Without shared state each nginx worker keeps its own
  rotation, and since most requests open a new connection on a different
  worker, nearly every one went to the first server (8 of 9 in testing).
- **Only read routes are pooled.** `/s/`, `/p/` and `/hosting/v1/` are GET-only
  on the gateway. Storage writes, repo pushes, sealed storage uploads and the
  desktop/browser websockets keep their fixed upstreams.
- `X-C0mpute-Gateway` shows which gateway answered:
  `curl -sI https://gateway.c0mpute.com/s/<site>/ | grep -i x-c0mpute-gateway`.
  A value with a comma (`a, b`) means `a` failed and `b` answered.

## What every gateway in the pool must share

A visitor must get the same answer whichever gateway they land on.

1. **The same `[moderation]` policy** (DIP-0036). dev2 and vienna refused
   malware, phishing and cryptominer pages flagged by the ThreatCrush labeler;
   vienna2 had no policy and would have served them to a third of visitors. It
   now carries the same query-only block.
2. **`trusted_proxies` naming the pool's nginx** on every gateway with
   `[threatcrush] enabled = true`. The default list covers loopback and RFC 1918
   but not the tailnet (100.64.0.0/10), so vienna logged dev2's tailnet address
   as the client of every request, and ThreatCrush would ban the proxy itself.
   vienna has `"100.79.224.95/32"` (dev2's tailnet address) added.
3. **The same version and `sandbox_shared_sites`** (default `true`). Check the
   page bytes and headers match before adding a gateway:

   ```sh
   for u in http://127.0.0.1:7777 http://100.115.66.111:7777 http://100.116.140.122:7777; do
     curl -s -D - -o /dev/null -H 'Host: gateway.c0mpute.com' $u/s/<site>/ | sort
   done
   ```

Edit the config the worker actually reads: vienna's worker runs as `anthony`
with `XDG_CONFIG_HOME=/mnt/vdb/.config`, so its config is
`/mnt/vdb/.config/c0mpute/config.toml`, not `/root/.config/c0mpute/config.toml`
(`systemctl cat c0mpute-worker` shows which).

## Checked

- 12 requests split 4/4/4 over the three gateways.
- 200 requests during a vienna worker restart and 150 during a vienna2 restart:
  every one answered 200, the failed tries moved to the next gateway.

Hosted apps round-robin inside c0mpute instead (a stateless app runs on every
holder and gateways rotate over them; see [apps](../apps.md)), since every
gateway forwards to the holders itself.
