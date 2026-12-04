/* eslint-disable prettier/prettier */
import { Controller, Get } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiExcludeController } from '@nestjs/swagger';
import { HealthCheckService, HealthCheck, MongooseHealthIndicator, HealthIndicatorResult } from '@nestjs/terminus';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { RedisService } from 'src/redis/redis.service';

/**
 * Liveness/readiness endpoints for load balancers and orchestrators
 * (Kubernetes readinessProbe/livenessProbe, ECS health checks, etc.). Split
 * into two so a slow-but-recovering dependency doesn't cause an
 * orchestrator to kill and restart a perfectly healthy process.
 */
@ApiExcludeController()
@SkipThrottle()
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly mongoose: MongooseHealthIndicator,
    private readonly redisService: RedisService,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  /** Liveness — is the process itself up and able to respond at all. */
  @Get('live')
  live() {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }

  /** Readiness — are this instance's real dependencies (DB, cache) actually usable. */
  @Get('ready')
  @HealthCheck()
  ready() {
    return this.health.check([
      () => this.mongoose.pingCheck('mongodb', { timeout: 2000 }),
      (): HealthIndicatorResult => ({
        redis: { status: this.redisService.isConnected ? 'up' : 'down' },
      }),
    ]);
  }

  /**
   * Round-trip time from this API instance to MongoDB and Redis, in ms (median of 3 real pings). /ready only checks the
   * connection state, so it cannot show distance. Every page makes several database calls one after another, so a
   * dbPingMs above ~20 means the database runs in a different region from the API and every page pays for it.
   */
  @Get('latency')
  async latency() {
    const db = this.connection.db;
    const dbPingMs = db ? await medianMs(() => db.admin().command({ ping: 1 })) : null;
    const redisPingMs = this.redisService.isConnected ? await medianMs(() => this.redisService.get('health:ping')) : null;
    return { dbPingMs, redisPingMs, region: process.env.RAILWAY_REPLICA_REGION ?? null };
  }
}

/** Median of three timed runs in whole ms, or null when any run fails. */
async function medianMs(run: () => Promise<unknown>): Promise<number | null> {
  const out: number[] = [];
  try {
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      await run();
      out.push(performance.now() - t0);
    }
  } catch {
    return null;
  }
  return Math.round(out.sort((a, b) => a - b)[1]);
}
