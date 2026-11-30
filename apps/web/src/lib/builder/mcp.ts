// MCP tools for rent-a-builder (DIP 0042): rent_builder, list_builders,
// builder_status, builder_control, builder_files. Thin over the same service
// as /api/v1/builders. Starting one needs confirm_charge: true, so an agent
// says how it is billed before it rents.

import { BuilderError, DEFAULT_CAP_USD, MARKUP, type Buyer, type BuilderService } from "./service";

const BILLING = `billed at ${MARKUP}x what each run costs us (the network's posted price for the model tokens, plus builder server time, sandboxed container time and deploy), from the c0mpute balance, with a total spend cap you set (cap_usd, default $${DEFAULT_CAP_USD}); a run that does nothing costs nothing`;

export const BUILDER_TOOLS = [
  {
    name: "rent_builder",
    description: `Rent an AI developer on c0mpute to build and ship a small static web app (HTML, CSS, JavaScript, optionally a PWA, with unit tests): it plans the files, writes them with models on the c0mpute network, checks them in a sandboxed container, fixes what fails, deploys the site to c0mpute hosting and reports each step. ${BILLING}. Tell the person how it is billed and pass confirm_charge: true. The build starts within a minute; poll builder_status for steps, the live URL and the cost lines.`,
    inputSchema: {
      type: "object",
      properties: {
        description: { type: "string", minLength: 20, maxLength: 4000, description: "what to build: who it is for, what it does, the pages" },
        name: { type: "string", description: "the app's name" },
        stack: { type: "object", description: "a selection from profullstack.com/stack/build: {name, surfaces, modules}" },
        cap_usd: { type: "number", minimum: 0.5, maximum: 500, description: "total spend cap in USD" },
        confirm_charge: { type: "boolean", description: `true: the person agreed to ${MARKUP}x cost billing up to cap_usd` },
      },
      required: ["description", "confirm_charge"],
    },
    annotations: { title: "Rent a builder", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "list_builders",
    description: "This account's rented builders: status, live URL, spend against the cap.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "List builders", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "builder_status",
    description: "One builder with its runs: plan, steps, test results, deploy (live URL), each run's cost lines (inference, workspace, containers, deploy) and charge.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { title: "Builder status and report", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "builder_files",
    description: "The app's source files ({path, text}), to put in a repo. `c0mpute rent builder pull <id> <dir> --push` does that and pushes to the person's own c0mpute git repo.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { title: "Builder source", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "builder_control",
    description: "run (with instruction: the change to make; starts a billed run), pause, resume, stop, or cap (set cap_usd).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, action: { type: "string", enum: ["run", "pause", "resume", "stop", "cap"] }, instruction: { type: "string" }, cap_usd: { type: "number" } },
      required: ["id", "action"],
    },
    annotations: { title: "Control a builder", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
];
export const BUILDER_TOOL_NAMES = new Set(BUILDER_TOOLS.map((t) => t.name));

export async function builderTool(name: string, args: Record<string, unknown>, user: Buyer, svc: BuilderService): Promise<{ text: string; isError?: boolean }> {
  const out = (v: unknown) => ({ text: JSON.stringify(v, null, 2) });
  try {
    switch (name) {
      case "rent_builder": {
        if (args.confirm_charge !== true) return { text: `Not rented: tell the person it is ${BILLING}, then call again with confirm_charge: true.`, isError: true };
        const { confirm_charge: _c, ...body } = args;
        return out(await svc.create(user, body));
      }
      case "list_builders":
        return out(await svc.list(user));
      case "builder_status":
        return out(await svc.get(user, String(args.id ?? "")));
      case "builder_files":
        return out(await svc.files(user, String(args.id ?? "")));
      case "builder_control":
        return out(await svc.control(user, String(args.id ?? ""), { action: args.action, instruction: args.instruction, cap_usd: args.cap_usd }));
    }
    return { text: `unknown tool: ${name}`, isError: true };
  } catch (e) {
    if (e instanceof BuilderError) return { text: JSON.stringify({ error: e.code, message: e.message, ...e.extra }), isError: true };
    return { text: e instanceof Error ? e.message : String(e), isError: true };
  }
}
