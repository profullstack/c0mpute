// The network toolkits' executors, by tool name (specs: ./specs.ts).
import type { ExecCtx } from "../executors";
import { C0MPUTE_EXECUTORS } from "./c0mpute";
import { PROFULLSTACK_EXECUTORS } from "./profullstack";

export const TOOLKIT_EXECUTORS: Record<string, (a: Record<string, unknown>, ctx: ExecCtx) => Promise<unknown>> = { ...C0MPUTE_EXECUTORS, ...PROFULLSTACK_EXECUTORS };
