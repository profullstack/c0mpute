// Shells over the c0mpute network (issue #725): hosts with no public address.

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Sql } from "../chat/store";
import { accessToken } from "./desktop";
import { createRentalsService, parseHostState } from "./service";
import { proxyCommand, shellToken, sshCommand } from "./shell";
import { createRentalsStore } from "./store";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
const HOME = "12D3KooWRBhwfeP2Y7TCx1SM6s8rWoXGvYUiYqfGNs6S1ujzBn7m";
const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };

function setup() {
  const sql = memSql();
  const store = createRentalsStore(sql);
  const svc = createRentalsService({
    store,
    charge: async () => ({ charged: true, balance_usd: 100 }),
    balance: async () => 100,
    hosts: () => [HOME],
    topUpUrl: "https://c0mpute.com/checkout",
    now: () => new Date("2026-12-07T00:00:00Z"),
  });
  return { svc, store, sql };
}

describe("shells over the c0mpute network", () => {
  test("the token matches the node's derivation and is not the desktop's", () => {
    expect(shellToken("rent_abc12345", "pw")).toBe(createHash("sha256").update("c0mpute-shell-access:rent_abc12345:pw").digest("hex"));
    expect(shellToken("rent_abc12345", "pw")).not.toBe(accessToken("rent_abc12345", "pw"));
    // Same strings as c0mpute-core shell.rs (proxy_command, ssh_command).
    expect(proxyCommand("rent_shel0001")).toBe("c0mpute rent ssh-proxy rent_shel0001");
    expect(sshCommand("rent_shel0001", "c0")).toBe("ssh -o ProxyCommand='c0mpute rent ssh-proxy rent_shel0001' -o ServerAliveInterval=30 c0@rent_shel0001");
  });

  test("a home node with no public address takes a shell; the renter gets the network way in", async () => {
    const { svc } = setup();
    const r = await svc.create(buyer, { kind: "shell", ssh_key: KEY });
    expect(r.password).toBeUndefined();
    // The node reports the shell kind, no host, and that it carries SSH over the network.
    const home = { ready: true, host: null, kinds: ["desktop", "shell"], free: 2, ssh_net: true, rentals: [] as unknown[] };
    const first = await svc.hostPoll(HOME, parseHostState(home)!);
    expect(first.rentals).toHaveLength(1);
    const secret = first.rentals[0]!.password!;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(first.rentals[0]).toMatchObject({ id: r.id, kind: "shell", ssh_key: KEY });
    // Running with no address.
    await svc.hostPoll(HOME, parseHostState({ ...home, rentals: [{ id: r.id, status: "running" }] })!);
    const up = await svc.get(buyer, r.id);
    expect(up.status).toBe("running");
    expect(up.address).toBeNull();
    expect(up.connect).toBe(`ssh -o ProxyCommand='c0mpute rent ssh-proxy ${r.id}' -o ServerAliveInterval=30 c0@${r.id}`);
    expect(up.ssh).toEqual({ host: HOME, token: shellToken(r.id, secret), proxy_command: `c0mpute rent ssh-proxy ${r.id}`, command: up.connect! });
    // The secret itself never reaches the renter.
    expect(JSON.stringify(up)).not.toContain(secret);
    // Ended: no way in is shown.
    await svc.stop(buyer, r.id);
    expect((await svc.get(buyer, r.id)).ssh).toBeUndefined();
  });

  test("a public host keeps its ssh -p line, and also gets the network way", async () => {
    const { svc } = setup();
    const r = await svc.create(buyer, { kind: "w3bs", ssh_key: KEY });
    const pub = { ready: true, host: "203.0.113.9", kinds: ["shell", "w3bs"], free: 2, ssh_net: true, rentals: [] as unknown[] };
    await svc.hostPoll(HOME, parseHostState(pub)!);
    await svc.hostPoll(HOME, parseHostState({ ...pub, rentals: [{ id: r.id, status: "running", address: "203.0.113.9:28004" }] })!);
    const up = await svc.get(buyer, r.id);
    expect(up.connect).toBe("ssh -p 28004 c0@203.0.113.9");
    expect(up.ssh?.host).toBe(HOME);
  });

  test("an order with no secret (made before this) never goes to a home node", async () => {
    const { svc, sql } = setup();
    const r = await svc.create(buyer, { kind: "shell", ssh_key: KEY });
    await sql.run("UPDATE rentals SET password = NULL WHERE id = ?", [r.id]);
    const home = { ready: true, host: null, kinds: ["shell"], free: 2, ssh_net: true, rentals: [] };
    expect((await svc.hostPoll(HOME, parseHostState(home)!)).rentals).toHaveLength(0);
    // A public host still takes it, and it is reached at its address only.
    const pub = { ...home, host: "203.0.113.9" };
    expect((await svc.hostPoll(HOME, parseHostState(pub)!)).rentals.map((x) => x.id)).toEqual([r.id]);
    await svc.hostPoll(HOME, parseHostState({ ...pub, rentals: [{ id: r.id, status: "running", address: "203.0.113.9:28000" }] })!);
    const up = await svc.get(buyer, r.id);
    expect(up.connect).toBe("ssh -p 28000 c0@203.0.113.9");
    expect(up.ssh).toBeUndefined();
  });

  test("an older node (no ssh_net) gets no secret, and the renter only its public address", async () => {
    const { svc } = setup();
    const r = await svc.create(buyer, { kind: "shell", ssh_key: KEY });
    const old = { ready: true, host: "203.0.113.9", kinds: ["shell"], free: 2, rentals: [] as unknown[] };
    const first = await svc.hostPoll(HOME, parseHostState(old)!);
    expect(first.rentals[0]).toMatchObject({ id: r.id, kind: "shell" });
    expect(first.rentals[0]!.password).toBeUndefined();
    await svc.hostPoll(HOME, parseHostState({ ...old, rentals: [{ id: r.id, status: "running", address: "203.0.113.9:28000" }] })!);
    const up = await svc.get(buyer, r.id);
    expect(up.connect).toBe("ssh -p 28000 c0@203.0.113.9");
    expect(up.ssh).toBeUndefined();
  });

  test("an older node (no ssh_net) is parsed as before", () => {
    expect(parseHostState({ ready: true, host: "203.0.113.9", kinds: ["shell"], free: 1, rentals: [] })!.ssh_net).toBe(false);
    expect(parseHostState({ ready: true, kinds: ["shell"], free: 1, ssh_net: "yes", rentals: [] })!.ssh_net).toBe(false);
  });
});
