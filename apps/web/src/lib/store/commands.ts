// `/plugin ...` store commands, the same in the web chat, the TUI and
// `c0mpute chat` because the server answers them (lib/store/chat.ts). Pure
// and client-safe: the web chat imports it to know which lines to send.
//
//   /plugin marketplace add <owner/repo | git URL | marketplace.json URL>
//   /plugin marketplace list | remove <name> | update [name]
//   /plugin install <name>[@marketplace] [--force]
//   /plugin uninstall <name>
//   /plugin list                 installed store plugins
//   /plugin search <query>       the store
//   /plugin info <name>[@marketplace]
//   /plugin env <name> [KEY --clear]
//
// The older chat-plugin verbs (remote MCP servers) keep their meaning:
// `/plugin add|ls|rm|on|off|connect|key|rename|paper|live`, and
// `/plugin install https://…` is still "add this MCP server".

export type StoreCommand =
  | { verb: "marketplace-add"; source: string }
  | { verb: "marketplace-list" }
  | { verb: "marketplace-remove"; name: string }
  | { verb: "marketplace-update"; name: string | null }
  | { verb: "install"; name: string; marketplace: string | null; force: boolean }
  | { verb: "uninstall"; name: string }
  | { verb: "list" }
  | { verb: "search"; q: string }
  | { verb: "info"; name: string; marketplace: string | null }
  | { verb: "env"; name: string; clear: string | null }
  | { verb: "help"; error?: string };

const NAME = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const STORE_VERBS = new Set(["marketplace", "marketplaces", "market", "install", "i", "uninstall", "list", "search", "find", "info", "show", "env", "store"]);

export const STORE_HELP = [
  "/plugin marketplace add <owner/repo | git URL | marketplace.json URL>   add a plugin marketplace (scanned before anything is listed)",
  "/plugin marketplace list | remove <name> | update [name]",
  "/plugin install <name>[@marketplace] [--force]   install a store plugin (skills, commands, MCP servers)",
  "/plugin uninstall <name>",
  "/plugin list                     your installed store plugins",
  "/plugin search <query>           search the c0mpute plugin store (c0mpute.com/store)",
  "/plugin info <name>              listing, signals and the security scan",
  "/plugin env <name>               which env vars it needs (set them at c0mpute.com/store/<name>, never in chat)",
].join("\n");

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean);

function nameAt(raw: string | undefined): { name: string; marketplace: string | null } | null {
  if (!raw) return null;
  const [n, m] = raw.toLowerCase().split("@");
  if (!NAME.test(n) || (m !== undefined && !NAME.test(m))) return null;
  return { name: n, marketplace: m ?? null };
}

/** True when this `/plugin …` line is a store command (the server answers it). */
export function isStoreLine(text: string): boolean {
  const m = /^\/plugins?\s+(\S+)(?:\s+(\S+))?/i.exec(String(text ?? "").trim());
  if (!m) return false;
  const verb = m[1].toLowerCase();
  if (!STORE_VERBS.has(verb)) return false;
  // `/plugin install https://…` (and `i https://…`) is the older "add a remote MCP server".
  if ((verb === "install" || verb === "i") && m[2] && /^https?:\/\//i.test(m[2])) return false;
  return true;
}

export function parseStoreCommand(text: string): StoreCommand | null {
  const t = String(text ?? "").trim();
  if (!isStoreLine(t)) return null;
  const w = words(t).slice(1);
  const verb = w[0].toLowerCase();
  const rest = w.slice(1);
  switch (verb) {
    case "marketplace":
    case "marketplaces":
    case "market": {
      const sub = (rest[0] ?? "list").toLowerCase();
      if (sub === "add") return rest[1] ? { verb: "marketplace-add", source: rest[1] } : { verb: "help", error: "usage: /plugin marketplace add <owner/repo | git URL | marketplace.json URL>" };
      if (sub === "list" || sub === "ls") return { verb: "marketplace-list" };
      if (sub === "remove" || sub === "rm") {
        const n = nameAt(rest[1]);
        return n ? { verb: "marketplace-remove", name: n.name } : { verb: "help", error: "usage: /plugin marketplace remove <name>" };
      }
      if (sub === "update" || sub === "refresh") {
        if (!rest[1]) return { verb: "marketplace-update", name: null };
        const n = nameAt(rest[1]);
        return n ? { verb: "marketplace-update", name: n.name } : { verb: "help", error: "usage: /plugin marketplace update [name]" };
      }
      return { verb: "help", error: `unknown /plugin marketplace command "${sub}"` };
    }
    case "install":
    case "i": {
      const force = rest.some((x) => x === "--force" || x === "-f");
      const n = nameAt(rest.find((x) => !x.startsWith("-")));
      return n ? { verb: "install", name: n.name, marketplace: n.marketplace, force } : { verb: "help", error: "usage: /plugin install <name>[@marketplace] [--force]" };
    }
    case "uninstall": {
      const n = nameAt(rest[0]);
      return n ? { verb: "uninstall", name: n.name } : { verb: "help", error: "usage: /plugin uninstall <name>" };
    }
    case "list":
      return { verb: "list" };
    case "search":
    case "find":
      return { verb: "search", q: rest.join(" ").slice(0, 200) };
    case "info":
    case "show": {
      const n = nameAt(rest[0]);
      return n ? { verb: "info", name: n.name, marketplace: n.marketplace } : { verb: "help", error: "usage: /plugin info <name>[@marketplace]" };
    }
    case "env": {
      const n = nameAt(rest[0]);
      if (!n) return { verb: "help", error: "usage: /plugin env <name> [KEY --clear]" };
      // A value typed into the chat would be saved with the conversation: refused.
      if (rest.length > 1 && !(rest.length === 3 && /^--?(clear|rm)$/.test(rest[2]))) {
        return { verb: "help", error: `do not type secrets into the chat (they are saved with the conversation): set them at https://c0mpute.com/store/${n.name}` };
      }
      return { verb: "env", name: n.name, clear: rest.length === 3 ? rest[1] : null };
    }
    case "store":
      return { verb: "help" };
  }
  return null;
}
