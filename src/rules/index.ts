/**
 * Default rule set for pi-toolsteer.
 *
 * A rule says: "a shell command that looks like this should have been a built-in tool call."
 * Rules are evaluated in order; the first one whose suggested tool is available and whose
 * matcher hits wins, exactly like Oh My Pi's bash interceptor.
 */
import { OMP_RULES } from "./omp-rules.ts";

/** Built-in structural checks for commands a single regex expresses badly. */
export type DetectorId = "interpreter-write";

export interface Rule {
	/** Stable id, used by `disableRules` and by stats. */
	id: string;
	/** Pi tool the model should call instead. The rule is dormant when that tool is inactive. */
	tool: string;
	/** Regex tested against the whole command and against each independent shell segment. */
	pattern?: string;
	/** Regex flags. Defaults to none (case-sensitive, like Oh My Pi). */
	flags?: string;
	/** Structural check instead of `pattern`. */
	detector?: DetectorId;
	/**
	 * Test only the whole command (and its wrapper-stripped forms), never the individual
	 * segments. For rules whose tool cannot feed a pipe: `ls | wc -l` needs the shell.
	 */
	wholeCommandOnly?: boolean;
	/**
	 * Regex that turns this rule off for a command: the shell feature it depends on cannot be
	 * reproduced by the suggested tool, so the correction would be wrong. Tested against the
	 * whole command, never against a single segment.
	 */
	skipPattern?: string;
	/** One-line explanation used as the block reason. */
	message: string;
}

/** Extra tool-usage guidance appended to a block reason for specific tools. */
export const TOOL_HINTS: Record<string, string> = {
	read: "`read` takes `path` plus optional `offset`/`limit`; call it once per file (parallel calls are fine).",
	grep: "`grep` takes `pattern` plus optional `path`, `glob`, `ignoreCase`, `context` and `limit`; it reports file, line and match so the user can jump to it.",
	find: "`find` takes a glob `pattern` plus optional `path` and `limit`.",
	ls: "`ls` takes `path` plus optional `limit`.",
	edit: "`edit` takes `path` and `edits: [{ oldText, newText }]` - several disjoint edits in one call, each `oldText` an exact, unique match.",
	write: "`write` takes `path` and `content` and replaces the whole file; use `edit` for targeted changes.",
	bash: "`bash` takes `command` plus optional `timeout`.",
	powershell: "`powershell` takes `command` plus optional `timeout`.",
};

/**
 * The extra line for a scripted rewrite: no diff, no exact-match guarantee.
 */
export const PYTHON_OR_JS_WRITE_HINT =
	"A scripted rewrite leaves no diff for the user to review and silently loses the exact-match guarantee.";

/**
 * Rules about rewriting content, where a script can genuinely beat the built-in tools: a bulk
 * rename, a regex sweep over many files, a conditional transform. Corrections for these carry an
 * extra line saying so, so steering never becomes "static tools only".
 */
export const SCRIPT_RULES: ReadonlySet<string> = new Set([
	"interp-script-write",
	"edit-sed",
	"edit-perl",
	"edit-awk",
	"write-redirect",
]);

/**
 * The closing line for a rewrite correction. Deliberately explicit about when a script wins and
 * how to do it on purpose: a script in a file is never flagged, so the honest advice costs
 * nothing, and the marker keeps an inline one-line script possible when it really is shorter.
 */
export function scriptAdvice(marker: string | null): string {
	return (
		"A script does beat these tools for bulk, conditional or regex-shaped work across many files: " +
		"put it in a file with `write` and run that file (a script file is never flagged)" +
		(marker ? `, or lead an inline command with \`${marker}: why\`.` : ".")
	);
}

/**
 * Precision guards for rules that came from Oh My Pi. Their patterns stay byte-identical to
 * upstream (their test table still describes them); these extra regexes switch a rule off where a
 * shell flag or a downstream filter does something the tool cannot do, which is the difference
 * between a useful correction and a wrong one.
 */
const PI_SKIP_PATTERNS: Record<string, string> = {
	// `grep -c`/`-o`/`-v`/`-L` and `--type` have no equivalent; a pipe into a shell text tool
	// transforms output the tool returns raw.
	"search-text":
		"\\b(?:grep|rg|ripgrep|ag|ack)\\b[^|;&\\n]*(?:\\s-[A-Za-z]*[covL][A-Za-z]*\\b|--type\\b)" +
		"|\\b(?:grep|rg|ripgrep|ag|ack)\\b[^|;&\\n]*\\|\\s*(?:cut|sort|uniq|wc|awk|tr|jq|column|xargs)\\b",
	// `head -c`/`tail -c` read bytes, and a pipe into a text tool is not a plain read.
	"read-file":
		"\\b(?:cat|head|tail|less|more)\\b[^|;&\\n]*\\|\\s*(?:cut|sort|uniq|wc|awk|tr|jq|column|xargs)\\b" +
		"|\\b(?:head|tail)\\s+-[A-Za-z]*c\\b",
	// `-printf`, `-prune` and `-exec` are find's own output and traversal controls.
	"find-files": "\\b(?:find|fd|locate)\\b[^|;&\\n]*(?:-printf|-prune|-exec)\\b",
};

