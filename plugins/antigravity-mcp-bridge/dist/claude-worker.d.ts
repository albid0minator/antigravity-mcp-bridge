import type { DelegationResult } from "./agy-protocol.js";
import { type AgyWorkerRawEvent, type DelegationTimeouts, type WorkerStatus } from "./agy-worker.js";
import type { Role } from "./config.js";
import type { BridgeWorker } from "./opencode-worker.js";
export type ClaudePermissionMode = "acceptEdits" | "auto" | "plan";
export interface ClaudeWorkerOptions {
    role: Role;
    cwd: string;
    executable: string;
    prefixArgs?: string[] | undefined;
    model?: string | undefined;
    effort?: string | undefined;
    permissionMode: ClaudePermissionMode;
    addDirs?: string[] | undefined;
    /** Resume an existing Claude Code session. */
    conversationId?: string | undefined;
    defaultTimeoutMs: number;
    defaultMaxTurnMs?: number | undefined;
    defaultMaxSteps?: number | undefined;
    defaultMaxTokens?: number | undefined;
    maxStderrBytes: number;
    onRawEvent?: ((event: AgyWorkerRawEvent) => void) | undefined;
}
/**
 * Runs Claude Code one turn at a time (`claude -p --output-format stream-json`),
 * translating its events into the ones AgyWorker emits. `--strict-mcp-config`
 * without a config keeps the worker from loading this bridge and delegating to
 * itself. The brief goes on stdin, so it has no command-line length limit.
 */
export declare class ClaudeWorker implements BridgeWorker {
    private readonly options;
    private pending;
    private tail;
    private queueDepth;
    private sessionId;
    private completedTurns;
    private recentStderr;
    private stopGeneration;
    private lastResult;
    constructor(options: ClaudeWorkerOptions);
    delegate(task: string, timeouts?: number | DelegationTimeouts): Promise<DelegationResult>;
    status(): WorkerStatus;
    getConversationId(): string | undefined;
    stop(): Promise<void>;
    /** Cancel resets the conversation, like AgyWorker. */
    cancelActiveTurn(reason?: string): boolean;
    /** Interrupt keeps the session, so the conversation can be resumed. */
    interruptActiveTurn(error: Error): void;
    /** A one-shot run cannot receive a message mid-turn; the hard deadline still applies. */
    requestGracefulFinish(): boolean;
    private buildArgs;
    private runTurn;
    private handleEvent;
    private handleAssistantBlock;
    private handleToolResult;
    private resetInactivity;
    private kill;
    /** `emitResult` is false when the controller killed the turn, matching AgyWorker. */
    private finish;
}
