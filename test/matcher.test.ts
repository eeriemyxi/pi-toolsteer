/**
 * Run with `bun test` from this directory.
 *
 * The first block is Oh My Pi's own bash-interceptor table, ported so this port keeps behaving
 * like upstream (their expectations, our rule ids and Pi tool names). The rest covers the
 * behaviour Pi users need: interpreter scripts that rewrite files, the escape hatch, config,
 * and the `tool_call` wiring, including `steer` notes for compound commands.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveGlobalConfig } from "../src/config.ts";
import piToolSteer from "../src/index.ts";
import { detectInterpreterWrite } from "../src/matcher/detectors.ts";
import { commandCandidates, findViolation, findViolations, formatReason, formatSteerNote, isAllowed, stripAllowMarker } from "../src/matcher/index.ts";
import { DEFAULT_RULES, type Rule, scriptAdvice, TOOL_HINTS } from "../src/rules/index.ts";

const ALL_TOOLS = ["read", "grep", "find", "ls", "edit", "write", "bash", "powershell"];
/** Tools an optional package can add; a rule for one only fires while it is active. */
const WEB_TOOLS = ["fetch_content", "web_search"];

function suggested(command: string, tools: readonly string[] = ALL_TOOLS, rules = DEFAULT_RULES) {
	return findViolation({ command, rules, availableTools: tools })?.tool;
}

describe("oh-my-pi default rules (ported table)", () => {
	it.each<[string, string | undefined]>([
		// echo/printf redirects
		["echo hi > out.txt", "write"],
		["echo hi >> out.txt", "write"],
		['printf "%s" foo > /tmp/x', "write"],
		["echo hi >| out.txt", "write"],
		["echo hi > $OUT", "write"],
		["echo result > /dev/null", undefined],
		["echo done > /dev/null 2>&1", undefined],
		['echo x > "/dev/null"', undefined],
		["echo data > ./dev/null", "write"],
		["echo data > /devices/x", "write"],
		["echo data > /dev/null > out.txt", "write"],
		["printf x > /dev/stdout >> real.txt", "write"],
		['echo "a -> b"', undefined],
		["printf 'use 2>&1'", undefined],
		['echo "err" >&2', undefined],
		// A later command's stderr redirect is not echo's.
		['echo "hi"; gcloud auth print-access-token 2>/tmp/tok.err', undefined],
		["echo start\nmake 2>build.err", undefined],
		["echo x > /dev/null; ls > listing.txt", undefined],
		["echo x 2>err.log", undefined],
		["echo x 2>>err.log", undefined],
		["echo x 2>&1 && ls > listing.txt", undefined],
		["ls; echo hi > out.txt", "write"],
		["echo hi 1> out.txt", "write"],
		["echo hi &> out.txt", "write"],
		["echo hi 2>err.txt > out.txt", "write"],
		["echo hi 2>&1 > out.txt", "write"],
		// Escaped separators and input fd duplication.
		["echo foo\\; > out.txt", "write"],
		["echo a \\| b > out.txt", "write"],
		["echo hi <&0 > out.txt", "write"],
		["echo hi 0<&- > out.txt", "write"],
		["echo one\\\ntwo > out.txt", "write"],
		["echo hi <&0", undefined],
		// Separators inside a substitution stay out of the boundary scan.
		["echo $(printf foo; printf bar) > out.txt", "write"],
		["echo `date; ls` > out.txt", "write"],
		["echo ${x:-a;b} > out.txt", "write"],
		["echo $(ls > /dev/null) > out.txt", "write"],
		["echo $(( (1 + 2) * 3 )) > out.txt", "write"],
		["printf %s ${HOME:-${USER}} >> out.txt", "write"],
		["echo $(ls) ; ls > f", undefined],
		["echo ${a:-${b}}; ls 2>e.log", undefined],
		["echo $(printf a; printf b)", undefined],
		// cat goes to read unless its stdout lands in a file.
		["cat > /tmp/f <<'EOF'\nx\nEOF", "write"],
		["cat <<'EOF' > /tmp/f\nx\nEOF", "write"],
		["cat >> log.txt", "write"],
		["cat <<'EOF'\nx\nEOF", undefined],
		["cat file.txt", "read"],
		["cat 2>/dev/null file.txt", "read"],
		["cat 2>&1 file.txt", "read"],
		["cat >&2 file.txt", "read"],
		["cat 2>err.log > out.txt", "write"],
		["cat 2>/dev/null 1>out.txt", "write"],
		["cat &>out.txt", "write"],
		["cat 2>&1 1>out.txt", "write"],
		["cat 2>/dev/null <<'EOF'\nx\nEOF", undefined],
		// grep: standalone and first-stage searches block; stdin consumers do not.
		["grep pattern path", "grep"],
		["rg pattern src", "grep"],
		// Counting is shell work: pi's grep cannot count, so the rule stands down.
		["grep x file | wc -l", undefined],
		["printf 'x\\n' | grep x", undefined],
		["tr -d '\\r' < input.log | grep -v '^ *foo'", undefined],
		["printf 'x\\n' |\n # filter\n grep x", undefined],
		["printf 'x\\n' |& grep x", undefined],
		["printf log | tr a b && grep err file", "grep"],
		// OMP routes these to its named bash service; Pi has no such mode, so they pass.
		["bun run dev", undefined],
		["vite --host 0.0.0.0", undefined],
		["lldb ./app", undefined],
		["bun test --watch", undefined],
		["git diff -w", undefined],
		["docker compose up -d", undefined],
		["bun test", undefined],
		["printf 'server &'", undefined],
	])("%s -> %p", (command, tool) => {
		expect(suggested(command)).toBe(tool);
	});

	it("matches commands with many stderr sinks without exponential backtracking", () => {
		const start = performance.now();
		const stderrSinks = " 2>/dev/null 2>>/dev/null 2>&1 \\; <&0 $(a; b) `c; d` " + "$" + "{e:-f;g}";
		const echo = findViolation({
			command: "echo hi" + stderrSinks.repeat(20),
			rules: DEFAULT_RULES,
			availableTools: ["write"],
		});
		const cat = findViolation({
			command: `cat${" 2>>/dev/null 2>|e.log".repeat(20)} file.txt`,
			rules: DEFAULT_RULES,
			availableTools: ["write", "read"],
		});
		expect(performance.now() - start).toBeLessThan(1000);
		expect(echo).toBeUndefined();
		expect(cat?.tool).toBe("read");
	});
});

