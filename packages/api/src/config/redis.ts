import IORedis from 'ioredis';
import { env } from './env';
import { logger } from '../utils/logger';

/** TLS follows the URL scheme unless REDIS_TLS forces it on or off. */
export function shouldUseTls(url: string, mode: 'auto' | 'true' | 'false'): boolean {
  if (mode === 'true') return true;
  if (mode === 'false') return false;
  return url.startsWith('rediss://');
}

function redisRetryStrategy(times: number): number {
  const base = Math.min(3000, 150 * Math.pow(2, Math.min(times, 5)));
  const jitter = Math.floor(Math.random() * 150);
  return base + jitter;
}

function attachRedisListeners(connection: IORedis, role: 'worker' | 'queue', tls: boolean): void {
  connection.on('connect', () => {
    logger.info(
      tls ? `✅ Redis connected (${role}, TLS)` : `✅ Redis connected (${role}, local, no TLS)`,
    );
  });

  connection.on('reconnecting', (delayMs: number) => {
    logger.warn('Redis reconnecting', { role, delayMs });
  });

  connection.on('close', () => {
    logger.warn('Redis connection closed', { role });
  });

  connection.on('error', (err) => {
    logger.error('Redis connection error', { role, error: err.message });
  });
}

/**
 * Creates an IORedis connection for BullMQ workers.
 * Workers require `maxRetriesPerRequest: null` for blocking commands and Lua scripts.
 */
export function createRedisConnection(): IORedis {
  const tls = shouldUseTls(env.UPSTASH_REDIS_URL, env.REDIS_TLS);
  const connection = new IORedis(env.UPSTASH_REDIS_URL, {
    maxRetriesPerRequest: null, // Required by BullMQ workers
    enableReadyCheck: false, // Upstash doesn't support CLUSTER INFO
    retryStrategy: redisRetryStrategy,
    ...(tls ? { tls: {} } : {}),
  });

  attachRedisListeners(connection, 'worker', tls);
  return connection;
}

/**
 * Creates a fast-failing IORedis connection for BullMQ Queue producers.
 * Disabling offline queuing ensures HTTP requests fail/degrade quickly if Redis drops.
 */
export function createQueueConnection(): IORedis {
  const tls = shouldUseTls(env.UPSTASH_REDIS_URL, env.REDIS_TLS);
  const connection = new IORedis(env.UPSTASH_REDIS_URL, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: false,
    enableOfflineQueue: false,
    retryStrategy: redisRetryStrategy,
    ...(tls ? { tls: {} } : {}),
  });

  attachRedisListeners(connection, 'queue', tls);
  return connection;
}

let sharedConnection: IORedis | null = null;
let sharedQueueConnection: IORedis | null = null;

export function getRedisConnection(): IORedis {
  if (!sharedConnection) {
    sharedConnection = createRedisConnection();
  }
  return sharedConnection;
}

export function getQueueConnection(): IORedis {
  if (!sharedQueueConnection) {
    sharedQueueConnection = createQueueConnection();
  }
  return sharedQueueConnection;
}

export async function waitForRedisReady(connection: IORedis, timeoutMs = 5000): Promise<boolean> {
  if (connection.status === 'ready') return true;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connection.off('ready', onReady);
      resolve(ready);
    };
    const onReady = () => finish(true);
    const timer = setTimeout(() => finish(connection.status === 'ready'), timeoutMs);
    connection.once('ready', onReady);
  });
}

export async function disconnectRedis(): Promise<void> {
  const toClose: Array<Promise<unknown>> = [];
  if (sharedQueueConnection) {
    const conn = sharedQueueConnection;
    sharedQueueConnection = null;
    toClose.push(conn.quit().catch(() => conn.disconnect()));
  }
  if (sharedConnection) {
    const conn = sharedConnection;
    sharedConnection = null;
    toClose.push(conn.quit().catch(() => conn.disconnect()));
  }
  if (toClose.length > 0) {
    await Promise.allSettled(toClose);
    logger.info('Redis disconnected gracefully');
  }
}
