# HANDOFF (checkpoint 2026-12-17, weekly usage limit reached)

Remove this file before the branch is merged.

## Done
- Sparrow (github.com/Solenvo/sparrow, Apache-2.0 confirmed from its LICENSE)
  packaged as a c0mpute app: `examples/sparrow-vision/` (Dockerfile,
  c0mpute.toml, README). Branch `worktree-sparrow-vision`, based on main c11f1eab.
- Image `sparrow-vision:1.0.5` (1.47 GB) built on seed.vienna in
  `/mnt/vdb/sparrow-vision-build`. Tested there: POST /predict on a 165 KB JPEG
  returned detections; 13.3 s first call, 2.9 s second, 470 MiB, 2 cores.
- `c0mpute apps deploy --image sparrow-vision:1.0.5 --name sparrow-vision
  --port 8000 --health / --memory-mb 1024 --cpus 2 --replicas 2` started from
  seed.vienna; it was still uploading when this was written.

## Blockers
- Weekly usage limit (resets 2026-12-20 21:00 UTC).
- OutreachGraph "competitor mentions" feature: the agent building it stopped
  on that limit just as it began editing ("Providers first"). Nothing is
  known to be committed or pushed. Look for an uncommitted worktree of the
  OutreachGraph repo and check its state before continuing.

## Next steps
1. On seed.vienna: `c0mpute apps status sparrow-vision`; if it is not healthy,
   rerun the deploy command above. Then POST a JPEG under 700 KiB to
   `https://gateway.c0mpute.com/a/<app_id>/predict` and confirm detections.
2. Put the real app id in `examples/sparrow-vision/README.md`, delete this
   file, push the branch and open a PR.
3. Remove `/mnt/vdb/sparrow-vision-build` on seed.vienna once deployed.
4. Speed: the app uses the PyTorch CPU backend (2.9 s per image). Sparrow's
   ONNX or C++ engine, or a GPU node, is the route to its published numbers.
   c0mpute apps are not billed yet, so a paid GPU tier needs app billing first.
5. OutreachGraph feature brief: users list competitors; watch free public
   sources (Hacker News Algolia API, Reddit via Arctic Shift) for new
   mentions; surface each within about an hour with a link and a drafted
   comment; the user posts by hand (no auto-posting). AI drafts through
   c0mpute only, no paid fallback; email via SMTP/IMAP, never Resend.
