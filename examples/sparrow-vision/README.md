# Sparrow vision as a c0mpute app

Object detection and per-object masks for the 80 COCO classes, served over
HTTP from a c0mpute app. The model is [Sparrow](https://github.com/Solenvo/sparrow)
1.0.5 (Apache-2.0, 2.7M parameters); this directory only packages its own
`sparrow serve` in a container with the weights baked in.

## Deploy

```bash
docker build -t sparrow-vision:1.0.5 .
c0mpute apps deploy --image sparrow-vision:1.0.5 --name sparrow-vision \
  --port 8000 --health / --memory-mb 1024 --cpus 2 --replicas 2
```

The image is 1.47 GB (CPU PyTorch). Build it on a box with room.

## Call it

```bash
curl -X POST "https://gateway.c0mpute.com/a/<app_id>/predict?conf=0.38&classes=person,car" \
  --data-binary @street.jpg
```

Returns JSON: image shape, timing, and per detection a class name,
confidence, box and mask polygon. Add `anonymize=blur` to get a JPEG back
with the matched objects blurred.

## Limits and measured numbers

- Uploads through a c0mpute app are capped at 700 KiB, so resize large photos.
- Measured on a 2-core container (PyTorch CPU backend, 1280x768 JPEG):
  13.3 s for the first request, 2.9 s for the next, about 470 MiB of memory.
  Sparrow's published 19 ms figure is its C++ engine on 8 pinned desktop
  cores; this app does not use that engine.
- Stateless: nothing is stored between requests.

## Doing the same for another open model

1. Check the licence allows commercial hosting.
2. Write a Dockerfile that installs a pinned version, bakes the weights in,
   runs as a non-root user and starts the model's HTTP server on `0.0.0.0`.
3. Run it locally and send one real request.
4. `c0mpute apps deploy --image ...` and call it through the gateway.