describe("oh-my-pi perl in-place rule (ported table)", () => {
	it.each([
		`perl -e 'print "re-index\\n"'`,
		"perl script.pl -i",
		"perl -- -i",
		"perl -e 1 -- -i",
		"perl -e -i",
		"perl -e'print q( -i )'",
		"perl -I -include -e 1",
		"perl -Ilib -MList::Util=min -e 1",
		"perl -Ci -e 1",
	])("does not route %s to edit", (command) => {
		expect(suggested(command, ["edit"])).toBeUndefined();
	});

	it.each([
		"perl -lpi -e 's/a/b/' f",
		"perl -i.bak -pe 's/a/b/' f",
		"perl -0777 -Mstrict -pi -e 1 f",
		"perl -e 's/a/b/' -pi f",
		"perl -I 'some lib' -ni -e 1 f",
		"perl -C -pi -e 1 f",
		"perl -x -pi f",
	])("routes %s to edit", (command) => {
		expect(suggested(command, ["edit"])).toBe("edit");
	});
});

describe("compound commands and shell segmentation", () => {
	const rules = [
		{ id: "commit", tool: "commit", pattern: "^\\s*git\\s+commit\\b", message: "Use the commit tool instead." },
	];

	it.each<[string, boolean]>([
		["git commit -m message", true],
		["git add file && git commit -m message", true],
		["git add file; git commit -m message", true],
		["git add file || git commit -m message", true],
		["git add file & git commit -m message", true],
		["git add file\ngit commit -m message", true],
		// A downstream pipe stage reads the previous stage's stdout.
		["git add file | git commit -m message", false],
		['GIT_AUTHOR_EMAIL="a@example.com" GIT_AUTHOR_NAME=Dev git commit -m message', true],
		["printf '%s\\n' \"git add file && git commit -m message\"", false],
		['echo "git commit"', false],
		["echo git\\ commit", false],
		["echo ok # git commit -m message", false],
		["echo hi >|git commit -m message", false],
		["echo hi >&git commit -m message", false],
		["echo hi <&3 git commit -m message", false],
		["echo hi <&3 && git commit -m message", true],
		['echo "$(git commit -m message)"', false],
		["echo `git commit -m message`", false],
		["echo ${x:-foo;git commit -m message}", false],
		["( git commit -m message )", false],
		["echo start; { true; git commit -m message; }", false],
		["cat <<'EOF'\ngit commit -m message\nEOF", false],
	])("%s blocks: %p", (command, blocked) => {
		expect(findViolation({ command, rules, availableTools: ["commit"] }) !== undefined).toBe(blocked);
	});

	it("keeps matching a rule written for the complete original input", () => {
		const completeInputRule = [{ ...rules[0], pattern: "^git add file && git commit" }];
		expect(findViolation({ command: "git add file && git commit -m message", rules: completeInputRule, availableTools: ["commit"] })).toBeDefined();
	});

	it("does not block when the suggested tool is unavailable", () => {
		expect(findViolation({ command: "git add file && git commit -m message", rules, availableTools: [] })).toBeUndefined();
	});

	it("sees through a leading cd and env assignments", () => {
		expect(suggested("cd packages/coding-agent && cat package.json")).toBe("read");
		expect(suggested("cd /tmp; sed -i 's/a/b/' f.txt")).toBe("edit");
		expect(suggested("FOO=1 BAR=2 grep -n todo src/a.ts")).toBe("grep");
		expect(suggested("sudo cat /etc/hosts")).toBe("read");
	});

	it("sees commands that follow a heredoc", () => {
		const violations = findViolations({
			command: "cat > /dev/null <<'EOF'\nnoise\nEOF\nsed -i 's/a/b/' main.ts",
			rules: DEFAULT_RULES,
			availableTools: ALL_TOOLS,
		});
		expect(violations.map((item) => item.ruleId)).toEqual(["edit-sed"]);
		expect(violations[0]?.candidate).toBe("sed -i 's/a/b/' main.ts");
	});

	it("never treats a heredoc body as shell code", () => {
		// The body contains `cat a.ts`; that is payload, not a file read.
		expect(suggested("python3 - <<'EOF'\ncat a.ts\nprint('x')\nEOF")).toBeUndefined();
		expect(suggested("cc -x c - <<'EOF'\ncat a.ts\nEOF")).toBeUndefined();
	});

	it("skips a command fed by a heredoc, since no file tool can replace it", () => {
		expect(suggested("cat 2>/dev/null <<'EOF'\nx\nEOF")).toBeUndefined();
		expect(suggested("cat <<'EOF'\nx\nEOF")).toBeUndefined();
	});

	it("still sees a redirect written after a heredoc body", () => {
		expect(suggested("cat <<'EOF' > out.txt\nx\nEOF")).toBe("write");
	});

	it("ignores heredoc syntax inside quotes and comments", () => {
		expect(suggested("echo 'a << b'\ncat a.ts")).toBe("read");
		expect(suggested("echo hi # trailing << EOF\ncat a.ts")).toBe("read");
	});
});

