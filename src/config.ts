/**
 * Configuration: defaults, JSON file loading (global + project-local), and persistence of the
 * on/off toggle.
 *
 * Global:  `$PI_CODING_AGENT_DIR/toolsteer.json` (usually `~/.pi/agent/...`)
 * Project: `<cwd>/.pi/toolsteer.json` — only read when the project is trusted.
 *
 * Every field is optional. Arrays merge (global first, then project); scalars and the user
 * rule list are overridden by the project file.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_RULES, type Rule } from "./rules/index.ts";

export interface ToolsteerConfig {
	/** Master switch. `/toolsteer off` persists this. */
	enabled: boolean;
	/**
	 * `steer` (default) lets the command run and appends a correction to its output, so the
	 * model reaches for the built-in tool next time. `warn` only tells the user. `block`
	 * refuses the call and returns the correction as a tool error (Oh My Pi's behaviour).
	 */
	mode: "steer" | "warn" | "block";
	/** Shell tool names this extension inspects. */
	tools: string[];
	/** Ids of built-in rules to switch off. */
	disableRules: string[];
	/** Extra regex rules, evaluated before the built-in ones. */
	rules: Rule[];
	/** Regexes that let a whole command through untouched. */
	allowPatterns: string[];
	/**
	 * Leading comment that lets one command through; `null` disables the escape hatch. Whatever
	 * follows the marker (`# td-allow: bulk rename over 40 files`) is the author's reason, shown
	 * in the UI and in `/toolsteer status`.
	 */
	allowMarker: string | null;
	/** Show a UI notification each time a call is flagged. */
	notify: boolean;
	/**
	 * Notify on every flagged call. Off by default: each rule notifies once per session, since a
	 * repeated toast for a habit the model already ignored only gets in the user's way.
	 */
	notifyEachCall: boolean;
	/**
	 * Notes a single rule may add per session: the first carries the usage hint, later ones are one
	 * line, and nothing is added once the budget is spent. Hits are still counted. `0` is unlimited.
	 */
	maxNotesPerRule: number;
	/** Show a UI notification when a command bypasses the rules with `allowMarker`. */
	notifyBypass: boolean;
	/**
	 * Appended to corrections for rewrite rules: explains that a script *is* the better tool for
	 * bulk/conditional/regex work, and how to do that deliberately (script file, or the marker).
	 */
	vetoHint: boolean;
	/** Keep a blocked-call counter in the footer status area. */
	statusLine: boolean;
	/** Append a short tool-usage paragraph to the system prompt each run. */
	systemPromptNudge: boolean;
	/**
	 * Activate the tools the enabled rules point at (`grep`, `find`, `ls`) when they are not
	 * already active. A rule whose tool is inactive never fires, and Pi's default tool set is
	 * only read/bash/edit/write.
	 */
	ensureSuggestedTools: boolean;
}

export const DEFAULT_CONFIG: ToolsteerConfig = {
	enabled: true,
	mode: "steer",
	tools: ["bash", "powershell"],
	disableRules: [],
	rules: [],
	allowPatterns: [],
	allowMarker: "# td-allow",
	notify: true,
	notifyEachCall: false,
	maxNotesPerRule: 3,
	notifyBypass: true,
	vetoHint: true,
	statusLine: true,
	systemPromptNudge: true,
	ensureSuggestedTools: true,
};

export interface ConfigFileState {
	path: string;
	state: "loaded" | "missing" | "invalid";
	error?: string;
}

export interface LoadedConfig {
	config: ToolsteerConfig;
	/** Effective rule list: user rules first, then enabled built-in rules. */
	rules: Rule[];
	files: ConfigFileState[];
	warnings: string[];
}

/** The Pi agent config directory, honoring `--agent-dir` / `PI_CODING_AGENT_DIR`. */
export function agentDir(): string {
	const env = process.env.PI_CODING_AGENT_DIR;
	if (env) return resolve(env.replace(/^~(?=$|\/)/, homedir()));
	return join(homedir(), ".pi", "agent");
}

export function globalConfigPath(): string {
	return join(agentDir(), "toolsteer.json");
}

export function projectConfigPath(cwd: string): string {
	return join(cwd, ".pi", "toolsteer.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonFile(path: string): { value?: Record<string, unknown>; state: ConfigFileState } {
	if (!existsSync(path)) return { state: { path, state: "missing" } };
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(parsed)) {
			return { state: { path, state: "invalid", error: "expected a JSON object" } };
		}
		return { value: parsed, state: { path, state: "loaded" } };
	} catch (error) {
		return { state: { path, state: "invalid", error: error instanceof Error ? error.message : String(error) } };
	}
}

const RULE_KEYS = new Set(["id", "tool", "pattern", "flags", "detector", "skipPattern", "message"]);

