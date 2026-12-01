export const ENGINE_VERSION: string;
export const WORK_OPS: string[];
export const STATIC_OPS: string[];
export const OPS: string[];
export const MAX_INPUT_BYTES: number;
export const SQL_EXPORT_DIALECTS: string[];
export const SQL_IMPORT_DIALECTS: string[];
export const SCAFFOLD_TARGETS: string[];
export const SYNTAX: string;
export const RULES: { id: string; severity: "error" | "warning" | "info"; description: string }[];
/** Run one op: {status, body} exactly as dbml.db's HTTP API answers. Never throws. */
export function runOp(op: string, body: unknown): { status: number; body: unknown };
