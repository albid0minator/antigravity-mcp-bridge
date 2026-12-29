import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
/** Set on every worker process, so a bridge started from inside one refuses to delegate again. */
export const workerEnv = () => ({ ...process.env, AGY_BRIDGE_WORKER: "1" });
export const PROVIDERS = ["agy", "opencode", "claude"];
function isProvider(value) {
    return PROVIDERS.includes(value);
}
export function parseProviders(raw, source) {
    const names = (raw ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
    if (names.length === 0)
        return undefined;
    if (!names.every(isProvider))
        throw new Error(`${source} may only list: ${PROVIDERS.join(", ")}`);
    return [...new Set(names)];
}
function readPreference(file) {
    if (!file)
        return undefined;
    let text;
    try {
        text = readFileSync(file, "utf8");
    }
    catch (error) {
        if (error.code === "ENOENT")
            return undefined;
        throw error;
    }
    // A damaged file must not silently lift a restriction the user asked for.
    const saved = JSON.parse(text).providers;
    if (!Array.isArray(saved) || !saved.every(isProvider))
        throw new Error(`${file}: providers must list only ${PROVIDERS.join(", ")}`);
    return saved.length ? saved : undefined;
}
export function providerState(lock, file) {
    const locked = lock ?? [...PROVIDERS];
    const preferred = readPreference(file);
    // A preference saved by another host may not overlap this host's lock; the lock then applies alone.
    const overlap = preferred?.filter((name) => locked.includes(name)) ?? [];
    return { locked, ...(preferred ? { preferred } : {}), active: overlap.length ? overlap : locked };
}
/** Save the preferred providers; an empty list clears the preference. */
export function savePreference(lock, file, providers) {
    const locked = lock ?? [...PROVIDERS];
    const outside = providers.filter((name) => !locked.includes(name));
    if (outside.length)
        throw new Error(`${outside.join(", ")} is locked out on this host (AGY_PROVIDERS=${locked.join(",")})`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ providers }, null, 2) + "\n", "utf8");
    return providerState(lock, file);
}
/** agy model slugs can carry their own effort (`...-medium`) and reject a separate --effort. */
export function applyEffortToModel(model, effort) {
    const suffix = /-(low|medium|high|xhigh)$/;
    if (!model || !effort || !suffix.test(model))
        return { model, effort };
    return { model: model.replace(suffix, `-${effort}`), effort: undefined };
}
//# sourceMappingURL=providers.js.map