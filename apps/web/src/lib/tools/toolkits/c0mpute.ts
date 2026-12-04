// Executors for the `c0mpute` toolkit (specs in ./specs.ts).

import { ToolError, type ExecCtx } from "../executors";
import { BROWSER_PRICE_USD_PER_MINUTE, MAC_MARKUP, MAX_DAYS, PRICE_USD_PER_DAY, W3BS_PRICE_USD_PER_DAY } from "../../rentals/service";
import { withRef } from "./owned";

type Args = Record<string, unknown>;

const net = (ctx: ExecCtx) => {
  if (!ctx.network) throw new ToolError("the c0mpute network tools are not wired on this server", 503, "unavailable");
  return ctx.network;
};

const C = "https://c0mpute.com";
const link = (path: string) => withRef(`${C}${path}`);

export type RentItem = { id: string; name: string; what: string; price: string; cli: string; link: string; aliases: string[] };

/**
 * The rent-a-* menu. Prices are only the ones the code fixes (rentals,
 * exec); everything sold by auction or by the network's posted token price
 * says so rather than quoting a number. Never claims GPU availability.
 */
export function rentMenu(): RentItem[] {
  return [
    {
      id: "rent-an-ai",
      name: "rent-an-ai",
      what: "An OpenAI-compatible chat API (base_url https://c0mpute.com/v1, c0k_ key) on the network's open models, with server-run tools and an MCP endpoint.",
      price: "the network's posted per-token price, from your balance; 25 free tool calls a day",
      cli: "c0mpute chat login && c0mpute chat",
      link: link("/solutions/chat-api"),
      aliases: ["ai", "chat", "api", "llm", "inference"],
    },
    {
      id: "rent-a-gpu",
      name: "rent-a-gpu",
      what: "GPU jobs and fine-tunes as sealed-bid auctions: you set a price cap, the lowest bid wins, the result comes back with a receipt. Capacity depends on which GPU nodes are online.",
      price: "your --max-price cap; you pay the winning bid",
      cli: "c0mpute train lora --base Qwen/Qwen2.5-0.5B-Instruct --dataset data.jsonl --max-price 1 --yes",
      link: link("/market"),
      aliases: ["gpu", "train", "fine-tune", "finetune", "market"],
    },
    {
      id: "rent-a-shell",
      name: "rent-a-shell",
      what: "A Linux shell (1 vCPU, 1 GiB, Alpine) you SSH into with your own key.",
      price: `$${PRICE_USD_PER_DAY}/day, 1-${MAX_DAYS} days, charged once the box is up`,
      cli: "c0mpute rent shell --days 1",
      link: link("/rent/shell"),
      aliases: ["shell", "ssh", "box"],
    },
    {
      id: "rent-a-desktop",
      name: "rent-a-desktop",
      what: "A Linux desktop (Debian + Xfce, 2 vCPU, 4 GiB) on your phone or in any browser, over the c0mpute network.",
      price: "120 minutes free a day, then from $0.20/hour billed by the 5 minutes",
      cli: "c0mpute rent desktop --minutes 120",
      link: link("/rent/desktop"),
      aliases: ["desktop", "vnc", "linux"],
    },
    {
      id: "rent-a-w3bs",
      name: "rent-a-W3BS-OS box",
      what: "A W3BS OS box (1 vCPU, 1 GiB) you SSH into with your own key: zsh, the w3bs CLI, node and git; install any package from w3bs.org/packages.",
      price: `$${W3BS_PRICE_USD_PER_DAY}/day, 1-${MAX_DAYS} days, charged once the box is up`,
      cli: "c0mpute rent w3bs --days 1",
      link: link("/rent/w3bs"),
      aliases: ["w3bs", "w3bs-os", "w3bs os"],
    },
    {
      id: "rent-a-mac",
      name: "rent-a-mac",
      what: "A macOS VM on a dedicated Apple silicon Mac for building and testing software, when one is free.",
      price: `${MAC_MARKUP}x our cost per day (today's price on the page)`,
      cli: "c0mpute rent mac --days 1 --accept-apple-sla",
      link: link("/rent/mac"),
      aliases: ["mac", "macos", "apple"],
    },
    {
      id: "remote-browser",
      name: "remote browser",
      what: "TronBrowser on a c0mpute node: watch and drive it from any device, share a live view, or drive it from code over CDP.",
      price: `$${BROWSER_PRICE_USD_PER_MINUTE}/minute while it runs`,
      cli: "c0mpute rent browser --minutes 30",
      link: link("/rent/browser"),
      aliases: ["browser", "cdp", "tronbrowser"],
    },
    {
      id: "rent-a-vps",
      name: "rent-a-vps (apps)",
      what: "Deploy an API or app (with state) to the network from a directory or git push.",
      price: "see the page",
      cli: "c0mpute apps deploy ./api --name api --port 8080",
      link: link("/solutions/apps"),
      aliases: ["vps", "app", "apps", "deploy", "server"],
    },
    {
      id: "rent-a-host",
      name: "rent-a-host",
      what: "Static sites and blogs on the network, on a c0mpute URL or your own domain.",
      price: "see the page",
      cli: "c0mpute hosting publish ./public --name my-site",
      link: link("/solutions/hosting"),
      aliases: ["host", "hosting", "site", "static", "website"],
    },
    {
      id: "storage",
      name: "storage",
      what: "Files encrypted on your machine and stored as 3 self-healing copies on network nodes.",
      price: "see the page",
      cli: "c0mpute storage put ./file",
      link: link("/getting-started"),
      aliases: ["storage", "files", "backup", "s3"],
    },
    {
      id: "exec",
      name: "exec",
      what: "Run one shell command on a node and get stdout, stderr and the exit code (what moshscript's $(cmd) runs on).",
      price: "$0.001 a run plus $0.0001 a second, with a spend cap",
      cli: "c0mpute exec -- uname -sm",
      link: link("/solutions/exec"),
      aliases: ["exec", "run", "command", "moshscript"],
    },
  ];
}

