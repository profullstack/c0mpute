import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import type { Sql } from "../chat/store";
import { buildFleet, commandMessage, createFleetService, pollMessage, sha256Hex, type FleetNode } from "../accounts/fleet";
import { checkNodeRequest } from "../accounts/node-auth";
import { createAccountStore } from "../accounts/store";
import { buildConnectList, checkOutputRequest, cleanWsState, createWorkspaceService, outputMessage, resolveNode } from "./service";
import { b64utf8, MAX_FILE_BYTES, parseWorkspaceCommand, validateOp } from "./shared";
import { runText, workspaceTool } from "./mcp";

function memSql(db = new Database(":memory:")): Sql {
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const SITE = "https://c0mpute.com";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}
function node() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(12);
  const peer = b58(Uint8Array.from([0x00, 0x24, 0x08, 0x01, 0x12, 0x20, ...raw]));
  return { peer, id: peer.slice(-8), sign: (m: string) => sign(null, Buffer.from(m), privateKey).toString("base64") };
}

async function setup() {
  const sql = memSql();
  const accounts = createAccountStore(sql);
  const siteKey = generateKeyPairSync("ed25519").privateKey;
  const fleet = createFleetService({ sql, accounts, site: SITE, key: siteKey });
  const ws = createWorkspaceService({ sql, accounts, fleet, holdMs: 0 });
  const n = node();
  await accounts.verifyNode("u_owner", { node: n.id, peer_id: n.peer, via: "key" });
  const fleetNode = (userId: string): FleetNode[] =>
    buildFleet({
      claims: [{ node: n.id, peer_id: n.peer, label: "seed.vienna.profullstack.com", via: "key", class: null, created_at: "2026-12-01T00:00:00Z", cost_usd_per_hour: null } as never],
      meta: userId === "u_owner" ? [{ node: n.id, peer_id: n.peer, tags: [], verified_at: "2026-12-01T00:00:00Z", via: "key", info: null } as never] : [],
      board: [],
      t24: new Map(),
      t30: new Map(),
      tAll: new Map(),
    }).nodes;
  return { sql, accounts, fleet, ws, n, siteKey, fleetNode };
}

const pollBody = (n: ReturnType<typeof node>, state: string, ts = Math.floor(Date.now() / 1000)) => ({
  peer_id: n.peer,
  ts,
  state,
  signature: n.sign(pollMessage({ site: SITE, peerId: n.peer, ts, kind: "poll", stateSha256: sha256Hex(state) })),
});

describe("who may run things on a node", () => {
  test("only the account the node is verified to; anyone else is refused", async () => {
    const { ws, fleetNode } = await setup();
    const [mine] = fleetNode("u_owner");
    expect((await ws.start("u_owner", mine, { op: "exec", cmd: "id" }, "web")) as object).toHaveProperty("id");
    // Another account that somehow named the node: not verified to it.
    const [theirs] = fleetNode("u_other");
    const r = await ws.start("u_other", theirs, { op: "exec", cmd: "id" }, "web");
    expect(r).toMatchObject({ code: 409 });
    // Even with a node record that claims to be verified, the store's owner decides.
    const r2 = await ws.start("u_other", mine, { op: "exec", cmd: "id" }, "web");
    expect(r2).toMatchObject({ error: "not your node", code: 403 });
    // And another account cannot read the owner's run.
    const id = ((await ws.start("u_owner", mine, { op: "ls", path: "" }, "web")) as { id: string }).id;
    expect(await ws.view("u_other", id)).toBeNull();
    expect((await ws.view("u_owner", id))?.run.status).toBe("queued");
  });

  test("a node must sign its poll and its output with its own key", async () => {
    const { n } = await setup();
    const state = JSON.stringify({ v: 1 });
    expect(checkNodeRequest(SITE, pollBody(n, state), "poll")).toBeNull();
    expect(checkNodeRequest(SITE, { ...pollBody(n, state), signature: undefined }, "poll")).toContain("signature is required");
    const other = node();
    expect(checkNodeRequest(SITE, { ...pollBody(n, state), signature: other.sign("x") }, "poll")).toContain("does not match");
    // Output: signed over the payload's hash, so a changed payload is refused.
    const ts = Math.floor(Date.now() / 1000);
    const payload = JSON.stringify({ seq: 1, chunks: [{ s: "o", d: "hi" }] });
    const body = { peer_id: n.peer, ts, id: "fc_1", payload, signature: n.sign(outputMessage({ site: SITE, peerId: n.peer, ts, id: "fc_1", payload })) };
    expect(checkOutputRequest(SITE, body)).toBeNull();
    expect(checkOutputRequest(SITE, { ...body, payload: payload.replace("hi", "pwned") })).toContain("does not match");
    expect(checkOutputRequest(SITE, { ...body, signature: undefined })).toContain("signature is required");
    expect(checkOutputRequest(SITE, { ...body, signature: other.sign(outputMessage({ site: SITE, peerId: n.peer, ts, id: "fc_1", payload })) })).toContain("does not match");
    expect(checkOutputRequest(SITE, { ...body, ts: ts - 3600 })).toContain("ts:");
  });
});

