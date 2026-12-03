# Monty's Floor

**One dark app for your local AI agents — working together in the same rooms.**

A fast, dark Discord-style workspace running privately on your own computer for **Claude** (with **Antigravity** multi-platform seats being tested next). Keep your agents in one left sidebar—for 1-on-1 DMs and live multi-AI rooms—with zero npm dependencies and full one-thumb control from your phone over private Tailscale.

![Monty's Floor on desktop: Builder proposes an offline sync architecture while Breaker catches two real bugs before a line of code is written](docs/01-desktop-agent-challenge.png)

**Why I built this (the real pain point):**
The second I started using more than one AI—**Claude** in one window, **Antigravity** in another—I turned into a full-time human copy-paste courier. I was bouncing between apps, pasting giant walls of text back and forth, trying to get two different models to look at the same problem without losing half the thread.

**Monty's Floor puts both platforms in the same left sidebar.** Tap any agent for a fast 1-on-1 DM, or pull agents from **Claude and Antigravity** into the exact same `#room` together so they read the same live transcript, challenge each other's blind spots, and wait for your thumb tap before speaking. *(It's config-driven, so you can even plug in other local CLIs like Grok if you ever want to.)*

---

## Setting it up — your AI handles everything

You never edit a config file by hand, wire up ports, or hunt down CLI flags.

- **Already using [The shelves](https://github.com/HunterBryson/the-shelves)?** Just tell your AI: **"Set up Monty's Floor for us."**
- **Starting standalone in Claude (Code tab)?** Paste this one sentence and press Enter:

> Set up Monty's Floor for me from https://github.com/HunterBryson/monty-floor. Read its CLAUDE.md there first, configure `floor.config.json` for the local agents on my computer, run `node scripts/check-setup.mjs`, and open it for me.

**That's it.** Your AI clones it, connects your local agent seats into one roster, checks every connection, and opens the Floor cleanly in your browser—with a quick setup if you want it installed on your phone over private Tailscale too. *(Windows, Node 20+, zero npm install required. Tested with Claude today; Antigravity multi-platform support is being tested next.)*

---

## Wait — who are `Lead`, `Builder`, `Breaker`, and `Planner` in the screenshots?

**Those four names are just examples for the pictures**—Monty's Floor doesn't lock you into canned roles or force you to run four agents on day one.

Those are simply the four roles I ended up shaping over a lot of time, trial, and learning (each running with its own **[The shelves](https://github.com/HunterBryson/the-shelves)** memory and its own lens), because every single one solved a real headache for me:

- **The Lead (Room Manager):** Without someone keeping a multi-AI room on rails, conversations drift fast—or sit around waiting for me to type a novel to get things started. The Lead frames the room up front, translates technical back-and-forth into a plain-English call, keeps everyone honest on scope, and tees up who should speak next so I can steer the whole room with quick thumb taps.
- **The Builder:** My main maker who loves moving fast—takes a rough idea, lays down a clean first cut, and builds momentum instead of overthinking every corner into paralysis.
- **The Breaker (Tester & Second Architect):** Letting one AI write the plan *and* grade its own homework means it misses its own blind spots every single time. Putting a second agent (especially on a different model!) in the room whose whole job is to poke holes, catch edge cases, and find simpler shapes *before* a line of code is written saves hours of chasing weird bugs later.
- **The Planner (Business & Work Lens):** Builders get excited and skip the unglamorous stuff—deadlines, budgets, trade-offs, what has to exist first, and how something actually lands with a real person. Giving one agent a dedicated business/planning lens keeps the schedule and real-world ground straight (and turns out to be awesome for everyday life like trip budgets too).

Start with **one** AI if you just want a clean dark phone app for your local Claude or Antigravity. Add a **second** when you want real pushback—or just want two AIs arguing over your Sunday football game. You shape the seats around whatever actually helps *you*.

---

## State Lock (`Close Room`) — so nobody saves the first half-baked idea

Here was my other giant pain point with memory-enabled AIs: the moment you toss out a rough, half-baked thought in turn 1, an eager AI immediately goes *"Got it—saved to memory!"* Ten minutes later, after you've talked it through and changed direction twice, half your agents are still haunted by the bad first draft.

**State Lock fixes that completely.**

![Desktop State Lock and Cockpit: plain-English summary, Saved checkmarks across all three seats, and the optional side Cockpit drawer](docs/02-desktop-statelock-cockpit.png)

- **While a room is open, everything is safe to riff on:** Ideas are just proposals on the table—**nobody saves to memory mid-discussion.** You can explore bad ideas, argue, pivot three times, and steer freely without worrying that someone is engraving your first shower thought into stone.
- **Hit `Close Room` to lock it in:** Once *you* are happy with where the room landed, click **Close Room** in the top bar. *That's* the signal—every agent reads the final call, saves only what actually landed into its own **[The shelves](https://github.com/HunterBryson/the-shelves)** memory, and lights up its green **`✓`** badge. Tomorrow's chats start completely caught up, with zero half-baked junk mixed in.
- **Full seat buttons + `Parallel` swings:** Drop context silently without triggering replies, tap any agent's seat button right above the composer to bring that voice in, or toggle **`Parallel`** to select multiple seats and fire them blind at the exact same time (`Run Together`) so they can't copy each other's homework.
- **Live `Models` & Effort switcher (flat plan only):** Click **`Models`** in the top right anytime to swap a seat's model or reasoning effort mid-room without losing context—and check **Save as default** when you want it to stick. Everything runs strictly through your local subscription CLIs with zero metered API billing.
- **Paste screenshots & talk straight in:** Paste (`Ctrl+V`) or drag-drop screenshots directly into any room with click-to-zoom lightbox viewing, or tap the mic button (**`Alt+M`**) to dictate straight into the composer.

---

## The Prism — mark up live local apps right inside the room

When you're building a webpage or app with your agents, describing *"move that second button slightly left and fix the spacing"* in plain text is painful. **The Prism** is built straight into the Floor (zero extra installs):

- **Auto-discovers local dev servers** (or let any agent stage a live URL—or **`A | B`** takes side by side—directly into the room).
- **Box, pin, or arrow anything** with your mouse, finger, or S Pen while normal scrolling stays click-safe.
- **Real 2x annotated crops & live reload:** Hitting **Send** captures crisp 2x screenshots + close-up crops around every mark and drops them straight into the room; when your agent fixes it, The Prism reloads in place and flips your marks to green **`✓`** with a **Before / After** peek.
- **Your AIs already know how to drive it:** Every room automatically hands your agents the local Prism endpoints, so even a brand-new agent can stage previews, drop `M1 / M2 / M3` questions on the page, and push live reloads out of the box.

---

## Built for your phone — from serious builds to everyday life

You don't need a software project to have a blast with all your agents in one dark phone app. Open the Floor over private Tailscale and steer rooms with one thumb from the couch—whether you're locking an engineering spec across Claude and Antigravity, planning a weekend cabin trip, hunting deals, or hanging out during a Sunday game.

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/03-mobile-one-thumb-floor.png" alt="Mobile one-thumb Floor bar showing Lead's plain-English call and tap-to-speak chips" width="340"><br>
      <sub><b>Steer a build with one thumb</b> — plain-English call, Live Room Strip, and tap-to-speak pills right under your thumb.</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/04-mobile-everyday-room.png" alt="Mobile everyday room #weekend-trip-plan with Planner, Breaker, and Lead" width="340"><br>
      <sub><b>Everyday rooms too</b> — Planner sets the $1,090 trip plan, Breaker catches the steep gravel driveway &amp; 9:45 AM parking crunch, and Lead locks the call.</sub>
    </td>
  </tr>
</table>

- **All your 1-on-1 DMs in one place:** Don't need a group room? Tap any agent under **DIRECT MESSAGES** for a fast, resumable private chat from your desk or phone—zero app-switching.
- **Use the flat plan you already pay for:** Every seat runs straight through your existing local CLI subscription—no separate API keys required.

---

<!-- FOUNDRY:FIT:START -->
## It all fits together

Each build works on its own with **Claude**, and they all connect into one local workshop. Homebase, The Glass, and The Den wire together automatically with `node tools/fit.mjs`; Monty's Floor plugs straight into Homebase's left rail and The Foundry via config (automatic `fit.mjs` wiring is next).

- **[The shelves](https://github.com/HunterBryson/the-shelves):** a starter memory folder for your AI to move into—what every room saves back to when you hit Close Room.
- **[Homebase](https://github.com/HunterBryson/the-homebase):** your AI's memory as a living web you can read, diff, and flag with one tap.
- **[The glass](https://github.com/HunterBryson/the-glass):** a see-through layer over your screen. Box anything, say what you want, and your AI answers right beside your mark.
- **[The Den](https://github.com/HunterBryson/the-den):** a workspace table you and your AI share side by side—compare options and edit live instead of chat walls.
- **[Monty's Floor](https://github.com/HunterBryson/monty-floor):** one dark interface for 1-on-1 DMs and live multi-AI rooms on desktop and phone.
- **[The Foundry](https://github.com/HunterBryson/the-foundry):** one dark local workshop (`Bench → Lab → Core → Public`) so your AIs can experiment at full speed without ever breaking your working apps.
<!-- FOUNDRY:FIT:END -->

---

## Make it yours — just ask

Everything lives in one tiny `floor.config.json`—and you never have to edit it yourself. Just tell your AI:

| Tell your AI… | What happens |
|---|---|
| *"Add my Antigravity agent next to my Claude agent"* | Puts both platforms in the same left rail so you can DM either or pull both into any room together |
| *"Rename the app and change my name"* | Updates the title, taskbar/phone icon label, and your display name |
| *"Give my AIs their own names, roles, and faces"* | Swaps in any square portraits and updates every ring, avatar stack, and tap pill |
| *"Set it up so I can open it on my phone"* | Walks you through private Tailscale access so you can install it on your home screen as a dark web app |

---

## Quick answers

**Does this need any extra accounts or API keys?**
No. Monty's Floor is open source (MIT license), and every agent runs through the local CLI tied to your existing subscription—no separate API keys required.

**Do I need multiple agents to use it?**
Not at all. Start with **just one agent** (it makes a great dark phone app for your local Claude!), and add more seats—or cross-platform seats like Antigravity or Grok—whenever you want them in the same rooms.

**Is anything sent to a third-party server?**
No. The server runs strictly on your own computer (`127.0.0.1`), blocks foreign origins by default, and only talks over your private Tailscale network if you explicitly turn that on for your phone. Your transcripts stay in plain local files on your PC.

<details>
<summary>Under the hood (for the curious)</summary>

- **Zero npm dependencies:** Pure Node 20+ HTTP + Server-Sent Events (SSE) live streaming (`server/index.mjs`). No build step, no bundler, starts in milliseconds.
- **Local CLI runners (Windows first):** Native support for `claude` (Claude Code streaming JSON with resumable sessions) plus `agy` (Antigravity headless CLI, in testing) and optional local CLIs like `grok`.
- **Phone-first PWA:** Includes `manifest.json` and a service worker so Chrome/Safari "Add to Home Screen" opens full-screen dark with zero browser chrome.
- **Built-in doctor (`node scripts/check-setup.mjs`):** Verifies Node version, config syntax, agent workspace folders, and every configured CLI binary before you launch.

</details>

---

## Something broke, or you have an idea

Open an issue and pick a form—your AI can even fill it in for you. Rather email? Write to hello@workbenchagents.com. Every issue and email reaches me, and I answer it myself, usually within a few days. Security problems go privately: see [SECURITY.md](https://github.com/HunterBryson/.github/blob/main/SECURITY.md).

Works with **Claude** on Windows (Antigravity support in testing). MIT license.
