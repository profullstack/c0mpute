// Todoist with an API token. Todoist API v1: https://developer.todoist.com/api/v1/
// Lists come back as { results, next_cursor }.

import type { ProviderModule } from "./types";
import { arr, limit, matchArg, num, obj, optStr, pick, s, str, i } from "./shared";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const task = (t: any) => ({ ...pick(t, ["id", "content", "description", "project_id", "section_id", "priority", "labels", "checked", "added_at", "updated_at"]), due: t?.due?.date ?? t?.due?.string ?? null });

export const todoist: ProviderModule = {
  id: "todoist",
  name: "Todoist",
  blurb: "Projects and tasks in Todoist.",
  apiBase: "https://api.todoist.com/api/v1",
  hosts: ["api.todoist.com"],
  token: { label: "API token", hint: "Your Todoist API token (Settings > Integrations > Developer).", docs: "https://app.todoist.com/app/settings/integrations/developer" },
  header: (t) => ({ authorization: `Bearer ${t}` }),
  verify: async (c) => {
    const d = await c.get("/projects", { limit: 1 });
    return Array.isArray(d?.results) ? "todoist" : null;
  },
  tags: ["tasks"],
  actions: [
    {
      action: "list_projects",
      description: "List Todoist projects.",
      params: obj({ limit: limit(50, 200), cursor: s("Paging cursor from a previous answer.") }),
      write: false,
      run: async (a, c) => {
        const d = await c.get("/projects", { limit: num(a, "limit", 50, 1, 200), cursor: optStr(a, "cursor", 300) });
        return { projects: arr(d?.results).map((p) => pick(p, ["id", "name", "color", "is_favorite", "parent_id"])), next: d?.next_cursor ?? null };
      },
    },
    {
      action: "list_tasks",
      description: "List open Todoist tasks, all or in one project; or with a filter query (`today | overdue`).",
      params: obj({ project_id: s("Project id."), filter: s("Todoist filter query, e.g. `today | overdue` or `#Work & p1`."), limit: limit(50, 200), cursor: s("Paging cursor from a previous answer.") }),
      write: false,
      run: async (a, c) => {
        const f = optStr(a, "filter", 500);
        const q = { limit: num(a, "limit", 50, 1, 200), cursor: optStr(a, "cursor", 300) };
        const d = f ? await c.get("/tasks/filter", { ...q, query: f }) : await c.get("/tasks", { ...q, project_id: optStr(a, "project_id") ? matchArg(a, "project_id", ID, "a project id") : undefined });
        return { tasks: arr(d?.results).map(task), next: d?.next_cursor ?? null };
      },
    },
    {
      action: "create_task",
      description: "Add a Todoist task.",
      params: obj({ content: s("Task title."), description: s("Notes."), project_id: s("Project id (default Inbox)."), due_string: s("Natural language due date, e.g. `tomorrow 5pm`."), priority: i("1 (normal) to 4 (urgent).", 1, 4), labels: { type: "array", items: { type: "string" }, description: "Label names." } }, ["content"]),
      write: true,
      run: async (a, c) => {
        const body: Record<string, unknown> = { content: str(a, "content", 500) };
        for (const [k, max] of [["description", 16_000], ["due_string", 200]] as const) {
          const v = optStr(a, k, max);
          if (v) body[k] = v;
        }
        if (optStr(a, "project_id")) body.project_id = matchArg(a, "project_id", ID, "a project id");
        if (typeof a.priority === "number") body.priority = num(a, "priority", 1, 1, 4);
        if (Array.isArray(a.labels)) body.labels = a.labels.filter((x) => typeof x === "string").slice(0, 20);
        return task(await c.post("/tasks", body));
      },
    },
    {
      action: "complete_task",
      description: "Mark a Todoist task done.",
      params: obj({ task_id: s("Task id.") }, ["task_id"]),
      write: true,
      run: async (a, c) => {
        const id = matchArg(a, "task_id", ID, "a task id");
        await c.post(`/tasks/${id}/close`);
        return { completed: id };
      },
    },
  ],
};
