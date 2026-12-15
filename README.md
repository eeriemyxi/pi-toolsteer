# pi-toolsteer

A Pi extension that watches the model's shell calls and corrects the ones a built-in tool already does better. It is a port of [Oh My Pi's bash interceptor](https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/tools/bash-interceptor.ts), reworked to steer rather than gate by default.

![steer mode annotates a bash cat call, block mode refuses a sed -i edit, and /toolsteer test previews the matcher](assets/demo.gif)

Pi gives its model dedicated tools for reading files, searching, globbing, listing and editing, plus a general-purpose `bash`. Models still reach for `cat`, `grep`, `sed -i`, `echo > file`, or a `python3` heredoc that rewrites files. `pi-toolsteer` inspects each shell command before it runs, matches it against a rule set, and points at the tool that should have been called. In `block` mode it refuses the call.

Nothing is refused by default. With mode `steer`, a flagged command runs as usual and the correction is appended to the output the model reads next:

```text
bash → cat package.json
        ⎿  {"name":"demo"}

           [pi-toolsteer] This ran, but the `read` tool does this job better
           (rule read-file). Use it next time.
           `read` takes `path` plus optional `offset`/`limit`; call it once per file
           (parallel calls are fine).
```

A compound command gets one note listing each tool it should have used:

```text
[pi-toolsteer] This ran, but 2 built-in tools do these jobs better - use them next time:
- `read` (rule read-file): cat main.ts
- `edit` (rule edit-sed): sed -i 's/a/b/' main.ts
`read` takes `path` plus optional `offset`/`limit`; call it once per file (parallel calls are fine).
`edit` takes `path` and `edits: [{ oldText, newText }]` - several disjoint edits in one call, each `oldText` an exact, unique match.
```

## Modes

| Mode | Command runs | Model sees the correction | You see a notification |
|---|---|---|---|
| `steer` (default) | yes | yes, appended to the tool output | yes |
| `warn` | yes | no | yes |
| `block` | no | yes, as the tool error | yes |

In `steer` mode a rule corrects at most `maxNotesPerRule` commands per session (default 3), and only the first note carries the usage hint: after that the correction is one line, then silent. A repeated correction costs context without changing the next call.

A refusal in `block` mode:

```text
Blocked by pi-toolsteer [read-file] Use the `read` tool instead of cat/head/tail. It returns line-numbered content, paginates large files, and renders images.

`read` takes `path` plus optional `offset`/`limit`; call it once per file (parallel calls are fine).

Instead of: cat package.json
```

## Install

As a Pi package - the source is recorded in `~/.pi/agent/settings.json`, fetched on start, and reconciled on `/reload`:

```bash
pi install npm:pi-toolsteer
```

Or from git, to follow `main` instead of published releases:

```bash
pi install git:github.com/eeriemyxi/pi-toolsteer
```

Then update with `pi update --extensions` and remove with `pi remove npm:pi-toolsteer`.

Try it for one run without touching your settings (append `@<version-or-tag>` to pin a ref):

```bash
pi -e npm:pi-toolsteer
```

Or clone it into Pi's global extensions folder, the better choice if you want to edit rules locally - it loads as a plain extension and `/reload` picks up your changes:

```bash
mkdir -p ~/.pi/agent/extensions
git clone https://github.com/eeriemyxi/pi-toolsteer ~/.pi/agent/extensions/pi-toolsteer
```

`package.json` declares `pi.extensions: ["./src/index.ts"]`, so the whole folder loads as one extension either way. There are no runtime dependencies, and discovery is one level deep, so only the manifest-declared entry is picked up - the modules under `src/` are loaded through it.

## Built-in rules

Rules are evaluated in order. A command can match several rules; the first four matches are reported, and a tool is named once even when two rules agree.

| Rule | Catches | Suggested tool |
|---|---|---|
| `interp-script-write` | `python3 - <<EOF`, `node -e`, `ruby -e` and similar inline scripts that write, delete, move or shell out to edit files | `edit`, or `bash` when the script only runs shell commands |
| `find-rg-files` | `rg --files`, `rg --files-with-matches`, `rg -l` | `find` |
| `read-file` | `cat`, `head`, `tail`, `less`, `more` | `read` |
| `search-text` | `grep`, `rg`, `ag`, `ack` | `grep` |
| `find-files` | `find`/`fd`/`locate` with `-name`, `-type` and similar | `find` |
| `edit-sed` | `sed -i`, `sed --in-place` | `edit` |
| `edit-perl` | `perl -i`, including combined flag clusters | `edit` |
| `edit-awk` | `awk -i inplace` | `edit` |
| `write-redirect` | `echo`/`printf`/`cat <<` writing into a file, excluding `/dev/null`, `/dev/stdout` and friends | `write` |
| `list-directory` | a bare `ls`, only when the whole command is just the listing | `ls` |
| `tree` | `tree`, only when the whole command is just the listing | `ls` |
| `read-file-ext` | `bat`, `batcat`, `nl`, `tac` | `read` |
| `read-image` | `open`, `xdg-open`, `feh`, `chafa`, `imgcat` and similar on an image file | `read` |
| `sed-read` | a range read: `sed -n`, `sed --quiet`, `sed --silent` | `read` |
| `find-any` | a plain `find`, `fd` or `locate`, after the `-name`/`-type` search above | `find` |
| `write-tee` | `... \| tee file`, excluding `tee /dev/null` and a bare `... \| tee` | `write` |

