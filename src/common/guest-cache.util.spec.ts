import { BROWSE_VERSION_KEY, guestCached } from './guest-cache.util';

function fakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => { store.set(k, v); }),
  };
}

describe('guestCached', () => {
  const opts = { scope: 'test', keyParts: { a: 1 }, ttlS: 60, extraVersionKey: 'test:ver' };

  it('never caches a signed-in viewer (member prices are personal)', async () => {
    const redis = fakeRedis();
    const load = jest.fn(async () => ({ n: Math.random() }));
    await guestCached(redis, { ...opts, guest: false }, load);
    await guestCached(redis, { ...opts, guest: false }, load);
    expect(load).toHaveBeenCalledTimes(2);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('serves a guest the cached copy until the catalogue or feature version changes', async () => {
    const redis = fakeRedis();
    let n = 0;
    const load = jest.fn(async () => ({ n: ++n }));
    expect(await guestCached(redis, { ...opts, guest: true }, load)).toEqual({ n: 1 });
    expect(await guestCached(redis, { ...opts, guest: true }, load)).toEqual({ n: 1 });
    redis.store.set(BROWSE_VERSION_KEY, '7'); // a product changed
    expect(await guestCached(redis, { ...opts, guest: true }, load)).toEqual({ n: 2 });
    redis.store.set('test:ver', '3'); // an admin edited the feature
    expect(await guestCached(redis, { ...opts, guest: true }, load)).toEqual({ n: 3 });
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('keys by the request parts', async () => {
    const redis = fakeRedis();
    const load = jest.fn(async () => 'x');
    await guestCached(redis, { ...opts, guest: true, keyParts: 10 }, load);
    await guestCached(redis, { ...opts, guest: true, keyParts: 12 }, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('falls through to the database when Redis fails, and never caches an error', async () => {
    const broken = { get: jest.fn(async () => { throw new Error('down'); }), set: jest.fn() };
    expect(await guestCached(broken, { ...opts, guest: true }, async () => 'fresh')).toBe('fresh');
    const redis = fakeRedis();
    await expect(guestCached(redis, { ...opts, guest: true }, async () => { throw new Error('nope'); })).rejects.toThrow('nope');
    expect(redis.set).not.toHaveBeenCalled();
  });
});
