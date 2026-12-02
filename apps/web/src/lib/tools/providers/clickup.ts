// ClickUp with a personal API token. API v2: https://developer.clickup.com/reference
// (Authorization: <token>, no Bearer prefix for personal tokens).

import type { ProviderModule } from "./types";
import { arr, cut, matchArg, num, obj, optStr, pick, s, str, i } from "./shared";

const ID = /^[A-Za-z0-9_-]{1,40}$/;
const id = (a: Record<string, unknown>, k: string) => matchArg(a, k, ID, "a ClickUp id");
const task = (t: any) => ({ ...pick(t, ["id", "name", "url", "date_created", "date_updated", "due_date"]), status: t?.status?.status ?? null, priority: t?.priority?.priority ?? null, assignees: arr(t?.assignees).map((u) => u?.username), list: t?.list?.name ?? null, description: cut(t?.text_content ?? t?.description, 4000) });

export const clickup: ProviderModule = {
  id: "clickup",
  name: "ClickUp",
  blurb: "Workspaces, spaces, lists and tasks in ClickUp.",
  apiBase: "https://api.clickup.com/api/v2",
  hosts: ["api.clickup.com"],
  token: { label: "API token", hint: "Your personal API token (pk_...) from Settings > Apps.", docs: "https://app.clickup.com/settings/apps" },
  header: (t) => ({ authorization: t }),
  verify: async (c) => (await c.get("/user"))?.user?.username ?? null,
  tags: ["projects"],
  actions: [
    {
      action: "list_workspaces",
      description: "List the ClickUp workspaces (teams) you can reach.",
      params: obj({}),
      write: false,
      run: async (_a, c) => arr((await c.get("/team"))?.teams).map((t) => pick(t, ["id", "name"])),
    },
    {
      action: "list_spaces",
      description: "List spaces in a ClickUp workspace.",
      params: obj({ workspace_id: s("Workspace (team) id.") }, ["workspace_id"]),
      write: false,
      run: async (a, c) => arr((await c.get(`/team/${id(a, "workspace_id")}/space`, { archived: false }))?.spaces).map((x) => pick(x, ["id", "name", "private"])),
    },
    {
      action: "list_lists",
      description: "List the lists in a ClickUp folder, or the folderless lists in a space.",
      params: obj({ folder_id: s("Folder id."), space_id: s("Or: space id (folderless lists).") }),
      write: false,
      run: async (a, c) => {
        const path = optStr(a, "folder_id") ? `/folder/${id(a, "folder_id")}/list` : `/space/${id(a, "space_id")}/list`;
        return arr((await c.get(path, { archived: false }))?.lists).map((x) => ({ ...pick(x, ["id", "name", "task_count"]), folder: x?.folder?.name ?? null }));
      },
    },
    {
      action: "list_tasks",
      description: "List tasks in a ClickUp list (one page of up to 100).",
      params: obj({ list_id: s("List id."), page: i("Page number from 0.", 0, 50), include_closed: { type: "boolean", description: "Include closed tasks." } }, ["list_id"]),
      write: false,
      run: async (a, c) => {
        const d = await c.get(`/list/${id(a, "list_id")}/task`, { page: num(a, "page", 0, 0, 50), include_closed: a.include_closed === true ? "true" : undefined });
        return { tasks: arr(d?.tasks).map(task), last_page: d?.last_page ?? null };
      },
    },
    {
      action: "get_task",
      description: "Read one ClickUp task.",
      params: obj({ task_id: s("Task id.") }, ["task_id"]),
      write: false,
      run: async (a, c) => task(await c.get(`/task/${id(a, "task_id")}`)),
    },
    {
      action: "create_task",
      description: "Create a task in a ClickUp list.",
      params: obj({ list_id: s("List id."), name: s("Task name."), description: s("Description (Markdown)."), status: s("Status name."), priority: i("1 urgent, 2 high, 3 normal, 4 low.", 1, 4), due_date: { type: "integer", description: "Due date, ms since epoch." } }, ["list_id", "name"]),
      write: true,
      run: async (a, c) => {
        const body: Record<string, unknown> = { name: str(a, "name", 1000) };
        const d = optStr(a, "description", 60_000);
        if (d) body.markdown_description = d;
        const st = optStr(a, "status", 100);
        if (st) body.status = st;
        if (typeof a.priority === "number") body.priority = num(a, "priority", 3, 1, 4);
        if (typeof a.due_date === "number") body.due_date = Math.floor(a.due_date);
        return task(await c.post(`/list/${id(a, "list_id")}/task`, body));
      },
    },
    {
      action: "comment_task",
      description: "Add a comment to a ClickUp task.",
      params: obj({ task_id: s("Task id."), text: s("Comment text.") }, ["task_id", "text"]),
      write: true,
      run: async (a, c) => pick(await c.post(`/task/${id(a, "task_id")}/comment`, { comment_text: str(a, "text", 60_000), notify_all: false }), ["id", "date"]),
    },
  ],
};
