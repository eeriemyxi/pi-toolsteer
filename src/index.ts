/**
 * pi-toolsteer — a port of Oh My Pi's bash interceptor to Pi.
 *
 * Shell calls that duplicate a built-in tool are blocked from the `tool_call` event, so the
 * model gets a tool error naming the tool it should have called. Rules come from
 * `~/.pi/agent/toolsteer.json` and (when trusted) `.pi/toolsteer.json`.
 *
 * Commands: `/toolsteer [status|on|off|toggle|rules|reload|test <command>]`.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ToolsteerConfig, type LoadedConfig, loadConfig, saveGlobalConfig } from "./config.ts";
import { findViolations, formatReason, formatSteerNote, isAllowed, stripAllowMarker, type Violation } from "./matcher/index.ts";
import { type Rule, SCRIPT_RULES, scriptAdvice, TOOL_HINTS } from "./rules/index.ts";

const STATUS_KEY = "pi-toolsteer";

/** First sentence of a message, flattened, so a bullet stays one line. */
function firstSentence(message: string): string {
	return message.replace(/\s+/g, " ").split(/(?<=\.)\s/)[0];
}

/**
 * The shell alternatives a tool replaces, read off its rule messages (`Use the `read` tool instead
 * of cat/head/tail.`). Deriving them keeps the nudge in step with the rules instead of asking for
 * a second hand-kept list.
 */
function nudgeAlternatives(rule: Rule): string | undefined {
	const sentence = firstSentence(rule.message);
	const match = /^Use the `([a-z_]+)` tool instead of (.+?)\.$/.exec(sentence);
	if (!match || match[1] !== rule.tool) return undefined;
	return match[2].trim();
}

/**
 * Built from the enabled rules and the active tool set, so it never names a tool that is off, and
 * one line per tool: fifteen near-identical sentences taught the model about as much as six do,
 * at twice the prompt cost.
 */
function buildNudge(
	rules: readonly Rule[],
	activeTools: readonly string[],
	options: { mode: ToolsteerConfig["mode"]; allowMarker: string | null; vetoHint: boolean },
): string | undefined {
	const alternatives = new Map<string, string[]>();
	for (const rule of rules) {
		if (!activeTools.includes(rule.tool)) continue;
		const alt = nudgeAlternatives(rule);
		if (!alt) continue;
		const list = alternatives.get(rule.tool) ?? [];
		if (!list.includes(alt)) list.push(alt);
		alternatives.set(rule.tool, list);
	}
	if (alternatives.size === 0) return undefined;

	const consequence =
		options.mode === "block"
			? "are refused with a tool error naming the tool to call instead"
			: options.mode === "steer"
				? "still run, and a correction naming the better tool is appended to their output"
				: "still run; the user is told which tool would have been better";

	const lines = [
		"## Tool steering",
		`Shell commands that duplicate a built-in tool ${consequence}:`,
		...[...alternatives.entries()].map(([tool, list]) => `- \`${tool}\` instead of ${list.join(", ")}`),
	];
	// The bash tool description an installed extension may add tells the model to search with
	// `rg -n`; say plainly what the structured tool gives it for the same query.
	if (alternatives.has("grep")) {
		lines.push(
			"If the bash tool description suggests `rg -n` for text search, the `grep` tool returns the same " +
				"file, line and match with `glob`, `context` and `limit`, and without shell quoting.",
		);
	}
	lines.push("For a one-off change prefer the built-in tool - it leaves a reviewable diff.");
	if (options.vetoHint) {
		lines.push(
			"When the work is bulk, conditional or regex-shaped across many files, a script is the better " +
				"tool: write it to a file with `write` and run that file (a script file is never flagged)" +
				(options.allowMarker ? `, or lead a one-line inline script with \`${options.allowMarker}: why\`.` : "."),
		);
	}
	lines.push("Use `bash` for builds, tests, git, package managers, and processes.");
	return lines.join("\n");
}

/**
 * Steering must not become "static tools only": a bulk rename or a regex sweep over many files is
 * genuinely cheaper as a script, so rewrite rules close with how to do that on purpose.
 */
