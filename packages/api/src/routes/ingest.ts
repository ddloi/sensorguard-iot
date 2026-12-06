import { createHash, timingSafeEqual } from 'node:crypto';
import { FastifyInstance } from 'fastify';
import { ingestSchema, type IngestPayload } from '../domain/telemetry';
import { needsThresholdCheck } from '../domain/threshold';
import { SensorData, Device, Threshold, Alert, type IThreshold } from '../models';
import { getQueues } from '../queues';
import { env } from '../config/env';
import { datadogMetrics } from '../config/datadog';
import { wsManager } from '../utils/websocket';
import { logger } from '../utils/logger';
import { RateLimiter } from '../utils/rate-limit';

interface DeviceContext {
  location: string;
  type: string;
  status: string;
  hasActiveWarning: boolean;
  cachedAt: number;
}
interface CachedThresholds {
  rules: IThreshold[];
  cachedAt: number;
}
const MAX_CACHE_ENTRIES = 2000;
const deviceContextCache = new Map<string, DeviceContext>();
const thresholdCache = new Map<string, CachedThresholds>();
const lastSeenThrottleCache = new Map<string, number>();
// Device status changes during an incident, so it is refreshed often.
const DEVICE_CONTEXT_TTL_MS = 5_000;
// Threshold edits take effect on the ingest filter within this window.
const THRESHOLD_CACHE_TTL_MS = 30_000;
const LAST_SEEN_THROTTLE_MS = 15_000; // Throttle lastSeen updates to once every 15s per device

export type IngestResult =
  | { status: 'ok'; deviceId: string; readingsCount: number; timestamp: string; queued: boolean }
  | { status: 'not_found'; deviceId: string };

const SHA256_PREFIX = 'sha256:';
const SHA256_HEX_RE = /^sha256:[0-9a-f]{64}$/i;

