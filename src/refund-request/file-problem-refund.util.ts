/**
 * Refund for a downloaded file that stays broken: the buyer must have reported it (My Library "Report a file problem")
 * within 14 days of buying, and the seller gets 3 days to fix it. Only the Edudeen admin decides such a request.
 */
export const FILE_FIX_DAYS = 3;
export const FILE_REPORT_WINDOW_DAYS = 14;
const DAY = 86_400_000;

export type FileRefundState = { eligible: boolean; availableAt: Date };

/** null = no way to ask (no report for this purchase, or reported too late). */
export function fileRefundState(purchasedAt: Date, reportedAt: Date | null | undefined, now = new Date()): FileRefundState | null {
  if (!reportedAt) return null;
  const bought = new Date(purchasedAt).getTime();
  const reported = new Date(reportedAt).getTime();
  if (!(reported >= bought && reported <= bought + FILE_REPORT_WINDOW_DAYS * DAY)) return null;
  const availableAt = new Date(reported + FILE_FIX_DAYS * DAY);
  return { eligible: now.getTime() >= availableAt.getTime(), availableAt };
}