/** Validate user-supplied rules; a bad rule is dropped with a warning instead of breaking the session. */
function normalizeRules(raw: unknown, origin: string, warnings: string[]): Rule[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		warnings.push(`${origin}: "rules" must be an array of rule objects`);
		return [];
	}
	const rules: Rule[] = [];
	raw.forEach((entry: unknown, index: number) => {
		const where = `${origin}: rules[${index}]`;
		if (!isRecord(entry)) {
			warnings.push(`${where} is not an object`);
			return;
		}
		const unknownKeys = Object.keys(entry).filter((key) => !RULE_KEYS.has(key));
		if (unknownKeys.length > 0) warnings.push(`${where} has unknown keys: ${unknownKeys.join(", ")}`);

		const tool = typeof entry.tool === "string" ? entry.tool.trim() : "";
		const message = typeof entry.message === "string" ? entry.message.trim() : "";
		const pattern = typeof entry.pattern === "string" ? entry.pattern : undefined;
		const detector = typeof entry.detector === "string" ? entry.detector : undefined;
		const skipPattern = typeof entry.skipPattern === "string" ? entry.skipPattern : undefined;
		if (!tool || !message) {
			warnings.push(`${where} needs both "tool" and "message"`);
			return;
		}
		if (!pattern && !detector) {
			warnings.push(`${where} needs a "pattern" (or "detector": "interpreter-write")`);
			return;
		}
		if (pattern) {
			try {
				new RegExp(pattern, typeof entry.flags === "string" ? entry.flags : "");
			} catch (error) {
				warnings.push(`${where} has an invalid pattern: ${error instanceof Error ? error.message : String(error)}`);
				return;
			}
		}
		if (skipPattern) {
			try {
				new RegExp(skipPattern);
			} catch (error) {
				warnings.push(`${where} has an invalid skipPattern: ${error instanceof Error ? error.message : String(error)}`);
				return;
			}
		}
		const rule: Rule = {
			id: typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `user-rule-${index + 1}`,
			tool,
			message,
		};
		if (pattern) rule.pattern = pattern;
		if (typeof entry.flags === "string") rule.flags = entry.flags;
		if (skipPattern) rule.skipPattern = skipPattern;
		if (detector === "interpreter-write") rule.detector = detector;
		rules.push(rule);
	});
	return rules;
}

function stringArray(raw: unknown, field: string, origin: string, warnings: string[]): string[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
		warnings.push(`${origin}: "${field}" must be an array of strings`);
		return undefined;
	}
	return raw.map((item) => (item as string).trim()).filter(Boolean);
}

function applyFile(
	target: ToolsteerConfig,
	raw: Record<string, unknown>,
	origin: string,
	warnings: string[],
	userRules: Rule[],
): void {
	if (typeof raw.enabled === "boolean") target.enabled = raw.enabled;
	if (raw.mode === "steer" || raw.mode === "warn" || raw.mode === "block") target.mode = raw.mode;
	if (typeof raw.allowMarker === "string" || raw.allowMarker === null) target.allowMarker = raw.allowMarker;
	if (typeof raw.notify === "boolean") target.notify = raw.notify;
	if (typeof raw.notifyEachCall === "boolean") target.notifyEachCall = raw.notifyEachCall;
	if (typeof raw.notifyBypass === "boolean") target.notifyBypass = raw.notifyBypass;
	if (typeof raw.vetoHint === "boolean") target.vetoHint = raw.vetoHint;
	if (typeof raw.statusLine === "boolean") target.statusLine = raw.statusLine;
	if (typeof raw.systemPromptNudge === "boolean") target.systemPromptNudge = raw.systemPromptNudge;
	if (typeof raw.ensureSuggestedTools === "boolean") target.ensureSuggestedTools = raw.ensureSuggestedTools;

	const tools = stringArray(raw.tools, "tools", origin, warnings);
	if (tools) target.tools = tools;

	if (raw.maxNotesPerRule !== undefined) {
		if (Number.isInteger(raw.maxNotesPerRule) && (raw.maxNotesPerRule as number) >= 0) {
			target.maxNotesPerRule = raw.maxNotesPerRule as number;
		} else {
			warnings.push(`${origin}: "maxNotesPerRule" must be a whole number of notes, 0 for no limit`);
		}
	}

	const disableRules = stringArray(raw.disableRules, "disableRules", origin, warnings);
	if (disableRules) target.disableRules = [...target.disableRules, ...disableRules];

	const allowPatterns = stringArray(raw.allowPatterns, "allowPatterns", origin, warnings);
	if (allowPatterns) {
		for (const pattern of allowPatterns) {
			try {
				new RegExp(pattern);
			} catch (error) {
				warnings.push(`${origin}: allowPatterns entry is not a valid regex: ${pattern} (${String(error)})`);
				continue;
			}
			target.allowPatterns.push(pattern);
		}
	}

	userRules.push(...normalizeRules(raw.rules, origin, warnings));
}

/** Load the effective config for a session. */
export function loadConfig(cwd: string, projectTrusted: boolean): LoadedConfig {
	const config: ToolsteerConfig = { ...DEFAULT_CONFIG, tools: [...DEFAULT_CONFIG.tools] };
	const userRules: Rule[] = [];
	const files: ConfigFileState[] = [];
	const warnings: string[] = [];

	const global = readJsonFile(globalConfigPath());
	files.push(global.state);
	if (global.value) applyFile(config, global.value, "global config", warnings, userRules);

	const projectPath = projectConfigPath(cwd);
	if (projectTrusted) {
		const project = readJsonFile(projectPath);
		files.push(project.state);
		if (project.value) applyFile(config, project.value, "project config", warnings, userRules);
	}

	const disabled = new Set(config.disableRules);
	const knownIds = new Set(DEFAULT_RULES.map((rule) => rule.id));
	for (const id of disabled) {
		if (!knownIds.has(id)) warnings.push(`disableRules: no built-in rule named "${id}"`);
	}

	const rules: Rule[] = [...userRules, ...DEFAULT_RULES.filter((rule) => !disabled.has(rule.id))];
	config.rules = userRules;
	return { config, rules, files, warnings };
}

/** Merge a patch into the global config file, keeping fields this extension does not know. */
export function saveGlobalConfig(patch: Record<string, unknown>): { path: string; error?: string } {
	const path = globalConfigPath();
	const temp = `${path}.tmp`;
	try {
		const existing = readJsonFile(path);
		const next: Record<string, unknown> = { ...(existing.value ?? {}), ...patch };
		mkdirSync(dirname(path), { recursive: true });
		// Write then rename: a crash mid-write cannot leave a truncated config behind.
		writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
		renameSync(temp, path);
		return { path };
	} catch (error) {
		return { path, error: error instanceof Error ? error.message : String(error) };
	}
}
