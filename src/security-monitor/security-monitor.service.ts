import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DatabaseService } from '../database/databaseservice';
import { RedisService } from '../redis/redis.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { EmailService } from '../otp/services/email.service';
import {
  Breach, LABELS, SPIKE_KINDS, SpikeKind, WINDOW_SECONDS, breaches, classify, normalizePath, thresholdsFromEnv, topEntries, windowId,
} from './security-monitor.util';

/**
 * Watches the API's own answers for attack / outage shapes and tells the owner: a burst of 5xx, 403, 429, 401 or failed
 * sign-ins. Counting is one Redis INCR per interesting response (shared by every API instance); every 5 minutes the last
 * COMPLETED window is judged. A spike is written to the activity log as a security alert AND e-mailed to the owner
 * accounts (never staff). The same kind is alerted at most once per 30 minutes. Needs Redis: without it nothing is counted.
 * Only counts, normalised paths and status classes are stored: no ids, query strings, IPs or bodies.
 */
@Injectable()
export class SecurityMonitorService {
  private readonly logger = new Logger(SecurityMonitorService.name);
  static readonly ALERT_COOLDOWN_SECONDS = 30 * 60;
  /** window -> kind -> path -> count, THIS instance only (helps the e-mail say where it happened). */
  private readonly tops = new Map<number, Map<SpikeKind, Map<string, number>>>();

  constructor(
    private readonly redis: RedisService,
    private readonly db: DatabaseService,
    private readonly activity: ActivityLogService,
    private readonly email: EmailService,
  ) {}

  private key(kind: SpikeKind, win: number) { return `secmon:${kind}:${win}`; }

  /** Called for every finished response (main.ts). Never throws and never waits for Redis. */
  record(status: number, rawPath: string, now = Date.now()): void {
    try {
      const path = normalizePath(rawPath);
      const kinds = classify(status, path);
      if (!kinds.length) return;
      const win = windowId(now);
      for (const kind of kinds) {
        void this.redis.incrWithTtl(this.key(kind, win), WINDOW_SECONDS * 4).catch(() => undefined);
        let byKind = this.tops.get(win); if (!byKind) { byKind = new Map(); this.tops.set(win, byKind); }
        let byPath = byKind.get(kind); if (!byPath) { byPath = new Map(); byKind.set(kind, byPath); }
        if (byPath.size < 200 || byPath.has(path)) byPath.set(path, (byPath.get(path) ?? 0) + 1);
      }
      for (const w of [...this.tops.keys()]) if (w < win - 2) this.tops.delete(w); // keep memory bounded
    } catch {
      // monitoring must never affect a request
    }
  }

  @Cron('*/5 * * * *')
  async cron() {
    try {
      const r = await this.redis.withLock('cron-lock:security-monitor', 240_000, async () => { await this.evaluate(); });
      if (r === 'lock_not_acquired') this.logger.debug('Skipped security check (lock held or Redis down)');
    } catch (err: any) {
      this.logger.error(`Security check failed: ${err?.message}`);
    }
  }

  /** Judges the last COMPLETED window. Returns the breaches that were newly alerted (for tests). */
  async evaluate(now = Date.now()): Promise<Breach[]> {
    if (!this.redis.isConnected) return [];
    const win = windowId(now) - 1;
    const counts: Partial<Record<SpikeKind, number>> = {};
    for (const k of SPIKE_KINDS) counts[k] = Number(await this.redis.get(this.key(k, win))) || 0;
    const found = breaches(counts, thresholdsFromEnv());
    const fresh: Breach[] = [];
    for (const b of found) {
      // one alert per kind per cooldown, across all instances
      const first = await this.redis.setNx(`secmon:alerted:${b.kind}`, SecurityMonitorService.ALERT_COOLDOWN_SECONDS);
      if (first) fresh.push(b);
    }
    if (!fresh.length) return [];
    await this.raise(fresh, win);
    return fresh;
  }

  private async raise(found: Breach[], win: number) {
    const windowStart = new Date(win * WINDOW_SECONDS * 1000);
    const lines = found.map((b) => {
      const tops = topEntries(this.tops.get(win)?.get(b.kind));
      const where = tops.length ? ` Most affected on this server: ${tops.map((t) => `${t.path} (${t.count})`).join(', ')}.` : '';
      return `${LABELS[b.kind]}: ${b.count} in 5 minutes (alert level ${b.threshold}).${where}`;
    });
    const description = `Unusual traffic from ${windowStart.toISOString()} for 5 minutes. ${lines.join(' ')}`.slice(0, 1000);
    try {
      await this.activity.log({
        category: 'security',
        action: 'security_spike',
        description,
        actorRole: 'system',
        actorId: 'system',
        isSecurityAlert: true,
        metadata: { windowStart: windowStart.toISOString(), breaches: found },
      });
    } catch (err: any) {
      this.logger.error(`Could not write the security alert: ${err?.message}`);
    }
    this.logger.warn(`SECURITY ALERT: ${description}`);
    try {
      const owners: any[] = await (this.db.repositories.adminModel as any).find({ isStaff: { $ne: true } }).select('email').lean();
      const html =
        `<p><b>Edudeen security alert</b></p><ul>${lines.map((l) => `<li>${l}</li>`).join('')}</ul>` +
        `<p>What to check: Admin &rarr; Activity Log (Security), the API logs for the same time, and whether a deploy or an outage of a service (database, Redis, Stripe) happened. ` +
        `A burst of failed sign-ins or 403s from one source is usually an attack; a burst of 5xx is usually an outage or a bad release. ` +
        `You will not get the same alert again for 30 minutes.</p>`;
      await Promise.allSettled(owners.filter((a) => a?.email).map((a) => this.email.sendMail(a.email, 'Edudeen security alert: unusual traffic', html)));
    } catch (err: any) {
      this.logger.error(`Could not e-mail the security alert: ${err?.message}`);
    }
  }
}
