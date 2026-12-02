// Asana with a personal access token. REST API 1.0: https://developers.asana.com/reference/rest-api-reference
// Every answer wraps its payload in { data }.

import type { ProviderModule } from "./types";
import { arr, cut, limit, matchArg, num, obj, optStr, pick, s, str } from "./shared";

const GID = /^\d{1,30}$/;
const gid = (a: Record<string, unknown>, k: string) => matchArg(a, k, GID, "an Asana gid (digits)");
const TASK_FIELDS = "name,completed,due_on,assignee.name,permalink_url,modified_at,projects.name";
const task = (t: any) => ({ ...pick(t, ["gid", "name", "completed", "due_on", "permalink_url", "modified_at"]), assignee: t?.assignee?.name ?? null, projects: arr(t?.projects).map((p) => p?.name), notes: cut(t?.notes, 4000) });

export const asana: ProviderModule = {
  id: "asana",
  name: "Asana",
  blurb: "Workspaces, projects and tasks in Asana.",
  apiBase: "https://app.asana.com/api/1.0",
  hosts: ["app.asana.com"],
  token: { label: "personal access token", hint: "A personal access token from the Asana developer console.", docs: "https://app.asana.com/0/my-apps" },
  header: (t) => ({ authorization: `Bearer ${t}` }),
  verify: async (c) => (await c.get("/users/me"))?.data?.name ?? null,
  tags: ["projects"],
  actions: [
    {
      action: "list_workspaces",
      description: "List the Asana workspaces you belong to.",
      params: obj({}),
      write: false,
      run: async (_a, c) => arr((await c.get("/workspaces", { limit: 100 }))?.data).map((w) => pick(w, ["gid", "name"])),
    },
    {
      action: "list_projects",
      description: "List projects in an Asana workspace.",
      params: obj({ workspace: s("Workspace gid."), archived: { type: "boolean", description: "Include archived projects (default false)." }, limit: limit(50, 100), offset: s("Paging token from a previous answer.") }, ["workspace"]),
      write: false,
      run: async (a, c) => {
        const d = await c.get("/projects", { workspace: gid(a, "workspace"), archived: a.archived === true ? "true" : "false", limit: num(a, "limit", 50, 1, 100), offset: optStr(a, "offset", 500), opt_fields: "name,permalink_url,modified_at" });
        return { projects: arr(d?.data).map((p) => pick(p, ["gid", "name", "permalink_url", "modified_at"])), next: d?.next_page?.offset ?? null };
      },
    },
    {
      action: "list_tasks",
      description: "List tasks in an Asana project (incomplete only unless completed_since is given).",
      params: obj({ project: s("Project gid."), completed_since: s("ISO date: also include tasks completed since then; `now` = incomplete only (default)."), limit: limit(50, 100), offset: s("Paging token from a previous answer.") }, ["project"]),
      write: false,
      run: async (a, c) => {
        const d = await c.get("/tasks", { project: gid(a, "project"), completed_since: optStr(a, "completed_since", 40) ?? "now", limit: num(a, "limit", 50, 1, 100), offset: optStr(a, "offset", 500), opt_fields: TASK_FIELDS });
        return { tasks: arr(d?.data).map(task), next: d?.next_page?.offset ?? null };
      },
    },
    {
      action: "create_task",
      description: "Create an Asana task in a project (or in a workspace's My Tasks).",
      params: obj({ name: s("Task name."), notes: s("Description (plain text)."), project: s("Project gid."), workspace: s("Workspace gid (when no project)."), due_on: s("Due date YYYY-MM-DD."), assignee: s("Assignee gid, email or `me`.") }, ["name"]),
      write: true,
      run: async (a, c) => {
        const data: Record<string, unknown> = { name: str(a, "name", 1000) };
        const notes = optStr(a, "notes", 60_000);
        if (notes) data.notes = notes;
        if (optStr(a, "project")) data.projects = [gid(a, "project")];
        else data.workspace = gid(a, "workspace");
        const due = optStr(a, "due_on", 10);
        if (due && /^\d{4}-\d{2}-\d{2}$/.test(due)) data.due_on = due;
        const who = optStr(a, "assignee", 200);
        if (who) data.assignee = who;
        return task((await c.post("/tasks", { data }, { query: { opt_fields: TASK_FIELDS } }))?.data);
      },
    },
    {
      action: "comment_task",
      description: "Add a comment to an Asana task.",
      params: obj({ task: s("Task gid."), text: s("Comment text.") }, ["task", "text"]),
      write: true,
      run: async (a, c) => pick((await c.post(`/tasks/${gid(a, "task")}/stories`, { data: { text: str(a, "text", 60_000) } }))?.data, ["gid", "created_at"]),
    },
  ],
};
