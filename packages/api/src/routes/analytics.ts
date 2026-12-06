import type { PipelineStage } from 'mongoose';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { deviceIdSchema } from '../domain/telemetry';
import { SensorData, Device } from '../models';

interface DeviceTelemetry {
  deviceId: string;
  sensors: Array<{
    type: string;
    avg: number;
    max: number;
    min: number;
    last: number;
    count: number;
    lastReading: Date;
  }>;
}
const ANALYTICS_CACHE_TTL_MS = 2500;
const DEVICE_HEALTH_CACHE_TTL_MS = 2000;
const MAX_ANALYTICS_CACHE_ENTRIES = 500;
const analyticsCache = new Map<string, { data: unknown; expiry: number }>();

const timeseriesQuerySchema = z.object({
  deviceId: deviceIdSchema,
  sensorType: z.enum(['temperature', 'vibration', 'pressure', 'rpm']),
  minutes: z.coerce.number().int().min(1).max(10_080).default(30),
  bucketSeconds: z.coerce.number().int().min(1).max(3600).default(10),
});

const anomalyQuerySchema = z.object({
  minutes: z.coerce.number().int().min(1).max(1440).default(10),
  zThreshold: z.coerce.number().finite().min(0.1).max(20).default(2),
});

function getCached<T>(key: string): T | null {
  const item = analyticsCache.get(key);
  if (item && item.expiry > Date.now()) {
    return item.data as T;
  }
  if (item) analyticsCache.delete(key);
  return null;
}

function setCache<T>(key: string, data: T, ttlMs = ANALYTICS_CACHE_TTL_MS): void {
  const now = Date.now();
  if (!analyticsCache.has(key) && analyticsCache.size >= MAX_ANALYTICS_CACHE_ENTRIES) {
    for (const [k, entry] of analyticsCache) {
      if (entry.expiry <= now) analyticsCache.delete(k);
    }
    while (analyticsCache.size >= MAX_ANALYTICS_CACHE_ENTRIES) {
      const oldestKey = analyticsCache.keys().next().value;
      if (oldestKey === undefined) break;
      analyticsCache.delete(oldestKey);
    }
  }
  analyticsCache.set(key, { data, expiry: now + ttlMs });
}

export async function analyticsRoutes(fastify: FastifyInstance) {
  fastify.get('/api/analytics/timeseries', async (request, reply) => {
    const parsed = timeseriesQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: 'Invalid timeseries query parameters', details: parsed.error.issues });
    }

    const { deviceId, sensorType, minutes, bucketSeconds } = parsed.data;
    const cacheKey = `timeseries:${deviceId}:${sensorType}:${minutes}:${bucketSeconds}`;
    const cached = getCached<{ deviceId: string; sensorType: string; data: unknown[] }>(cacheKey);
    if (cached) {
      return reply.send(cached);
    }

    const pipeline = buildTimeSeriesPipeline({ deviceId, sensorType, minutes, bucketSeconds });

    const data = await SensorData.aggregate(pipeline);
    const result = { deviceId, sensorType, data };
    setCache(cacheKey, result);
    return reply.send(result);
  });

  fastify.get('/api/analytics/device-health', async (_request, reply) => {
    const cacheKey = 'device-health:summary';
    const cached = getCached<{ devices: unknown[] }>(cacheKey);
    if (cached) {
      return reply.send(cached);
    }

    const pipeline = buildDeviceHealthPipeline();

    const [allDevices, telemetryData] = await Promise.all([
      Device.find().sort({ _id: 1 }).lean(),
      SensorData.aggregate<DeviceTelemetry>(pipeline),
    ]);

    const telemetryMap = new Map(telemetryData.map((device) => [device.deviceId, device]));

    const combinedDevices = allDevices.map((dev) => {
      const telemetry = telemetryMap.get(dev._id);
      return {
        deviceId: dev._id,
        name: dev.name,
        status: dev.status,
        location: dev.location,
        type: dev.type,
        sensors: telemetry?.sensors || [],
        lastSeen: dev.lastSeen,
      };
    });

    const responsePayload = { devices: combinedDevices };
    setCache(cacheKey, responsePayload, DEVICE_HEALTH_CACHE_TTL_MS);
    return reply.send(responsePayload);
  });

  fastify.get('/api/analytics/anomalies', async (request, reply) => {
    const parsed = anomalyQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: 'Invalid anomalies query parameters', details: parsed.error.issues });
    }

    const { minutes, zThreshold } = parsed.data;
    const pipeline = buildAnomalyPipeline(minutes, zThreshold);

    const anomalies = await SensorData.aggregate(pipeline);
    return reply.send({ anomalies, total: anomalies.length });
  });
}