`/toolsteer rules` lists the ids with their target tools.

### How commands are matched

- Wrapper prefixes (`cd x &&`, `sudo`, `FOO=1 env`) are stripped before matching, so `cd src && cat index.ts` is still flagged.
- Each independent segment of a compound command is tested, so `sed -i … && cat …` breaks two rules.
- A stage fed by a pipe or heredoc is skipped: `… | grep x` has no file-tool equivalent.
- Heredoc bodies are masked instead of scanned as shell code, so commands after a heredoc stay visible.
- A bare `ls` is only flagged when nothing else is on the line: `ls | wc -l` needs the shell.
- A rule stands down when the shell does something the suggested tool cannot: `grep -c`/`-o`/`-v`/`--type`, output piped into `sort`/`cut`/`wc`/`jq`/`awk`, `head -c` byte ranges, `find -printf`/`-prune`/`-exec`, and a `sed` range that is column-cut or batched with `echo` labels. A rule can add its own guard with `skipPattern`.
- A tool is named once per command: `find . -name x` breaks the `find-files` and `find-any` rules but produces one correction.
- A rule is taught, not nagged: the first note carries the usage hint, the next two name the rule only, and after `maxNotesPerRule` (default 3) the rule goes quiet for the rest of the session. The hits still count and `/toolsteer status` shows how many notes were skipped.
- The UI notification fires once per rule per session; set `notifyEachCall` for one per flagged call. A refusal in `block` mode always notifies.
- A rule whose suggested tool is not active never fires. At session start, and again on `/toolsteer reload`, the extension activates the missing tools (by default `grep`, `find`, `ls`) and notifies you when it does.
- Read-only inline scripts pass: `python3 -m pytest`, `python3 script.py`, `node build.mjs`, `python3 -c "print(open('a').read())"`.

## When a script is the right tool

A static `edit` call is not always cheaper. A bulk rename, a conditional transform, or a regex sweep across forty files is better as a script, so corrections for rewrite rules end with the two ways to do that deliberately:

> A script does beat these tools for bulk, conditional or regex-shaped work across many files: put it in a file with `write` and run that file (a script file is never flagged), or lead an inline command with `# td-allow: why`.

1. **A script in a file.** `write` the script, then run `python3 tools/fix.py` or `node scripts/rename.mjs`. Only inline `-c`/`-e`/heredoc code is flagged, so a script file never is.
2. **The allow marker.** For a one-line inline script you deliberately prefer:

   ```bash
   # td-allow: 40 migration files, conditional on the import header
   python3 - <<'EOF'
   …
   EOF
   ```

The same policy is added to the system prompt (`systemPromptNudge` with `vetoHint`), so the model knows both paths before it acts.

## Escape hatch

A command whose first non-empty line starts with the allow marker is let through, and that line is removed before the command runs:

```bash
# td-allow: generated lockfile, the diff would be noise
sed -i 's/x/y/' generated/lockfile.ts
```

Everything after the marker is treated as the reason and shown in the UI and in `/toolsteer status`. `# td-allow: reason`, `# td-allow reason` and a bare `# td-allow` all parse; the bare form is reported as "no reason given". A longer comment such as `# td-allow-me` is not the marker. Set `"allowMarker": null` to remove the hatch; the advice text then stops mentioning it.

## Configuration

Two optional JSON files, every field optional:

- global: `$PI_CODING_AGENT_DIR/toolsteer.json` (default `~/.pi/agent/toolsteer.json`)
- project: `<cwd>/.pi/toolsteer.json`, read only when the project is trusted

Arrays (`disableRules`, `allowPatterns`, user `rules`) merge, global first. Scalars are overridden by the project file.

If you used this extension under its old name, move `tool-discipline.json` to `toolsteer.json`; the old file is no longer read.

```json
{
  "mode": "block",
  "disableRules": ["list-directory"],
  "allowPatterns": ["^make\\b", "^just\\b"],
  "allowMarker": "# td-allow",
  "rules": [
    {
      "id": "no-pip-install",
      "tool": "bash",
      "pattern": "^\\s*pip3?\\s+install",
      "message": "Prefer the project's package manager, or ask before installing."
    }
  ]
}
```

