// The app's own settings, ~/.c0mpute/desktop.json. Nothing secret lives here:
// MCP `${VAR}` values go in the safeStorage-encrypted secrets file.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { cleanProfile, type Profile } from "./fleet";
import { cleanRules, DEFAULT_RULES, type Rules, type RulesState } from "./rules";

export interface Settings {
  /** MCP servers whose tools run without asking each time. */
  mcpAllowed: string[];
  /** Skill folder names the agent does not see. */
  skillsDisabled: string[];
  /** Skill scripts run without asking (off by default). */
  skillScriptsAllowed: boolean;
  /** The built-in shell tool (off by default; every command is confirmed). */
  shellEnabled: boolean;
  agentModel: string;
  /** `c0mpute chat connect hosting --name <node>` kept running. */
  connectHosting: { enabled: boolean; name: string };
  /** Worker start flags the Node tab uses. */
  worker: { noStorage: boolean; noHosting: boolean; private: boolean; roles: string; cpuThreads: number; gpus: string };
  /** Media job ids seen in the chat, to keep polling across restarts. */
  mediaJobs: { kind: string; id: string; at: number }[];
  /** When this machine may take new work (schedule, only while idle, not on battery). */
  rules: Rules;
  /** A hold a rule placed on the node, kept so a restart of the app still releases it. */
  rulesHold: Pick<RulesState, "held" | "reason" | "how">;
  /** Start the node when the app opens (with start-on-login: after a reboot). */
  startNodeOnLaunch: boolean;
  /** Desktop notifications when a machine goes offline, comes back, or fails to update. */
  fleetNotifications: boolean;
  /** Saved bundles of node settings to push to a selection. */
  profiles: Profile[];
  /** The first-run setup card was finished or dismissed. */
  onboarded: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  mcpAllowed: [],
  skillsDisabled: [],
  skillScriptsAllowed: false,
  shellEnabled: false,
  agentModel: "",
  connectHosting: { enabled: false, name: "" },
  worker: { noStorage: false, noHosting: false, private: false, roles: "", cpuThreads: 0, gpus: "" },
  mediaJobs: [],
  rules: DEFAULT_RULES,
  rulesHold: { held: false, reason: "", how: null },
  startNodeOnLaunch: false,
  fleetNotifications: true,
  profiles: [],
  onboarded: false,
};

export function settingsPath(): string {
  return join(process.env.HOME || homedir(), ".c0mpute", "desktop.json");
}

export function loadSettings(path = settingsPath()): Settings {
  if (!existsSync(path)) return structuredClone(DEFAULT_SETTINGS);
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Settings>;
    return {
      ...structuredClone(DEFAULT_SETTINGS),
      ...raw,
      connectHosting: { ...DEFAULT_SETTINGS.connectHosting, ...(raw.connectHosting ?? {}) },
      worker: { ...DEFAULT_SETTINGS.worker, ...(raw.worker ?? {}) },
      rules: cleanRules(raw.rules),
      rulesHold: raw.rulesHold?.held && (raw.rulesHold.how === "pause" || raw.rulesHold.how === "stop") ? { held: true, reason: String(raw.rulesHold.reason ?? ""), how: raw.rulesHold.how } : { held: false, reason: "", how: null },
      profiles: (Array.isArray(raw.profiles) ? raw.profiles : []).map(cleanProfile).filter((p): p is Profile => p !== null).slice(0, 50),
    };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export function saveSettings(s: Settings, path = settingsPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}
