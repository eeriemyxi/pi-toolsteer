/**
 * The matcher: decide whether a shell command duplicates a built-in tool.
 *
 * Evaluation mirrors Oh My Pi's bash interceptor:
 * 1. Build match candidates — the whole command, the command with leading wrappers
 *    (`cd x &&`, `sudo`, `FOO=1`) removed, and each independent shell segment. A stage that
 *    reads piped stdin is skipped: `... | grep x` cannot be replaced by a file tool.
 * 2. Walk rules in order; a rule is dormant when its suggested tool is not active.
 * 3. First hit wins.
 */
import { detectInterpreterWrite } from "./detectors.ts";
import type { DetectorId, Rule } from "../rules/index.ts";
import {
	extractFlatShellCommandSegments,
	extractLeadingCdTarget,
	HEREDOC_STDIN,
	maskHeredocBodies,
	withoutLeadingEnvironmentAssignments,
} from "./shell-tokenize.ts";

/** Long heredoc bodies are cheaper to ignore than to regex-match; indicators appear early. */
const MAX_CANDIDATE_LENGTH = 32_000;
const MAX_PREFIX_STRIPS = 4;
const MAX_REASON_COMMAND = 400;
/** A command that breaks every rule still gets a readable note, not a wall of text. */
const MAX_VIOLATIONS = 4;

export interface MatchInput {
	/** The `command` argument of the bash tool call. */
	command: string;
	rules: readonly Rule[];
	/** Names of the tools active in this session; a rule whose tool is absent never fires. */
	availableTools: readonly string[];
}

export interface Violation {
	ruleId: string;
	/** Tool the model should call instead. */
	tool: string;
	message: string;
	/** Detector evidence, when a structural detector fired. */
	detail?: string;
	/** The exact text that matched (whole command or one segment). */
	candidate: string;
}

const regexCache = new Map<string, RegExp | null>();

/** Compile once per pattern; an invalid user-supplied pattern never matches. */
function compile(pattern: string | undefined, flags: string | undefined): RegExp | null {
	if (!pattern) return null;
	const key = `${flags ?? ""}\u0000${pattern}`;
	const cached = regexCache.get(key);
	if (cached !== undefined) return cached;
	let compiled: RegExp | null;
	try {
		compiled = new RegExp(pattern, flags ?? "");
	} catch {
		compiled = null;
	}
	regexCache.set(key, compiled);
	return compiled;
}

/** Strip one leading wrapper (`cd path &&`, `sudo`, `FOO=1`) when the command starts with one. */
function stripOnePrefix(command: string): string | undefined {
	const cd = extractLeadingCdTarget(command);
	if (cd) return cd.rest.trim() || undefined;

	const wrapper = /^[ \t]*(?:sudo|env|command|time|nohup|exec|nice)[ \t]+/u.exec(command);
	if (wrapper) {
		const rest = command.slice(wrapper[0].length).replace(/^[ \t]+(?:-[-\w]+|\d+)[ \t]*/u, "");
		return withoutLeadingEnvironmentAssignments(rest)?.trim() ?? (rest.trim() || undefined);
	}

	const bare = withoutLeadingEnvironmentAssignments(command);
	return bare?.trim() || undefined;
}

/** The whole command plus each progressively unwrapped form of it. */
export function commandVariants(command: string): string[] {
	const variants: string[] = [];
	const push = (text: string) => {
		const candidate = text.trim().slice(0, MAX_CANDIDATE_LENGTH);
		if (candidate && !variants.includes(candidate)) variants.push(candidate);
	};
	push(command);
	for (let i = 0; i < MAX_PREFIX_STRIPS; i++) {
		const stripped = stripOnePrefix(variants[variants.length - 1]);
		if (!stripped || variants.includes(stripped)) break;
		push(stripped);
	}
	return variants;
}

