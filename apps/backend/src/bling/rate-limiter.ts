import { BLING_RATE_LIMITS } from '@byjoyce/shared';
import {
  BlingApiError,
  InMemoryBlingRateLimitStore,
  type BlingRateLimitStore,
} from './types.js';

export interface BlingRateLimiterOptions {
  /** Safe requests per second (must be <= 3, recommended <= 2.5). Default: 2.5 */
  requestsPerSecond?: number;
  /** Daily request cap (< 120,000 hard Bling limit). Default: 115,000 */
  maxRequestsPerDay?: number;
  /** Max OAuth /oauth/token calls in 60s (Bling IP-bans at 20/60s for 60m). Default: 8 */
  maxOAuthTokenRequestsPerMinute?: number;
  /** Max Bling errors in 10s before tripping circuit breaker (Bling IP-bans at 300/10s). Default: 20 */
  errorBurstThresholdPer10s?: number;
  /** How long the error-burst circuit stays open in ms. Default: 15,000 */
  circuitOpenDurationMs?: number;
  /** Key prefix for Redis/store isolation. Default: 'bling:rl' */
  keyPrefix?: string;
  /** Injectable sleep function for deterministic tests. */
  sleepFn?: (ms: number) => Promise<void>;
  /** Injectable clock for deterministic tests. */
  nowFn?: () => number;
  store?: BlingRateLimitStore;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Global Bling API v3 rate limiter & IP-block guard:
 * - Enforces <= 2.5 req/s (safely under Bling's 3 req/s account-wide limit)
 * - Tracks daily budget (< 120,000 req/day)
 * - Prevents 600 req/10s & 300 err/10s (10m IP block) via pacing + circuit breaker
 * - Prevents 20 req/60s to /oauth/token (60m IP block) via strict OAuth token window
 */
export class BlingRateLimiter {
  private readonly store: BlingRateLimitStore;
  private readonly requestsPerSecond: number;
  private readonly maxPerSecondBucket: number;
  private readonly minIntervalMs: number;
  private readonly maxRequestsPerDay: number;
  private readonly maxOAuthTokenRequestsPerMinute: number;
  private readonly errorBurstThresholdPer10s: number;
  private readonly circuitOpenDurationMs: number;
  private readonly keyPrefix: string;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;

  /** Local promise queue so concurrent calls in the same process pace smoothly. */
  private localChain: Promise<void> = Promise.resolve();
  private lastDispatchedAt = 0;

  constructor(options: BlingRateLimiterOptions = {}) {
    this.store = options.store ?? new InMemoryBlingRateLimitStore();
    const rawRps = options.requestsPerSecond ?? BLING_RATE_LIMITS.SAFE_REQ_PER_SECOND;
    this.requestsPerSecond = Math.max(0.1, Math.min(rawRps, BLING_RATE_LIMITS.MAX_REQ_PER_SECOND));
    // Floor to at most 3 in any 1s bucket; at 2.5 req/s, minIntervalMs = 400ms (max 2-3 per 1s)
    this.maxPerSecondBucket = Math.max(1, Math.min(3, Math.ceil(this.requestsPerSecond)));
    this.minIntervalMs = Math.ceil(1000 / this.requestsPerSecond);
    this.maxRequestsPerDay = Math.min(
      options.maxRequestsPerDay ?? 115_000,
      BLING_RATE_LIMITS.MAX_REQ_PER_DAY,
    );
    this.maxOAuthTokenRequestsPerMinute = Math.min(
      options.maxOAuthTokenRequestsPerMinute ?? 8,
      15,
    );
    this.errorBurstThresholdPer10s = Math.min(options.errorBurstThresholdPer10s ?? 20, 100);
    this.circuitOpenDurationMs = options.circuitOpenDurationMs ?? 15_000;
    this.keyPrefix = options.keyPrefix ?? 'bling:rl';
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.nowFn = options.nowFn ?? Date.now;
  }

  private getDayKey(): string {
    const isoDay = new Date(this.nowFn()).toISOString().slice(0, 10);
    return `${this.keyPrefix}:day:${isoDay}`;
  }

  private getCircuitKey(): string {
    return `${this.keyPrefix}:circuit:open`;
  }

  private getDailyBlockedKey(): string {
    return `${this.keyPrefix}:daily:blocked:${new Date(this.nowFn()).toISOString().slice(0, 10)}`;
  }

  /**
   * Acquires a slot for a regular Bling API v3 request (GET/POST/PUT/PATCH/DELETE).
   * Waits for per-second pacing, rejects immediately if daily quota exhausted or circuit open.
   */
  public async acquireApiSlot(endpoint: string, method: string): Promise<void> {
    const waitTurn = this.localChain.then(async () => {
      await this.assertHealthy(endpoint, method);

      // 1. Enforce smooth minimum inter-request spacing inside this process
      const now = this.nowFn();
      const elapsed = now - this.lastDispatchedAt;
      if (this.lastDispatchedAt > 0 && elapsed < this.minIntervalMs) {
        await this.sleepFn(this.minIntervalMs - elapsed);
      }

      // 2. Enforce distributed per-second sliding bucket (works across multiple replicas via Redis)
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const secondBucket = Math.floor(this.nowFn() / 1000);
        const secKey = `${this.keyPrefix}:sec:${secondBucket}`;
        const sec = await this.store.incrementWindow(secKey, 1_100);
        if (sec.count <= this.maxPerSecondBucket) {
          break;
        }
        await this.sleepFn(Math.min(sec.ttlMs + 25, 1_100));
      }

      // 3. Enforce 10-second burst guard (far below Bling's 600 req/10s IP block)
      const tenSecBucket = Math.floor(this.nowFn() / 10_000);
      const tenSecKey = `${this.keyPrefix}:10s:${tenSecBucket}`;
      const tenSec = await this.store.incrementWindow(tenSecKey, 10_500);
      if (tenSec.count > 400) {
        throw new BlingApiError({
          httpStatus: 429,
          category: 'RATE_LIMIT_SECOND',
          blingType: 'LOCAL_BURST_PROTECTION',
          message: 'Local 10-second request burst guard triggered to prevent Bling IP block.',
          description: `Count ${tenSec.count} exceeded safety threshold (400/10s; Bling IP block is 600/10s).`,
          retryable: true,
          requiresReconciliation: false,
          endpoint,
          method,
          retryAfterMs: tenSec.ttlMs,
        });
      }

      // 4. Enforce daily budget (120,000 req/day hard Bling cap)
      const dayResult = await this.store.incrementWindow(this.getDayKey(), 86_400_000);
      if (dayResult.count > this.maxRequestsPerDay) {
        await this.markDailyQuotaExhausted(dayResult.ttlMs);
        throw new BlingApiError({
          httpStatus: 429,
          category: 'RATE_LIMIT_DAY',
          blingType: 'TOO_MANY_REQUESTS',
          message: 'Daily Bling API request budget reached.',
          description: `Daily requests (${dayResult.count}) reached configured ceiling (${this.maxRequestsPerDay}).`,
          retryable: false,
          requiresReconciliation: false,
          endpoint,
          method,
          limit: this.maxRequestsPerDay,
          period: 'day',
        });
      }

      this.lastDispatchedAt = this.nowFn();
    });

    // Ensure chain never stays permanently rejected
    this.localChain = waitTurn.catch(() => undefined);
    return waitTurn;
  }

  /**
   * Acquires a slot for POST /Api/v3/oauth/token.
   * Bling IP-blocks for 60 minutes after 20 requests in 60 seconds, so we fail fast well below that.
   */
  public async acquireOAuthTokenSlot(endpoint: string): Promise<void> {
    const minuteBucket = Math.floor(this.nowFn() / 60_000);
    const key = `${this.keyPrefix}:oauth-token:${minuteBucket}`;
    const res = await this.store.incrementWindow(key, 61_000);
    if (res.count > this.maxOAuthTokenRequestsPerMinute) {
      throw new BlingApiError({
        httpStatus: 429,
        category: 'RATE_LIMIT_SECOND',
        blingType: 'LOCAL_OAUTH_PROTECTION',
        message: 'Local OAuth token request guard triggered to prevent 60-minute Bling IP block.',
        description: `Too many /oauth/token calls (${res.count}) in 60s window (Bling blocks IP at 20/60s).`,
        retryable: false,
        requiresReconciliation: false,
        endpoint,
        method: 'POST',
        retryAfterMs: res.ttlMs,
      });
    }
  }

  /**
   * Records an HTTP error from Bling; if errors spike in a 10s window, trips the circuit breaker
   * well before Bling's 300 errors/10s IP block threshold.
   */
  public async recordError(httpStatus: number): Promise<void> {
    if (httpStatus < 400) return;
    const bucket = Math.floor(this.nowFn() / 10_000);
    const errKey = `${this.keyPrefix}:err10s:${bucket}`;
    const res = await this.store.incrementWindow(errKey, 10_500);
    if (res.count >= this.errorBurstThresholdPer10s) {
      await this.store.setFlag(this.getCircuitKey(), `errors=${res.count}`, this.circuitOpenDurationMs);
    }
  }

  /**
   * Marks the daily quota as exhausted after Bling returns 429 with `period === 'day'`.
   */
  public async markDailyQuotaExhausted(ttlMs = 3_600_000): Promise<void> {
    await this.store.setFlag(this.getDailyBlockedKey(), 'exhausted', ttlMs);
  }

  public async getDailyUsage(): Promise<number> {
    return this.store.getWindowCount(this.getDayKey());
  }

  public async isCircuitOpen(): Promise<boolean> {
    return (await this.store.getFlag(this.getCircuitKey())) !== null;
  }

  private async assertHealthy(endpoint: string, method: string): Promise<void> {
    const dailyBlocked = await this.store.getFlag(this.getDailyBlockedKey());
    if (dailyBlocked !== null) {
      throw new BlingApiError({
        httpStatus: 429,
        category: 'RATE_LIMIT_DAY',
        blingType: 'TOO_MANY_REQUESTS',
        message: 'Bling API daily quota is exhausted.',
        description: 'Daily request limit reached; halting calls until quota resets.',
        retryable: false,
        requiresReconciliation: false,
        endpoint,
        method,
        limit: BLING_RATE_LIMITS.MAX_REQ_PER_DAY,
        period: 'day',
      });
    }

    const circuitOpen = await this.store.getFlag(this.getCircuitKey());
    if (circuitOpen !== null) {
      throw new BlingApiError({
        httpStatus: 503,
        category: 'SERVER_ERROR',
        blingType: 'LOCAL_CIRCUIT_OPEN',
        message: 'Bling API circuit breaker is open due to recent error burst.',
        description: `Pausing Bling calls briefly (${circuitOpen}) to avoid Bling IP block.`,
        retryable: true,
        requiresReconciliation: false,
        endpoint,
        method,
        retryAfterMs: this.circuitOpenDurationMs,
      });
    }
  }
}
