// Buyers that are this site itself or our own job gateways: house traffic,
// served as before. The site's c0mpute identity is made fresh on every deploy
// (no volume), so it is read here, not configured; the dev2 gateways keep
// theirs and are listed in C0MPUTE_HOUSE_BUYERS (comma-separated peer ids).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(bytes: Uint8Array): string {
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

/**
 * The libp2p peer id of an identity.key file: a protobuf ed25519 keypair
 * (08 01 12 40, 32-byte seed, 32-byte public key). The peer id is the identity
 * multihash of the protobuf public key. Null for anything else.
 */
export function peerIdOfKey(raw: Uint8Array): string | null {
  if (raw.length !== 68 || raw[0] !== 0x08 || raw[1] !== 0x01 || raw[2] !== 0x12 || raw[3] !== 0x40) return null;
  return base58(Uint8Array.from([0x00, 0x24, 0x08, 0x01, 0x12, 0x20, ...raw.subarray(36, 68)]));
}

let own: string[] | null = null;
function ownPeerIds(): string[] {
  if (own) return own;
  const home = process.env.HOME || homedir();
  own = [join(home, ".config/c0mpute/identity.key"), join(home, ".local/share/c0mpute/buyer/identity.key")].flatMap((f) => {
    try {
      const id = peerIdOfKey(readFileSync(f));
      return id ? [id] : [];
    } catch {
      return [];
    }
  });
  return own;
}

/** Whether `peer` is one of our own buyers (this site, or a listed gateway). */
export function isHouseBuyer(peer: string): boolean {
  const listed = (process.env.C0MPUTE_HOUSE_BUYERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return listed.includes(peer) || ownPeerIds().includes(peer);
}
