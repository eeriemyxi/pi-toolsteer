# Changelog

## [0.3.0]

- Rules stand down where the shell does something the suggested tool cannot: `grep -c`/`-o`/`-v`/`--type`, output piped into `sort`/`cut`/`wc`/`jq`/`awk`, `head -c` byte ranges, `find -printf`/`-prune`/`-exec`, and a `sed -n` range that is column-cut or batched with `echo` labels. User rules can do the same with a new `skipPattern` field.
- A tool is named once per command, so `find . -name x` no longer reports `find` twice from `find-files` and `find-any`.
- Notes are budgeted per rule per session: the first carries the usage hint, the next two name the rule only, and after `maxNotesPerRule` (default 3) the rule goes quiet. Hits still count, and `/toolsteer status` shows how many notes were skipped.
- UI notifications fire once per rule per session; `notifyEachCall` restores one per flagged call.
- The system prompt nudge is one line per tool (6 bullets instead of 15) and answers the `rg -n` search habit a bash tool description may suggest.
- A hint is attached once per tool per session, not once per rule, so `read-file` and `sed-read` do not both repeat it.
- On a replay of 494 recorded shell commands this cuts emitted notes by 64% and note text from about 13k tokens to about 2.2k, while keeping the first correction for every rule.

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
