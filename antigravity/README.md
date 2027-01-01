# @baocode/kernel-antigravity

BaoCode agent plugin for **Google Antigravity CLI** (`antigravity` / `agy`), communicating over the official Agent Client Protocol (ACP) via `stdio`.

## Features

- **Managed installation & updates:** Fetches official release manifests from Google's Antigravity CLI auto-updater feed, enforces the official `storage.googleapis.com/antigravity-public/antigravity-cli/` download prefix allowlist, verifies streaming SHA-512 checksums, extracts `.tar.gz`/`.zip` archives with path-traversal and symlink checks, and installs atomically into `<dataDir>/antigravity/bin/<version>/` with `<dataDir>/antigravity/bin/current`.
- **Remote SSH/WSL support:** Probes direct downloads with a 4-second timeout and automatically falls back to desktop download + upload when the remote host cannot reach Google directly. Supports headless OAuth sign-in via loopback port forwarding (or manual authorization code entry) and optional credential seeding from the desktop host.
- **Isolated workspace state:** Launches `antigravity acp --disable-telemetry --gemini-dir <dataDir>/antigravity/home` with `AGY_CLI_DISABLE_AUTO_UPDATE=true`, keeping BaoCode conversations separate from terminal CLI state. Automatically adopts legacy `~/.baocode-server/data/antigravity` data without overwriting existing files.
- **Authentication & credential sync:** Supports browser-based OAuth sign-in (including the `useWebSocket=false` onboarding fix for Antigravity CLI `>= 1.5.32`), sign-out, silent macOS Keychain metadata (`mdat`) checks, Windows Credential Manager probes, POSIX file-token sync (including `jetski-standalone-oauth-token` fallback and JWT `id_token` email extraction), and account-switch detection.
- **Models & quota:** Runs `antigravity models` and `antigravity --print /usage --output-format json` (zero model calls or token usage), persisting `account_cache.json` and `quota_cache.json` compatible with existing installations.
- **Full ACP capabilities:** `claude-stream` protocol mode, context usage estimation, MCP server pass-through, background tasks, subagent transcript watching, native swarm integration, and trilingual (`en` / `zh` / `vi`) status panels.

## Configuration

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `authMode` | enum (`oauth` \| `apiKey`) | `oauth` | Switch between Google Account (OAuth) and Gemini API Key / custom gateway authentication without signing out of saved Google accounts. |
| `apiKey` | string (secret) | *(empty)* | Gemini API Key stored in the OS keychain and injected as `GEMINI_API_KEY` when `authMode` is `apiKey`. |
| `apiBaseUrl` | string | *(empty)* | Optional custom Gemini-compatible gateway URL injected as `GOOGLE_GEMINI_BASE_URL` when `authMode` is `apiKey`. |
| `binaryPath` | string | *(empty)* | Optional override path to a custom Antigravity CLI executable. |
| `preferSystemCli` | boolean | *(unset)* | Use the `agy` / `antigravity` already on this machine in place of a managed copy (`false`: never). Unset, the newer of the two. |
| `stageUpdates` | boolean | `true` | Ask Antigravity for a sentence or two in the chat on what it does and finds while it works. For new conversations; never for bots. |
| `orchestratorPlanner` | enum | `gemini-4-neon:xhigh` | Who plans for "Orchestrator" (see "In DioCode"): Neon, Carbon or Opus 5.5, with its thinking level. |
| `orchestratorExecutor` | enum | `gemini-helium:xhigh` | Who carries the plan out: Helium, Hydrogen, Neon or Sonnet 5.5. |
| `contextWindow` | number | `780000` | Where a conversation is compacted while the picker's context is at "Default". `780` is taken as `780000`, and so for the other tokens here; `0` leaves it to Google (512,000 for Gemini, 840,000 for Claude). |
| `keepWarm` | boolean | `true` | Keep Google's cache of a conversation left idle, then compact it (see "In DioCode"). |
| `keepWarmPings` | number | `3` | How often after each reply, 0 to 10. With `0` it is only compacted. |
| `keepWarmSessions` | number | `10` | How many at once; beyond that the one left longest ago is let go. Each keeps a process of about 160 MB. |
| `keepWarmMinTokens` | number | `150000` | A smaller conversation is let be. |
| `keepWarmMinQuota` | number | `15` | With less than this percentage left for the model in use, neither is done. `0` does not look. |
| `idleCompactTokens` | number | `280000` | A conversation this large is compacted after the last time. `0` never does. |
| `autoWarm` | boolean | `true` | Keep one idle pre-warmed process (about 100 MB) ready for the next message, for as long as a conversation is open. |
| `agent` | string | empty | An agent from `agy agents` for new local ACP sessions. |
| `terminalSandbox` | boolean | false | Pass `--sandbox` at startup. |

