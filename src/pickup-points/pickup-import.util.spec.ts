import { cleanImportRow, importKey, parseCourier } from './pickup-import.util';

const ok = { name: 'TCS Express Center Gulshan', city: 'Karachi', address: 'Block 13-A, Gulshan-e-Iqbal' };

describe('pickup import rows', () => {
  it('understands courier spellings', () => {
    expect(parseCourier('TCS')).toBe('tcs');
    expect(parseCourier('Leopard Courier')).toBe('leopards');
    expect(parseCourier('Post Ex')).toBe('postex');
    expect(parseCourier('')).toBeNull();
    expect(parseCourier('dhl')).toBe('invalid');
  });

  it('uses the default courier when the row has none, and cleans text', () => {
    const r = cleanImportRow({ ...ok, name: '  <b>TCS</b>  Center  ' }, 'tcs');
    expect(r.row?.courier).toBe('tcs');
    expect(r.row?.name).toBe('TCS Center');
    expect(r.row?.fee).toBe(0);
  });

  it('rejects bad rows with a reason', () => {
    expect(cleanImportRow({ ...ok, name: '' }, null).error).toMatch(/Name/);
    expect(cleanImportRow({ ...ok, address: 'abc' }, null).error).toMatch(/Address/);
    expect(cleanImportRow({ ...ok, courier: 'dhl' }, null).error).toMatch(/Courier/);
    expect(cleanImportRow({ ...ok, fee: '12.5' }, null).error).toMatch(/Fee/);
    expect(cleanImportRow({ ...ok, fee: 99999 }, null).error).toMatch(/Fee/);
    expect(cleanImportRow({ ...ok, lat: 24.9 }, null).error).toMatch(/both/);
    expect(cleanImportRow({ ...ok, lat: 124.9, lng: 67 }, null).error).toMatch(/Latitude/);
  });

  it('accepts a full row with map position', () => {
    const r = cleanImportRow({ ...ok, fee: '150', lat: '24.92', lng: '67.09', code: 'KHI-014' }, 'leopards');
    expect(r.row).toMatchObject({ courier: 'leopards', fee: 150, lat: 24.92, lng: 67.09, externalCode: 'KHI-014' });
  });

  it('keys the same office the same way', () => {
    const a = cleanImportRow({ ...ok, code: 'KHI-014' }, 'tcs').row!;
    const b = cleanImportRow({ ...ok, name: 'Renamed', code: 'khi-014' }, 'tcs').row!;
    expect(importKey(a)).toBe(importKey(b));
    const c = cleanImportRow(ok, 'tcs').row!;
    const d = cleanImportRow({ ...ok, name: 'tcs express center gulshan', city: 'KARACHI' }, 'tcs').row!;
    expect(importKey(c)).toBe(importKey(d));
    expect(importKey(c)).not.toBe(importKey(cleanImportRow(ok, 'postex').row!));
  });
});
