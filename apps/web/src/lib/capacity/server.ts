// Server wiring for the capacity page: the live board, held a few seconds so
// any number of viewers cost one read, the log and its recorder.
import "server-only";
import { cloudSql } from "../chat/server";
import { bannedBoardIds } from "../network/server";
import { getNodesPayload, withBans, withVerified, type NodesPayload } from "../nodes-core";
import { observedNodes } from "../nodes-verified";
import { createCapacityStore, EVERY_S, type CapacityStore, type NetworkPoint } from "./store";

let _store: CapacityStore | null = null;
export const capacityStore = () => (_store ??= createCapacityStore(cloudSql));

/** One value kept for `ms`; a failed refresh keeps the last good one. */
function held<T>(ms: number, load: () => Promise<T>) {
  let last: { at: number; value: T } | null = null;
  let running: Promise<T> | null = null;
  return async (): Promise<T> => {
    if (last && Date.now() - last.at < ms) return last.value;
    running ??= load()
      .then((value) => {
        last = { at: Date.now(), value };
        return value;
      })
      .catch((e) => {
        if (last) return last.value;
        throw e;
      })
      .finally(() => {
        running = null;
      });
    return last ? last.value : running;
  };
}

/** The board now, with bans and job records. */
export const liveBoard: () => Promise<NodesPayload> = held(5_000, async () => {
  const [raw, banned] = await Promise.all([getNodesPayload(), bannedBoardIds()]);
  return withVerified(withBans(raw, banned), observedNodes());
});

/** Network totals over the last day. */
export const lastDay: () => Promise<NetworkPoint[]> = held(60_000, () => capacityStore().network(Math.floor(Date.now() / 1000) - 86_400));

let started = false;
/** Every five minutes for the life of the server (instrumentation.ts starts it). */
export function startCapacityRecorder() {
  if (started) return;
  started = true;
  let running = false;
  let thinned = 0;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const board = await liveBoard();
      if (board.source === "aggregator") await capacityStore().record(board.nodes.filter((n) => !n.banned));
      if (Date.now() - thinned > 6 * 3_600_000) {
        thinned = Date.now();
        await capacityStore().thin();
      }
    } catch (e) {
      console.error("capacity log: pass failed", e);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 45_000).unref?.();
  setInterval(tick, EVERY_S * 1000).unref?.();
}
