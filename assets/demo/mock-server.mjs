#!/usr/bin/env node
// A tiny OpenAI-compatible server that replays a scripted conversation.
//
// It exists so the demo tape can run the real `pi` TUI, the real extension and
// real tool calls with zero API latency and identical output on every run.
// Requests are answered from SCRIPT, keyed by the last user message and the
// number of assistant turns that followed it.
//
//   node assets/demo/mock-server.mjs [port] [log-file]

import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { SCRIPT } from "./script.mjs";

const port = Number(process.argv[2] ?? 8787);
const logFile = process.argv[3];
const t0 = Date.now();

function log(line) {
  if (logFile) appendFileSync(logFile, `[+${Date.now() - t0}ms] ${line}\n`);
}

function promptOf(body) {
  const messages = body.messages ?? [];
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUser = i;
      break;
    }
  }
  if (lastUser === -1) return { text: "", turns: 0 };
  const content = messages[lastUser].content;
  const text = typeof content === "string" ? content : (content ?? []).map((p) => p.text ?? "").join("");
  const turns = messages.slice(lastUser + 1).filter((m) => m.role === "assistant").length;
  return { text: text.trim(), turns };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function chunk(model, delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-demo",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

async function stream(res, model, step, meta) {
  await sleep(step.delayMs ?? 0);
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  res.write(chunk(model, { role: "assistant", content: "" }));

  if (step.tool) {
    // Stream the arguments as one tool-call delta, then stop for tool use.
    res.write(
      chunk(model, {
        tool_calls: [
          {
            index: 0,
            id: `call_${meta.seq}`,
            type: "function",
            function: { name: step.tool, arguments: JSON.stringify(step.args) },
          },
        ],
      }),
    );
    await sleep(60);
    res.write(chunk(model, {}, "tool_calls"));
  } else {
    // Type the reply out in small pieces so the TUI renders it like a real stream.
    const text = step.text;
    const size = step.chunkSize ?? 6;
    for (let i = 0; i < text.length; i += size) {
      res.write(chunk(model, { content: text.slice(i, i + size) }));
      await sleep(step.chunkDelayMs ?? 12);
    }
    res.write(chunk(model, {}, "stop"));
  }

  res.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-demo",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [],
      usage: { prompt_tokens: 900, completion_tokens: 40, total_tokens: 940 },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

let seq = 0;

createServer((req, res) => {
  if (req.method === "GET" && req.url?.endsWith("/models")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "demo-model", object: "model" }] }));
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(404).end();
    return;
  }

  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", async () => {
    const body = JSON.parse(raw || "{}");
    const model = body.model ?? "demo-model";
    const { text, turns } = promptOf(body);
    const steps = SCRIPT[text];
    const step = steps?.[turns];

    log(
      `request #${++seq} turns=${turns} streaming=${body.stream} prompt=${JSON.stringify(text.slice(0, 70))} -> ${step ? (step.tool ? `tool ${step.tool}` : "text") : "FALLBACK"}`,
    );

    if (!step) {
      await stream(res, model, { text: "(no scripted reply for this prompt)" }, { seq });
      return;
    }
    await stream(res, model, step, { seq });
  });
}).listen(port, "127.0.0.1", () => log(`listening on ${port}`));
