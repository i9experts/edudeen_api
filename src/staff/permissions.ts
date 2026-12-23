import { normalizeRequestPath } from '../common/request-path.util';
/* eslint-disable prettier/prettier */
/**
 * Staff permissions: what an admin-panel staff member may do.
 * - The OWNER (an admin account that is not flagged `isStaff`) can do everything.
 * - A STAFF account gets: its role's permissions + per-person extras - per-person removals.
 * - Enforced on the server for every request made with a staff token (staff-access.middleware.ts);
 *   anything not covered by a rule is DENIED for /api/admin/*.
 */
export interface PermissionDef { key: string; label: string; group: string; sensitive?: boolean }

export const PERMISSIONS: PermissionDef[] = [
  { key: 'analytics.view', label: 'View analytics & overview', group: 'Insights' },
  { key: 'activity.view', label: 'View the platform activity log', group: 'Insights' },
  { key: 'growth.manage', label: 'Set growth targets, enter marketing spend, manage the weekly report and alerts', group: 'Insights' },
  { key: 'activity.export', label: 'Download the activity log as CSV', group: 'Exports', sensitive: true },
  { key: 'users.export', label: 'Download buyers & sellers as CSV', group: 'Exports', sensitive: true },
  { key: 'orders.export', label: 'Download orders as CSV', group: 'Exports', sensitive: true },
  { key: 'marketplace.export', label: 'Download listings as CSV', group: 'Exports', sensitive: true },
  { key: 'payments.export', label: 'Download payment proofs as CSV', group: 'Exports', sensitive: true },
  { key: 'newsletter.export', label: 'Download newsletter subscribers as CSV', group: 'Exports', sensitive: true },
  { key: 'users.view', label: 'View buyers & sellers', group: 'Users' },
  { key: 'users.manage', label: 'Suspend / unsuspend accounts', group: 'Users', sensitive: true },
  { key: 'marketplace.view', label: 'View listings & stores', group: 'Marketplace' },
  { key: 'marketplace.manage', label: 'Approve, feature or remove listings', group: 'Marketplace' },
  { key: 'stores.approve', label: 'Approve or reject stores', group: 'Marketplace', sensitive: true },
  { key: 'stores.manage', label: 'Create stores for sellers', group: 'Marketplace', sensitive: true },
  { key: 'stores.operate', label: 'Run the stores assigned to them (as the seller)', group: 'Managed sellers', sensitive: true },
  { key: 'managed.manage', label: 'Managed sellers: MOU, commission, shipping mode and store assignments', group: 'Managed sellers', sensitive: true },
  { key: 'operations.view', label: 'See every store in Seller operations (listings, replies, orders, shipments)', group: 'Managed sellers' },
  { key: 'dispatch.view', label: 'See the Dispatch board (new orders, ready times, pickups) for every store', group: 'Orders' },
  { key: 'dispatch.manage', label: 'Act on the Dispatch board for every store, change alert times, and get escalation alerts', group: 'Orders' },
  { key: 'riders.manage', label: 'Add riders, edit rider profiles, assign riders and record rider cash handovers', group: 'Orders' },
  { key: 'rider.app', label: 'Use the Rider app: own pickup and delivery jobs and own cash wallet', group: 'Riders' },
  { key: 'moderation.view', label: 'View reports & flagged content', group: 'Moderation' },
  { key: 'moderation.manage', label: 'Resolve reports, remove reviews', group: 'Moderation' },
  { key: 'orders.view', label: 'View orders & refund requests', group: 'Orders' },
  { key: 'orders.manage', label: 'Update orders', group: 'Orders' },
  { key: 'orders.refund', label: 'Approve or reject refunds', group: 'Orders', sensitive: true },
  { key: 'payments.view', label: 'View payment proofs', group: 'Money' },
  { key: 'payments.approve', label: 'Approve or reject payment proofs', group: 'Money', sensitive: true },
  { key: 'finance.view', label: 'View finance & payouts', group: 'Money' },
  { key: 'finance.manage', label: 'Change fees, FX and commission rules', group: 'Money', sensitive: true },
  { key: 'finance.payouts', label: 'Approve, reject or retry payouts & see bank details', group: 'Money', sensitive: true },
  { key: 'accounting.view', label: 'View the company books and accounting reports (GL, P&L, balance sheet, ledgers)', group: 'Accounting', sensitive: true },
  { key: 'accounting.prepare', label: 'Prepare journal entries, opening balances, assets and vendors', group: 'Accounting', sensitive: true },
  { key: 'accounting.approve', label: 'Approve and reverse journal entries, close months, run backfills', group: 'Accounting', sensitive: true },
  { key: 'payroll.view', label: 'View pay profiles, payroll runs, claims and payroll reports', group: 'Payroll', sensitive: true },
  { key: 'payroll.prepare', label: 'Prepare payroll: pay profiles, monthly runs, advances and tax settings', group: 'Payroll', sensitive: true },
  { key: 'payroll.approve', label: 'Approve payroll and advances, record salary payments, verify tax slabs, see full CNIC/bank', group: 'Payroll', sensitive: true },
  { key: 'claims.approve', label: 'Approve or reject anyone\u0027s expense claims (managers can always decide their own team\u0027s)', group: 'Payroll', sensitive: true },
  { key: 'marketing.view', label: 'View campaigns & promotions', group: 'Marketing' },
  { key: 'marketing.manage', label: 'Create campaigns, approve promotions', group: 'Marketing' },
  { key: 'content.view', label: 'View banners & site content', group: 'Content' },
  { key: 'content.manage', label: 'Edit banners, announcements, FAQs, slides', group: 'Content' },
  { key: 'categories.manage', label: 'Manage categories', group: 'Content' },
  { key: 'seo.view', label: 'View SEO tools', group: 'Content' },
  { key: 'seo.manage', label: 'Change SEO settings & redirects', group: 'Content' },
  { key: 'support.view', label: 'Read support chats & messages', group: 'Support' },
  { key: 'support.reply', label: 'Reply to chats, handle reports', group: 'Support' },
  { key: 'ai.manage', label: 'Manage AI Studio settings', group: 'Platform' },
  { key: 'ar.view', label: 'View AR Studio requests, quotes and scans', group: 'AR Studio' },
  { key: 'ar.manage', label: 'Quote AR jobs, confirm payments, build and publish AR', group: 'AR Studio', sensitive: true },
  { key: 'trust.view', label: 'See Trust & Safety: risky orders, buyer risk, blocklist and payout checks', group: 'Trust & Safety' },
  { key: 'trust.manage', label: 'Approve or cancel held orders, block buyers, edit the blocklist and risk settings, clear payouts', group: 'Trust & Safety', sensitive: true },
  { key: 'plans.view', label: 'View plans, Premium & subscriptions', group: 'Platform' },
  { key: 'plans.manage', label: 'Edit plans & Premium, refund invoices', group: 'Platform', sensitive: true },
  { key: 'config.view', label: 'View platform settings', group: 'Platform' },
  { key: 'config.manage', label: 'Change platform settings & maintenance', group: 'Platform', sensitive: true },
  { key: 'staff.view', label: 'See the team directory', group: 'Team' },
  { key: 'tasks.assign', label: 'Create and assign tasks', group: 'Team' },
  { key: 'approvals.decide', label: 'Approve or reject other staff members\u0027 sensitive actions', group: 'Team', sensitive: true },
];