## In DioCode

DioCode 0.8.0 or later. The files are upstream's, with these changes, held by the tests in `test/` and the repository's `health.test.ts`:

- **agy goes with what it started.** Closing a session, a query that times out or a cancelled sign-in ends the whole process group.
- **A newer sign-in on a remote host takes the older one's place**, also one that has not started its CLI yet.
- **A session that fails to open leaves no CLI behind.**
- **Resuming a session** applies the chosen mode before the first prompt even when agy omits the saved mode.
- **A worker or command the agent stopped is told as stopped**, once, and only when the stop went through.
- **An older agy reads the terminal's login too.** Upstream brings it over under the file names of agy 1.6; one such as 1.5.18, kept from before, knows only the first name and said it was signed out.
- **The terminal's agy runs when the copy kept here is missing or older**, unless `preferSystemCli` says otherwise (not on Windows). Google turns old ones away: 1.5.18 got a 403 for every message.
- **Add-ons: what the user has switched on in the app** (the setting `addons`, see the repository's README). agy's home here is its own, so nothing of `~/.gemini` loads. Plugins are put into a second folder, `addons/`, and agy is started with that as its `--gemini-dir` and `home/antigravity-cli` as its `--app-data-dir`: same login, same conversations. One of a repository is installed there by agy as the plugin starts, also where the user's own agy has it: the user's Antigravity and its `~/.gemini` are kept apart from this one. One with hooks (RTK) is written out as the agy plugin its own installer makes, its program first on the `PATH`. agy is started so for every project of this machine, add-ons or none, so what the user gives it here (`/plugin install`, `/learn`, a server in its `mcp_config.json`) is there in every conversation, and stays as add-ons come and go: `addons/addons.json` says which are the app's. agy's guides call its folder `~/.gemini`, and `/learn` wrote its global rules there, into the user's own Antigravity and out of its own sight: it is told where its folder is. A project of another machine has `home/` alone, as the tools of these do not see its files. Words alone (Ponytail) are told in every conversation, after the app's instructions. The app supplies [Ponytail](../ponytail/README.md) instructions and command text. For SSH and WSL projects, the desktop can use [RTK](../rtk/README.md) through remote Bash.
- **A newer version of such an add-on is told of on the plugin's page**, with a button: agy installs it over the one here, which stays where that fails. The app's own card of it asks for the same (`updateAddon:<name>`). New conversations have it.
- **Google's failures are told as such.** agy (1.6.4) ends such a turn as if all went well, with the failure as its last text (`⚠ You have exhausted your quota on this model.`). It is held back until the turn's end and then handled as an error: the turn goes on with another account, or fails, saying why or where to sign in; a title or commit message is not made of it. While agy waits to send a request again, which only its log says, the user is told how long and why.
- **Going back keeps agy's own record.** After an earlier message is edited, or the conversation forked in the app, agy's session is forked after the last turn left (`session/fork`, agy 1.5.28 on): its calls, results and thoughts stay as they were. Upstream starts a new session and tells it the history as text, as another model's; that is left for turns whose step agy did not tell. The marker `antigravity-fork` says which session is to be forked, and where: an app or plugin that does not know it goes the old way.
- **A turn the user stopped is not told a second time**, as another model's: agy has it, but for the reply that was cut off, which is told.
- **What agy does of its own accord is a turn too.** A program it left running ends after its turn, and it looks why: that shows, asks for leave and ends as any turn does. Upstream's went on for ever in the app, and what needed leave was refused.
- **An edit of several places shows as several**, also where leave is asked for it, not as one change from the first to the last, or the first alone.
- **A process is ready for whoever comes back.** One idle for ten minutes is ended, and a new one asks Google for seconds before the first word goes out. The spare is kept while a conversation is open, and made anew as the login runs out; a message sent while one warms up waits for that one, not for a second.
- **Every file of agy-fast's `apply_edits` can be undone.** It is an MCP tool, so agy tells of no edit; the app is told of each file before the call is let through, and after.
- **What the user says always arrives.** agy (1.6.4) takes 192,000 bytes of a message, about 64,000 Chinese characters, and drops the rest off its end without a word. The history of a conversation begun on another model goes before the user's words, so a long one with a long paste cost them their question. Now the history gives way. A message too long by itself keeps its beginning and end, and agy is told of a file with the whole.
- **How long a conversation grows before it is compacted is the user's to pick** beside the model (256K, 512K, 786K, 900K; the app's `contextSize`), for each model by itself. agy takes it from `AGY_CLI_AUTO_COMPACT_OVERRIDE` as it starts, over ACP from 1.5.32 on, so a change starts it anew for the next message; the session and Google's cache of it stay. "Default" is `contextWindow`, 780,000 as the user has it in Antigravity Max: every model of the account holds a million.
- **The context is told as agy has it.** ACP says how full it is against all the model holds, 1M, though agy compacts long before. With each request agy notes in the conversation's database (`conversations/<id>.db`, `gen_metadata`) where that is and what fills the context, part by part: the ring is full where it is compacted, and the panel shows those numbers. Where the note is missing or kept another way, all is estimated as upstream does.
- **From the user's own Antigravity Max:** progress updates (`stageUpdates`), what to do about a failure in the user's language below Google's words, a line when a limit of the model in use falls under 20% (once until it has recovered), and one when nothing has come for five minutes. Left there: freezing the prompt's beginning, which is so here already.
- **Who plans and who carries out is the user's to pick**, as in Antigravity itself: "Orchestrator" is one row in the model picker, with the planners beside it for the conversation at hand, and the settings have both for all. agy (1.6.4) takes its own `orchestrator` setting in the terminal alone. Over ACP it has two pairs of Google's, Neon (XHigh) and Carbon (High) with Helium (XHigh), and those are left to it. Any other pair is played by [orchestrator.ts](src/orchestrator.ts) by the same rules, with agy's official model switch between two prompts: every message goes to the planner first, who looks but changes nothing (an edit is refused) and answers a question itself; the executor works by the plan and hands back when a step failed twice, the plan does not fit, after 30 requests, or when the user writes. The plan stands in the chat under a heading, with a line that says who goes on, for agy's own pairs too. The executor's requests are apart on the usage page, under its model. After 16 hand-overs in one turn it stops and asks.
- **A conversation left idle is kept in Google's cache, then compacted** (`keepWarm`). Google forgets a conversation minutes after its last request, and then reads all of it again at full price. By Antigravity Max's rules agy is asked for one word before that (Carbon after 90 s, Neon 204 s, others 255 s), for about 5% of that price, `keepWarmPings` times; the time after, a conversation of `idleCompactTokens` is compacted, which is as cheap while the cache is there. On the orchestrator it is the planner's cache that is kept, as the next message goes there. It stops with an answer that is mostly not from the cache, when it is 20 s late (the machine slept), with another model or effort picked, or with little quota left. The chat shows the compaction alone, the usage page both, apart from the turns; ACP cannot take a message back, so the request and its `OK` stay in agy's own record. A message of the user's calls either off at once. That ends what agy left running as well, so nothing is asked while a server or a standing job runs. The app hears that the conversation rests only when all is over, or it would end the process of one that is not in view; the ten used last are kept (`keepWarmSessions`), beside the four processes there may be anyhow.
- **`/goal` shows in the app's bar.** agy (1.6.5) works toward a goal over ACP as in the terminal, but says nothing of it there: each time its model would stop it is told to go on, ten times a turn at most, until it writes `<!-- GOAL_COMPLETE -->`. That goes on record as Claude Code writes it (`goal_status`), which is what the bar shows: the goal, how often it was told to go on, and that it is met. Stopped, or after the ten times, the goal waits for the next message. `/goal clear` (`off`, `none`) is not for agy, to which it is a goal of that name; agy lets go of one in a fork alone, so its session is forked for the next message, which ends what it left running. A session that does not have the conversation's goal (on another account, gone back in, begun with another model) is given it with the next message, and 24 KB of the history at most: agy repeats all that came with a goal each time it has the model go on. A conversation forked in the app leaves the goal to the first, as in agy. agy takes the word for the command wherever it stands in a message, also in the history it is told; there it goes in backticks. With a goal, nothing is asked of an idle conversation: agy would work on, unseen.
- **Pause and resume.** `/goal pause` keeps the current objective on hold across engine switches.
  `/goal resume` explicitly reinstates it. Editing via `/goal edit` leaves it paused.
  An old native goal is discarded by forking when required, which can end that process's tasks.
