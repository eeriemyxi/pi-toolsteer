/**
 * Structural detectors for shell commands that a regex describes badly.
 *
 * The only detector so far catches interpreter scripts (`python3 - <<'EOF'`, `node -e "..."`)
 * that write files. Those bodies are arbitrary code spread over many lines, so a regex cannot
 * tell a file rewrite from a read-only transform — a small scanner can: find a command position
 * that invokes an interpreter with inline code, then look for a file-mutating call in that code.
 */
import { PYTHON_OR_JS_WRITE_HINT } from "../rules/index.ts";

export interface DetectorFinding {
	/** Pi tool that should have been used instead. */
	tool: string;
	/** Extra explanation appended to the rule message. */
	detail: string;
	/**
	 * Rule message for this finding. A detector can pick a different tool per hit, so the
	 * message has to follow the tool: `edit` for a scripted rewrite, `bash` for a script that
	 * shells out.
	 */
	message: string;
}

/** Interpreters that accept a script on stdin (`-`) or inline (`-c`, `-e`, `--eval`). */
const INTERPRETER =
	/^(?:python[0-9.]*|pypy[0-9.]*|node|nodejs|deno|bun|tsx|ts-node|ruby|irb|perl[0-9.]*|php|lua[0-9.]*|rscript|osascript)$/i;

/** Words that run another program and must be skipped before looking for the interpreter. */
const SHELL_WRAPPERS = new Set(["sudo", "env", "command", "time", "nohup", "exec", "nice", "xargs"]);

