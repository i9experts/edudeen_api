/* eslint-disable prettier/prettier */

/**
 * Minimal Shopify Admin GraphQL client for the store transfer. Only ever talks to "<name>.myshopify.com" hosts
 * (checked by normalizeShopDomain before a connection is saved). Handles Shopify's cost-based throttling (waits
 * for the bucket to refill), 429 / 5xx retries with backoff, and one token refresh when a token has expired.
 */

export const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-07';

export class ShopifyError extends Error {
  constructor(message: string, readonly status = 0, readonly code = '') {
    super(message);
    this.name = 'ShopifyError';
  }
}

type Fetch = typeof fetch;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Dev Dashboard apps (Shopify's way since 1 Jan 2026): exchange the app's Client ID + secret for an Admin API
 * token. Works when the app belongs to the same Shopify organization as the store (the seller's own app).
 * Tokens last about 24 hours; the caller stores the expiry and asks again before it.
 */
export async function exchangeClientCredentials(
  shop: string, clientId: string, clientSecret: string, fetchFn: Fetch = fetch,
): Promise<{ accessToken: string; scopes: string[]; expiresAt: Date | null }> {
  const res = await fetchFn(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let data: any = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok || !data?.access_token) {
    const reason = String(data?.error_description || data?.error || data?.errors || text || res.statusText).slice(0, 300);
    if (/shop_not_permitted/i.test(reason)) {
      throw new ShopifyError('Shopify refused: this app belongs to a different Shopify organization than the store. Create the app in the Dev Dashboard of the same organization that owns the store.', res.status, 'shop_not_permitted');
    }
    if (res.status === 400 || res.status === 401) throw new ShopifyError('Shopify did not accept the Client ID or secret. Copy them again from the app in the Dev Dashboard (Settings → Credentials).', res.status, 'bad_credentials');
    if (res.status === 404) throw new ShopifyError('No Shopify store was found at that address. Check the store\'s .myshopify.com address.', 404, 'not_found');
    throw new ShopifyError(`Shopify could not issue a token: ${reason}`, res.status);
  }
  const expiresIn = Number(data.expires_in);
  return {
    accessToken: String(data.access_token),
    scopes: String(data.scope ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : null,
  };
}

export class ShopifyClient {
  /** Total time spent waiting for Shopify's rate limit (shown in logs for slow imports). */
  waitedMs = 0;

  constructor(
    private readonly shop: string,
    private token: string,
    /** Called once when Shopify says the token is invalid: return a fresh one, or null to give up. */
    private readonly refresh: (() => Promise<string | null>) | null = null,
    private readonly fetchFn: Fetch = fetch,
  ) {}

  async graphql<T = any>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(`https://${this.shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Shopify-Access-Token': this.token },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (e: any) {
        if (attempt < 4) { await this.wait(1000 * 2 ** attempt); continue; }
        throw new ShopifyError(`Could not reach Shopify: ${e?.message ?? 'network error'}`);
      }

      if (res.status === 401 || res.status === 403) {
        if (res.status === 401 && this.refresh && !refreshed) {
          const t = await this.refresh();
          refreshed = true;
          if (t) { this.token = t; continue; }
        }
        throw new ShopifyError(res.status === 401
          ? 'Shopify no longer accepts this connection (the app was uninstalled or its secret changed). Connect the store again.'
          : 'The Shopify app is missing a permission. Give it the read permissions listed in the guide, then connect again.', res.status, res.status === 401 ? 'unauthorized' : 'forbidden');
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt < 6) {
          const after = Number(res.headers.get('retry-after'));
          await this.wait(Number.isFinite(after) && after > 0 ? after * 1000 : 1000 * 2 ** Math.min(attempt, 5));
          continue;
        }
        throw new ShopifyError(`Shopify is busy (HTTP ${res.status}). Try again in a few minutes.`, res.status);
      }

      const body: any = await res.json().catch(() => null);
      if (!res.ok || !body) throw new ShopifyError(`Shopify answered HTTP ${res.status}`, res.status);
      const errors: any[] = Array.isArray(body.errors) ? body.errors : body.errors ? [{ message: String(body.errors) }] : [];
      const throttled = errors.some((e) => e?.extensions?.code === 'THROTTLED');
      if (throttled && attempt < 20) {
        const t = body.extensions?.cost;
        const need = Number(t?.requestedQueryCost) || 100;
        const have = Number(t?.throttleStatus?.currentlyAvailable) || 0;
        const rate = Number(t?.throttleStatus?.restoreRate) || 50;
        await this.wait(Math.max(500, Math.ceil(((need - have) / rate) * 1000) + 250));
        continue;
      }
      if (errors.length && !body.data) {
        const msg = errors.map((e) => e?.message).filter(Boolean).join('; ').slice(0, 400);
        if (/access denied|not approved to access/i.test(msg)) {
          throw new ShopifyError(protectedDataHint(msg), 403, 'access_denied');
        }
        throw new ShopifyError(`Shopify returned an error: ${msg}`, res.status);
      }
      if (errors.length && body.data) {
        // Partial data (e.g. customer fields hidden without protected-data access): surface it to the caller.
        const msg = errors.map((e) => e?.message).filter(Boolean).join('; ');
        if (/access denied|not approved to access/i.test(msg)) throw new ShopifyError(protectedDataHint(msg), 403, 'access_denied');
      }
      // Be a good citizen: slow down before the bucket runs dry.
      const ts = body.extensions?.cost?.throttleStatus;
      if (ts && Number(ts.currentlyAvailable) < 200 && Number(ts.restoreRate) > 0) {
        await this.wait(Math.ceil(((200 - Number(ts.currentlyAvailable)) / Number(ts.restoreRate)) * 1000));
      }
      return body.data as T;
    }
  }

  private async wait(ms: number) {
    this.waitedMs += ms;
    await sleep(ms);
  }
}

function protectedDataHint(msg: string): string {
  if (/customer/i.test(msg)) {
    return 'Shopify hid customer details from this app. In the Dev Dashboard open the app → Configuration → "Protected customer data" and allow name, email, phone and address, release a new version, then run the import again.';
  }
  return `Shopify denied access: ${msg.slice(0, 200)}. Give the app the read permissions listed in the guide (products, inventory, customers, orders, all orders).`;
}

// ── Queries ──────────────────────────────────────────────────────────────────
// Page sizes keep each query under Shopify's 1,000-point single-query cost limit.

export const Q_SHOP = `query {
  shop { name currencyCode myshopifyDomain }
  currentAppInstallation { accessScopes { handle } }
  productsCount { count }
  customersCount { count }
  ordersCount(limit: null) { count }
}`;

export const Q_PRODUCTS = `query($after: String, $q: String) {
  products(first: 15, after: $after, query: $q, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id handle title descriptionHtml vendor productType tags status updatedAt
      media(first: 10) { nodes { ... on MediaImage { image { url altText } } } }
      variants(first: 40) {
        pageInfo { hasNextPage }
        nodes {
          id title sku barcode price compareAtPrice inventoryQuantity inventoryPolicy
          selectedOptions { name value }
          image { url }
          inventoryItem { tracked requiresShipping measurement { weight { value unit } } }
        }
      }
    }
  }
}`;

export const Q_CUSTOMERS = `query($after: String, $q: String) {
  customers(first: 100, after: $after, query: $q, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id firstName lastName tags note createdAt updatedAt numberOfOrders
      defaultEmailAddress { emailAddress marketingState }
      defaultPhoneNumber { phoneNumber marketingState }
      amountSpent { amount currencyCode }
      addresses(first: 3) { firstName lastName company address1 address2 city province country zip phone }
    }
  }
}`;

export const Q_ORDERS = `query($after: String, $q: String) {
  orders(first: 40, after: $after, query: $q, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt updatedAt cancelledAt email phone note tags currencyCode
      displayFinancialStatus displayFulfillmentStatus
      customer { id displayName }
      subtotalPriceSet { shopMoney { amount } }
      totalShippingPriceSet { shopMoney { amount } }
      totalTaxSet { shopMoney { amount } }
      totalDiscountsSet { shopMoney { amount } }
      totalPriceSet { shopMoney { amount } }
      totalRefundedSet { shopMoney { amount } }
      shippingAddress { name company address1 address2 city province country zip phone }
      lineItems(first: 30) {
        nodes {
          title variantTitle sku quantity
          originalUnitPriceSet { shopMoney { amount } }
          discountedTotalSet { shopMoney { amount } }
          product { id }
          variant { id }
        }
      }
    }
  }
}`;

/** Scopes the import needs (read only). read_all_orders: orders older than 60 days. */
export const REQUIRED_SCOPES = ['read_products', 'read_inventory', 'read_customers', 'read_orders'];
export const HISTORY_SCOPE = 'read_all_orders';
