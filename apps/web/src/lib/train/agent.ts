// Managed fine-tuning (DIP 0056): what runs on the rented GPU box.
//
// The box is never logged into. Its boot script (appended to the provider's
// onstart, after the throwaway SSH key) fetches run.sh from
// /api/v1/train/<id>/agent/script with the job's own token and runs it:
//   1. install Node 22, the Infernet CLI and its peft runtime
//      (`infernet model runtime setup --peft --yes`, as a c0mpute worker does),
//      and @profullstack/c0mpute-sealed;
//   2. download job.json and the normalized corpus from this site;
//   3. `infernet model train --job job.json --json`, relaying every
//      training-protocol v1 event (meta, step, eval, checkpoint, done, error)
//      to /agent/events, plus a heartbeat;
//   4. seal the adapter files to the owner's linked storage identity ON THE
//      BOX (uploadSealed, with this site's /agent/api/v1/storage/* standing in
//      for the storage:write API), so plaintext weights never touch our servers;
//   5. POST /agent/finish with the refs and each file's storage data key
//      (kept sealed under the site's master key, so the adapter can be served
//      on /v1/chat/completions; lib/train/serving.ts). The site then deletes the box.
// The token only reaches this job's agent routes, and stops working when the job ends.

export const AGENT_DIR = "/opt/c0train";
export const ADAPTER_FILES = ["adapter_model.safetensors", "adapter_config.json", "manifest.json", "openmodel.json", "TRAINING.md"] as const;

const safe = (v: string, what: string) => {
  if (!/^[A-Za-z0-9:/._?=&%-]+$/.test(v)) throw new Error(`unsafe ${what} for a boot script`);
  return v;
};

/** The lines added to the box's onstart: start run.sh in the background with the job URL and token. */
export function bootScript(agentUrl: string, token: string): string {
  const url = safe(agentUrl, "agent url");
  const tok = safe(token, "token");
  return [
    "#!/bin/sh",
    `mkdir -p ${AGENT_DIR} && chmod 700 ${AGENT_DIR}`,
    `printf 'C0T_URL=%s\\nC0T_TOKEN=%s\\n' '${url}' '${tok}' > ${AGENT_DIR}/env && chmod 600 ${AGENT_DIR}/env`,
    `nohup sh -c '. ${AGENT_DIR}/env; export C0T_URL C0T_TOKEN; curl -fsS --retry 10 --retry-delay 5 -H "authorization: Bearer $C0T_TOKEN" "$C0T_URL/script" -o ${AGENT_DIR}/run.sh && sh ${AGENT_DIR}/run.sh' > ${AGENT_DIR}/run.log 2>&1 &`,
    "",
  ].join("\n");
}

/** run.sh, served to the box by GET /agent/script. */
export function runScript(): string {
  return `#!/bin/sh
# c0mpute managed fine-tuning agent (DIP 0056). Env: C0T_URL, C0T_TOKEN.
set -u
cd ${AGENT_DIR}
H="authorization: Bearer $C0T_TOKEN"
say() { curl -fsS -m 20 -X POST -H "$H" -H 'content-type: application/json' --data "{\\"events\\":[{\\"type\\":\\"$1\\",\\"message\\":\\"$2\\"}]}" "$C0T_URL/events" >/dev/null 2>&1 || true; }
die() { say error "$1"; exit 1; }
say log "box up: installing the trainer"
export DEBIAN_FRONTEND=noninteractive
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 20 ]; then
  (apt-get update -qq && apt-get install -y -qq curl ca-certificates gnupg >/dev/null) || die "apt-get failed"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null 2>&1 || die "could not add the Node.js repository"
  apt-get install -y -qq nodejs >/dev/null || die "could not install Node.js"
fi
npm install -g --silent @infernetprotocol/cli >/dev/null 2>&1 || die "could not install the Infernet CLI"
npm install --silent --prefix ${AGENT_DIR} @profullstack/c0mpute-sealed@^0.1.0 >/dev/null 2>&1 || die "could not install c0mpute-sealed"
say log "installing the peft runtime"
infernet model runtime setup --peft --yes >runtime.log 2>&1 || die "infernet model runtime setup --peft failed: $(tail -n 1 runtime.log | tr -d '\\"\\\\' | cut -c1-200)"
curl -fsS --retry 5 -H "$H" "$C0T_URL/job" -o job.json || die "could not download job.json"
curl -fsS --retry 5 -H "$H" "$C0T_URL/dataset" -o corpus.jsonl || die "could not download the dataset"
curl -fsS --retry 5 -H "$H" "$C0T_URL/agent.mjs" -o agent.mjs || die "could not download agent.mjs"
say log "training"
infernet model train --job job.json --json 2>train.err | node agent.mjs relay
[ -f relay.ok ] || die "training did not complete: $(tail -n 1 train.err | tr -d '\\"\\\\' | cut -c1-200)"
say log "sealing the adapter into your c0mpute storage"
node agent.mjs upload || die "could not upload the adapter"
`;
}