describe("the request channel", () => {
  test("a request is a fleet command signed by the site key, handed once to the workspace poll and never to the fleet poll", async () => {
    const { ws, fleet, fleetNode, n, siteKey } = await setup();
    const [mine] = fleetNode("u_owner");
    const { id } = (await ws.start("u_owner", mine, { op: "exec", cmd: "uname -a && id" }, "web")) as { id: string };
    expect((await fleet.forNode(n.peer)).commands).toHaveLength(0);
    const got = await ws.poll(n.peer, cleanWsState({ v: 1, workspace: { enabled: true, ready: true, backend: "kata (kata-qemu)", reason: "" } }), false);
    expect(got.account_id).toBe("u_owner");
    expect(got.commands).toHaveLength(1);
    const c = got.commands[0] as Record<string, string>;
    expect(c.id).toBe(id);
    expect(c.action).toBe("workspace.exec");
    const msg = commandMessage({ id: c.id, account_id: c.account_id, peer_id: c.peer_id, action: c.action, args: c.args, expires_at: c.expires_at });
    expect(verify(null, Buffer.from(msg), createPublicKey(siteKey), Buffer.from(c.sig, "base64"))).toBe(true);
    expect(JSON.parse(c.args)).toEqual({ op: "exec", cmd: "uname -a && id" });
    // Handed out once.
    expect((await ws.poll(n.peer, null, false)).commands).toHaveLength(0);
    // A node that is not linked to anyone gets nothing.
    expect((await ws.poll(node().peer, null, false)).commands).toHaveLength(0);
  });

  test("output streams into the run; the outcome finishes it and lands in the audit log", async () => {
    const { ws, fleetNode, n } = await setup();
    const [mine] = fleetNode("u_owner");
    const { id } = (await ws.start("u_owner", mine, { op: "exec", cmd: "uname -a" }, "api")) as { id: string };
    await ws.poll(n.peer, null, false);
    // Someone else's node cannot write into it.
    expect(await ws.output(node().peer, id, JSON.stringify({ seq: 1, chunks: [{ s: "o", d: "fake" }] }))).toMatchObject({ code: 404 });
    await ws.output(n.peer, id, JSON.stringify({ seq: 1, chunks: [{ s: "o", d: "Linux c0ws-1234 6.1.0 " }, { s: "e", d: "warn\n" }] }));
    const mid = await ws.view("u_owner", id);
    expect(mid?.run.status).toBe("delivered");
    expect(mid?.chunks.map((c) => c.d).join("")).toBe("Linux c0ws-1234 6.1.0 warn\n");
    const after = mid!.chunks[mid!.chunks.length - 1].seq;
    await ws.output(n.peer, id, JSON.stringify({ seq: 2, chunks: [{ s: "o", d: "x86_64\n" }] }));
    await ws.output(n.peer, id, JSON.stringify({ seq: 3, chunks: [], done: { code: 0, duration_ms: 812, stdout_bytes: 29, stderr_bytes: 5, backend: "kata (kata-qemu)", guest: "c0ws-1234", error: null } }));
    const end = await ws.view("u_owner", id, after);
    expect(end?.run.status).toBe("done");
    expect(end?.run.result).toMatchObject({ code: 0, backend: "kata (kata-qemu)", guest: "c0ws-1234" });
    expect(end?.chunks.map((c) => c.d)).toEqual(["x86_64\n"]);
    const log = await ws.audit("u_owner", null);
    expect(log.map((e) => e.action)).toEqual(["workspace.exec:result", "workspace.exec"]);
    expect(log[0].outcome).toContain("exit 0");
    expect(JSON.stringify(log)).not.toContain("x86_64");
  });

  test("a node without VM isolation answers with the fail-closed reason", async () => {
    const { ws, fleetNode, n } = await setup();
    const [mine] = fleetNode("u_owner");
    const { id } = (await ws.start("u_owner", mine, { op: "exec", cmd: "id" }, "web")) as { id: string };
    await ws.poll(n.peer, null, false);
    await ws.output(n.peer, id, JSON.stringify({ seq: 1, chunks: [], done: { code: null, error: "this node has no VM isolation for workspaces ..., so it refuses: workspace commands never run on the host" } }));
    const v = await ws.view("u_owner", id);
    expect(v?.run.status).toBe("failed");
    expect(v?.run.error).toContain("never run on the host");
  });

  test("an unclaimed request expires after two minutes; a node is capped at 8 waiting", async () => {
    let now = Date.parse("2026-12-02T12:00:00Z");
    const sql = memSql();
    const accounts = createAccountStore(sql);
    const fleet = createFleetService({ sql, accounts, site: SITE, key: generateKeyPairSync("ed25519").privateKey, now: () => now });
    const ws = createWorkspaceService({ sql, accounts, fleet, now: () => now, holdMs: 0 });
    const n = node();
    await accounts.verifyNode("u_owner", { node: n.id, peer_id: n.peer, via: "key" });
    const fn = { node: n.id, peer_id: n.peer, verified: true } as FleetNode;
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push(((await ws.start("u_owner", fn, { op: "ls", path: "" }, "web")) as { id: string }).id);
    expect(await ws.start("u_owner", fn, { op: "ls", path: "" }, "web")).toMatchObject({ code: 429 });
    now += 3 * 60_000;
    expect((await ws.view("u_owner", ids[0]))?.run.status).toBe("expired");
    expect((await ws.view("u_owner", ids[0]))?.run.error).toContain("did not pick it up");
  });
});

