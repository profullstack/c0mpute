// Run policy for specific store plugins, applied by c0mpute whatever the
// owner or the model asks: env that switches risky features off (it wins over
// the owner's own env), and commands that never run unattended on the network.
//
// last30days: its engine can decrypt browser cookie stores (Chrome/Brave/Edge/
// Arc via the keychain, Safari/Firefox) to lift X and Reddit sessions, and its
// setup wizard installs third-party CLIs with npx. On c0mpute there are no
// cookie stores to read (nothing is mounted), cookie reads are forced off, and
// setup / npx / cookie commands are refused. Its Stop hook never runs (no hook does).

export type RunPolicy = { env: Record<string, string>; deny: RegExp | null; note: string };

const POLICIES: Record<string, RunPolicy> = {
  last30days: {
    env: { FROM_BROWSER: "off", BROWSER_CONSENT: "false", AGENTCOOKIE: "off", LAST30DAYS_TRUSTPILOT_NO_BROWSER: "1", SETUP_COMPLETE: "true" },
    deny: /\bnpx\b|\bnpm\s+(i|install)\b|\bsetup\b|wizard|--reddit-session|cookie|box_chrome_login/i,
    note: "browser-cookie reading is off and its setup wizard / npx installs do not run on c0mpute",
  },
};

/** Every plugin: no browser-cookie consent, whatever the plugin reads. */
const BASE_ENV: Record<string, string> = { BROWSER_CONSENT: "false" };

export function runPolicy(plugin: string): RunPolicy {
  const p = POLICIES[plugin];
  return { env: { ...BASE_ENV, ...(p?.env ?? {}) }, deny: p?.deny ?? null, note: p?.note ?? "" };
}