const s = (v: unknown, name: string, max: number) => {
  if (typeof v !== "string" || !v.trim()) throw new ToolError(`${name} is required`);
  if (v.length > max) throw new ToolError(`${name} is longer than ${max} characters`);
  return v.trim();
};

export const C0MPUTE_EXECUTORS: Record<string, (a: Args, ctx: ExecCtx) => Promise<unknown>> = {
  async "c0mpute.ask"(a, ctx) {
    if (!ctx.user) throw new ToolError("c0mpute.ask is billed to your c0mpute balance: call it with a c0k_ key or a signed-in session (https://c0mpute.com/account)", 401, "sign_in_required");
    const max = typeof a.max_tokens === "number" ? Math.min(4000, Math.max(16, Math.floor(a.max_tokens))) : 800;
    const r = await net(ctx)
      .ask(ctx.user, { prompt: s(a.prompt, "prompt", 50_000), system: typeof a.system === "string" ? a.system.slice(0, 8000) : undefined, model: typeof a.model === "string" && a.model.trim() ? a.model.trim() : null, max_tokens: max })
      .catch((e) => {
        const msg = e instanceof Error ? e.message : String(e);
        throw new ToolError(msg, /balance|top up|payment/i.test(msg) ? 402 : 502, /balance|top up|payment/i.test(msg) ? "payment_required" : "upstream");
      });
    return { answer: r.text, model: r.model, provider: r.provider, billed: r.billed };
  },
  async "c0mpute.models"(a, ctx) {
    const n = net(ctx);
    const ids = await n.models().catch((e) => {
      throw new ToolError(`the model list is unavailable: ${e instanceof Error ? e.message : e}`, 502, "upstream");
    });
    const rows = ids.map((id) => ({ id, tool_call: n.supportsTools(id) })).filter((m) => a.tools_only !== true || m.tool_call);
    return {
      router: ["auto", "auto:fast", "auto:standard", "auto:high", "auto:max"],
      models: rows,
      count: rows.length,
      api: "https://c0mpute.com/v1 (OpenAI-compatible; GET /v1/models)",
      link: link("/solutions/chat-api"),
    };
  },
  async "c0mpute.rent_menu"(a) {
    const all = rentMenu();
    const want = typeof a.item === "string" ? a.item.trim().toLowerCase().replace(/^rent-an?-/, "") : "";
    const items = want ? all.filter((i) => i.id.includes(want) || i.aliases.some((x) => x === want || x.startsWith(want))) : all;
    return {
      items: items.map(({ aliases, ...rest }) => (void aliases, rest)),
      install: "curl -fsSL https://c0mpute.com/install.sh | sh && c0mpute login",
      pay: "one CoinPay sign-in; credit from your c0mpute balance (crypto via CoinPay)",
      link: link("/rent"),
      ...(want && !items.length ? { note: `no item matches "${a.item}"; the menu has ${all.map((i) => i.id).join(", ")}` } : {}),
    };
  },
  async "c0mpute.status"(_a, ctx) {
    const st = await net(ctx).status().catch((e) => {
      throw new ToolError(`network status is unavailable: ${e instanceof Error ? e.message : e}`, 502, "upstream");
    });
    return { ...(st as Record<string, unknown>), links: { status: link("/status"), nodes: link("/nodes"), run_a_node: link("/books/run-a-c0mpute-node") } };
  },
};
