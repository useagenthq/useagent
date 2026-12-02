<h1 align="center">
  <img src="docs-site/public/useagent-mark.svg" alt="" width="48" valign="middle"> UseAgent
</h1>

<p align="center">
  <strong>The open-source Devin alternative.</strong><br>
  Run Claude Code, Codex, OpenCode or Pi in isolated cloud workspaces you can self-host.<br>
  Hand off work from Slack, the web or the API, and get pull requests and files back.
</p>

<p align="center">
  <a href="https://github.com/useagenthq/useagent/releases"><img src="https://img.shields.io/badge/status-alpha-orange.svg" alt="Status: alpha"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-purple.svg" alt="License: AGPL-3.0"></a>
  <a href="https://github.com/useagenthq/useagent/stargazers"><img src="https://img.shields.io/github/stars/useagenthq/useagent?style=flat" alt="GitHub stars"></a>
  <a href="https://useagent.org/docs/"><img src="https://img.shields.io/badge/docs-useagent.org-blue.svg" alt="Documentation"></a>
</p>

<p align="center">
  <a href="#use-the-hosted-app"><b>Try the hosted app</b></a> ·
  <a href="#self-hosting"><b>Self-host</b></a> ·
  <a href="https://useagent.org/#demo"><b>Watch the demo</b></a> ·
  <a href="https://useagent.org/docs/"><b>Docs</b></a> ·
  <a href="#contributing"><b>Contribute</b></a>
</p>

UseAgent gives Claude Code, Codex, OpenCode and Pi a shared workspace with
repositories, a terminal, a browser and your team's tools. Ask for research, a
website, a spreadsheet or a code change from the web app, Slack or the API.
Follow the work live, step in when you need to, and keep the files it makes.

<!-- Excerpts from https://useagent.org/demos/: research 5.8-21.5s and routine 23.5-41.5s of
     main-demo-neutral-4k60.mp4; app from card1, card3 and card4.mp4; bot 24.7-41s and
     workspace 48.8-63s of product-tour.mp4. Sped up 1.2-1.5x. The research GIF is 960px
     at 10fps; the rest are 800px at 8fps with JPEG fallbacks. Edited footage, not a speed benchmark. -->

<p align="center">
  <a href="https://useagent.org/#demo">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/app-session.png">
      <source srcset="docs/media/demo-research.gif" type="image/gif">
      <img src="docs/media/app-session.png" alt="A research question goes into UseAgent, the agent reads primary sources in its own browser, and a brief with a dated source list lands in the thread" width="960">
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://useagent.org/#demo"><b>Watch the 63-second product tour →</b></a><br>
  <sub>Real product footage. No sign-in required.</sub>
</p>

## See it work

<table>
<tr>
<td width="50%" valign="top">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/demo-app.jpg">
    <source srcset="docs/media/demo-app.gif" type="image/gif">
    <img src="docs/media/demo-app.jpg" alt="A one-line request for a habit tracker, the agent's report with its files and demo video, and the finished app running in the agent's browser" width="100%">
  </picture>

**Build an app.** Asked for a habit tracker and a demo of it working, the
agent wrote the app, ran it in its own browser and saved a demo video.

</td>
<td width="50%" valign="top">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/demo-routine.jpg">
    <source srcset="docs/media/demo-routine.gif" type="image/gif">
    <img src="docs/media/demo-routine.jpg" alt="Creating a support bot with standing rules, running it on this week's cases, and putting the handoff on a Monday routine" width="100%">
  </picture>

**Hand off a weekly job.** A support bot reads the week's cases, drafts
Monday's handoff with a case ID beside every claim, then runs every Monday at 9.

</td>
</tr>
<tr>
<td width="50%" valign="top">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/demo-bot.jpg">
    <source srcset="docs/media/demo-bot.gif" type="image/gif">
    <img src="docs/media/demo-bot.jpg" alt="Messaging a finance bot in its own thread and getting a three-point answer back" width="100%">
  </picture>

**Ask a bot like a coworker.** Each bot keeps one thread with its own context.
Message it and it answers in its own voice.

