# Team rooms: group chat with ChatGPT and Claude, by text or on a call

A team room is one conversation shared by several people and several AI
models. Each model is a named participant ("ChatGPT", "Claude") that answers
under its own name and reads what the people and the other models said. The
room can go onto a phone call where the models speak.

Page: `https://c0mpute.com/chat/rooms`. Code: `apps/web/src/lib/rooms/`,
`apps/web/src/lib/grid/invites.ts`.

## How it works

- **A room belongs to a team.** Teams are the Grid teams (`grid_orgs`, DIP
  0054). Your first room makes your team, named after you ("John's Org").
- **Invite by email.** A team owner or admin enters an address
  (`POST /api/v1/rooms/<id>/invite { email }`). We mail a one-time link
  (`/invite/<token>`). Whoever opens it while signed in joins the team and the
  room. A c0mpute account has no email of its own, so the address is only where
  the link goes: nothing is ever linked or granted by matching an email. The
  link is 32 random bytes, stored hashed, single use, and expires in 7 days.
- **Teams.** Make as many teams as you like on the page ("teams") or with
  `POST /api/v1/rooms/teams { name }`: one for your people, one for your
  agents. Invite into a team by email (`POST /api/v1/grid/orgs/<id>/invites`),
  open a room on it (`POST /api/v1/rooms { org_id }`), and bring everyone on
  the team into a room at once (`POST /api/v1/rooms/<id>/team`). An agent
  joins like a person: it opens the emailed link signed in to its own account.
- **Who is here.** The left column lists the room's people, its AI
  participants, pending invites (address masked for everyone but the team's
  owner and admins) and teammates not yet in the room. The models are given
  the same member list and told it is the real one.
- **AI participants** are pinned to a provider and model: `chatgpt` (OpenAI
  GPT-5), `claude` (Claude Sonnet 5.5), `claude-opus`, `chatgpt-mini`, and
  `c0mpute` (an open model on the network). A room has up to four; the default
  is c0mpute first, then ChatGPT and Claude. Each one is told what it is and
  who seated it, so it can answer "how did you get in here?" from facts. A participant whose provider has no key on the server
  (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) is listed as unavailable and cannot be
  seated; new rooms default to the ones that can answer. This is the one place a paid provider is called first
  rather than as a fallback, because pinning those two is the feature.
- **Who answers.** `@claude` or `@chatgpt` asks only that one; `@all` asks every
  model. With no mention, every model answers in "always" mode and none in
  "mention" mode (the person who made the room switches it). Models answer in
  room order, each seeing the answers before it.
- **Updates.** Every insert and edit raises a per-room `rev`. A client asks
  `GET /api/v1/rooms/<id>/messages?after=<rev>` every 2 s and gets new
  messages, answers that filled in, and lines said on the call.
- **Storage.** `chat_rooms`, `chat_room_members`, `chat_room_messages` in the
  site database, created on first use. Message text is sealed at rest
  (AES-256-GCM bound to its row) with the same key as account conversations.
- **Access.** A person reads a room only while they are in it and on its team.
  Removing someone from the team ends their access to its rooms at once.

## The call