function scriptFooter(config: ToolsteerConfig, violations: readonly Violation[]): string | undefined {
	if (!config.vetoHint) return undefined;
	if (!violations.some((violation) => SCRIPT_RULES.has(violation.ruleId))) return undefined;
	return scriptAdvice(config.allowMarker);
}

interface Bypass {
	command: string;
	reason?: string;
}

interface Stats {
	/** Calls that matched a rule (steered, warned, or blocked). */
	flagged: number;
	blocked: number;
	allowed: number;
	/** Rule hits this session that were counted but deliberately left without a note. */
	suppressed: number;
	byRule: Map<string, number>;
	/** Commands that skipped the rules through the marker, newest last. */
	bypassed: Bypass[];
}

/**
 * Split the violations into the ones this call may still be told about, and the tools that get a
 * usage hint. The first note for a rule carries the hint, later ones are the message alone, and
 * after `maxNotesPerRule` the rule goes quiet: the hit still counts, but the model has heard it.
 * A hint is per tool, not per rule: `read-file` and `sed-read` both point at `read`.
 */
function budgetNotes(
	violations: readonly Violation[],
	seen: Map<string, number>,
	max: number,
	hintedTools: Set<string>,
): { notes: Violation[]; hinted: Set<string> } {
	const notes: Violation[] = [];
	const hinted = new Set<string>();
	for (const violation of violations) {
		const count = (seen.get(violation.ruleId) ?? 0) + 1;
		seen.set(violation.ruleId, count);
		if (max > 0 && count > max) continue;
		notes.push(violation);
		if (hintedTools.has(violation.tool)) continue;
		hintedTools.add(violation.tool);
		hinted.add(violation.tool);
	}
	return { notes, hinted };
}

/** The hints for a note: only the tools being named for the first time in this session. */
function hintsFor(tools: ReadonlySet<string>): Record<string, string> {
	const hints: Record<string, string> = {};
	for (const tool of tools) if (TOOL_HINTS[tool]) hints[tool] = TOOL_HINTS[tool] as string;
	return hints;
}

