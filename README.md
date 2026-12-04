<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/home-dark.webp">
  <img alt="UseAgent's home: a request typed into the box that asks what you want done, recent tasks under it, and threads, bots and the library in the sidebar." src="docs/readme/home-light.webp">
</picture>

<h1 align="center">The open-source Devin alternative</h1>

<p align="center">
  UseAgent gives Claude Code, Codex, OpenCode and Pi a computer of their own.<br>
  Hand off a fix, a website, a spreadsheet or research from the web, Slack or the API,<br>
  watch the work as it happens, and get pull requests and files back.<br>
  Use it at app.useagent.org, or run all of it on your own server.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-blue"></a>
  <a href="https://github.com/useagenthq/useagent/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/useagenthq/useagent?sort=semver"></a>
  <a href="https://github.com/useagenthq/useagent/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/useagenthq/useagent/actions/workflows/ci.yml/badge.svg?branch=main"></a>
</p>

<p align="center">
  <a href="https://app.useagent.org"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/button-try-dark.png"><img alt="Try it free at app.useagent.org" src="docs/readme/button-try-light.png" height="44"></picture></a>&nbsp;
  <a href="#run-it-with-docker-compose"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/button-selfhost-dark.png"><img alt="Self-host with Docker Compose" src="docs/readme/button-selfhost-light.png" height="44"></picture></a>&nbsp;
  <a href="https://useagent.org/#demo"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/button-demo-dark.png"><img alt="Watch the demo" src="docs/readme/button-demo-light.png" height="44"></picture></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="https://useagent.org/docs/">Docs</a> ·
  <a href="#your-own-server">Self-hosting</a> ·
  <a href="#how-it-fits-together">Architecture</a> ·
  <a href="https://github.com/useagenthq/useagent/releases">Changelog</a>
</p>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/thread-dark.webp">
  <img alt="A thread: the request to fix a sign-up bug, the agent's answer with the cause, the fix, the new test and the pull request it opened, and the terminal beside it with every command it ran and its output." src="docs/readme/thread-light.webp">
</picture>

### A computer for every thread

Each thread gets an isolated Linux computer with a terminal, a browser and your
repositories. Watch every command as it runs, open the desktop or terminal to
take over, and get a pull request back.

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/terminal-dark.webp">
  <img alt="The terminal of a thread that upgraded a web app to Vite 6: a failed build, the plugin update that fixed it, a passing build and tests, the commit and the pull request link." src="docs/readme/terminal-light.webp">
</picture>

### The terminal

Every command the agent runs shows up in the thread's terminal with its full
output, from the first install to the pull request. Keep it beside the chat or
give it the whole screen.

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/approval-dark.webp">
  <img alt="A thread that added rate limiting to sign-ins, paused on an approval card for publishing its pull request, with the branch, commit message and title it will use, and Deny and Approve buttons." src="docs/readme/approval-light.webp">
</picture>

### Approvals

Risky steps, like publishing a pull request or running an action in a connected
app, wait for you. Approve it and the agent can make that exact call once. Deny
it with a reason and the agent hears why.

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/bots-dark.webp">
  <img alt="Bots: four bots, each with its latest outcome and engine, beside a short explanation and a Create bot button." src="docs/readme/bots-light.webp">
</picture>

### Bots

Give a bot a job, an engine and standing rules. Each bot keeps one thread with
its own context, so you can message it like a coworker or put it on a routine.

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/routines-dark.webp">
  <img alt="Automations: three active routines with their schedules, time zones, engines and when each last ran." src="docs/readme/routines-light.webp">
</picture>

### Routines

Put any prompt on a schedule with its own engine and time zone. Every run is
recorded, and you can run one now, pause it or change it in place.

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/files-dark.webp">
  <img alt="Artifacts: files the agents made, a spreadsheet, two Markdown documents and a zipped website, each linked to the run that made it." src="docs/readme/files-light.webp">
</picture>

### Files and artifacts

