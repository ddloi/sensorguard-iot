import { randomUUID } from 'node:crypto';
import Fastify, { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  env: {
    DEVICE_API_KEY: 'perf-test-device-key-0123456789',
    DEVICE_API_KEY_PREVIOUS: undefined as string | undefined,
    INGEST_RATE_LIMIT_WINDOW_MS: 60_000,
    INGEST_RATE_LIMIT_MAX: 5000,
    INGEST_DEVICE_RATE_LIMIT_MAX: 1000,
  },
  queuedTimestamps: [] as number[],
  queueLagsMs: [] as number[],
}));

vi.mock('../../src/config/env', () => ({ env: mocks.env }));
vi.mock('../../src/config/datadog', () => ({
  datadogMetrics: { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() },
}));
vi.mock('../../src/utils/logger', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../src/utils/websocket', () => ({
  wsManager: { broadcast: vi.fn() },
}));
vi.mock('../../src/queues', () => ({
  getQueues: () => ({
    thresholdQueue: {
      add: vi.fn(async () => {
        const enqueuedAt = performance.now();
        mocks.queuedTimestamps.push(enqueuedAt);
        // Measure dispatch-to-next-microtask/event-loop queue handoff lag
        queueMicrotask(() => {
          mocks.queueLagsMs.push(Math.max(0, performance.now() - enqueuedAt));
        });
        return { id: 'perf-job' };
      }),
    },
  }),
}));
vi.mock('../../src/models', () => ({
  Device: {
    findById: (id: string) => ({
      lean: async () => ({ _id: id, type: 'motor', location: 'line-a', status: 'online' }),
    }),
    updateOne: async () => ({ modifiedCount: 1 }),
  },
  Alert: { exists: async () => null },
  Threshold: {
    find: () => ({
      lean: async () => [
        {
          deviceId: '*',
          deviceType: 'motor',
          sensorType: 'temperature',
          warning: { min: null, max: 80 },
          critical: { min: null, max: 85 },
        },
      ],
    }),
  },
  SensorData: { insertMany: async () => [] },
}));

import { ingestRoutes } from '../../src/routes/ingest';

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

describe('Ingestion HTTP load & queue dispatch lag (isolated loopback)', () => {
  let app: FastifyInstance;
  let baseUrl: string;

  beforeAll(async () => {
    app = Fastify({ logger: false, bodyLimit: 128 * 1024 });
    await app.register(ingestRoutes);
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  });

  afterAll(async () => {
    await app.close();
  });

  it('handles 20 concurrent devices x 10 rounds within p95 latency and low queue lag', async () => {
    const devices = Array.from(
      { length: 20 },
      (_, i) => `PERF-MOTOR-${String(i + 1).padStart(3, '0')}`,
    );
    const rounds = 10;
    const latenciesMs: number[] = [];

    for (let round = 0; round < rounds; round++) {
      const batch = devices.map(async (deviceId, idx) => {
        // Trigger threshold queuing on 10% of batches to exercise BullMQ handoff lag
        const temp = idx % 10 === 0 ? 92.4 : 62.5;
        const t0 = performance.now();
        const res = await fetch(`${baseUrl}/api/ingest`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-device-key': mocks.env.DEVICE_API_KEY,
            'x-idempotency-key': randomUUID(),
          },
          body: JSON.stringify({
            deviceId,
            readings: [
              { sensorType: 'temperature', value: temp, unit: 'celsius' },
              { sensorType: 'vibration', value: 2.1, unit: 'mm/s' },
              { sensorType: 'rpm', value: 1450, unit: 'rpm' },
            ],
          }),
        });
        latenciesMs.push(performance.now() - t0);
        expect(res.status).toBe(200);
      });
      await Promise.all(batch);
    }

    await new Promise((resolve) => setTimeout(resolve, 10));

    const p50 = percentile(latenciesMs, 50);
    const p95 = percentile(latenciesMs, 95);
    const p99 = percentile(latenciesMs, 99);
    const queueLagP95 = percentile(mocks.queueLagsMs, 95);

    console.info(
      `[perf] ingest batches=${latenciesMs.length} p50=${p50}ms p95=${p95}ms p99=${p99}ms queued=${mocks.queuedTimestamps.length} queueLagP95=${queueLagP95}ms`,
    );

    expect(latenciesMs).toHaveLength(200);
    expect(mocks.queuedTimestamps.length).toBe(20);
    expect(p95).toBeLessThan(250);
    expect(queueLagP95).toBeLessThan(25);
  });
});
