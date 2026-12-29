import type { NormalizedEvent } from "./event-store.js";
/** Turns one job's recorded events into the compact feed the mini page shows. */
export interface FeedItem {
    kind: "text" | "thinking" | "tool" | "error";
    text: string;
    state?: string;
    /** What a tool returned, or why it failed. */
    output?: string;
}
export interface LiveJobSource {
    job_id: string;
    worker_id: string;
    role: string;
    status: string;
    brief: string;
    workspace: string;
    created_at: string;
    provider?: string | undefined;
    started_at?: string | undefined;
    finished_at?: string | undefined;
    error?: string | undefined;
    result?: string | undefined;
}
export interface LiveJob extends Omit<LiveJobSource, "result"> {
    feed: FeedItem[];
    /** The full request the worker received (bounded). */
    input: string;
    answer?: string;
    /** Actions the worker was not allowed to run: its result needs checking. */
    denied?: string[];
    /** The tool that is running right now, if any. */
    current?: string;
    last_activity_at?: string;
    inactivity_timeout_seconds?: number;
}
export declare function toLiveJob(job: LiveJobSource, events: readonly NormalizedEvent[]): LiveJob;