/** Never grantable: only the owner can manage staff. */
export const OWNER_ONLY = ['staff.manage'];
export const PERMISSION_KEYS = new Set(PERMISSIONS.map((p) => p.key));

export const sanitizePermissions = (list: unknown): string[] =>
  Array.isArray(list) ? [...new Set(list.filter((k): k is string => typeof k === 'string' && PERMISSION_KEYS.has(k)))] : [];

const views = PERMISSIONS.map((p) => p.key).filter((k) => k.endsWith('.view'));

export const ROLE_TEMPLATES: { slug: string; name: string; description: string; permissions: string[] }[] = [
  { slug: 'support_agent', name: 'Support Agent', description: 'Answers chats and messages, looks up orders and users. Cannot refund.',
    permissions: ['support.view', 'support.reply', 'orders.view', 'users.view', 'moderation.view', 'staff.view'] },
  { slug: 'catalog_moderator', name: 'Catalog Moderator', description: 'Reviews listings, reports and categories.',
    permissions: ['marketplace.view', 'marketplace.manage', 'moderation.view', 'moderation.manage', 'categories.manage', 'content.view', 'staff.view'] },
  { slug: 'marketing_manager', name: 'Marketing Manager', description: 'Banners, campaigns, flash sale, homepage and SEO.',
    permissions: ['marketing.view', 'marketing.manage', 'content.view', 'content.manage', 'categories.manage', 'seo.view', 'seo.manage', 'analytics.view', 'staff.view'] },
  { slug: 'finance_officer', name: 'Finance Officer', description: 'Payment proofs and payouts. Fee and FX changes are not included.',
    permissions: ['finance.view', 'payments.view', 'payments.approve', 'finance.payouts', 'orders.view', 'plans.view', 'analytics.view', 'staff.view'] },
  { slug: 'accountant', name: 'Finance (Accountant)', description: 'Company books: prepares journals, opening balances, assets and vendors, and reads every accounting report. Approval stays with the owner.',
    permissions: ['accounting.view', 'accounting.prepare', 'finance.view', 'plans.view', 'staff.view'] },
  { slug: 'payroll_officer', name: 'Payroll Officer', description: 'Prepares monthly payroll, pay profiles, advances and tax settings, and reads payroll reports. Approval stays with the owner or a payroll approver.',
    permissions: ['payroll.view', 'payroll.prepare', 'accounting.view', 'staff.view'] },
  { slug: 'content_editor', name: 'Content Editor', description: 'Site content, FAQs, banners and SEO text.',
    permissions: ['content.view', 'content.manage', 'seo.view', 'seo.manage', 'categories.manage', 'staff.view'] },
  { slug: 'dispatcher', name: 'Dispatcher', description: 'Watches the Dispatch board for every store, chases sellers who have not accepted orders and arranges pickups.',
    permissions: ['dispatch.view', 'dispatch.manage', 'orders.view', 'staff.view'] },
  { slug: 'rider', name: 'Rider', description: 'Edudeen delivery rider: sees only their own pickup and delivery jobs and their cash wallet in the Rider app.',
    permissions: ['rider.app'] },
  { slug: 'store_operator', name: 'Store Operator', description: 'Runs the managed stores assigned to them: listings, orders, shipping and customer messages, as the seller.',
    permissions: ['stores.operate', 'staff.view'] },
  { slug: 'analyst', name: 'Analyst (read-only)', description: 'Can look at everything except settings, but change nothing.',
    permissions: views.filter((k) => k !== 'config.view') },
];

