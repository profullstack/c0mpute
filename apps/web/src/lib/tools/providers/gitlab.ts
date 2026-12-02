// GitLab (gitlab.com) with a personal access token. REST API v4:
// https://docs.gitlab.com/api/rest/ (PRIVATE-TOKEN header).

import { ToolError } from "../errors";
import type { ProviderModule } from "./types";
import { arr, cut, limit, num, obj, optStr, pick, s, str, strList, i } from "./shared";

const project = (a: Record<string, unknown>) => {
  const p = str(a, "project", 300);
  if (!/^(\d+|[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+)$/.test(p) || /(^|\/)\.\.?(\/|$)/.test(p)) throw new ToolError("project: a numeric id or a path like group/name", 400, "bad_args");
  return encodeURIComponent(p);
};
const PROJECT = s("Project id or full path, e.g. 1234 or my-group/my-project.");
const issue = (x: any) => ({
  ...pick(x, ["iid", "title", "state", "web_url", "labels", "created_at", "updated_at", "user_notes_count"]),
  author: x?.author?.username ?? null,
  assignees: arr(x?.assignees).map((u) => u.username),
  description: cut(x?.description, 8000),
});

export const gitlab: ProviderModule = {
  id: "gitlab",
  name: "GitLab",
  blurb: "Projects, issues and merge requests on gitlab.com.",
  apiBase: "https://gitlab.com/api/v4",
  hosts: ["gitlab.com"],
  token: {
    label: "personal access token",
    hint: "A gitlab.com personal access token (glpat-...) with the api scope (read_api is enough for read tools).",
    docs: "https://gitlab.com/-/user_settings/personal_access_tokens",
  },
  header: (t) => ({ "private-token": t }),
  verify: async (c) => (await c.get("/user"))?.username ?? null,
  tags: ["code"],
  actions: [
    {
      action: "list_projects",
      description: "List GitLab projects you are a member of, most recently active first.",
      params: obj({ search: s("Filter by name."), per_page: limit(20, 100) }),
      write: false,
      run: async (a, c) =>
        arr(await c.get("/projects", { membership: true, order_by: "last_activity_at", simple: true, search: optStr(a, "search", 200), per_page: num(a, "per_page", 20, 1, 100) })).map((p) =>
          pick(p, ["id", "path_with_namespace", "description", "web_url", "default_branch", "last_activity_at", "visibility"]),
        ),
    },
    {
      action: "list_issues",
      description: "List issues in a GitLab project.",
      params: obj({ project: PROJECT, state: s("opened, closed or all (default opened).", { enum: ["opened", "closed", "all"] }), labels: s("Comma list of labels."), search: s("Text in title or description."), per_page: limit(20, 100) }, ["project"]),
      write: false,
      run: async (a, c) =>
        arr(await c.get(`/projects/${project(a)}/issues`, { state: optStr(a, "state", 10) ?? "opened", labels: optStr(a, "labels", 500), search: optStr(a, "search", 200), per_page: num(a, "per_page", 20, 1, 100) })).map(issue),
    },
    {
      action: "get_issue",
      description: "Read one GitLab issue by its project-local number (iid).",
      params: obj({ project: PROJECT, iid: i("Issue number within the project.", 1, 1e9) }, ["project", "iid"]),
      write: false,
      run: async (a, c) => issue(await c.get(`/projects/${project(a)}/issues/${num(a, "iid", 0, 1, 1e9)}`)),
    },
    {
      action: "list_merge_requests",
      description: "List merge requests in a GitLab project.",
      params: obj({ project: PROJECT, state: s("opened, closed, merged or all (default opened).", { enum: ["opened", "closed", "merged", "all"] }), per_page: limit(20, 100) }, ["project"]),
      write: false,
      run: async (a, c) =>
        arr(await c.get(`/projects/${project(a)}/merge_requests`, { state: optStr(a, "state", 10) ?? "opened", per_page: num(a, "per_page", 20, 1, 100) })).map((m) => ({
          ...pick(m, ["iid", "title", "state", "web_url", "source_branch", "target_branch", "draft", "created_at", "updated_at"]),
          author: m?.author?.username ?? null,
        })),
    },
    {
      action: "create_issue",
      description: "Open a new issue in a GitLab project.",
      params: obj({ project: PROJECT, title: s("Issue title."), description: s("Body (Markdown)."), labels: { type: "array", items: { type: "string" }, description: "Label names." } }, ["project", "title"]),
      write: true,
      run: async (a, c) => issue(await c.post(`/projects/${project(a)}/issues`, { title: str(a, "title", 255), description: optStr(a, "description", 60_000), labels: strList(a, "labels")?.join(",") })),
    },
    {
      action: "comment_issue",
      description: "Add a comment (note) to a GitLab issue.",
      params: obj({ project: PROJECT, iid: i("Issue number within the project.", 1, 1e9), body: s("Comment (Markdown).") }, ["project", "iid", "body"]),
      write: true,
      run: async (a, c) => pick(await c.post(`/projects/${project(a)}/issues/${num(a, "iid", 0, 1, 1e9)}/notes`, { body: str(a, "body", 60_000) }), ["id", "created_at"]),
    },
  ],
};