/** Every text a regex rule is tested against. Exported for tests and `/toolsteer test`. */
export function commandCandidates(command: string): string[] {
	const candidates: string[] = [];
	const push = (text: string) => {
		const candidate = text.trim().slice(0, MAX_CANDIDATE_LENGTH);
		if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
	};
	const variants = commandVariants(command);
	for (const variant of variants) push(variant);
	// The scanner declines to split a command containing a heredoc, which would hide every
	// command after the body. Masking the body keeps those commands visible without ever
	// treating the body itself as shell code.
	for (const variant of commandVariants(maskHeredocBodies(command))) {
		for (const segment of extractFlatShellCommandSegments(variant)) {
			// A stage reading piped or heredoc stdin cannot be replaced by a file tool.
			if (segment.pipedStdin) continue;
			if (segment.text.includes(HEREDOC_STDIN)) continue;
			push(segment.text);
			const bare = withoutLeadingEnvironmentAssignments(segment.text);
			if (bare) push(bare);
		}
	}
	return candidates;
}

function runDetector(detector: DetectorId, variants: readonly string[]) {
	for (const variant of variants) {
		const finding = detector === "interpreter-write" ? detectInterpreterWrite(variant) : undefined;
		if (finding) return { finding, variant };
	}
	return undefined;
}

/** Find every rule this command violates, in rule order, one entry per rule. */
export function findViolations(input: MatchInput): Violation[] {
	const command = input.command;
	if (!command.trim()) return [];

	const variants = commandVariants(command);
	let wholeCandidates: string[] | undefined;
	const violations: Violation[] = [];
	/** A tool is only worth naming once per candidate: `find . -name x` breaks two find rules. */
	const reported = new Set<string>();

	for (const rule of input.rules) {
		if (violations.length >= MAX_VIOLATIONS) break;
		if (rule.detector) {
			const hit = runDetector(rule.detector, variants);
			if (!hit) continue;
			const tool = hit.finding.tool || rule.tool;
			if (!input.availableTools.includes(tool)) continue;
			violations.push({
				ruleId: rule.id,
				tool,
				message: hit.finding.message ?? rule.message,
				detail: hit.finding.detail,
				candidate: hit.variant,
			});
			continue;
		}

		if (!input.availableTools.includes(rule.tool)) continue;
		const regex = compile(rule.pattern, rule.flags);
		if (!regex) continue;
		// A rule that knows the shell does something the tool cannot gets out of the way.
		const skip = compile(rule.skipPattern, undefined);
		if (skip?.test(command)) continue;
		const candidates = rule.wholeCommandOnly
			? variants
			: (wholeCandidates ??= commandCandidates(command));
		let matched: string | undefined;
		for (const candidate of candidates) {
			// A global/sticky pattern carries `lastIndex` across calls.
			regex.lastIndex = 0;
			if (!regex.test(candidate)) continue;
			// Quote the most specific text that matched: for `sed -i … && cat …`, the segment
			// beats the whole line. Segments are scored after the whole command, so "shortest"
			// is the segment, and ties keep the earlier (broadest) candidate.
			matched = matched === undefined || candidate.length < matched.length ? candidate : matched;
		}
		if (matched === undefined) continue;
		const key = `${rule.tool}\u0000${matched}`;
		if (reported.has(key)) continue;
		reported.add(key);
		violations.push({ ruleId: rule.id, tool: rule.tool, message: rule.message, candidate: matched });
	}
	return violations;
}

/** Find the first rule this command violates, or `undefined` when it may run. */
export function findViolation(input: MatchInput): Violation | undefined {
	return findViolations(input)[0];
}

/** True when a user allow-pattern matches the command or one of its segments. */
export function isAllowed(command: string, allowPatterns: readonly string[]): boolean {
	if (allowPatterns.length === 0) return false;
	const candidates = commandCandidates(command);
	for (const pattern of allowPatterns) {
		const regex = compile(pattern, undefined);
		if (!regex) continue;
		for (const candidate of candidates) {
			regex.lastIndex = 0;
			if (regex.test(candidate)) return true;
		}
	}
	return false;
}