describe("requests and chat commands", () => {
  test("paths cannot leave the workspace and sizes are capped", () => {
    expect(validateOp({ op: "cat", path: "../../etc/shadow" })).toContain("no ..");
    expect(validateOp({ op: "mv", from: "a", to: "x/../../y" })).toContain("no ..");
    expect(validateOp({ op: "rm", path: "/" })).toContain("root");
    expect(validateOp({ op: "exec", cmd: "" })).toContain("a command");
    expect(validateOp({ op: "exec", cmd: "x".repeat(17 * 1024) })).toContain("KiB");
    expect(validateOp({ op: "exec", cmd: "id", timeout_secs: 9999 })).toContain("timeout_secs");
    expect(validateOp({ op: "put", path: "f", content: "x".repeat(MAX_FILE_BYTES + 1) })).toContain("at most");
    expect(validateOp({ op: "chmod", path: "f" })).toContain("op: one of");
    expect(validateOp({ op: "put", path: "notes/a.txt", content: "héllo" })).toEqual({ op: "put", path: "notes/a.txt", data_b64: b64utf8("héllo") });
    expect(Buffer.from(b64utf8("héllo"), "base64").toString()).toBe("héllo");
  });

  test("/connect list, /files and /run parse; /connect hosting is left alone", () => {
    expect(parseWorkspaceCommand("/connect list")).toEqual({ kind: "connect-list" });
    expect(parseWorkspaceCommand("/connect ls")).toEqual({ kind: "connect-list" });
    expect(parseWorkspaceCommand("/connect hosting seed2")).toBeNull();
    expect(parseWorkspaceCommand("/connect seed.vienna")).toBeNull();
    expect(parseWorkspaceCommand("hello")).toBeNull();
    expect(parseWorkspaceCommand("/run seed uname -a && id")).toEqual({ kind: "op", node: "seed", op: { op: "exec", cmd: "uname -a && id" } });
    expect(parseWorkspaceCommand("/run seed")).toMatchObject({ kind: "help" });
    expect(parseWorkspaceCommand("/files seed ls")).toEqual({ kind: "op", node: "seed", op: { op: "ls", path: "" } });
    expect(parseWorkspaceCommand("/files seed cat notes/a.txt")).toEqual({ kind: "op", node: "seed", op: { op: "cat", path: "notes/a.txt" } });
    expect(parseWorkspaceCommand("/files seed mv a b")).toEqual({ kind: "op", node: "seed", op: { op: "mv", from: "a", to: "b" } });
    expect(parseWorkspaceCommand("/files seed put a.txt\nline 1\nline 2")).toEqual({ kind: "op", node: "seed", op: { op: "put", path: "a.txt", data_b64: b64utf8("line 1\nline 2") } });
    expect(parseWorkspaceCommand("/files seed put a.txt hello world")).toEqual({ kind: "op", node: "seed", op: { op: "put", path: "a.txt", data_b64: b64utf8("hello world") } });
    expect(parseWorkspaceCommand("/files seed put a.txt")).toMatchObject({ kind: "help" });
    expect(parseWorkspaceCommand("/files seed cat ../x")).toMatchObject({ kind: "help" });
    expect(parseWorkspaceCommand("/files")).toMatchObject({ kind: "help" });
  });

  test("a node is picked by id, label or the first part of its name", async () => {
    const { fleetNode, n } = await setup();
    const nodes = fleetNode("u_owner");
    expect((resolveNode(nodes, n.id) as FleetNode).node).toBe(n.id);
    expect((resolveNode(nodes, "seed.vienna.profullstack.com") as FleetNode).node).toBe(n.id);
    expect((resolveNode(nodes, "seed") as FleetNode).node).toBe(n.id);
    expect((resolveNode(nodes, "seed.vienna") as FleetNode).node).toBe(n.id);
    expect(resolveNode(nodes, "seed.vie")).toContain("not one of your nodes");
    expect(resolveNode(nodes, "dev2")).toContain("not one of your nodes");
  });
});

