/** Set on every worker process, so a bridge started from inside one refuses to delegate again. */
export declare const workerEnv: () => NodeJS.ProcessEnv;
export declare const PROVIDERS: readonly ["agy", "opencode", "claude"];
export type WorkerProvider = (typeof PROVIDERS)[number];
/** `locked` is the host's hard limit (AGY_PROVIDERS), `preferred` the saved choice, `active` what may be used now. */
export interface ProviderState {
    locked: WorkerProvider[];
    preferred?: WorkerProvider[] | undefined;
    active: WorkerProvider[];
}
export declare function parseProviders(raw: string | undefined, source: string): WorkerProvider[] | undefined;
export declare function providerState(lock: WorkerProvider[] | undefined, file: string | undefined): ProviderState;
/** Save the preferred providers; an empty list clears the preference. */
export declare function savePreference(lock: WorkerProvider[] | undefined, file: string, providers: WorkerProvider[]): ProviderState;
/** agy model slugs can carry their own effort (`...-medium`) and reject a separate --effort. */
export declare function applyEffortToModel<E extends string>(model: string | undefined, effort: E | undefined): {
    model: string | undefined;
    effort: E | undefined;
};
