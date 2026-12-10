/* eslint-disable prettier/prettier */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash } from 'crypto';
import { RedisService } from 'src/redis/redis.service';
import { AiService } from '../core/ai.service';
import { AiFlagsService } from '../core/ai-flags.service';
import { AiCatalogService } from './catalog.service';
import { ImageSearchBudgetService } from './image-search-budget.service';
import { IMAGE_SEARCH_SCHEMA, ImageReading, normalizeReading, rankByReading, searchTermsFromReading, titleWordsOf } from './image-search.util';

const CACHE_TTL_S = 24 * 3600;

export type ImageSearchOutcome =
  | { ok: true; reading: ImageReading; terms: string[]; ranked: Array<{ id: string; score: number }>; notLearning: boolean }
  | { ok: false; reason: 'unavailable' | 'disabled' | 'unreadable' | 'limit' };

/** Photo searches one person may do per day (env IMAGE_SEARCH_DAILY_LIMIT, default 5). */
export function imageSearchDailyLimit(): number {
  const n = Number(process.env.IMAGE_SEARCH_DAILY_LIMIT);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : 5;
}

/**
 * Photo -> products. Claude (Haiku-class "fast" tier) only DESCRIBES the picture as strict JSON; Edudeen's own catalogue
 * then finds and scores candidates. The photo is never stored; only the small JSON reading is cached (24 h, by image hash).
 * The Anthropic key stays inside AiService (server only).
 */
@Injectable()
export class ImageSearchService {
  private readonly logger = new Logger(ImageSearchService.name);

  constructor(
    private readonly ai: AiService,
    private readonly flags: AiFlagsService,
    private readonly catalog: AiCatalogService,
    @Optional() private readonly redis?: RedisService,
    @Optional() private readonly budget?: ImageSearchBudgetService,
  ) {}

  get available(): boolean { return this.ai.isAvailable(); }

  async search(buffer: Buffer, mimeType: 'image/jpeg' | 'image/png' | 'image/webp', userId: string | null, rateKey: string | null): Promise<ImageSearchOutcome> {
    if (!this.ai.isAvailable()) return { ok: false, reason: 'unavailable' };
    if (!(await this.flags.isEnabled('image_search'))) return { ok: false, reason: 'disabled' };
    // Monthly money limit reached (the switch itself is turned off right after the call that crossed it).
    if (this.budget && (await this.budget.isOver())) return { ok: false, reason: 'disabled' };

    // Daily cap per person (account when signed in, else IP). Every upload counts, cached or not. Fails open without Redis
    // (the per-minute throttle on the route still applies).
    const who = userId ? `u:${userId}` : rateKey ? `ip:${rateKey}` : null;
    if (who && this.redis) {
      const day = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10); // Pakistan day
      const used = await this.redis.incrWithTtl(`imgsearch:daily:${day}:${who}`, 26 * 3600);
      if (used > imageSearchDailyLimit()) return { ok: false, reason: 'limit' };
    }

    const key = `imgsearch:v1:${createHash('sha256').update(buffer).digest('hex')}`;
    let reading: ImageReading | null = null;
    try {
      const hit = await this.redis?.get(key);
      if (hit) reading = normalizeReading(JSON.parse(hit));
    } catch { /* cache is optional */ }

    if (!reading) {
      try {
        const r = await this.ai.generate({
          feature: 'image_search', tier: 'fast', maxTokens: 500, userId, rateKey, schema: IMAGE_SEARCH_SCHEMA, stripPii: false,
          system: 'You look at a shopper\'s photo for an Islamic & educational marketplace (books, worksheets, stationery, educational toys, courses). Describe what the item is so we can find similar products. Read any printed title exactly. Use empty strings when unsure; never invent a title.',
          messages: [{
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: mimeType, data: buffer.toString('base64') } },
              { type: 'text', text: 'Describe this item for product search.' },
            ],
          }],
        });
        reading = normalizeReading(r.json);
        void this.budget?.afterCall(); // may switch the feature off + alert the owner when this call used up the month's limit
        try { await this.redis?.set(key, JSON.stringify(reading), CACHE_TTL_S); } catch { /* ignore */ }
      } catch (e) {
        const status = (e as any)?.getStatus?.();
        if (status === 429) throw e; // rate limited: let the caller answer 429
        this.logger.debug(`image reading failed: ${(e as Error).message}`);
        return { ok: false, reason: 'unreadable' };
      }
    }

    if (!reading.isLearningProduct && !reading.titleText) return { ok: true, reading, terms: [], ranked: [], notLearning: true };
    const terms = searchTermsFromReading(reading);
    if (!terms.length) return { ok: true, reading, terms, ranked: [], notLearning: false };
    const candidates = await this.catalog.keywordCandidates(terms, 300, titleWordsOf(reading));
    return { ok: true, reading, terms, ranked: rankByReading(candidates, reading, 48), notLearning: false };
  }
}
