// Figma with a personal access token. REST API: https://developers.figma.com/docs/rest-api/
// (X-Figma-Token header).

import type { ProviderModule } from "./types";
import { ToolError } from "../errors";
import { arr, limit, matchArg, num, obj, optStr, pick, s, str } from "./shared";

/** A file key, or a figma.com URL that holds one. */
const fileKey = (a: Record<string, unknown>) => {
  const v = str(a, "file", 500);
  const m = /figma\.com\/(?:file|design|proto|board)\/([A-Za-z0-9]{10,64})/.exec(v);
  const key = m ? m[1] : v;
  if (!/^[A-Za-z0-9]{10,64}$/.test(key)) throw new ToolError("file: a Figma file key or a figma.com/design/... URL", 400, "bad_args");
  return key;
};
const FILE = s("File key, or the file's figma.com URL.");

export const figma: ProviderModule = {
  id: "figma",
  name: "Figma",
  blurb: "Files, comments, projects and image renders in Figma.",
  apiBase: "https://api.figma.com/v1",
  hosts: ["api.figma.com"],
  token: { label: "personal access token", hint: "A Figma personal access token (figd_...) with file content and comments scopes.", docs: "https://help.figma.com/hc/en-us/articles/8085703771159" },
  header: (t) => ({ "x-figma-token": t }),
  verify: async (c) => {
    const me = await c.get("/me");
    return me?.handle ?? me?.email ?? null;
  },
  tags: ["design"],
  actions: [
    {
      action: "get_file",
      description: "Read a Figma file's name, last change and its pages and top-level frames.",
      params: obj({ file: FILE }, ["file"]),
      write: false,
      run: async (a, c) => {
        const f = await c.get(`/files/${fileKey(a)}`, { depth: 2 });
        return { ...pick(f, ["name", "lastModified", "version", "editorType"]), pages: arr(f?.document?.children).map((p) => ({ id: p?.id, name: p?.name, frames: arr(p?.children).slice(0, 100).map((x) => pick(x, ["id", "name", "type"])) })) };
      },
    },
    {
      action: "list_comments",
      description: "List comments on a Figma file.",
      params: obj({ file: FILE }, ["file"]),
      write: false,
      run: async (a, c) => arr((await c.get(`/files/${fileKey(a)}/comments`))?.comments).slice(0, 200).map((x) => ({ ...pick(x, ["id", "message", "created_at", "resolved_at", "parent_id"]), user: x?.user?.handle ?? null })),
    },
    {
      action: "render_images",
      description: "Render nodes of a Figma file to images; returns a temporary image URL per node.",
      params: obj({ file: FILE, ids: { type: "array", items: { type: "string" }, description: "Node ids, e.g. 1:2 (up to 20)." }, format: s("png (default), jpg, svg or pdf.", { enum: ["png", "jpg", "svg", "pdf"] }), scale: { type: "number", minimum: 0.01, maximum: 4, description: "Scale 0.01-4 (default 1)." } }, ["file", "ids"]),
      write: false,
      run: async (a, c) => {
        const ids = (Array.isArray(a.ids) ? a.ids : []).filter((x) => typeof x === "string" && /^[0-9A-Za-z:;-]{1,60}$/.test(x)).slice(0, 20);
        if (!ids.length) throw new ToolError("ids: node ids like 1:2", 400, "bad_args");
        const fmt = optStr(a, "format", 4);
        const d = await c.get(`/images/${fileKey(a)}`, { ids: ids.join(","), format: fmt && ["png", "jpg", "svg", "pdf"].includes(fmt) ? fmt : "png", scale: typeof a.scale === "number" ? Math.min(4, Math.max(0.01, a.scale)) : 1 });
        return { images: d?.images ?? {}, err: d?.err ?? null };
      },
    },
    {
      action: "list_projects",
      description: "List the projects in a Figma team (the team id is in the team page URL).",
      params: obj({ team_id: s("Team id (digits).") }, ["team_id"]),
      write: false,
      run: async (a, c) => arr((await c.get(`/teams/${matchArg(a, "team_id", /^\d{1,30}$/, "a numeric team id")}/projects`))?.projects).map((p) => pick(p, ["id", "name"])),
    },
    {
      action: "list_project_files",
      description: "List the files in a Figma project.",
      params: obj({ project_id: s("Project id (digits)."), limit: limit(100, 300) }, ["project_id"]),
      write: false,
      run: async (a, c) => arr((await c.get(`/projects/${matchArg(a, "project_id", /^\d{1,30}$/, "a numeric project id")}/files`))?.files).slice(0, num(a, "limit", 100, 1, 300)).map((f) => pick(f, ["key", "name", "last_modified", "thumbnail_url"])),
    },
    {
      action: "post_comment",
      description: "Post a comment on a Figma file (optionally as a reply).",
      params: obj({ file: FILE, message: s("Comment text."), reply_to: s("Reply to this comment id.") }, ["file", "message"]),
      write: true,
      run: async (a, c) => {
        const body: Record<string, unknown> = { message: str(a, "message", 5000) };
        const r = optStr(a, "reply_to", 40);
        if (r && /^\d{1,30}$/.test(r)) body.comment_id = r;
        return pick(await c.post(`/files/${fileKey(a)}/comments`, body), ["id", "message", "created_at"]);
      },
    },
  ],
};
