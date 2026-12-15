# Changelog

## [0.2.0]

- Correct the tool and parameter names in every string the model reads: the `find-files` message and the `grep`/`find`/`ls` hints no longer name `glob`, `include` or `ignore`, none of which this Pi build has.
- `interp-script-write` now carries its own message per outcome, so a script that only shells out is corrected towards `bash` with `bash`'s wording instead of `edit`'s.
- Watch the `powershell` tool as well; `tools` defaults to `["bash", "powershell"]`.
- New rules: `sed-read` (`sed -n`), `find-any` (a plain `find`/`fd`/`locate`), `write-tee` (`... | tee file`), `tree`, `read-file-ext` (`bat`/`nl`/`tac`) and `read-image` (image viewers).
- Every shell tool a rule can name has a usage hint, so a detector finding is never reported without one.
- `/toolsteer reload`, `on` and `mode` activate the tools the enabled rules point at, so a newly added rule for an inactive tool fires without a restart.
- `warn` mode notifications say "warned" instead of "steered", and the system prompt nudge falls back to the tool's hint when a message cannot open with the tool name.
- `toolsteer.json` is written to a temporary file and renamed, so a crash cannot leave a truncated config behind.

## [0.1.2]

- Replace em dashes in the README and in correction text with plain hyphens.
- Add `AGENTS.md` with commit and release rules.

## [0.1.0]

- First published release, as `pi-toolsteer` (renamed from `pi-tool-discipline`).
- `steer` mode is the default: flagged commands run and the correction is appended to their output.
- `warn` and `block` modes, plus `/toolsteer on|off|toggle|mode|rules|reload|test <command>`.
- Config in `~/.pi/agent/toolsteer.json` and, when trusted, `.pi/toolsteer.json`.
