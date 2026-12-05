export const IMPACT_TTL = 10 * 60 * 1000;

/**
 * @param {() => number} now
 */
export function createImpactCache(now) {
  /** @type {Map<string | undefined, Map<string, {at: number, promise: Promise<unknown>}>>} */
  const entries = new Map();
  /** @type {import("../types.js").OrgSession["cachedImpact"]} */
  async function read(alias, key, load, keep) {
    let targets = entries.get(alias);
    if (!targets) entries.set(alias, targets = new Map());
    const at = now();
    for (const [name, entry] of targets) if (at - entry.at >= IMPACT_TTL) targets.delete(name);
    const existing = targets.get(key);
    const entry = existing ?? { at, promise: Promise.resolve().then(load) };
    if (!existing) targets.set(key, entry);
    try {
      const value = await /** @type {ReturnType<typeof load>} */ (entry.promise);
      const retained = keep?.(value) ?? true;
      if (!retained && targets.get(key) === entry) targets.delete(key);
      return { value, cached: retained && Boolean(existing), fetchedAt: new Date(entry.at).toISOString() };
    } catch (error) {
      if (targets.get(key) === entry) targets.delete(key);
      throw error;
    }
  }
  return { read, entries };
}
