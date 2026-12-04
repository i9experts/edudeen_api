/* eslint-disable prettier/prettier */
import { isRailEligible } from '../products/home-rail.util';
import { basicListingQuality } from '../products/product-quality.util';
import { isFreshListing } from './search-match.util';

/**
 * ONE rule for "may this product appear in an alert e-mail?" - used by the search alerts and the weekly digest, so both
 * apply the same quality and visibility bar as the home rails. Returns the reason it is blocked, or '' when fine.
 */
export function listingBlockReason(
  p: any,
  store: any,
  price: number | null,
  opts: { requireFresh?: boolean; now?: Date } = {},
): string {
  if (!p) return 'product not found';
  if (p.status !== 'active' || p.isDelete || p.isTest) return 'not live';
  if (p.isListedOnEdudeen === false) return 'not listed on Edudeen';
  if (!store || store.status !== 'active') return 'store not active';
  if ((p.flags ?? []).includes('needs_review') || p.hiddenFromRecommendations) return 'held back by admin';
  if (basicListingQuality({ images: p.images, description: p.description, name: p.name }).low) return 'listing too thin';
  if (price === null || !isRailEligible({ ...p, variants: [{ price }] })) return 'no valid price';
  if (opts.requireFresh && !isFreshListing(p, opts.now ?? new Date())) return 'not a new listing';
  return '';
}
