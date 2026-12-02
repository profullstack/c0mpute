// Dropbox through an OAuth sign-in only: listed, with its tools, but "coming soon"
// until its client id and secret are configured (no client app is registered yet).
// API: https://www.dropbox.com/developers/documentation/http/documentation

import type { ProviderModule } from "./types";
import { ToolError } from "../errors";
import { arr, bearer, limit, matchArg, num, oauthEnv, obj, pick, s, str } from "./shared";

const DBX_PATH = /^(\/[^\\]{0,1000}|id:[A-Za-z0-9_-]{5,100}|)$/;
export const dropbox: ProviderModule = {
  id: "dropbox",
  name: "Dropbox",
  blurb: "Search and browse files in Dropbox.",
  apiBase: "https://api.dropboxapi.com/2",
  hosts: ["api.dropboxapi.com"],
  oauth: { authorizeUrl: "https://www.dropbox.com/oauth2/authorize", tokenUrl: "https://api.dropboxapi.com/oauth2/token", scopes: ["files.metadata.read", "files.content.write", "account_info.read"], extraAuthorize: { token_access_type: "offline" }, ...oauthEnv("dropbox") },
  header: bearer,
  tags: ["files"],
  actions: [
    {
      action: "search",
      description: "Search Dropbox files and folders by name or content.",
      params: obj({ query: s("Words to find."), max_results: limit(20, 100) }, ["query"]),
      write: false,
      run: async (a, c) => arr((await c.post("/files/search_v2", { query: str(a, "query", 1000), options: { max_results: num(a, "max_results", 20, 1, 100) } }))?.matches).map((m) => pick(m?.metadata?.metadata, [".tag", "id", "name", "path_display", "size", "server_modified"])),
    },
    {
      action: "list_folder",
      description: "List a Dropbox folder (\"\" for the root).",
      params: obj({ path: s("Folder path, e.g. /Projects (\"\" = root)."), limit: limit(100, 500) }),
      write: false,
      run: async (a, c) => {
        const p = typeof a.path === "string" ? a.path.trim() : "";
        if (!DBX_PATH.test(p) || p === "/") throw new ToolError("path: \"\" for the root, or /folder/name", 400, "bad_args");
        const d = await c.post("/files/list_folder", { path: p, limit: num(a, "limit", 100, 1, 500) });
        return { entries: arr(d?.entries).map((e) => pick(e, [".tag", "id", "name", "path_display", "size", "server_modified"])), has_more: !!d?.has_more };
      },
    },
    {
      action: "create_folder",
      description: "Create a Dropbox folder.",
      params: obj({ path: s("New folder path, e.g. /Projects/2027.") }, ["path"]),
      write: true,
      run: async (a, c) => pick((await c.post("/files/create_folder_v2", { path: matchArg(a, "path", /^\/[^\\]{1,1000}$/, "a path starting with /"), autorename: false }))?.metadata, ["id", "name", "path_display"]),
    },
  ],
};
