// Rent-a-shell over the c0mpute network (issue #725, c0mpute-core shell.rs).
//
// A shell (or W3BS OS box) on a host with no public address publishes sshd on
// the host's loopback only. The renter's ssh reaches it through
// `c0mpute rent ssh-proxy <id>` as its ProxyCommand, which opens a
// `/c0mpute/shell/1` stream to the host (or a gateway's `/shell/v1/ws`
// bridge). Bytes only: ssh logs in end to end with the renter's own key.
//
// Every new shell order gets a secret (the rental's `password`, never shown to
// the renter); the host receives it in the signed poll. The stream's access
// token is derived from it: sha256("c0mpute-shell-access:" + rental id + ":" +
// secret), hex. Keep in step with `access_token` in
// node/crates/c0mpute-core/src/shell.rs.

import { createHash } from "node:crypto";

export function shellToken(rentalId: string, secret: string): string {
  return createHash("sha256").update(`c0mpute-shell-access:${rentalId}:${secret}`).digest("hex");
}

/** The ProxyCommand line (for `ssh -o` or ~/.ssh/config). */
export const proxyCommand = (rentalId: string) => `c0mpute rent ssh-proxy ${rentalId}`;

/** A plain ssh command that reaches the box over the c0mpute network. */
export const sshCommand = (rentalId: string, user: string) => `ssh -o ProxyCommand='${proxyCommand(rentalId)}' -o ServerAliveInterval=30 ${user}@${rentalId}`;
