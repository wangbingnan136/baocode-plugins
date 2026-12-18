# RTK

[RTK](https://github.com/rtk-ai/rtk) condenses what commands print before an agent reads it. This folder holds only its icon: RTK is a `tool` entry of `../catalog.json`, and everything the app does with it is written there (see "Plugin types" in the repository's README).

Turned on in the app's Plugins page, the app:

- downloads the release named under `tool.release` for the machine's platform, checks it against the release's `checksums.txt`, keeps it in its data folder, and looks for a new release once a day;
- puts that folder first on the `PATH` of each Claude Code session started on the machine, adds `tool.hooks` to the session's hooks, and tells the agent `tool.instructions`.

The user's own RTK, if they have one set up, is not touched.

## Changing it

Edit the `rtk` entry of `catalog.json`. A session started after the app next downloads the catalog (at its start, or from the Plugins page's refresh button) gets the change; no new app release is needed.

- A new platform upstream builds for: add it to `tool.release.assets`.
- Upstream words its note for the agent anew (`rtk init` writes it as `RTK.md`): copy it into `tool.instructions`.
