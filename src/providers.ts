import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Set on every worker process, so a bridge started from inside one refuses to delegate again. */
export const workerEnv = (): NodeJS.ProcessEnv => ({ ...process.env, AGY_BRIDGE_WORKER: "1" });

export const PROVIDERS = ["agy", "opencode", "claude"] as const;
export type WorkerProvider = (typeof PROVIDERS)[number];

/** `locked` is the host's hard limit (AGY_PROVIDERS), `preferred` the saved choice, `active` what may be used now. */
export interface ProviderState {
  locked: WorkerProvider[];
  preferred?: WorkerProvider[] | undefined;
  active: WorkerProvider[];
}

function isProvider(value: unknown): value is WorkerProvider {
  return (PROVIDERS as readonly unknown[]).includes(value);
}

export function parseProviders(raw: string | undefined, source: string): WorkerProvider[] | undefined {
  const names = (raw ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  if (names.length === 0) return undefined;
  if (!names.every(isProvider)) throw new Error(`${source} may only list: ${PROVIDERS.join(", ")}`);
  return [...new Set(names)];
}

function readPreference(file: string | undefined): WorkerProvider[] | undefined {
  if (!file) return undefined;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  // A damaged file must not silently lift a restriction the user asked for.
  const saved = (JSON.parse(text) as { providers?: unknown }).providers;
  if (!Array.isArray(saved) || !saved.every(isProvider)) throw new Error(`${file}: providers must list only ${PROVIDERS.join(", ")}`);
  return saved.length ? saved : undefined;
}

export function providerState(lock: WorkerProvider[] | undefined, file: string | undefined): ProviderState {
  const locked = lock ?? [...PROVIDERS];
  const preferred = readPreference(file);
  // A preference saved by another host may not overlap this host's lock; the lock then applies alone.
  const overlap = preferred?.filter((name) => locked.includes(name)) ?? [];
  return { locked, ...(preferred ? { preferred } : {}), active: overlap.length ? overlap : locked };
}

/** Save the preferred providers; an empty list clears the preference. */
export function savePreference(lock: WorkerProvider[] | undefined, file: string, providers: WorkerProvider[]): ProviderState {
  const locked = lock ?? [...PROVIDERS];
  const outside = providers.filter((name) => !locked.includes(name));
  if (outside.length) throw new Error(`${outside.join(", ")} is locked out on this host (AGY_PROVIDERS=${locked.join(",")})`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ providers }, null, 2) + "\n", "utf8");
  return providerState(lock, file);
}

/** agy model slugs can carry their own effort (`...-medium`) and reject a separate --effort. */
export function applyEffortToModel<E extends string>(model: string | undefined, effort: E | undefined): { model: string | undefined; effort: E | undefined } {
  const suffix = /-(low|medium|high|xhigh)$/;
  if (!model || !effort || !suffix.test(model)) return { model, effort };
  return { model: model.replace(suffix, `-${effort}`), effort: undefined };
}
