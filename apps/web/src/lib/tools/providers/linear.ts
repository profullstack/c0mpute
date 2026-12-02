// Linear with a personal API key. GraphQL API: https://linear.app/developers/graphql
// (Authorization: <API key>, no Bearer prefix for personal keys).

import type { ProviderModule } from "./types";
import { arr, cut, limit, num, obj, optStr, s, str, matchArg } from "./shared";

const GQL = "https://api.linear.app/graphql";
const ISSUE = "id identifier title url priority createdAt updatedAt state { name } assignee { name } team { key }";
const issue = (x: any) => ({ id: x?.id, identifier: x?.identifier, title: x?.title, url: x?.url, priority: x?.priority, state: x?.state?.name ?? null, assignee: x?.assignee?.name ?? null, team: x?.team?.key ?? null, created_at: x?.createdAt, updated_at: x?.updatedAt, description: cut(x?.description, 8000) });

export const linear: ProviderModule = {
  id: "linear",
  name: "Linear",
  blurb: "Issues, teams and comments in Linear.",
  apiBase: "https://api.linear.app",
  hosts: ["api.linear.app"],
  token: { label: "API key", hint: "A personal API key (lin_api_...) from Settings > Security & access.", docs: "https://linear.app/settings/account/security" },
  header: (t) => ({ authorization: t }),
  verify: async (c) => {
    const d = await c.graphql(GQL, "query { viewer { name email } }");
    return d?.viewer?.name ?? d?.viewer?.email ?? null;
  },
  tags: ["projects"],
  actions: [
    {
      action: "list_teams",
      description: "List Linear teams (id, key, name); create_issue needs a team id.",
      params: obj({}),
      write: false,
      run: async (_a, c) => arr((await c.graphql(GQL, "query { teams(first: 100) { nodes { id key name } } }"))?.teams?.nodes),
    },
    {
      action: "list_issues",
      description: "List recent Linear issues, optionally for one team key or matching text.",
      params: obj({ team_key: s("Team key, e.g. ENG."), query: s("Text in the title."), first: limit(25, 100), after: s("Paging cursor from a previous answer.") }),
      write: false,
      run: async (a, c) => {
        const filter: Record<string, unknown> = {};
        const team = optStr(a, "team_key", 20);
        if (team) filter.team = { key: { eq: team } };
        const q = optStr(a, "query", 200);
        if (q) filter.title = { containsIgnoreCase: q };
        const d = await c.graphql(GQL, `query($first: Int!, $after: String, $filter: IssueFilter) { issues(first: $first, after: $after, filter: $filter, orderBy: updatedAt) { nodes { ${ISSUE} } pageInfo { hasNextPage endCursor } } }`, { first: num(a, "first", 25, 1, 100), after: optStr(a, "after", 200) ?? null, filter });
        return { issues: arr(d?.issues?.nodes).map(issue), next: d?.issues?.pageInfo?.hasNextPage ? d.issues.pageInfo.endCursor : null };
      },
    },
    {
      action: "get_issue",
      description: "Read one Linear issue by identifier (ENG-123) or id, with its description.",
      params: obj({ id: s("Identifier like ENG-123, or the issue id.") }, ["id"]),
      write: false,
      run: async (a, c) => issue((await c.graphql(GQL, `query($id: String!) { issue(id: $id) { ${ISSUE} description } }`, { id: matchArg(a, "id", /^[A-Za-z0-9-]{1,64}$/, "an issue identifier like ENG-123") }))?.issue),
    },
    {
      action: "create_issue",
      description: "Create a Linear issue in a team.",
      params: obj({ team_id: s("Team id (list_teams gives it)."), title: s("Title."), description: s("Description (Markdown)."), priority: { type: "integer", minimum: 0, maximum: 4, description: "0 none, 1 urgent, 2 high, 3 medium, 4 low." } }, ["team_id", "title"]),
      write: true,
      run: async (a, c) => {
        const input: Record<string, unknown> = { teamId: matchArg(a, "team_id", /^[A-Za-z0-9-]{1,64}$/, "a team id"), title: str(a, "title", 500) };
        const d = optStr(a, "description", 60_000);
        if (d) input.description = d;
        if (typeof a.priority === "number") input.priority = num(a, "priority", 0, 0, 4);
        const r = await c.graphql(GQL, `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE} } } }`, { input });
        return { success: !!r?.issueCreate?.success, issue: issue(r?.issueCreate?.issue) };
      },
    },
    {
      action: "comment_issue",
      description: "Comment on a Linear issue.",
      params: obj({ issue_id: s("Issue id or identifier (ENG-123)."), body: s("Comment (Markdown).") }, ["issue_id", "body"]),
      write: true,
      run: async (a, c) => {
        const r = await c.graphql(GQL, "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id url createdAt } } }", { input: { issueId: matchArg(a, "issue_id", /^[A-Za-z0-9-]{1,64}$/, "an issue id"), body: str(a, "body", 60_000) } });
        return { success: !!r?.commentCreate?.success, ...(r?.commentCreate?.comment ?? {}) };
      },
    },
  ],
};
