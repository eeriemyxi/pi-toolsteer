# Changelog

## [0.1.2]

- Replace em dashes in the README and in correction text with plain hyphens.
- Add `AGENTS.md` with commit and release rules.

## [0.1.0]

- First published release, as `pi-toolsteer` (renamed from `pi-tool-discipline`).
- `steer` mode is the default: flagged commands run and the correction is appended to their output.
- `warn` and `block` modes, plus `/toolsteer on|off|toggle|mode|rules|reload|test <command>`.
- Config in `~/.pi/agent/toolsteer.json` and, when trusted, `.pi/toolsteer.json`.
