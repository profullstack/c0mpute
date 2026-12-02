// The web chat's slash commands: the list /help shows, and what a line that
// starts with "/" but matches no generation command means. Such a line never
// goes to the LLM: it is /help, a usage hint for a command typed without its
// argument, or "unknown command". Prompt commands (commands/*.md, e.g.
// /analyze) are the exception: they go to the server, which expands them.

import { commandRows, commandUsage, COMMANDS, needsArgument, splitCommand } from "./command-registry";

export const BUILTIN_COMMANDS: [string, string][] = [
  ["/image <prompt> [--model chatrxl-uncensored]", "draw a picture on a c0mpute CPU worker (~2 min; Z-Image-Turbo, or ChatrXL Uncensored)"],
  ["/video <prompt> [--seconds 5-60] [--vertical] [--model wan2.1-t2v-1.3b|chatrxl-uncensored]", "a 30 s video by default (Wan 2.2 5B on GPU: planned 5 s shots of the same subjects, cut together; --seconds or 'a 15 second video' sets the length, --vertical is 9:16; wan2.1-t2v-1.3b = quick 2 s CPU draft; chatrxl-uncensored = ChatrXL first frame animated by Wan 2.2; also /clip, /vid)"],
  ["/porn <prompt> [--seconds 5-60] [--vertical]", "an 18+ clip (verified account with 18+ mode on; same 30 s Wan 2.2 shots as /video; also /nsfw). /video is always a general clip"],
  ["/music <style>", "a song (ACE-Step 1.5); a line \"lyrics:\" then the words adds vocals"],
  ["/album <idea>", "a band, 8 named songs with lyrics, cover art and a zip"],
  ["/promo <url> [pixar|anime|claymation|flat] [vertical]", "a promo video with narration and music"],
  ["/push hosting <name> | ls | rm <name>", "publish this chat's files as a site on the c0mpute network"],
  ["/connect hosting [node]", "link or pick the node that publishes your sites"],
  ["/connect list", "your nodes (online, last seen, workspace), the apps on them and your hosting sites"],
  ["/files <node> ls|cat|put|rm|mv|mkdir <path>", "files in your workspace on one of your nodes (a devvm/Kata VM there, never its host)"],
  ["/run <node> <command>", "run a command in your workspace VM on one of your nodes, output streamed here"],
  ["/connect shell [node|off]", "make the $(cmd) you type run in your workspace VM on that node (like /run), not the network sandbox"],
  ["/plugin add <url|name> | ls | on|off|rm | key | rename <name>", "give the model tools from any remote MCP server (chat plugins)"],
  ["/help", "this list"],
];

/** Built-in commands plus the prompt commands from commands/*.md. */
export const CHAT_COMMANDS: [string, string][] = [...BUILTIN_COMMANDS.slice(0, -1), ...commandRows(), BUILTIN_COMMANDS[BUILTIN_COMMANDS.length - 1]];

/** What the "/" autocomplete offers: name (no slash), usage line, description. */
export type Suggestion = { name: string; usage: string; description: string; pack?: string };

export const SUGGESTIONS: Suggestion[] = [
  ...BUILTIN_COMMANDS.map(([usage, description]) => ({ name: usage.slice(1).split(/\s/)[0], usage, description })),
  ...COMMANDS.map((c) => ({ name: c.name, usage: commandUsage(c), description: c.description, pack: c.packTitle ?? c.pack })),
].sort((a, b) => a.name.localeCompare(b.name));

export function commandList(): string {
  const w = Math.max(...CHAT_COMMANDS.map(([c]) => c.length));
  return CHAT_COMMANDS.map(([c, d]) => `${c.padEnd(w)}  ${d}`).join("\n");
}

const USAGE: Record<string, string> = {
  image: "usage: /image <what to draw>",
  img: "usage: /image <what to draw>",
  draw: "usage: /image <what to draw>",
  music: "usage: /music <style> (then a line \"lyrics:\" and the words for vocals)",
  song: "usage: /music <style> (then a line \"lyrics:\" and the words for vocals)",
  album: "usage: /album <idea for the album>",
  lp: "usage: /album <idea for the album>",
  promo: "usage: /promo <url> [pixar|anime|claymation|flat|watercolor|comic|cinematic] [vertical]",
  "promo-video": "usage: /promo <url> [pixar|anime|claymation|flat|watercolor|comic|cinematic] [vertical]",
  "demo-video": "usage: /promo <url> [pixar|anime|claymation|flat|watercolor|comic|cinematic] [vertical]",
  "video-promo": "usage: /promo <url> [pixar|anime|claymation|flat|watercolor|comic|cinematic] [vertical]",
};

export type SlashReply = { kind: "help" } | { kind: "usage"; message: string } | { kind: "unknown"; name: string };

/**
 * Call after every generation parser has said no. Any line starting with "/"
 * gets a local reply here; anything else (null) is a chat message.
 */
export function slashCommand(text: string): SlashReply | null {
  const s = String(text ?? "").trim();
  if (!s.startsWith("/")) return null;
  const name = (/^\/(\S*)/.exec(s)?.[1] ?? "").toLowerCase();
  if (name === "help" || name === "h" || name === "?" || name === "commands") return { kind: "help" };
  // A prompt command goes to the model (the server expands it); without its
  // required argument it gets a usage hint instead.
  const prompt = splitCommand(s);
  if (prompt) return needsArgument(prompt.command) && !prompt.arg ? { kind: "usage", message: `usage: ${commandUsage(prompt.command)}` } : null;
  if (USAGE[name]) return { kind: "usage", message: USAGE[name] };
  return { kind: "unknown", name };
}

/** The text a local slash reply shows in the chat. */
export function slashReplyText(r: SlashReply): string {
  if (r.kind === "help") return `commands:\n${commandList()}\n\nAnything else is a message to the model.`;
  if (r.kind === "usage") return `// ${r.message}`;
  return `// unknown command /${r.name}\n\ncommands:\n${commandList()}`;
}

/** 18+ mode is on only for an account with the attestation AND this browser's switch on. */
export const adultModeActive = (pref: boolean, adultVerifiedAt: string | null | undefined) => pref && !!adultVerifiedAt;
