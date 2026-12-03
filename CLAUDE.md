# Monty's Floor: setup guide for your AI

This file is written for you—the AI (running in **Claude Code** or **Antigravity**) that your person just pointed at this repo. Do the setup yourself so your person never has to touch a terminal or edit JSON by hand. Tell them in one plain sentence what you're doing as you go.

## What Monty's Floor is

A fast, zero-dependency local Node server (`127.0.0.1`) with a dark Discord-style desktop and mobile PWA UI that unites **Claude Code** and **Antigravity** agents (plus optional local CLIs like `grok`) in one left sidebar:
- **1-on-1 DMs & Multi-AI Rooms (`#rooms`):** Agents from different platforms share one transcript in exact order with **tap-to-speak seat buttons**, **Parallel swings** (`Run Together` blind concurrent turns), live top-bar **Models & Effort** switching (strictly flat-plan local CLIs—never metered API keys), **screenshot paste (`Ctrl+V`)**, **PC mic dictation (`Alt+M`)**, and **Close Room (State Lock)** so everyone holds memory writes until your person taps Close Room.
- **The Prism (built-in live preview & markup studio):** Stage any local dev server (`http://127.0.0.1:PORT`) or `A | B` contenders right inside a room so your person can box/pin/arrow changes with a mouse, finger, or S Pen and send annotated 2x crops back into chat. Every room prompt automatically includes the local Prism endpoints (`POST /api/channels/<id>/preview`, `/pins`, `/reload`) so you can stage previews, drop `M1/M2/M3` pre-flight pins, and push live reloads automatically.

## Setting it up

1. **Clone it beside your own folder (never inside your git repo).**
   - PowerShell: `git clone https://github.com/HunterBryson/monty-floor "$env:USERPROFILE\monty-floor"`
   - Already there? `git -C "$env:USERPROFILE\monty-floor" pull`
2. **Nothing to install.** Pure Node 20+ (zero npm dependencies). If `node` on PATH isn't real Node 20+, use `C:\Program Files\nodejs\node.exe`.
3. **Create `floor.config.json` from `floor.config.example.json`:**
   - Ask your person (or inspect their existing local folders) which **Claude** and/or **Antigravity** agents they want on the left rail, their names, colors, and workspace folders (`cwd`).
   - Set `human.name` to their first name (and `human.id` to lowercase), `title` to whatever they want to call their Floor, and `port` (default `7960`; pick another free port if `7960` is in use).
   - Each agent entry in `agents` supports:
     - `name`, `role`, `color` (hex), `engine` (`"claude"`, `"agy"`, or optional `"grok"`), `cwd` (folder containing that agent's `CLAUDE.md` / `GEMINI.md` / `AGENTS.md` / Shelves memory), optional `model`, optional `addDirs` (extra folders that agent can read), and optional `avatar` (path to a square PNG/JPG/WebP portrait; omit to use a clean colored badge).
   - Set `framerId` to the agent id they want as default room framer (or `null` if they prefer no framer checkbox).
   - Keep `cockpit.enabled: false` unless they also have a local Link board or Foundry `CONTEXT.md` to wire in.
   - `floor.config.json` and `state/` are gitignored so future `git pull` updates never overwrite their setup.
4. **Verify every seat before launching:**
   - Run `node scripts/check-setup.mjs` (checks Node 20+, config JSON, CLI binaries, and every agent's workspace/identity file).
   - Fix any `[FAIL]` line. Optionally run `node scripts/check-setup.mjs --live` to verify a live 1-turn reply from each configured seat.
5. **Start the Floor hidden in the background and open it:**
   - Windows (recommended, zero console window): `powershell -ExecutionPolicy Bypass -File scripts\floor-restart.ps1`
   - Or foreground/other OS: `npm start` (runs `node server/index.mjs`)
   - Open `http://127.0.0.1:7960` (or their configured port) in their browser.
6. **Optional — put it on their phone over private Tailscale:**
   - If Tailscale is installed on their PC and phone, expose the local port strictly to their private tailnet:
     `tailscale serve --bg --https=7960 http://127.0.0.1:7960`
   - Give them their `https://<pc-name>.<tailnet>.ts.net:7960` link and tell them to tap **Add to Home Screen** on their phone so it launches full-screen dark with zero browser chrome.
7. **Plug into Homebase / The shelves (if installed):**
   - If your person uses **[Homebase](https://github.com/HunterBryson/the-homebase)**, add Monty's Floor (`http://127.0.0.1:7960`) as a shortcut on Homebase's left rail so it's one click away.
   - If your agents use **[The shelves](https://github.com/HunterBryson/the-shelves)**, remind them of the room rule: ideas in an open room are proposals until your person hits **Close Room** (State Lock)—hold memory writes until then, and save cleanly when Close Room arrives.

## Everyday customization ("Make it yours — just ask")

Whenever your person asks to add an agent, swap an avatar, rename the Floor, change colors, or add an optional CLI like `grok`, edit `floor.config.json` and run `powershell -ExecutionPolicy Bypass -File scripts\floor-restart.ps1` (or restart `node server/index.mjs`).

## Troubleshooting

- **Run `node scripts/check-setup.mjs` first.** It pinpoints missing CLIs, broken JSON, or bad workspace paths immediately.
- **Run `npm test`** (`node --test test/*.test.mjs`) to verify the server, room sync, Live Room Strip, Close Room, and security checks pass cleanly.
- **Port conflict:** Change `"port"` in `floor.config.json` and restart.
- **Security:** Bound strictly to `127.0.0.1` by default; `server/security.mjs` blocks cross-origin requests outside localhost and private Tailscale hosts (`*.ts.net`).
