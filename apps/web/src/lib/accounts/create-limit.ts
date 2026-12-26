import { rateLimit } from "@/lib/chat/server";
import { isAdminAccount } from "./alerts-runner";

/**
 * Has this account made too many `what` this hour? Our own accounts are never limited: they run our
 * products on these boxes. GPU rentals and fine-tuning keep their own limit for everyone, ours too,
 * because each one spends money at an outside provider.
 */
export async function overCreateLimit(
  what: string,
  userId: string,
  perHour: number,
  deps: { hit: (key: string, n: number) => { ok: boolean }; isAdmin: (id: string) => Promise<boolean> } = { hit: rateLimit, isAdmin: isAdminAccount },
): Promise<boolean> {
  if (deps.hit(`${what}:${userId}`, perHour).ok) return false;
  return !(await deps.isAdmin(userId).catch(() => false));
}