/** Indicators that the script mutates the filesystem, with a human-readable label. */
const MUTATORS: Array<[RegExp, string]> = [
	// python: open("f", "w"), open(path, mode="a"), open(os.path.join(a, b), "w+")
	// The quoted string after the comma must be a mode, not just any string containing "a".
	[/\bopen\s*\((?:[^()]|\([^()]*\))*,\s*(?:mode\s*=\s*)?["'][rwaxbtU]{0,2}[wax+][rwaxbtU]{0,2}["']/, 'open(..., "w")'],
	[/\.write_text\s*\(|\.write_bytes\s*\(|\.writelines\s*\(/, ".write_text()"],
	// js/ts: fs.writeFileSync, fs.appendFile, Deno.writeTextFile
	[/\b(?:writeFile|writeFileSync|appendFile|appendFileSync|copyFileSync|writeTextFile)\s*\(/, "writeFileSync()"],
	// ruby/perl: File.write, IO.write, File.open("f", "w")
	[/\b(?:File|IO)\.write\b/, "File.write"],
	[/\bFile\.open\s*\((?:[^()]|\([^()]*\))*,\s*["'][rwaxbtU]{0,2}[wax+][rwaxbtU]{0,2}["']/, 'File.open(..., "w")'],
	// deletes, moves and copies: silently destructive
	[
		/\b(?:os\.(?:remove|unlink|rename|replace|rmdir)|shutil\.(?:rmtree|move|copy\w*)|fs\.(?:unlink|rename|rm)\w*|FileUtils\.\w+)\s*\(/,
		"os.remove()/os.rename()",
	],
	// shelling out from the script: the shell commands belong in `bash` directly
	[/\bsubprocess\b|\bos\.system\s*\(|\bchild_process\b|\bexecSync\s*\(|\bspawnSync\s*\(|\bsystem\s*\(/, "subprocess"],
	[/\bfileinput\.\w+|\binplace\s*=\s*(?:1|true)\b/, "fileinput in-place rewrite"],
];

/**
 * A script that embeds a shell command only counts when it also has a way to run one. Without
 * this pairing, a script that merely *mentions* `sed -i` in a string (a linter, a test of a
 * command matcher) reads as an in-place edit.
 */
const SHELL_OUT = /\bsubprocess\b|\bos\.system\s*\(|\bchild_process\b|\bexecSync\s*\(|\bspawnSync\s*\(|\bsystem\s*\(|`/;
const IN_PLACE_EDIT = /\bsed\s+-i\b|\bperl\s+-i\b|\btee\s+\S+/;

/** `.write(` alone is usually stdout; only count it when the target looks like a file handle. */
const FILE_WRITE_METHOD = /(?<!\bstd(?:out|err))\b(?:fh|fp|file|f|out|dest|target|handle|writer|w)\w*\.write\s*\(/;

const STDOUT_WRITES = /\bstd(?:out|err)\.write\s*\(/g;

function firstWord(text: string): string {
	const match = /^[ \t]*(\S+)/.exec(text);
	return match ? match[1] : "";
}

/** Skip `sudo`, `env`, `nice -n 5`, and leading `NAME=value` words to reach the real program. */
function unwrapWords(text: string): string {
	let rest = text;
	for (let i = 0; i < 4; i++) {
		const word = firstWord(rest);
		if (!word) return rest;
		const bare = word.replace(/^["']|["']$/g, "");
		if (!SHELL_WRAPPERS.has(bare)) break;
		rest = rest.slice(rest.indexOf(word) + word.length);
		rest = rest.replace(/^[ \t]+(?:-[-\w]+|\d+)[ \t]*/u, "").replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*[ \t]+)*/u, "");
	}
	return rest;
}

/**
 * Offsets where a new command can start: the input, and the position after each unquoted
 * `;`, `&&`, `||`, `|`, `&`, newline, or `(`. Redirection operators (`2>&1`, `>|`) do not
 * start a command. Quote and escape aware, so `echo "a; b"` yields one span.
 */
export function commandStartOffsets(command: string): number[] {
	const starts = [0];
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") {
				i++;
				continue;
			}
			if (ch === '"') inDouble = false;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			continue;
		}
		if (ch === "\\") {
			i++;
			continue;
		}
		if (ch !== "\n" && ch !== ";" && ch !== "|" && ch !== "&" && ch !== "(") continue;

		let j = i + 1;
		while (j < command.length && (command[j] === ";" || command[j] === "|" || command[j] === "&")) j++;
		const previous = command[i - 1];
		const next = command[i + 1];
		const isRedirection =
			previous === ">" || (ch === "&" && next === ">") || (ch === "|" && previous === ">");
		if (!isRedirection) starts.push(j);
		i = j - 1;
	}
	return starts;
}

/** Whether the tail feeds code to the interpreter (stdin script, `-c`, `-e`, or a heredoc). */
function hasInlineScript(tail: string, program: string): boolean {
	if (/<<[-~]?["']?\w*["']?/.test(tail)) return true;
	const rest = tail.slice(tail.indexOf(program) + program.length);
	const isPerl = /^perl/i.test(program);
	const inlineFlags = isPerl
		? /(?:^|[ \t])-[-\w]*[eE](?:[ \t]|$)/
		: /(?:^|[ \t])(?:-c|-e|--eval|--exec|-|--)(?:[ \t]|$)/;
	return inlineFlags.test(rest);
}

/**
 * Whether the command runs an interpreter with inline code that mutates files.
 * Read-only scripts (parsing JSON, transforming stdout, `-m module`, `script.py`) pass.
 */
export function detectInterpreterWrite(command: string): DetectorFinding | undefined {
	for (const offset of commandStartOffsets(command)) {
		const tail = unwrapWords(command.slice(offset));
		const program = firstWord(tail).replace(/^["']|["']$/g, "");
		if (!program) continue;
		const bare = program.replace(/\d+(?:\.\d+)*$/, "");
		if (!INTERPRETER.test(program) && !INTERPRETER.test(bare)) continue;
		// `python3 -m module`, `python3 script.py`, `node build.js`: ordinary commands.
		if (!hasInlineScript(tail, program)) continue;

		const mutator = MUTATORS.find(([pattern]) => pattern.test(tail));
		const shelledOutEdit = mutator === undefined && SHELL_OUT.test(tail) && IN_PLACE_EDIT.test(tail);
		const fileWrite =
			mutator === undefined && !shelledOutEdit && FILE_WRITE_METHOD.test(tail.replace(STDOUT_WRITES, ""));
		if (!mutator && !shelledOutEdit && !fileWrite) continue;

		const evidence = mutator ? mutator[1] : shelledOutEdit ? "shelled-out in-place edit" : ".write()";
		// Shelling out from inside a script is a `bash` call wearing a costume.
		const tool = evidence === "subprocess" || shelledOutEdit ? "bash" : "edit";
		const message =
			tool === "bash"
				? "Use the `bash` tool instead of shelling out from inside an inline interpreter script."
				: `Use the \`edit\` tool instead of rewriting files inside an interpreter script. ${PYTHON_OR_JS_WRITE_HINT}`;
		return { tool, detail: `Detected ${evidence} inside an inline ${bare} script.`, message };
	}
	return undefined;
}