describe("interpreter scripts that rewrite files", () => {
	it("blocks the reported python heredoc rewrite", () => {
		const command = `cd /home/me/proj && python3 - <<'EOF'
import re
p = "test/e2e.sh"
s = open(p).read()
s = s.replace("a", "b")
open(p, "w").write(s)
EOF`;
		const violation = findViolation({ command, rules: DEFAULT_RULES, availableTools: ALL_TOOLS });
		expect(violation?.ruleId).toBe("interp-script-write");
		expect(violation?.tool).toBe("edit");
		expect(violation?.detail).toContain("open(..., \"w\")");
	});

	it.each<[string, string | undefined]>([
		["python3 -c \"import pathlib; pathlib.Path('a.txt').write_text('x')\"", "edit"],
		["python3 -c \"open('a.txt','w').write('x')\"", "edit"],
		["python3 - <<'EOF'\nopen('out.json', 'w').write(dump)\nEOF", "edit"],
		["node -e \"require('fs').writeFileSync('a.txt','x')\"", "edit"],
		["node --eval 'fs.appendFileSync(\"log\", \"x\")'", "edit"],
		["ruby -e 'File.write(\"a.txt\", \"x\")'", "edit"],
		["python3 -c \"import subprocess; subprocess.run(['sed','-i','s/a/b/','f'])\"", "bash"],
		// Read-only inline scripts must keep working.
		["python3 -c \"import json;print(json.load(open('a.json')))\"", undefined],
		["python3 - <<'EOF'\nimport sys\nfor line in sys.stdin:\n    print(line.strip())\nEOF", undefined],
		["python3 -m pytest -q", undefined],
		["python3 scripts/rewrite.py", undefined],
		["node build.mjs", undefined],
		// Quoted documentation mentioning python is not a script call.
		["echo \"python3 -c 'open(a, \\\"w\\\")'\"", undefined],
		["grep -R \"open(\" docs", undefined],
	])("%s -> %p", (command, tool) => {
		expect(suggested(command, ALL_TOOLS, DEFAULT_RULES.filter((rule) => rule.id === "interp-script-write"))).toBe(tool);
	});

	it("honors the tool availability gate for the detector", () => {
		const command = "python3 -c \"open('a','w').write('x')\"";
		expect(findViolation({ command, rules: DEFAULT_RULES, availableTools: ["edit"] })).toBeDefined();
		expect(findViolation({ command, rules: DEFAULT_RULES, availableTools: ["read", "grep"] })).toBeUndefined();
	});
});

describe("pi-only rules", () => {
	it("routes rg --files to find, not grep", () => {
		expect(suggested("rg --files src")).toBe("find");
		expect(suggested("rg -l TODO")).toBe("find");
		expect(suggested("find . -name '*.ts'")).toBe("find");
	});

	it("routes a bare listing to the ls tool", () => {
		expect(suggested("ls")).toBe("ls");
		expect(suggested("ls -la src")).toBe("ls");
		// Not a listing: the output is consumed by another command.
		expect(suggested("ls | wc -l")).not.toBe("ls");
	});

	it.each<[string, string | undefined]>([
		// sed -n prints a range; read returns it with line numbers.
		["sed -n 1,20p a.ts", "read"],
		["sed -n '1,20p' a.ts", "read"],
		["sed --quiet 1,20p a.ts", "read"],
		["sed -n -e '/x/p' a.ts", "read"],
		// An in-place edit stays an edit, including the clustered form.
		["sed -i 's/a/b/' a.ts", "edit"],
		["sed -in 's/a/b/' a.ts", "edit"],
		["sed 's/a/b/' a.ts", undefined],
		// A plain find/fd/locate lists paths, which is the find tool.
		["find .", "find"],
		["find src", "find"],
		["fd src", "find"],
		["locate sshd_config", "find"],
		["find . -name '*.ts'", "find"],
		["findmnt", undefined],
		// tee writes a file from a pipe.
		["echo x | tee log", "write"],
		["printf hi | tee out.txt", "write"],
		["sudo tee /etc/hosts", "write"],
		["echo x | tee -a log", "write"],
		// Discarding the output is not a file write.
		["ls | tee /dev/null", undefined],
		["ls | tee -a /dev/null", undefined],
		["ls | tee", undefined],
		// tree draws what ls reports.
		["tree", "ls"],
		["tree -L 2 src", "ls"],
		["trees", undefined],
		// Readers with no gain over read.
		["bat src/index.ts", "read"],
		["batcat package.json", "read"],
		["nl -ba a.ts", "read"],
		["tac log.txt", "read"],
		["battery-level", undefined],
		// Image viewers: read renders the file for the model.
		["open photo.png", "read"],
		["xdg-open shot.jpeg", "read"],
		["feh *.png", "read"],
		["chafa logo.webp", "read"],
		["open main.ts", undefined],
	])("%s -> %p", (command, tool) => {
		expect(suggested(command)).toBe(tool);
	});

	it("only fires a web rule while its tool is active", () => {
		const rules = [
			{
				id: "fetch-url",
				tool: "fetch_content",
				pattern: "^\\s*(?:curl|wget)\\s+(?![^\\n]*(?:-X|--request|-d|--data|-F|--form))[^\\n]*https?://",
				message: "Use the `fetch_content` tool instead of curl/wget to read a page.",
			},
		];
		expect(
			findViolation({ command: "curl -s https://example.com", rules, availableTools: ["bash", ...WEB_TOOLS] })?.tool,
		).toBe("fetch_content");
		expect(findViolation({ command: "curl -s https://example.com", rules, availableTools: ["bash"] })).toBeUndefined();
	});
});

describe("precision guards: a rule stands down where the tool cannot do the job", () => {
	it.each<[string, string | undefined]>([
		// grep/rg flags with no equivalent in pi's grep schema.
		["grep -c 'name' README.md", undefined],
		["rg -o 'foo' src", undefined],
		["grep -vn foo src", undefined],
		["rg -l foo src", "find"],
		["rg --type ts foo", undefined],
		// A pipe into a shell text tool transforms what the tool returns raw.
		["grep -rn foo . | sort -u", undefined],
		["cat src/index.ts | sort", undefined],
		// Byte ranges are not line reads.
		["head -c 200 image.bin", undefined],
		["tail -c 100 log.txt", undefined],
		// find's own traversal and formatting flags.
		["find . -printf '%p\\n'", undefined],
		["find . -prune -o -name x -print", undefined],
		["find . -exec ls {} \\;", undefined],
		// A column cut or a batched range read is shell work too.
		["sed -n 5,9p CHANGELOG.md | cut -c1-60", undefined],
		["sed -n 1,20p a.ts; echo ---; sed -n 30,40p b.ts", undefined],
		["sed -n 1,20p a.ts; echo ---", undefined],
		// The guards do not swallow the plain cases.
		["grep -rn foo src", "grep"],
		["rg -n foo src", "grep"],
		["cat a.ts | head", "read"],
		["head -n 20 a.ts", "read"],
		["find . -name '*.ts'", "find"],
		["sed -n 1,20p a.ts", "read"],
		["sed -i 's/a/b/' a.ts", "edit"],
	])("%s -> %p", (command, tool) => {
		expect(suggested(command)).toBe(tool);
	});

	it("names a tool once per candidate when two rules agree", () => {
		const violations = findViolations({ command: "find . -name '*.ts'", rules: DEFAULT_RULES, availableTools: ALL_TOOLS });
		expect(violations.map((item) => item.ruleId)).toEqual(["find-files"]);
	});
});