// ── Request → permission rules ────────────────────────────────────────────────
export const DENY = '__deny__';
type Rule = { re: RegExp; read?: string | null; write?: string | null };
/** `null` = allowed for every staff member. First matching rule wins. */
const RULES: Rule[] = [
  { re: /^\/api\/admin\/staff\/(me|tasks|notes|approvals)(\/|$)/i, read: null, write: null }, // checked again inside the controller
  { re: /^\/api\/admin\/reauth(\/|$)/i, read: null, write: null },
  { re: /^\/api\/admin\/pending-counts$/i, read: null, write: DENY },
  { re: /^\/api\/admin\/store-lookup$/i, read: null, write: DENY }, // names/slugs for the store picker, any staff member // numbers only; the controller trims queues to the staff member's rights
  { re: /^\/api\/admin\/staff(\/|$)/i, read: 'staff.view', write: 'staff.manage' },
  { re: /^\/api\/auth\/admin\/create-admin/i, write: 'staff.manage', read: 'staff.manage' },
  // CSV exports are GETs, so the module's *.view right would let any viewer bulk-download personal data: they need their own right.
  { re: /^\/api\/admin\/exports\/users$/i, read: 'users.export', write: 'users.export' },
  { re: /^\/api\/admin\/exports\/orders$/i, read: 'orders.export', write: 'orders.export' },
  { re: /^\/api\/admin\/exports\/listings$/i, read: 'marketplace.export', write: 'marketplace.export' },
  { re: /^\/api\/admin\/exports\/payment-proofs$/i, read: 'payments.export', write: 'payments.export' },
  { re: /^\/api\/admin\/activity-log\/export$/i, read: 'activity.export', write: 'activity.export' },
  { re: /^\/api\/admin\/newsletter\/export$/i, read: 'newsletter.export', write: 'newsletter.export' },
  { re: /^\/api\/admin\/exports(\/|$)/i, read: DENY, write: DENY },
  { re: /^\/api\/admin\/finance\/payouts\/[^/]+\/(approve|reject|retry|destination)/i, read: 'finance.payouts', write: 'finance.payouts' },
  { re: /^\/api\/admin\/finance(\/|$)/i, read: 'finance.view', write: 'finance.manage' },
  { re: /^\/api\/admin\/commission-rules(\/|$)/i, read: 'finance.view', write: 'finance.manage' },
  { re: /^\/api\/admin\/accounting\/(journals\/[^/]+\/(approve|reject|reverse)|periods\/|assets\/[^/]+\/dispose|posting\/(backfill|repair-bank-transfers)|settings$|cod-remittances\/[^/]+\/(approve|reject)|courier-invoices\/[^/]+\/(approve|reject|payment\/approve|payment\/reject)|stripe\/(settings|repair-gift-cards)$|gift-card-settlements$)/i, read: 'accounting.view', write: 'accounting.approve' },
  { re: /^\/api\/admin\/accounting(\/|$)/i, read: 'accounting.view', write: 'accounting.prepare' },
  // Payroll: every staff member reaches their own self-service and the claims queue (the service decides who sees
  // and decides which claims: their manager, claims.approve, payroll.approve; payroll.view reads).
  { re: /^\/api\/admin\/payroll\/(me|claims)(\/|$)/i, read: null, write: null },
  { re: /^\/api\/admin\/payroll\/(runs\/[^/]+\/(approve|reject|pay)|advances\/[^/]+\/(approve|reject)|tax-years\/[^/]+\/verify|profiles\/[^/]+\/identity)/i, read: 'payroll.approve', write: 'payroll.approve' },
  { re: /^\/api\/admin\/payroll(\/|$)/i, read: 'payroll.view', write: 'payroll.prepare' },
  // Tax & EOBI payments: payroll OR accounting staff (view / prepare / approve are checked again in the service).
  { re: /^\/api\/admin\/statutory(\/|$)/i, read: null, write: null },
  { re: /^\/api\/admin\/manual-payments(\/|$)/i, read: 'payments.view', write: 'payments.approve' },
  { re: /^\/api\/admin\/bank-payments(\/|$)/i, read: 'payments.view', write: 'payments.approve' },
  // Order console: money actions need the refund right (and a second person's approval for staff, see approvals.ts).
  { re: /^\/api\/admin\/orders\/[^/]+\/(refund|goodwill|return-to-sender)$/i, read: 'orders.view', write: 'orders.refund' },
  { re: /^\/api\/admin\/orders\/[^/]+\/refund-preview$/i, read: 'orders.view', write: 'orders.view' },
  { re: /^\/api\/admin\/orders(\/|$)/i, read: 'orders.view', write: 'orders.manage' },
  { re: /^\/api\/orders\/(seller-orders|returns)/i, read: 'orders.view', write: 'orders.manage' },
  { re: /^\/api\/orders\/mark-paid/i, read: 'orders.view', write: 'payments.approve' },
  { re: /^\/api\/orders\/(update-status|return-action|seller-cancel|delivery-failed|pickup-ready|pickup-collected)/i, read: 'orders.view', write: 'orders.manage' },
  { re: /^\/api\/refund-request\/[^/]+\/(approve|reject)/i, read: 'orders.refund', write: 'orders.refund' },
  { re: /^\/api\/refund-request\/admin/i, read: 'orders.view', write: 'orders.refund' },
  { re: /^\/api\/admin\/users(\/|$)/i, read: 'users.view', write: 'users.manage' },
  { re: /^\/api\/admin\/marketplace\/leads/i, read: 'marketplace.view', write: 'stores.approve' },
  // Opening a manage-as-seller session: the service also requires the store to be assigned to the staff member.
  { re: /^\/api\/admin\/stores\/[^/]+\/manage-session$/i, read: 'stores.operate', write: 'stores.operate' },
  { re: /^\/api\/admin\/stores(\/|$)/i, read: 'stores.manage', write: 'stores.manage' },
  { re: /^\/api\/admin\/managed-stores\/mine$/i, read: 'stores.operate', write: DENY },
  // Read-only. Any staff member reaches the controller, which shows all stores (operations.view) or only the
  // stores assigned to them (stores.operate) and answers 403 to everyone else.
  { re: /^\/api\/admin\/operations(\/|$)/i, read: null, write: DENY },
  // Dispatch board: any staff member reaches the controller, which allows dispatch.view/manage (every store) or
  // stores.operate (their assigned stores) and answers 403 to everyone else.
  { re: /^\/api\/admin\/dispatch(\/|$)/i, read: null, write: null },
  // Rider app: a rider's own jobs, availability and cash wallet (the service only ever returns the caller's own).
  { re: /^\/api\/admin\/rider(\/|$)/i, read: 'rider.app', write: 'rider.app' },
  // Riders admin: list/assign for dispatch.view|manage or riders.manage; handover approval needs an approver (checked in the controller).
  { re: /^\/api\/admin\/riders(\/|$)/i, read: null, write: null },
  // Seller credit (paying sellers at pickup): dispatch / managed stores / accounting rights, checked in the service.
  { re: /^\/api\/admin\/seller-credit(\/|$)/i, read: null, write: null },
  { re: /^\/api\/admin\/managed-stores(\/|$)/i, read: 'managed.manage', write: 'managed.manage' },
  { re: /^\/api\/admin\/marketplace(\/|$)/i, read: 'marketplace.view', write: 'marketplace.manage' },
  { re: /^\/api\/admin\/moderation(\/|$)/i, read: 'moderation.view', write: 'moderation.manage' },
  { re: /^\/api\/rating\/(flag|unflag|admin|reply|edit-reply)/i, read: 'moderation.view', write: 'moderation.manage' },
  { re: /^\/api\/(contact\/admin|messaging\/admin)(\/|$)/i, read: 'support.view', write: 'support.reply' },
  { re: /^\/api\/admin\/marketing(\/|$)/i, read: 'marketing.view', write: 'marketing.manage' },
  { re: /^\/api\/admin\/newsletter(\/|$)/i, read: 'marketing.view', write: 'marketing.manage' },
  { re: /^\/api\/admin\/email-alerts(\/|$)/i, read: 'marketing.view', write: 'marketing.manage' },
  { re: /^\/api\/admin\/academy(\/|$)/i, read: 'content.view', write: 'content.manage' },
  { re: /^\/api\/admin\/careers(\/|$)/i, read: 'content.view', write: 'content.manage' },
  { re: /^\/api\/((banners|spotlight|home-cards)\/(admin|count)|onboarding-slides\/admin|testimonials\/admin|admin\/announcements)/i, read: 'content.view', write: 'content.manage' },
  { re: /^\/api\/(banners|spotlight|home-cards|onboarding-slides|testimonials|faqs|learning-paths|announcements)(\/|$)/i, write: 'content.manage' },
  { re: /^\/api\/categories\/admin/i, read: 'categories.manage', write: 'categories.manage' },
  { re: /^\/api\/categories(\/|$)/i, write: 'categories.manage' },
  { re: /^\/api\/admin\/seo(\/|$)/i, read: 'seo.view', write: 'seo.manage' },
  { re: /^\/api\/admin\/ai-studio(\/|$)/i, read: 'ai.manage', write: 'ai.manage' },
  { re: /^\/api\/admin\/ar(\/|$)/i, read: 'ar.view', write: 'ar.manage' },
  { re: /^\/api\/admin\/growth(\/|$)/i, read: 'analytics.view', write: 'growth.manage' },
  { re: /^\/api\/admin\/trust(\/|$)/i, read: 'trust.view', write: 'trust.manage' },
  { re: /^\/api\/(platform-plans\/admin|admin\/premium)(\/|$)/i, read: 'plans.view', write: 'plans.manage' },
  { re: /^\/api\/checkout\/admin(\/|$)/i, read: 'config.view', write: 'config.manage' },
  { re: /^\/api\/admin\/analytics(\/|$)/i, read: 'analytics.view', write: 'analytics.view' },
  { re: /^\/api\/admin\/activity-log(\/|$)/i, read: 'activity.view', write: 'activity.view' },
  { re: /^\/api\/admin\/platform-config(\/|$)/i, read: 'config.view', write: 'config.manage' },
  { re: /^\/api\/admin\/delivery-offer(\/|$)/i, read: 'config.view', write: 'config.manage' },
  { re: /^\/api\/admin\/pickup-points(\/|$)/i, read: 'config.view', write: 'config.manage' },
  // PostEx: account setup is config; COD payouts are accounting; parcels, printing and retry/return are dispatch work.
  { re: /^\/api\/admin\/postex\/(settings|cities)(\/|$)/i, read: 'config.view', write: 'config.manage' },
  { re: /^\/api\/admin\/postex\/payouts(\/|$)/i, read: 'accounting.view', write: 'accounting.prepare' },
  { re: /^\/api\/admin\/postex(\/|$)/i, read: 'dispatch.view', write: 'dispatch.manage' },
];