</td>
<td width="50%" valign="top">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/demo-workspace.jpg">
    <source srcset="docs/media/demo-workspace.gif" type="image/gif">
    <img src="docs/media/demo-workspace.jpg" alt="The sidebar with threads, projects and bots, and the library of artifacts, tasks, memory and secrets" width="100%">
  </picture>

**Keep it all in one place.** Threads, projects and bots share one rail. The
library holds artifacts, tasks, memory and secrets.

</td>
</tr>
</table>

## Quick start

**Use the hosted app.** Sign up at [app.useagent.org](https://app.useagent.org),
start a thread and pick a free model. [Step by step →](#use-the-hosted-app)

**Run it yourself.** One machine with Docker:

```bash
git clone https://github.com/useagenthq/useagent.git && cd useagent
cp deploy/compose/env.example .env.compose   # fill in every placeholder
docker compose --env-file .env.compose -f compose.local.yaml up --build
```

Then open http://localhost:3400. Before you start, set the secrets, a Daytona
key, a gateway URL your sandboxes can reach and how people sign in. The
[Compose guide](docs/operations/compose-releases.md) covers each setting;
[Get started](#get-started) runs it from source and [Self-hosting](#self-hosting)
puts it on a server.

## Why teams pick UseAgent

<table>
<tr>
<td width="50%" valign="top">

**It runs on your server.** Self-host the whole thing on any Linux box. Your
code, prompts and files stay where you put them, which is what compliance
teams ask for first.

</td>
<td width="50%" valign="top">

**Every run is on the record.** Postgres stores each step, tool call and
approval as an append-only log. Replay any run, see who approved what, and
survive a restart mid-task.

</td>
</tr>
<tr>
<td width="50%" valign="top">

**Use the accounts you already pay for.** Run Codex on your ChatGPT plan, or
bring API keys for any engine. Keys live on your server and never enter the
agent's sandbox.

</td>
<td width="50%" valign="top">

**Swap the agent, keep everything else.** Claude Code, Codex, OpenCode and Pi
share one event format, so threads, files and memory carry over when you
change engines.

</td>
</tr>
</table>

> **Alpha software.** UseAgent runs real daily workloads, but APIs and schemas
> can change between releases. Pin a tag if you need stability.

## UseAgent and Devin

| | Devin | UseAgent |
|---|---|---|
| Source code | Closed | Open source (AGPL) |
| Where it runs | Cognition's cloud; enterprise plans can put the workspace in your VPC, the agent itself stays in Cognition's cloud | All of it on our cloud, your own servers, or your laptop |
| Which agent | Devin's own | Claude Code, Codex, OpenCode or Pi, side by side |
| Model bill | Paid through Devin | Your own keys, your ChatGPT plan for Codex, or free models |
| Record of the work | In Devin's app | Every step in your own Postgres, replayable |

UseAgent is not a new model, and not a proven replacement for every Devin workflow. It is the workspace around the agents you already use: a computer per task, your team's tools and context, and a full record of what happened.

## Use the hosted app

No install, no credit card. Start here:

1. **Sign up** at [app.useagent.org](https://app.useagent.org) with your email.
2. **Start a thread** from the home page and say what you want done: a website,
   a research report, a spreadsheet, a fix in one of your repositories.
3. **Pick a model.** Free models are always available. Choose one from the
   Free list in the model menu and go.
4. **Bring the plan you already have.** Open **Settings → Provider connections**
   and connect your ChatGPT account to run Codex on your own plan. In India, the
   free ChatGPT Go plan works too.
5. **Add more models when you want them.** Paste an API key in the same place.
   Keys are write-only and never enter the agent's sandbox.

Watch the agent work in its browser and terminal, answer it when it asks, and
open the files it makes.

## Ideas to try

Paste one into a new thread and change the details to fit your work.

**Research a decision.** You get a brief in the thread with a dated source list.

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

**Make a spreadsheet from your data.** Attach a CSV first. You get a
spreadsheet file to open or download.

```text
Turn the attached CSV of last month's orders into a spreadsheet with revenue by
week and by product, a chart of the weekly totals, and a tab that lists rows
that look wrong.
```

**Fix a bug and open a pull request.** Pick the repository under **Choose
project** first. You get a pull request with the fix and a test.

```text
The signup form accepts an empty email address. Find the cause, fix it, add a
test that fails without the fix, and open a pull request.
```

**Run a job every week.** Make a bot for your repository, then use **Add
routine** in its details with this prompt, set to Mondays at 9. Each run posts
in the bot's thread.

```text
Read last week's merged pull requests and post a short changelog: what
shipped, what changed for users, and who to thank.
```

**Ask from Slack.** In a channel where UseAgent is installed, mention it. The
answer comes back in the Slack thread.

```text
@UseAgent what changed in the billing service this week? Link the pull requests.
```

## Features

<!-- Demo excerpts: https://useagent.org/demos/main-demo-63s.mp4
     computer 11-17s; skills 51.4-55.4s; memory 56-60.5s.
     800px, 8fps GIFs with JPEG fallbacks. Edited footage, not a speed benchmark. -->

<table>
<tr>
<td width="45%" valign="middle">

### A computer for every thread

Watch an agent research in a real browser, run commands, and work with your
repositories. Open its desktop or terminal and take control when you need to.
Daytona and CubeSandbox provide isolated Linux workstations with screen recording.

[Computer use and sandboxes →](https://useagent.org/docs/concepts/sandboxes-and-desktop/)

</td>
<td width="55%">
  <a href="https://useagent.org/docs/concepts/sandboxes-and-desktop/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/demo-computer.jpg">
      <source srcset="docs/media/demo-computer.gif" type="image/gif">
      <img src="docs/media/demo-computer.jpg" alt="An agent reads browser sources while its tool activity and research stream into the thread" width="100%">
    </picture>
  </a>
</td>
</tr>
<tr>
<td width="45%" valign="middle">

### Teach it how your team works

Import skills from GitHub, pin a playbook to a task, and reuse the procedures
that work. Skills are versioned, so a run records exactly what it used.

[Skills and playbooks →](https://useagent.org/docs/product/skills-and-playbooks/)

</td>
<td width="55%">
  <a href="https://useagent.org/docs/product/skills-and-playbooks/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/demo-skills.jpg">
      <source srcset="docs/media/demo-skills.gif" type="image/gif">
      <img src="docs/media/demo-skills.jpg" alt="Browse reusable skills and the team's knowledge from the shared workspace" width="100%">
    </picture>
  </a>
</td>
</tr>
<tr>
<td width="45%" valign="middle">

### Context that carries forward

Keep knowledge, wiki pages, and optional team memory beside the work. Inspect
recalled facts, correct them, and keep personal and organization memory separate.

[Knowledge and memory →](https://useagent.org/docs/concepts/knowledge-and-learning/)

</td>
<td width="55%">
  <a href="https://useagent.org/docs/concepts/knowledge-and-learning/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/demo-memory.jpg">
      <source srcset="docs/media/demo-memory.gif" type="image/gif">
      <img src="docs/media/demo-memory.jpg" alt="The memory hub with separate organization and personal views, shown in dark and light themes" width="100%">
    </picture>
  </a>
</td>
</tr>
</table>

**Also in the workspace:**

- **[Files you can use](https://useagent.org/docs/product/artifacts/)** - documents,
  spreadsheets, presentations, PDFs, images, and videos. Supported workpieces
  have revisioned edits and native exports.
- **[Approval controls](https://useagent.org/docs/concepts/gateway-tools-and-approvals/)** -
  gated tools pause for a decision and resume with a one-shot, argument-bound capability.


## Supported agents

<p>
  <kbd>Claude Code</kbd> &nbsp; <kbd>Codex</kbd> &nbsp; <kbd>OpenCode</kbd> &nbsp; <kbd>Pi</kbd>
</p>

One session UI and event format across engines. Connect a provider account or
API key; the models, login methods and tools you get depend on the engine and
your configuration. See the [engine guide](https://useagent.org/docs/concepts/engines-and-adapters/).

## Integrations

| Surface | What's connected |
|---|---|
| **Where work starts** | Web app, [Slack](https://useagent.org/docs/channels/slack/) (mention an agent, send attachments, get files back in the thread), email, REST API, CLI and MCP, and [schedules](https://useagent.org/docs/product/automations/) you can inspect or run now. Every channel enters through the same run door |
| **Code** | GitHub (App auth, clones, pull requests) |
| **Via connectors** | Gmail, Linear, Notion, HubSpot. OAuth runs through the broker and tokens stay sealed on the server |
| **Open for contributors** | [Discord, Telegram, Microsoft Teams, webhooks, a GitHub Action](https://github.com/useagenthq/useagent/issues?q=is%3Aopen+label%3A%22help+wanted%22) |

## Get started

**Hosted.** Follow [Use the hosted app](#use-the-hosted-app) above.

**From source.** You need [bun](https://bun.sh) and Postgres 16+ with
[pgvector](https://github.com/pgvector/pgvector). No Postgres handy? One container does it:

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

Running a real agent task also needs a sandbox provider key and a model key.
The [setup guide](https://useagent.org/docs/getting-started/quickstart/) walks
through both. `bun run typecheck` covers every package.

## Self-hosting

UseAgent runs on **any Linux host**: AWS, Google Cloud, Azure or bare metal.
[`infra/self-host/`](infra/self-host/README.md) has the full guide, a
one-command reference host (Terraform) and the provider-agnostic
[`deploy-app.sh`](infra/self-host/deploy-app.sh):

```bash
SERVER_IP=<host-ip> PG_PASSWORD=... OPENROUTER_API_KEY=... \
  infra/self-host/deploy-app.sh /path/to/this/repo
```

Sandboxes are plugins: **Daytona** (managed, the easiest start),
**CubeSandbox** (runs on your own hardware for full data locality) or **Box**.
Docker Compose for a single machine is in
[`docs/operations/compose-releases.md`](docs/operations/compose-releases.md).

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/architecture-dark.svg">
    <img src="docs/media/architecture.svg" alt="UseAgent architecture: channels enter one run API on a self-hosted control plane with a Postgres event log and engine adapters for Claude Code, Codex, OpenCode and Pi; each thread gets an isolated sandbox with the agent and its own computer; every tool call crosses a trusted gateway that keeps credentials on your server; finished work comes back as pull requests, websites, documents and reports" width="100%">
  </picture>
</p>

Three properties do the heavy lifting:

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
| [`frontend/`](frontend/README.md) | Product UI: chat, sessions, skills, playbooks, wiki, artifacts, automations, settings |
| [`backend/`](backend/README.md) | Control plane: auth, runs, sandboxes, engines, knowledge, memory, artifacts, connectors |
| [`packages/`](packages/) | Shared contracts: thread events, engine events, sandbox providers, the CLI |
| [`docs-site/`](docs-site/README.md) | Documentation site: concepts, architecture, API, operations |
| [`infra/self-host/`](infra/self-host/README.md) | Self-hosting on any provider, with a reference Terraform host |
| [`memory/`](memory/README.md) | Optional team-memory service |

More in the [documentation](https://useagent.org/docs/) and the interactive
[request-flow diagram](docs/architecture/request-flow.html).

## Contributing

Pull requests are welcome. Comment on an issue to take it, then open a pull request.

- **New here?** Start with a [`good first issue`](https://github.com/useagenthq/useagent/issues?q=is%3Aopen+label%3A%22good+first+issue%22).
- **Want something bigger?** Pick a [`help wanted`](https://github.com/useagenthq/useagent/issues?q=is%3Aopen+label%3A%22help+wanted%22)
  issue. The new channels build on the connector framework, with the email connector as a worked example.
- **Before your first pull request,** read [CONTRIBUTING.md](CONTRIBUTING.md).
  Contributions are accepted under the [CLA](CLA.md), and every merged pull request gets a thank-you from the maintainers.

<a href="https://github.com/useagenthq/useagent/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=useagenthq/useagent&amp;columns=24" width="720" alt="People who have contributed to UseAgent">
</a>

## Community

- [Report a bug or request a feature](https://github.com/useagenthq/useagent/issues)
- [Read the release notes](https://github.com/useagenthq/useagent/releases)
- Our sister project [threads](https://github.com/useagenthq/threads) is an agent framework
  for TypeScript and Python built on the same idea: every run is a log you can replay.

[![Star history](https://api.star-history.com/svg?repos=useagenthq/useagent&type=Date)](https://star-history.com/#useagenthq/useagent&Date)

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
