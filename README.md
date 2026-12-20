# Freefall on PillDrops

Run [Freefall](https://github.com/walidboulanouar/freefall), the open-source computer-use agent, on its own Linux desktop in the cloud. You type what you want done; Freefall looks at the screen, moves the mouse and types until it is done, and you watch it happen live. It works in a throwaway machine, so nothing touches your laptop.

[![Run on PillDrops](https://img.shields.io/badge/Run%20on-PillDrops-111?style=for-the-badge)](https://pilldrops.com/run?repo=pilldrops-oss/freefall-on-pilldrops)

## Run it

1. Click **Run on PillDrops** and sign in. The deploy page opens with this repo and its settings filled in.
2. Under **Environment variables**, add `ANTHROPIC_API_KEY=<your key>`.
3. Click **Create sandbox**. The first start installs Freefall in about a minute.
4. Open the **Preview** tab: the control panel shows the desktop live next to the controls.

## The Drop app

**https://drop.pilldrops.com** is Drop, by PillDrops: an installable app for all your agents. Install it from Chrome or Edge with **Install app** (or the install icon in the address bar), on Android from the Chrome menu, and on iPhone with Share → Add to Home Screen.

- **A two-step start**: sign in (or create an account), then connect an AI: free AI credit to try it (Claude Haiku, limited, for testing) or your own Claude key. The agent starts straight away, then a short tour of the screen. The microphone is checked the first time you tap it.
- **Connections**: see what your agents can use and fix it in place. Claude (Anthropic) and GitHub keys are tested before they are saved; stored Claude keys are checked by PillDrops without being read back. OpenAI, OpenRouter, Slack, Vercel, AWS or any other key can be added; all are saved sealed in your PillDrops vault. If an agent reports that the Claude key stopped working, the agent page and Connections say so, with a Fix button. A Claude Pro or Max subscription login is not offered, since Anthropic only allows it inside Claude Code.
- **Chat first, voice always on**: agents are cards with a live thumbnail on the left; the conversation is in the middle, with each run of steps folded into one "Worked · N steps" card; a floating voice bar at the bottom shows the orb, a waveform, and what it hears, says or is doing (Type and Mute buttons beside it). The live screen and the desktop jobs (up next and done) sit on the right; on a phone the screen is a mini player over the chat.
- **Talk to it like an assistant**: speaker mode is on by default. The microphone stays open (with echo cancellation), the agent transcribes you with Whisper and answers in a natural Kokoro voice, both running inside the agent with no extra key. Talk over it to interrupt. Replies are short: what it is doing, the result, or what it needs. Say "stop" to stop it, "stop listening" to turn voice off. Until the voice is ready (about a minute after a new agent starts), the browser's voice stands in.
- **It decides how to do each job**: a Claude assistant in each agent runs commands in its sandbox (files, code, tests, installs, git, the GitHub CLI), hands graphical work to Freefall on the desktop, and looks at the screen when you ask about it.
- **GitHub and other keys**: **New agent** shows a checklist first: Claude (needed), GitHub (optional) and any other vault keys to give this agent; Start stays off until Claude works. With a GitHub token it can clone your repositories, change code, push and open pull requests, without asking first, and it tells you what it did.
- **Many agents at once**: **All agents** shows every agent's live screen, status and current step side by side. Give a task to one agent, or to "any free agent" and the idlest one takes it.
- **Talk, type, queue**: just talk, or type. Desktop jobs given while one runs wait in its queue; remove one with ×, or clear the queue.
- **Status at a glance**: each task shows as a card (running, queued, done, stopped) with its time, its steps and Freefall's summary. Ask "status" for an instant spoken answer.
- **Record**: the desktop is recorded as video with the current task and step captioned in. Download recordings from the agent menu before you delete the agent.
- **Picture-in-picture**: a small always-on-top window with the live desktop, the current action, and Talk and Stop buttons (Chrome and Edge; Safari shows a captioned video).
- **Take control**: open the agent's desktop in a tab to step in yourself (a login, a captcha), then hand back.
- **Notifications, names, help**: get notified when a task finishes, rename agents, and open **Help** for examples, troubleshooting and support links.

Signing in uses the PillDrops account server (OAuth with PKCE, `docs/auth.html` receives the answer) and creates an API key for that browser, named after it ("MCP Drop · Chrome on Mac" in the key list); signing out deletes it. The key stays in that browser and is only sent to the PillDrops API and Drop's service. Sign-in is offered only on drop.pilldrops.com (and localhost), never on an agent's own page or another domain, where you paste an API key instead. "Use an API key instead" also works for self-hosted servers; with a self-hosted server, nothing goes to Drop's service and free AI credit isn't offered.

A new agent thinks with `ANTHROPIC_API_KEY` from your vault, or, on free AI credit, with `DROP_AI_TOKEN` through Drop's gateway (`ai-env.sh` picks; your own key wins). When the free AI credit runs out, adding your own key switches the running agent over (`POST /ai/key` on its panel restarts the brain) and the task carries on. The machine side is separate: the PillDrops plan and balance pay for the agents' computers. The size choices come from the plan's caps in `GET /v1/billing`; a `plan_limit` refusal makes the app read them again and retry once with a size that fits. If the plan allows less than Drop needs (2 vCPU, 4 GB of memory, 10 GB of disk), the app says so and links to Billing. When the balance runs out (HTTP 402 on create or wake, or an agent dropping off while `/v1/billing` says `out_of_credits`), the agent page, the voice bar, Connections and Settings say the machine credit is used up, with Add credit; the files stay.

Usage analytics are linked to your Drop account (events like "task finished"; never screenshots, keys or request text) and start only after sign-in, where the notice is shown; Settings › Privacy turns them off. Sharing request text is opt-in, and keys pasted into a request are redacted first. Asking for free AI credit sends a random browser id (`X-Drop-Device`: the analytics id, or with analytics off a separate one used only for this) so the service can prevent duplicate free credit. Signing out starts new ids.

Each new agent's size is yours to choose within your plan (New agent, or "Agent size · Change" while starting): vCPU, memory (4 GB recommended) and disk (10 GB or more), with the price per hour while it runs and the disk per month while it exists, from the server's rates (`/v1/pricing`, else `/v1/billing`), else the published card marked "estimate". The last choice is remembered in the browser.

On a free plan (Pay as you go), Drop runs one agent at a time, at most 2 vCPU and 4 GB: **New agent** offers to stop the running one (it pauses and keeps its files) or keep using it, and a paused agent stays paused until you resume it. When every machine is busy (`503 capacity_full` or `fleet_unavailable`), the app shows "All machines are busy · You're in line" and retries by itself (10 s, growing to 60 s, with jitter) until the agent starts or you cancel; free plans also get "Upgrade for a reserved machine".

`python3 scripts/check-events.py` checks the usage events against Drop's service's lists: every name the app sends, and the values it passes for enum props (`capacity_wait_started.plan`, `capacity_wait_ended.outcome`, `agent_paused.reason`), which must also match the demo stand-in. The app itself skips an event with an unlisted value rather than send it, since the service refuses a whole batch for one.

### Try it locally

`bash scripts/demo-local.sh` serves this branch's app at http://127.0.0.1:8765/?demo=1 against local stand-ins for the account server, Drop's service and one agent (127.0.0.1 only; no account, no keys, nothing leaves the machine). **Demo controls** (bottom left) flip AI credit, machine credit, the plan and free-credit refusals. Ctrl-C stops everything. Development only.

## The agent's own page

Each agent's **Preview** tab (port 8080) shows the same app as drop.pilldrops.com, set to drive that one agent: the chat, the voice bar, the live screen, desktop jobs, recording and picture-in-picture. It needs no PillDrops key because the preview link already signs you in; starting, deleting and taking over agents stay in the main app.

The page lets whoever opens it control the desktop, so it stays behind the sandbox's access link. Do not make this sandbox public.

## From the terminal

The **Terminal** tab runs one task per command:

```sh
ff "search the web for PillDrops sandboxes and open the first result"
```

Or from your own machine:

```sh
pilldrops exec <sandbox-id> -- ff "search the web for PillDrops sandboxes"
```

By default Freefall sees and acts only in Chromium. To work in another app, name it; `ff` opens it if it isn't running:

```sh
FF_APP=mousepad ff "write a three-line shopping list: milk, eggs, bread"
```

Press Ctrl+C in the terminal to stop a task. `FF_SECONDS` caps how long one task may run (300 by default). Use either the panel or `ff` at a time: both move the same mouse.

## Pick a model

Claude Sonnet 5.5 is the default. Set `FREEFALL_PROVIDER` in the sandbox's environment to use another, with its key, for example `FREEFALL_PROVIDER=openrouter:anthropic/claude-haiku-5.5` with `OPENROUTER_API_KEY`. A task usually takes a few model turns, a few cents on Sonnet.

## Use a throwaway desktop only

This setup runs Freefall unattended: no one is there to answer its safety questions, so it approves them itself. That covers sending messages, deleting, paying and entering passwords. Freefall's hard refusals (for example dangerous shell commands) still apply. Do not sign in to real accounts or enter real payment details on this desktop.

## How it works

`pilldrops.json` picks the `desktop` template and runs `start.sh`, which:

- installs the accessibility services the desktop's apps use to describe their windows
- downloads Freefall v0.3.0 (checksum-pinned) and runs its brain inside the sandbox, reachable only from inside it
- downloads a Linux client built from Freefall v0.3.0 plus [`patches/unattended.patch`](patches/unattended.patch), which adds two flags and one command: `--unattended` (the stock headless client refuses drive mode and answers no to every safety question, so it cannot finish most tasks without a person at the screen), `--interactive` (one open session: each line on stdin is a request, queued while a task runs, and events print as JSON lines), and `open` in drive mode (a site opens in `$BROWSER`, anything else starts as a program)
- starts the control panel ([`panel/`](panel/)) on port 8080: a small server on Freefall's own Python that serves the app for this agent, keeps one `--interactive` client running, relays requests and events, records the screen, and runs the chat ([`panel/chat.py`](panel/chat.py)): Claude Sonnet 5.5 with a shell tool, a desktop tool (Freefall) and a screenshot tool
- builds the speech service ([`panel/voice-setup.sh`](panel/voice-setup.sh), [`panel/voice.py`](panel/voice.py)) in the background: faster-whisper `base.en` and Kokoro, pinned and checksum-checked, on 127.0.0.1 behind the panel
- installs ffmpeg and the GitHub CLI in the background; an attached `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_PERSONAL_ACCESS_TOKEN` or `GIT_TOKEN` is used for git and gh

[`scripts/build-client.sh`](scripts/build-client.sh) rebuilds that client from source on Debian 12.

## License

MIT for this repo. Freefall is MIT licensed by the Freefall contributors; its license is in [`patches/FREEFALL-LICENSE`](patches/FREEFALL-LICENSE) and ships with the client.

## MCP server

`mcp/freefall_mcp.py` lets Claude Code, Claude Desktop or any MCP client drive an agent. It needs only Python 3 and talks to the agent's panel address.

```sh
claude mcp add freefall -e FREEFALL_URL=https://<your-sandbox-address> -e FREEFALL_TOKEN=<access token> -- python3 /path/to/mcp/freefall_mcp.py
```

Tools: `freefall_run_task`, `freefall_status`, `freefall_wait`, `freefall_stop`, `freefall_screenshot` (change-gated: it says so instead of resending an unchanged picture), `freefall_ask` (the shell, git and GitHub assistant) and `freefall_record`. Inside the sandbox, leave `FREEFALL_URL` unset to use `http://127.0.0.1:8080`.
