import { describe, expect, test } from "bun:test";
import { parseShellConnect, pickShellNode, shellNodesText, type ShellNode } from "./shell-connect";

const nodes: ShellNode[] = [
  { peer_id: "12D3KooWAbCdEfGhJkLmNoPqRsTuVwXyZ1234567890ffig7P4J", node: "ffig7P4J", label: "apps.buffalo.profullstack.com", online: true, ready: true },
  { peer_id: "12D3KooWAbCdEfGhJkLmNoPqRsTuVwXyZ1234567890fdxBAdC8", node: "fdxBAdC8", label: "bonita.losgatos.profullstack.com", online: true, ready: false },
];

describe("/connect shell", () => {
  test("parses the forms, and leaves /connect hosting alone", () => {
    expect(parseShellConnect("/connect shell")).toEqual({ node: null, off: false });
    expect(parseShellConnect("/connect shell apps.buffalo")).toEqual({ node: "apps.buffalo", off: false });
    expect(parseShellConnect("/CONNECT Shell off")).toEqual({ node: null, off: true });
    expect(parseShellConnect("/connect hosting dev2")).toBeNull();
    expect(parseShellConnect("/connect dev2")).toBeNull();
    expect(parseShellConnect("/connect shell a b")).toBeNull();
  });

  test("picks by label, label prefix, short id or peer id", () => {
    expect(pickShellNode(nodes, "apps.buffalo.profullstack.com")?.node).toBe("ffig7P4J");
    expect(pickShellNode(nodes, "bonita")?.node).toBe("fdxBAdC8");
    expect(pickShellNode(nodes, "FFIG7P4J")?.node).toBe("ffig7P4J");
    expect(pickShellNode(nodes, nodes[1].peer_id)?.node).toBe("fdxBAdC8");
    expect(pickShellNode(nodes, "nope")).toBeNull();
  });

  test("lists the nodes with the chosen one starred and who is ready", () => {
    const t = shellNodesText(nodes, nodes[0].peer_id);
    expect(t).toContain("* apps.buffalo.profullstack.com");
    expect(t).toContain("ready");
    expect(t).toContain("owner_exec off");
  });
});
