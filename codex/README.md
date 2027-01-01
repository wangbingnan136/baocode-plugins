# @baocode/kernel-codex

BaoCode kernel plugin for the [OpenAI Codex CLI](https://github.com/openai/codex).
Uses the native newline-delimited JSON-RPC connection to `codex app-server --stdio`
and the BaoCode v2 events API. The CLI owns account credentials and thread storage.

## Getting started

Use a BaoCode build with kernel plugin API 2. Select Codex, check its status panel,
and sign in there or run `codex login` on the machine that runs the plugin.
The installation action uses npm in the plugin's data directory. A CLI installed
with `npm install -g @openai/codex` also works. Update an external CLI with its
original installer. Remote hosts can use device sign-in. If remote npm fails,
BaoCode can fetch the platform package from the official npm registry on the
desktop and transfer it to the host. The plugin checks the package URL, SHA-512
digest and executable version, and streams extraction on disk before replacing
the previous installation. An explicitly configured `CODEX_HOME` must be an
existing directory on that host.

| Setting | Default | Behavior |
| --- | --- | --- |
| `binaryPath` | empty | An explicit path takes precedence. Otherwise the plugin tries PATH, its managed installation and known macOS desktop app paths in order. A broken explicit path is reported. |
| `contextWindow` | empty | Optional default `model_context_window` token limit (for example `872000`) used when the model picker context is set to Default. |
| `extraArgs` | empty | Additional quoted arguments for app-server, such as `-c model_reasoning_summary=auto`. Avoid secrets in process arguments. |
| `separateThreads` | off | DioCode only. New conversations stay out of the Codex app's list, and the app's out of this one. See [In DioCode](#in-diocode). |

Sandbox and approval policies are controlled directly by BaoCode's chat mode and permission selector (`Full access` unlocks `danger-full-access`; `Ask` and `Plan` stay `read-only`).

## Supported workflows

- Discover models, per-model reasoning effort, the speeds each model lists
  (`serviceTier`: Fast, Ultrafast), and context window presets (`Default`, `272K`,
  `400K`, `872K`, `1M`). Changing context size mid-session reloads persisted threads with the new
  `model_context_window` override. Send text, notes and images. Stream replies,
  reasoning summaries, terminal output, file changes and tool results.
- Queue, reorder or cancel follow-ups. Send a queued message to the active turn
  using native steering when possible. Interrupt, release or resume the thread.
- List sessions by project, rename, fork, rewind or archive them. Direct catalog
  sessions page through saved turns. Shared chats use BaoCode's transcript.
  Rewind uses `thread/revert` for paginated threads and `thread/rollback` for older
  CLIs. File changes are preserved. The CLI must support the requested operation.
- Run explicitly listed skill and command prompts with quoted arguments, numbered
  placeholders and skill directories. The original slash command stays in the chat.
  A remote workspace resolves its own paths through its MCP bridge.
- Use `/review` in Agent mode for what is uncommitted, or with `--base <branch>`,
  `--commit <sha>` or instructions of your own, and `/compact` for native operations.
  `/diff` reads staged and unstaged Git changes and lists untracked names locally.
  `/init` prompts the model. `/new [name]` (`/clear`) switches to a fresh thread.
- `/help` lists commands. `/plan [task]` sets plan mode. `/plan off` returns to
  the previous mode. `/model [id] [--reasoning=<level>] [--speed=<tier>]`, `/effort`, `/fast`, `/permissions`, `/usage`,
  `/apps`, `/mcp`, `/hooks`, `/plugins` and `/memories` query the current session
  or the CLI. Some app, marketplace and account operations require a signed-in
  account. `/usage reset` can consume a credit only after explicit confirmation.
- `/agents` lists project threads. `/subagents <id>` shows replies from a direct child.
  `/fork` creates a copy. `/export` saves conversation text under the plugin's
  private data folder. `/cd` stays inside the original project. `/worktree` lists
  existing trees and `/worktree new confirm` creates a detached checkout of HEAD.
- `/btw` and `/recap` use a separate model sample. `/voice` lists voices. Live
  capture and playback require a compatible host with explicit microphone consent.
- `/presets` puts up a card of the prompts and commands you use often. Pick one to run
  it, write a new one there, save the model settings in use, edit or delete. They are the
  terminal's own (`[tui.presets.0–9]` of `config.toml`), so both have the same ones.
  `/presets 3` runs one at once, `/presets set 3 <text>` takes several lines. Codex opens
  no conversation with a preset it cannot read, so one is checked first, read back once
  written, and taken out again if that fails. If the terminal changed a preset while
  its card was open, reopen the card before editing or deleting that preset.
- `!command` runs a command and tells the model what it printed.
  Plan mode uses native collaboration settings. Completed plans appear as
  actionable cards in compatible shared chats. Older hosts receive plain text.
- Set a goal with `/goal <objective>` or `/goal --budget <tokens> <objective>`.
  Use `/goal edit` to revise and pause it. Use `/goal`, `/goal pause`, `/goal resume`
  and `/goal clear` as in the CLI. Codex goes on turn after turn by itself until the goal
  is complete or blocked, or a usage limit is reached; in the chat that is one turn, and
  the goal panel says why it went on. The first time Codex calls the goal met, it is sent
  round once more to check all of it against what is there; met again, the goal is over.
  Stopping it pauses the goal, as in the terminal. One set while another agent had the
  conversation waits, paused, for `/goal resume`. Claude Code knows no pause: it leaves a
  paused goal alone, and it is there again back on Codex.
- Pick `Persistent` as the reasoning effort for a model that lists it (GPT-6.3 Astra):
  Codex then works on one task for up to a day. It is the terminal's `/persistent`.
- Approve a command, a host or an MCP tool for good where Codex offers that: it keeps
  the rule itself (`rules/default.rules`, `config.toml`). With `Approve for me` Codex
  reviews what it would ask. What it turns down is told with its reason, and `/approve`
  lets it through.
- Stop one Codex subagent alone; the conversation goes on. Each goes by the name the
  model gave it (`helper` for `/root/helper`), so the agent knows whom you mean by it.
- A message can join the turn under way (`steer`) where the app offers that. A command
  that still runs goes on in the background.
- Show approvals, structured questions, MCP elicitation, plan steps, Codex
  subagents, and background terminal tasks. Questions Codex asks while it works on
  (`request_user_input_async`) are cards too: it hears the answer at once, or as its
  next message once it is done. Stop only terminals reported by the
  current thread. The UI depends on the host adapter in the matching BaoCode build.
- Discover MCP tools, refresh, reconnect and initiate authentication. Reconnect
  reloads MCP registrations in the current app-server. When idle, you can
  toggle a native Codex server or use the local MCP panel to toggle a
  host-provided server. The session restarts with a temporary override.
  Both `config.toml` and `.mcp.json` stay intact. Active turns, background
  tasks, ephemeral threads, SDK tools and the remote bridge remain protected.
- Display account and quota information when available, context size, token
  counts and rate-limit resets. Codex tells how full a context is only once it
  takes the thread up again, so the plugin keeps the last figure of each thread
  in its data folder: a reopened chat shows it before its first message. API-key
  and custom-provider sessions can lack subscription quotas. Title and
  commit-message helpers use ephemeral, isolated threads and decline requests
  for tools or privileges.

Some RPCs depend on the installed CLI version and its experimental API. Older
servers may omit background tasks or reject isolated auxiliary requests.
Codex collaboration uses native child-thread events for the swarm view. Reopening
a conversation restores direct children visible to the current account. A removed
account must be reselected before its session can be started again.

## In DioCode

DioCode 0.8.0 or later. What differs from BaoCode's plugin, held by `test/diocode.test.ts` and the repository's `health.test.ts`:

- **No accounts.** BaoCode copies the login and `config.toml` into the plugin's folder as the first session starts, and runs Codex there: without the user's threads and later settings, and with two copies of one login, which can sign each other out. Here `~/.codex` (or `CODEX_HOME`) stays the one in use. `src/accounts.ts` is kept as upstream has it, and not offered.
- **The user's own `remote` MCP server is not the app's.** Where `config.toml` has one, upstream gives the app's an alias (`remote_baocode`). Here the app also shows the user's as `codex:remote`, so that it is never approved as its own, and the agent is told the alias.
- **Goals are Codex's own** (`src/goal.ts`). A goal handed over by another agent stays paused until you choose Resume or send `/goal resume`. Codex clears any goal that was completed or cleared elsewhere. A final verification round can use additional tokens within the remaining budget.
- **Plan and Agent.** A follow-up sent after a mode or sandbox change runs in a new turn with the selected settings. Command requests marked for human review allow a single decision. An empty MCP form needs confirmation unless Codex identifies it as an approval for a matching tool call in the current turn and environment and full access is enabled.
- **`!command` only where the user alone writes.** Codex runs it outside the sandbox, without asking. In a bot's chat it is a message like any other.
- **The app says who approves, in every turn.** Codex keeps the reviewer to a thread, and takes `auto_review` by itself with some accounts: what is picked in the app holds, not `approvals_reviewer` in `config.toml`.
- **A stopped turn asks nothing more.** Its late approval requests are refused, not shown in the next turn.
- **Codex goes with what it started.** Closing a session, or a version check that hangs, ends the whole process group.
- **Conversations can be kept apart from the Codex app's** (`separateThreads`, `src/separate.ts`). The app lists every conversation in `~/.codex`, whoever started it. With the switch on, new ones run with `CODEX_HOME` at `codex-home` in the plugin's data folder, where `config.toml`, the login, `AGENTS.md`, hooks, rules, skills, plugins and magpie's list of models are links to the user's:
  - A conversation goes on where it is kept, whatever the switch says by then. Turned off again, those of the plugin's folder stay in the list.
  - Memories are each folder's own.
  - A relative path in `config.toml` is not found from there: write it in full.
  - Uninstalling the plugin together with its data deletes these conversations.
  - Windows allows the links only in Developer Mode.
- **A list of models changed in magpie is there with the next message.** Codex reads the file of `model_catalog_json` once, as it starts, and refuses a subagent on a model added since. Here a new Codex then takes the conversation up, unless a command still runs in its background: that waits.
- **Add-ons: what the user has switched on in the app for Codex too** (the setting `addons`, `src/addons.ts`; see the repository's README). Nothing is written into `CODEX_HOME`:
  - Hooks (RTK's) are given on the command line. Codex runs a hook only once it is trusted, so `hooks/list` is asked for the fingerprint of these, and `thread/start` and `thread/resume` say they are trusted, for that conversation. `--dangerously-bypass-hook-trust` would run every hook the user has not looked at as well. What is trusted by then is said again, as this takes the place of what the command line says of it.
  - Codex receives add-on instructions through its application context on new and resumed chats. Older CLIs get the instructions with the initial prompt and a one-time reminder for newly enabled add-ons when a chat resumes. For those CLIs, the plugin keeps fingerprints in its data folder to avoid repeating the reminder.
  - What the user's own Codex runs, by the same hook or as a plugin of that name, is left to it. One it has stopped, as it changed since it was trusted, does not count.
  - For SSH and WSL projects, Codex uses remote Bash. A compatible desktop can run [RTK](../rtk/README.md) on that host.
- **A Codex the plugin does not fit is told of** (`src/compat.ts`). Codex comes with the ChatGPT app and is updated with it, and a request it has dropped fails without saying why. With the first message to each version, what the chat needs is compared with what `codex app-server generate-json-schema` lists (0.1 s), and a line in the chat names the features that are out. Only names are compared: a request that is still there but does something else goes unnoticed. `BAOCODE_CODEX_TEST_BINARY=/path/to/codex bun test codex/test/diocode.test.ts` compares a Codex before its users get it.

## Verification

From this repository's root, with Bun 1.4.2 and the app's checkout in `../baocode`:

```sh
bun test --timeout 15000 codex health.test.ts smoke.test.ts catalog.test.ts
bun codex/test/live.ts --replay
bun codex/test/live.ts --codex /absolute/path/to/codex
```

The regular suite includes real subprocess pipes, scripted RPC responses and
HTTP relay tests requiring permission to listen on ephemeral loopback ports.
The opt-in live smoke test starts BaoCode's actual runner with a temporary
home and an unreachable local provider. It exercises startup, model discovery,
a real turn, retry and cancellation without using a personal account.
On POSIX, `--replay` uses a scripted app-server to check a complete successful
stream, UTF-8, usage deduplication and the final host event.
Pass `--plugin /absolute/path/to/unpacked/codex` to test a release directory.
A successful online model response, OAuth consent and remote hosts require
separate end-to-end checks.

## License

GPL-3.0-only. The icon is derived from `codex-color.svg` in
[@lobehub/icons-static-svg](https://github.com/lobehub/lobe-icons) (MIT license).
The outer white square was removed and the viewBox tightened. Codex and OpenAI
trademarks belong to OpenAI.