function digestKey(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function toExpectedDigest(expected: string): Buffer {
  if (SHA256_HEX_RE.test(expected)) {
    return Buffer.from(expected.slice(SHA256_PREFIX.length), 'hex');
  }
  return digestKey(expected);
}

/**
 * Constant-time comparison of the x-device-key header against configured device keys.
 * Hashes inputs with SHA-256 so buffer lengths always match (avoiding length side-channels)
 * and evaluates every active/previous key to support zero-downtime key rotation.
 */
export function isDeviceKeyValid(
  expected: string | ReadonlyArray<string | undefined> | undefined,
  provided: unknown,
): boolean {
  const candidates = (Array.isArray(expected) ? expected : [expected]).filter(
    (key): key is string => typeof key === 'string' && key.length > 0,
  );
  if (candidates.length === 0) return true;
  if (typeof provided !== 'string' || provided.length === 0) return false;

  const providedDigest = digestKey(provided);
  let matched = false;
  for (const candidate of candidates) {
    const candidateDigest = toExpectedDigest(candidate);
    if (timingSafeEqual(candidateDigest, providedDigest)) {
      matched = true;
    }
  }
  return matched;
}

function getConfiguredDeviceKeys(): string[] {
  return [env.DEVICE_API_KEY, env.DEVICE_API_KEY_PREVIOUS].filter(
    (key): key is string => typeof key === 'string' && key.length > 0,
  );
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

export async function ingestRoutes(fastify: FastifyInstance) {
  const configuredKeys = getConfiguredDeviceKeys();
  if (configuredKeys.length === 0) {
    logger.warn('DEVICE_API_KEY is not set: POST /api/ingest accepts any caller (local demo only)');
  }

  const windowMs = env.INGEST_RATE_LIMIT_WINDOW_MS ?? 60_000;
  const ipLimiter = new RateLimiter({
    windowMs,
    maxRequests: env.INGEST_RATE_LIMIT_MAX ?? 600,
    maxEntries: 5000,
  });
  const deviceLimiter = new RateLimiter({
    windowMs,
    maxRequests: env.INGEST_DEVICE_RATE_LIMIT_MAX ?? 120,
    maxEntries: 5000,
  });

  fastify.post('/api/ingest', async (request, reply) => {
    const ipLimit = ipLimiter.consume(`ip:${request.ip}`);
    if (!ipLimit.allowed) {
      datadogMetrics.increment('sensor.ingest.rate_limited', 1, ['scope:ip']);
      return reply
        .status(429)
        .header('Retry-After', String(ipLimit.retryAfterSeconds))
        .header('X-RateLimit-Limit', String(ipLimit.limit))
        .header('X-RateLimit-Remaining', '0')
        .send({ error: 'Rate limit exceeded' });
    }

    if (!isDeviceKeyValid(getConfiguredDeviceKeys(), request.headers['x-device-key'])) {
      return reply.status(401).send({ error: 'Missing or invalid device key' });
    }

    const parseResult = ingestSchema.safeParse(request.body);
    if (!parseResult.success) {
      return reply.status(400).send({
        error: 'Invalid payload',
        details: parseResult.error.issues,
      });
    }

    const deviceLimit = deviceLimiter.consume(`device:${parseResult.data.deviceId}`);
    if (!deviceLimit.allowed) {
      datadogMetrics.increment('sensor.ingest.rate_limited', 1, [
        'scope:device',
        `device:${parseResult.data.deviceId}`,
      ]);
      return reply
        .status(429)
        .header('Retry-After', String(deviceLimit.retryAfterSeconds))
        .header('X-RateLimit-Limit', String(deviceLimit.limit))
        .header('X-RateLimit-Remaining', '0')
        .send({ error: 'Device rate limit exceeded' });
    }

    try {
      const result = await ingestTelemetry(parseResult.data);
      if (result.status === 'not_found') {
        return reply.status(404).send({ error: 'Device ' + result.deviceId + ' not found' });
      }
      return reply
        .status(200)
        .header('X-RateLimit-Limit', String(deviceLimit.limit))
        .header('X-RateLimit-Remaining', String(deviceLimit.remaining))
        .send(result);
    } catch (error) {
      logger.error('Ingest failed', {
        deviceId: parseResult.data.deviceId,
        error: error instanceof Error ? error.message : String(error),
      });
      return reply.status(500).send({ error: 'Ingest failed' });
    }
  });
}

/** Store, broadcast and (when needed) queue one validated batch. Shared by ingest and demo. */
export async function ingestTelemetry(payload: IngestPayload): Promise<IngestResult> {
  const { deviceId, readings } = payload;
  const now = new Date();
  const device = await getDeviceContext(deviceId);
  if (!device) return { status: 'not_found', deviceId };

  await persistReadings(payload, { location: device.location, timestamp: now });
  const queued = await dispatchReadings(payload, device, now);
  datadogMetrics.increment('sensor.ingest.count', readings.length, [`device:${deviceId}`]);

  return {
    status: 'ok',
    deviceId,
    readingsCount: readings.length,
    timestamp: now.toISOString(),
    queued,
  };
}

async function getDeviceContext(deviceId: string): Promise<DeviceContext | undefined> {
  const cached = deviceContextCache.get(deviceId);
  if (cached && Date.now() - cached.cachedAt <= DEVICE_CONTEXT_TTL_MS) return cached;

  const [device, activeWarning] = await Promise.all([
    Device.findById(deviceId).lean(),
    Alert.exists({ deviceId, status: 'active', severity: 'warning' }),
  ]);
  if (!device) return undefined;
  const context: DeviceContext = {
    location: device.location,
    type: device.type,
    status: device.status,
    hasActiveWarning: Boolean(activeWarning),
    cachedAt: Date.now(),
  };
  setBounded(deviceContextCache, deviceId, context);
  return context;
}

async function getThresholds(deviceId: string, deviceType: string): Promise<IThreshold[]> {
  const cached = thresholdCache.get(deviceId);
  if (cached && Date.now() - cached.cachedAt <= THRESHOLD_CACHE_TTL_MS) return cached.rules;
  const rules = await Threshold.find({
    $or: [{ deviceId }, { deviceId: '*', deviceType }],
    enabled: true,
  }).lean<IThreshold[]>();
  setBounded(thresholdCache, deviceId, { rules, cachedAt: Date.now() });
  return rules;
}

async function persistReadings(
  payload: IngestPayload,
  context: { location: string; timestamp: Date },
) {
  const { deviceId, readings } = payload;
  const { location: deviceLocation, timestamp: now } = context;
  const documents = readings.map((reading) => ({
    timestamp: now,
    metadata: {
      deviceId,
      sensorType: reading.sensorType,
      location: deviceLocation,
      unit: reading.unit,
    },
    value: reading.value,
    quality: reading.quality,
  }));

  await SensorData.insertMany(documents, { ordered: false });

  const lastSeenTime = lastSeenThrottleCache.get(deviceId) || 0;
  if (Date.now() - lastSeenTime > LAST_SEEN_THROTTLE_MS) {
    setBounded(lastSeenThrottleCache, deviceId, Date.now());
    Device.updateOne({ _id: deviceId }, { $set: { lastSeen: now } }).catch((err) => {
      logger.warn('Failed to update device lastSeen', { deviceId, error: err.message });
    });
  }
}

/** Returns true when a threshold job was queued. */
async function dispatchReadings(
  payload: IngestPayload,
  device: DeviceContext,
  now: Date,
): Promise<boolean> {
  const { deviceId, readings } = payload;
  for (const reading of readings) {
    datadogMetrics.gauge('sensor.reading.value', reading.value, [
      `device:${deviceId}`,
      `sensor_type:${reading.sensorType}`,
      `location:${device.location}`,
    ]);
  }

  wsManager.broadcast('telemetry', {
    deviceId,
    readings,
    timestamp: now.toISOString(),
  });

  const thresholds = await getThresholds(deviceId, device.type);
  const needed = needsThresholdCheck(readings, {
    deviceId,
    deviceType: device.type,
    deviceStatus: device.status,
    hasActiveWarning: device.hasActiveWarning,
    thresholds,
  });
  if (!needed) return false;

  // The worker may change device status; refresh it on the next batch.
  deviceContextCache.delete(deviceId);

  const { thresholdQueue } = getQueues();
  await thresholdQueue.add(
    `check-${deviceId}`,
    {
      deviceId,
      readings: readings.map((r) => ({
        ...r,
        timestamp: now.toISOString(),
        location: device.location,
      })),
    },
    {
      removeOnComplete: 100, // Keep last 100 completed jobs
      removeOnFail: 50,
    },
  );
  return true;
}