/**
 * The parameter sets of pi 1.10.0's tools, copied from `dist/core/tools/*.js`. A string the model
 * reads must not name a parameter this build does not accept, so the schema lives here as a
 * literal and the invariant tests check every hint against it.
 */
const SCHEMA_PARAMS: Record<string, readonly string[]> = {
	read: ["path", "offset", "limit"],
	grep: ["pattern", "path", "glob", "ignoreCase", "literal", "context", "limit"],
	find: ["pattern", "path", "limit"],
	ls: ["path", "limit"],
	edit: ["path", "edits", "oldText", "newText"],
	write: ["path", "content"],
	bash: ["command", "timeout"],
	powershell: ["command", "timeout"],
};

/** The tool a `Use the \`x\` tool` message names, or `undefined` when it does not open that way. */
function messageTool(message: string): string | undefined {
	return /^Use the `([a-z_]+)` tool/.exec(message.replace(/\s+/g, " "))?.[1];
}

/** Everything wrong with one rule's message, as a list of readable problems. */
function ruleProblems(rule: Pick<Rule, "tool" | "message">): string[] {
	if (!SCHEMA_PARAMS[rule.tool]) return [`rule ${rule.tool}: no such pi tool`];
	const named = messageTool(rule.message);
	if (!named) return [`message does not open with \`Use the <tool> tool\`: ${rule.message}`];
	return named === rule.tool ? [] : [`message names ${named}, rule tool is ${rule.tool}`];
}

/** Backticked identifiers in a hint that are neither a pi tool nor a parameter of this one. */
function hintProblems(tool: string, hint: string): string[] {
	const params = SCHEMA_PARAMS[tool] ?? [];
	const problems: string[] = [];
	for (const span of hint.match(/`([^`]+)`/g) ?? []) {
		for (const token of span.slice(1, -1).split(/[^A-Za-z_]+/)) {
			if (!token) continue;
			if (SCHEMA_PARAMS[token] || params.includes(token)) continue;
			problems.push(token);
		}
	}
	return problems;
}

/** Every backticked identifier in a hint must be a pi tool or a parameter of the hinted tool. */
describe("tool names and parameters match pi", () => {
	const detectorProbes = [
		'python3 -c "open(\'a.txt\', \'w\').write(\'x\')"',
		'python3 -c "import subprocess; subprocess.run([\'ls\'])"',
	];

	it("opens every message with the tool the rule suggests", () => {
		const problems = DEFAULT_RULES.filter((rule) => !rule.detector).flatMap(ruleProblems);
		expect(problems).toEqual([]);
	});

	it("has a hint for every tool a rule can name, and only real parameters in it", () => {
		const reachable = new Set(DEFAULT_RULES.map((rule) => rule.tool));
		for (const probe of detectorProbes) {
			const finding = detectInterpreterWrite(probe);
			if (finding) reachable.add(finding.tool);
		}
		// Every hinted tool must exist in this pi build. A rule only needs a hint for tools it can
		// name, and every shell tool watched by the extension is hinted so a finding never comes
		// out without one; a key like `glob` would fail here.
		const unknownKeys = Object.keys(TOOL_HINTS).filter((tool) => !SCHEMA_PARAMS[tool]);
		expect(unknownKeys).toEqual([]);

		const unhinted = [...reachable].filter((tool) => !TOOL_HINTS[tool]);
		expect(unhinted).toEqual([]);

		const problems = Object.entries(TOOL_HINTS).flatMap(([tool, hint]) =>
			hintProblems(tool, hint).map((token) => `${tool}: no parameter \`${token}\``),
		);
		expect(problems).toEqual([]);
	});

	it("fails on a message naming OMP's glob instead of pi's find", () => {
		expect(messageTool("Use the `glob` tool instead of find/fd.")).toBe("glob");
		const problems = ruleProblems({ tool: "find", message: "Use the `glob` tool instead of find/fd." });
		expect(problems).toEqual(["message names glob, rule tool is find"]);
	});

	it("fails on a hint naming a parameter pi does not have", () => {
		expect(hintProblems("grep", TOOL_HINTS.grep ?? "")).toEqual([]);
		expect(
			hintProblems("grep", "`grep` takes `pattern` plus optional `path`, `include` and `ignoreCase`;"),
		).toEqual(["include"]);
		expect(hintProblems("ls", "`ls` takes `path` plus optional `ignore` globs.")).toEqual(["ignore"]);
	});

	it("gives the interpreter detector a message that follows its tool", () => {
		const rewrite = detectInterpreterWrite('python3 -c "open(\'a\', \'w\').write(\'x\')"');
		expect(rewrite?.tool).toBe("edit");
		expect(messageTool(rewrite?.message ?? "")).toBe("edit");
		const shelled = detectInterpreterWrite('python3 -c "import subprocess; subprocess.run([\'ls\'])"');
		expect(shelled?.tool).toBe("bash");
		expect(messageTool(shelled?.message ?? "")).toBe("bash");
	});

	it("keeps every precision guard a valid regex", () => {
		for (const rule of DEFAULT_RULES) {
			if (!rule.skipPattern) continue;
			expect(() => new RegExp(rule.skipPattern!)).not.toThrow();
		}
	});
});

