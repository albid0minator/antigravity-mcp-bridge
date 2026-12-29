import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { AgyTerminalResult, AgyUsage, DelegationResult } from "./agy-protocol.js";
import { AgyBudgetError, AgyTimeoutError, type AgyWorkerRawEvent, type DelegationTimeouts, type WorkerStatus } from "./agy-worker.js";
import type { Role } from "./config.js";
import { terminateProcessTree } from "./process-tree.js";
import { workerEnv } from "./providers.js";

/** The worker surface the manager relies on; implemented by AgyWorker and OpenCodeWorker. */
export interface BridgeWorker {
  delegate(task: string, timeouts?: number | DelegationTimeouts): Promise<DelegationResult>;
  status(): WorkerStatus;
  stop(): Promise<void>;
  getConversationId(): string | undefined;
  cancelActiveTurn(reason?: string): boolean;
  interruptActiveTurn(error: Error): void;
  requestGracefulFinish(): boolean;
}

export interface OpenCodeWorkerOptions {
  role: Role;
  cwd: string;
  /** Native opencode executable (see resolveOpenCodeExecutable). */
  executable: string;
  prefixArgs?: string[] | undefined;
  /** opencode model id, `provider/model[#variant]`. */
  model?: string | undefined;
  agent?: string | undefined;
  /** Resume an existing opencode session (`ses_...`). */
  conversationId?: string | undefined;
  /** Pass --auto (auto-approve permissions not explicitly denied). Opt-in only. */
  auto?: boolean | undefined;
  title?: string | undefined;
  defaultTimeoutMs: number;
  defaultMaxTurnMs?: number | undefined;
  defaultMaxSteps?: number | undefined;
  defaultMaxTokens?: number | undefined;
  maxStderrBytes: number;
  terminateTree?: ((child: ChildProcessWithoutNullStreams) => Promise<void>) | undefined;
  onRawEvent?: ((event: AgyWorkerRawEvent) => void) | undefined;
}

/** Longest brief passed on the command line; Windows caps the whole command line near 32k characters. */
export const OPENCODE_MAX_BRIEF_CHARS = 8_000;
const MAX_TOOL_OUTPUT_CHARS = 2_000;

/** opencode tool names mapped to the agy-style names the job-activity helpers recognise. */
const TOOL_NAME_MAP: Record<string, string> = {
  write: "write_file",
  edit: "edit_file",
  multiedit: "multi_edit_file",
  patch: "apply_patch",
  apply_patch: "apply_patch",
  read: "view_file",
  list: "list_dir",
  ls: "list_dir",
  glob: "find_by_name",
  grep: "grep_search",
  shell: "run_command",
  bash: "run_command"
};

export function mapOpenCodeToolName(name: string): string {
  return TOOL_NAME_MAP[name.toLowerCase()] ?? name;
}

/**
 * Find the native opencode executable. npm installs a `.cmd` shim on Windows,
 * which cannot be spawned without a shell, so read the shim and use the exe it
 * points at. `OPENCODE_BIN` always wins.
 */
export function resolveOpenCodeExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fileExists: (file: string) => boolean = existsSync,
  readFile: (file: string) => string = (file) => readFileSync(file, "utf8")
): string {
  if (env.OPENCODE_BIN) return env.OPENCODE_BIN;
  const p = platform === "win32" ? path.win32 : path.posix;
  const dirs = (env.PATH || env.Path || "").split(p.delimiter).filter(Boolean);
  const names = platform === "win32" ? ["opencode.exe", "opencode.cmd"] : ["opencode"];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = p.join(dir, name);
      if (!fileExists(candidate)) continue;
      if (!name.endsWith(".cmd")) return candidate;
      const target = shimTarget(candidate, p, readFile);
      if (target && fileExists(target)) return target;
    }
  }
  throw new Error("opencode executable not found. Install opencode or set OPENCODE_BIN to the native opencode executable.");
}

function shimTarget(shim: string, p: typeof path.posix, readFile: (file: string) => string): string | undefined {
  try {
    const match = readFile(shim).match(/"%dp0%\\?([^"]+\.exe)"/i);
    return match?.[1] ? p.join(p.dirname(shim), match[1].replace(/\\/g, p.sep)) : undefined;
  } catch {
    return undefined;
  }
}

