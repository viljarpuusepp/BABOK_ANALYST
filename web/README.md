# BABOK Analyst Web UI

Next.js (App Router) frontend for the BABOK Analyst platform.

## Prerequisites

- Node.js >= 18
- BABOK MCP server running (default: `http://localhost:3001`)

## Setup

Run from the repository root. AI settings and stage interviews use the CLI's dependencies.

```bash
npm ci --prefix cli --ignore-scripts
cd web
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `BABOK_MCP_URL` | `http://localhost:3001` | Base URL of the BABOK MCP server |
| `BABOK_CHATGPT_PLAN_ORIGIN` | unset (disabled) | Local ChatGPT plan origin, e.g. `http://127.0.0.1:3000` |

## Use a ChatGPT plan for stage AI

BABOK supports OpenAI's [Sign in with ChatGPT for open-source apps](https://developers.openai.com/siwc/token-sharing-open-source) on a **single-user, loopback-only** web server. Do not expose this instance through a proxy, tunnel, or LAN binding. Run only one plan-enabled server under your OS account.

If a crash leaves a persistent "Another BABOK process is updating the ChatGPT session" error, stop every plan-enabled BABOK process before removing the empty `~/.babok-chatgpt/session.lock` directory. Do not remove it while another instance is running.

From `web/`, with dependencies installed (PowerShell):

```powershell
$env:BABOK_CHATGPT_PLAN_ORIGIN = 'http://127.0.0.1:3000'
npm run dev -- --hostname 127.0.0.1 --port 3000 --webpack
```

In Bash, use `BABOK_CHATGPT_PLAN_ORIGIN=http://127.0.0.1:3000 npm run dev -- --hostname 127.0.0.1 --port 3000 --webpack`.

1. Open [AI settings](http://127.0.0.1:3000/settings/ai) at `127.0.0.1`, not `localhost`.
2. Select **Continue with ChatGPT** and grant plan usage on OpenAI's page. No API key or Codex login is needed for this route.
3. Select **Load ChatGPT models**, choose a model, then select **Use ChatGPT plan for web stages**.

The selected model handles browser stage interviews and draft generation across profiles. These requests send the applicable project context and transcript to OpenAI using the Responses API with `store: false`. OpenAI decides eligibility and limits for each request. When a plan request fails, BABOK does **not** retry it with an API key. Switch back explicitly in AI settings. API-key settings, explicit API-provider requests, the CLI and MCP are unchanged; per-stage API-key routing and its tuning values do not apply to the plan model.

OAuth credentials are stored outside the repository. On Windows, `~/.babok-chatgpt/session.dpapi` is encrypted with Windows DPAPI for the current OS user. On Unix, `~/.babok-chatgpt/session.json` has owner-only permissions. Do not copy these files into a project or share them. If a Windows preview left a legacy `session.json`, disconnect BABOK in [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage), then remove that legacy file yourself and sign in again. The app does not import it. Sign out from AI settings to revoke the renewable session; if revocation cannot be confirmed, disconnect BABOK in ChatGPT settings.

## Views

| Route | Description |
|-------|-------------|
| `/` | Dashboard — list all projects |
| `/projects/new` | Create a new project |
| `/projects/[id]` | Project detail with stage pipeline |
| `/projects/[id]/stages/[n]` | Stage view — deliverable + approve/reject |
| `/projects/[id]/export` | Download ZIP of all deliverables |

In the stage interview, **Attach evidence** accepts one UTF-8 `.txt`, `.md`, `.csv`, `.tsv` or `.log` file per message, including the first turn. A file may contain up to 256 KB and 128,000 characters; the optional typed message has a separate 20,000-character limit. Selecting a file does not send it; pressing **Send** shares its text with the configured AI provider and saves it in the stage interview. PDF, Office files and images are not supported by this input.

## Development

```bash
npm run build   # TypeScript check + production build
npm run lint    # ESLint
```
