# Ponytail

DioCode uses the seven portable skills from [Ponytail 5.4.0](https://github.com/DietrichGebert/ponytail/tree/v5.4.0), under the [MIT license](LICENSE). The logo is upstream's `assets/codex-icon.png`.

Turn on Ponytail in Plugins and open a new Claude Code, Codex or Antigravity conversation. The desktop supplies the commands both locally and over SSH or WSL. The skills need no extra installation.

| Command | Effect |
| --- | --- |
| `/ponytail [lite\|full\|ultra\|off]` | Set the level for this conversation. With no argument, report it or turn it back on. |
| `/ponytail default <level>` | Save the default for new DioCode conversations. Starts at `full`. |
| `/ponytail-review [target]` | Review a change, branch or PR. |
| `/ponytail-audit [scope]` | Audit the project or a folder. |
| `/ponytail-debt [marker]` | List deferred work. |
| `/ponytail-gain` | Show upstream benchmark results. |
| `/ponytail-task-to-pr [task]` | Plan a reviewed PR. Requires confirmation before publishing, GitHub access and a reviewer. Never merges. |
| `/ponytail-help` | List commands and levels. |

`stop ponytail` and `normal mode` turn the mode off for this conversation. One-shot commands keep the level. Existing native commands take precedence. DioCode stores its default in its own settings. Personal plugin files are left alone.

The desktop builds a short index of declarations from Git-tracked source at the start of a project conversation, when Git is available. It skips unavailable or slow indexes. Delegation instructions ask workers to follow the current mode. Native hook execution, the interactive Claude Code band, its ledger import and terminal status line belong to the upstream plugin. DioCode's background sessions have no terminal prompt for these.

## Updating the catalog

When upstream releases a version, users can take it from Ponytail's page in the app before the catalog has it: each command's `file` there, with its `note` below. `note` is what DioCode adds, and is not in `body` in the same words. After putting a new version into the catalog, raise `version`.

The `commands` bodies come from upstream's `skills/*/SKILL.md` without front matter. Help covers DioCode's settings. Review and audit follow the user's language. The PR workflow includes the review text so it works without a local skills folder. Keep the explicit confirmation step. Older desktops still read `addon.instructions`, the compact rules from upstream's `AGENTS.md`.