interface PendingTurn {
  resolve: (result: DelegationResult) => void;
  reject: (error: Error) => void;
  child: ChildProcessWithoutNullStreams;
  startedAtMs: number;
  inactivityTimeoutMs: number;
  maxDurationMs: number;
  maxSteps: number;
  maxTokens: number;
  steps: number;
  toolSteps: number;
  usage: AgyUsage;
  lastStepText: string;
  allText: string;
  errorMessage?: string | undefined;
  progress: string[];
  settled: boolean;
  inactivityTimer?: NodeJS.Timeout | undefined;
  maxDurationTimer?: NodeJS.Timeout | undefined;
}

const emptyUsage = (): AgyUsage => ({ input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 });

/**
 * Runs opencode one turn at a time (`opencode run --standalone --format json`),
 * translating its event stream into the raw events AgyWorker emits, so job
 * history, overview, pause and resume work unchanged. `--standalone` matters:
 * without it opencode hands the work to a background service that keeps running
 * after the client process is killed, which would make pause/cancel misleading.
 */
export class OpenCodeWorker implements BridgeWorker {
  private pending: PendingTurn | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private queueDepth = 0;
  private sessionId: string | undefined;
  private completedTurns = 0;
  private recentStderr = "";
  private stopGeneration = 0;
  private lastResult: AgyTerminalResult | undefined;
  private turnCounter = 0;

  constructor(private readonly options: OpenCodeWorkerOptions) {
    this.sessionId = options.conversationId;
  }

  delegate(task: string, timeouts: number | DelegationTimeouts = {}): Promise<DelegationResult> {
    if (!task.trim()) return Promise.reject(new Error("task must not be empty"));
    if (task.length > OPENCODE_MAX_BRIEF_CHARS) {
      return Promise.reject(new Error(`opencode briefs are limited to ${OPENCODE_MAX_BRIEF_CHARS} characters (got ${task.length}); split the task.`));
    }
    const inactivityTimeoutMs = typeof timeouts === "number" ? timeouts : (timeouts.inactivityTimeoutMs ?? this.options.defaultTimeoutMs);
    const maxDurationMs = (typeof timeouts === "number" ? undefined : timeouts.maxDurationMs)
      ?? this.options.defaultMaxTurnMs ?? Math.max(this.options.defaultTimeoutMs * 4, inactivityTimeoutMs);
    const maxSteps = (typeof timeouts === "number" ? undefined : timeouts.maxSteps) ?? this.options.defaultMaxSteps ?? Number.POSITIVE_INFINITY;
    const maxTokens = (typeof timeouts === "number" ? undefined : timeouts.maxTokens) ?? this.options.defaultMaxTokens ?? Number.POSITIVE_INFINITY;
    if (!Number.isFinite(inactivityTimeoutMs) || inactivityTimeoutMs <= 0) return Promise.reject(new Error("inactivity timeout must be positive"));
    if (!Number.isFinite(maxDurationMs) || maxDurationMs < inactivityTimeoutMs) {
      return Promise.reject(new Error("maximum duration must be greater than or equal to the inactivity timeout"));
    }
    const generation = this.stopGeneration;
    this.queueDepth += 1;
    const job = this.tail.then(() => {
      if (generation !== this.stopGeneration) throw new Error("OpenCode worker was stopped before the queued turn started");
      return this.runTurn(task, inactivityTimeoutMs, maxDurationMs, maxSteps, maxTokens);
    });
    this.tail = job.catch(() => undefined);
    return job.finally(() => { this.queueDepth -= 1; });
  }

