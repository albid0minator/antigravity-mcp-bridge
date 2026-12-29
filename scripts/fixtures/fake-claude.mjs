#!/usr/bin/env node
// Fake `claude -p --output-format stream-json` used by tests. Event lines mirror real Claude Code output.
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!args.includes("-p") || flag("--output-format") !== "stream-json" || !args.includes("--strict-mcp-config")) {
  process.stderr.write("fake-claude: unexpected arguments " + JSON.stringify(args) + "\n");
  process.exit(2);
}

let input = "";
for await (const chunk of process.stdin) input += chunk;
const marker = "[Task]\n";
const task = input.includes(marker) ? input.split(marker).slice(1).join(marker) : input;

const resumed = flag("--resume");
const session_id = resumed || `00000000-fake-4000-8000-${String(process.pid).padStart(12, "0")}`;
const emit = (event) => process.stdout.write(JSON.stringify({ session_id, ...event }) + "\n");

if (task.startsWith("BADEXIT")) process.exit(3);
emit({ type: "system", subtype: "init", cwd: process.cwd() });
if (task.startsWith("FAIL")) {
  emit({ type: "result", subtype: "success", is_error: true, result: "Model unavailable: fake", num_turns: 1 });
  process.exit(1);
}
if (task.startsWith("ENV")) {
  emit({ type: "result", subtype: "success", is_error: false, result: `marker=${process.env.AGY_BRIDGE_WORKER}`, num_turns: 1 });
  process.exit(0);
}
const delay = /^DELAY:(\d+)/.exec(task);
if (delay) await sleep(Number(delay[1]));

// Real Claude Code emits one assistant event per content block, repeating the message id and its usage.
if (task.startsWith("SPLIT")) {
  for (const type of ["thinking", "text", "text"]) emit({ type: "assistant", message: { id: "m1", usage: { input_tokens: 100, output_tokens: 0 }, content: [type === "thinking" ? { type, thinking: "pondering" } : { type, text: "part" }] } });
}
if (task.startsWith("TOKENS")) {
  for (const id of ["a", "b", "c"]) emit({ type: "assistant", message: { id, usage: { input_tokens: 100, output_tokens: 0 }, content: [{ type: "text", text: "part" }] } });
  await sleep(2000);
}
const use = (id, name, toolInput) => emit({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input: toolInput }] } });
const done = (id) => emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error: false }] } });
use("t1", "Write", { file_path: "C:\\work\\probe.txt", content: "hello\n" });
done("t1");
use("t2", "Bash", { command: "echo hi" });
done("t2");

const reply = `reply:resumed=${Boolean(resumed)}:model=${flag("--model")}:mode=${flag("--permission-mode")}`;
emit({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
emit({
  type: "result", subtype: "success", is_error: false, result: reply, num_turns: 3,
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20 },
  permission_denials: task.includes("DENY") ? [{ tool_name: "Bash" }] : []
});
