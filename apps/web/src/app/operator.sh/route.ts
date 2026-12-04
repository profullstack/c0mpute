/**
 * Serves the node operator setup script at https://c0mpute.com/operator.sh:
 *
 *   curl -fsSL https://c0mpute.com/operator.sh | bash -s -- --enroll c0e_...
 *
 * The body is `bin/c0mpute-node-operator.sh` in the repo, read at request time,
 * the same way `/install.sh` serves `scripts/install.sh`.
 */

import { readFileSync } from "node:fs";
import path from "node:path";

const OPERATOR_SH_PATH = path.resolve(process.cwd(), "..", "..", "bin", "c0mpute-node-operator.sh");

export async function GET() {
  let script: string;
  try {
    script = readFileSync(OPERATOR_SH_PATH, "utf8");
  } catch {
    return new Response("operator.sh not found", { status: 500 });
  }
  return new Response(script, {
    status: 200,
    headers: {
      "content-type": "text/x-shellscript; charset=utf-8",
      "cache-control": "public, max-age=300, s-maxage=300",
    },
  });
}
