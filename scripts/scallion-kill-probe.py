#!/usr/bin/env python3
"""Download through a SOCKS5 proxy and record when bytes arrived.

Part of scripts/scallion-multihost-test.sh (issue #386). The kill tests
used to time `curl --limit-rate`: curl read at its own pace, megabytes
waited in socket buffers on the client host, and curl only reported the
failure after it had read them all. That number said how much data had
arrived before the kill, not how fast the client noticed the dead hop.

This probe separates the two things the harness wants to know:

- `last_byte`: when the last byte arrived on the application's connection.
  The probe reads as fast as the proxy delivers and never rate-limits, so
  nothing waits in a buffer between the proxy and the probe, and this is
  when the SOCKS client last had data for the application.
- `end`: when the application saw the connection end (end of stream or an
  error), which is when it can tell the transfer failed.

Bytes are counted and timed on the raw connection to the proxy, below TLS,
so an HTTPS download is timed as exactly as an HTTP one.

The proxy is given the hostname (SOCKS5 address type 3). The probe never
resolves the destination itself: no DNS query leaves this process.

While it runs it rewrites `--status` (JSON) a few times a second, so the
caller can wait for the transfer to be under way before it kills a relay.
The final status has `"done": true`. Times are Unix seconds from this
host's clock.

    scallion-kill-probe.py --socks 127.0.0.1:29320 --url https://host/big \
        --status probe.json [--timeout 120]

`scallion-kill-probe.py --self-test` checks the probe itself against a fake
proxy on loopback (no network).

Exit status: 0 the body arrived complete, 1 it did not (the outcome the
kill tests expect), 2 the request could not be made at all.

Standard library only.
"""

from __future__ import annotations

import argparse
import json
import os
import socket
import ssl
import sys
import time
from urllib.parse import urlsplit

STATUS_EVERY = 0.2  # seconds between status rewrites


class Probe:
    def __init__(self, status_path: str):
        self.status_path = status_path
        self.state = {
            "done": False,
            "started": time.time(),
            "connected": None,     # SOCKS reply received
            "first_byte": None,    # first raw byte of the response
            "last_byte": None,     # latest raw byte of the response
            "raw_bytes": 0,        # bytes read from the proxy after the SOCKS reply
            "body_bytes": 0,       # response body bytes (after TLS and headers)
            "content_length": None,
            "http_status": None,
            "end": None,           # when the connection ended or the probe gave up
            "outcome": "running",  # complete | eof | error | timeout | refused
            "detail": "",
        }
        self._written = 0.0

    def write(self, force: bool = False) -> None:
        now = time.time()
        if not force and now - self._written < STATUS_EVERY:
            return
        self._written = now
        tmp = f"{self.status_path}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.state, f)
        os.replace(tmp, self.status_path)

    def finish(self, outcome: str, detail: str = "") -> None:
        self.state.update(done=True, end=time.time(), outcome=outcome, detail=detail[:300])
        self.write(force=True)


def recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("the proxy closed the connection during the SOCKS handshake")
        buf += chunk
    return buf


def socks5_connect(proxy: tuple[str, int], host: str, port: int, timeout: float) -> socket.socket:
    """CONNECT to host:port by name. Raises OSError with the reply code on refusal."""
    name = host.encode("ascii")
    if not 0 < len(name) < 256:
        raise ValueError("host name too long for SOCKS5")
    sock = socket.create_connection(proxy, timeout=timeout)
    sock.sendall(b"\x05\x01\x00")
    if recv_exact(sock, 2) != b"\x05\x00":
        raise OSError("the proxy refused the no-authentication method")
    sock.sendall(b"\x05\x01\x00\x03" + bytes([len(name)]) + name + port.to_bytes(2, "big"))
    reply = recv_exact(sock, 4)
    if reply[1] != 0:
        raise OSError(f"SOCKS5 reply {reply[1]}")
    alen = {1: 4, 4: 16}.get(reply[3])
    if alen is None:
        alen = recv_exact(sock, 1)[0]
    recv_exact(sock, alen + 2)
    return sock


