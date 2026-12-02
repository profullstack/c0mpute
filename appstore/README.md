# c0mpute app store

Run a [c0mpute](https://c0mpute.com) node from your homelab dashboard. The node picks
up jobs from the peer-to-peer c0mpute network (chat inference, speech, transcription,
image and video generation, storage, site hosting) and you keep 95% of what buyers
pay. No port forwarding needed. Live per-job earnings: <https://c0mpute.com/nodes>.

All of these use the public multi-arch image `ghcr.io/profullstack/c0mpute-worker`
(amd64 + arm64). After install, open the status page to set a payout address and a
public nickname. Paid demand is early: earnings vary with what the network asks for.

## Umbrel

App Store → ⋯ (top right) → **Community App Stores** → paste:

```
https://github.com/profullstack/c0mpute-appstore
```

Open the **c0mpute** store and install **c0mpute node**.

## CasaOS / ZimaOS

App Store → **More apps** → add source:

```
https://github.com/profullstack/c0mpute-appstore/archive/refs/heads/master.zip
```

Install **c0mpute node**. Status page on port 8737.

## Unraid

From a shell on the server:

```sh
wget -O /boot/config/plugins/dockerMan/templates-user/my-c0mpute.xml \
  https://raw.githubusercontent.com/profullstack/c0mpute-appstore/master/unraid/c0mpute.xml
```

Then Docker → **Add Container** → Template: **c0mpute**. Status page on port 8737.

## Plain Docker

```sh
docker run -d --name c0mpute --restart unless-stopped \
  -v c0mpute-data:/data -p 8737:8080 \
  -e C0MPUTE_NAME=yourhandle ghcr.io/profullstack/c0mpute-worker:latest
```

Read [node safety](https://github.com/profullstack/c0mpute/blob/master/docs/node-safety.md)
before running a node: it runs jobs from the network on your machine.

The source of this store lives in
[profullstack/c0mpute `appstore/`](https://github.com/profullstack/c0mpute/tree/master/appstore)
and is mirrored here. The Umbrel image pin is bumped automatically every 6 hours.
