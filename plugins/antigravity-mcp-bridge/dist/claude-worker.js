import { spawn } from "node:child_process";
import readline from "node:readline";
import { AgyBudgetError, AgyTimeoutError } from "./agy-worker.js";
import { workerEnv } from "./providers.js";
import { terminateProcessTree } from "./process-tree.js";
/** Claude Code tool names mapped to the agy-style names the job-activity helpers recognise. */
const TOOL_NAME_MAP = {
    Write: "write_file",
    Edit: "edit_file",
    NotebookEdit: "edit_file",
    Read: "view_file",
    Glob: "find_by_name",
    Grep: "grep_search",
    Bash: "run_command",
    PowerShell: "run_command"
};
/** Longest text or reasoning block kept per event; the mini page shows the tail of the work. */
const MAX_BLOCK_CHARS = 4_000;
const MAX_TOOL_OUTPUT_CHARS = 2_000;
const emptyUsage = () => ({ input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 });
function toUsage(raw) {
    const input_tokens = Number(raw?.input_tokens) || 0;
    const output_tokens = Number(raw?.output_tokens) || 0;
    return {
        input_tokens,
        output_tokens,
        thinking_tokens: Number(raw?.output_tokens_details?.thinking_tokens) || 0,
        cache_read_tokens: Number(raw?.cache_read_input_tokens) || 0,
        total_tokens: input_tokens + output_tokens
    };
}
/**
 * Runs Claude Code one turn at a time (`claude -p --output-format stream-json`),
 * translating its events into the ones AgyWorker emits. `--strict-mcp-config`
 * without a config keeps the worker from loading this bridge and delegating to
 * itself. The brief goes on stdin, so it has no command-line length limit.
 */