describe("reasons and allow rules", () => {
	it("names the rule, the tool and how to call it", () => {
		const violation = findViolation({ command: "cat package.json", rules: DEFAULT_RULES, availableTools: ALL_TOOLS });
		if (!violation) throw new Error("expected a violation");
		const reason = formatReason(violation, TOOL_HINTS);
		expect(reason).toContain("[read-file]");
		expect(reason).toContain("`read` tool");
		expect(reason).toContain("offset`/`limit`"); // read hint
		expect(reason).toContain("cat package.json");
	});

	it("skips commands matched by allowPatterns", () => {
		expect(isAllowed("make -j8 && cat VERSION", ["^make\\b"])).toBe(true);
		expect(isAllowed("cat package.json", ["^make\\b"])).toBe(false);
	});

	it("returns every candidate the rules are tested against", () => {
		const candidates = commandCandidates("cd src && grep -n foo a.ts");
		expect(candidates).toContain("grep -n foo a.ts");
	});

	it("reports each rule a compound command breaks, not just the first", () => {
		const violations = findViolations({
			command: "sed -i 's/a/b/' main.ts && cat main.ts",
			rules: DEFAULT_RULES,
			availableTools: ALL_TOOLS,
		});
		expect(violations.map((item) => item.ruleId)).toEqual(["read-file", "edit-sed"]);
		expect(violations.map((item) => item.tool)).toEqual(["read", "edit"]);
		// Each entry keeps the segment that matched, so the note can quote it.
		expect(violations[0]?.candidate).toBe("cat main.ts");
		expect(violations[1]?.candidate).toBe("sed -i 's/a/b/' main.ts");
	});

	it("lists several corrections in one steer note, without repeating hints", () => {
		const violations = findViolations({
			command: "sed -i 's/a/b/' main.ts && cat main.ts",
			rules: DEFAULT_RULES,
			availableTools: ALL_TOOLS,
		});
		const note = formatSteerNote(violations, TOOL_HINTS);
		expect(note).toContain("2 built-in tools");
		expect(note).toContain("`read` (rule read-file)");
		expect(note).toContain("`edit` (rule edit-sed)");
		expect(note.match(/offset`\/`limit/g)?.length).toBe(1);
	});

	it("keeps the single-violation wording for one rule", () => {
		const violation = findViolation({ command: "cat package.json", rules: DEFAULT_RULES, availableTools: ALL_TOOLS });
		if (!violation) throw new Error("expected a violation");
		expect(formatSteerNote(violation, TOOL_HINTS)).toContain("the `read` tool does this job better");
	});

	it("reads a reason off the allow marker line", () => {
		expect(stripAllowMarker("# td-allow: bulk rename over 40 files\nsed -i s/a/b/ *.ts", "# td-allow")).toEqual({
			command: "sed -i s/a/b/ *.ts",
			reason: "bulk rename over 40 files",
		});
		expect(stripAllowMarker("\n# td-allow bulk rename\ncat a.ts", "# td-allow")).toEqual({
			command: "cat a.ts",
			reason: "bulk rename",
		});
		expect(stripAllowMarker("# td-allow\ncat a.ts", "# td-allow")).toEqual({ command: "cat a.ts", reason: undefined });
	});

	it("does not treat a longer comment as the marker", () => {
		expect(stripAllowMarker("# td-allow-me\ncat a.ts", "# td-allow")).toBeUndefined();
		expect(stripAllowMarker("# td-allow\ncat a.ts", null)).toBeUndefined();
		expect(stripAllowMarker("cat a.ts # td-allow", "# td-allow")).toBeUndefined();
	});

	it("adds script advice to rewrite corrections, not to read corrections", () => {
		const rewrite = findViolations({
			command: "python3 - <<'EOF'\nopen('a.ts', 'w').write('x')\nEOF",
			rules: DEFAULT_RULES,
			availableTools: ALL_TOOLS,
		});
		const note = formatSteerNote(rewrite, TOOL_HINTS, scriptAdvice("# td-allow"));
		expect(note).toContain("put it in a file with `write` and run that file");
		expect(note).toContain("`# td-allow: why`");

		const read = findViolation({ command: "cat a.ts", rules: DEFAULT_RULES, availableTools: ALL_TOOLS });
		if (!read) throw new Error("expected a violation");
		expect(formatSteerNote(read, TOOL_HINTS)).not.toContain("script");
	});
});

describe("config", () => {
	let dir: string;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "toolsteer-"));
		process.env.PI_CODING_AGENT_DIR = dir;
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(dir, { recursive: true, force: true });
	});

	it("defaults to enabled with the built-in rules", () => {
		const loaded = loadConfig(dir, false);
		expect(loaded.config.enabled).toBe(true);
		expect(loaded.rules.map((rule) => rule.id)).toEqual(DEFAULT_RULES.map((rule) => rule.id));
		expect(loaded.files.every((file) => file.state === "missing")).toBe(true);
	});

	it("applies disableRules, user rules and project overrides", () => {
		writeFileSync(
			join(dir, "toolsteer.json"),
			JSON.stringify({
				disableRules: ["search-text"],
				allowPatterns: ["^make\\b"],
				rules: [{ id: "no-pip", tool: "bash", pattern: "^\\s*pip3?\\s+install", message: "Ask first." }],
			}),
		);
		const project = join(dir, ".pi");
		require("node:fs").mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "toolsteer.json"), JSON.stringify({ mode: "warn", disableRules: ["list-directory"] }));

		const loaded = loadConfig(dir, true);
		expect(loaded.config.mode).toBe("warn");
		expect(loaded.rules[0].id).toBe("no-pip");
		expect(loaded.rules.some((rule) => rule.id === "search-text")).toBe(false);
		expect(loaded.rules.some((rule) => rule.id === "list-directory")).toBe(false);
		expect(loaded.config.allowPatterns).toEqual(["^make\\b"]);
	});

	it("ignores the project file when the project is not trusted", () => {
		const project = join(dir, ".pi");
		require("node:fs").mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "toolsteer.json"), JSON.stringify({ enabled: false }));
		expect(loadConfig(dir, false).config.enabled).toBe(true);
	});

	it("watches bash and powershell by default", () => {
		expect(loadConfig(dir, false).config.tools).toEqual(["bash", "powershell"]);
	});

	it("writes the config through a temporary file, never a truncated one", () => {
		saveGlobalConfig({ mode: "block" });
		saveGlobalConfig({ enabled: false });
		const written = JSON.parse(readFileSync(join(dir, "toolsteer.json"), "utf8"));
		expect(written).toEqual({ mode: "block", enabled: false });
		expect(existsSync(join(dir, "toolsteer.json.tmp"))).toBe(false);
	});

	it("honors a rule's skipPattern and drops one that is not a regex", () => {
		writeFileSync(
			join(dir, "toolsteer.json"),
			JSON.stringify({
				rules: [
					{ id: "no-cat", tool: "read", pattern: "^cat ", skipPattern: "\\bcached\\b", message: "Use `read`." },
					{ id: "bad", tool: "read", pattern: "^x ", skipPattern: "([", message: "bad" },
				],
			}),
		);
		const loaded = loadConfig(dir, false);
		expect(loaded.config.rules.map((rule) => rule.id)).toEqual(["no-cat"]);
		expect(loaded.warnings.some((warning) => warning.includes("skipPattern"))).toBe(true);
		const userRules = loaded.config.rules;
		expect(findViolation({ command: "cat a.ts", rules: userRules, availableTools: ["read"] })).toBeDefined();
		expect(findViolation({ command: "cat cached a.ts", rules: userRules, availableTools: ["read"] })).toBeUndefined();
	});

	it("validates maxNotesPerRule", () => {
		writeFileSync(join(dir, "toolsteer.json"), JSON.stringify({ maxNotesPerRule: -1 }));
		const invalid = loadConfig(dir, false);
		expect(invalid.config.maxNotesPerRule).toBe(3);
		expect(invalid.warnings.some((warning) => warning.includes("maxNotesPerRule"))).toBe(true);

		writeFileSync(join(dir, "toolsteer.json"), JSON.stringify({ maxNotesPerRule: 1 }));
		expect(loadConfig(dir, false).config.maxNotesPerRule).toBe(1);
	});

	it("reports invalid JSON and bad rules as warnings instead of throwing", () => {
		writeFileSync(join(dir, "toolsteer.json"), "{ not json");
		const invalid = loadConfig(dir, false);
		expect(invalid.files[0].state).toBe("invalid");
		expect(invalid.config.enabled).toBe(true);

		writeFileSync(
			join(dir, "toolsteer.json"),
			JSON.stringify({ rules: [{ tool: "read", pattern: "([", message: "bad" }, { tool: "read" }] }),
		);
		const warned = loadConfig(dir, false);
		expect(warned.warnings.length).toBeGreaterThan(0);
		expect(warned.config.rules).toEqual([]);
	});
});

