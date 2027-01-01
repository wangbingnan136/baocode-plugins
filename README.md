# baocode-plugins

The plugins of the app, all of them: `catalog.json` lists every plugin the app's Plugins page offers, and each folder here is one plugin's. The agent kernels (Codex, Gemini CLI, Cursor, OpenCode, Kimi, …) were split out of the app's `kernels/plugins/`, so the app no longer ships them; each is a standalone package as described in BaoCode's `kernels/README.md`.

See the [AGY and Codex upgrade plan (中文)](docs/CLI内核升级方案.md) for command behavior, deployment requirements and verification steps.

[Gemini App](gemini-app/) uses the signed-in macOS desktop app. Install it from `github:wangbingnan136/baocode-plugins/gemini-app`. It has its own settings and session IDs and can coexist with [Gemini CLI](gemini/). Maintain its runtime, tests and manifest in this repository.

## How the app uses this repository

- **List**: on startup, and from the Plugins page's refresh button, the app downloads `catalog.json` from the `main` branch here, and each entry's icon from `<id>/`, and keeps the last copy for when it is offline. The sidebar's Plugins → Discover lists those entries; the page is the only place plugins are found and managed.
- **Install and update**: every agent kernel's `source` is `github:wangbingnan136/baocode-plugins/<id>`; the app downloads the `main` branch and takes that folder. The Update button on an installed plugin downloads it again.

So a change pushed to `main` reaches users without a new app release. Raise `version` in the plugin's `package.json` when you change it, so the new version shows.

## Plugin types

An entry of `catalog.json` says what it is with `type`; one without is a `kernel`.

| `type` | What it is | Where its code is | What the entry holds |
| --- | --- | --- | --- |
| `kernel` | An agent the app talks to | Its folder here, run by the app's Bun host | `source`, and what the list shows of it |
| `tool` | A command line the app keeps and adds to its Claude Code sessions, and to other agents' (RTK) | Its upstream's releases on GitHub | `tool`: all the app does with it |
| `addon` | A plugin of another agent's own (agy's agy-fast), loaded by that agent while it is on; or words several agents are told (Ponytail) | Its own repository on GitHub; the words are in the entry | `addon`: whose it is and where from, or the words and for whom |
| `feature` | A part of the app turned on and off as a whole (the scheduled tasks, the swarm) | The app: a released app cannot load new screens | Its name and description, shown in place of the app's own; `feature`: what of it changes without a new app |

A `tool` entry:

```json
{
  "id": "rtk",
  "type": "tool",
  "label": "RTK",
  "description": { "en": "…", "zh": "…" },
  "icon": { "svg": "./icon.svg" },
  "tool": {
    "binary": "rtk",
    "release": {
      "base": "https://github.com/rtk-ai/rtk/releases/latest/download",
      "checksums": "checksums.txt",
      "assets": { "darwin-arm64": "rtk-aarch64-apple-darwin.tar.gz" }
    },
    "hooks": { "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "rtk hook claude" }] }] },
    "instructions": "What the agent is told while the tool is kept."
  }
}
```

- `release.base` is a repository's releases on GitHub, over HTTPS; the app takes `<base>/<asset>` and checks it against `<base>/<checksums>` (as `sha256sum` prints them). `assets` is by `<os>-<arch>` (`darwin`, `linux`, `win`; `arm64`, `x64`), or `<os>-<arch>-<libc>` (`gnu`, `musl`) where the libc tells builds apart. The archive holds `binary` at its top, and `<binary> --version` prints the version last on its first line.
- `hooks` are Claude Code's, and each command runs `binary` itself (`rtk …`): the app refuses an entry whose hook runs anything else, so the catalog names no command of its own.
- `agents`: the same `hooks` for other agents, by the `id` of each one's plugin and with that agent's names for its tools (`{ "codex": { "PreToolUse": […] } }`). See "What an agent's plugin is given" below.
- A tool is off until the user turns it on.

An `addon` entry's `addon` object is one of two:

- `kernel` and `source`: a plugin of the agent of that `id`, from `https://github.com/<owner>/<repo>`. The entry's `id` is the name in the plugin's own manifest. `installed` says where the agent's plugin keeps its `package.json`, from the app's data folder: that is the version here.
- `agents` and `instructions`: words each of those agents is told, `claude-code` or a kernel's `id`. Claude Code is told by the app, but for a user whose own Claude Code runs a plugin of that `id` already.

It is off until the user turns it on. A DioCode that does not know the type does not list it.

**A newer version** (DioCode after 0.11.0). While an add-on is on, the app compares the version here with the `package.json` of its repository, as it does for the plugins themselves, and offers the newer one on its card and page. A plugin of an agent's own is updated by that agent's plugin, asked with the action `updateAddon:<id>`. Words with a `source` and their own `version` are taken from that repository's release (the tag `v<version>`): each command that names a `file` there gets its text, without the front matter, and the entry's `note` under it. One without a `file` stays the catalog's, and so does all where a file cannot be had. The catalog's own words are used again once its `version` is as new. A tool takes up each release by itself; its page can look at once.

**What an agent's plugin is given.** The app keeps what is on for an agent in its plugin's setting `addons`, by the entry's `id`, and the plugin does the rest:

```json
{
  "agy-fast": "https://github.com/INK-Q/agy-fast",
  "rtk": { "path": "/…/tools/rtk/bin", "hooks": { "PreToolUse": ["…"] }, "instructions": "…" },
  "ponytail": { "instructions": "…" }
}
```

