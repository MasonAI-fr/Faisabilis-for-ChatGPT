# Faisabilis for ChatGPT

Faisabilis helps land scouts find out what can be built on a plot in France. In ChatGPT, it can check a cadastral parcel, show its area, indicative planning zone, aerial photo, exact study quote and credit balance, and start a standard feasibility study or data center study after approval. A standard feasibility study costs 1 credit and the standard data center rate is 3 credits. ChatGPT asks which programme to check when you leave it unspecified, and each plot’s quote comes from Faisabilis. A completed study explains what the planning rules allow and cites the relevant pages.

## Existed before today

The Faisabilis web app and private Faisabilis engine already existed. Land scouts could select a plot and programme in the web app, pay, and return to read the study when it finished. The demo uses the existing engine running locally over HTTP.

## Built today

This repository started empty at commit `c229a219` at **10:04 PT on 10 December 2026**. The hackathon build added the MCP server and study tools, the SQLite quote and launch ledger, signed study events, the interactive study panel, the get-started and site-hunt skills, the optional daily limit, automated tests and the plugin packages.

Codex built and tested the workflow in phases. It started with plot checks and paid launches, added events and study results alongside the panel, then added the site-hunt workflow, limits, credit balance and release packaging. Plugin Creator’s submission workflow is used to review the draft package.

## Run locally

Use Node.js 22 and pnpm. Install dependencies with `pnpm i`.

Without the Faisabilis engine, start the synthetic engine in one terminal:

```sh
pnpm fake-engine
```

Start the plugin in a second terminal:

```sh
ENGINE_URL=http://127.0.0.1:8171 PUBLIC_URL=http://127.0.0.1:8790 pnpm dev
```

The fake engine provides synthetic prices, credit balances and study runs. The plot lookup still uses official French public services. With the Faisabilis engine listening on port 8170, use `ENGINE_URL=http://127.0.0.1:8170`.

| Environment variable | Purpose |
| --- | --- |
| `ENGINE_URL` | Faisabilis engine loopback origin, default `http://127.0.0.1:8170`. |
| `PORT` | Plugin port, default `8790`. |
| `PUBLIC_URL` | Public origin used in image and report links. The default is the Faisabilis demo endpoint. |
| `DATA_DIR` | Local SQLite data and cached aerial photos, default `data/`. |
| `DEV_SECRET` | Optional credential for replaying a stored event during development. Supply it outside the checkout. |

Use Streamable HTTP at `http://127.0.0.1:8790/mcp` in MCP Inspector. Check service health at `/healthz`. Use `pnpm build` and `pnpm start` to run the compiled server. `pnpm package` writes the draft ZIP to `dist/faisabilis-plugin.zip` and the desktop package with the registered connection to `dist/faisabilis-work`.

## Tools

| Tool | Example |
| --- | --- |
| `check_plot` | “Show me the data center study quote and aerial photo for parcel AP 8 in Villebon-sur-Yvette.” |
| `credits` | “How many credits are available, and how many are reserved?” |
| `launch_study` | “I approve the quoted credit price for this parcel. Start the study.” |
| `study_status` | “How far along is the study I just started?” |
| `cancel_study` | “Cancel that study if it is still within the free cancellation window.” |
| `list_studies` | “List my studies and show which are running.” |
| `get_study` | “Explain the main planning constraint in my finished study and cite the page.” |
| `show_study` | “Open the finished study in the Faisabilis panel.” |
| `panel_study` | Select a different option in the panel to load its findings, pictures and 3D view. |
| `panel_source_page` | Open a cited PDF page in **Sources** to see the highlighted passage. |
| `settings.read`, `settings.update` | Open **Studies → Daily study limit** in the plugin details. Enter a whole number to set a cap, leave it blank to clear it, or enter `0` to pause new launches. |

A quote is valid for 30 minutes. A repeat check for the same plot and programme surfaces a study launched that day. Replaying the approved launch returns the existing study without another charge.

## Events and panel

- `study.completed` sends the outcome with the best option and report link when available. Ask “Tell me in this chat when the study finishes.”
- `study.failed` reports a failed or cancelled study with a short explanation. The same follow-up request subscribes to both outcomes for that run.

The server sends signed webhooks and records delivery attempts. The panel lists studies and shows progress for running ones. For finished studies it shows options, an interactive 3D view, grid budget comparisons, study pictures, report links, and cited planning rules with page previews.

## Tests and known limits

Run `pnpm typecheck`, `pnpm test`, and `pnpm build`. The paid-launch tests cover exact price approval, changed price or parcel, insufficient credits, the optional daily limit, free cancellation, and the record of each launch attempt. They use a fake engine.

One retry test drops the response after the engine has accepted a launch. Treating that timeout as a new request could start a second paid run. Codex reproduced the sequence in a test that restarts the plugin, retries the same approval, and checks for one run and two recorded attempts. `pnpm smoke:engine` checks a live preview and releases a temporary preparation for each of the data center and collective housing examples.

The demo uses a shared credit balance and study ledger. The daily limit is off by default and applies across chats and dots when set. Monitoring and the study panel depend on the ChatGPT client’s support for MCP events and apps. Grid figures are study estimates and need confirmation from the grid operator. See [implementation decisions](docs/DECISIONS.md).
