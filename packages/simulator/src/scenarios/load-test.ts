import { randomUUID } from 'node:crypto';
import { DEVICES, type DeviceDefinition, type SensorDefinition } from '../devices';
import { ingestHeaders, simulatorConfig } from '../config';

export interface LoadTestOptions {
  apiUrl: string;
  devices: number;
  rounds: number;
  concurrency: number;
  intervalMs: number;
  faultRate: number;
  timeoutMs: number;
}

export interface LatencyStats {
  count: number;
  minMs: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[index].toFixed(2));
}

export function computeLatencyStats(samples: number[]): LatencyStats {
  if (samples.length === 0) {
    return { count: 0, minMs: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    avgMs: Number((sum / sorted.length).toFixed(2)),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

function parseNumberArg(argv: string[], name: string, fallback: number): number {
  const prefix = `--${name}=`;
  const match = argv.find((arg) => arg.startsWith(prefix));
  if (!match) return fallback;
  const parsed = Number(match.slice(prefix.length));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function parseLoadTestOptions(argv: string[]): LoadTestOptions {
  return {
    apiUrl: simulatorConfig.apiUrl,
    devices: Math.max(
      1,
      Math.floor(parseNumberArg(argv, 'devices', Number(process.env.LOAD_DEVICES || 20))),
    ),
    rounds: Math.max(
      1,
      Math.floor(parseNumberArg(argv, 'rounds', Number(process.env.LOAD_ROUNDS || 10))),
    ),
    concurrency: Math.max(
      1,
      Math.floor(parseNumberArg(argv, 'concurrency', Number(process.env.LOAD_CONCURRENCY || 10))),
    ),
    intervalMs: Math.max(
      0,
      Math.floor(parseNumberArg(argv, 'interval-ms', Number(process.env.LOAD_INTERVAL_MS || 100))),
    ),
    faultRate: Math.min(
      1,
      Math.max(0, parseNumberArg(argv, 'fault-rate', Number(process.env.LOAD_FAULT_RATE || 0.05))),
    ),
    timeoutMs: Math.max(
      1000,
      Math.floor(parseNumberArg(argv, 'timeout-ms', Number(process.env.LOAD_TIMEOUT_MS || 10_000))),
    ),
  };
}

function generateReadingValue(sensor: SensorDefinition, triggerFault: boolean): number {
  if (triggerFault && sensor.type === 'temperature') {
    return Number((sensor.normalMax + 20).toFixed(2));
  }
  const midpoint = (sensor.normalMin + sensor.normalMax) / 2;
  const spread = (sensor.normalMax - sensor.normalMin) * 0.25;
  const value = midpoint + (Math.random() - 0.5) * spread;
  return Math.max(sensor.absoluteMin, Math.min(sensor.absoluteMax, Number(value.toFixed(2))));
}

async function sendBatch(
  device: DeviceDefinition,
  options: LoadTestOptions,
): Promise<{ status: number; durationMs: number; readingsCount: number; queued: boolean }> {
  const triggerFault = Math.random() < options.faultRate;
  const readings = device.sensors.map((sensor) => ({
    sensorType: sensor.type,
    value: generateReadingValue(sensor, triggerFault),
    unit: sensor.unit,
    quality: 'good' as const,
  }));

  const startedAt = performance.now();
  try {
    const response = await fetch(`${options.apiUrl}/api/ingest`, {
      method: 'POST',
      signal: AbortSignal.timeout(options.timeoutMs),
      headers: {
        ...ingestHeaders(),
        'x-idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        deviceId: device.id,
        readings,
      }),
    });
    const durationMs = performance.now() - startedAt;
    let queued = false;
    if (response.ok) {
      const payload = (await response.json()) as { queued?: boolean };
      queued = Boolean(payload.queued);
    }
    return { status: response.status, durationMs, readingsCount: readings.length, queued };
  } catch {
    return {
      status: 0,
      durationMs: performance.now() - startedAt,
      readingsCount: readings.length,
      queued: false,
    };
  }
}

async function runPool<T>(tasks: Array<() => Promise<T>>, concurrency: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let cursor = 0;

  async function worker() {
    while (cursor < tasks.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await tasks[index]();
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()));
  return results;
}

export async function runLoadTest(options: LoadTestOptions) {
  console.log('═══════════════════════════════════════════════════════════');
  console.log('  ⚡ SensorGuard Ingestion Load Test');
  console.log(`  API: ${options.apiUrl}`);
  console.log(
    `  Virtual streams: ${options.devices} | Rounds: ${options.rounds} | Concurrency: ${options.concurrency}`,
  );
  console.log('═══════════════════════════════════════════════════════════');

  const healthRes = await fetch(`${options.apiUrl}/health`, {
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  if (!healthRes.ok) {
    throw new Error(`API health check returned HTTP ${healthRes.status}`);
  }

  const durations: number[] = [];
  const statusCounts: Record<string, number> = {};
  let totalReadings = 0;
  let queuedCount = 0;

  const startedAt = performance.now();
  for (let round = 0; round < options.rounds; round++) {
    const roundTasks = Array.from({ length: options.devices }, (_, idx) => {
      const device = DEVICES[idx % DEVICES.length];
      return () => sendBatch(device, options);
    });
    const roundResults = await runPool(roundTasks, options.concurrency);
    for (const item of roundResults) {
      durations.push(item.durationMs);
      const key = item.status === 0 ? 'network_error' : String(item.status);
      statusCounts[key] = (statusCounts[key] ?? 0) + 1;
      if (item.status === 200) {
        totalReadings += item.readingsCount;
        if (item.queued) queuedCount += 1;
      }
    }
    if (options.intervalMs > 0 && round < options.rounds - 1) {
      await new Promise((resolve) => setTimeout(resolve, options.intervalMs));
    }
  }

  const totalElapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
  const stats = computeLatencyStats(durations);
  const summary = {
    totalRequests: durations.length,
    totalReadings,
    queuedThresholdJobs: queuedCount,
    elapsedSeconds: Number(totalElapsedSec.toFixed(2)),
    throughputRps: Number((durations.length / totalElapsedSec).toFixed(2)),
    readingsPerSec: Number((totalReadings / totalElapsedSec).toFixed(2)),
    statusCounts,
    latency: stats,
  };

  console.log(JSON.stringify(summary, null, 2));
  return summary;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(
      'Usage: npm run scenario:load -- [--devices=20] [--rounds=10] [--concurrency=10] [--interval-ms=100] [--fault-rate=0.05] [--timeout-ms=10000]',
    );
    process.exit(0);
  }
  const options = parseLoadTestOptions(argv);
  runLoadTest(options).catch((error) => {
    console.error('❌ Load test failed:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
