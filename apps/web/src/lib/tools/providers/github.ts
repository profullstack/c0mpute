// More GitHub actions on the GitHub connection (REST API: https://docs.github.com/rest).
// The provider itself (token, header, OAuth) lives in lib/tools/providers.ts.

import type { Extension } from "./types";
import { ToolError } from "../errors";
import { arr, cut, limit, matchArg, num, obj, optStr, pick, s, str } from "./shared";

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const repo = (a: Record<string, unknown>) => `/repos/${matchArg(a, "owner", NAME, "a user or organization")}/${matchArg(a, "repo", NAME, "a repository name")}`;
const REPO = { owner: s("Repository owner (user or organization)."), repo: s("Repository name.") };
const pr = (p: any) => ({ ...pick(p, ["number", "title", "state", "html_url", "draft", "created_at", "updated_at", "merged_at"]), author: p?.user?.login ?? null, head: p?.head?.ref ?? null, base: p?.base?.ref ?? null });

export const githubMore: Extension = {
  id: "github",
  hosts: ["api.github.com"],
  tags: ["code"],
  actions: [
    {
      action: "list_issues",
      description: "List issues in a GitHub repository (pull requests left out).",
      params: obj({ ...REPO, state: s("open, closed or all (default open).", { enum: ["open", "closed", "all"] }), labels: s("Comma list of label names."), per_page: limit(30, 100) }, ["owner", "repo"]),
      write: false,
      run: async (a, c) =>
        arr(await c.get(`${repo(a)}/issues`, { state: optStr(a, "state", 10) ?? "open", labels: optStr(a, "labels", 500), per_page: num(a, "per_page", 30, 1, 100), sort: "updated" }))
          .filter((i) => !i.pull_request)
          .map((i) => ({ ...pick(i, ["number", "title", "state", "html_url", "comments", "created_at", "updated_at"]), author: i?.user?.login ?? null, labels: arr(i?.labels).map((l) => l?.name) })),
    },
    {
      action: "list_pull_requests",
      description: "List pull requests in a GitHub repository.",
      params: obj({ ...REPO, state: s("open, closed or all (default open).", { enum: ["open", "closed", "all"] }), per_page: limit(30, 100) }, ["owner", "repo"]),
      write: false,
      run: async (a, c) => arr(await c.get(`${repo(a)}/pulls`, { state: optStr(a, "state", 10) ?? "open", per_page: num(a, "per_page", 30, 1, 100), sort: "updated", direction: "desc" })).map(pr),
    },
    {
      action: "get_file",
      description: "Read a text file from a GitHub repository (default branch unless ref is given).",
      params: obj({ ...REPO, path: s("File path, e.g. src/index.ts."), ref: s("Branch, tag or commit.") }, ["owner", "repo", "path"]),
      write: false,
      run: async (a, c) => {
        const path = str(a, "path", 1000);
        if (/(^|\/)\.\.(\/|$)|\\/.test(path)) throw new ToolError("path may not contain '..'", 400, "bad_args");
        const f = await c.get(`${repo(a)}/contents/${path.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/")}`, { ref: optStr(a, "ref", 200) });
        if (Array.isArray(f)) return { type: "dir", entries: f.slice(0, 300).map((x) => pick(x, ["name", "path", "type", "size"])) };
        const text = f?.encoding === "base64" && typeof f.content === "string" ? Buffer.from(f.content, "base64").toString("utf8") : null;
        return { ...pick(f, ["path", "sha", "size", "html_url"]), text: cut(text, 50_000) };
      },
    },
    {
      action: "create_pull_request",
      description: "Open a pull request from a branch.",
      params: obj({ ...REPO, title: s("Title."), head: s("Branch with the changes (or owner:branch)."), base: s("Branch to merge into (e.g. main)."), body: s("Description (Markdown)."), draft: { type: "boolean", description: "Open as a draft." } }, ["owner", "repo", "title", "head", "base"]),
      write: true,
      run: async (a, c) => pr(await c.post(`${repo(a)}/pulls`, { title: str(a, "title", 256), head: str(a, "head", 255), base: str(a, "base", 255), body: optStr(a, "body", 60_000), draft: a.draft === true })),
    },
  ],
};
