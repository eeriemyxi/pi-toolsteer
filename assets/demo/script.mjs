// Scripted replies for the demo, keyed by the exact prompt typed in the TUI.
// Each entry is the assistant turn sequence that follows that prompt:
// `{ tool, args }` requests one tool call, `{ text }` finishes the turn.
//
// A step's `delayMs` holds the screen on the previous tool result for a moment,
// the way a model pauses to read a correction, instead of scrolling it away.

export const SCRIPT = {
  "what does src/auth.ts do?": [
    // Steer: the model reaches for cat, the extension answers with the read tool.
    { tool: "bash", args: { command: "cat src/auth.ts" } },
    { tool: "read", delayMs: 1800, args: { path: "src/auth.ts" } },
    {
      text: "It signs and verifies session tokens: signToken, verifyToken and refresh. Key rotation is still a TODO.",
      chunkSize: 8,
      chunkDelayMs: 10,
    },
  ],

  "rename the TODO in src/auth.ts to @todo": [
    // Block: sed -i is refused while mode=block, so the model switches to edit.
    { tool: "bash", args: { command: "sed -i 's/TODO/@todo/g' src/auth.ts" } },
    {
      tool: "edit",
      delayMs: 3000,
      args: {
        path: "src/auth.ts",
        edits: [{ oldText: "// TODO: rotate signing keys monthly", newText: "// @todo: rotate signing keys monthly" }],
      },
    },
    { text: "The comment is now @todo.", chunkSize: 8, chunkDelayMs: 10 },
  ],

  "just sed src/generated.ts, it is codegen output": [
    // Escape hatch: the marker is a deliberate exception, so the sed call runs.
    {
      tool: "bash",
      args: {
        command: "# td-allow: codegen output, the diff would be noise\nsed -i 's/TODO/@todo/g' src/generated.ts",
      },
    },
    { text: "Patched. The marker kept the sed call running.", chunkSize: 8, chunkDelayMs: 10 },
  ],
};
