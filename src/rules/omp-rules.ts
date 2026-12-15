/**
 * Shell command rules ported verbatim from oh-my-pi 19.6.1
 * `packages/coding-agent/src/exec/settings.ts` (`DEFAULT_BASH_INTERCEPTOR_RULES`).
 *
 * The patterns are byte-identical to upstream so their test suite still describes this
 * behaviour. Rule ids, the suggested tool names, and the wording of the messages are
 * adapted for Pi: OMP's `glob` tool is Pi's `find`, and every message names Pi's tool
 * (`find`, `grep`, `read`), never OMP's. OMP's two named-service rules are dropped
 * because Pi's bash tool has no long-running service mode.
 *
 * Do not "tidy" these regular expressions: they encode shell-lexing edge cases (fd
 * duplication vs. file redirects, quoted separators, heredocs) that a simpler pattern gets
 * wrong. Comments explaining each one live in the upstream setting definitions.
 */

export interface OmpRule {
	id: string;
	pattern: string;
	flags?: string;
	tool: string;
	message: string;
}

export const OMP_RULES: readonly OmpRule[] = [
  {
    id: "read-file",
    tool: "read",
    pattern: "^\\s*(?:(?:head|tail|less|more)\\s+|cat\\s+(?!\\s|(?:[02-9]>{1,2}\\|?\\s*[^\\s>|]\\S*\\s+)*(?:<<|1?>(?!&)|&>)))",
    message: "Use the `read` tool instead of cat/head/tail. It returns line-numbered content, paginates large files, and renders images.",
  },
  {
    id: "search-text",
    tool: "grep",
    pattern: "^\\s*(grep|rg|ripgrep|ag|ack)\\s+",
    message: "Use the `grep` tool instead of grep/rg. It respects .gitignore and provides structured output.",
  },
  {
    id: "find-files",
    tool: "find",
    pattern: "^\\s*(find|fd|locate)\\s+.*(-name|-iname|-type|--type|-glob)",
    message: "Use the `find` tool instead of find/fd. It respects .gitignore and is faster for glob patterns.",
  },
  {
    id: "edit-sed",
    tool: "edit",
    pattern: "^\\s*sed\\s+(-i|--in-place)",
    message: "Use the `edit` tool instead of sed -i. It shows the diff and replaces exact text.",
  },
  {
    id: "edit-perl",
    tool: "edit",
    pattern: "^[ \\t]*perl[ \\t]+(?:-(?=[^ \\t\\r\\n-])(?:[0-7acfglnpSstTuUwWX]|d(?!t?[:=])|V(?!:))*(?:[eEImM](?:(?:[^ \\t\\r\\n;|&<>()'\"\\\\]|\\\\[^\\n]|'[^']*'|\"(?:[^\"\\\\]|\\\\[\\s\\S])*\")+|[ \\t]+(?!#)(?:[^ \\t\\r\\n;|&<>()'\"\\\\]|\\\\[^\\n]|'[^']*'|\"(?:[^\"\\\\]|\\\\[\\s\\S])*\")+)|(?:[CDFx]|dt?[:=]|V:)(?:(?:[^ \\t\\r\\n;|&<>()'\"\\\\]|\\\\[^\\n]|'[^']*'|\"(?:[^\"\\\\]|\\\\[\\s\\S])*\")+)?)?[ \\t]+)*-(?:[0-7acfglnpSstTuUwWX]|d(?!t?[:=])|V(?!:))*i",
    message: "Use the `edit` tool instead of perl -i. It shows the diff and replaces exact text.",
  },
  {
    id: "edit-awk",
    tool: "edit",
    pattern: "^\\s*awk\\s+.*-i\\s+inplace",
    message: "Use the `edit` tool instead of awk -i inplace. It shows the diff and replaces exact text.",
  },
  {
    id: "write-redirect",
    tool: "write",
    pattern: "^\\s*(?:(?:echo|printf)\\s+|cat\\s*<<|cat(?=\\s+(?:\\d+|&)?>)\\s+)(?:(?:\\\\[\\s\\S]|\\$\\((?:[^()\"'`]|\"[^\"]*\"|'[^']*'|`[^`]*`|\\([^()]*\\))*\\)|\\$\\{[^{}]*\\}|`[^`]*`|\\$(?!\\((?:[^()\"'`]|\"[^\"]*\"|'[^']*'|`[^`]*`|\\([^()]*\\))*\\)|\\{[^{}]*\\})|`(?![^`]*`)|[^\"'>;&|\\n\\\\$`]|(?<=[<>])&|(?<![<>])&(?=>)|(?<=(?:^|\\s)[02-9])>{1,2}\\|?|\"[^\"]*\"|'[^']*')|(?<!\\||>|(?:^|\\s)[02-9])>{1,2}\\|?\\s*(?:\"/dev/(?:null|tty|stdout|stderr)\"|'/dev/(?:null|tty|stdout|stderr)'|/dev/(?:null|tty|stdout|stderr))(?=[\\s;&|]|$))*(?<!\\||>|(?:^|\\s)[02-9])>{1,2}\\|?\\s*(?!(?:\"/dev/(?:null|tty|stdout|stderr)\"|'/dev/(?:null|tty|stdout|stderr)'|/dev/(?:null|tty|stdout|stderr))(?:[\\s;&|]|$))[$\\w./~\"'-]",
    message: "Use the `write` tool instead of echo/cat redirection. It handles encoding and provides confirmation. `write` replaces the whole file; to append to an existing file, use `edit` to insert after its last line.",
  },
];
