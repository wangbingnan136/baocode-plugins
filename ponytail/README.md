# Ponytail

[DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) (MIT): has an agent write the least code that fully does the job. This folder holds only its logo, `icon.png`, from its `assets/codex-icon.png`.

Its entry in `../catalog.json` is an `addon` of words for several agents: `addon.instructions` is upstream's `AGENTS.md` (v5.4.0) without its last line, which is about the ponytail repository itself. The app tells Claude Code; Codex and Antigravity are told by their plugins. Whoever has Ponytail in their own Claude Code or Codex is not told twice.

Only the rules, always at the level "full". Its commands (`/ponytail-review` and the others) are skills: an agent has them where the user installed them.

To follow a new version, copy its `AGENTS.md` into the entry again.
