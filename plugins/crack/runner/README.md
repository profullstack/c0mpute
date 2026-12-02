# c0mpute `crack` runner

hashcat + John the Ripper wrapped as a c0mpute container workload for
**authorized** offline password recovery and hash-strength auditing. See
`dips/0038-security-workloads.md` for the full design and the acceptable-use
gate, and `plugins/crack/module.toml` for the manifest.

## Job contract (all files, in the bind-mounted `/job`)

| path | who writes it | what |
|------|---------------|------|
| `/job/job.json` | the node | the sealed job spec |
| `/job/hashes.txt` | the node | the hash list (fetched + verified) |
| `/job/out/cracked.txt` | this runner | recovered `hash:plain`, one per line |
| `/job/out/report.json` | this runner | counts, runtime, engine exit, echoed authorization |

`/cache` is mounted read-only and holds wordlists (`/cache/wordlists/*.txt`)
and rules (`/cache/rules/*.rule`). The container runs with **no network**
(`--network none`): there is no online attack path.

Every job must carry an `authorization` block (`assertion`, `scope`,
`buyer_did`); the runner refuses one that does not, the same as the node.

## Run it by hand (CPU smoke test)

```sh
docker build -t c0mpute/crack-runner:stable .
mkdir -p job/out && cd job
printf '5f4dcc3b5aa765d61d8327deb882cf99\n' > hashes.txt   # md5("password")
cat > job.json <<'JSON'
{"workload":"crack.run","hash_mode":0,"attack":"wordlist","wordlist":"top10k",
 "backend":"cpu","time_limit_secs":60,
 "authorization":{"assertion":"password-recovery","scope":"my own md5","buyer_did":"did:key:zself"}}
JSON
docker run --rm --network none -v "$PWD:/job" \
  -v "$PWD/../cache:/cache:ro" c0mpute/crack-runner:stable
cat out/cracked.txt    # -> 5f4dcc3b5aa765d61d8327deb882cf99:password
```

## Tests

`python3 test_runner.py` — pure job-logic contract tests (validation, argv
building, report shaping). No hashcat/John needed; they gate the image build.