Documents, spreadsheets, presentations, PDFs, images and videos the agents make
are kept with the run that made them. Supported files keep revisioned edits and
export in their own format.

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/spreadsheet-dark.webp">
  <img alt="A spreadsheet the agent made, open in its thread: units sold by week and by product with totals and the change from the week before, and tabs for two more sheets." src="docs/readme/spreadsheet-light.webp">
</picture>

### Open what the agent made

Open a file from the thread to read it, edit it or export it. A spreadsheet
keeps its sheets and formulas, and each saved edit becomes a new revision.

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/skills-dark.webp">
  <img alt="Skills: three team skills with tags, and a section to import skills from a GitHub repository." src="docs/readme/skills-light.webp">
</picture>

### Skills

Import skills from GitHub, pin a playbook to a task and reuse the procedures
that work. Skills are versioned, so each run records exactly what it used.

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/wiki-dark.webp">
  <img alt="A wiki page with a release checklist, the list of the team's pages beside it, and a box to ask the wiki a question." src="docs/readme/wiki-light.webp">
</picture>

### Wiki

Write down how your team works once. Agents search the published pages when
they need context, and anyone can ask the wiki a question.

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/providers-dark.webp">
  <img alt="Model keys in Settings: OpenAI, Anthropic and OpenRouter connected with write-only API keys, and a button to connect a ChatGPT account for Codex." src="docs/readme/providers-light.webp">
</picture>

### Your keys and plans

Connect an API key for each provider, or run Codex on your ChatGPT plan. Keys
are write-only and stay on the server with your sign-in, never on the agent's
computer.

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/server-dark.svg">
  <img alt="How UseAgent fits together: work from the web app, Slack, email, the API or a schedule enters the control plane on your server, where Postgres keeps every step. Each thread gets a sandbox with the agent and its own computer, and every tool call crosses a trusted gateway that keeps the keys." src="docs/readme/server-light.svg">
</picture>

### Your own server

Run the control plane and its Postgres on any Linux host. Keys stay on your
server and never enter the agent's computer, and sandboxes come from Daytona,
CubeSandbox on your own hardware, or Box.

## Features

- **Four agents, one workspace.** Claude Code, Codex, OpenCode and Pi share one
  event format, so threads, files and memory carry over when you switch.
