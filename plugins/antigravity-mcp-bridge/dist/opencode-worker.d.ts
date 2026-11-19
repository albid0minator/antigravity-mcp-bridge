import { type ChildProcessWithoutNullStreams } from "node:child_process";
import type { DelegationResult } from "./agy-protocol.js";
import { type AgyWorkerRawEvent, type DelegationTimeouts, type WorkerStatus } from "./agy-worker.js";
import type { Role } from "./config.js";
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
export declare const OPENCODE_MAX_BRIEF_CHARS = 8000;
export declare function mapOpenCodeToolName(name: string): string;
/**
 * Find the native opencode executable. npm installs a `.cmd` shim on Windows,
 * which cannot be spawned without a shell, so read the shim and use the exe it
 * points at. `OPENCODE_BIN` always wins.
 */
export declare function resolveOpenCodeExecutable(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, fileExists?: (file: string) => boolean, readFile?: (file: string) => string): string;
/**
 * Runs opencode one turn at a time (`opencode run --standalone --format json`),
 * translating its event stream into the raw events AgyWorker emits, so job
 * history, overview, pause and resume work unchanged. `--standalone` matters:
 * without it opencode hands the work to a background service that keeps running
 * after the client process is killed, which would make pause/cancel misleading.
 */
export declare class OpenCodeWorker implements BridgeWorker {
    private readonly options;
    private pending;
    private tail;
    private queueDepth;
    private sessionId;
    private completedTurns;
    private recentStderr;
    private stopGeneration;
    private lastResult;
    private turnCounter;
    constructor(options: OpenCodeWorkerOptions);
    delegate(task: string, timeouts?: number | DelegationTimeouts): Promise<DelegationResult>;
    status(): WorkerStatus;
    getConversationId(): string | undefined;
    stop(): Promise<void>;
    /** Cancel resets the conversation, like AgyWorker. */
    cancelActiveTurn(reason?: string): boolean;
    /** Interrupt keeps the session, so the conversation can be resumed. */
    interruptActiveTurn(error: Error): void;
    /** A one-shot opencode run cannot receive a message mid-turn; the hard deadline still applies. */
    requestGracefulFinish(): boolean;
    private buildArgs;
    private runTurn;
    private handleEvent;
    private resetInactivity;
    private kill;
    /** `emitResult` is false when the controller killed the turn (pause, cancel, timeout): agy emits no result event then either. */
    private finish;
}
