/**
 * Buyer-facing Stripe card checkout switch. Env `STRIPE_CHECKOUT_ENABLED`, OFF unless explicitly 'true'.
 * Gates ONLY the buyer checkout (allowedPaymentMethods, publicPaymentMethods.card and
 * POST /api/payment/initiate-payment). Platform plans, Connect, promotions, gift cards and accounting
 * keep using Stripe regardless of this flag.
 */
export function isStripeCheckoutEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return String(env.STRIPE_CHECKOUT_ENABLED ?? '').trim().toLowerCase() === 'true';
}

export const CARD_UNAVAILABLE_MESSAGE = 'Card payments are not available';

/**
 * The payment method ids a checkout offers. `'stripe'` and `'split'` (digital online via Stripe + physical COD)
 * are only ever added when Stripe checkout is enabled; manual transfer, COD and hosted PKR rails are independent.
 */
export function buildAllowedPaymentMethods(p: {
  finalTotal: number;
  hasDigital: boolean;
  hasPhysical: boolean;
  codOffered: boolean;
  manualTransferEnabled: boolean;
  hostedProviderIds: string[];
  stripeEnabled: boolean;
}): string[] {
  if (p.finalTotal === 0) return ['free'];
  const base: string[] = p.hasDigital
    ? (p.stripeEnabled ? (p.hasPhysical && p.codOffered ? ['stripe', 'split'] : ['stripe']) : [])
    : (p.stripeEnabled ? (p.codOffered ? ['stripe', 'cash_on_delivery'] : ['stripe']) : (p.codOffered ? ['cash_on_delivery'] : []));
  return [...base, ...(p.manualTransferEnabled ? ['manual_bank_transfer'] : []), ...p.hostedProviderIds];
}
