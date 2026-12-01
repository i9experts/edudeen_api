/* eslint-disable prettier/prettier */
import { decryptSeoCredential, encryptSeoCredential } from '../common/seo-token-encryption.util';

/**
 * Secrets of third-party store connections (Shopify app secret and access token), AES-256-GCM encrypted at rest.
 * Key: INTEGRATION_ENCRYPTION_KEY, falling back to SEO_TOKEN_ENCRYPTION_KEY so existing deployments work as is.
 */
function key(): string {
  const k = process.env.INTEGRATION_ENCRYPTION_KEY || process.env.SEO_TOKEN_ENCRYPTION_KEY;
  if (!k) throw new Error('INTEGRATION_ENCRYPTION_KEY is not set: store connections cannot be saved safely. Ask the Edudeen team to set it.');
  return k;
}

export const encryptIntegrationSecret = (plain: string): string => encryptSeoCredential(plain, key());
export const decryptIntegrationSecret = (payload: string): string => decryptSeoCredential(payload, key());