- **Start work where you are.** The web app, [Slack](https://useagent.org/docs/channels/slack/)
  (mention UseAgent, send attachments, get files back in the thread), email,
  the REST API, the CLI and MCP, and [routines](https://useagent.org/docs/product/automations/).
- **Bring the plans you pay for.** Run Codex on your ChatGPT plan, or connect
  API keys for any engine. Keys are write-only and never enter the sandbox.
- **Every run on the record.** Postgres keeps each step, tool call and approval
  as an append-only log, so runs survive restarts and replay exactly.
- **[Approvals](https://useagent.org/docs/concepts/gateway-tools-and-approvals/).**
  Gated tools pause for a decision and resume with a one-time capability bound
  to the arguments you approved.
- **[Context that carries forward](https://useagent.org/docs/concepts/knowledge-and-learning/).**
  Knowledge, wiki pages and optional team memory sit beside the work. Inspect
  what was recalled, correct it, and keep personal and team memory apart.
- **GitHub.** GitHub App access, clones and pull requests.
- **Connectors.** Gmail, Linear, Notion and HubSpot. OAuth runs through the
  broker and tokens stay sealed on the server.

## Quick start

> UseAgent is alpha software. It runs real daily work, but APIs and schemas can
> change between releases, so pin a tag if you need stability.

### Use the hosted app

1. Sign up at [app.useagent.org](https://app.useagent.org) with your email. No
   credit card.
2. Start a thread and say what you want done: a website, a research report, a
   spreadsheet, or a fix in one of your repositories.
3. Pick a model. Free models are always in the Free list of the model menu.
4. To use your own plan, open **Settings → Model keys** and connect
   ChatGPT to run Codex on it (in India the free ChatGPT Go plan works too), or
   paste an API key.

### Run it with Docker Compose

```bash
git clone https://github.com/useagenthq/useagent.git && cd useagent
cp deploy/compose/env.example .env.compose   # fill in every placeholder
docker compose --env-file .env.compose -f compose.local.yaml up --build
```

Then open http://localhost:3400. Before you start, set the secrets, a Daytona
key, a gateway URL your sandboxes can reach and how people sign in. The
[Compose guide](docs/operations/compose-releases.md) covers each setting.

### Put it on a server

UseAgent runs on any Linux host: AWS, Google Cloud, Azure or bare metal.
[`infra/self-host/`](infra/self-host/README.md) has the full guide, a
one-command reference host (Terraform) and the provider-agnostic
[`deploy-app.sh`](infra/self-host/deploy-app.sh):

```bash
SERVER_IP=<host-ip> PG_PASSWORD=... OPENROUTER_API_KEY=... \
  infra/self-host/deploy-app.sh /path/to/this/repo
```

### Run it from source

You need [bun](https://bun.sh) and Postgres 16+ with
[pgvector](https://github.com/pgvector/pgvector). No Postgres handy? One
container does it:

```bash
git clone https://github.com/useagenthq/useagent.git && cd useagent
docker run -d --name useagent-pg -p 127.0.0.1:5432:5432 \
  -e POSTGRES_HOST_AUTH_METHOD=trust pgvector/pgvector:pg16
export DATABASE_URL=postgres://postgres@localhost:5432/postgres
for workspace in \
  packages/agent-harness packages/artifact-workspace \
  packages/agent-client packages/artifact-formats packages/sandbox-contract \
  packages/conformance packages/cli \
  backend frontend; do
  (cd "$workspace" && bun install --frozen-lockfile)
done
bun run dev:backend    # API and orchestration on :3201
bun run dev:frontend   # UI on :3400 (proxies /api/* to the backend)
```

A real agent task also needs a sandbox provider key and a model key. The
[setup guide](https://useagent.org/docs/getting-started/quickstart/) walks
through both. `bun run typecheck` covers every package.

## Ideas to try

Paste one into a new thread and change the details to fit your work.

**Research a decision.** You get a brief with a dated source list.

```text
Should a five-person startup use Postgres full-text search or a hosted search
service? Read the official docs and pricing pages, cite each claim with a link
and the date you checked it, and end with a recommendation.
```

**Build a small website.** You get the site running in the agent's browser,
screenshots and the source files.

```text
Build a one-page website for a neighborhood bakery with opening hours, a menu
with prices and a contact form. Run it, check it at phone width, and send me
screenshots and the source files.
```

**Make a spreadsheet from your data.** Attach a CSV first.

```text
Turn the attached CSV of last month's orders into a spreadsheet with revenue by
week and by product, a chart of the weekly totals, and a tab that lists rows
that look wrong.
```

**Fix a bug and open a pull request.** Pick the repository under **Choose
project** first.

```text
The signup form accepts an empty email address. Find the cause, fix it, add a
test that fails without the fix, and open a pull request.
```

**Run a job every week.** Make a bot for your repository, then use **Add
routine** in its details with this prompt, set to Mondays at 9 AM.

```text
Read last week's merged pull requests and post a short changelog: what
shipped, what changed for users, and who to thank.
```

**Ask from Slack.** In a channel where UseAgent is installed, mention it.

```text
@UseAgent what changed in the billing service this week? Link the pull requests.
```

## How it fits together

1. **The engine is a plug.** Every engine speaks one event format through its
   adapter, so you can swap engines and keep your threads, files and memory.
2. **Every run is an event log.** Postgres is the source of truth: runs survive
   backend restarts, replay exactly and stay inspectable afterwards
   ([events and streaming](https://useagent.org/docs/concepts/events-and-streaming/)).
3. **Credentials never enter the sandbox.** The agent's computer is isolated.
   Every integration call crosses the trusted gateway as a typed tool, and the
   keys stay on your control plane.

| Path | What it owns |
|---|---|
| [`frontend/`](frontend/README.md) | Product UI: threads, bots, skills, playbooks, wiki, files, routines, settings |
| [`backend/`](backend/README.md) | Control plane: auth, runs, sandboxes, engines, knowledge, memory, files, connectors |
| [`packages/`](packages/) | Shared contracts: thread events, engine events, sandbox providers, the CLI |
| [`docs-site/`](docs-site/README.md) | Documentation site: concepts, architecture, API, operations |
| [`infra/self-host/`](infra/self-host/README.md) | Self-hosting on any provider, with a reference Terraform host |
| [`memory/`](memory/README.md) | Optional team-memory service |

More in the [documentation](https://useagent.org/docs/) and the interactive
[request-flow diagram](docs/architecture/request-flow.html).

## Connect an agent

<p>
  <kbd>Claude Code</kbd> &nbsp; <kbd>Codex</kbd> &nbsp; <kbd>OpenCode</kbd> &nbsp; <kbd>Pi</kbd>
</p>

Connect a provider account or an API key in **Settings → Model keys**. The
models, sign-in methods and tools you get depend on the
engine and your configuration. The
[engine guide](https://useagent.org/docs/concepts/engines-and-adapters/) has
the details, and [sandboxes and the desktop](https://useagent.org/docs/concepts/sandboxes-and-desktop/)
covers the computer each thread runs on.

## UseAgent and Devin

| | Devin | UseAgent |
|---|---|---|
| Source code | Closed | Open source (AGPL) |
| Where it runs | Cognition's cloud; enterprise plans can put the workspace in your VPC, the agent itself stays in Cognition's cloud | All of it on our cloud, your own servers, or your laptop |
| Which agent | Devin's own | Claude Code, Codex, OpenCode or Pi, side by side |
| Model bill | Paid through Devin | Your own keys, your ChatGPT plan for Codex, or free models |
| Record of the work | In Devin's app | Every step in your own Postgres, replayable |

UseAgent is not a new model, and not a proven replacement for every Devin
workflow. It is the workspace around the agents you already use: a computer per
task, your team's tools and context, and a full record of what happened.

## Contributing

Pull requests are welcome. Comment on an issue to take it, then open a pull
request.

- **New here?** Start with a [`good first issue`](https://github.com/useagenthq/useagent/issues?q=is%3Aopen+label%3A%22good+first+issue%22).
- **Want something bigger?** Pick a [`help wanted`](https://github.com/useagenthq/useagent/issues?q=is%3Aopen+label%3A%22help+wanted%22)
  issue. New channels such as Discord, Telegram and Microsoft Teams build on the
  connector framework, with the email connector as a worked example.
- **Before your first pull request,** read [CONTRIBUTING.md](CONTRIBUTING.md).
  Contributions are accepted under the [CLA](CLA.md), and every merged pull
  request gets a thank-you from the maintainers.
- **Found a bug or want a feature?** [Open an issue](https://github.com/useagenthq/useagent/issues).
  Release notes are on the [releases page](https://github.com/useagenthq/useagent/releases),
  and our sister project [threads](https://github.com/useagenthq/threads) is an
  agent framework for TypeScript and Python built on the same idea: every run is
  a log you can replay.

Thank you to everyone who contributes. See the [emoji key](https://allcontributors.org/docs/en/emoji-key) for contribution types.

<!-- ALL-CONTRIBUTORS-LIST:START - Do not remove or modify this section -->
<!-- prettier-ignore-start -->
<!-- markdownlint-disable -->
<table>
  <tbody>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/abhishekgahlot2"><img src="https://avatars.githubusercontent.com/u/115806700?s=64" width="64px;" alt="Abhishek gahlot"/><br /><sub><b>Abhishek gahlot</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=abhishekgahlot2" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=abhishekgahlot2" title="Tests">⚠️</a> <a href="https://github.com/useagenthq/useagent/commits?author=abhishekgahlot2" title="Documentation">📖</a> <a href="#design-abhishekgahlot2" title="Design">🎨</a> <a href="#maintenance-abhishekgahlot2" title="Maintenance">🚧</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/leninworld"><img src="https://avatars.githubusercontent.com/u/2639584?s=64" width="64px;" alt="Lenin Mookiah"/><br /><sub><b>Lenin Mookiah</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=leninworld" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=leninworld" title="Tests">⚠️</a> <a href="https://github.com/useagenthq/useagent/commits?author=leninworld" title="Documentation">📖</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/officialasishkumar"><img src="https://avatars.githubusercontent.com/u/87874775?s=64" width="64px;" alt="Asish Kumar"/><br /><sub><b>Asish Kumar</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=officialasishkumar" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=officialasishkumar" title="Tests">⚠️</a> <a href="https://github.com/useagenthq/useagent/commits?author=officialasishkumar" title="Documentation">📖</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/coolestnick"><img src="https://avatars.githubusercontent.com/u/79185369?s=64" width="64px;" alt="Nikhil Kumar"/><br /><sub><b>Nikhil Kumar</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=coolestnick" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=coolestnick" title="Tests">⚠️</a> <a href="https://github.com/useagenthq/useagent/commits?author=coolestnick" title="Documentation">📖</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/minutechreview"><img src="https://avatars.githubusercontent.com/u/141821420?s=64" width="64px;" alt="Rayan Abdul Cader"/><br /><sub><b>Rayan Abdul Cader</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=minutechreview" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=minutechreview" title="Tests">⚠️</a> <a href="https://github.com/useagenthq/useagent/commits?author=minutechreview" title="Documentation">📖</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/Asymtode712"><img src="https://avatars.githubusercontent.com/u/115717746?s=64" width="64px;" alt="Siddheya Kulkarni"/><br /><sub><b>Siddheya Kulkarni</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=Asymtode712" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=Asymtode712" title="Tests">⚠️</a> <a href="https://github.com/useagenthq/useagent/issues?q=author%3AAsymtode712" title="Bug reports">🐛</a> <a href="#userTesting-Asymtode712" title="User Testing">📓</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/eddyflores100-lang"><img src="https://avatars.githubusercontent.com/u/259931436?s=64" width="64px;" alt="Eddy-AliceLabs"/><br /><sub><b>Eddy-AliceLabs</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=eddyflores100-lang" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=eddyflores100-lang" title="Tests">⚠️</a> <a href="https://github.com/useagenthq/useagent/commits?author=eddyflores100-lang" title="Documentation">📖</a></td>
    </tr>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/tianxingjian2406"><img src="https://avatars.githubusercontent.com/u/247943876?s=64" width="64px;" alt="Liu XingJian"/><br /><sub><b>Liu XingJian</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=tianxingjian2406" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=tianxingjian2406" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/littlestjames82-sys"><img src="https://avatars.githubusercontent.com/u/331066718?s=64" width="64px;" alt="Ghost Developer Studio"/><br /><sub><b>Ghost Developer Studio</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=littlestjames82-sys" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=littlestjames82-sys" title="Tests">⚠️</a> <a href="#design-littlestjames82-sys" title="Design">🎨</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/iosayin"><img src="https://avatars.githubusercontent.com/u/47698920?s=64" width="64px;" alt="İlker Oğulcan SAYIN"/><br /><sub><b>İlker Oğulcan SAYIN</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=iosayin" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=iosayin" title="Tests">⚠️</a> <a href="#design-iosayin" title="Design">🎨</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/6584236OldHorse"><img src="https://avatars.githubusercontent.com/u/286590289?s=64" width="64px;" alt="6584236OldHorse"/><br /><sub><b>6584236OldHorse</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=6584236OldHorse" title="Documentation">📖</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/Apu-Emdad"><img src="https://avatars.githubusercontent.com/u/62764020?s=64" width="64px;" alt="Emdadul Haque Apu"/><br /><sub><b>Emdadul Haque Apu</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=Apu-Emdad" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=Apu-Emdad" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/ElectLive"><img src="https://avatars.githubusercontent.com/u/343459429?s=64" width="64px;" alt="ElectLive"/><br /><sub><b>ElectLive</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=ElectLive" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=ElectLive" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/gezerui888"><img src="https://avatars.githubusercontent.com/u/17674876?s=64" width="64px;" alt="Zerui Ge"/><br /><sub><b>Zerui Ge</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=gezerui888" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=gezerui888" title="Tests">⚠️</a></td>
    </tr>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/Labu1"><img src="https://avatars.githubusercontent.com/u/64380154?s=64" width="64px;" alt="Toprak"/><br /><sub><b>Toprak</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=Labu1" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=Labu1" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/OliverFecko"><img src="https://avatars.githubusercontent.com/u/151762059?s=64" width="64px;" alt="Bc. Oliver Fecko"/><br /><sub><b>Bc. Oliver Fecko</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=OliverFecko" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=OliverFecko" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/peterheo"><img src="https://avatars.githubusercontent.com/u/104219687?s=64" width="64px;" alt="Peter Heo"/><br /><sub><b>Peter Heo</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=peterheo" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=peterheo" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/s97472091-pixel"><img src="https://avatars.githubusercontent.com/u/267665950?s=64" width="64px;" alt="pipsss"/><br /><sub><b>pipsss</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=s97472091-pixel" title="Documentation">📖</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/Shahmeerdv"><img src="https://avatars.githubusercontent.com/u/154058726?s=64" width="64px;" alt="Shahmeer"/><br /><sub><b>Shahmeer</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=Shahmeerdv" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/sunred-liu"><img src="https://avatars.githubusercontent.com/u/201251215?s=64" width="64px;" alt="sunred-liu"/><br /><sub><b>sunred-liu</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=sunred-liu" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=sunred-liu" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/ZhaoYJ9"><img src="https://avatars.githubusercontent.com/u/235293181?s=64" width="64px;" alt="ZYJ"/><br /><sub><b>ZYJ</b></sub></a><br /><a href="https://github.com/useagenthq/useagent/commits?author=ZhaoYJ9" title="Code">💻</a> <a href="https://github.com/useagenthq/useagent/commits?author=ZhaoYJ9" title="Tests">⚠️</a></td>
    </tr>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/joaorgb15"><img src="https://avatars.githubusercontent.com/u/137447710?s=64" width="64px;" alt="joaorgb15"/><br /><sub><b>joaorgb15</b></sub></a><br /><a href="#translation-joaorgb15" title="Translation">🌍</a> <a href="#userTesting-joaorgb15" title="User Testing">📓</a></td>
    </tr>
  </tbody>
</table>

<!-- markdownlint-restore -->
<!-- prettier-ignore-end -->

<!-- ALL-CONTRIBUTORS-LIST:END -->

Everyone with a commit, updated on its own:

<a href="https://github.com/useagenthq/useagent/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=useagenthq/useagent&amp;columns=24" width="720" alt="People who have contributed to UseAgent">
</a>

## License

UseAgent is free and open-source software under the
[GNU AGPL v3.0](LICENSE) (AGPL-3.0-only). You may use, modify and self-host it
under the AGPL.

To embed UseAgent in proprietary software, distribute it without AGPL
obligations, or build an OEM or white-label product, a
[commercial license](COMMERCIAL-LICENSE.md) is available.

Contributions are accepted under the [CLA](CLA.md). The UseAgent name and logo
are covered by the [trademark policy](TRADEMARKS.md), not the code license.
Third-party components are listed in [NOTICE](NOTICE); vendored and ported
files carry per-file attribution headers.