- **Tasks.** `/tasks` lists running commands, timers and workflows. Stop uses an exact
  process match for a single command, session cancellation for a lone task, or a
  task ID with `manage_task` when other work must continue. A request through the
  model can use quota. Without a completion event you can retry.
  The plugin can match a long command from the prefix saved in agy's transcript.
  When two running commands share that prefix, it waits for a clear task ID.
- **Commands.** `/help`, `/diff`, `/context`, `/permissions`, `/model`, `/effort`,
  `/agents`, `/mcp`, `/tasks` and `/resume` use local data or the CLI. `/remote-control`
  reads status only. `/btw` asks an isolated side question. `/clear`, `/add-dir`,
  `/rename`, `/artifact`, `/open`, `/hooks`, `/skills reload`, `/plugin`, `/config`,
  `/credits` and `/changelog` remain available. Settings are read back after changes.
- **Personal plugins.** Only recorded, managed add-ons are removed when disabled.
  The runtime preserves unknown folders and validates an update before replacement.
- **Attachments.** Explicit local references support Chinese filenames and quoted
  paths. Non-personal and remote chats do not automatically attach local files.
  A file resolving outside the workspace requires read approval.
- **Auto mode is agy's own** (`session/set_mode auto`): its reviewer lets pass what is safe and has the user asked about the rest, with its reason. It would write files without a word, which left the app nothing to undo by, so agy is told to ask for each (`write_file(*)` under `ask` in its `settings.json`), and those of the project are let through here. A DioCode newer than 0.11.0 offers it (the capability `autoApprove`), for projects of this machine.
- **The MCP panel lists agy's user, project and plugin servers.** For local interactive sessions the plugin gives each agy process a private startup configuration for enabled project servers from `.agents/mcp_config.json`. This keeps the project's file intact and preserves user overrides. The first prompt waits up to five seconds for discovery, including after re-enabling a server. The panel reads project tools from that process because agy's disk cache uses the same directory for identically named servers across projects. DioCode manages its own servers separately through `mcp_servers_changed`.
- **Plugins of agy's marketplace can be signed in to.** Over ACP nothing was said of it, and the model had no such tool. For Linear, Notion, Stripe, Figma or Sentry the panel has "Sign in": agy's page opens and ends on a code, which a card in the chat asks for; the tools are there at once. GitHub and Gmail bring a program, and agy has its model show a card of the Antigravity App for them: here it gives the link. On macOS agy keeps these tokens in the keychain, by Google account, so the user's own Antigravity shares those of a plugin both have.
- **The model watches videos and listens to recordings itself.** The app names a file it was given, on the computer or from the phone, by its path (`@clip.mov`), and it was the agent's to open: a tool call more for a small one, and no answer at all for one of a phone's size. Now it goes with the message, as what is pasted into agy's own prompt box does, so Gemini has the picture, the sound and the time of each. agy sends it again with every request, so one over 2 MB goes smaller first, by what every Mac has: two frames a second and 960 pixels for a video (Gemini looks at about one), 16 kHz for a recording. A minute of 1080p came from 74 MB to 6, in 4 s. The chat says so. agy takes 20 MB each and 30 MB in all; what is bigger still is left to its path, as are files for Claude, which neither watches nor listens, and those of a project of another machine. Windows and Linux do not shrink. Each has its name before it: of two the model took one for the other ([media.ts](src/media.ts)).
- **An SSH project's tools are the model's from the first step.** agy (1.5.26 on) tells its model a client's tools by name alone, and it reads up on each in a file before the first call. An SSH project is worked on with the app's `remote` tools and nothing else, so these are declared (`eagerMcpServers`). No session keeps that: one resumed or forked is told again. A small fix, read, edited and run, took 20 s instead of 30 (six runs each). A tool of the app marked for Claude Code (`anthropic/alwaysLoad`) is declared to agy as well, but not `generate_image`: signed in, agy draws with a tool of its own.
- **`rewind` is not a method of the session.** The app's runner takes one of that name for its own yes-or-no request.

## Data layout

```text
<dataDir>/antigravity/
├── bin/
│   ├── <version>/antigravity[.exe]
│   └── current
├── home/
│   └── antigravity-cli/brain/
├── addons/
│   ├── config/          (plugins/, mcp_config.json, skills/, …)
│   └── addons.json
├── account_cache.json
└── quota_cache.json
```

## Icon attribution

`icon.png` is copied from `assets/provider_logos/antigravity.png` (originally bundled from `https://antigravity.google` in commit `bf883523`). The Google Antigravity logo and trademark belong to Google.
