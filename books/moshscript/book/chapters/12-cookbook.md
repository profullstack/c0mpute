# Cookbook: real scripts {#ch-cookbook}

Each recipe here is a complete script you can copy, with the output it printed when it ran. They are short on purpose: the point is the shape, which you will adapt. The data files they read (`data/...`) are in the book's `examples/` directory in the c0mpute repository.

## 1. Fan out one job in chunks

Split work into independent pieces, run each piece as its own network job, and combine the answers. Here: count the primes below two million in four ranges.

{{example 12-parallel-primes}}

The answer is right (there are 148,933 primes below two million), and the four chunks add up to it. Look at the last line: 7.9 seconds of job time took 10.6 seconds of wall time, because today's single exec host runs two jobs at a time (Chapter 5). Chunking pays off when each chunk is much longer than the roughly one second of overhead per job, and will pay off more as hosts are added. Keep the chunk boundaries in the script, not in the job, so a failed chunk can be retried alone.

## 2. Scrape and summarize

Fetch on a node with the network on, cut the page down there, and send only what is left to `ai()`.

{{example 12-scrape-summarize}}

`head -c 4000` on the node keeps both the transfer and the prompt small. For HTML pages, strip tags on the node too (`sed -e 's/<[^>]*>//g'`, or `python3 -c` with `html.parser` on the python image) so the model reads text, not markup. Pass the URL with `$.quote`, since it came from `argv`.

## 3. A CI-style check on clean containers

Pack a project directory, ship it as stdin, unpack and run the checks on fresh containers, and exit non-zero if any fail. This is the shape of a CI job, without a CI service.

{{example 12-ci-check}}

The first run passed. The second ran against a copy of the project with a bug in `add.js`: the unit tests failed, the script printed the failing check and exited 1, so a calling shell script or CI step stops there. Details that make this work:

- The tarball travels as base64 on stdin (1 MiB limit), so the project must be small: source files, not `node_modules`. Install dependencies inside the job with `network: true` if it needs them.
- Each check is its own job, in the image that fits it, running at the same time as the others.
- The test step saves the runner's exit status before trimming its output (`s=$?; ...; exit $s`). Piping a test command into `tail` or `grep` would hide a failure behind the exit code of the last command in the pipe.
- `process.exitCode = 1` is what the calling shell sees. moshcode 0.130 ignored it and always exited 0; use 0.131.1 or newer for gates like this one.

## 4. A data pipeline: local file in, report out

{{example 12-csv-pipeline}}

The CSV is read here, the Python runs on the network (a clean `python:3.12` every time, whatever Python your laptop has), and the JSON comes back to be written here. The script is the pipeline; there is no workflow engine.

## 5. Uptime from outside your network

Check URLs from a node rather than from your office or your laptop, then let `ai()` write the one line someone on call will read.

{{example 12-uptime-triage}}

The status codes come from the commands, not from the model: the model only turns a table you can already trust into a sentence. That division of labor is the theme of this chapter.

## 6. Log triage

Crunch the log with the usual tools on the network, then ask what stands out.

{{example 12-log-triage}}

The counting is exact. The reading is a model's opinion, and it shows: it pointed at `/favicon.ico` (the most requested path, which is normal) rather than the 404s on `/`. That is why the numbers are printed above the opinion. Ask narrower questions ("which status codes other than 200 and 304 appear, and on which paths?") when you want sharper answers.

## 7. Which image has what

{{example 12-image-matrix}}

One job per image, run side by side. Note what is missing everywhere: `curl`, `jq` and `git`. Use `wget` for HTTP (Alpine's busybox `wget`, or `python3 -c 'import urllib.request ...'`), `python3 -m json.tool` or `node -e` for JSON, and install `git` inside a job (`apk add git`, with `network: true`) when you really need it.

## 8. Review a diff before you push

{{example 12-review-diff}}

The model found both planted problems: the SQL injection and the logged password. Notice the stray ```` ```tool_result ```` fence around its answer: models occasionally wrap answers in formatting you did not ask for, so strip fences before you parse or post an answer anywhere. Run this from a git hook or a pre-push alias; with no argument it reviews `git diff`.

## 9. Release notes from commits

{{example 12-release-notes}}

A good first draft, and a reminder to review it: the third bullet says workflow inputs are "now injected via expressions", but the commit (`ci: move workflow inputs out of run scripts (expression injection)`) did the opposite. It removed an injection risk. A model writing for users will smooth over exactly the details that matter, so a person signs off on anything published.

## 10. Same command, two machines

{{example 12-compare-local}}

When a script will run both locally (in development) and on the network (in production), check that the tools agree. Alpine's busybox and your Mac's BSD tools or Linux's GNU tools differ in flags and output formats; `sort`, `sed -i`, `date` and `grep -P` are the usual suspects. The `debian` image has GNU coreutils when you need them.

## 11. Retry with backoff

{{example 12-retry}}

Retry only failures that can go away (a flaky endpoint, a busy host), never a deterministic failure such as a syntax error, and cap the tries. Combine with Chapter 9's budget so retries cannot run up a bill.

## 12. An agent herd

The herd recipe is in Chapter 11: two agents started, prompted, joined and read from one script. Pair it with recipe 3 to test what the agents wrote on clean containers.

## Patterns behind the recipes

- **Commands count, models read.** Exact work (counting, filtering, testing, status codes) is done by commands. The model gets the small, already-correct result and writes the sentence.
- **Data in on stdin, results out on stdout.** Jobs are stateless; everything a step needs travels with it.
- **Quote every value.** `` $`...` `` or `$.quote`, always.
- **Fail loudly.** Check `ok`, set `process.exitCode`, and let CI see it.
- **Cheap by default.** Low caps, network off, `--dry-run` before the first real run.

