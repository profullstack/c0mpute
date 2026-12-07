import { describe, expect, test } from "bun:test";
import { parseLine } from "../commands.ts";
import { banLine, opRequest, opResultText, parseOpCommand } from "../network-ops.ts";

const PEER = "12D3KooWK9tFibPXoRih5r66qatAQL59vj5SWD53PJTLAmaKBdpB";

describe("operator slash commands", () => {
  test("/kick with a board id, a reason and a cooldown", () => {
    expect(parseOpCommand("/kick Ceu2zLno republish your dm key --cooldown 30")).toEqual({ action: "kick", node: "Ceu2zLno", reason: "republish your dm key", cooldown_s: 30 });
    expect(parseOpCommand("/kick Ceu2zLno")).toEqual({ action: "kick", node: "Ceu2zLno", reason: null });
  });

  test("/ban with a full peer id and a duration", () => {
    expect(parseOpCommand(`/ban ${PEER} spam bids --for 7d`)).toEqual({ action: "ban", node: PEER, reason: "spam bids", duration: "7d" });
  });

  test("/unban and /bans", () => {
    expect(parseOpCommand("/unban Ceu2zLno")).toEqual({ action: "unban", node: "Ceu2zLno" });
    expect(parseOpCommand("/bans")).toEqual({ action: "bans", all: false });
    expect(parseOpCommand("/bans all")).toEqual({ action: "bans", all: true });
  });

  test("bad input is a usage line, other lines are not operator commands", () => {
    expect(typeof parseOpCommand("/kick")).toBe("string");
    expect(typeof parseOpCommand("/ban zLno")).toBe("string");
    expect(typeof parseOpCommand("/kick Ceu2zLno --cooldown 99999")).toBe("string");
    expect(typeof parseOpCommand("/ban Ceu2zLno --for soon")).toBe("string");
    expect(parseOpCommand("/banana")).toBeNull();
    expect(parseOpCommand("kick Ceu2zLno")).toBeNull();
  });

  test("parseLine routes them", () => {
    expect(parseLine("/kick Ceu2zLno")).toEqual({ kind: "op", op: { action: "kick", node: "Ceu2zLno", reason: null } });
    expect(parseLine("/ban")?.kind).toBe("error");
  });

  test("requests match the API", () => {
    expect(opRequest({ action: "kick", node: "Ceu2zLno", reason: "x" })).toEqual({ path: "/api/v1/network/kick", method: "POST", body: { node: "Ceu2zLno", reason: "x" } });
    expect(opRequest({ action: "unban", node: "Ceu2zLno" }).method).toBe("DELETE");
    expect(opRequest({ action: "bans", all: true }).path).toBe("/api/v1/network/bans?all=1");
  });

  test("answers read like IRC", () => {
    const b = { node: "Ceu2zLno", kind: "ban", reason: "spam", by: "anthony", created_at: "t", expires_at: null, state: "active" };
    expect(banLine(b)).toBe("Ceu2zLno ban  spam  by anthony at t  until unbanned");
    expect(opResultText({ action: "bans", all: false }, { bans: [] })).toBe("no bans");
    expect(opResultText({ action: "kick", node: "Ceu2zLno", reason: null }, { ban: { node: "Ceu2zLno" }, cooldown_s: 60 })).toContain("reconnect after 60s");
  });
});
