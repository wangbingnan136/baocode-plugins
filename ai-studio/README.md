# AI Studio (`@baocode/kernel-ai-studio`)

DioCode runs AI Studio and Antigravity as independently installable plugins. They share the same agy conversation engine, including long inputs, interactive questions, approvals, edit tracking, goals, subagents, Swarm, orchestration, context accounting and MCP.

AIStudio2API is an unofficial bridge. Using a Google web session can put that account at risk of service restrictions. Its sign-in, proxies, usage and cooldowns belong to the AI Studio backend. It can share its account pool with magpie-gemini-web. The plugin never imports an Antigravity login.

## Setup

1. Ensure `agy` is installed (auto-detected from `~/.local/bin/agy`, `PATH`, or DioCode's Antigravity CLI, or set **agy CLI path** in plugin settings).
2. Open **Plugins → AI Studio** in DioCode:
   - If you already use `magpie-gemini-web`, existing accounts in `~/.local/share/magpie-ai-studio` are reused automatically.
   - Otherwise click **Install AIStudio2API**, then click **Open Account Admin** or **Paste Cookie Sign-In** to import a Google account.
3. Switch to **AI Studio** in the model picker to start coding.

Alternatively set **Existing AIStudio2API URL** and **External AIStudio2API Key**. A compatible server must expose the native Gemini models and generation endpoints. Account management remains on that server. Never put credentials in a URL.

## What to expect

- A model and thinking level must be available together. agy must confirm the selection before the prompt goes out. Use **Refresh** after account changes. Showing every CLI model only affects discovery.
- The Orchestrator defaults to Neon XHigh for planning and Neon High for execution. The available pairs depend on both catalogs. The context choices are compaction thresholds and cannot increase a provider limit.
- Process prewarming is on by default. Idle prompts use quota and are off by default. If Flash Lite is missing, the plugin keeps an existing title or uses a short first line locally. On CLI builds without a local service, agy may still attempt native title generation.
- Local conversations retain the existing `agy-gemini` folder under the plugin data directory. Remote-only projects have separate local agy settings with local file and command access disabled. The remote MCP handles workspace operations.
- Current DioCode versions with shared repository add-on support can enable agy-fast for both plugins. RTK and Ponytail use the existing catalog switches. Native branching requires the host to retain forkable checkpoints. Older hosts can still hand off conversation history.
- A backend address, credential or executable change retires old connections. Reopen the conversation if prompted. A refused model switch blocks the next prompt until a compatible pair is selected.
- During a task, model changes apply on the next turn. Manual backend stops, restarts and updates respect active requests from other local plugin hosts using the same managed data directory.
- After compaction AI Studio retains the first user instruction and as many recent excerpts as fit under 8 KB. If the summary omits them, they accompany the next ordinary message once. A long instruction may retain only its head and tail. These excerpts travel with the saved conversation. Use a fresh conversation to start over.
- A quota, output, request-count or refusal stop can leave partial work on disk. Verify the result before continuing. A crashed task is never automatically resubmitted. Recovery uses the native record when it confirms the exact prompt and a completed tool action.

## Development and verification

Run from the plugins repository beside the DioCode checkout. The maintained engine entry is `antigravity/src/engine.ts`. Only a generated engine bundle is loaded from `ai-studio/vendor` at runtime. The type declaration refers to the source at development time. Regenerate with `npm run pack:agy` after shared source changes. The package check detects stale source or bundle digests and launches a standalone copy through the released host.

- `npm run check:studio` checks the package, backend, catalog, and host integration.
- `BAOCODE_AGY_TEST_BINARY="$(command -v agy)" npm run check:agy` includes the real CLI regressions against local fixtures.
- `npm run test:studio` exercises the real CLI with a loopback model service. Run separately with `-- --advanced`, `-- --stress`, `-- --workers`, `-- --remote`, `-- --cold`, or `-- --bench`. For `-- --addons`, set `AGY_FAST_TEST_DIR` to the installed add-on directory and `RTK_TEST_BIN` to the RTK executable.
- A manual live comparison spends real quota. It requires explicit `AGY_TEST_BINARY`, `AGY_TEST_LOGIN_DIR` and `STUDIO_TEST_DIR` paths and the `--live` flag. The test uses disposable projects, an isolated temporary copy of the official login, and the existing loopback AI Studio service. It never saves credentials or model responses to the repository. The results describe the supplied fixtures only.
- `npm run test:studio -- --long-run` compares five compactions and four process restarts with direct agy on a loopback fixture. Add `--lossy` to remove corrections from the simulated summaries and check whether they survive on the next wire request. Add `--many` for 50 additional short corrections. This measures transport fidelity. `npm run test:studio -- --crash` kills only the fixture process after one successful edit.
- `npm run compare:neon -- --live --long` checks Neon XHigh against direct agy using synthetic inventory data, a rule change, compaction, a fresh process and 23 scored fields. The local grader checks exact JSON including order and excludes all tool calls.

## Attribution

- Backend management modules under `vendor/magpie-studio/` and `icon.svg` are adapted from `magpie-gemini-web` (MIT License).
