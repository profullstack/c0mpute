/**
 * Solutions: one entry per c0mpute feature in the gallery's "built with"
 * vocabulary (BUILT_WITH in lib/gallery.ts). The Solutions menu, /solutions and
 * /solutions/<slug> all read this list, and solutions.test.ts fails if it and
 * BUILT_WITH drift apart.
 *
 * Keep every claim checkable: a command that exists, a route that answers, a
 * page that is live. No prices and no numbers that change without a deploy.
 * Commands here are copied from the docs, the CLI's own help and the route
 * handlers; when one of those changes, change it here too.
 */

export type SolutionLink = { href: string; label: string };

export type UseCase = {
  title: string;
  /** Who does this and why, in a sentence or two. */
  text: string;
  /** A concrete example, shown in a code block. */
  example: string;
};

export type Solution = {
  /** URL segment, lowercase kebab-case. Never changes once published. */
  slug: string;
  /** What it costs, what is free, and the top-up button. solutions.test.ts holds the numbers to the code that charges them. */
  price: { rate: string; free: string; button?: string };
  /** Exactly the BUILT_WITH label, so gallery entries match on it. */
  label: string;
  /** Short line for the menu. */
  desc: string;
  /** One or two sentences: what it is. */
  summary: string;
  /** Everything needed before the first example runs. */
  install: string;
  /** The smallest thing that works. */
  example: string;
  /** What comes back, in a sentence. */
  result: string;
  useCases: UseCase[];
  /** Where to go next. Site-relative or absolute. */
  links: SolutionLink[];
};

const REPO = "https://github.com/profullstack/c0mpute/blob/master";

const INSTALL = "curl -fsSL https://c0mpute.com/install.sh | sh";

const API_KEY = `# an API key (c0k_...) from the keys tab at https://c0mpute.com/chat
export C0MPUTE_KEY=c0k_...`;

const CHAT_ONLY = `# nothing to install: sign in at
https://c0mpute.com/chat`;

