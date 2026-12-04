import { createHash } from 'crypto';

/** Bumped (by the products controller) on any catalogue, product, category, campaign or store change. Every guest
 *  cache key includes it, so a change shows up on the next request instead of after the TTL. */
export const BROWSE_VERSION_KEY = 'pbc:ver';

interface CacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttl: number): Promise<void>;
}

/**
 * Shared cache for PUBLIC lists as a signed-out visitor sees them. Only for guests: a signed-in buyer's list carries
 * member prices and personal badges, so it is never shared. `extraVersion` lets a feature invalidate its own entries
 * (e.g. an admin editing Edudeen Picks). Any cache failure falls through to `load`.
 */
export async function guestCached<T>(
  redis: CacheStore | null | undefined,
  opts: { guest: boolean; scope: string; keyParts: unknown; ttlS: number; extraVersionKey?: string },
  load: () => Promise<T>,
): Promise<T> {
  if (!opts.guest || !redis) return load();
  let key = '';
  try {
    const [ver, extra] = await Promise.all([
      redis.get(BROWSE_VERSION_KEY),
      opts.extraVersionKey ? redis.get(opts.extraVersionKey) : Promise.resolve(null),
    ]);
    key = `${opts.scope}:v${ver ?? '0'}.${extra ?? '0'}:` + createHash('sha1').update(JSON.stringify(opts.keyParts ?? null)).digest('hex');
    const hit = await redis.get(key);
    if (hit) return JSON.parse(hit) as T;
  } catch {
    key = '';
  }
  const out = await load();
  if (key) {
    try {
      await redis.set(key, JSON.stringify(out), opts.ttlS);
    } catch {
      /* optional */
    }
  }
  return out;
}