/**
 * Read the escape hatch off the first non-empty line: the marker, then an optional reason.
 * `# td-allow` and `# td-allow: bulk rename over 40 files` both match; the marker line itself is
 * removed, so what runs is exactly what follows it.
 */
export interface MarkerMatch {
	/** The command with the marker line stripped. */
	command: string;
	/** Whatever followed the marker — the author's justification, surfaced to the user. */
	reason?: string;
}

export function stripAllowMarker(command: string, marker: string | null): MarkerMatch | undefined {
	if (!marker) return undefined;
	const lines = command.split("\n");
	const index = lines.findIndex((line) => line.trim() !== "");
	if (index < 0) return undefined;
	const head = lines[index]?.trim() ?? "";
	if (!head.startsWith(marker)) return undefined;
	const after = head.slice(marker.length);
	// `# td-allowx` is a different comment, not a bypass.
	if (/^[A-Za-z0-9_-]/u.test(after)) return undefined;
	const reason = after.replace(/^[:\-–—,\s]+/u, "").trim();
	const body = lines.slice(index + 1).join("\n").trim();
	return { command: body, reason: reason || undefined };
}

function summarize(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > MAX_REASON_COMMAND ? `${flat.slice(0, MAX_REASON_COMMAND)}…` : flat;
}

/**
 * The correction appended to a flagged command's output in `steer` mode. The command already
 * ran, so this only points at the better call for next time. One violation reads as a sentence;
 * several become a short list, since a compound command can duplicate two tools at once.
 */
export function formatSteerNote(
	violation: Violation | readonly Violation[],
	hints: Record<string, string>,
	/** Optional closing advice, e.g. that a script file is the right tool for bulk work. */
	footer?: string,
): string {
	const violations = Array.isArray(violation) ? violation : [violation];
	const first = violations[0];
	if (!first) return "";
	if (violations.length === 1) {
		const lines = [
			`[pi-toolsteer] This ran, but the \`${first.tool}\` tool does this job better ` +
				`(rule ${first.ruleId}). Use it next time.`,
		];
		if (first.detail) lines.push(first.detail);
		const hint = hints[first.tool];
		if (hint) lines.push(hint);
		if (footer) lines.push(footer);
		return lines.join("\n");
	}

	const lines = [
		`[pi-toolsteer] This ran, but ${violations.length} built-in tools do these jobs ` +
			`better - use them next time:`,
	];
	for (const item of violations) lines.push(`- \`${item.tool}\` (rule ${item.ruleId}): ${summarize(item.candidate)}`);
	for (const item of violations) if (item.detail) lines.push(item.detail);
	const seen = new Set<string>();
	for (const item of violations) {
		const hint = hints[item.tool];
		if (!hint || seen.has(item.tool)) continue;
		seen.add(item.tool);
		lines.push(hint);
	}
	if (footer) lines.push(footer);
	return lines.join("\n");
}

/**
 * The block reason the model receives as a tool error (`mode: "block"`). It names the rule (so
 * a wrong interception is easy to report and disable), the tool to use, and how to call it.
 */
export function formatReason(
	violation: Violation | readonly Violation[],
	hints: Record<string, string>,
	/** Optional closing advice, e.g. that a script file is the right tool for bulk work. */
	footer?: string,
): string {
	const violations = Array.isArray(violation) ? violation : [violation];
	const blocks = violations.map((item) => {
		const lines = [`Blocked by pi-toolsteer [${item.ruleId}] ${item.message}`];
		if (item.detail) lines.push(item.detail);
		const hint = hints[item.tool];
		if (hint) lines.push(hint);
		if (footer) lines.push(footer);
		lines.push(`Instead of: ${summarize(item.candidate)}`);
		return lines.join("\n\n");
	});
	return blocks.join("\n\n---\n\n");
}