  status(): WorkerStatus {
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

  getConversationId(): string | undefined {
    return this.sessionId;
  }

  async stop(): Promise<void> {
    this.stopGeneration += 1;
    this.sessionId = undefined;
    const pending = this.pending;
    if (pending) await this.kill(pending, new Error("OpenCode worker was stopped"));
  }

  /** Cancel resets the conversation, like AgyWorker. */
  cancelActiveTurn(reason = "OpenCode active turn was canceled"): boolean {
    const pending = this.pending;
    if (!pending) return false;
    this.sessionId = undefined;
    void this.kill(pending, new Error(reason));
    return true;
  }

  /** Interrupt keeps the session, so the conversation can be resumed. */
  interruptActiveTurn(error: Error): void {
    const pending = this.pending;
    if (pending) void this.kill(pending, error);
  }

  /** A one-shot opencode run cannot receive a message mid-turn; the hard deadline still applies. */
  requestGracefulFinish(): boolean {
    return false;
  }

  private buildArgs(task: string): string[] {
    const args = [
      ...(this.options.prefixArgs ?? []),
      "run", "--standalone", "--format", "json", "--archived",
      "--title", this.options.title ?? `bridge-${this.options.role}`
    ];
    if (this.options.model) args.push("--model", this.options.model);
    if (this.options.agent) args.push("--agent", this.options.agent);
    if (this.sessionId) args.push("--session", this.sessionId);
    if (this.options.auto) args.push("--auto");
    args.push("--", task);
    return args;
  }

  private runTurn(task: string, inactivityTimeoutMs: number, maxDurationMs: number, maxSteps: number, maxTokens: number): Promise<DelegationResult> {
    return new Promise<DelegationResult>((resolve, reject) => {
      const child = spawn(this.options.executable, this.buildArgs(task), {
        cwd: this.options.cwd,
        // opencode takes its project directory from PWD, not from the process cwd; an inherited PWD would silently redirect the worker.
        env: { ...workerEnv(), PWD: this.options.cwd },
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      }) as unknown as ChildProcessWithoutNullStreams;
      const turn: PendingTurn = {
        resolve, reject, child,
        startedAtMs: Date.now(),
        inactivityTimeoutMs, maxDurationMs, maxSteps, maxTokens,
        steps: 0, toolSteps: 0,
        usage: emptyUsage(),
        lastStepText: "", allText: "",
        progress: [],
        settled: false
      };
      this.pending = turn;
      this.turnCounter += 1;
      const hadSession = Boolean(this.sessionId);
      let initEmitted = hadSession;
      if (hadSession) this.options.onRawEvent?.({ type: "init", conversationId: this.sessionId, init: { cwd: this.options.cwd } });

      this.resetInactivity(turn);
      turn.maxDurationTimer = setTimeout(() => {
        void this.kill(turn, new AgyTimeoutError("max_duration", maxDurationMs));
      }, maxDurationMs);

      readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
        if (turn.settled || !line.trim()) return;
        let event: Record<string, any>;
        try { event = JSON.parse(line); } catch { return; }
        if (typeof event.sessionID === "string" && !this.sessionId) this.sessionId = event.sessionID;
        if (!initEmitted && this.sessionId) {
          initEmitted = true;
          this.options.onRawEvent?.({ type: "init", conversationId: this.sessionId, init: { cwd: this.options.cwd } });
        }
        this.resetInactivity(turn);
        this.handleEvent(turn, event);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        this.recentStderr = (this.recentStderr + text).slice(-this.options.maxStderrBytes);
        this.options.onRawEvent?.({ type: "stderr", text });
      });
      child.on("error", (error) => {
        this.finish(turn, new Error(`Failed to start opencode: ${error.message}`));
      });
      child.on("exit", (code, signal) => {
        if (turn.settled) return;
        // Let buffered stdout lines flush before judging the outcome.
        setImmediate(() => {
          if (turn.settled) return;
          if (turn.errorMessage) return this.finish(turn, new Error(turn.errorMessage));
          if (code !== 0) return this.finish(turn, new Error(`opencode exited before a result (code=${code ?? "null"}, signal=${signal ?? "null"})`));
          const response = (turn.lastStepText || turn.allText).trim();
          if (!response) return this.finish(turn, new Error("opencode finished with an empty response"));
          this.finish(turn, undefined, response);
        });
      });
    });
  }

  private handleEvent(turn: PendingTurn, event: Record<string, any>): void {
    const part = (event.part ?? {}) as Record<string, any>;
    const conversation_id = this.sessionId;
    switch (event.type) {
      case "step_start": {
        turn.steps += 1;
        turn.lastStepText = "";
        this.options.onRawEvent?.({ type: "step", stepUpdate: { conversation_id, step_index: turn.steps, step_type: "agent_response", state: "ACTIVE" } });
        if (turn.steps > turn.maxSteps) void this.kill(turn, new AgyBudgetError("steps", turn.maxSteps));
        break;
      }
      case "tool_use": {
        turn.toolSteps += 1;
        const state = (part.state ?? {}) as Record<string, any>;
        const name = mapOpenCodeToolName(String(part.tool ?? "tool"));
        const failed = state.status === "error";
        const output = typeof state.output === "string" ? state.output.slice(0, MAX_TOOL_OUTPUT_CHARS) : undefined;
        this.options.onRawEvent?.({
          type: "step",
          stepUpdate: {
            conversation_id,
            step_index: 1_000 + turn.toolSteps,
            step_type: "tool",
            state: failed ? "ERROR" : "DONE",
            tool_name: name,
            tool_info: { name, parameters: state.input ?? {}, ...(output ? { output } : {}) },
            ...(failed && typeof state.error === "string" ? { error_message: state.error.slice(0, 500) } : {})
          }
        });
        turn.progress.push(`tool:${name}`);
        break;
      }
      case "text": {
        const text = typeof part.text === "string" ? part.text : "";
        turn.lastStepText += text;
        turn.allText += text;
        this.options.onRawEvent?.({ type: "step", stepUpdate: { conversation_id, step_index: turn.steps, step_type: "agent_response", state: "ACTIVE", text_delta: text.slice(0, 512) } });
        break;
      }
      case "step_finish": {
        const tokens = (part.tokens ?? {}) as Record<string, any>;
        turn.usage.input_tokens += Number(tokens.input) || 0;
        turn.usage.output_tokens += Number(tokens.output) || 0;
        turn.usage.thinking_tokens += Number(tokens.reasoning) || 0;
        turn.usage.cache_read_tokens += Number(tokens.cache?.read) || 0;
        turn.usage.total_tokens = turn.usage.input_tokens + turn.usage.output_tokens;
        this.options.onRawEvent?.({ type: "step", stepUpdate: { conversation_id, step_index: turn.steps, step_type: "agent_response", state: "DONE", usage: { ...turn.usage } } });
        if (turn.usage.total_tokens >= turn.maxTokens) void this.kill(turn, new AgyBudgetError("tokens", turn.maxTokens));
        break;
      }
      case "error": {
        const error = (event.error ?? {}) as Record<string, any>;
        turn.errorMessage = String(error.message ?? error.type ?? "opencode reported an error").slice(0, 1_000);
        break;
      }
      default:
        break;
    }
  }

  private resetInactivity(turn: PendingTurn): void {
    if (turn.inactivityTimer) clearTimeout(turn.inactivityTimer);
    turn.inactivityTimer = setTimeout(() => {
      void this.kill(turn, new AgyTimeoutError("inactivity", turn.inactivityTimeoutMs));
    }, turn.inactivityTimeoutMs);
  }

  private async kill(turn: PendingTurn, error: Error): Promise<void> {
    if (turn.settled) return;
    this.finish(turn, error, undefined, false);
    try {
      await (this.options.terminateTree ?? terminateProcessTree)(turn.child);
    } catch {
      /* the process may already be gone */
    }
  }

  /** `emitResult` is false when the controller killed the turn (pause, cancel, timeout): agy emits no result event then either. */
  private finish(turn: PendingTurn, error?: Error, response?: string, emitResult = true): void {
    if (turn.settled) return;
    turn.settled = true;
    if (turn.inactivityTimer) clearTimeout(turn.inactivityTimer);
    if (turn.maxDurationTimer) clearTimeout(turn.maxDurationTimer);
    if (this.pending === turn) this.pending = undefined;
    const durationSeconds = Math.max(0, (Date.now() - turn.startedAtMs) / 1_000);
    const conversationId = this.sessionId ?? "";
    if (error || response === undefined) {
      if (emitResult) {
        this.options.onRawEvent?.({
          type: "result",
          result: { conversation_id: conversationId, status: "ERROR", response: "", error: error?.message ?? "opencode failed", duration_seconds: durationSeconds, num_turns: turn.steps, usage: { ...turn.usage } },
          deniedDelta: [],
          deniedBaselineTrusted: true
        });
      }
      turn.reject(error ?? new Error("opencode failed"));
      return;
    }
    const result: AgyTerminalResult = {
      conversation_id: conversationId,
      status: "SUCCESS",
      response,
      duration_seconds: durationSeconds,
      num_turns: turn.steps,
      usage: { ...turn.usage },
      denied_actions: []
    };
    this.lastResult = result;
    this.completedTurns += 1;
    this.options.onRawEvent?.({ type: "result", result, deniedDelta: [], deniedBaselineTrusted: true });
    turn.resolve({
      role: this.options.role,
      response,
      conversationId,
      status: "SUCCESS",
      durationSeconds,
      cliDurationSeconds: durationSeconds,
      numTurns: turn.steps,
      usage: { ...turn.usage },
      cumulativeUsage: { ...turn.usage },
      progress: turn.progress.slice(-50)
    });
  }
}
