# baocode-plugins

The agent kernel plugins for BaoCode (Codex, Gemini CLI, Cursor, OpenCode, Kimi, …), split out of the app's `kernels/plugins/` so the app no longer ships them. Each folder is one plugin, a standalone package as described in BaoCode's `kernels/README.md`.

## How the app uses this repository

- **List**: on startup the app downloads `catalog.json` from the `main` branch here, and each entry's icon from `<id>/`, and keeps the last copy for when it is offline. Customize → Plugins → Discover lists those entries.
- **Install and update**: every entry's `source` is `github:wangbingnan136/baocode-plugins/<id>`; the app downloads the `main` branch and takes that folder. The Update button on an installed plugin downloads it again.

So a change pushed to `main` reaches users without a new app release. Raise `version` in the plugin's `package.json` when you change it, so the new version shows.

## Adding a plugin

1. Add a folder `<id>/` with its `package.json` (the `baocode` manifest), `src/`, and `icon.svg` (optionally `icon-dark.svg`).
2. Add an entry to `catalog.json` with `"source": "github:wangbingnan136/baocode-plugins/<id>"`.

## Developing

Tests need the BaoCode checkout next to this folder (`../baocode`): the plugins import `@baocode/kernel-sdk` and `@baocode/kernel-acp` from there (see `tsconfig.json`), and the Antigravity tests compare against the app's Dart model.

```sh
bun test
```

## Taking upstream's plugin changes

The plugin folders keep their history from `kernels/plugins/` in baocode-dev/baocode, so upstream's later changes merge in:

```sh
# in ../baocode
git fetch upstream
git subtree split --prefix=kernels/plugins upstream/main -b upstream-plugins
# here
git pull ../baocode upstream-plugins
```

Upstream's `kernels/catalog.json` is not part of that; copy new entries into `catalog.json` by hand, with the `source` above.

## License

GPL-3.0-only, as BaoCode.