/** agent.mjs: relays trainer events, seals and uploads artifacts, reports the finish. No backticks inside (it is a template). */
export function agentModule(): string {
  return String.raw`// c0mpute managed fine-tuning agent (DIP 0056)
import { createInterface } from "node:readline";
import { existsSync, statSync, writeFileSync, openAsBlob } from "node:fs";
import { join } from "node:path";
const URL0 = process.env.C0T_URL, TOKEN = process.env.C0T_TOKEN;
const DIR = "${AGENT_DIR}";
const FILES = ${JSON.stringify(ADAPTER_FILES)};
const H = { authorization: "Bearer " + TOKEN, "content-type": "application/json" };
async function post(path, body) {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(URL0 + path, { method: "POST", headers: H, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
      if (r.ok || (r.status >= 400 && r.status < 500)) return r;
    } catch {}
    await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  return null;
}
async function seal(path, name) {
  const { uploadSealed } = await import(join(DIR, "node_modules/@profullstack/c0mpute-sealed/src/index.js"));
  const blob = await openAsBlob(path);
  const up = await uploadSealed(blob, { token: TOKEN, baseUrl: URL0, fileName: name });
  return { name, ref: up.ref, key: up.key, bytes: statSync(path).size };
}
async function relay() {
  let buf = [], complete = false, queue = Promise.resolve();
  const flush = async () => { if (!buf.length) return; const b = buf; buf = []; await post("/events", { events: b }); };
  const beat = setInterval(() => { buf.push({ type: "heartbeat" }); flush(); }, 60000);
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== "object") continue;
    buf.push(ev);
    if (ev.type === "done" && ev.reason === "complete") complete = true;
    if (ev.type === "checkpoint" && typeof ev.path === "string" && existsSync(join(ev.path, "adapter_model.safetensors"))) {
      const p = join(ev.path, "adapter_model.safetensors"), step = ev.step ?? null;
      queue = queue.then(() => seal(p, "checkpoint-" + step + ".safetensors").then((a) => post("/events", { events: [{ type: "checkpoint_uploaded", step, ref: a.ref, bytes: a.bytes }] })).catch(() => {}));
    }
    if (buf.length >= 20 || ev.type !== "step") await flush();
  }
  clearInterval(beat);
  await flush();
  await queue;
  if (complete) writeFileSync(join(DIR, "relay.ok"), "ok");
}
async function upload() {
  const out = [];
  for (const f of FILES) {
    const p = join(DIR, "adapter", f);
    if (existsSync(p)) out.push(await seal(p, f));
  }
  if (!out.some((a) => a.name === "adapter_model.safetensors")) throw new Error("no adapter_model.safetensors in " + join(DIR, "adapter"));
  const r = await post("/finish", { artifacts: out });
  if (!r || !r.ok) throw new Error("finish refused");
}
const mode = process.argv[2];
(mode === "relay" ? relay() : mode === "upload" ? upload() : Promise.reject(new Error("mode: relay | upload"))).catch(async (e) => {
  await post("/events", { events: [{ type: "error", message: String(e && e.message || e).slice(0, 300) }] });
  process.exit(1);
});
`;
}

/** The @infernetprotocol/training job config `infernet model train` runs (train.rs LoraOptions::job), with box-local paths. */
export function jobConfig(j: { name: string; base_model: string; lora: Record<string, unknown>; system_prompt: string | null }): Record<string, unknown> {
  const l = j.lora as { lr: number; batch_size: number; epochs: number; seq_len: number; rank: number; max_steps: number | null };
  const hyperparams: Record<string, unknown> = { lr: l.lr, batch_size: l.batch_size, epochs: l.epochs, seq_len: l.seq_len, lora_r: l.rank };
  if (l.max_steps) hyperparams.max_steps = l.max_steps;
  return {
    name: j.name,
    kind: "lora",
    base_model: j.base_model,
    dataset: { url: `${AGENT_DIR}/corpus.jsonl`, format: "jsonl" },
    hyperparams,
    output: { destination_url: `${AGENT_DIR}/adapter`, format: "peft-lora" },
    ...(j.system_prompt ? { system_prompt: j.system_prompt } : {}),
  };
}