Antigravity's and Codex's plugins read it (each one's README, "In DioCode"); others do not know it. Remote projects use the desktop's remote tools. A tool with `remote` set to `rewrite` can also use an existing host installation, as described in [RTK](rtk/README.md).

An add-on can also provide `mode` and `commands`. The desktop lists these skills for the declared agents and sends a command's `body` only on invocation. The main command has the add-on's id, and the other names start with that id and a hyphen. An optional `include` names one additional skill to provide with that command. The mode lists the levels, default, stop phrases and optional project map. Older apps use `instructions` alone. See [Ponytail](ponytail/README.md).

A `feature` entry may have a `feature` object, whose keys are that feature's own. The swarm's (DioCode's `lib/swarm/swarm_policy.dart` reads it):

- `api`: the engine the rest is written for, `5`. The coordinator proposes an initial roster for user confirmation. An app with another one ignores the whole object and keeps its own.
- Workers can use any model in the session’s model picker. Users can change their choices before launch and while workers run.
- `workerTools` lists the built-in tools available to a worker. Workers inherit enabled user MCP servers with the host's approval and disable rules. They delegate via `swarm add` so helpers stay on the board.
- When `swarm_monitor` or `swarm_narrator` is available, the host includes that role in the initial roster. Users can also enable the built-in roles on the confirmation card. These are extra model sessions.
- `coordinator`, `worker`: the text of the `/swarm` command and of a worker's system prompt, one string a line. `{name}`, `{boss}` and `{copy}` are filled in by the app.

What is missing or malformed stays as the app has it. A change here reaches conversations started afterwards; keep the app's own copy in step, as that is what an offline app uses.

Rules for every entry that is not a `kernel`:

- **No `source`.** DioCode 0.2.0 knows kernels alone and lists every entry with a `source` as an agent to install; it skips one without.
- A `feature`'s `id` is the id the app registers the feature under (`schedule`); an app that has no such feature shows nothing for it.

`bun test catalog.test.ts` checks all of this.

## Adding a plugin

An agent kernel:

1. Add a folder `<id>/` with its `package.json` (the `baocode` manifest), `src/`, and `icon.svg` (optionally `icon-dark.svg`).
2. Add an entry to `catalog.json` with `"source": "github:wangbingnan136/baocode-plugins/<id>"`.

A tool: add its entry to `catalog.json` as above, and a folder `<id>/` with its `icon.svg`. Nothing changes in the app.

An add-on: add its entry, and a folder `<id>/` with its icon. Nothing changes in the app.

A feature: its code goes in the app and is released with it; add its entry here so that the catalog has its name and description.

## Developing

Tests need the BaoCode checkout next to this folder (`../baocode`): the plugins import `@baocode/kernel-sdk` and `@baocode/kernel-acp` from there (see `tsconfig.json`), and the Antigravity tests compare against the app's Dart model. Use Bun 1.4.2, the app's; some tests fail on older ones.

```sh
bun test
```

`smoke.test.ts` checks each agent kernel against the app as released, `../baocode/assets/kernel_host`: it starts through the runner, and imports nothing its `sdk.js` and `acp.js` lack. Every installed app takes `main`, so a change here must keep working on apps without the newest host: read what a new host sends only when it is there. A plugin that cannot do without it says so with `minAppVersion` in its `baocode` manifest: DioCode 0.6.0 and later refuse it on an older app and keep the version installed. 0.5.0 and earlier do not know the field, and an update there breaks the plugin. CI runs all of it against diocode's `main` on every push.

## Taking upstream's plugin changes

The plugin folders keep their history from `kernels/plugins/` in baocode-dev/baocode. Upstream's changes are taken up to 2.0.15 (`845971ee`), where it dropped every plugin but Antigravity and Codex (`9bdd1e06`): a merge or a `git subtree split` of its `main` would delete the others here. Those two are taken since, Codex up to `6448d879` (its 0.2.10) and Antigravity up to `6a56f03b` (its 0.1.6 and twelve fixes after it).

We reviewed both plugins through [BaoCode v2.0.22](https://github.com/baocode-dev/baocode/releases/tag/v2.0.22) (`3042b49e`). The commits above remain the bases for whole-folder comparisons. The following fixes were adapted separately for DioCode.

| Upstream change | What we use |
| --- | --- |
| `10f9f5a0`, `c4cf8c98` | Antigravity matches shortened commands, waits for a data directory and skips quota probes for an empty account list. |
| `e8cc76a5` | Codex checks human and MCP approvals, serializes RPC writes, masks credentials in diagnostics and closes extracted executables before launch. |
| `11202d3c`, `63ed67f1` | Both kernels clean up child processes and apply the selected mode when a conversation resumes or leaves Plan. |

DioCode keeps the user's Codex home and its own scheduler. The released host supplies an older SDK, so process cleanup stays inside each independently installed plugin.

To review a later release, set `tag` to its published tag and compare the files in a temporary directory.

```sh
tag=v2.0.22
git -C ../baocode fetch upstream "refs/tags/$tag:refs/tags/$tag"
git -C ../baocode log --oneline "3042b49e..$tag" -- kernels/plugins
review=$(mktemp -d)
git -C ../baocode archive "$tag" kernels/plugins | tar -x -C "$review" --strip-components=2
git diff --no-index antigravity "$review/antigravity"
git diff --no-index codex "$review/codex"
```

For a full import, commit the released folder separately, then restore the changes under "In DioCode" in each plugin README. Use `git merge-file` with the previous full import as the base. Run the plugin tests, `health.test.ts` and `smoke.test.ts`, bump the affected plugin versions and record the new base or individual fixes above.

Upstream's `kernels/catalog.json` is not part of that; copy new entries into `catalog.json` by hand, with the `source` above.

## License

GPL-3.0-only, as BaoCode.
