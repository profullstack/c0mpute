// Trello with an API key and a token. REST API: https://developer.atlassian.com/cloud/trello/rest/
// Both go in the Authorization header (OAuth oauth_consumer_key="...", oauth_token="..."),
// never in the URL; both are sealed together.

import type { ProviderModule } from "./types";
import { arr, cut, idArg, limit, num, obj, optStr, pick, s, str } from "./shared";

const card = (x: any) => ({ ...pick(x, ["id", "name", "idList", "due", "dueComplete", "closed", "shortUrl", "dateLastActivity"]), desc: cut(x?.desc, 4000), labels: arr(x?.labels).map((l) => l?.name || l?.color) });
const split = (secret: string) => {
  const at = secret.indexOf(":");
  return { key: secret.slice(0, at), token: secret.slice(at + 1) };
};

export const trello: ProviderModule = {
  id: "trello",
  name: "Trello",
  blurb: "Boards, lists and cards in Trello.",
  apiBase: "https://api.trello.com/1",
  hosts: ["api.trello.com"],
  token: {
    label: "token",
    hint: "Your Power-Up's API key and a token you generate for it (the Token link next to the key).",
    docs: "https://trello.com/power-ups/admin",
  },
  fields: [{ key: "key", label: "API key", placeholder: "32-character API key", secret: true }],
  prepare: (token, f) => {
    const key = (f.key ?? "").trim();
    if (!/^[a-f0-9]{32}$/i.test(key)) throw new Error("key: the 32-character Trello API key");
    if (!/^[A-Za-z0-9]{32,128}$/.test(token)) throw new Error("token: the Trello token (letters and digits)");
    return { secret: `${key}:${token}`, fields: {} };
  },
  header: (secret) => {
    const { key, token } = split(secret);
    return { authorization: `OAuth oauth_consumer_key="${key}", oauth_token="${token}"` };
  },
  verify: async (c) => (await c.get("/members/me", { fields: "username,fullName" }))?.username ?? null,
  tags: ["projects"],
  actions: [
    {
      action: "list_boards",
      description: "List your open Trello boards.",
      params: obj({}),
      write: false,
      run: async (_a, c) => arr(await c.get("/members/me/boards", { filter: "open", fields: "name,shortUrl,dateLastActivity" })).slice(0, 200).map((x) => pick(x, ["id", "name", "shortUrl", "dateLastActivity"])),
    },
    {
      action: "list_lists",
      description: "List the lists (columns) on a Trello board.",
      params: obj({ board_id: s("Board id.") }, ["board_id"]),
      write: false,
      run: async (a, c) => arr(await c.get(`/boards/${idArg(a, "board_id")}/lists`, { filter: "open", fields: "name,pos" })).map((x) => pick(x, ["id", "name", "pos"])),
    },
    {
      action: "list_cards",
      description: "List open cards on a Trello board, or in one list.",
      params: obj({ board_id: s("Board id."), list_id: s("Or: one list id."), limit: limit(100, 300) }),
      write: false,
      run: async (a, c) => {
        const path = optStr(a, "list_id") ? `/lists/${idArg(a, "list_id")}/cards` : `/boards/${idArg(a, "board_id")}/cards/open`;
        return arr(await c.get(path, { fields: "name,idList,due,dueComplete,closed,shortUrl,dateLastActivity,desc,labels" })).slice(0, num(a, "limit", 100, 1, 300)).map(card);
      },
    },
    {
      action: "create_card",
      description: "Create a card in a Trello list.",
      params: obj({ list_id: s("List id."), name: s("Card title."), desc: s("Description (Markdown)."), due: s("Due date (ISO 8601).") }, ["list_id", "name"]),
      write: true,
      run: async (a, c) => card(await c.post("/cards", { idList: decodeURIComponent(idArg(a, "list_id")), name: str(a, "name", 16_384), desc: optStr(a, "desc", 16_384), due: optStr(a, "due", 40), pos: "bottom" })),
    },
    {
      action: "comment_card",
      description: "Add a comment to a Trello card.",
      params: obj({ card_id: s("Card id."), text: s("Comment text.") }, ["card_id", "text"]),
      write: true,
      run: async (a, c) => pick(await c.post(`/cards/${idArg(a, "card_id")}/actions/comments`, { text: str(a, "text", 16_384) }), ["id", "date"]),
    },
  ],
};
