#!/usr/bin/env python3
"""Byte forwarder for scripts/scallion-multihost-test.sh (issue #386).

The netem test puts a Scallion client in one network namespace and a relay
gateway in a second, joined by a dedicated veth that `tc netem` shapes, so no
real interface is touched. Neither namespace has a route out, and nothing is
added to the host firewall: the gateway namespace reaches the host through
unix sockets (the filesystem is shared across namespaces), and a second copy
of this script on the host forwards those to the relays over TCP. Bytes are
copied as is: libp2p Noise authenticates each relay's peer id end to end, so
the forwarders only ever see ciphertext.

    scallion-tcp-forward.py LISTEN=TARGET [...]

Each side is HOST:PORT or unix:/path/to.sock.
"""

import asyncio
import os
import signal
import sys


async def pipe(reader, writer):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except (ConnectionError, OSError):
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def connect(target):
    if target.startswith("unix:"):
        return await asyncio.open_unix_connection(target[5:])
    host, port = target.rsplit(":", 1)
    return await asyncio.open_connection(host, int(port))


def handler(target):
    async def handle(reader, writer):
        try:
            up_reader, up_writer = await asyncio.wait_for(connect(target), timeout=10)
        except (OSError, asyncio.TimeoutError):
            writer.close()
            return
        await asyncio.gather(pipe(reader, up_writer), pipe(up_reader, writer))

    return handle


async def listen(spec, target):
    if spec.startswith("unix:"):
        path = spec[5:]
        if os.path.exists(path):
            os.unlink(path)
        return await asyncio.start_unix_server(handler(target), path)
    host, port = spec.rsplit(":", 1)
    return await asyncio.start_server(handler(target), host, int(port))


async def main(specs):
    servers = []
    for spec in specs:
        lsn, target = spec.split("=", 1)
        servers.append(await listen(lsn, target))
        print(f"forward {lsn} -> {target}", flush=True)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop.set)
    await stop.wait()
    for s in servers:
        s.close()


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    asyncio.run(main(sys.argv[1:]))
