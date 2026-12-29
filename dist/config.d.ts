import type { ClaudePermissionMode } from "./claude-worker.js";
import { type WorkerProvider } from "./providers.js";
export type Role = "implementer" | "tester";
export type Toolset = "core" | "full";
export interface BridgeConfig {
    executable: string;
    baseArgs?: string[];
    allowedRoots: string[];
    /** Extra directories every worker may read in addition to its workspace (agy --add-dir). */
    addDirs?: string[];
    /** "core" (default) hides the legacy/maintenance tools; "full" registers every tool. */
    toolset?: Toolset;
    runsDir?: string;
    model?: string;
    effort?: "low" | "medium" | "high" | "xhigh" | "max";
    /** agy --mode per role. Defaults: implementer "accept-edits", tester "plan". */
    implementerMode?: AgyMode;
    testerMode?: AgyMode;
    /** Models tried in order when the worker model is unavailable (503 / no capacity). */
    fallbackModels?: string[];
    /** Native opencode executable; resolved from PATH when unset (OPENCODE_BIN). */
    opencodeBin?: string;
    /** Arguments inserted before `run` (tests / wrappers). */
    opencodePrefixArgs?: string[];
    /** Pass --auto to opencode (OPENCODE_AUTO=1). Off by default. */
    opencodeAuto?: boolean;
    opencodeAgent?: string;
    /** Hard limit on usable providers for this host (AGY_PROVIDERS). */
    providers?: WorkerProvider[];
    /** Where the saved provider preference lives. */
    preferencesFile?: string;
    /** Native Claude Code executable; resolved from PATH when unset (CLAUDE_BIN). */
    claudeBin?: string;
    /** True when this bridge was started by one of its own workers (AGY_BRIDGE_WORKER). */
    insideWorker?: boolean;
    claudePrefixArgs?: string[];
    claudeModel?: string;
    claudePermissionMode?: ClaudePermissionMode;
    claudeTesterPermissionMode?: ClaudePermissionMode;
    agent?: string;
    sandbox: boolean;
    dangerouslySkipPermissions: boolean;
    /** Legacy property name retained for API compatibility; now the inactivity timeout. */
    defaultTimeoutMs: number;
    maxTurnTimeoutMs?: number;
    /** Maximum logical Antigravity steps per turn. */
    maxSteps?: number;
    /** Maximum streamed turn tokens observed before another step may start. */
    maxTurnTokens?: number;
    maxStderrBytes: number;
    /** Append the lean working-rules/handoff contract to every job prompt (AGY_WORKER_RULES=off disables). */
    workerRules?: boolean;
    dashboardEnabled?: boolean;
    /** Open the mini live page in the browser when the first job starts. */
    miniAutoOpen?: boolean;
    dashboardPort?: number;
}
export declare function resolveDefaultRunsDir(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, homeDirectory?: string): string;
export declare function resolveCandidateRunsDirs(configuredRunsDir?: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, homeDirectory?: string): string[];
export type AgyMode = "accept-edits" | "auto" | "plan";
/**
 * Per-user configuration file, so marketplace installs (whose working
 * directory is a versioned plugin cache) can still name the real workspace
 * roots Antigravity workers may touch. Env variables keep precedence.
 */
export declare function resolveUserConfigPath(env?: NodeJS.ProcessEnv, homeDirectory?: string): string;
export interface UserConfigFile {
    allowed_roots?: string[];
    add_dirs?: string[];
    toolset?: string;
}
/** Read `toolset` from the per-user config file; an invalid value is a hard error. */
export declare function readUserToolset(env?: NodeJS.ProcessEnv, homeDirectory?: string, reader?: (file: string) => string): Toolset | undefined;
/**
 * Read `allowed_roots` from the per-user config file. Returns undefined when
 * the file is absent; malformed JSON or a non-array value is a hard error so
 * a typo cannot silently widen or narrow the workspace boundary.
 */
export declare function readUserAllowedRoots(env?: NodeJS.ProcessEnv, homeDirectory?: string, reader?: (file: string) => string): string[] | undefined;
/** Read `add_dirs` (extra worker directories) from the per-user config file; same validation as allowed_roots. */
export declare function readUserAddDirs(env?: NodeJS.ProcessEnv, homeDirectory?: string, reader?: (file: string) => string): string[] | undefined;
export declare function resolveAllowedWorkspace(cwd: string, roots: string[]): string;
export declare function loadConfig(env?: NodeJS.ProcessEnv, startDirectory?: string, options?: {
    resolveExecutable?: boolean;
    fileExists?: (p: string) => boolean;
    homeDirectory?: string;
    configReader?: (file: string) => string;
}): BridgeConfig;