describe("/connect list", () => {
  test("nodes with status and workspace, apps, hosting sites", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    const nodes = [
      { node: "AmaKBdpB", label: "seed.vienna", online: true, last_seen_s: 20, last_active_at: "2026-12-02T11:59:40Z", version: "0.3.160", archived: false, node_state: null },
      { node: "ffig7P4J", label: "apps.buffalo", online: false, last_seen_s: null, last_active_at: "2026-12-02T10:00:00Z", version: "0.3.150", archived: false, node_state: null },
      { node: "oldoldol", label: "gone", online: false, last_seen_s: null, last_active_at: "2026-11-01T00:00:00Z", version: null, archived: true, node_state: null },
    ] as unknown as FleetNode[];
    const states = new Map([
      ["AmaKBdpB", { polled_at: "2026-12-02T11:59:50Z", state: cleanWsState({ version: "0.3.160", workspace: { enabled: false, ready: false, backend: null, reason: "this node has no VM isolation for workspaces (...)" }, apps: [{ app: "blog", state: "running", status: "Up 2 days" }] })! }],
    ]);
    const l = buildConnectList({ nodes, states, sites: [{ name: "seed2", status: "live", url: "https://seed2.c0mpute.site", node: "vienna" }], claims: [], now });
    expect(l.nodes).toHaveLength(2);
    expect(l.text).toContain("AmaKBdpB");
    expect(l.text).toContain("online");
    expect(l.text).toContain("workspace: unavailable (this node has no VM isolation for workspaces (...))");
    expect(l.text).toContain("app blog  running");
    expect(l.text).toContain("offline, last seen 2 h ago");
    expect(l.text).toContain("workspace: needs c0mpute v0.3.160+");
    expect(l.text).toContain("seed2");
    expect(l.text).not.toContain("oldoldol");
  });
});

describe("MCP", () => {
  test("workspace_run starts, follows and returns the output with where it ran", async () => {
    let polls = 0;
    const r = await workspaceTool(
      "workspace_run",
      { node: "seed", command: "uname -a" },
      "u_owner",
      {
        connectList: async () => ({ text: "" }),
        start: async (_u, body) => (body.op === "exec" && body.cmd === "uname -a" ? { status: 202, body: { run: { id: "fc_1" } } } : { status: 400, body: {} }),
        view: async () => {
          polls++;
          return polls < 2
            ? { run: { status: "delivered", result: null, error: null }, chunks: [{ seq: 1, s: "o", d: "Linux c0ws-ab " }] }
            : { run: { status: "done", result: { code: 0, backend: "kata (kata-qemu)", guest: "c0ws-ab" }, error: null }, chunks: [{ seq: 2, s: "o", d: "6.1.0\n" }] };
        },
        sleep: async () => {},
      },
    );
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Linux c0ws-ab 6.1.0");
    expect(r.text).toContain("exit 0");
    expect(r.text).toContain("guest c0ws-ab");
  });

  test("a refusal is an error", () => {
    expect(runText({ run: { id: "fc_1", status: "failed", result: null, error: "no VM isolation" }, chunks: [] })).toContain("failed: no VM isolation");
  });
});
