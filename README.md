# baocode-plugins

The plugins of the app, all of them: `catalog.json` lists every plugin the app's Plugins page offers, and each folder here is one plugin's. The agent kernels (Codex, Gemini CLI, Cursor, OpenCode, Kimi, …) were split out of the app's `kernels/plugins/`, so the app no longer ships them; each is a standalone package as described in BaoCode's `kernels/README.md`.

## How the app uses this repository

- **List**: on startup, and from the Plugins page's refresh button, the app downloads `catalog.json` from the `main` branch here, and each entry's icon from `<id>/`, and keeps the last copy for when it is offline. The sidebar's Plugins → Discover lists those entries; the page is the only place plugins are found and managed.
- **Install and update**: every agent kernel's `source` is `github:wangbingnan136/baocode-plugins/<id>`; the app downloads the `main` branch and takes that folder. The Update button on an installed plugin downloads it again.

So a change pushed to `main` reaches users without a new app release. Raise `version` in the plugin's `package.json` when you change it, so the new version shows.

## Plugin types

An entry of `catalog.json` says what it is with `type`; one without is a `kernel`.

| `type` | What it is | Where its code is | What the entry holds |
| --- | --- | --- | --- |
| `kernel` | An agent the app talks to | Its folder here, run by the app's Bun host | `source`, and what the list shows of it |
| `tool` | A command line the app keeps and adds to its Claude Code sessions (RTK) | Its upstream's releases on GitHub | `tool`: all the app does with it |
| `addon` | A plugin of another agent's own (agy's agy-fast), loaded by that agent while it is on | Its own repository on GitHub | `addon`: whose it is and where from |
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
- A tool is off until the user turns it on.

An `addon` entry's `addon` object has two keys:

- `kernel`: the `id` of the agent that loads it. The app gives that agent's plugin the add-ons that are on as its setting `addons` (`{ "<id>": "<source>" }`), and all else is the plugin's: only Antigravity's does it so far (`antigravity/README.md`, "In DioCode").
- `source`: its repository, `https://github.com/<owner>/<repo>`. The entry's `id` is the name in the plugin's own manifest.

It is off until the user turns it on. A DioCode that does not know the type does not list it.

A `feature` entry may have a `feature` object, whose keys are that feature's own. The swarm's (DioCode's `lib/swarm/swarm_policy.dart` reads it):

- `api`: the engine the rest is written for, `3`. The coordinator proposes an initial roster for user confirmation. An app with another one ignores the whole object and keeps its own.
- `denyModels`: words in the names of models no worker may be on. A routing group is refused when a model it picks from is.
- `workerTools`: the built-in tools a worker has.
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

An add-on: add its entry, and a folder `<id>/` with its `icon.svg`. Nothing changes in the app.

A feature: its code goes in the app and is released with it; add its entry here so that the catalog has its name and description.

## Developing

Tests need the BaoCode checkout next to this folder (`../baocode`): the plugins import `@baocode/kernel-sdk` and `@baocode/kernel-acp` from there (see `tsconfig.json`), and the Antigravity tests compare against the app's Dart model. Use Bun 1.4.2, the app's; some tests fail on older ones.

```sh
bun test
```

`smoke.test.ts` checks each agent kernel against the app as released, `../baocode/assets/kernel_host`: it starts through the runner, and imports nothing its `sdk.js` and `acp.js` lack. Every installed app takes `main`, so a change here must keep working on apps without the newest host: read what a new host sends only when it is there. A plugin that cannot do without it says so with `minAppVersion` in its `baocode` manifest: DioCode 0.6.0 and later refuse it on an older app and keep the version installed. 0.5.0 and earlier do not know the field, and an update there breaks the plugin. CI runs all of it against diocode's `main` on every push.

## Taking upstream's plugin changes

The plugin folders keep their history from `kernels/plugins/` in baocode-dev/baocode. Upstream's changes are taken up to 2.0.15 (`845971ee`), where it dropped every plugin but Antigravity and Codex (`9bdd1e06`): a merge or a `git subtree split` of its `main` would delete the others here. Those two are taken since, Codex up to `6448d879` (its 0.2.10) and Antigravity up to `6a56f03b` (its 0.1.6 and twelve fixes after it).

Both are upstream's own files with a few changes on them. Take a new version whole, as a commit of its own:

```sh
# in ../baocode
git fetch upstream
git log --oneline 6a56f03b..upstream/main -- kernels/plugins/antigravity
# here
rm -r antigravity
git -C ../baocode archive upstream/main kernels/plugins/antigravity | tar -x --strip-components=2
```

Then put DioCode's changes back, listed in each readme under "In DioCode": `git merge-file` with the version taken before as the base does most of it, and the plugin's tests with `health.test.ts` say what is missing. Raise the plugin's version, and the commits above to the last one taken.

Upstream's `kernels/catalog.json` is not part of that; copy new entries into `catalog.json` by hand, with the `source` above.

## License

GPL-3.0-only, as BaoCode.