class Transport:
    """The connection to the proxy, timing every raw read; TLS on top if asked."""

    def __init__(self, sock: socket.socket, probe: Probe, tls_host: str | None):
        self.sock = sock
        self.probe = probe
        self.tls = None
        if tls_host is not None:
            ctx = ssl.create_default_context()
            self.incoming = ssl.MemoryBIO()
            self.outgoing = ssl.MemoryBIO()
            self.tls = ctx.wrap_bio(self.incoming, self.outgoing, server_hostname=tls_host)

    def _raw_recv(self) -> bytes:
        data = self.sock.recv(65536)
        if data:
            now = time.time()
            st = self.probe.state
            st["raw_bytes"] += len(data)
            st["last_byte"] = now
            if st["first_byte"] is None:
                st["first_byte"] = now
        return data

    def _flush(self) -> None:
        if self.tls is not None:
            out = self.outgoing.read()
            if out:
                self.sock.sendall(out)

    def handshake(self) -> None:
        if self.tls is None:
            return
        while True:
            try:
                self.tls.do_handshake()
                self._flush()
                return
            except ssl.SSLWantReadError:
                self._flush()
                data = self._raw_recv()
                if not data:
                    raise ConnectionError("connection ended during the TLS handshake")
                self.incoming.write(data)

    def send(self, data: bytes) -> None:
        if self.tls is None:
            self.sock.sendall(data)
        else:
            self.tls.write(data)
            self._flush()

    def recv(self) -> bytes:
        """Decrypted bytes; b"" when the connection ended."""
        if self.tls is None:
            return self._raw_recv()
        while True:
            try:
                return self.tls.read(65536)
            except ssl.SSLWantReadError:
                data = self._raw_recv()
                if not data:
                    return b""
                self.incoming.write(data)
            except ssl.SSLZeroReturnError:
                return b""


def run(args: argparse.Namespace) -> int:
    probe = Probe(args.status)
    probe.write(force=True)
    url = urlsplit(args.url)
    if url.scheme not in ("http", "https") or not url.hostname:
        probe.finish("error", "the URL must be http or https")
        return 2
    port = url.port or (443 if url.scheme == "https" else 80)
    phost, _, pport = args.socks.rpartition(":")
    deadline = time.time() + args.timeout
    try:
        sock = socks5_connect((phost, int(pport)), url.hostname, port, min(args.timeout, 60))
    except (OSError, ValueError) as e:
        probe.finish("refused", str(e))
        return 2
    probe.state["connected"] = time.time()
    try:
        transport = Transport(sock, probe, url.hostname if url.scheme == "https" else None)
        sock.settimeout(max(1.0, deadline - time.time()))
        transport.handshake()
        path = url.path or "/"
        if url.query:
            path += "?" + url.query
        transport.send(
            f"GET {path} HTTP/1.1\r\nHost: {url.netloc}\r\nUser-Agent: scallion-kill-probe\r\n"
            "Accept: */*\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n".encode("ascii")
        )
        head = b""
        while b"\r\n\r\n" not in head:
            sock.settimeout(max(0.1, deadline - time.time()))
            chunk = transport.recv()
            if not chunk:
                probe.finish("eof", "connection ended before the response headers")
                return 1
            head += chunk
            if len(head) > 1 << 20:
                probe.finish("error", "response headers too large")
                return 2
            probe.write()
        raw_head, _, body = head.partition(b"\r\n\r\n")
        lines = raw_head.decode("latin-1").split("\r\n")
        st = probe.state
        parts = lines[0].split()
        st["http_status"] = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else None
        for line in lines[1:]:
            k, _, v = line.partition(":")
            if k.strip().lower() == "content-length" and v.strip().isdigit():
                st["content_length"] = int(v.strip())
        st["body_bytes"] = len(body)
        want = st["content_length"]
        while want is None or st["body_bytes"] < want:
            left = deadline - time.time()
            if left <= 0:
                probe.finish("timeout", f"gave up after {args.timeout} s")
                return 1
            sock.settimeout(left)
            chunk = transport.recv()
            if not chunk:
                if want is None:
                    probe.finish("complete", "end of stream (no Content-Length to check against)")
                    return 0
                probe.finish("eof", f"connection ended at {st['body_bytes']} of {want} body bytes")
                return 1
            st["body_bytes"] += len(chunk)
            probe.write()
        probe.finish("complete", f"{st['body_bytes']} body bytes")
        return 0
    except socket.timeout:
        probe.finish("timeout", f"gave up after {args.timeout} s")
        return 1
    except (OSError, ssl.SSLError) as e:
        probe.finish("error", f"{type(e).__name__}: {e}")
        return 1
    finally:
        try:
            sock.close()
        except OSError:
            pass