export class ClaudeWorker {
    options;
    pending;
    tail = Promise.resolve();
    queueDepth = 0;
    sessionId;
    completedTurns = 0;
    recentStderr = "";
    stopGeneration = 0;
    lastResult;
    constructor(options) {
        this.options = options;
        this.sessionId = options.conversationId;
    }
    delegate(task, timeouts = {}) {
        if (!task.trim())
            return Promise.reject(new Error("task must not be empty"));
        const limits = typeof timeouts === "number" ? { inactivityTimeoutMs: timeouts } : timeouts;
        const inactivityTimeoutMs = limits.inactivityTimeoutMs ?? this.options.defaultTimeoutMs;
        const maxDurationMs = limits.maxDurationMs ?? this.options.defaultMaxTurnMs ?? Math.max(this.options.defaultTimeoutMs * 4, inactivityTimeoutMs);
        if (!Number.isFinite(inactivityTimeoutMs) || inactivityTimeoutMs <= 0)
            return Promise.reject(new Error("inactivity timeout must be positive"));
        if (!Number.isFinite(maxDurationMs) || maxDurationMs < inactivityTimeoutMs) {
            return Promise.reject(new Error("maximum duration must be greater than or equal to the inactivity timeout"));
        }
        const maxSteps = limits.maxSteps ?? this.options.defaultMaxSteps ?? Number.POSITIVE_INFINITY;
        const maxTokens = limits.maxTokens ?? this.options.defaultMaxTokens ?? Number.POSITIVE_INFINITY;
        const generation = this.stopGeneration;
        this.queueDepth += 1;
        const job = this.tail.then(() => {
            if (generation !== this.stopGeneration)
                throw new Error("Claude worker was stopped before the queued turn started");
            return this.runTurn(task, inactivityTimeoutMs, maxDurationMs, maxSteps, maxTokens);
        });
        this.tail = job.catch(() => undefined);
        return job.finally(() => { this.queueDepth -= 1; });
    }
    status() {
        return {
            role: this.options.role,
            state: this.pending ? "busy" : "idle",
            ...(this.pending?.child.pid ? { pid: this.pending.child.pid } : {}),
            cwd: this.options.cwd,
            ...(this.sessionId ? { conversationId: this.sessionId } : {}),
            queueDepth: this.queueDepth,
            completedTurns: this.completedTurns,
            ...(this.lastResult ? { lastResult: this.lastResult } : {}),
            recentStderr: this.recentStderr
        };
    }
    getConversationId() {
        return this.sessionId;
    }
    async stop() {
        this.stopGeneration += 1;
        this.sessionId = undefined;
        const pending = this.pending;
        if (pending)
            await this.kill(pending, new Error("Claude worker was stopped"));
    }
    /** Cancel resets the conversation, like AgyWorker. */
    cancelActiveTurn(reason = "Claude active turn was canceled") {
        const pending = this.pending;
        if (!pending)
            return false;
        this.sessionId = undefined;
        void this.kill(pending, new Error(reason));
        return true;
    }
    /** Interrupt keeps the session, so the conversation can be resumed. */
    interruptActiveTurn(error) {
        const pending = this.pending;
        if (pending)
            void this.kill(pending, error);
    }
    /** A one-shot run cannot receive a message mid-turn; the hard deadline still applies. */
    requestGracefulFinish() {
        return false;
    }
    buildArgs() {
        const { prefixArgs, model, effort, permissionMode, addDirs } = this.options;
        return [
            ...(prefixArgs ?? []),
            "-p", "--output-format", "stream-json", "--verbose", "--strict-mcp-config",
            // Without it headless Claude Code returns empty reasoning blocks.
            "--thinking-display", "summarized",
            "--permission-mode", permissionMode,
            ...(model ? ["--model", model] : []),
            ...(effort ? ["--effort", effort] : []),
            ...(addDirs ?? []).flatMap((dir) => ["--add-dir", dir]),
            ...(this.sessionId ? ["--resume", this.sessionId] : [])
        ];
    }
    runTurn(task, inactivityTimeoutMs, maxDurationMs, maxSteps, maxTokens) {
        return new Promise((resolve, reject) => {
            const child = spawn(this.options.executable, this.buildArgs(), {
                cwd: this.options.cwd,
                env: workerEnv(),
                shell: false,
                windowsHide: true,
                stdio: ["pipe", "pipe", "pipe"]
            });
            const turn = {
                resolve, reject, child,
                startedAtMs: Date.now(),
                inactivityTimeoutMs, maxSteps, maxTokens,
                steps: 0,
                messageTokens: new Map(),
                tools: new Map(),
                progress: [],
                settled: false
            };
            this.pending = turn;
            this.resetInactivity(turn);
            turn.maxDurationTimer = setTimeout(() => {
                void this.kill(turn, new AgyTimeoutError("max_duration", maxDurationMs));
            }, maxDurationMs);
            readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
                if (turn.settled || !line.trim())
                    return;
                let event;
                try {
                    event = JSON.parse(line);
                }
                catch {
                    return;
                }
                this.resetInactivity(turn);
                this.handleEvent(turn, event);
            });
            child.stderr.on("data", (chunk) => {
                const text = chunk.toString("utf8");
                this.recentStderr = (this.recentStderr + text).slice(-this.options.maxStderrBytes);
                this.options.onRawEvent?.({ type: "stderr", text });
            });
            child.on("error", (error) => this.finish(turn, new Error(`Failed to start Claude Code: ${error.message}`)));
            // "close", not "exit": stdout is fully read by then.
            child.on("close", (code, signal) => {
                if (turn.settled)
                    return;
                const result = turn.result;
                if (result?.is_error || (result && result.subtype !== "success")) {
                    return this.finish(turn, new Error(String(result.result ?? result.subtype ?? "Claude Code reported an error").slice(0, 1_000)));
                }
                if (!result)
                    return this.finish(turn, new Error(`Claude Code exited before a result (code=${code ?? "null"}, signal=${signal ?? "null"})`));
                if (!String(result.result ?? "").trim())
                    return this.finish(turn, new Error("Claude Code finished with an empty response"));
                this.finish(turn);
            });
            // A child that exits early closes the pipe; the "close" handler reports why.
            child.stdin.on("error", () => undefined);
            child.stdin.end(task);
        });
    }
    handleEvent(turn, event) {
        if (event.type === "system" && event.subtype === "init" && typeof event.session_id === "string") {
            this.sessionId = event.session_id;
            this.options.onRawEvent?.({ type: "init", conversationId: this.sessionId, init: { cwd: this.options.cwd } });
            return;
        }
        if (event.type === "result") {
            turn.result = event;
            return;
        }
        const content = Array.isArray(event.message?.content) ? event.message.content : [];
        if (event.type === "assistant") {
            const messageId = String(event.message?.id ?? `anonymous-${turn.messageTokens.size}`);
            turn.messageTokens.set(messageId, toUsage(event.message?.usage).total_tokens);
            turn.steps = turn.messageTokens.size;
            const spent = [...turn.messageTokens.values()].reduce((sum, tokens) => sum + tokens, 0);
            for (const block of content)
                this.handleAssistantBlock(turn, block);
            if (turn.steps > turn.maxSteps)
                void this.kill(turn, new AgyBudgetError("steps", turn.maxSteps));
            else if (spent >= turn.maxTokens)
                void this.kill(turn, new AgyBudgetError("tokens", turn.maxTokens));
        }
        else if (event.type === "user") {
            for (const block of content)
                if (block.type === "tool_result")
                    this.handleToolResult(turn, block);
        }
    }
    handleAssistantBlock(turn, block) {
        const conversation_id = this.sessionId;
        if (block.type === "text" && typeof block.text === "string") {
            this.options.onRawEvent?.({ type: "step", stepUpdate: { conversation_id, step_index: turn.steps, step_type: "agent_response", state: "ACTIVE", text_delta: block.text.slice(0, MAX_BLOCK_CHARS) } });
        }
        else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
            // Not `text_delta`: the manager scans that field for permission denials.
            this.options.onRawEvent?.({ type: "step", stepUpdate: { conversation_id, step_index: turn.steps, step_type: "thinking", state: "ACTIVE", thinking_delta: block.thinking.slice(0, MAX_BLOCK_CHARS) } });
        }
        else if (block.type === "tool_use") {
            const name = TOOL_NAME_MAP[String(block.name)] ?? String(block.name ?? "tool");
            const call = { index: 1_000 + turn.tools.size, name, parameters: block.input ?? {} };
            turn.tools.set(String(block.id), call);
            // Announced now so a long command is visible while it runs.
            this.options.onRawEvent?.({ type: "step", stepUpdate: { conversation_id, step_index: call.index, step_type: "tool", state: "ACTIVE", tool_name: name, tool_info: { name, parameters: call.parameters } } });
            turn.progress.push(`tool:${name}`);
        }
    }
    handleToolResult(turn, block) {
        const call = turn.tools.get(String(block.tool_use_id));
        if (!call)
            return;
        const failed = block.is_error === true;
        const output = (Array.isArray(block.content) ? block.content.map((part) => part.text ?? "").join("\n") : String(block.content ?? "")).slice(0, MAX_TOOL_OUTPUT_CHARS);
        this.options.onRawEvent?.({
            type: "step",
            stepUpdate: {
                conversation_id: this.sessionId,
                step_index: call.index,
                step_type: "tool",
                state: failed ? "ERROR" : "DONE",
                tool_name: call.name,
                tool_info: { name: call.name, parameters: call.parameters, ...(output ? { output } : {}) },
                ...(failed && output ? { error_message: output.slice(0, 500) } : {})
            }
        });
    }
    resetInactivity(turn) {
        if (turn.inactivityTimer)
            clearTimeout(turn.inactivityTimer);
        turn.inactivityTimer = setTimeout(() => {
            void this.kill(turn, new AgyTimeoutError("inactivity", turn.inactivityTimeoutMs));
        }, turn.inactivityTimeoutMs);
    }
    async kill(turn, error) {
        if (turn.settled)
            return;
        this.finish(turn, error, false);
        try {
            await terminateProcessTree(turn.child);
        }
        catch {
            /* the process may already be gone */
        }
    }
    /** `emitResult` is false when the controller killed the turn, matching AgyWorker. */
    finish(turn, error, emitResult = true) {
        if (turn.settled)
            return;
        turn.settled = true;
        if (turn.inactivityTimer)
            clearTimeout(turn.inactivityTimer);
        if (turn.maxDurationTimer)
            clearTimeout(turn.maxDurationTimer);
        if (this.pending === turn)
            this.pending = undefined;
        const durationSeconds = Math.max(0, (Date.now() - turn.startedAtMs) / 1_000);
        const conversationId = this.sessionId ?? "";
        const usage = turn.result ? toUsage(turn.result.usage) : emptyUsage();
        const denials = turn.result?.permission_denials ?? [];
        const denied = denials.map((item) => ({ action: TOOL_NAME_MAP[String(item.tool_name)] ?? String(item.tool_name ?? "tool") }));
        const response = error ? "" : String(turn.result?.result ?? "").trim();
        const result = {
            conversation_id: conversationId,
            status: error ? "ERROR" : "SUCCESS",
            response,
            ...(error ? { error: error.message } : {}),
            duration_seconds: durationSeconds,
            num_turns: turn.steps,
            usage,
            denied_actions: denied
        };
        if (emitResult)
            this.options.onRawEvent?.({ type: "result", result, deniedDelta: denied, deniedBaselineTrusted: true });
        if (error) {
            turn.reject(error);
            return;
        }
        this.lastResult = result;
        this.completedTurns += 1;
        turn.resolve({
            role: this.options.role,
            response,
            conversationId,
            status: "SUCCESS",
            durationSeconds,
            cliDurationSeconds: durationSeconds,
            numTurns: turn.steps,
            usage,
            cumulativeUsage: usage,
            progress: turn.progress.slice(-50)
        });
    }
}
//# sourceMappingURL=claude-worker.js.map