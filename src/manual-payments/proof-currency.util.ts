/**
 * Currency of a manual-payment proof's `amountUSD` field. Despite the name, that field holds the checkout total in the
 * checkout's OWN currency (PKR for a rupee checkout). New proofs store it; old ones are worked out from the rate used:
 * no conversion (rate 1, same number) means the order was already in PKR.
 */
export function proofOrderCurrency(p: {
  orderCurrency?: string | null;
  fxRateUsed?: number | null;
  amountUSD?: number | null;
  amountPKR?: number | null;
}): string {
  if (p.orderCurrency) return String(p.orderCurrency).toUpperCase();
  const same =
    Math.abs(Number(p.amountUSD ?? 0) - Number(p.amountPKR ?? 0)) < 0.01;
  return Number(p.fxRateUsed ?? 1) === 1 && same ? 'PKR' : 'USD';
}