/** Everything a signed-in person may always do (own session, uploads, notifications, own profile). */
const BASE_ALLOW = [/^\/api\/auth(\/|$)/i, /^\/api\/upload(\/|$)/i, /^\/api\/notifications(\/|$)/i, /^\/api\/users(\/|$)/i,
  // Search by photo is a POST only because it carries a file; it just reads the catalogue (same as a normal search).
  /^\/api\/search\/by-image$/i,
  // "Recommended for you" guest form is a POST only because it carries the viewed ids; it only reads.
  /^\/api\/products\/recommended$/i,
  // Online practice: the submit POST only scores answers (and saves the buyer's own attempt); from-quiz is a pure conversion.
  /^\/api\/practice(\/|$)/i];

/** The permission a STAFF token needs for this request; `null` = allowed; `DENY` = never. */
export function permissionForRequest(method: string, rawPath: string): string | null {
  const path = normalizeRequestPath(rawPath);
  if (path === null) return DENY;
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
  for (const r of RULES) {
    if (!r.re.test(path)) continue;
    const need = write ? r.write : r.read;
    return need === undefined ? null : need;
  }
  if (!path.startsWith('/api/')) return null;
  if (path.startsWith('/api/admin/')) return DENY; // default-deny for every admin route nobody mapped
  if (BASE_ALLOW.some((re) => re.test(path))) return null;
  return write ? DENY : null; // public reads are fine; unmapped writes are not
}

export function effectivePermissions(role: string[] | undefined, add: string[] | undefined, remove: string[] | undefined): string[] {
  const set = new Set<string>(sanitizePermissions(role));
  sanitizePermissions(add).forEach((k) => set.add(k));
  sanitizePermissions(remove).forEach((k) => set.delete(k));
  return [...set];
}