def self_test() -> int:
    """Check the probe against a fake proxy on loopback. No network is used.

    The fake proxy answers the SOCKS5 request, sends the response headers
    and part of the body, waits, then closes (or sends the rest). The probe
    must report the last byte and the end of the connection as two separate
    times, the pause apart, and tell a complete body from a cut one.
    """
    import tempfile
    import threading

    pause = 0.6

    def fake_proxy(listener: socket.socket, total: int, send: int, finish: bool) -> None:
        conn, _ = listener.accept()
        with conn:
            conn.recv(3)
            conn.sendall(b"\x05\x00")
            head = recv_exact(conn, 5)
            recv_exact(conn, head[4] + 2)
            conn.sendall(b"\x05\x00\x00\x01" + bytes(6))
            request = b""
            while b"\r\n\r\n" not in request:
                request += conn.recv(4096)
            conn.sendall(f"HTTP/1.1 200 OK\r\nContent-Length: {total}\r\n\r\n".encode() + b"x" * send)
            time.sleep(pause)
            if finish:
                conn.sendall(b"y" * (total - send))

    failures = []
    with tempfile.TemporaryDirectory() as tmp:
        for name, total, send, want_rc, want_outcome in [
            ("cut", 10_000, 2_500, 1, "eof"),
            ("complete", 4_000, 1_000, 0, "complete"),
        ]:
            listener = socket.socket()
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            t = threading.Thread(target=fake_proxy, args=(listener, total, send, name == "complete"), daemon=True)
            t.start()
            status = os.path.join(tmp, f"{name}.json")
            ns = argparse.Namespace(
                socks=f"127.0.0.1:{listener.getsockname()[1]}",
                url="http://probe-self-test.invalid/body",
                status=status,
                timeout=10.0,
            )
            rc = run(ns)
            t.join(5)
            listener.close()
            with open(status, encoding="utf-8") as f:
                st = json.load(f)
            gap = st["end"] - st["last_byte"]
            ok = rc == want_rc and st["outcome"] == want_outcome and st["done"] and st["content_length"] == total
            if name == "cut":
                # The last byte came before the pause, the end after it.
                ok = ok and st["body_bytes"] == send and pause * 0.8 <= gap <= pause + 2.0
            else:
                ok = ok and st["body_bytes"] == total and gap < pause * 0.8
            print(f"{'ok  ' if ok else 'FAIL'} {name}: rc={rc} outcome={st['outcome']} "
                  f"body={st['body_bytes']}/{total} end-last_byte={gap:.3f}s")
            if not ok:
                failures.append(name)
    return 1 if failures else 0


def main() -> int:
    if sys.argv[1:] == ["--self-test"]:
        return self_test()
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--socks", required=True, help="SOCKS5 proxy, host:port")
    ap.add_argument("--url", required=True, help="http or https URL to download")
    ap.add_argument("--status", required=True, help="file to keep the JSON status in")
    ap.add_argument("--timeout", type=float, default=120.0, help="give up after this many seconds")
    return run(ap.parse_args())


if __name__ == "__main__":
    sys.exit(main())
