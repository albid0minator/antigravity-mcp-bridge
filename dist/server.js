import * as z from "zod/v4";
import { TaskAwareServer } from "./task-aware-server.js";
import { PROVIDERS } from "./providers.js";
const roleSchema = z.enum(["implementer", "tester"]);
const optionalRoleSchema = roleSchema.optional().describe("Omit to target both roles");
const jobStatusSchema = z.enum(["queued", "running", "succeeded", "failed", "canceled", "orphaned"]);
function success(data, summary) {
    const structuredContent = JSON.parse(JSON.stringify(data));
    return { content: [{ type: "text", text: summary }], structuredContent };
}
/** Results also carry ids under the parameter names (worker_id, job_id), so callers can pass them straight back. */
function withIds(result) {
    return { ...result, worker_id: result.workerId, job_id: result.jobId };
}
function failure(error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
        content: [{ type: "text", text: message }],
        structuredContent: { error: message },
        isError: true
    };
}
/** Interval between MCP progress notifications while a wait is pending (keeps host idle timeouts from firing). */
export const PROGRESS_KEEPALIVE_MS = 30_000;
export function createServer(manager, options = {}) {
    const progressIntervalMs = options.progressIntervalMs ?? PROGRESS_KEEPALIVE_MS;
    // The default "core" toolset does not register legacy/maintenance tools at all, so they cost no controller context.
    const fullToolset = manager.getToolset() === "full";
    const registerLegacy = (name, config, handler) => {
        if (fullToolset)
            server.registerTool(name, config, handler);
    };
    const server = new TaskAwareServer({ name: "antigravity-mcp-bridge", version: "0.5.0" }, manager);
    const clientName = () => server.server.getClientVersion()?.name;
    /** Host configuration warnings, appended once per process to the first dispatch-like response. */
    const withHostWarnings = (summary) => {
        const warnings = manager.takeFirstCallHostWarnings(clientName());
        return warnings.length > 0 ? `${summary} HOST WARNING: ${warnings.join(" ")}` : summary;
    };
    /** Shared terminal wait for wait_task and dispatch/follow-up with wait: true. */
    const waitForTerminal = async (jobId, context) => {
        const repeated = manager.isRepeatedWait(jobId);
        // Progress notifications only when the caller supplied a token (MCP spec); never part of the result.
        const progressToken = context.mcpReq._meta?.progressToken;
        let progress = 0;
        const keepalive = progressToken === undefined ? undefined : setInterval(() => {
            try {
                progress += 1;
                const live = manager.inspectTask(jobId);
                const message = `${live.status}${live.last_progress ? `: ${live.last_progress}` : ""}`.slice(0, 160);
                void context.mcpReq.notify({ method: "notifications/progress", params: { progressToken, progress, message } }).catch(() => undefined);
            }
            catch {
                // A failed keepalive must never affect the wait.
            }
        }, progressIntervalMs);
        keepalive?.unref();
        try {
            return await finishWait(jobId, repeated, context.mcpReq.signal);
        }
        finally {
            if (keepalive)
                clearInterval(keepalive);
        }
    };
    const finishWait = async (jobId, repeated, signal) => {
        const result = await manager.waitTaskUntilTerminal(jobId, { signal });
        const warned = result.warnings && result.warnings.length > 0
            ? ` - ${result.warnings.length} warning(s): ${result.warnings.join(" ")}`
            : "";
        const hint = repeated
            ? " Hint: a previous wait on this job was cut short by the host; check the README 'Host configuration' section (host tool timeout and code-mode wrapping)."
            : "";
        const summary = `Job ${result.job_id} finished with status ${result.status}${warned}. Compact result included; do not call inspect_task unless diagnostics are needed.${hint}`;
        return { result, summary };
    };
    /** Hosts have ended their turn after a fire-and-forget dispatch, so the response says what to do. */
    const NOT_DONE = " NOT FINISHED and nothing will notify you: call wait_task with this job_id before ending your turn.";
    // --- Controller Tools ---
    server.registerTool("runtime_info", {
        description: "Build, limits, providers and usage protocol. Call once per session or restart.",
        inputSchema: z.object({})
    }, () => success({ ...manager.getRuntimeInfo(), providers: manager.getProviderState(), host_warnings: manager.getHostWarnings(clientName()), instructions: manager.serverInstructions() }, "Bridge runtime identity, limits, and usage protocol."));
    server.registerTool("set_preferences", {
        description: "Only on user request: save allowed providers; [] clears.",
        inputSchema: z.object({
            providers: z.array(z.enum(PROVIDERS)).max(PROVIDERS.length).describe("Preferred first")
        })
    }, ({ providers }) => {
        try {
            const state = manager.setPreferences({ providers });
            return success(state, `Active providers: ${state.active.join(", ")}.`);
        }
        catch (error) {
            return failure(error);
        }
    });
    server.registerTool("list_models", {
        title: "List agy Models",
        description: "List agy (Gemini) model ids.",
        inputSchema: z.object({
            refresh: z.boolean().optional().describe("Skip cache")
        })
    }, async ({ refresh }) => {
        try {
            const result = await manager.listModels({ refresh });
            return success(result, `Found ${result.models.length} models (cached=${result.cached}).`);
        }
        catch (error) {
            return failure(error);
        }
    });
    server.registerTool("create_worker", {
        title: "Create Worker",
        description: "Create a persistent worker.",
        inputSchema: z.object({
            role: roleSchema.describe("implementer edits; tester reviews (not a read-only sandbox)"),
            workspace: z.string().min(1).describe("Directory inside the allowed roots"),
            required_tools: z.array(z.string().min(1).max(64)).max(16).optional().describe("Executables that must exist"),
            model: z.string().optional().describe("agy: id from list_models; claude: alias; opencode: provider/model"),
            effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional().describe("agy/claude only"),
            constraints: z.string().optional().describe("Prepended to every task"),
            provider: z.enum(PROVIDERS).optional().describe("Default: first active"),
            resume_job_id: z.string().min(1).optional().describe("Resume that job's conversation"),
            resume_conversation_id: z.string().min(1).optional().describe("Conversation to resume")
        })
    }, async ({ role, workspace, required_tools, model, effort, constraints, provider, resume_job_id, resume_conversation_id }) => {
        try {
            const result = await manager.createWorker({ role, workspace, requiredTools: required_tools, model, effort, constraints, provider, resumeJobId: resume_job_id, resumeConversationId: resume_conversation_id });
            return success(withIds(result), withHostWarnings(`Created worker ${result.workerId} (${result.role}) in ${result.workspace}.`));
        }
        catch (error) {
            return failure(error);
        }
    });
    server.registerTool("dispatch_task", {
        title: "Dispatch Task",
        description: "Run one coherent task that fits the deadline; split multi-part work. wait: true returns the final result (use when nothing runs in parallel); else call wait_task once.",
        inputSchema: z.object({
            worker_id: z.string().min(1).describe("Worker ID"),
            brief: z.string().min(1).describe("Decision-complete brief (opencode: max 8000 chars)"),
            request_key: z.string().min(1).max(128).optional().describe("Same key = retry, not new work"),
            wait: z.boolean().optional().describe("Block until done"),
            total_duration_seconds: z.number().positive().max(86_400).optional().describe("Total seconds incl. queue"),
            timeout_seconds: z.number().positive().max(86_400).optional()
                .describe("Deprecated"),
            inactivity_timeout_seconds: z.number().positive().max(86_400).optional()
                .describe("Seconds without progress before kill"),
            max_duration_seconds: z.number().positive().max(86_400).optional()
                .describe("Hard cap in seconds")
        })
    }, async ({ worker_id, brief, request_key, wait, total_duration_seconds, timeout_seconds, inactivity_timeout_seconds, max_duration_seconds }, context) => {
        try {
            if (timeout_seconds !== undefined && inactivity_timeout_seconds !== undefined) {
                throw new Error("Use either timeout_seconds or inactivity_timeout_seconds, not both");
            }
            const result = await manager.dispatchTask(worker_id, brief, inactivity_timeout_seconds ?? timeout_seconds, max_duration_seconds, { requestKey: request_key, totalDurationSeconds: total_duration_seconds });
            const summary = result.warnings && result.warnings.length > 0
                ? `Dispatched task ${result.jobId} to ${result.role} worker ${result.workerId} (status: ${result.status}). WARNING: ${result.warnings.join(" ")}`
                : `Dispatched task ${result.jobId} to ${result.role} worker ${result.workerId} (status: ${result.status}).`;
            if (wait === true) {
                const waited = await waitForTerminal(result.jobId, context);
                const dispatchNote = result.warnings && result.warnings.length > 0 ? ` DISPATCH WARNING: ${result.warnings.join(" ")}` : "";
                return success(waited.result, withHostWarnings(`${waited.summary}${dispatchNote}`));
            }
            return success(withIds(result), withHostWarnings(`${summary}${NOT_DONE}`));
        }
        catch (error) {
            return failure(error);
        }
    });
    server.registerTool("wait_task", {
        title: "Wait on Task",
        description: "Block until the job ends and return its result. Never poll. Host tool timeout must exceed the job deadline.",
        inputSchema: z.object({
            job_id: z.string().min(1).describe("Job ID")
        })
    }, async ({ job_id }, context) => {
        try {
            const { result, summary } = await waitForTerminal(job_id, context);
            return success(result, summary);
        }
        catch (error) {
            return failure(error);
        }
    });
    server.registerTool("send_followup", {
        title: "Send Followup",
        description: "More work in the same worker conversation.",
        inputSchema: z.object({
            worker_id: z.string().min(1).describe("Worker ID"),
            finding: z.string().min(1).describe("Finding or task"),
            request_key: z.string().min(1).max(128).optional().describe("Same key = retry, not new work"),
            wait: z.boolean().optional().describe("Block until done"),
            total_duration_seconds: z.number().positive().max(86_400).optional().describe("Total seconds incl. queue"),
            timeout_seconds: z.number().positive().max(86_400).optional()
                .describe("Deprecated"),
            inactivity_timeout_seconds: z.number().positive().max(86_400).optional()
                .describe("Seconds without progress before kill"),
            max_duration_seconds: z.number().positive().max(86_400).optional()
                .describe("Hard cap in seconds")
        })
    }, async ({ worker_id, finding, request_key, wait, total_duration_seconds, timeout_seconds, inactivity_timeout_seconds, max_duration_seconds }, context) => {
        try {
            if (timeout_seconds !== undefined && inactivity_timeout_seconds !== undefined) {
                throw new Error("Use either timeout_seconds or inactivity_timeout_seconds, not both");
            }
            const result = await manager.sendFollowup(worker_id, finding, inactivity_timeout_seconds ?? timeout_seconds, max_duration_seconds, { requestKey: request_key, totalDurationSeconds: total_duration_seconds });
            if (wait === true) {
                const waited = await waitForTerminal(result.jobId, context);
                return success(waited.result, withHostWarnings(waited.summary));
            }
            return success(withIds(result), withHostWarnings(`Enqueued follow-up ${result.jobId} on worker ${result.workerId}.${NOT_DONE}`));
        }
        catch (error) {
            return failure(error);
        }
    });
    server.registerTool("inspect_task", {
        title: "Inspect Task",
        description: "Job diagnostics, for failures only.",
        inputSchema: z.object({
            job_id: z.string().min(1).describe("Job ID"),
            include_prompt: z.boolean().optional().describe("Add brief and prompt"),
            include_steps: z.boolean().optional().describe("Add step events"),
            step_offset: z.number().int().min(0).optional().describe("First step (default 0)"),
            step_limit: z.number().int().min(1).max(100).optional().describe("Default 20")
        })
    }, async ({ job_id, include_prompt, include_steps, step_offset, step_limit }) => {
        try {
            const result = manager.inspectTask(job_id, { includePrompt: include_prompt, includeSteps: include_steps, stepOffset: step_offset, stepLimit: step_limit });
            const stepsNote = result.step_events
                ? ` (${result.step_events.length}/${result.total_steps} diagnostic steps shown)`
                : "";
            return success(result, `Inspected job ${result.job_id}: status ${result.status}${stepsNote}.`);
        }
        catch (error) {
            return failure(error);
        }
    });
    server.registerTool("pause_task", {
        title: "Pause Task",
        description: "Stop a job but keep its conversation (resume: create_worker resume_job_id).",
        inputSchema: z.object({
            job_id: z.string().min(1).describe("Job ID")
        })
    }, async ({ job_id }) => {
        try {
            const result = await manager.pauseTask(job_id);
            const summary = result.paused
                ? `Job ${result.jobId} paused (active=${result.active}); resume with conversation ${result.conversationId ?? "unknown"}.`
                : `Job ${result.jobId} was already terminal with status ${result.status}; nothing paused.`;
            return success(result, summary);
        }
        catch (error) {
            return failure(error);
        }
    });
    server.registerTool("cancel_task", {
        title: "Cancel Task",
        description: "Cancel a job; an active one loses its conversation.",
        inputSchema: z.object({
            job_id: z.string().min(1).describe("Job ID")
        })
    }, async ({ job_id }) => {
        try {
            const result = await manager.cancelTask(job_id);
            const summary = result.status === "canceled"
                ? `Job ${result.jobId} canceled (active=${result.active}).`
                : `Job ${result.jobId} was already terminal with status ${result.status} (active=false).`;
            return success(result, summary);
        }
        catch (error) {
            return failure(error);
        }
    });
    server.registerTool("close_worker", {
        title: "Close Worker",
        description: "Cancel its jobs and close the worker.",
        inputSchema: z.object({
            worker_id: z.string().min(1).describe("Worker ID")
        })
    }, async ({ worker_id }) => {
        try {
            const result = await manager.closeWorker(worker_id);
            return success(result, `Closed worker ${result.workerId}.`);
        }
        catch (error) {
            return failure(error);
        }
    });
    server.registerTool("agy_events", {
        title: "Poll Antigravity Events",
        description: "Diagnostics only: raw events. Do not poll.",
        inputSchema: z.object({
            worker_id: z.string().optional().describe("Worker ID"),
            job_id: z.string().optional().describe("Job ID"),
            after_cursor: z.number().int().min(0).optional().describe("Only newer events"),
            limit: z.number().int().min(1).max(500).optional().describe("Default 50")
        })
    }, ({ worker_id, job_id, after_cursor, limit }) => {
        try {
            const result = manager.getEvents({ workerId: worker_id, jobId: job_id, afterCursor: after_cursor, limit });
            return success(result, `Retrieved ${result.events.length} events (latest cursor: ${result.latest_cursor}).`);
        }
        catch (error) {
            return failure(error);
        }
    });
    server.registerTool("overview", {
        title: "Antigravity Workers Overview",
        description: "Recent jobs per worker. Do not poll.",
        inputSchema: z.object({
            worker_id: z.string().optional().describe("Worker ID"),
            limit: z.number().int().min(1).max(50).optional().describe("Default 10")
        })
    }, async ({ worker_id, limit }) => {
        try {
            const result = await manager.getOverview({ workerId: worker_id, limit });
            return success(result, `Overview of ${result.workers.length} worker(s).`);
        }
        catch (error) {
            return failure(error);
        }
    });
    server.registerTool("agy_history", {
        title: "Antigravity Task History",
        description: "Past jobs, including before restarts.",
        inputSchema: z.object({
            worker_id: z.string().optional().describe("Worker ID"),
            status: jobStatusSchema.optional().describe("Status"),
            limit: z.number().int().min(1).max(100).optional().describe("Default 20")
        })
    }, async ({ worker_id, status, limit }) => {
        try {
            const result = await manager.getHistory({ workerId: worker_id, status, limit });
            return success(result, `Retrieved ${result.jobs.length} jobs in history.`);
        }
        catch (error) {
            return failure(error);
        }
    });
    registerLegacy("delete_task", {
        title: "Delete Task History",
        description: "Delete a completed task run and its event history from disk. Fails if the task is currently active (queued or running).",
        inputSchema: z.object({
            job_id: z.string().min(1).describe("Job ID of the finished task to delete")
        })
    }, async ({ job_id }) => {
        try {
            const result = await manager.deleteJob(job_id);
            return success(result, `Deleted task ${result.jobId} from history.`);
        }
        catch (error) {
            return failure(error);
        }
    });
    registerLegacy("clean_history", {
        title: "Clean Task History",
        description: "Prune or clean historical task runs by workspace/project, status, age, or keeping the newest N runs. Active tasks are automatically protected.",
        inputSchema: z.object({
            job_id: z.string().optional().describe("Clean a specific job ID"),
            workspace: z.string().optional().describe("Filter cleanup to a specific workspace directory or project name"),
            terminal_only: z.boolean().optional().describe("If true, only deletes completed jobs (succeeded, failed, canceled). Defaults to true if neither status nor all are specified."),
            status: z.union([jobStatusSchema, z.array(jobStatusSchema)]).optional().describe("Filter cleanup to specific statuses (e.g. failed, canceled)"),
            older_than_days: z.number().min(0).optional().describe("Only clean tasks older than this many days"),
            keep: z.number().int().min(0).optional().describe("Preserve the newest N tasks matching the criteria"),
            all: z.boolean().optional().describe("If true, deletes all historical tasks matching filters without requiring terminal_only")
        })
    }, async ({ job_id, workspace, terminal_only, status, older_than_days, keep, all }) => {
        try {
            const isTerminalOnly = terminal_only !== undefined ? terminal_only : (all ? false : true);
            const result = await manager.cleanJobs({
                jobId: job_id,
                workspace,
                terminalOnly: isTerminalOnly,
                status: status,
                olderThanDays: older_than_days,
                keep
            });
            return success(result, `Cleaned ${result.deletedCount} tasks from history.`);
        }
        catch (error) {
            return failure(error);
        }
    });
    server.registerTool("open_dashboard", {
        title: "Open Antigravity Dashboard",
        description: "URL of the read-only web dashboard.",
        inputSchema: z.object({
            worker_id: z.string().optional().describe("Worker ID"),
            job_id: z.string().optional().describe("Job ID"),
            workspace: z.string().optional().describe("Workspace or project")
        })
    }, async ({ worker_id, job_id, workspace }) => {
        try {
            const dashboardUrl = await manager.getDashboardUrl({ workerId: worker_id, jobId: job_id, workspace });
            if (!dashboardUrl) {
                throw new Error("Dashboard is disabled via configuration (AGY_DASHBOARD_ENABLED=false)");
            }
            const structuredContent = {
                dashboard_url: dashboardUrl,
                read_only: true,
                ...(worker_id ? { worker_id } : {}),
                ...(job_id ? { job_id } : {}),
                ...(workspace ? { workspace } : {})
            };
            return {
                content: [
                    {
                        type: "text",
                        text: `Antigravity dashboard available at ${dashboardUrl} (read-only).`
                    },
                    {
                        type: "resource_link",
                        uri: dashboardUrl,
                        name: "antigravity-dashboard",
                        title: "Antigravity Dashboard"
                    }
                ],
                structuredContent
            };
        }
        catch (error) {
            return failure(error);
        }
    });
    // --- Compatibility Tools ---
    registerLegacy("agy_delegate", {
        title: "Delegate to Antigravity",
        description: "Send one bounded task to a persistent Antigravity implementer or tester conversation.",
        inputSchema: z.object({
            role: roleSchema.describe("Implementer may edit; tester is launched with --mode plan (advisory: current agy ignores it with slash commands disabled)"),
            task: z.string().min(1).describe("Decision-complete task or review brief"),
            cwd: z.string().min(1).describe("Existing workspace directory inside AGY_ALLOWED_ROOTS"),
            timeoutSeconds: z.number().positive().max(86_400).optional()
                .describe("Inactivity timeout in seconds"),
            maxDurationSeconds: z.number().positive().max(86_400).optional()
                .describe("Absolute wall-clock safety cap in seconds")
        })
    }, async ({ role, task, cwd, timeoutSeconds, maxDurationSeconds }) => {
        try {
            const result = await manager.delegate(role, task, cwd, timeoutSeconds, maxDurationSeconds);
            return success(result, result.response);
        }
        catch (error) {
            return failure(error);
        }
    });
    registerLegacy("agy_status", {
        title: "Antigravity worker status",
        description: "Inspect compact legacy worker status. Stderr diagnostics are opt-in and bounded.",
        inputSchema: z.object({
            role: optionalRoleSchema,
            include_diagnostics: z.boolean().optional().describe("Include at most 2048 characters of recent stderr per worker (default false)")
        })
    }, ({ role, include_diagnostics }) => {
        const statuses = manager.status(role);
        const workers = statuses.map(({ recentStderr, ...status }) => ({
            ...status,
            ...(include_diagnostics && recentStderr ? { recentStderr: recentStderr.slice(-2_048) } : {})
        }));
        return success({ workers }, `${workers.length} legacy worker status record(s).`);
    });
    registerLegacy("agy_stop", {
        title: "Stop Antigravity workers",
        description: "Stop one role or both while retaining in-memory status metadata.",
        inputSchema: z.object({ role: optionalRoleSchema })
    }, async ({ role }) => {
        try {
            await manager.stop(role);
            return success({ stopped: role ?? "all" }, `Stopped ${role ?? "all Antigravity workers"}.`);
        }
        catch (error) {
            return failure(error);
        }
    });
    registerLegacy("agy_reset", {
        title: "Reset Antigravity conversations",
        description: "Stop and forget one role or both. The next delegation starts a fresh conversation.",
        inputSchema: z.object({ role: optionalRoleSchema })
    }, async ({ role }) => {
        try {
            await manager.reset(role);
            return success({ reset: role ?? "all" }, `Reset ${role ?? "all Antigravity workers"}.`);
        }
        catch (error) {
            return failure(error);
        }
    });
    return server;
}
//# sourceMappingURL=server.js.map