/**
 * Rules specific to Pi, then the Oh My Pi port (patterns unchanged, with the Pi-only precision
 * guards above), then Pi-only additions that have no upstream equivalent.
 */
export const DEFAULT_RULES: readonly Rule[] = [
	// --- interpreter scripts that mutate files ------------------------------------------------
	// The one case Oh My Pi's rules miss and the reason this extension exists: a model that
	// rewrites files through `python3 - <<'EOF'` / `node -e` instead of `edit`.
	{
		id: "interp-script-write",
		tool: "edit",
		detector: "interpreter-write",
		message: `Use the \`edit\` tool instead of rewriting files inside an interpreter script. ${PYTHON_OR_JS_WRITE_HINT}`,
	},
	// `rg --files` lists files; that is the `find` tool's job, not `grep`'s.
	{
		id: "find-rg-files",
		tool: "find",
		pattern: "^[ \\t]*rg[ \\t]+(?:--files|--files-with-matches|-l)(?:[ \\t]|$)",
		message:
			"Use the `find` tool instead of `rg --files`/`rg -l`. It returns paths the user can open, without content noise.",
	},

	// --- Oh My Pi port ------------------------------------------------------------------------
	...OMP_RULES.map((rule) => {
		const skipPattern = PI_SKIP_PATTERNS[rule.id];
		return skipPattern ? { ...rule, skipPattern } : rule;
	}),

	// --- Pi-only additions --------------------------------------------------------------------
	// A bare listing has a better renderer than raw `ls` output.
	{
		id: "list-directory",
		tool: "ls",
		wholeCommandOnly: true,
		pattern: "^[ \\t]*ls(?:[ \\t]+-[-\\w]+)*(?:[ \\t]+[^|;&<>]*)?[ \\t]*$",
		message: "Use the `ls` tool instead of `ls`. It lists a directory with sizes and respects .gitignore.",
	},
	// `tree` draws the same tree `ls` reports, without the sizes or the .gitignore handling.
	{
		id: "tree",
		tool: "ls",
		wholeCommandOnly: true,
		pattern: "^[ \\t]*tree\\b",
		message: "Use the `ls` tool instead of tree. It lists a directory with sizes and respects .gitignore.",
	},
	// `bat`, `nl` and `tac` are readers with no gain over `read`.
	{
		id: "read-file-ext",
		tool: "read",
		pattern: "^[ \\t]*(?:bat|batcat|nl|tac)\\b",
		message: "Use the `read` tool instead of bat/nl/tac. It returns line-numbered content, paginates large files, and renders images.",
	},
	// Viewers that only make sense on a human's screen; `read` renders the image for the model.
	{
		id: "read-image",
		tool: "read",
		flags: "i",
		pattern:
			"^[ \\t]*(?:open|xdg-open|feh|eog|chafa|imgcat|display)\\b[^\\n]*\\.(?:png|jpe?g|gif|webp|bmp)\\b",
		message: "Use the `read` tool to open an image - it renders the file for the model.",
	},
	// `sed -n` prints a range; `read` returns the same lines with line numbers. After `edit-sed`,
	// so `sed -i` and friends stay an edit and only a quiet range read lands here. A range cut
	// to columns or batched with `echo` labels stays shell work.
	{
		id: "sed-read",
		tool: "read",
		pattern: "^[ \\t]*sed[ \\t]+(?:-[A-Za-z]*(?<![iI])n[A-Za-z]*\\b|--quiet\\b|--silent\\b)",
		skipPattern:
			"\\bsed\\b[^|;&\\n]*\\|\\s*(?:cut|fold|awk|tr|tail)\\b" +
			"|\\bsed\\b[^|;&\\n]*;\\s*(?:echo|printf)\\b" +
			"|\\bsed\\b[^|;&\\n]*;[^|;&\\n]*\\bsed\\b",
		message:
			"Use the `read` tool instead of sed -n. It takes `offset` and `limit`, so `read` on a range returns line numbers without printing the rest of the file.",
	},
	// A plain `find`/`fd`/`locate` lists paths, which is the `find` tool. After `find-files`, so
	// a `-name`/`-type` search keeps its more specific message.
	{
		id: "find-any",
		tool: "find",
		pattern: "^[ \\t]*(?:find|fd|locate)\\b",
		skipPattern: PI_SKIP_PATTERNS["find-files"],
		message:
			"Use the `find` tool instead of find/fd. It takes a glob `pattern` plus optional `path`, respects .gitignore, and returns paths instead of shell-formatted hits.",
	},
	// `tee` writes a file from a pipe; `write` (or `edit` to append) does it with a diff.
	{
		id: "write-tee",
		tool: "write",
		pattern:
			"(?:\\||^)[ \\t]*(?:sudo[ \\t]+)?tee[ \\t]+(?!-(?:[-a-z]*[ \\t]+)*\\/dev\\/null\\b)(?!(?:-[-a-z]*[ \\t]+)*\\/dev\\/null\\b)",
		message:
			"Use the `write` tool instead of tee. `write` replaces the whole file; for an append use `edit` to insert after the last line.",
	},
];
