/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { BRAND_PRESETS, brandOrDefault, cleanBrand, contrastOnWhite } from './store-brand.util';

describe('store brand', () => {
  it('every preset is readable on white', () => {
    for (const p of BRAND_PRESETS) expect(contrastOnWhite(p.primary)).toBeGreaterThanOrEqual(3);
  });

  it('a preset takes the server colours, whatever the client sent', () => {
    const b = cleanBrand({ preset: 'emerald', primary: '#ff0000', scope: 'buttons' });
    expect(b).toEqual({ layout: 'classic', preset: 'emerald', primary: '#1f7a4d', accent: '#ccb000', scope: 'buttons' });
  });

  it('custom needs a valid #RRGGBB colour', () => {
    expect(cleanBrand({ preset: 'custom', primary: '#8C2F39', accent: '#CCB000' })).toMatchObject({ preset: 'custom', primary: '#8c2f39', scope: 'all' });
    for (const bad of ['red', '#fff', 'javascript:1', '#12345g', 'url(x)', '', undefined]) {
      expect(() => cleanBrand({ preset: 'custom', primary: bad })).toThrow(BadRequestException);
    }
    expect(() => cleanBrand({ preset: 'custom', primary: '#2F6AA8', accent: 'blue' })).toThrow(BadRequestException);
  });

  it('refuses a colour too light to read on a white page', () => {
    expect(() => cleanBrand({ preset: 'custom', primary: '#ffff00' })).toThrow(/too light/);
    expect(() => cleanBrand({ preset: 'custom', primary: '#ffffff' })).toThrow(/too light/);
  });

  it('refuses an unknown preset or scope', () => {
    expect(() => cleanBrand({ preset: 'neon' })).toThrow(BadRequestException);
    expect(() => cleanBrand({ preset: 'teal', scope: 'everything' })).toThrow(BadRequestException);
  });

  it('default / null resets to the Edudeen look and keeps the scope', () => {
    expect(cleanBrand(null)).toEqual({ layout: 'classic', preset: 'default', primary: null, accent: null, scope: 'all' });
    expect(cleanBrand({ preset: 'default', scope: 'buttons' }).scope).toBe('buttons');
  });

  it('store layout: five choices, kept with or without a colour, unknown refused', () => {
    for (const l of ['classic', 'below', 'centered', 'bar', 'card']) {
      expect(cleanBrand({ preset: 'default', layout: l }).layout).toBe(l);
      expect(cleanBrand({ preset: 'teal', layout: l }).layout).toBe(l);
    }
    expect(cleanBrand({ preset: 'teal' }).layout).toBe('classic');
    expect(() => cleanBrand({ preset: 'teal', layout: 'wide' })).toThrow(BadRequestException);
    expect(brandOrDefault({ preset: 'default', layout: 'card' }).layout).toBe('card');
    expect(brandOrDefault({ preset: 'custom', primary: 'nope', layout: 'bar' }).layout).toBe('bar');
    expect(brandOrDefault({ preset: 'maroon', layout: 'junk' }).layout).toBe('classic');
  });

  it('brandOrDefault never throws on stored junk', () => {
    expect(brandOrDefault(undefined).preset).toBe('default');
    expect(brandOrDefault({ preset: 'custom', primary: 'nope' }).preset).toBe('default');
    expect(brandOrDefault({ preset: 'maroon' }).primary).toBe('#8c2f39');
  });
});
