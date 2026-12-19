#!/usr/bin/env bun
// Local preview for operators on older releases. Keep authentication in the
// installed CLI and use the full account view, even when planning one tag.
import { parseArgs } from "node:util";
import { fleetPlan } from "../apps/web/src/lib/accounts/fleet-plan";

const usage = "bun bin/fleet-plan.ts <node... | --tag rack-a | --all> [--json]";
try {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: { all: { type: "boolean" }, tag: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    console.log(usage);
    process.exit(0);
  }
  if (Number(!!values.all) + Number(!!values.tag) + Number(!!positionals.length) !== 1) throw Error(usage);
  const r = Bun.spawnSync(["c0mpute", "fleet", "ls", "--archived", "--json"], { stderr: "pipe" });
  if (!r.success) throw Error(r.stderr.toString().trim() || "Could not read the fleet. Check c0mpute login.");
  const { nodes } = JSON.parse(r.stdout.toString());
  if (!Array.isArray(nodes)) throw Error("Expected a fleet list from c0mpute.");
  const result = fleetPlan(nodes, { nodes: positionals.length ? positionals : undefined, all: values.all, tag: values.tag });
  if ("error" in result) throw Error(result.error);
  console.log(values.json ? JSON.stringify(result, null, 2) : result.summary);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
