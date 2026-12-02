// Box through an OAuth sign-in only: listed, with its tools, but "coming soon"
// until its client id and secret are configured (no client app is registered yet).
// API: https://developer.box.com/reference/

import type { ProviderModule } from "./types";
import { ToolError } from "../errors";
import { arr, bearer, cut, limit, num, oauthEnv, obj, optStr, pick, s, str } from "./shared";

export const box: ProviderModule = {
  id: "box",
  name: "Box",
  blurb: "Search and browse files in Box.",
  apiBase: "https://api.box.com/2.0",
  hosts: ["api.box.com"],
  oauth: { authorizeUrl: "https://account.box.com/api/oauth2/authorize", tokenUrl: "https://api.box.com/oauth2/token", scopes: [], ...oauthEnv("box") },
  header: bearer,
  tags: ["files"],
  actions: [
    {
      action: "search",
      description: "Search Box files and folders.",
      params: obj({ query: s("Words to find."), limit: limit(20, 100) }, ["query"]),
      write: false,
      run: async (a, c) => arr((await c.get("/search", { query: str(a, "query", 500), limit: num(a, "limit", 20, 1, 100) }))?.entries).map((e) => ({ ...pick(e, ["type", "id", "name", "size", "modified_at"]), description: cut(e?.description, 500) })),
    },
    {
      action: "list_folder",
      description: "List a Box folder's items (0 is the root).",
      params: obj({ folder_id: s("Folder id (default 0, the root)."), limit: limit(100, 1000) }),
      write: false,
      run: async (a, c) => {
        const id = optStr(a, "folder_id", 20) ?? "0";
        if (!/^\d{1,20}$/.test(id)) throw new ToolError("folder_id: a numeric folder id", 400, "bad_args");
        const d = await c.get(`/folders/${id}/items`, { limit: num(a, "limit", 100, 1, 1000), fields: "type,id,name,size,modified_at" });
        return { entries: arr(d?.entries).map((e) => pick(e, ["type", "id", "name", "size", "modified_at"])), total: d?.total_count ?? null };
      },
    },
    {
      action: "create_folder",
      description: "Create a folder in Box.",
      params: obj({ name: s("Folder name."), parent_id: s("Parent folder id (default 0, the root).") }, ["name"]),
      write: true,
      run: async (a, c) => {
        const parent = optStr(a, "parent_id", 20) ?? "0";
        if (!/^\d{1,20}$/.test(parent)) throw new ToolError("parent_id: a numeric folder id", 400, "bad_args");
        return pick(await c.post("/folders", { name: str(a, "name", 255), parent: { id: parent } }), ["type", "id", "name"]);
      },
    },
  ],
};
