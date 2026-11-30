// MCP tools for dbml on the network (DIP 0045): the dbml.db tool names, run
// on c0mpute nodes and paid per call from the person's balance ($0.001, the
// first 10 calls a day free), plus scaffold_dbml (clean-room schema step).

import { FREE_PER_DAY, PRICE_USD, type Buyer, type DbmlService } from "./service";

const PRICE = `Runs on a c0mpute network node; $${PRICE_USD} per successful call from your c0mpute balance (the first ${FREE_PER_DAY} calls a day are free).`;
const dbml = { type: "string", description: "The schema in DBML (https://dbml.dbdiagram.io/docs)" };
const readOnly = (title: string) => ({ title, readOnlyHint: true, openWorldHint: false });

export const DBML_TOOLS = [
  {
    name: "validate_dbml",
    description: `Check DBML for syntax and semantic errors. Returns {valid, errors:[{message,line,column,end_line,end_column,code}]}. ${PRICE}`,
    inputSchema: { type: "object", properties: { dbml }, required: ["dbml"] },
    annotations: readOnly("Validate DBML"),
  },
  {
    name: "parse_dbml",
    description: `Parse DBML into a JSON model: project, tables (columns, types, pk/unique/not_null, indexes), refs, enums, table groups, each with its source line. ${PRICE}`,
    inputSchema: { type: "object", properties: { dbml }, required: ["dbml"] },
    annotations: readOnly("Parse DBML"),
  },
  {
    name: "summarize_dbml",
    description: `Counts (tables, columns, refs, indexes, enums), a per-table outline and a short text overview of a DBML schema. ${PRICE}`,
    inputSchema: { type: "object", properties: { dbml }, required: ["dbml"] },
    annotations: readOnly("Summarize DBML"),
  },
  {
    name: "review_dbml",
    description: `Deterministic schema review: missing primary keys, unindexed or nullable foreign keys, refs to non-unique columns, type mismatches, duplicate/redundant indexes, naming, reserved words, float money columns and more. Returns a 0-100 score and findings with rule, severity, message, table, column and line. ${PRICE}`,
    inputSchema: { type: "object", properties: { dbml, rules: { type: "array", items: { type: "string" }, description: "Only these rule ids (see list_review_rules)" } }, required: ["dbml"] },
    annotations: readOnly("Review DBML"),
  },
  {
    name: "format_dbml",
    description: `Re-print DBML in canonical form. ${PRICE}`,
    inputSchema: { type: "object", properties: { dbml }, required: ["dbml"] },
    annotations: readOnly("Format DBML"),
  },
  {
    name: "dbml_to_sql",
    description: `Convert DBML to SQL DDL for postgres, mysql, mssql or oracle. ${PRICE}`,
    inputSchema: { type: "object", properties: { dbml, dialect: { type: "string", enum: ["postgres", "mysql", "mssql", "oracle"], default: "postgres" } }, required: ["dbml"] },
    annotations: readOnly("DBML to SQL"),
  },
  {
    name: "sql_to_dbml",
    description: `Convert SQL DDL (CREATE TABLE ...) to DBML. Dialects: postgres, mysql, mssql, oracle, snowflake, schemarb (Rails schema.rb), json. ${PRICE}`,
    inputSchema: { type: "object", properties: { sql: { type: "string", description: "SQL DDL" }, dialect: { type: "string", enum: ["postgres", "mysql", "mssql", "oracle", "snowflake", "schemarb", "json"], default: "postgres" } }, required: ["sql"] },
    annotations: readOnly("SQL to DBML"),
  },
  {
    name: "scaffold_dbml",
    description: `Clean-room app cloning, step one: a database schema (SQL DDL, Rails schema.rb or DBML; never the original app's source code, never its data rows) in; a canonical DBML model, its review, and up/down SQL migrations out (SQLite by default, what c0mpute apps backends use; or postgres, mysql, mssql, oracle). Clean-room means schema and behaviour only. ${PRICE}`,
    inputSchema: {
      type: "object",
      properties: {
        schema: { type: "string", description: "SQL DDL, schema.rb or DBML" },
        from: { type: "string", description: "auto (default), dbml, postgres, mysql, mssql, oracle, snowflake, schemarb, json" },
        target: { type: "string", enum: ["sqlite", "postgres", "mysql", "mssql", "oracle"], default: "sqlite" },
        name: { type: "string", description: "A name for the model" },
      },
      required: ["schema"],
    },
    annotations: readOnly("Scaffold a clean-room schema"),
  },
  {
    name: "list_review_rules",
    description: "Every DBML review rule with its id, severity and meaning. Free.",
    inputSchema: { type: "object", properties: {} },
    annotations: readOnly("DBML review rules"),
  },
  {
    name: "dbml_syntax",
    description: "A compact DBML syntax cheat sheet (tables, columns, settings, indexes, refs, enums, notes, table groups). Free.",
    inputSchema: { type: "object", properties: {} },
    annotations: readOnly("DBML syntax"),
  },
];
export const DBML_TOOL_NAMES = new Set(DBML_TOOLS.map((t) => t.name));

const OP: Record<string, string> = {
  validate_dbml: "validate",
  parse_dbml: "parse",
  summarize_dbml: "summary",
  review_dbml: "review",
  format_dbml: "format",
  dbml_to_sql: "dbml-to-sql",
  sql_to_dbml: "sql-to-dbml",
  scaffold_dbml: "scaffold",
};

export type DbmlMcpDeps = { service: DbmlService; rules: () => unknown; syntax: () => string };

export async function dbmlTool(name: string, args: Record<string, unknown>, user: Buyer, deps: DbmlMcpDeps): Promise<{ text: string; isError?: boolean }> {
  if (name === "list_review_rules") return { text: JSON.stringify(deps.rules(), null, 2) };
  if (name === "dbml_syntax") return { text: deps.syntax() };
  const op = OP[name];
  if (!op) return { text: `unknown tool: ${name}`, isError: true };
  try {
    const r = await deps.service.call(user, op, args);
    const body = r.body && typeof r.body === "object" && !Array.isArray(r.body) ? { ...(r.body as object), c0mpute: r.meta } : r.body;
    // A schema that does not parse is data (the errors), not a tool failure.
    return { text: JSON.stringify(body, null, 2), isError: r.status >= 400 && r.status !== 422 };
  } catch (e) {
    const err = e as { message?: string; extra?: { top_up_url?: string } };
    const top = err.extra?.top_up_url ? ` Top up: ${err.extra.top_up_url}` : "";
    return { text: `${err.message ?? String(e)}${top}`, isError: true };
  }
}
