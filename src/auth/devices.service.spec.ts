import { DevicesService } from './devices.service';
import { cleanDeviceId, deviceHash, deviceLabel } from './devices.util';

jest.mock('../common/mailer.util', () => ({ sendMail: jest.fn().mockResolvedValue('id') }));

class FakeRedis {
  isConnected = true;
  store = new Map<string, string>();
  async get(k: string) { return this.store.get(k) ?? null; }
  async set(k: string, v: string) { this.store.set(k, v); }
  async del(k: string) { this.store.delete(k); }
}

const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const SAFARI_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

describe('devices.util', () => {
  it('labels browsers and OS', () => {
    expect(deviceLabel(CHROME_WIN)).toBe('Chrome on Windows');
    expect(deviceLabel(SAFARI_IPHONE)).toBe('Safari on iPhone/iPad');
    expect(deviceLabel('')).toBe('Unknown device');
  });
  it('accepts only well-formed device ids', () => {
    expect(cleanDeviceId('abcdefghijklmnop1234')).toBe('abcdefghijklmnop1234');
    expect(cleanDeviceId('short')).toBeUndefined();
    expect(cleanDeviceId('has space in it 123456')).toBeUndefined();
    expect(cleanDeviceId(undefined)).toBeUndefined();
  });
  it('hash differs per device id and does not leak it', () => {
    const a = deviceHash('abcdefghijklmnop1234', CHROME_WIN);
    expect(a).not.toContain('abcdefghijklmnop1234');
    expect(a).not.toBe(deviceHash('zzzzzzzzzzzzzzzzzzzz', CHROME_WIN));
  });
});

describe('DevicesService', () => {
  let redis: FakeRedis;
  let svc: DevicesService;
  beforeEach(() => {
    redis = new FakeRedis();
    svc = new DevicesService(redis as any);
  });

  it('first ever device is not "new"; a second unseen device is', async () => {
    const meta1 = { deviceId: 'aaaaaaaaaaaaaaaaaaaa', userAgent: CHROME_WIN, ip: '1.1.1.1' };
    const first = await svc.recordSession('user', 'u1', 'j1', 'ak1', meta1);
    expect(first.isNewDevice).toBe(false);
    const again = await svc.recordSession('user', 'u1', 'j2', 'ak2', meta1);
    expect(again.isNewDevice).toBe(false);
    const other = await svc.recordSession('user', 'u1', 'j3', 'ak3', { deviceId: 'bbbbbbbbbbbbbbbbbbbb', userAgent: SAFARI_IPHONE, ip: '2.2.2.2' });
    expect(other.isNewDevice).toBe(true);
    expect(other.label).toBe('Safari on iPhone/iPad');
  });

  it('refresh (prevJti) keeps the device and never counts as new', async () => {
    const meta = { deviceId: 'aaaaaaaaaaaaaaaaaaaa', userAgent: CHROME_WIN, ip: '1.1.1.1' };
    await svc.recordSession('user', 'u1', 'j1', 'ak1', meta);
    await svc.recordSession('user', 'u1', 'j9', 'ak9', { deviceId: 'bbbbbbbbbbbbbbbbbbbb', userAgent: SAFARI_IPHONE });
    const r = await svc.recordSession('user', 'u1', 'j1b', 'ak1b', { ...meta, prevJti: 'j1' });
    expect(r.isNewDevice).toBe(false);
    const list = await svc.list('user', 'u1', 'ak1b');
    expect(list).toHaveLength(2);
    expect(list.find((s) => s.current)?.id).toBe('j1b');
  });

  it('revoke removes only that session and its tokens', async () => {
    await svc.recordSession('seller', 's1', 'j1', 'ak1', { userAgent: CHROME_WIN });
    await svc.recordSession('seller', 's1', 'j2', 'ak2', { userAgent: SAFARI_IPHONE });
    await redis.set('ak2', 's1');
    await redis.set('rt:j2', 's1');
    expect(await svc.revoke('seller', 's1', 'j2')).toBe(true);
    expect(await redis.get('ak2')).toBeNull();
    expect(await redis.get('rt:j2')).toBeNull();
    expect((await svc.list('seller', 's1')).map((s) => s.id)).toEqual(['j1']);
    expect(await svc.revoke('seller', 's1', 'nope')).toBe(false);
  });

  describe('e-mail code for a new device', () => {
    const mail = jest.requireMock('../common/mailer.util').sendMail as jest.Mock;
    const lastCode = () => /(\d{6}) is your Edudeen/.exec(mail.mock.calls.at(-1)![0].subject)![1];
    beforeEach(() => mail.mockClear());

    it('knownState: nothing remembered -> hasAny false; same device known; other device unknown', async () => {
      const meta = { deviceId: 'aaaaaaaaaaaaaaaaaaaa', userAgent: CHROME_WIN };
      expect(await svc.knownState('user', 'u1', meta)).toEqual({ hasAny: false, known: false });
      await svc.recordSession('user', 'u1', 'j1', 'ak1', meta);
      expect(await svc.knownState('user', 'u1', meta)).toEqual({ hasAny: true, known: true });
      expect(await svc.knownState('user', 'u1', { deviceId: 'bbbbbbbbbbbbbbbbbbbb', userAgent: CHROME_WIN })).toEqual({ hasAny: true, known: false });
    });

    it('correct code passes once, a second use is refused', async () => {
      const args = { role: 'user', accountId: 'u1', to: 'a@b.co', label: 'Chrome on Windows' };
      expect(await svc.sendDeviceCode(args)).toBe(true);
      const code = lastCode();
      expect(await svc.checkDeviceCode('user', 'u1', code)).toBe('ok');
      expect(await svc.checkDeviceCode('user', 'u1', code)).toBe('missing');
    });

    it('wrong codes burn it after 5 tries; no code at all is "missing"', async () => {
      const args = { role: 'seller', accountId: 's1', to: 'a@b.co', label: 'x' };
      expect(await svc.checkDeviceCode('seller', 's1', '123456')).toBe('missing');
      await svc.sendDeviceCode(args);
      const right = lastCode();
      const wrong = right === '000000' ? '111111' : '000000';
      for (let i = 0; i < 4; i++) expect(await svc.checkDeviceCode('seller', 's1', wrong)).toBe('invalid');
      expect(await svc.checkDeviceCode('seller', 's1', wrong)).toBe('locked');
      expect(await svc.checkDeviceCode('seller', 's1', right)).toBe('missing');
    });

    it('does not send a second mail within 45 s (and the first code stays valid)', async () => {
      const args = { role: 'user', accountId: 'u2', to: 'a@b.co', label: 'x' };
      await svc.sendDeviceCode(args);
      const code = lastCode();
      await svc.sendDeviceCode(args);
      expect(mail).toHaveBeenCalledTimes(1);
      expect(await svc.checkDeviceCode('user', 'u2', code)).toBe('ok');
    });

    it('mail failure -> false and no code left behind', async () => {
      mail.mockRejectedValueOnce(new Error('smtp down'));
      expect(await svc.sendDeviceCode({ role: 'user', accountId: 'u3', to: 'a@b.co', label: 'x' })).toBe(false);
      expect(await svc.checkDeviceCode('user', 'u3', '123456')).toBe('missing');
    });
  });

  it('works as a no-op without Redis', async () => {
    redis.isConnected = false;
    const r = await svc.recordSession('user', 'u1', 'j1', 'ak1', { userAgent: CHROME_WIN });
    expect(r.isNewDevice).toBe(false);
  });
});