A rule only fires while its tool is active, so a rule for a tool an optional package provides is opt-in. With [pi-web-access](https://github.com/eeriemyxi/pi-web-access) installed and `fetch_content` enabled, this one sends page reads to it instead of `curl`/`wget`:

```json
{
  "id": "fetch-url",
  "tool": "fetch_content",
  "pattern": "^\\s*(?:curl|wget)\\s+(?![^\\n]*(?:-X|--request|-d|--data|-F|--form))[^\\n]*https?://",
  "message": "Use the `fetch_content` tool instead of curl/wget to read a page."
}
```

It is not on by default: `curl` against a localhost API is legitimate, and the lookaheads only skip obvious request-building flags, not every case.

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch; `/toolsteer off` persists it |
| `mode` | `"steer"` | `steer`, `warn` or `block` |
| `tools` | `["bash", "powershell"]` | Tool names whose `command` input is inspected; add your own shell tool here |
| `disableRules` | `[]` | Built-in rule ids to switch off |
| `rules` | `[]` | Extra rules, evaluated before the built-in ones |
| `allowPatterns` | `[]` | Regexes that let a matching command through untouched |
| `allowMarker` | `"# td-allow"` | Escape-hatch prefix; `null` disables it |
| `notify` | `true` | UI notification when a rule first fires in a session |
| `notifyEachCall` | `false` | Notify on every flagged call instead, not once per rule |
| `maxNotesPerRule` | `3` | Notes a rule may add per session before it goes quiet; `0` is unlimited |
| `notifyBypass` | `true` | UI notification when the marker is used, showing the reason |
| `vetoHint` | `true` | Add the "a script may be better" advice to rewrite corrections |
| `statusLine` | `true` | `🛡 N` flagged-call counter in the footer |
| `systemPromptNudge` | `true` | Append one line per tool plus the script policy to the system prompt |
| `ensureSuggestedTools` | `true` | Activate missing tools that enabled rules point at |

A user rule needs `tool`, `message` and either `pattern` (plus optional `flags`) or `"detector": "interpreter-write"`. An optional `skipPattern` switches the rule off when it matches the whole command, for shell shapes the tool cannot replace. Unknown keys, invalid regexes and incomplete rules are reported as warnings and dropped; a broken config file never takes the session down.

## Commands

```text
/toolsteer                 status: mode, rule count, flags by rule, bypasses with reasons
/toolsteer on|off|toggle   enable or disable, saved to the global config
/toolsteer mode <mode>     steer, warn or block; saved to the global config
/toolsteer rules           rule ids with their target tools
/toolsteer reload          re-read the config files
/toolsteer test <command>  dry-run a shell command and print the verdict
```

`on`, `off` and `mode` write to the global config file and keep other fields intact. `test` prints the exact note or block reason the model would receive, which makes it the quickest way to check a new rule or a suspected false positive.

## Development

```bash
git clone https://github.com/eeriemyxi/pi-toolsteer
cd pi-toolsteer
bun test
```

`bun test` needs no build step; the extension runs from TypeScript source. To exercise a local checkout while editing, keep it inside `~/.pi/agent/extensions/` (auto-discovered) or pass it per run with `pi -e ./src/index.ts`.

Layout:

```
src/index.ts          # entry point (package.json pi.extensions)
src/config.ts         # global + project config load/save
src/matcher/index.ts  # rule evaluation over shell candidates
src/matcher/          # detectors.ts, shell-tokenize.ts
test/matcher.test.ts  # bun test
```

The suite opens with Oh My Pi's own bash-interceptor table ported with its expectations, so a regression against upstream shows up as a failing case. The rest covers the interpreter detector, shell segmentation edge cases including heredoc masking, the precision guards that skip a correction the tool cannot fulfil, the note budget and notification throttle, config merging, marker parsing, script advice, and the wiring: steer notes, `block` and `warn` modes, compound commands, marker bypasses with reasons, tool-availability gating, the system prompt nudge, and the `/toolsteer` commands. One block is an invariant check against Pi's own tool schemas: every correction opens with the tool it suggests, and every parameter named in a hint exists in that tool's schema, so a renamed tool or parameter fails the suite instead of reaching the model.

## Requirements and limits

- Needs Pi with the `read`, `edit`, `write`, `grep`, `find`, `ls`, `bash` and `powershell` tools available; a rule only fires when its tool is active. `powershell` is Pi's Windows shell tool; it takes a `command` like `bash`, so the same rules inspect it.
- Only tool calls whose input contains a `command` string are inspected, and only for the tools listed in `tools` (`bash` and `powershell` by default). Shell commands you type yourself are unaffected. A custom shell tool is not watched until you add its name to `tools`.
- `steer` and `warn` never stop a command: its side effects happen, and only the correction follows.
- At most four violations are reported per call, and a rule's note budget caps how often it repeats.
- Steering is a correction, not a transcript: on a long exploration session the first note for a rule is the one that lands, which is why the budget exists.
- `interp-script-write` is a heuristic scanner, not a shell interpreter; it looks for file-mutating calls in inline scripts.
- A rule whose pattern matches the whole line can still fire on a heredoc-fed command that per-segment matching would have skipped (`grep x <<EOF`). Upstream has the same behaviour; `cat` does not.