export const SOLUTIONS: Solution[] = [
  {
    slug: "hosting",
    price: { rate: "Not billed yet. The network's list price is $0.004 per GiB a month for each copy.", free: "Free for now: up to 5 small sites per account on our cloud node, or as many as your own nodes hold." },
    label: "c0mpute hosting",
    desc: "sites on the network, self-healing copies",
    summary:
      "Publish a folder as a website held by nodes on the network. Copies are kept on several machines and repaired when one goes away. Every site gets a gateway URL and can take a custom domain.",
    install: INSTALL,
    example: `c0mpute hosting publish ./public --name my-site`,
    result:
      "The site is live at https://gateway.c0mpute.com/s/<site_id>/ once its copies are placed. Publishing the same name again is a new version of the same site.",
    useCases: [
      {
        title: "A blog or docs site on your own domain",
        text: "Build with any static generator, publish the output folder, and point a domain at it. Publish again after each build.",
        example: `npm run build
c0mpute hosting publish ./dist --name my-blog --domain blog.example.org`,
      },
      {
        title: "Publish what a chat just made",
        text: "Ask the chat to write a page, then publish the files from that conversation without leaving it.",
        example: `# in c0mpute.com/chat
/push hosting my-landing-page
/push hosting ls
/push hosting rm my-landing-page`,
      },
      {
        title: "A private site",
        text: "Seal the whole site on your machine before it leaves. Nodes and gateways hold only ciphertext; the browser decrypts it with a key in the link that is never sent to the gateway.",
        example: `c0mpute hosting publish ./dir --name team-notes --private
# -> https://gateway.c0mpute.com/p/<id>/#k=<key>`,
      },
    ],
    links: [
      { href: "/apps", label: "apps & hosting" },
      { href: "/dashboard/disk", label: "my hosting" },
      { href: `${REPO}/docs/hosting.md`, label: "hosting docs" },
    ],
  },
  {
    slug: "chat-api",
    price: { rate: "By the token and by the model: from $0.005 in and $0.02 out per 1M tokens. The price of every model is on /models.", free: "10 messages a day" },
    label: "c0mpute chat API",
    desc: "OpenAI-compatible, with tool calling",
    summary:
      "An OpenAI-compatible chat completions endpoint answered by open models on network nodes. Streaming and tool calling work, so existing OpenAI clients need only a base URL and a key.",
    install: API_KEY,
    example: `curl -sS https://c0mpute.com/v1/chat/completions \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"model": "auto", "messages": [{"role": "user", "content": "hello"}]}'`,
    result: "A standard chat completion object. List the models online with GET https://c0mpute.com/v1/models.",
    useCases: [
      {
        title: "Point an existing OpenAI app at it",
        text: "Any OpenAI SDK works: change the base URL and the key, keep the rest of the code.",
        example: `from openai import OpenAI

client = OpenAI(base_url="https://c0mpute.com/v1", api_key="c0k_...")
reply = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Summarise this ticket in one line: ..."}],
)
print(reply.choices[0].message.content)`,
      },
      {
        title: "An agent that calls your tools",
        text: "Offer functions with the standard tools field. The model asks for one, you run it and send the result back with the same id.",
        example: `curl -sS https://c0mpute.com/v1/chat/completions \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"model": "auto",
       "messages": [{"role": "user", "content": "What is the weather in Paris?"}],
       "tools": [{"type": "function", "function": {
         "name": "get_weather", "description": "Current weather for a city",
         "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}}]}'
# -> choices[0].finish_reason = "tool_calls"`,
      },
      {
        title: "Structured output for a pipeline",
        text: "Ask for JSON and parse the reply in a script: classify tickets, extract fields, tag content.",
        example: `curl -sS https://c0mpute.com/v1/chat/completions \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"model": "auto", "response_format": {"type": "json_object"},
       "messages": [{"role": "user",
         "content": "Return JSON with keys sentiment and topic for: the update broke my login"}]}'`,
      },
    ],
    links: [
      { href: "/docs#api", label: "chat API docs" },
      { href: "/chat", label: "get an API key" },
      { href: "/agents", label: "agents & MCP" },
    ],
  },
  {
    slug: "decide-api",
    price: { rate: "Billed like chat, by the token: each question is asked several times, and every ask is one short answer.", free: "Uses your 10 free messages a day" },
    label: "c0mpute decide API",
    desc: "typed answers your code can branch on",
    summary:
      "Ask typed questions about a piece of text or JSON and get values back instead of prose: one of your options, an integer score, or true/false. Nothing to parse, and each answer says how many of the repeated asks agreed.",
    install: API_KEY,
    example: `curl -sS https://c0mpute.com/api/v1/decide \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"state": "I was charged twice and nobody answers!",
       "questions": {
         "team": {"type": "choice", "question": "Who owns this ticket?", "options": ["billing", "support", "sales"]},
         "anger": {"type": "score", "question": "How angry is the customer?", "min": 0, "max": 10},
         "urgent": {"type": "bool", "question": "Does it need a reply today?"}}}'`,
    result:
      'An answers object with one typed value per question (choice, score or value), plus probabilities, confidence and votes. The probabilities and confidence are vote shares over the repeated asks (samples, default 5), not calibrated model probabilities; the reply says method: "vote_share".',
    useCases: [
      {
        title: "Route a support ticket",
        text: "Pick the owning team and flag urgency in one call, then branch on the values. Send low-confidence tickets to a person instead of trusting the pick.",
        example: `r = requests.post("https://c0mpute.com/api/v1/decide",
    headers={"Authorization": "Bearer c0k_..."},
    json={"state": ticket_text, "questions": {
        "team": {"type": "choice", "question": "Who owns this ticket?",
                 "options": ["billing", "support", "sales"]},
        "urgent": {"type": "bool", "question": "Does it need a reply today?"}}}).json()

team = r["answers"]["team"]
queue = team["choice"] if (team["confidence"] or 0) >= 0.8 else "human-review"`,
      },
      {
        title: "Score a record against a rubric",
        text: "Send the record as JSON and ask several score questions at once. Every question is answered against the same state in one request.",
        example: `curl -sS https://c0mpute.com/api/v1/decide \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"state": {"role": "backend engineer", "resume": "8 years Go and Postgres, led a team of 4"},
       "questions": {
         "fit": {"type": "score", "question": "How well does the resume fit the role?", "min": 0, "max": 10},
         "senior": {"type": "bool", "question": "Is this a senior candidate?"}}}'`,
      },
      {
        title: "One cheap yes/no check",
        text: "Set samples to 1 for a single ask. You get the value alone: with one vote the probability and confidence fields are null.",
        example: `curl -sS https://c0mpute.com/api/v1/decide \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"samples": 1, "state": "Win a free cruise, click here now",
       "questions": {"spam": {"type": "bool", "question": "Is this message spam?"}}}'
# -> answers.spam = {"type": "bool", "value": true, "probability": null, "confidence": null, "votes": 1}`,
      },
    ],
    links: [
      { href: "/docs#decide", label: "decide API docs" },
      { href: "/chat", label: "get an API key" },
      { href: "/agents", label: "agents & MCP" },
    ],
  },
  {
    slug: "infernet-chat",
    price: { rate: "By the token and by the model: from $0.005 in and $0.02 out per 1M tokens. A short answer costs a small fraction of a cent on most models.", free: "10 messages a day" },
    label: "Infernet chat",
    desc: "chat with open models, web or CLI",
    summary:
      "Chat with open models served by Infernet provider nodes, in the browser or from the terminal. The same chat runs the slash commands for images, music, video and publishing.",
    install: `# browser: nothing to install
https://c0mpute.com/chat

# terminal
${INSTALL}
c0mpute chat login`,
    example: `c0mpute chat "explain rendezvous hashing in two sentences"`,
    result: "The answer streams back from a node on the network. Conversations are the same in the browser and the terminal.",
    useCases: [
      {
        title: "A terminal assistant",
        text: "Ask from the shell you are already in, and pipe the answer where you need it.",
        example: `c0mpute chat "write a jq filter that keeps objects where status is failed"`,
      },
      {
        title: "Pick the model yourself",
        text: "See which models are online and how many nodes serve each, then ask one by name.",
        example: `c0mpute pool                 # live nodes per model
c0mpute pool qwen
c0mpute infernet chat --model huihui_ai/qwen3.5-abliterated:4b "summarise this"`,
      },
      {
        title: "One chat for text, pictures, music and publishing",
        text: "The slash commands run the other solutions from the same conversation.",
        example: `# in c0mpute.com/chat
/image a lighthouse in a storm, oil painting
/music lo-fi hip hop for a rainy night
/push hosting my-site`,
      },
    ],
    links: [
      { href: "/chat", label: "open chat" },
      { href: "/docs#chat-commands", label: "chat commands" },
      { href: "https://infernetprotocol.com", label: "infernetprotocol.com" },
    ],
  },
  {
    slug: "web-fetch",
    price: { rate: "$0.001 a page ($1 per 1,000), charged only when the site answers.", free: "25 pages a day", button: "add $5 credit (5,000 pages)" },
    label: "c0mpute web fetch",
    desc: "any public page, $0.001, one API call",
    summary:
      "Send a URL, get the page back. Pages are fetched by many machines in different places, not from a single IP. $0.001 a page ($1 per 1,000), charged only when the site answers. 25 pages a day are free. No browser and no proxy list to run.",
    install: `# sign in and create a key: https://c0mpute.com/account
export C0MPUTE_KEY=c0k_...`,
    example: `curl -s https://c0mpute.com/v1/fetch \\
  -H "Authorization: Bearer $C0MPUTE_KEY" \\
  -H "content-type: application/json" \\
  -d '{"url":"https://example.com/"}'`,
    result: "You get pages[0] with the site's status, headers and body (up to 1 MiB), which machine fetched it, how long it took and what it cost. A page that could not be fetched costs nothing.",
    useCases: [
      {
        title: "Ten pages in one call",
        text: "Up to 10 urls a call, fetched side by side. Send several calls at once for more.",
        example: `curl -s https://c0mpute.com/v1/fetch -H "Authorization: Bearer $C0MPUTE_KEY" \\
  -H "content-type: application/json" \\
  -d '{"urls":["https://www.python.org/","https://go.dev/","https://nodejs.org/en"]}' \\
  | jq '.pages[] | {url, status, cost_usd}'`,
      },
      {
        title: "Feed a crawler or an AI agent",
        text: "Plain JSON in, HTML out, from any language. Add headers when a site wants a language or a user agent.",
        example: `import os, requests
r = requests.post("https://c0mpute.com/v1/fetch",
    headers={"Authorization": "Bearer " + os.environ["C0MPUTE_KEY"]},
    json={"url": "https://news.ycombinator.com/", "headers": {"accept-language": "en"}})
print(r.json()["pages"][0]["body"][:500])`,
      },
      {
        title: "What it does not do",
        text: "It is a plain GET: no JavaScript, no logins, no captcha solving. It follows robots.txt and reaches public addresses only. For a page that needs a browser, use the screenshot tool or rent a browser.",
        example: `# a real browser takes the picture
curl -s https://c0mpute.com/v1/tools/execute -H "Authorization: Bearer $C0MPUTE_KEY" \\
  -H "content-type: application/json" \\
  -d '{"tool":"crawl.screenshot","args":{"url":"https://example.com/"}}'`,
      },
    ],
    links: [
      { href: "/account", label: "get a key" },
      { href: "/checkout?option=5&source=web-fetch", label: "add credit" },
      { href: "/tools", label: "all tools and prices" },
      { href: "/rent/browser", label: "rent a browser" },
    ],
  },
  {
    slug: "jobs",
    price: { rate: "The winning bid, never more than the price cap you set.", free: "None. A job needs a balance." },
    label: "c0mpute jobs",
    desc: "batch work, sealed-bid under your cap",
    summary:
      "Run batch work on other people's machines. Every job is a sealed-bid auction under the price cap you set, the lowest bid wins, and the result comes back with a receipt.",
    install: INSTALL,
    example: `c0mpute transcode submit input.mov --preset hls --max-price 1.25 --output hls.zip`,
    result: "Nodes bid under your cap, one runs the job, and you get the output and a receipt. Follow it with the commands under \"track jobs\" in the docs.",
    useCases: [
      {
        title: "Transcode video without a render box",
        text: "Send a file, name a preset and a cap. Good for a backlog of uploads or a one-off 4K encode.",
        example: `c0mpute transcode preset list
c0mpute transcode submit input.mp4 --preset video-4k --max-price 5.00 --output output.mp4`,
      },
      {
        title: "A distributed scraper",
        text: "Fetch many public pages from many machines: one job per URL, each its own auction. robots.txt is honoured and private addresses are refused.",
        example: `export C0MPUTE_JOBS_TOKEN=$(openssl rand -hex 24)
c0mpute jobs serve --max-price 0.01 &
grep -v '^#' urls.txt | xargs -P 8 -I{} curl -s http://127.0.0.1:8788/v1/jobs \\
  -H "Authorization: Bearer $C0MPUTE_JOBS_TOKEN" \\
  -d '{"workload":"crawl.fetch","spec":{"v":1,"url":"{}"}}'`,
      },
      {
        title: "Workflow steps from your own automation",
        text: "Run a transform or a webhook step on the network from any tool that can make an HTTP call. Step payloads are visible to the worker that wins, so keep secrets out of them.",
        example: `curl -s http://127.0.0.1:8788/v1/jobs -H "Authorization: Bearer $C0MPUTE_JOBS_TOKEN" \\
  -d '{"workload":"workflow.step","spec":{"v":1,"kind":"transform",
       "config":{"expression":"items[].name"},"input":{"items":[{"name":"a"}]}}}'`,
      },
    ],
    links: [
      { href: "/market", label: "market" },
      { href: "/docs#transcode", label: "submit a job" },
      { href: "/docs#crawl", label: "distributed scraping" },
      { href: "/docs#jobs", label: "track jobs" },
    ],
  },
  {
    slug: "music",
    price: { rate: "$0.005 a song.", free: "Uses your 10 free messages a day" },
    label: "c0mpute music",
    desc: "songs and albums from a prompt",
    summary:
      "Songs rendered on network workers with ACE-Step 1.5, with or without vocals, and whole albums: a band, named songs with lyrics, cover art and a zip.",
    install: CHAT_ONLY,
    example: `/music lo-fi hip hop for a rainy night`,
    result: "An instrumental track, playable in the chat, in a few minutes.",
    useCases: [
      {
        title: "A music bed for a video or podcast",
        text: "Describe the style and get an instrumental you can put under narration.",
        example: `/music warm acoustic guitar, slow, hopeful, no drums`,
      },
      {
        title: "A song with your words",
        text: "Add a line that says lyrics: and then the words, and the track is sung.",
        example: `/music synthpop
lyrics:
[verse]
neon on the water, static in the rain
[chorus]
we were never offline`,
      },
      {
        title: "A whole album from one idea",
        text: "One prompt becomes a band, eight named songs with lyrics, cover art and a zip to download.",
        example: `/album dark synthwave about a drowned city`,
      },
    ],
    links: [
      { href: "/chat", label: "open chat" },
      { href: "/docs#chat-commands", label: "chat commands" },
    ],
  },
  {
    slug: "speech",
    price: { rate: "The winning bid under your cap. Recent clips went for about $0.002 each.", free: "None from your own bridge. A job needs a balance." },
    label: "c0mpute speech",
    desc: "text to speech on network nodes",
    summary:
      "Text to speech rendered by nodes on the network, for narration, podcasts and voice calls. A small local bridge takes your text over HTTP and buys the audio from the network.",
    install: `${INSTALL}
export C0MPUTE_SPEECH_TOKEN=$(openssl rand -hex 24)
c0mpute speech serve --max-price-usd 0.01 &     # listens on 127.0.0.1:8787`,
    example: `curl -s http://127.0.0.1:8787/v1/tts \\
  -H "Authorization: Bearer $C0MPUTE_SPEECH_TOKEN" -H "Content-Type: application/json" \\
  -d '{"text": "Hello from the network.", "engine": "kokoro", "voice": "af_sarah"}' \\
  -o hello.wav`,
    result: "A WAV file. GET /v1/voices on the same bridge lists every engine and voice.",
    useCases: [
      {
        title: "Narrate an article or a script",
        text: "Send paragraphs one at a time and join the files: a blog post becomes an audio version.",
        example: `curl -s http://127.0.0.1:8787/v1/voices | head -40      # choose a voice
curl -s http://127.0.0.1:8787/v1/tts \\
  -H "Authorization: Bearer $C0MPUTE_SPEECH_TOKEN" -H "Content-Type: application/json" \\
  -d '{"text": "Chapter one. It began with a deploy.", "engine": "kokoro", "voice": "af_sarah", "speed": 0.95}' \\
  -o chapter-1.wav`,
      },
      {
        title: "Transcribe a recording",
        text: "The same bridge serves speech to text at /v1/stt: post the audio as the request body, for meeting notes or captions.",
        example: `curl -s "http://127.0.0.1:8787/v1/stt?language=en" \\
  -H "Authorization: Bearer $C0MPUTE_SPEECH_TOKEN" -H "Content-Type: audio/wav" \\
  --data-binary @meeting.wav`,
      },
      {
        title: "Serve voices from your own node",
        text: "A worker installs CPU voices on first start. Check or change that on a machine you run.",
        example: `c0mpute tts voices             # supported voices
c0mpute tts setup              # install the CPU engines now
c0mpute tts auto off           # leave speech to other nodes`,
      },
    ],
    links: [
      { href: "/docs", label: "CLI docs" },
      { href: "/providers", label: "run a node" },
    ],
  },
  {
    slug: "images",
    price: { rate: "$0.002 a picture ($2 per 1,000).", free: "Uses your 10 free messages a day" },
    label: "c0mpute images",
    desc: "pictures from a prompt, on CPU workers",
    summary:
      "Pictures drawn on network CPU workers with Z-Image-Turbo. Ask in chat and the image arrives in about two minutes. No GPU of your own is involved.",
    install: CHAT_ONLY,
    example: `/image a lighthouse in a storm, oil painting`,
    result: "A PNG in the conversation, in about two minutes.",
    useCases: [
      {
        title: "A hero image for a post or landing page",
        text: "Describe the subject and the style. Ask again with a changed prompt until it fits.",
        example: `/image isometric illustration of a small server rack on a desk, soft pastel colours`,
      },
      {
        title: "Cover art",
        text: "Art for a podcast episode, a playlist or a release.",
        example: `/image album cover, a drowned city at night seen from above, synthwave palette`,
      },
      {
        title: "Publish it straight away",
        text: "Draw the image, have the chat write a page around it, and publish both.",
        example: `/image product shot of a ceramic mug on a wooden table, morning light
# then: "write a one-page site for this mug using that image"
/push hosting mug-shop`,
      },
    ],
    links: [
      { href: "/chat", label: "open chat" },
      { href: "/docs#chat-commands", label: "chat commands" },
    ],
  },
  {
    slug: "video",
    price: { rate: "$0.025 a shot. A 30 second video is several shots.", free: "Uses your 10 free messages a day" },
    label: "c0mpute video",
    desc: "short clips and promo videos",
    summary:
      "Short clips rendered on network workers with the Wan models, from chat or over the API, and promo videos of a website with narration and music. A /video is 30 seconds by default (5 to 60), Wan 2.2 5B shots planned around your subjects and cut together on GPU workers.",
    install: API_KEY,
    example: `curl -sS https://c0mpute.com/api/v1/videos \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -H "Prefer: wait=7200" \\
  -d '{"prompt": "a paper boat crossing a puddle"}' \\
  -o clip.mp4 -w '%{http_code}\\n'`,
    result: "An MP4 when it finishes inside the wait, otherwise a 202 with a status URL to poll.",
    useCases: [
      {
        title: "A clip from chat",
        text: "No key and no code: ask in the chat and come back for it.",
        example: `# in c0mpute.com/chat
/video a paper boat crossing a puddle`,
      },
      {
        title: "A promo video of your site",
        text: "Give it a URL and a look (pixar, anime, claymation or flat) and get a promo video with narration and music. Add vertical for phones.",
        example: `/promo https://example.org pixar
/promo https://example.org anime vertical`,
      },
      {
        title: "Start a clip from a script and poll",
        text: "Queue it from a job or a build step and fetch the file when it is done.",
        example: `curl -sS https://c0mpute.com/api/v1/videos -H "Authorization: Bearer $C0MPUTE_KEY" \\
  -H "Content-Type: application/json" -d '{"prompt": "a paper boat crossing a puddle"}'
# -> 202 {"id":"<id>","status":"pending","poll":"/api/v1/videos/<id>","video":"/api/v1/videos/<id>/video"}
curl -sS https://c0mpute.com/api/v1/videos/<id> -H "Authorization: Bearer $C0MPUTE_KEY"
curl -sS https://c0mpute.com/api/v1/videos/<id>/video -H "Authorization: Bearer $C0MPUTE_KEY" -o clip.mp4`,
      },
    ],
    links: [
      { href: "/docs#videos", label: "video API docs" },
      { href: "/chat", label: "open chat" },
    ],
  },
  {
    slug: "fine-tune",
    price: { rate: "GPU time by the hour. You see the estimate and set a cap before it starts.", free: "None. Training needs a balance." },
    label: "fine-tune",
    desc: "train a model on your own writing",
    summary:
      "Give c0mpute a folder of writing and a small open model, and a worker on the network fine-tunes it while you watch the loss fall. Then chat with the result.",
    install: INSTALL,
    example: `cat > job.json <<'EOF'
{ "name": "my-agent", "kind": "lora",
  "base_model": "HuggingFaceTB/SmolLM2-135M-Instruct",
  "system_prompt": "You are a concise, practical business strategist.",
  "hyperparams": { "max_steps": 200, "batch_size": 2, "seq_len": 256 } }
EOF

# corpus.jsonl: one {"title": "...", "text": "..."} per line
c0mpute infernet text train --job job.json --dataset corpus.jsonl --output ./adapter --yes`,
    result: "A LoRA adapter in ./adapter, with a live progress bar while it trains.",
    useCases: [
      {
        title: "An assistant that sounds like your company",
        text: "Train on your blog, docs or support answers, then ask it questions in your own voice.",
        example: `c0mpute infernet text chat --adapter ./adapter "How should I price my SaaS?"`,
      },
      {
        title: "Training you can check",
        text: "Run the same job on several workers and compare, with a cap on what each may charge.",
        example: `c0mpute train lora --base Qwen/Qwen2.5-0.5B-Instruct --dataset data.jsonl \\
  --replicas 3 --max-price 1 --yes`,
      },
      {
        title: "Earn by training for others",
        text: "Set a machine up to take training and chat jobs from the network.",
        example: `${INSTALL}
npm i -g @infernetprotocol/cli
infernet model runtime setup --peft --yes
c0mpute infernet text serve`,
      },
    ],
    links: [
      { href: "/train", label: "train an AI agent" },
      { href: "/gallery?category=models", label: "fine-tuned models in the gallery" },
    ],
  },
  {
    slug: "model-router",
    price: { rate: "The price of the model it picks. Picking is free.", free: "10 messages a day, and /api/v1/route explains a pick for free" },
    label: "model router",
    desc: 'the model behind model: "auto"',
    summary:
      'Send model "auto" and the router picks the model and execution pattern for each request, checks the answer and falls back when a model fails. A free dry run shows the decision without running anything.',
    install: `# to see a routing decision: nothing, the dry run is public
# to run requests through it:
${API_KEY}`,
    example: `curl -sS https://c0mpute.com/api/v1/route -H "Content-Type: application/json" \\
  -d '{"model": "auto", "messages": [{"role": "user", "content": "Refactor this function to be iterative: ..."}]}'`,
    result:
      "How the request was classified, the plan the router would run (pattern, models, fallbacks, expected quality, cost and latency, and why), and the next-best alternatives.",
    useCases: [
      {
        title: "Stop choosing a model per request",
        text: "Use one model name everywhere and let easy questions go to small models and hard ones to larger ones.",
        example: `curl -sS https://c0mpute.com/v1/chat/completions \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"model": "auto", "messages": [{"role": "user", "content": "hello"}]}'`,
      },
      {
        title: "Cap cost and latency",
        text: "Tell the router what a request may cost and how long it may take, and it plans inside that.",
        example: `curl -sS https://c0mpute.com/api/v1/route -H "Content-Type: application/json" \\
  -d '{"model": "auto", "router": {"max_cost_usd": 0.01, "max_latency_ms": 20000},
       "messages": [{"role": "user", "content": "Draft a polite refund reply."}]}'`,
      },
      {
        title: "Explain a decision before you ship it",
        text: "Dry-run the prompts your product sends and read why each one would go where it goes.",
        example: `for p in "2+2?" "Prove that sqrt(2) is irrational." ; do
  curl -sS https://c0mpute.com/api/v1/route -H "Content-Type: application/json" \\
    -d "{\\"messages\\": [{\\"role\\": \\"user\\", \\"content\\": \\"$p\\"}]}"
done`,
      },
    ],
    links: [
      { href: "/docs#api", label: "chat API docs" },
      { href: "/solutions/chat-api", label: "c0mpute chat API" },
    ],
  },
  {
    slug: "apps",
    price: { rate: "Not billed yet. Databases are: $0.01 a CPU hour, $0.002 a GiB of memory an hour, $0.004 a GiB of disk a month, $0.01 a GiB sent.", free: "Free for now, best effort" },
    label: "c0mpute apps",
    desc: "backends and containers on the network",
    summary:
      "Deploy a Dockerfile as a running backend: an API, an MCP server, a bot, a worker with a SQLite database. The network keeps replicas on separate apps nodes (three by default, when that many are online), runs one, snapshots its state and promotes a standby when the primary goes away.",
    install: `${INSTALL}
c0mpute storage key init --backup-to id.backup   # once: the identity that owns your apps`,
    example: `c0mpute apps deploy ./api --name api --port 8080 --state /data`,
    result: "The app is built, published and started, and served by gateways at /a/<app_id>/. c0mpute apps status api shows its holders and health.",
    useCases: [
      {
        title: "An API with a database",
        text: "Any container that serves HTTP on one port. Name a state directory and it is snapshotted and carried to the next holder.",
        example: `c0mpute apps deploy ./api --name api --port 8080 --state /data
c0mpute apps secrets set api DATABASE_KEY=...
c0mpute apps logs api`,
      },
      {
        title: "Deploy with git push",
        text: "Add a c0mpute remote and push. A repo with an [app] section in c0mpute.toml deploys on push.",
        example: `c0mpute git install
git remote add c0 c0mpute://api
git push c0 main`,
      },
      {
        title: "Manage it from any of your machines",
        text: "An app belongs to your account key, not to the machine that deployed it. The same name is the same app from a laptop, a server or CI.",
        example: `c0mpute apps deploy ./api --name api      # from the laptop
c0mpute apps logs api                     # from the server: same app
c0mpute apps destroy api --yes            # from anywhere`,
      },
    ],
    links: [
      { href: "/apps", label: "apps & hosting" },
      { href: "/dashboard/disk", label: "my hosting" },
      { href: `${REPO}/docs/apps.md`, label: "apps docs" },
    ],
  },
  {
    slug: "desktop",
    price: { rate: "From $0.20 an hour, billed by the 5 minutes.", free: "1 hour a day" },
    label: "c0mpute cloud desktop",
    desc: "a Linux desktop, 1 hour free a day, VNC over the network",
    summary:
      "Rent a Linux desktop (Debian + Xfce, 2 vCPU, 4 GiB), free for 1 hour every day and then pay as you go from $0.20 an hour (billed by the 5 minutes from your c0mpute balance), and use it from a phone or any browser with the c0mpute.com/desktop app. VNC travels over the c0mpute network: the desktop's port is never on the internet, and the desktop and its files are wiped when the rental ends.",
    install: INSTALL,
    example: `c0mpute rent desktop --minutes 120`,
    result:
      "The first hour of the day costs nothing; after that you pay only for the time it runs. The CLI (and c0mpute.com/rent/desktop) gives you a c0mpute.com/desktop link: open it on any device and tap connect. Anyone with the link can use the desktop until it ends, so keep it private.",
    useCases: [
      {
        title: "A full desktop on your phone",
        text: "Open the link on your phone and add the desktop app to your home screen. The toolbar has a keyboard, ctrl, alt, esc, tab, right click and clipboard paste. Browser sessions go over TLS to a gateway, which relays the VNC bytes to the host over an encrypted libp2p stream.",
        example: `c0mpute rent desktop --minutes 480
# open the printed https://c0mpute.com/desktop#d=... link on the phone
c0mpute rent show <id>        # print the link again later`,
      },
      {
        title: "End-to-end VNC from your own machine",
        text: "connect forwards a local port to the desktop over the c0mpute network with no gateway in the path. Point any VNC client at it with the password the rental shows.",
        example: `c0mpute rent connect <id>
# then open vnc://127.0.0.1:5901
c0mpute rent extend <id> --minutes 120   # raise how long it may run; nothing is charged by this
c0mpute rent stop <id>              # end early; files are wiped`,
      },
      {
        title: "Let an agent rent one",
        text: "The c0mpute MCP server rents, checks and stops desktops for an AI agent from your balance, after it tells you the price and you confirm.",
        example: `# MCP at https://c0mpute.com/api/mcp
rent_box { "kind": "desktop", "days": 1, "confirm_charge": true }
rental_status { "id": "<id>" }   # the desktop link once it is running`,
      },
    ],
    links: [
      { href: "/rent/desktop", label: "rent a desktop" },
      { href: "/desktop", label: "open the desktop app" },
      { href: `${REPO}/dips/0038-rent-shell-desktop.md`, label: "DIP 0038" },
    ],
  },
  {
    slug: "exec",
    price: { rate: "$0.001 a run plus $0.0001 a second, under the cap you set.", free: "None. A run needs a balance." },
    label: "c0mpute exec",
    desc: "run one command on the network, paid per run",
    summary:
      "Run one shell command on a c0mpute node and get its stdout, stderr and exit code back, paid per execution from your c0mpute balance: $0.001 a run plus $0.0001 a second, with a spend cap on every call. It is what moshscript's $(cmd) runs on, so a script can mix local code, AI and remote commands in one file.",
    install: INSTALL,
    example: `c0mpute exec -- uname -sm`,
    result:
      "The command runs in a fresh, locked-down container (no network unless asked, read-only root, 1 vCPU, 512 MiB) on one of our nodes; its output comes back once it is charged. If nothing ran (no host, the container failed to start), nothing is charged.",
    useCases: [
      {
        title: "Command substitution on the network, from moshscript",
        text: "In a .mosh file, $(cmd) runs cmd on the c0mpute network and returns its stdout, like a shell. Interpolate values with the $ tagged template: each one is shell-quoted, so a value can never become a command.",
        example: `#!/usr/bin/env moshscript
const arch = $(uname -m)
const sum = $\`printf %s \${argv[0] ?? "hello"} | sha256sum\`
console.log(arch, sum, $.last.cost_usd)`,
      },
      {
        title: "From any language, over HTTP",
        text: "POST the command with your API key. The call waits for the result (up to about 50 seconds, then poll the id). max_usd caps what this one command may cost; the timeout is cut to fit it.",
        example: `curl -s https://c0mpute.com/api/v1/exec \\
  -H "authorization: Bearer $C0MPUTE_KEY" \\
  -d '{"cmd": "python3 -c \\"print(2**100)\\"", "image": "python", "max_usd": 0.01}'`,
      },
      {
        title: "Fan out from a script",
        text: "net.exec returns a promise, so a script can run many commands at once on the network and wait for all of them.",
        example: `const runs = await Promise.all(["alpine", "debian"].map(
  (image) => net.exec("cat /etc/os-release | head -1", { image })))
for (const r of runs) console.log(r.stdout.trim(), r.code)`,
      },
    ],
    links: [
      { href: "/api/v1/exec/price", label: "price card (JSON)" },
      { href: "https://moshscript.com", label: "moshscript" },
      { href: "https://moshscript.com/book", label: "free book: moshscript" },
      { href: `${REPO}/dips/0040-exec-on-the-network.md`, label: "DIP 0040" },
    ],
  },
  {
    slug: "marketer",
    price: { rate: "2x what each run costs us, under the cap you set.", free: "None. Needs at least $0.10 of balance." },
    label: "c0mpute marketer",
    desc: "an AI marketer for your product, billed at 2x cost",
    summary:
      "Rent an AI marketer that reads your product site, writes posts on the c0mpute network, publishes them to Bluesky and Mastodon on a daily or weekly schedule, leaves ready-to-post cards for X, LinkedIn, Reddit and Hacker News, and reports every run. You pay 2x what each run costs (the network's posted token price plus server time) from your c0mpute balance, under a spend cap you set.",
    install: INSTALL,
    example: `BLUESKY_APP_PASSWORD=xxxx-xxxx-xxxx-xxxx c0mpute rent marketer start https://your-product.com --bluesky you.bsky.social --cap 5`,
    result:
      "The first run starts within a minute: it reads the site, writes a brief and a post per network, publishes what it can and leaves cards for the rest. `c0mpute rent marketer show <id>` prints the report with links, engagement on earlier posts and the run's cost and charge. A run that never reached the model costs nothing.",
    useCases: [
      {
        title: "Daily posts on Bluesky and Mastodon",
        text: "Give it an app password for Bluesky and an access token for Mastodon (never your main password). It writes a new angle every day from what your site says, and reports likes, reposts and replies on the posts from the last two weeks.",
        example: `MASTODON_TOKEN=... BLUESKY_APP_PASSWORD=xxxx-xxxx-xxxx-xxxx \\
c0mpute rent marketer start https://your-product.com \\
  --goals "indie developers; the free tier" \\
  --bluesky you.bsky.social --mastodon https://mastodon.social --cap 5`,
      },
      {
        title: "Hand-off cards for the networks that need you",
        text: "X, LinkedIn, Reddit and Hacker News need your own sign-in, so the marketer writes the post and gives you a link that opens the composer with it filled in. Mark each one posted when you are done.",
        example: `c0mpute rent marketer start https://your-product.com --handoff x,linkedin,hackernews --cadence weekly
c0mpute rent marketer show <id>     # cards with their open links`,
      },
      {
        title: "Let an agent run your launch",
        text: "The c0mpute MCP server starts, checks and pauses marketers for an AI agent, after it tells you how billing works and you confirm.",
        example: `# MCP at https://c0mpute.com/api/mcp
rent_marketer { "urls": ["https://your-product.com"], "handoff": ["x"], "cap_usd": 5, "confirm_charge": true }
marketer_status { "id": "<id>" }`,
      },
    ],
    links: [
      { href: "/rent/marketer", label: "rent a marketer" },
      { href: `${REPO}/dips/0039-rent-marketer.md`, label: "DIP 0039" },
    ],
  },
  {
    slug: "builder",
    price: { rate: "2x what each run costs us, under the cap you set.", free: "None. Needs at least $0.25 of balance." },
    label: "c0mpute builder",
    desc: "an AI developer that builds and ships your web app, billed at 2x cost",
    summary:
      "Rent an AI developer that plans your web app as files, writes each one with models on the c0mpute network, syntax-checks and unit-tests it in a sandboxed container on our own exec hosts, fixes what fails, deploys the site to c0mpute hosting and hands you the source for your own c0mpute git repo. You pay 2x what each run costs (model tokens at the network's posted price, builder server time, container time and deploy, each a line in the report) from your c0mpute balance, under a spend cap you set.",
    install: INSTALL,
    example: `c0mpute rent builder start "A PWA that tracks dive logs: date, site, depth, notes; works offline" --cap 5`,
    result:
      "The build starts within a minute. `c0mpute rent builder show <id>` prints each step (plan, files written, checks, fixes, deploy), the live URL once the network has copies, and the run's cost lines and charge. A run that did nothing costs nothing, and it stops before any step that could pass your cap.",
    useCases: [
      {
        title: "From an idea to a live PWA",
        text: "Describe who it is for and what it does. Version 1 builds static web apps: HTML, CSS and plain JavaScript modules, optionally installable and offline, with unit tests on node:test, no npm dependencies and no server code.",
        example: `c0mpute rent builder start "A tip calculator PWA: bill, tip percent, split between people, remembers the last percent" --name tipjar --cap 3
c0mpute rent builder show <id>`,
      },
      {
        title: "Ask for changes, one metered run each",
        text: "Each change is its own run: the builder picks the files the request touches, rewrites them, checks again and redeploys to the same site.",
        example: `c0mpute rent builder run <id> "add a dark mode toggle and a CSV export"
c0mpute rent builder show <id>`,
      },
      {
        title: "Keep the source in your own repo",
        text: "The source is yours. Pull it and push it to a private c0mpute git repo signed by your own key; c0mpute.com never holds that key.",
        example: `c0mpute rent builder pull <id> ./tipjar --push
cd tipjar && npm test`,
      },
      {
        title: "Start from a stack selection or an agent",
        text: "profullstack.com/stack/build sends its selection here, and the c0mpute MCP server lets an AI agent start and watch a build after it tells you how billing works and you confirm.",
        example: `# MCP at https://c0mpute.com/api/mcp
rent_builder { "description": "A dive log PWA ...", "cap_usd": 5, "confirm_charge": true }
builder_status { "id": "<id>" }`,
      },
    ],
    links: [
      { href: "/rent/builder", label: "rent a builder" },
      { href: `${REPO}/dips/0042-rent-builder.md`, label: "DIP 0042" },
    ],
  },
  {
    slug: "browser",
    price: { rate: "$0.005 a minute ($0.30 an hour), billed by the 5 minutes.", free: "None. A session needs a balance." },
    label: "c0mpute remote browser",
    desc: "a TronBrowser you watch, share and script, $0.005/minute",
    summary:
      "Distributed browsing: start TronBrowser (the tronbrowser.dev build, with its new-tab page, extensions and pit.world search) on a c0mpute node and watch and drive it live from a phone or any browser at c0mpute.com/browse, hand out a watch-only link, or drive it from code over the Chrome DevTools Protocol. $0.005 a minute from your c0mpute balance, billed in 5-minute blocks while it runs, up to the cap you set. Its DevTools port is never on the internet: you reach it over the c0mpute network.",
    install: INSTALL,
    example: `c0mpute rent browser --minutes 30`,
    result:
      "Once the browser is up you get a c0mpute.com/browse link that drives it (tabs, address bar, back and forward, touch and keyboard) and a watch-only link to share. A watch-only link cannot click, type or navigate: the node itself refuses everything but the screencast. Nothing is charged if it never starts.",
    useCases: [
      {
        title: "Drive it from Puppeteer or Playwright",
        text: "cdp serves the remote browser as a local Chrome DevTools endpoint, end to end over the c0mpute network with no gateway in the path. Any CDP client connects to it as if Chromium ran on your machine.",
        example: `c0mpute rent cdp <id>        # http://127.0.0.1:9222
# puppeteer.connect({ browserURL: "http://127.0.0.1:9222" })
# chromium.connectOverCDP("http://127.0.0.1:9222")`,
      },
      {
        title: "Let an AI agent browse, and watch it work",
        text: "The c0mpute MCP server starts a browser from your balance after the agent tells you the price, then navigates, clicks, types, reads and screenshots it. Open the live link on your phone to watch the agent, or take over.",
        example: `# MCP at https://c0mpute.com/api/mcp
start_browser { "minutes": 30, "confirm_charge": true }
browser_navigate { "id": "<id>", "url": "https://example.com" }
browser_snapshot { "id": "<id>" }                 # @e3 button "Check out"
browser_click { "id": "<id>", "target": "@e3" }`,
      },
      {
        title: "Share a live view",
        text: "Send the watch-only link to a teammate or a customer: they see the session as it happens on any device, and cannot touch it. Stop the session and every link ends with it.",
        example: `c0mpute rent show <id>       # drive link + watch-only link
c0mpute rent stop <id>       # pay only for the blocks used`,
      },
    ],
    links: [
      { href: "/rent/browser", label: "start a remote browser" },
      { href: "/browse", label: "open the viewer" },
      { href: `${REPO}/dips/0041-distributed-browsing.md`, label: "DIP 0041" },
    ],
  },
  {
    slug: "mac",
    price: { rate: "$2 a day.", free: "None. A rental needs a balance." },
    label: "c0mpute mac",
    desc: "a macOS VM for builds and testing, 2x our cost per day",
    summary:
      "Rent a macOS VM on a real Apple silicon Mac by the day for software development, building and testing, and use it from a phone or any browser with the c0mpute.com/desktop app. macOS Screen Sharing travels over the c0mpute network: the VM's port is never on the internet, one renter has the Mac at a time, and the VM is wiped when the rental ends. Priced at 2x what the Mac costs us, from your c0mpute balance.",
    install: INSTALL,
    example: `c0mpute rent mac --days 1 --accept-apple-sla`,
    result:
      "When a Mac is free you are charged once its VM is up and get a c0mpute.com/desktop link: open it, sign in to macOS as c0 with the password the rental shows. When no Mac is free, c0mpute.com/rent/mac says so and takes your email instead of your money.",
    useCases: [
      {
        title: "Build and sign an iOS or macOS app without a Mac",
        text: "Open the VM in a browser, install Xcode from the App Store or xcodes, and build, sign and test as on your own Mac. Rentals are whole days because Apple's license sets a 24-hour minimum for a leased Mac.",
        example: `c0mpute rent mac --days 2 --accept-apple-sla
# open the printed https://c0mpute.com/desktop#d=... link, sign in as c0
c0mpute rent extend <id> --days 1   # charged now, at the price you rented at`,
      },
      {
        title: "Screen Sharing from your own Mac, end to end",
        text: "connect forwards a local port to the VM over the c0mpute network with no gateway in the path. Point macOS Screen Sharing or any VNC client at it and sign in as c0.",
        example: `c0mpute rent connect <id>
# then open vnc://127.0.0.1:5901 (user c0, the rental's password)`,
      },
      {
        title: "Check before you buy",
        text: "Macs are scarce: one renter per Mac. Ask whether one is free and what it costs today; an agent can rent one with the MCP server after you agree to the price and to Apple's license.",
        example: `curl -s https://c0mpute.com/api/v1/rentals/mac
# MCP at https://c0mpute.com/api/mcp
rent_box { "kind": "mac", "days": 1, "accept_apple_sla": true, "confirm_charge": true }`,
      },
    ],
    links: [
      { href: "/rent/mac", label: "rent a Mac" },
      { href: "/desktop", label: "open the desktop app" },
      { href: `${REPO}/dips/0044-rent-mac.md`, label: "DIP 0044" },
    ],
  },
];

/** The CoinPay top-up page, with $5 picked, for the button on a solution's page. */
export const topUpPath = (s: Solution) => `/checkout?option=5&source=${s.slug}`;

export const solutionBySlug = (slug: string) => SOLUTIONS.find((s) => s.slug === slug);

/** The solution page for a gallery "built with" label, if there is one. */
export const solutionForLabel = (label: string) => SOLUTIONS.find((s) => s.label === label);

export const solutionPath = (s: Solution) => `/solutions/${s.slug}`;