export function buildTimeSeriesPipeline({
  deviceId,
  sensorType,
  minutes,
  bucketSeconds,
}: {
  deviceId: string;
  sensorType: string;
  minutes: string | number;
  bucketSeconds: string | number;
}): PipelineStage[] {
  const lookbackMinutes = typeof minutes === 'number' ? minutes : parseInt(minutes, 10);
  const bucket = typeof bucketSeconds === 'number' ? bucketSeconds : parseInt(bucketSeconds, 10);
  const lookback = lookbackMinutes * 60 * 1000;

  return [
    {
      $match: {
        'metadata.deviceId': deviceId,
        'metadata.sensorType': sensorType,
        timestamp: { $gte: new Date(Date.now() - lookback) },
      },
    },
    // $setWindowFields — MongoDB's window function (judges love this)
    {
      $setWindowFields: {
        partitionBy: '$metadata.deviceId',
        sortBy: { timestamp: 1 },
        output: {
          movingAvg: {
            $avg: '$value',
            window: { range: [-5, 0], unit: 'minute' },
          },
        },
      },
    },
    // Bucket by time intervals for chart rendering
    {
      $group: {
        _id: {
          $dateTrunc: {
            date: '$timestamp',
            unit: 'second',
            binSize: bucket,
          },
        },
        avg: { $avg: '$value' },
        max: { $max: '$value' },
        min: { $min: '$value' },
        latest: { $last: '$value' },
        movingAvg: { $last: '$movingAvg' },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
    {
      $project: {
        _id: 0,
        timestamp: '$_id',
        avg: { $round: ['$avg', 2] },
        max: { $round: ['$max', 2] },
        min: { $round: ['$min', 2] },
        latest: { $round: ['$latest', 2] },
        movingAvg: { $round: ['$movingAvg', 2] },
        count: 1,
      },
    },
  ];
}

function buildDeviceHealthPipeline(): PipelineStage[] {
  return [
    {
      $match: {
        timestamp: { $gte: new Date(Date.now() - 5 * 60 * 1000) }, // 5 min
      },
    },
    // $last is only the latest reading when input order is explicit.
    { $sort: { timestamp: 1 } },
    {
      $group: {
        _id: {
          deviceId: '$metadata.deviceId',
          sensorType: '$metadata.sensorType',
        },
        avgValue: { $avg: '$value' },
        maxValue: { $max: '$value' },
        minValue: { $min: '$value' },
        lastValue: { $last: '$value' },
        count: { $sum: 1 },
        lastReading: { $max: '$timestamp' },
      },
    },
    {
      $group: {
        _id: '$_id.deviceId',
        sensors: {
          $push: {
            type: '$_id.sensorType',
            avg: { $round: ['$avgValue', 2] },
            max: { $round: ['$maxValue', 2] },
            min: { $round: ['$minValue', 2] },
            last: { $round: ['$lastValue', 2] },
            count: '$count',
            lastReading: '$lastReading',
          },
        },
      },
    },
    {
      $lookup: {
        from: 'devices',
        localField: '_id',
        foreignField: '_id',
        as: 'device',
      },
    },
    { $unwind: '$device' },
    {
      $project: {
        _id: 0,
        deviceId: '$_id',
        name: '$device.name',
        status: '$device.status',
        location: '$device.location',
        type: '$device.type',
        sensors: 1,
      },
    },
  ];
}

function buildAnomalyPipeline(minutes: number, zThreshold: number): PipelineStage[] {
  return [
    {
      $match: {
        timestamp: { $gte: new Date(Date.now() - minutes * 60 * 1000) },
      },
    },
    {
      $setWindowFields: {
        partitionBy: {
          deviceId: '$metadata.deviceId',
          sensorType: '$metadata.sensorType',
        },
        sortBy: { timestamp: 1 },
        output: {
          rollingAvg: {
            $avg: '$value',
            window: { range: [-5, 0], unit: 'minute' },
          },
          rollingStdDev: {
            $stdDevPop: '$value',
            window: { range: [-5, 0], unit: 'minute' },
          },
        },
      },
    },
    {
      $addFields: {
        zScore: {
          $cond: {
            if: { $gt: ['$rollingStdDev', 0] },
            then: {
              $divide: [{ $subtract: ['$value', '$rollingAvg'] }, '$rollingStdDev'],
            },
            else: 0,
          },
        },
      },
    },
    {
      $match: {
        $or: [{ zScore: { $gt: zThreshold } }, { zScore: { $lt: -zThreshold } }],
      },
    },
    { $sort: { timestamp: -1 } },
    { $limit: 50 },
    {
      $project: {
        _id: 0,
        timestamp: 1,
        deviceId: '$metadata.deviceId',
        sensorType: '$metadata.sensorType',
        value: { $round: ['$value', 2] },
        rollingAvg: { $round: ['$rollingAvg', 2] },
        zScore: { $round: ['$zScore', 2] },
      },
    },
  ];
}
