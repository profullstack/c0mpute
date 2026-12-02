import { describe, expect, test } from "bun:test";
import { parseShellConnect, pickShellNode, shellNodeOf, shellNodesText, type ShellNode } from "./shell-connect";

const ws = (ready: boolean, reason: string | null = null) => ({ listening: ready, ready, backend: ready ? "devvm" : null, reason });
const nodes: ShellNode[] = [
  { node: "ffig7P4J", label: "apps.buffalo.profullstack.com", online: true, workspace: ws(true) },
  { node: "AmaKBdpB", label: "seed.vienna.profullstack.com", online: true, workspace: ws(false, "no /dev/kvm") },
  { node: "sdNT3kCN", label: "vast-3060", online: false, workspace: ws(false) },
];

describe("/connect shell", () => {
  test("parses the forms, and leaves /connect hosting and /connect list alone", () => {
    expect(parseShellConnect("/connect shell")).toEqual({ node: null, off: false });
    expect(parseShellConnect("/connect shell apps")).toEqual({ node: "apps", off: false });
    expect(parseShellConnect("/CONNECT Shell off")).toEqual({ node: null, off: true });
    expect(parseShellConnect("/connect hosting dev2")).toBeNull();
    expect(parseShellConnect("/connect list")).toBeNull();
    expect(parseShellConnect("/connect shell a b")).toBeNull();
  });

  test("picks like /run: id, label, or the label's first part", () => {
    expect(pickShellNode(nodes, "apps.buffalo.profullstack.com")?.node).toBe("ffig7P4J");
    expect(pickShellNode(nodes, "apps")?.node).toBe("ffig7P4J");
    // 2026-12-02: `/connect shell apps.buffalo` said "no node".
    expect(pickShellNode(nodes, "apps.buffalo")?.node).toBe("ffig7P4J");
    expect(pickShellNode(nodes, "APPS.Buffalo.")?.node).toBe("ffig7P4J");
    expect(pickShellNode(nodes, "apps.buff")).toBeNull();
    expect(pickShellNode(nodes, "buffalo")).toBeNull();
    expect(pickShellNode(nodes, "ffig7p4j")?.node).toBe("ffig7P4J");
    expect(pickShellNode(nodes, "nope")).toBeNull();
  });

  test("shell_node is a node id or name, nothing else", () => {
    expect(shellNodeOf("ffig7P4J")).toBe("ffig7P4J");
    expect(shellNodeOf("apps.buffalo")).toBe("apps.buffalo");
    expect(shellNodeOf("a b")).toBeNull();
    expect(shellNodeOf(5)).toBeNull();
  });

  test("lists each node with whether it runs commands, and why not", () => {
    const t = shellNodesText(nodes, "ffig7P4J");
    expect(t).toContain("* apps.buffalo.profullstack.com");
    expect(t).toContain("ready (devvm)");
    expect(t).toContain("not ready: no /dev/kvm");
    expect(t).toContain("offline");
  });
});
