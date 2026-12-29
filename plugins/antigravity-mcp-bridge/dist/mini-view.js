import { normalizeDeniedAction } from "./agy-protocol.js";
import { addDeniedAction, stepDenial } from "./job-activity.js";
const MAX_FEED_ITEMS = 40;
const MAX_ITEM_CHARS = 2_000;
const MAX_BRIEF_CHARS = 200;
const TARGET_KEYS = ["CommandLine", "command", "TargetFile", "AbsolutePath", "FilePath", "file_path", "filePath", "path", "Path", "pattern", "Query"];
/** Keep the newest characters: that is what the worker is doing now. */
function tail(text) {
    return text.length > MAX_ITEM_CHARS ? `…${text.slice(-MAX_ITEM_CHARS)}` : text;
}
function toolLabel(data) {
    const info = data.tool_info;
    const name = String(data.tool_name ?? info?.name ?? "tool");
    const target = TARGET_KEYS.map((key) => info?.parameters?.[key]).find((value) => typeof value === "string" && value.trim());
    return typeof target === "string" ? `${name}: ${target.replace(/\s+/g, " ").slice(0, 160)}` : name;
}
function toolOutput(data) {
    const info = data.tool_info;
    const value = [info?.output, info?.error?.message, data.error_message].find((item) => typeof item === "string" && item.trim());
    return typeof value === "string" ? tail(value.trim()) : undefined;
}
function textOf(data) {
    if (typeof data.thinking_delta === "string")
        return { kind: "thinking", text: data.thinking_delta };
    if (data.step_type === "agent_response" && typeof data.text_delta === "string")
        return { kind: "text", text: data.text_delta };
    return undefined;
}
export function toLiveJob(job, events) {
    const items = new Map();
    let inactivity;
    const denied = [];
    for (const { eventType, data } of events) {
        if (eventType === "lifecycle" && typeof data.inactivity_timeout_seconds === "number")
            inactivity = data.inactivity_timeout_seconds;
        if (eventType === "lifecycle" && Array.isArray(data.denied_actions)) {
            for (const item of data.denied_actions)
                addDeniedAction(denied, normalizeDeniedAction(item));
        }
        if (eventType !== "step")
            continue;
        const denial = stepDenial(data);
        if (denial)
            addDeniedAction(denied, denial);
        const index = String(data.step_index ?? items.size);
        if (data.step_type === "tool") {
            const key = `tool:${index}`;
            // Later updates of a step may omit the parameters: keep the first label then.
            const previous = items.get(key);
            const label = toolLabel(data);
            const output = toolOutput(data) ?? previous?.output;
            items.set(key, {
                kind: "tool",
                text: previous && previous.text.length > label.length ? previous.text : label,
                state: String(data.state ?? ""),
                ...(output ? { output } : {})
            });
            continue;
        }
        const chunk = textOf(data);
        if (!chunk?.text)
            continue;
        const key = `${chunk.kind}:${index}`;
        items.set(key, { kind: chunk.kind, text: tail((items.get(key)?.text ?? "") + chunk.text) });
    }
    const feed = [...items.values()].slice(-MAX_FEED_ITEMS);
    const running = job.status === "running" ? [...feed].reverse().find((item) => item.kind === "tool" && item.state === "ACTIVE") : undefined;
    const last = events[events.length - 1]?.timestamp;
    return {
        job_id: job.job_id,
        worker_id: job.worker_id,
        role: job.role,
        status: job.status,
        brief: job.brief.replace(/\s+/g, " ").slice(0, MAX_BRIEF_CHARS),
        workspace: job.workspace,
        created_at: job.created_at,
        ...(job.provider ? { provider: job.provider } : {}),
        ...(job.started_at ? { started_at: job.started_at } : {}),
        ...(job.finished_at ? { finished_at: job.finished_at } : {}),
        ...(job.error ? { error: tail(job.error) } : {}),
        input: tail(job.brief),
        ...(job.result ? { answer: tail(job.result) } : {}),
        feed,
        ...(denied.length ? { denied: denied.slice(0, 5) } : {}),
        ...(running ? { current: running.text } : {}),
        ...(last ? { last_activity_at: last } : {}),
        ...(inactivity !== undefined ? { inactivity_timeout_seconds: inactivity } : {})
    };
}
//# sourceMappingURL=mini-view.js.map