The call runs on [group.call](https://group.call.pit.world): a phone party
line with a four-digit code. `POST /api/v1/rooms/<id>/call` opens a group.call
room, rings any phone numbers given, and posts the number and code in the
room. People dial the number and key the code. What is said is mirrored into
the room as text. Anyone in the room can end the call; it also ends when
everyone hangs up, when the person who started it runs out of balance, or
after `C0MPUTE_ROOM_CALL_MAX_MINUTES`.

There are two ways the models are heard (`C0MPUTE_CALL_VOICE`):

- **`say` (default).** The model that answers in the text room answers the
  call too. The server reads the line's transcript every few seconds, and when
  someone says a model's name ("Claude, what do you think?", or "everyone")
  it asks that model with the whole room as context and has group.call speak
  the answer ("Claude says: ..."). Nobody answers unless named. It needs
  nothing but group.call, the answer arrives a few seconds after the question,
  and it is written into the room as that model's message. A speakerphone
  playing an answer back is recognised and not treated as a new question.
- **`sip`.** Each model is an ElevenLabs voice agent dialled in over SIP (one
  per model), with natural turn-taking. They get the room's name, who is in it
  and the last few chat lines as SIP headers (`X-C0-*`); the carrier refuses
  header values with most punctuation, so those are reduced to letters,
  digits, spaces, periods, colons and hyphens. The voice service runs each
  model itself, so ChatGPT and Claude are both dialled in even on a server
  with no OpenAI key. It needs credits on the ElevenLabs account: with none,
  the call connects and the agent never joins ("The AI agent you are trying to
  reach is not available").

Setup, once per deployment:

1. A service account on the group.call instance
   (`GROUPCALL_SERVICE_ACCOUNTS=c0mpute=<sha256 of its key>` there) and its key
   here: `GROUPCALL_API_KEY=gc_...`. Optional `GROUPCALL_URL`. That is all
   `say` mode needs.
2. For `sip` mode: `ELEVENLABS_API_KEY=... bun apps/web/scripts/deploy-call-agents.ts`
   creates or updates the two agents and prints `C0MPUTE_CALL_AGENT_SIP=...`;
   set it and `C0MPUTE_CALL_VOICE=sip`.

Without the key the page says calls are not set up; text rooms work regardless.

## Price

A paid feature with no free tier, charged to the c0mpute balance:

| What | Charged to | Price |
| --- | --- | --- |
| A ChatGPT or Claude answer | whoever's message asked for it | provider list price x 1.25 x team multiplier |
| An open-model (`c0mpute`) answer | whoever asked | the network's own price |
| A call, `say` mode | whoever started it | $0.03 per started minute x team multiplier, plus each spoken answer at the answer price |
| A call, `sip` mode | whoever started it | $0.15 per AI participant per started minute x team multiplier |
| People talking to each other | nobody | free |

The team multiplier is 1 for a team of one and rises 15% for each further
member: 1.15 for two, 1.30 for three. Opening a room or starting a call needs
a balance of at least $1 (HTTP 402 with `top_up_url` otherwise). An answer is
charged before it is shown; if the charge fails the answer is not revealed.

Our own accounts (`C0MPUTE_ADMIN_SUBS`, or an Infernet admin) are unmetered,
as everywhere else on the site: no balance check and no charge. Their
teammates still pay for what they ask.

Settings: `C0MPUTE_ROOM_MEMBER_SURCHARGE` (0.15), `C0MPUTE_ROOM_MIN_BALANCE_USD`
(1), `C0MPUTE_ROOM_CALL_SPOKEN_USD_PER_MIN` (0.03), `C0MPUTE_ROOM_CALL_AGENT_USD_PER_MIN` (0.15),
`C0MPUTE_ROOM_CALL_MAX_MINUTES` (120).

## API

All under `https://c0mpute.com/api/v1`, with a session or an API key
(`Authorization: Bearer c0k_...`). App (OAuth) keys are refused.

| Call | Does |
| --- | --- |
| `GET /rooms` | your rooms, team rooms you could join, your teams |
| `POST /rooms { name?, org_id?, agents?, reply_mode? }` | open a room |
| `GET /rooms/agents` | the AI participants a room can have |
| `GET /rooms/<id>` · `PATCH` · `DELETE` | read, change, delete |
| `GET /rooms/<id>/messages?after=<rev>` | what changed |
| `POST /rooms/<id>/messages { content }` | say something |
| `POST /rooms/<id>/join` · `/leave` | join a team room, leave |
| `POST /rooms/<id>/invite { email }` | invite by email |
| `POST /rooms/<id>/call { phones? }` · `DELETE` | start, end the call |
| `GET /rooms/teams` · `POST { name }` | your teams with members and invites; make a team |
| `POST /rooms/<id>/team` | add the whole team to the room |
| `POST /invites { email }` | invite to your own team, no room |
| `GET /grid/orgs/<id>/invites` · `POST` · `DELETE ?invite=` | a team's invites |
| `GET /invites/<token>` · `POST` | what a link is for, accept it |

MCP (`/api/mcp`): `rooms_list`, `room_create`, `room_read`, `room_post`,
`room_invite`, `room_call`, `room_add_team`, `teams_list`, `team_create`,
`team_invite`.

Not built yet: the `c0mpute` CLI and TUI commands for rooms.
