#!/usr/bin/env node
// Fake `opencode run --format json` used by tests. Event lines mirror real opencode output.
const args = process.argv.slice(2);
const sep = args.indexOf("--");
const rawTask = sep >= 0 ? args.slice(sep + 1).join(" ") : "";
// The bridge prepends its working rules; the brief follows "[Task]".
const marker = "[Task]" + String.fromCharCode(10);
const task = rawTask.includes(marker) ? rawTask.split(marker).slice(1).join(marker) : rawTask;
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const resumed = flag("--session");
const sessionID = resumed || `ses_fake${process.pid}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const emit = (type, part, extra = {}) => process.stdout.write(JSON.stringify({ type, timestamp: Date.now(), sessionID, ...(part ? { part: { sessionID, ...part } } : {}), ...extra }) + "\n");

if (!args.includes("--standalone") || flag("--format") !== "json" || !args.includes("run")) {
  process.stderr.write("fake-opencode: unexpected arguments " + JSON.stringify(args) + "\n");
  process.exit(2);
}

if (task.startsWith("BADEXIT")) process.exit(3);
if (task.startsWith("FAIL")) {
  emit("error", undefined, { error: { type: "provider.no-route", message: "Model unavailable: fake" } });
  process.exit(1);
}

emit("step_start", { type: "step-start" });
const delay = /^DELAY:(\d+)/.exec(task);
if (delay) await sleep(Number(delay[1]));
emit("tool_use", { type: "tool", tool: "write", state: { status: "completed", input: { path: "C:\\work\\probe.txt", content: "hello\n" }, output: "Created file successfully: probe.txt" } });
if (task.includes("SHELL")) emit("tool_use", { type: "tool", tool: "shell", state: { status: "completed", input: { command: "echo hi" }, output: "hi" } });
emit("step_finish", { type: "step-finish", reason: "tool-calls", tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 5, write: 0 } } });
emit("step_start", { type: "step-start" });
emit("text", { type: "text", text: `reply:${task.slice(0, 40)}:resumed=${Boolean(resumed)}:${sessionID}:pwd=${process.env.PWD}` });
emit("step_finish", { type: "step-finish", reason: "stop", tokens: { input: 20, output: 5, reasoning: 0, cache: { read: 50, write: 0 } } });