describe("extension wiring", () => {
	type Handler = (event: any, ctx: any) => any;
	let dir: string;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	let handlers: Map<string, Handler>;
	let notifications: string[];
	let activeTools: string[];

	const makePi = () => {
		handlers = new Map();
		const pi = {
			on: (event: string, handler: Handler) => {
				handlers.set(event, handler);
				return () => {};
			},
			registerCommand: (_name: string, _options: unknown) => {},
			getActiveTools: () => activeTools,
			getAllTools: () => ALL_TOOLS.map((name) => ({ name })),
			setActiveTools: (names: string[]) => {
				activeTools = names;
			},
		};
		return pi as never;
	};

	const makeCtx = () => ({
		cwd: dir,
		hasUI: true,
		isProjectTrusted: () => true,
		getSystemPrompt: () => "BASE PROMPT",
		ui: {
			notify: (message: string) => notifications.push(message),
			setStatus: () => {},
		},
	});

	const load = async () => {
		notifications = [];
		activeTools = [...ALL_TOOLS];
		piToolSteer(makePi());
		const sessionStart = handlers.get("session_start");
		if (sessionStart) await sessionStart({ type: "session_start" }, makeCtx());
		return makeCtx();
	};

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "toolsteer-"));
		process.env.PI_CODING_AGENT_DIR = dir;
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(dir, { recursive: true, force: true });
	});

	it("steers by default: the command runs and the note rides with its output", async () => {
		await load();
		const call = await handlers.get("tool_call")!(
			{ type: "tool_call", toolName: "bash", toolCallId: "call-1", input: { command: "cat package.json" } },
			makeCtx(),
		);
		expect(call).toBeUndefined(); // nothing is refused in steer mode
		expect(notifications[0]).toContain("steered");

		const result = await handlers.get("tool_result")!({
			type: "tool_result",
			toolName: "bash",
			toolCallId: "call-1",
			input: { command: "cat package.json" },
			content: [{ type: "text", text: '{"name":"demo"}' }],
			structuredContent: { output: '{"name":"demo"}', exit_code: 0 },
			details: undefined,
			isError: false,
		}, makeCtx());

		// The real output survives untouched; the correction is appended after it.
		expect(result.content[0].text).toBe('{"name":"demo"}');
		expect(result.content[1].text).toContain("[pi-toolsteer]");
		expect(result.content[1].text).toContain("`read`");
		expect(result.structuredContent).toEqual({ output: '{"name":"demo"}', exit_code: 0 });

		// Once only: a later result for the same id is untouched.
		const again = await handlers.get("tool_result")!({
			type: "tool_result",
			toolName: "bash",
			toolCallId: "call-1",
			input: { command: "cat package.json" },
			content: [{ type: "text", text: "again" }],
			details: undefined,
			isError: false,
		}, makeCtx());
		expect(again).toBeUndefined();
	});

	it("corrects both halves of a compound command", async () => {
		await load();
		const command = "sed -i 's/a/b/' main.ts && cat main.ts";
		const call = await handlers.get("tool_call")!(
			{ type: "tool_call", toolName: "bash", toolCallId: "call-2", input: { command } },
			makeCtx(),
		);
		expect(call).toBeUndefined();
		expect(notifications[0]).toContain("read-file → read, edit-sed → edit");

		const result = await handlers.get("tool_result")!({
			type: "tool_result",
			toolName: "bash",
			toolCallId: "call-2",
			input: { command },
			content: [{ type: "text", text: "done" }],
			details: undefined,
			isError: false,
		}, makeCtx());
		const note = result.content[1].text;
		expect(result.content[0].text).toBe("done");
		expect(note).toContain("`read` (rule read-file)");
		expect(note).toContain("`edit` (rule edit-sed)");
	});

	it("refuses the call in mode=block and explains the read tool", async () => {		writeFileSync(join(dir, "toolsteer.json"), JSON.stringify({ mode: "block" }));
		await load();
		const result = await handlers.get("tool_call")!(
			{ type: "tool_call", toolName: "bash", toolCallId: "1", input: { command: "cat package.json" } },
			makeCtx(),
		);
		expect(result.block).toBe(true);
		expect(result.reason).toContain("`read`");
	});

	it("adds no note in mode=warn, only a UI notification", async () => {
		writeFileSync(join(dir, "toolsteer.json"), JSON.stringify({ mode: "warn" }));
		await load();
		const call = await handlers.get("tool_call")!(
			{ type: "tool_call", toolName: "bash", toolCallId: "call-9", input: { command: "cat a.ts" } },
			makeCtx(),
		);
		expect(call).toBeUndefined();
		const result = await handlers.get("tool_result")!({
			type: "tool_result",
			toolName: "bash",
			toolCallId: "call-9",
			input: { command: "cat a.ts" },
			content: [{ type: "text", text: "x" }],
			details: undefined,
			isError: false,
		}, makeCtx());
		expect(result).toBeUndefined();
		expect(notifications.length).toBeGreaterThan(0);
	});

	it("leaves other tools and harmless commands alone", async () => {
		await load();
		const handler = handlers.get("tool_call")!;
		expect(await handler({ toolName: "read", toolCallId: "1", input: { path: "a.ts" } }, makeCtx())).toBeUndefined();
		expect(await handler({ toolName: "bash", toolCallId: "2", input: { command: "npm test" } }, makeCtx())).toBeUndefined();
	});

	it("inspects the powershell tool too, since it takes a `command` as well", async () => {
		await load();
		await handlers.get("tool_call")!(
			{ toolName: "powershell", toolCallId: "1", input: { command: "cat package.json" } },
			makeCtx(),
		);
		expect(notifications[0]).toContain("read-file → read");
	});

	it("says warned, not steered, in mode=warn", async () => {
		writeFileSync(join(dir, "toolsteer.json"), JSON.stringify({ mode: "warn" }));
		await load();
		await handlers.get("tool_call")!(
			{ toolName: "bash", toolCallId: "1", input: { command: "cat a.ts" } },
			makeCtx(),
		);
		expect(notifications[0]).toContain("warned");
		expect(notifications[0]).not.toContain("steered");
	});

	it("notes a rule three times, then leaves it out", async () => {
		await load();
		const notes: string[] = [];
		const run = async (id: string, command: string) => {
			await handlers.get("tool_call")!({ toolName: "bash", toolCallId: id, input: { command } }, makeCtx());
			const result = await handlers.get("tool_result")!({
				type: "tool_result",
				toolName: "bash",
				toolCallId: id,
				input: { command },
				content: [{ type: "text", text: "x" }],
				details: undefined,
				isError: false,
			}, makeCtx());
			notes.push(result ? result.content.map((item: any) => item.text).join("\n") : "");
		};
		for (const [index, id] of ["1", "2", "3", "4"].entries()) await run(id, `cat a${index}.ts`);
		// First note teaches, the next two only name the rule, the fourth is budget-spent.
		expect(notes[0]).toContain("offset`/`limit");
		expect(notes[1]).toContain("[pi-toolsteer]");
		expect(notes[1]).not.toContain("offset`/`limit");
		expect(notes[2]).toContain("[pi-toolsteer]");
		expect(notes[2]).not.toContain("offset`/`limit");
		expect(notes[3]).not.toContain("[pi-toolsteer]");

		// A different rule for the same tool: the rule is new, the hint is not.
		await run("5", "sed -n 1,5p a.ts");
		expect(notes[4]).toContain("rule sed-read");
		expect(notes[4]).not.toContain("offset`/`limit");
	});

	it("keeps refusing every call in block mode, budget or not", async () => {
		writeFileSync(join(dir, "toolsteer.json"), JSON.stringify({ mode: "block" }));
		await load();
		for (const id of ["1", "2", "3", "4"]) {
			const result = await handlers.get("tool_call")!(
				{ toolName: "bash", toolCallId: id, input: { command: "cat a.ts" } },
				makeCtx(),
			);
			expect(result.block).toBe(true);
			expect(result.reason).toContain("offset`/`limit");
		}
	});

	it("reports a rule once per session unless notifyEachCall is set", async () => {
		await load();
		await handlers.get("tool_call")!({ toolName: "bash", toolCallId: "1", input: { command: "cat a.ts" } }, makeCtx());
		await handlers.get("tool_call")!({ toolName: "bash", toolCallId: "2", input: { command: "cat b.ts" } }, makeCtx());
		await handlers.get("tool_call")!({ toolName: "bash", toolCallId: "3", input: { command: "grep x y" } }, makeCtx());
		expect(notifications.length).toBe(2); // read-file once, search-text once

		writeFileSync(join(dir, "toolsteer.json"), JSON.stringify({ notifyEachCall: true }));
		await load();
		await handlers.get("tool_call")!({ toolName: "bash", toolCallId: "4", input: { command: "cat a.ts" } }, makeCtx());
		await handlers.get("tool_call")!({ toolName: "bash", toolCallId: "5", input: { command: "cat b.ts" } }, makeCtx());
		expect(notifications.length).toBe(2);
	});

	it("honors the allow marker by stripping it and running the command", async () => {
		await load();
		const input = { command: "# td-allow\ncat package.json" };
		expect(await handlers.get("tool_call")!({ toolName: "bash", toolCallId: "1", input }, makeCtx())).toBeUndefined();
		expect(input.command).toBe("cat package.json");
	});

	it("shows the reason written after the allow marker", async () => {
		await load();
		const input = { command: "# td-allow: bulk rename over 40 migration files\ncat package.json" };
		await handlers.get("tool_call")!({ toolName: "bash", toolCallId: "1", input }, makeCtx());
		expect(input.command).toBe("cat package.json");
		expect(notifications[0]).toContain("bulk rename over 40 migration files");
	});

	it("lists the bypass and its reason in /toolsteer status", async () => {
		let commandHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
		piToolSteer({
			on: (event: string, handler: Handler) => {
				handlers.set(event, handler);
				return () => {};
			},
			registerCommand: (_name: string, options: { handler: typeof commandHandler }) => {
				commandHandler = options.handler;
			},
			getActiveTools: () => activeTools,
			getAllTools: () => ALL_TOOLS.map((name) => ({ name })),
			setActiveTools: (names: string[]) => {
				activeTools = names;
			},
		} as never);
		notifications = [];
		const input = { command: "# td-allow: 40 files, conditional rewrite\nsed -i s/a/b/ *.ts" };
		await handlers.get("tool_call")!({ toolName: "bash", toolCallId: "1", input }, makeCtx());
		await commandHandler!("status", makeCtx());
		expect(notifications.join("\n")).toContain("bypassed this session: 1");
		expect(notifications.join("\n")).toContain("40 files, conditional rewrite");
	});

	it("does nothing when a suggested tool is inactive", async () => {
		await load();
		activeTools = ["bash"];
		const result = await handlers.get("tool_call")!({ toolName: "bash", toolCallId: "1", input: { command: "cat package.json" } }, makeCtx());
		expect(result).toBeUndefined();
	});

	it("mentions only the tools that are active in the system prompt nudge", async () => {
		await load();
		activeTools = ["read", "bash", "edit", "write"];
		const result = await handlers.get("before_agent_start")!({ type: "before_agent_start" }, makeCtx());
		expect(result.systemPrompt).toContain("`read` instead of");
		expect(result.systemPrompt).not.toContain("`grep`");
	});

	it("activates the tools the rules point at when they are missing", async () => {
		activeTools = ["read", "bash", "edit", "write"];
		piToolSteer(makePi());
		notifications = [];
		await handlers.get("session_start")!({ type: "session_start" }, makeCtx());
		expect(activeTools).toContain("grep");
		expect(activeTools).toContain("find");
		expect(activeTools).toContain("ls");
		expect(notifications.join()).toContain("activated");
		expect(notifications.join()).toContain("grep");
	});

	it("activates rule tools again on /toolsteer reload", async () => {
		await load();
		activeTools = ["bash"];
		let commandHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
		piToolSteer({
			on: (event: string, handler: Handler) => {
				handlers.set(event, handler);
				return () => {};
			},
			registerCommand: (_name: string, options: { handler: typeof commandHandler }) => {
				commandHandler = options.handler;
			},
			getActiveTools: () => activeTools,
			getAllTools: () => ALL_TOOLS.map((name) => ({ name })),
			setActiveTools: (names: string[]) => {
				activeTools = names;
			},
		} as never);
		notifications = [];
		await commandHandler!("reload", makeCtx());
		expect(activeTools).toContain("read");
		expect(notifications.join()).toContain("activated");
	});

	it("appends the nudge to the system prompt only when enabled", async () => {
		await load();
		const result = await handlers.get("before_agent_start")!({ type: "before_agent_start" }, makeCtx());
		expect(result.systemPrompt.startsWith("BASE PROMPT")).toBe(true);
		expect(result.systemPrompt).toContain("Tool steering");

		const command = handlers.get("tool_call")!;
		const steered = await command({ toolName: "bash", toolCallId: "1", input: { command: "cat x" } }, makeCtx());
		expect(steered).toBeUndefined(); // steer mode never refuses
		expect(notifications.join()).toContain("steered read-file");
	});

	it("prompts the model to keep scripts for bulk work in the system prompt", async () => {
		await load();
		const result = await handlers.get("before_agent_start")!({ type: "before_agent_start" }, makeCtx());
		expect(result.systemPrompt).toContain("run that file");
		expect(result.systemPrompt).toContain("`# td-allow: why`");
	});

	it("writes one nudge line per tool and answers the rg habit", async () => {
		await load();
		const result = await handlers.get("before_agent_start")!({ type: "before_agent_start" }, makeCtx());
		const bullets: string[] = result.systemPrompt.split("\n").filter((line: string) => line.startsWith("- `"));
		expect(bullets.map((line) => /^- `([a-z_]+)`/.exec(line)?.[1])).toEqual(["edit", "find", "read", "grep", "write", "ls"]);
		expect(result.systemPrompt).toContain("If the bash tool description suggests `rg -n`");
		// The old form repeated one sentence per rule; the new one groups them by tool.
		expect(result.systemPrompt).not.toContain("Use the `read` tool");
	});

	it("persists /toolsteer off and stops flagging", async () => {
		await load();
		let commandHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
		const pi = {
			on: () => () => {},
			registerCommand: (_name: string, options: { handler: typeof commandHandler }) => {
				commandHandler = options.handler;
			},
			getActiveTools: () => activeTools,
			getAllTools: () => ALL_TOOLS.map((name) => ({ name })),
			setActiveTools: (names: string[]) => {
				activeTools = names;
			},
		};
		notifications = [];
		activeTools = [...ALL_TOOLS];
		piToolSteer(pi as never);
		expect(commandHandler).toBeDefined();
		await commandHandler!("off", makeCtx());
		expect(JSON.parse(readFileSync(join(dir, "toolsteer.json"), "utf8")).enabled).toBe(false);
	});

	it("answers /toolsteer test with a dry run", async () => {
		await load();
		let commandHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
		piToolSteer({
			on: () => () => {},
			registerCommand: (_name: string, options: { handler: typeof commandHandler }) => {
				commandHandler = options.handler;
			},
			getActiveTools: () => activeTools,
			getAllTools: () => ALL_TOOLS.map((name) => ({ name })),
			setActiveTools: (names: string[]) => {
				activeTools = names;
			},
		} as never);
		notifications = [];
		await commandHandler!("test cat package.json", makeCtx());
		expect(notifications[0]).toContain("FLAG by read-file");
	});

	it("persists /toolsteer mode block", async () => {
		await load();
		let commandHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
		piToolSteer({
			on: () => () => {},
			registerCommand: (_name: string, options: { handler: typeof commandHandler }) => {
				commandHandler = options.handler;
			},
			getActiveTools: () => activeTools,
			getAllTools: () => ALL_TOOLS.map((name) => ({ name })),
			setActiveTools: (names: string[]) => {
				activeTools = names;
			},
		} as never);
		notifications = [];
		await commandHandler!("mode block", makeCtx());
		expect(JSON.parse(readFileSync(join(dir, "toolsteer.json"), "utf8")).mode).toBe("block");
	});
});
