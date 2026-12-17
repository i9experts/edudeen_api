/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';

/**
 * Store "Theme & buttons": the colour a seller gives their buyer-facing store page. It is a small, validated object kept next to
 * the rest of the theme draft (`draft.brand`, copied to `brand` on Publish). Colours are plain #RRGGBB values, never CSS.
 * Web mirror: edudeen_web/src/utils/storeBrand.ts (keep the preset list and the contrast rule in step).
 */
export const BRAND_SCOPES = ['all', 'buttons'] as const;
export type BrandScope = (typeof BRAND_SCOPES)[number];

/** How the store page header is arranged (info over the banner, below it, centred, a slim bar, or a floating card). */
export const STORE_LAYOUTS = ['classic', 'below', 'centered', 'bar', 'card'] as const;
export type StoreLayout = (typeof STORE_LAYOUTS)[number];

export interface StoreBrand {
  /** Header arrangement; missing = 'classic' (info over the banner, as before). */
  layout: StoreLayout;
  /** A preset id, 'custom' (seller's own colour) or 'default' (Edudeen look). */
  preset: string;
  primary: string | null;
  accent: string | null;
  /** all = buttons, links, badges, chips, stars, default banner; buttons = only the buttons. */
  scope: BrandScope;
}

export const BRAND_PRESETS: { id: string; label: string; primary: string; accent: string }[] = [
  { id: 'edudeen_blue', label: 'Edudeen Blue', primary: '#2F6AA8', accent: '#CCB000' },
  { id: 'edudeen_navy', label: 'Edudeen Navy', primary: '#174771', accent: '#CCB000' },
  { id: 'emerald', label: 'Emerald', primary: '#1F7A4D', accent: '#CCB000' },
  { id: 'teal', label: 'Teal', primary: '#1F7A75', accent: '#E58A2B' },
  { id: 'maroon', label: 'Maroon', primary: '#8C2F39', accent: '#CCB000' },
  { id: 'purple', label: 'Purple', primary: '#6B3F8F', accent: '#E0A02F' },
  { id: 'orange', label: 'Sunset Orange', primary: '#C2410C', accent: '#174771' },
  { id: 'charcoal', label: 'Charcoal', primary: '#2B2B2B', accent: '#CCB000' },
];

export const DEFAULT_BRAND: StoreBrand = { layout: 'classic', preset: 'default', primary: null, accent: null, scope: 'all' };

const HEX = /^#[0-9a-fA-F]{6}$/;
/** The colour is used as text and borders on a white page, so it must stay readable there (WCAG large-text level). */
export const MIN_CONTRAST_ON_WHITE = 3;

function channel(v: number): number {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}
export function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}
export function contrastOnWhite(hex: string): number {
  return 1.05 / (luminance(hex) + 0.05);
}

function cleanHex(v: unknown, label: string): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!HEX.test(s)) throw new BadRequestException(`${label} must be a colour like #2F6AA8.`);
  return s.toLowerCase();
}

/**
 * Validates what the seller sent. A preset id picks that preset's colours (the server's list is the authority); 'custom' needs a
 * primary colour that is readable on white; 'default' (or null) returns to the Edudeen look.
 */
export function cleanBrand(input: { preset?: unknown; primary?: unknown; accent?: unknown; scope?: unknown; layout?: unknown } | null | undefined): StoreBrand {
  if (input?.layout !== undefined && input.layout !== null && !STORE_LAYOUTS.includes(input.layout as StoreLayout)) {
    throw new BadRequestException('Unknown store layout.');
  }
  const layout = (input?.layout as StoreLayout | undefined) ?? 'classic';
  if (!input || input.preset == null || input.preset === 'default') {
    const scope = BRAND_SCOPES.includes(input?.scope as BrandScope) ? (input!.scope as BrandScope) : 'all';
    return { ...DEFAULT_BRAND, scope, layout };
  }
  if (typeof input.preset !== 'string') throw new BadRequestException('Choose a theme.');
  if (input.scope !== undefined && !BRAND_SCOPES.includes(input.scope as BrandScope)) {
    throw new BadRequestException('Theme scope must be "all" or "buttons".');
  }
  const scope = (input.scope as BrandScope) ?? 'all';

  if (input.preset === 'custom') {
    const primary = cleanHex(input.primary, 'Main colour');
    if (contrastOnWhite(primary) < MIN_CONTRAST_ON_WHITE) {
      throw new BadRequestException('That colour is too light to read on a white page. Choose a darker one.');
    }
    const accent = input.accent == null || input.accent === '' ? null : cleanHex(input.accent, 'Second colour');
    return { layout, preset: 'custom', primary, accent, scope };
  }
  const preset = BRAND_PRESETS.find(p => p.id === input.preset);
  if (!preset) throw new BadRequestException('Unknown theme.');
  return { layout, preset: preset.id, primary: preset.primary.toLowerCase(), accent: preset.accent.toLowerCase(), scope };
}

/** Public/seller view of a stored brand; anything missing or malformed reads as the Edudeen default. */
export function brandOrDefault(raw: any): StoreBrand {
  if (!raw || typeof raw !== 'object' || raw.preset === 'default' || !raw.preset) {
    return {
      ...DEFAULT_BRAND,
      scope: BRAND_SCOPES.includes(raw?.scope) ? raw.scope : 'all',
      layout: STORE_LAYOUTS.includes(raw?.layout) ? raw.layout : 'classic',
    };
  }
  try {
    return cleanBrand(raw);
  } catch {
    return { ...DEFAULT_BRAND, layout: STORE_LAYOUTS.includes(raw?.layout) ? raw.layout : 'classic' };
  }
}
