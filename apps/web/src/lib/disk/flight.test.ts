import { describe, expect, test } from "bun:test";
import { createFlight } from "./flight";

/** A build that stays open until the test lets it finish. */
function gate<T>(value: T) {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  let calls = 0;
  return {
    build: async () => {
      calls++;
      await opened;
      return value;
    },
    open,
    calls: () => calls,
  };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("disk report flight", () => {
  test("a poll that arrives while the same report is building does not start a second build", async () => {
    const flight = createFlight<string>();
    const g = gate("report");
    const polls = [flight("u1:30d", g.build), flight("u1:30d", g.build), flight("u1:30d", g.build)];
    await tick();
    expect(g.calls()).toBe(1);
    g.open();
    expect(await Promise.all(polls)).toEqual(["report", "report", "report"]);
  });

  test("nothing is kept once a build settles: the next poll builds again", async () => {
    const flight = createFlight<number>();
    let n = 0;
    expect(await flight("k", async () => ++n)).toBe(1);
    expect(await flight("k", async () => ++n)).toBe(2);
  });

  test("a failed build fails everyone waiting on it and is not remembered", async () => {
    const flight = createFlight<string>();
    const boom = () => Promise.reject(new Error("ledger down"));
    const [a, b] = await Promise.allSettled([flight("k", boom), flight("k", boom)]);
    expect(a.status).toBe("rejected");
    expect(b.status).toBe("rejected");
    expect(await flight("k", async () => "ok")).toBe("ok");
  });

  test("at most `max` different reports build at once; the rest wait their turn", async () => {
    const flight = createFlight<string>(2);
    const gates = ["a", "b", "c", "d"].map((k) => gate(k));
    const all = gates.map((g, i) => flight(`u${i}:30d`, g.build));
    await tick();
    expect(gates.map((g) => g.calls())).toEqual([1, 1, 0, 0]);
    gates[0]!.open();
    await tick();
    expect(gates.map((g) => g.calls())).toEqual([1, 1, 1, 0]);
    gates[1]!.open();
    gates[2]!.open();
    await tick();
    expect(gates.map((g) => g.calls())).toEqual([1, 1, 1, 1]);
    gates[3]!.open();
    expect(await Promise.all(all)).toEqual(["a", "b", "c", "d"]);
  });

  test("a build that throws gives its slot back", async () => {
    const flight = createFlight<string>(1);
    await flight("a", () => Promise.reject(new Error("x"))).catch(() => {});
    expect(await flight("b", async () => "ran")).toBe("ran");
  });
});