export default function piToolSteer(pi: ExtensionAPI): void {
	let loaded: LoadedConfig = loadConfig(process.cwd(), false);
	const stats: Stats = { flagged: 0, blocked: 0, allowed: 0, suppressed: 0, byRule: new Map(), bypassed: [] };
	/**
	 * Flagged calls waiting for their result, so `steer` can attach the correction to the output
	 * the model is about to read. Keyed by tool call id: parallel calls stay separate. A compound
	 * command keeps every rule it broke, so `sed -i … && cat …` is corrected for both.
	 */
	const pending = new Map<string, { violations: Violation[]; footer?: string; hints: Record<string, string> }>();
	/** Notes already added per rule this session, tools already hinted, and rules already reported. */
	const noteCount = new Map<string, number>();
	const hintedTools = new Set<string>();
	const reported = new Set<string>();

	const reload = (cwd: string, projectTrusted: boolean): void => {
		loaded = loadConfig(cwd, projectTrusted);
	};

	const renderStatus = (ctx: ExtensionContext): void => {
		if (!loaded.config.statusLine || !ctx.hasUI) return;
		ctx.ui.setStatus(STATUS_KEY, loaded.config.enabled ? `🛡 ${stats.flagged}` : undefined);
	};

	const report = (ctx: ExtensionContext, violations: readonly Violation[]): void => {
		if (!loaded.config.notify || !ctx.hasUI) return;
		// A refusal is news every time; a repeated steer is not. One toast per rule per session
		// unless the user asks for each call.
		const announce = loaded.config.notifyEachCall || loaded.config.mode === "block"
			? violations
			: violations.filter((item) => {
					if (reported.has(item.ruleId)) return false;
					reported.add(item.ruleId);
					return true;
				});
		if (announce.length === 0) return;
		const verb = loaded.config.mode === "block" ? "blocked" : loaded.config.mode === "warn" ? "warned" : "steered";
		const rules = announce.map((item) => `${item.ruleId} → ${item.tool}`).join(", ");
		ctx.ui.notify(`pi-toolsteer: ${verb} ${rules}`, "warning");
	};

	/** A rule whose tool is inactive never fires; add those tools to the declared set. */
	const ensureSuggestedTools = (): string[] => {
		if (!loaded.config.enabled || !loaded.config.ensureSuggestedTools) return [];
		const known = new Set(pi.getAllTools().map((tool) => tool.name));
		const active = pi.getActiveTools();
		const wanted = [...new Set(loaded.rules.map((rule) => rule.tool))].filter(
			(name) => known.has(name) && !active.includes(name),
		);
		if (wanted.length === 0) return [];
		pi.setActiveTools([...active, ...wanted]);
		return wanted;
	};

	/** Activate rule tools for the UI and tell the user what was added. */
	const activateForUi = (ctx: ExtensionContext): void => {
		const activated = ensureSuggestedTools();
		if (ctx.hasUI && activated.length > 0) {
			ctx.ui.notify(`pi-toolsteer: activated ${activated.join(", ")} so their rules can fire`, "info");
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		reload(ctx.cwd, ctx.isProjectTrusted());
		noteCount.clear();
		hintedTools.clear();
		reported.clear();
		activateForUi(ctx);
		renderStatus(ctx);
		if (ctx.hasUI) {
			for (const warning of loaded.warnings) ctx.ui.notify(`pi-toolsteer: ${warning}`, "warning");
			const invalid = loaded.files.filter((file) => file.state === "invalid");
			for (const file of invalid) {
				ctx.ui.notify(`pi-toolsteer: ignoring ${file.path}: ${file.error ?? "invalid JSON"}`, "warning");
			}
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		pending.clear();
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	// Teach the rule set up front: a correction the model reads before acting beats one after.
	pi.on("before_agent_start", async (_event, ctx) => {
		if (!loaded.config.enabled || !loaded.config.systemPromptNudge) return;
		const nudge = buildNudge(loaded.rules, pi.getActiveTools(), {
			mode: loaded.config.mode,
			allowMarker: loaded.config.allowMarker,
			vetoHint: loaded.config.vetoHint,
		});
		if (!nudge) return;
		return { systemPrompt: `${ctx.getSystemPrompt()}\n\n${nudge}` };
	});

	pi.on("tool_call", async (event, ctx) => {
		const config: ToolsteerConfig = loaded.config;
		if (!config.enabled || !config.tools.includes(event.toolName)) return;

		const input = event.input as { command?: unknown };
		if (typeof input.command !== "string") return;
		const command = input.command;

		// Escape hatch: a command led by the allow marker runs, with the marker stripped. Anything
		// after the marker is the author's reason, kept so the user can see why.
		const bypass = stripAllowMarker(command, config.allowMarker);
		if (bypass) {
			if (bypass.command) input.command = bypass.command;
			stats.bypassed.push({ command: bypass.command || command, reason: bypass.reason });
			if (stats.bypassed.length > 20) stats.bypassed.shift();
			if (config.notifyBypass && ctx.hasUI) {
				ctx.ui.notify(
					bypass.reason
						? `pi-toolsteer: allowed by marker — ${bypass.reason}`
						: "pi-toolsteer: allowed by marker, no reason given",
					"info",
				);
			}
			return;
		}

		if (isAllowed(command, config.allowPatterns)) {
			stats.allowed++;
			return;
		}

		const violations = findViolations({
			command,
			rules: loaded.rules,
			availableTools: pi.getActiveTools(),
		});		if (violations.length === 0) return;

		stats.flagged++;
		for (const violation of violations) {
			stats.byRule.set(violation.ruleId, (stats.byRule.get(violation.ruleId) ?? 0) + 1);
		}
		renderStatus(ctx);
		report(ctx, violations);

		// Steering must not become "static tools only": rewrite rules say when a script wins.
		const footer = scriptFooter(config, violations);

		if (config.mode === "block") {
			stats.blocked++;
			return { block: true, reason: formatReason(violations, TOOL_HINTS, footer) };
		}
		if (config.mode === "steer") {
			const { notes, hinted } = budgetNotes(violations, noteCount, config.maxNotesPerRule, hintedTools);
			stats.suppressed += violations.length - notes.length;
			if (notes.length === 0) return;
			// The script advice belongs to a first correction; a repeat note is one line.
			const noteFooter = notes.some((item) => SCRIPT_RULES.has(item.ruleId) && hinted.has(item.tool))
				? footer
				: undefined;
			if (pending.size > 64) pending.clear();
			pending.set(event.toolCallId, { violations: notes, footer: noteFooter, hints: hintsFor(hinted) });
		}
		return;
	});

	// `steer`: the command has run, so append the correction to the output the model reads next.
	pi.on("tool_result", async (event) => {
		const flagged = pending.get(event.toolCallId);
		if (!flagged) return;
		pending.delete(event.toolCallId);
		const note = formatSteerNote(flagged.violations, flagged.hints, flagged.footer);
		return {
			content: [...event.content, { type: "text", text: `\n\n${note}` }],
			// Passing `content` without this would drop a tool's structured output.
			...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
		};
	});

	pi.registerCommand("toolsteer", {
		description: "Bash interceptor: status | on | off | toggle | mode <steer|warn|block> | rules | reload | test <command>",
		getArgumentCompletions: (prefix) => {
			const items = [
				{ value: "status", label: "status", description: "Show state, rule count and flag stats" },
				{ value: "on", label: "on", description: "Enable the interceptor (persisted)" },
				{ value: "off", label: "off", description: "Disable the interceptor (persisted)" },
				{ value: "toggle", label: "toggle", description: "Flip enabled/disabled" },
				{ value: "mode ste", label: "mode steer", description: "Run the command, note the better tool (default)" },
				{ value: "mode warn", label: "mode warn", description: "Run the command, tell only the user" },
				{ value: "mode block", label: "mode block", description: "Refuse the command (Oh My Pi behaviour)" },
				{ value: "rules", label: "rules", description: "List rule ids and their target tools" },
				{ value: "reload", label: "reload", description: "Re-read the config files" },
				{ value: "test ", label: "test <command>", description: "Dry-run a shell command" },
			];
			const matches = items.filter((item) => item.value.startsWith(prefix.trimStart()));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const [sub = "status", ...rest] = trimmed.split(/\s+/);
			reload(ctx.cwd, ctx.isProjectTrusted());

			switch (sub) {
				case "on":
				case "off":
				case "toggle": {
					const enabled = sub === "toggle" ? !loaded.config.enabled : sub === "on";
					const saved = saveGlobalConfig({ enabled });
					loaded.config.enabled = enabled;
					renderStatus(ctx);
					if (saved.error) {
						ctx.ui.notify(`pi-toolsteer: could not write ${saved.path}: ${saved.error}`, "error");
						return;
					}
					activateForUi(ctx);
					ctx.ui.notify(`pi-toolsteer: ${enabled ? "enabled" : "disabled"} (saved to ${saved.path})`, "info");
					return;
				}
				case "mode": {
					const mode = rest[0];
					if (mode !== "steer" && mode !== "warn" && mode !== "block") {
						ctx.ui.notify("pi-toolsteer: usage — /toolsteer mode steer|warn|block", "warning");
						return;
					}
					const saved = saveGlobalConfig({ mode });
					loaded.config.mode = mode;
					if (saved.error) {
						ctx.ui.notify(`pi-toolsteer: could not write ${saved.path}: ${saved.error}`, "error");
						return;
					}
					activateForUi(ctx);
					ctx.ui.notify(`pi-toolsteer: mode ${mode} (saved to ${saved.path})`, "info");
					return;
				}
				case "rules":
					ctx.ui.notify(describeRules(loaded), "info");
					return;
				case "reload":
					activateForUi(ctx);
					ctx.ui.notify(
						`pi-toolsteer: reloaded ${loaded.rules.length} rules from ${describeFiles(loaded)}`,
						"info",
					);
					return;
				case "test": {
					const command = trimmed.slice(sub.length).trim();
					if (!command) {
						ctx.ui.notify("pi-toolsteer: usage — /toolsteer test cat package.json", "warning");
						return;
					}
					ctx.ui.notify(describeTest(command, loaded, pi.getActiveTools()), "info");
					return;
				}
				default:
					ctx.ui.notify(describeStatus(loaded, stats, pi.getActiveTools()), "info");
			}
		},
	});
}

function describeFiles(loaded: LoadedConfig): string {
	const paths = loaded.files.map((file) => `${file.path} (${file.state})`);
	return paths.length > 0 ? paths.join(", ") : "defaults only";
}

function describeStatus(loaded: LoadedConfig, stats: Stats, activeTools: readonly string[]): string {
	const config = loaded.config;
	const flagged = [...stats.byRule.entries()].sort((a, b) => b[1] - a[1]);
	const lines = [
		`pi-toolsteer: ${config.enabled ? "ON" : "OFF"} (mode=${config.mode}, ${loaded.rules.length} rules)`,
		`shell tools watched: ${config.tools.join(", ")} — active now: ${activeTools.join(", ") || "none"}`,
		`flagged this session: ${stats.flagged}${flagged.length > 0 ? ` (${flagged.map(([id, n]) => `${id}×${n}`).join(", ")})` : ""}` +
			(config.mode === "block" ? `, refused: ${stats.blocked}` : `, notes skipped: ${stats.suppressed}`),
		`allowed by allowPatterns: ${stats.allowed}`,
		`config: ${describeFiles(loaded)}`,
	];
	if (config.ensureSuggestedTools) lines.push("rule tools are activated on session start, reload, and /toolsteer on/mode when missing");
	if (config.allowMarker) {
		lines.push(`escape hatch: \`${config.allowMarker}\` or \`${config.allowMarker}: why\` on the first line runs the rest unchecked`);
	}
	if (stats.bypassed.length > 0) {
		lines.push(`bypassed this session: ${stats.bypassed.length}`);
		for (const bypass of stats.bypassed.slice(-5)) {
			const reason = bypass.reason ?? "no reason given";
			lines.push(`  - ${reason} — ${summarizeCommand(bypass.command)}`);
		}
	}
	if (loaded.warnings.length > 0) lines.push(`warnings: ${loaded.warnings.join("; ")}`);
	return lines.join("\n");
}

/** A status line stays readable; the full command is one `/toolsteer test` away. */
function summarizeCommand(command: string): string {
	const flat = command.replace(/\s+/g, " ").trim();
	return flat.length > 100 ? `${flat.slice(0, 100)}…` : flat;
}

function describeRules(loaded: LoadedConfig): string {
	const disabled = new Set(loaded.config.disableRules);
	const lines = loaded.rules.map((rule) => {
		const kind = rule.detector ? `detector:${rule.detector}` : "regex";
		return `${disabled.has(rule.id) ? "·" : "•"} ${rule.id} → ${rule.tool} (${kind})`;
	});
	return [`pi-toolsteer rules (${loaded.rules.length}):`, ...lines].join("\n");
}

function describeTest(command: string, loaded: LoadedConfig, activeTools: readonly string[]): string {
	const violations = findViolations({ command, rules: loaded.rules, availableTools: activeTools });
	if (violations.length === 0) {
		return `pi-toolsteer test\n${command}\n→ not flagged (no rule matches)`;
	}
	const named = violations.map((item) => `${item.ruleId} → ${item.tool}`).join(", ");
	const verdict =
		loaded.config.mode === "block"
			? `→ FLAG by ${named} — mode=block, so the call would be refused`
			: `→ FLAG by ${named} — mode=${loaded.config.mode}, so it runs and gets this note`;
	const body =
		loaded.config.mode === "block"
			? formatReason(violations, TOOL_HINTS, scriptFooter(loaded.config, violations))
			: formatSteerNote(violations, TOOL_HINTS, scriptFooter(loaded.config, violations));
	return [`pi-toolsteer test`, `${command}`, verdict, "", body].join("\n");
}
