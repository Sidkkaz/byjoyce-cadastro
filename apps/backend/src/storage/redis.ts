import crypto from 'node:crypto';
import { Redis } from 'ioredis';
import type { BlingLockProvider, BlingRateLimitStore } from '../bling/types.js';
import type { EnvConfig } from '../config/env.js';

export interface LockHandle {
  key: string;
  token: string;
  release(): Promise<boolean>;
}

export interface OperationalStore extends BlingLockProvider, BlingRateLimitStore {
  readonly isInMemory: boolean;
  acquireLock(key: string, ttlMs: number): Promise<LockHandle | null>;
  withLock<T>(
    key: string,
    ttlMs: number,
    fn: () => Promise<T>,
    options?: { waitTimeoutMs?: number; retryDelayMs?: number },
  ): Promise<T>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  setNx(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  del(key: string): Promise<void>;
  getJson<T>(key: string): Promise<T | null>;
  setJson<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  ping(): Promise<{ ok: boolean; latencyMs: number; detail?: string }>;
  close(): Promise<void>;
}

export class LockAcquisitionTimeoutError extends Error {
  public readonly lockKey: string;

  constructor(lockKey: string, waitTimeoutMs: number) {
    super(`Could not acquire lock "${lockKey}" within ${waitTimeoutMs}ms`);
    this.name = 'LockAcquisitionTimeoutError';
    this.lockKey = lockKey;
  }
}

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

const INCREMENT_WINDOW_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  return {current, tonumber(ARGV[1])}
end
local pttl = redis.call("PTTL", KEYS[1])
if pttl < 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end
return {current, pttl}
`;

export class InMemoryOperationalStore implements OperationalStore {
  public readonly isInMemory = true;
  private readonly kv = new Map<string, { value: string; expiresAt: number | null }>();
  private readonly locks = new Map<string, { token: string; expiresAt: number }>();
  private readonly windows = new Map<string, { count: number; expiresAt: number }>();

  public async acquire(key: string, ttlMs: number): Promise<string | null> {
    const now = Date.now();
    const existing = this.locks.get(key);
    if (existing && existing.expiresAt > now) {
      return null;
    }
    const token = crypto.randomUUID();
    this.locks.set(key, { token, expiresAt: now + ttlMs });
    return token;
  }

  public async release(key: string, token: string): Promise<boolean> {
    const existing = this.locks.get(key);
    if (!existing || existing.token !== token) {
      return false;
    }
    this.locks.delete(key);
    return true;
  }

  public async acquireLock(key: string, ttlMs: number): Promise<LockHandle | null> {
    const token = await this.acquire(key, ttlMs);
    if (!token) return null;
    return {
      key,
      token,
      release: () => this.release(key, token),
    };
  }

  public async withLock<T>(
    key: string,
    ttlMs: number,
    fn: () => Promise<T>,
    options?: { waitTimeoutMs?: number; retryDelayMs?: number },
  ): Promise<T> {
    return runWithLock(this, key, ttlMs, fn, options);
  }

  public async get(key: string): Promise<string | null> {
    const entry = this.kv.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.kv.delete(key);
      return null;
    }
    return entry.value;
  }

  public async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const expiresAt = ttlSeconds !== undefined ? Date.now() + ttlSeconds * 1000 : null;
    this.kv.set(key, { value, expiresAt });
  }

  public async setNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    const existing = await this.get(key);
    if (existing !== null) return false;
    await this.set(key, value, ttlSeconds);
    return true;
  }

  public async del(key: string): Promise<void> {
    this.kv.delete(key);
  }

  public async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  }

  public async setJson<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    await this.set(key, JSON.stringify(value), ttlSeconds);
  }

  public async incrementWindow(
    key: string,
    windowMs: number,
  ): Promise<{ count: number; ttlMs: number }> {
    const now = Date.now();
    const existing = this.windows.get(key);
    if (!existing || existing.expiresAt <= now) {
      this.windows.set(key, { count: 1, expiresAt: now + windowMs });
      return { count: 1, ttlMs: windowMs };
    }
    existing.count += 1;
    return { count: existing.count, ttlMs: Math.max(1, existing.expiresAt - now) };
  }

  public async getWindowCount(key: string): Promise<number> {
    const existing = this.windows.get(key);
    if (!existing || existing.expiresAt <= Date.now()) {
      this.windows.delete(key);
      return 0;
    }
    return existing.count;
  }

  public async setFlag(key: string, value: string, ttlMs: number): Promise<void> {
    this.kv.set(`flag:${key}`, { value, expiresAt: Date.now() + ttlMs });
  }

  public async getFlag(key: string): Promise<string | null> {
    return this.get(`flag:${key}`);
  }

  public async ping(): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
    return { ok: true, latencyMs: 0, detail: 'in-memory' };
  }

  public async close(): Promise<void> {
    this.kv.clear();
    this.locks.clear();
    this.windows.clear();
  }
}

export class RedisOperationalStore implements OperationalStore {
  public readonly isInMemory = false;
  private readonly client: Redis;

  constructor(redisUrl: string) {
    this.client = new Redis(redisUrl, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
      lazyConnect: true,
      connectTimeout: 5000,
    });
  }

  public async connect(): Promise<void> {
    if (this.client.status === 'wait') {
      await this.client.connect();
    }
  }

  public async acquire(key: string, ttlMs: number): Promise<string | null> {
    const token = crypto.randomUUID();
    const result = await this.client.set(key, token, 'PX', ttlMs, 'NX');
    return result === 'OK' ? token : null;
  }

  public async release(key: string, token: string): Promise<boolean> {
    const result = await this.client.eval(RELEASE_LOCK_LUA, 1, key, token);
    return Number(result) === 1;
  }

  public async acquireLock(key: string, ttlMs: number): Promise<LockHandle | null> {
    const token = await this.acquire(key, ttlMs);
    if (!token) return null;
    return {
      key,
      token,
      release: () => this.release(key, token),
    };
  }

  public async withLock<T>(
    key: string,
    ttlMs: number,
    fn: () => Promise<T>,
    options?: { waitTimeoutMs?: number; retryDelayMs?: number },
  ): Promise<T> {
    return runWithLock(this, key, ttlMs, fn, options);
  }

  public async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  public async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (ttlSeconds !== undefined) {
      await this.client.set(key, value, 'EX', ttlSeconds);
    } else {
      await this.client.set(key, value);
    }
  }

  public async setNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    const res = await this.client.set(key, value, 'EX', ttlSeconds, 'NX');
    return res === 'OK';
  }

  public async del(key: string): Promise<void> {
    await this.client.del(key);
  }

  public async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  }

  public async setJson<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    await this.set(key, JSON.stringify(value), ttlSeconds);
  }

  public async incrementWindow(
    key: string,
    windowMs: number,
  ): Promise<{ count: number; ttlMs: number }> {
    const res = (await this.client.eval(INCREMENT_WINDOW_LUA, 1, key, String(windowMs))) as [
      number,
      number,
    ];
    return { count: Number(res[0]), ttlMs: Math.max(1, Number(res[1])) };
  }

  public async getWindowCount(key: string): Promise<number> {
    const raw = await this.client.get(key);
    return raw ? Number(raw) : 0;
  }

  public async setFlag(key: string, value: string, ttlMs: number): Promise<void> {
    await this.client.set(`flag:${key}`, value, 'PX', ttlMs);
  }

  public async getFlag(key: string): Promise<string | null> {
    return this.client.get(`flag:${key}`);
  }

  public async ping(): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
    const start = performance.now();
    try {
      const pong = await this.client.ping();
      return {
        ok: pong === 'PONG',
        latencyMs: Math.round((performance.now() - start) * 100) / 100,
        detail: 'redis',
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.round((performance.now() - start) * 100) / 100,
        detail: err instanceof Error ? err.message : 'Redis ping failed',
      };
    }
  }

  public async close(): Promise<void> {
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }
}

async function runWithLock<T>(
  store: OperationalStore,
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
  options?: { waitTimeoutMs?: number; retryDelayMs?: number },
): Promise<T> {
  const waitTimeoutMs = options?.waitTimeoutMs ?? 5000;
  const retryDelayMs = options?.retryDelayMs ?? 30;
  const deadline = Date.now() + waitTimeoutMs;

  let handle: LockHandle | null = null;
  while (!handle) {
    handle = await store.acquireLock(key, ttlMs);
    if (handle) break;
    if (Date.now() >= deadline) {
      throw new LockAcquisitionTimeoutError(key, waitTimeoutMs);
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }

  try {
    return await fn();
  } finally {
    await handle.release();
  }
}

export async function createOperationalStore(env: EnvConfig): Promise<OperationalStore> {
  if (env.REDIS_URL.startsWith('memory://')) {
    return new InMemoryOperationalStore();
  }

  const store = new RedisOperationalStore(env.REDIS_URL);
  try {
    await store.connect();
    await store.ping();
    return store;
  } catch (err) {
    await store.close();
    if (env.ALLOW_INMEMORY_REDIS_FALLBACK && env.NODE_ENV !== 'production') {
      return new InMemoryOperationalStore();
    }
    throw err;
  }
}
