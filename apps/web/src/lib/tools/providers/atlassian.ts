// What Jira and Confluence Cloud share: the site (<name>.atlassian.net), the
// account email and an API token, sent as HTTP Basic (email:token).
// https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/

import type { CredField, Fields } from "./types";
import { basic, EMAIL, labelFrom } from "./shared";

export const ATLASSIAN_HOSTS = [".atlassian.net"];
export const ATLASSIAN_TOKEN = {
  label: "API token",
  hint: "An Atlassian API token, the email of the account that made it, and your site name (acme for acme.atlassian.net).",
  docs: "https://id.atlassian.com/manage-profile/security/api-tokens",
};
export const ATLASSIAN_FIELDS: CredField[] = [
  { key: "site", label: "site", placeholder: "acme (for acme.atlassian.net)" },
  { key: "email", label: "account email", placeholder: "you@example.com" },
];
export function atlassianPrepare(token: string, f: Fields) {
  const site = labelFrom(f.site ?? "", ".atlassian.net", "site");
  const email = (f.email ?? "").trim();
  if (!EMAIL.test(email)) throw new Error("email: the Atlassian account email the token belongs to");
  return { secret: token, fields: { site, email } };
}
export const atlassianBase = (f: Fields) => `https://${f.site}.atlassian.net`;
export const atlassianHeader = (t: string, f: Fields) => ({ authorization: basic(f.email ?? "", t) });

/** Plain text to Atlassian Document Format: one paragraph per non-empty line. */
export function adf(text: string) {
  const lines = text.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
  return { type: "doc", version: 1, content: lines.slice(0, 500).map((l) => ({ type: "paragraph", content: [{ type: "text", text: l.slice(0, 30_000) }] })) };
}
/** Atlassian Document Format back to plain text. */
export function adfText(node: any, max = 8000): string | null {
  if (!node || typeof node !== "object") return typeof node === "string" ? node.slice(0, max) : null;
  const out: string[] = [];
  const walk = (n: any) => {
    if (!n || out.join("").length > max) return;
    if (n.type === "text" && typeof n.text === "string") out.push(n.text);
    if (Array.isArray(n.content)) n.content.forEach(walk);
    if (["paragraph", "heading", "listItem", "codeBlock", "blockquote"].includes(n.type)) out.push("\n");
  };
  walk(node);
  return out.join("").trim().slice(0, max) || null;
}
