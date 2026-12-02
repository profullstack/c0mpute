// Connection secrets at rest: AES-256-GCM with a 32-byte key from
// C0MPUTE_CONNECTIONS_KEY (hex, base64 or base64url), injected at deploy and
// never committed. Every sealed value carries its row as additional data
// (owner | connection id | column), so a ciphertext copied onto another
// person's row, or into another column, does not open.

import { pluginKey, seal, unseal } from "../chat/plugin-store";

export class ConnectionsKeyError extends Error {
  status = 503;
  constructor() {
    super("linked accounts are not configured on this server (C0MPUTE_CONNECTIONS_KEY)");
  }
}

/** The key from its env value, or null when absent or not 32 bytes. */
export const connectionsKey = (raw: string | undefined): Buffer | null => pluginKey(raw);

export const secretAad = (owner: string, id: string, column: string) => `tools|${owner}|${id}|${column}`;

export function sealSecret(key: Buffer | null, plain: string, aad: string): string {
  if (!key) throw new ConnectionsKeyError();
  return seal(key, plain, aad);
}

/** The plaintext, or null when the key is wrong, the row does not match or the value was tampered with. */
export function openSecret(key: Buffer | null, sealed: string, aad: string): string | null {
  if (!key) throw new ConnectionsKeyError();
  return unseal(key, sealed, aad);
}

const SECRET_KEY = /(token|secret|password|passwd|authorization|api[_-]?key|cookie|credential|private[_-]?key|session)/i;

/**
 * Arguments as they may be written to the audit log: keys that look like
 * credentials are replaced, long strings are cut, depth and size are capped.
 */
export function stripSecrets(v: unknown, depth = 0): unknown {
  if (depth > 4) return "[…]";
  if (typeof v === "string") return v.length > 300 ? `${v.slice(0, 300)}…(${v.length} chars)` : v;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => stripSecrets(x, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 40)) {
      out[k] = SECRET_KEY.test(k) ? "[secret]" : stripSecrets(x, depth + 1);
    }
    return out;
  }
  return v;
}

/** Remove a known secret from any text (an upstream error that echoed it back). */
export function scrub(text: string, secrets: (string | null | undefined)[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("[secret]");
  return out;
}
