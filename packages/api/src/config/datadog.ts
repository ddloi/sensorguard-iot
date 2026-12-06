import os from 'node:os';
import StatsD from 'hot-shots';
import tracer from 'dd-trace';
import { env } from './env';
import { logger } from '../utils/logger';

const HOSTNAME = process.env.DD_HOSTNAME || os.hostname() || 'sensorguard-core';

const statsd = new StatsD({
  host: process.env.DD_AGENT_HOST || 'localhost',
  port: 8125,
  prefix: 'sensorguard.',
  globalTags: [`env:${env.DD_ENV}`, `service:${env.DD_SERVICE}`],
  errorHandler: () => {
    // Non-fatal, fallback to HTTP API handles delivery
  },
});

interface MetricBufferItem {
  metric: string;
  type: 1 | 3;
  value: number;
  tags: string[];
  timestamp: number;
}

const METRICS_FLUSH_INTERVAL_MS = 5000;
const MAX_METRIC_BUFFER = 2000;
const metricBuffer: MetricBufferItem[] = [];
const LOGS_ENDPOINT = `https://http-intake.logs.${env.DD_SITE}/api/v2/logs`;
const METRICS_ENDPOINT = `https://api.${env.DD_SITE}/api/v2/series`;

function normalizeTags(tags: string[]): string[] {
  return tags
    .map((tag) => tag.trim().toLowerCase().replace(/\s+/g, '_'))
    .filter((tag) => tag.length > 0);
}

export async function flushMetrics() {
  if (!env.DD_API_KEY || metricBuffer.length === 0) return;

  const toFlush = metricBuffer.splice(0, metricBuffer.length);
  const series = toFlush.map((item) => ({
    metric: item.metric.startsWith('sensorguard.') ? item.metric : `sensorguard.${item.metric}`,
    type: item.type,
    points: [{ timestamp: item.timestamp, value: item.value }],
    resources: [{ type: 'host', name: HOSTNAME }],
    tags: [`env:${env.DD_ENV}`, `service:${env.DD_SERVICE}`, ...item.tags],
  }));

  try {
    const res = await fetch(METRICS_ENDPOINT, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: {
        'Content-Type': 'application/json',
        'DD-API-KEY': env.DD_API_KEY,
      },
      body: JSON.stringify({ series }),
    });

    if (!res.ok) {
      const errText = await res.text();
      logger.warn('Datadog HTTP metrics flush warning', { status: res.status, errText });
    }
  } catch {
    // Silent fail in case of offline network
  }
}

// Flush every 5 seconds; unref so CLI tools/tests do not hang on exit.
const flushTimer = setInterval(() => {
  void flushMetrics();
}, METRICS_FLUSH_INTERVAL_MS);
flushTimer.unref();

function bufferMetric(metric: string, sample: Pick<MetricBufferItem, 'type' | 'value' | 'tags'>) {
  if (!env.DD_API_KEY) return;
  if (metricBuffer.length >= MAX_METRIC_BUFFER) {
    metricBuffer.shift();
  }
  metricBuffer.push({ metric, ...sample, timestamp: Math.floor(Date.now() / 1000) });
}

export const datadogMetrics = {
  increment(metric: string, value: number = 1, tags: string[] = []) {
    const normalizedTags = normalizeTags(tags);
    statsd.increment(metric, value, normalizedTags);
    bufferMetric(metric, { type: 1, value, tags: normalizedTags });
  },

  gauge(metric: string, value: number, tags: string[] = []) {
    const normalizedTags = normalizeTags(tags);
    statsd.gauge(metric, value, normalizedTags);
    bufferMetric(metric, { type: 3, value, tags: normalizedTags });
  },

  histogram(metric: string, value: number, tags: string[] = []) {
    const normalizedTags = normalizeTags(tags);
    statsd.histogram(metric, value, normalizedTags);
    bufferMetric(metric, { type: 3, value, tags: normalizedTags });
  },
};

export async function sendDatadogLog(
  level: 'info' | 'warn' | 'error',
  message: string,
  attributes: Record<string, unknown> = {},
) {
  if (!env.DD_API_KEY) return;

  const entry: Record<string, unknown> = {
    ddsource: 'nodejs',
    ddtags: `env:${env.DD_ENV},service:${env.DD_SERVICE}`,
    hostname: HOSTNAME,
    message,
    service: env.DD_SERVICE,
    status: level,
    ...attributes,
  };

  try {
    const span = tracer.scope().active();
    if (span) {
      tracer.inject(span, 'log', entry);
    }
  } catch {
    // Non-fatal when tracer is uninitialized or disabled
  }

  try {
    await fetch(LOGS_ENDPOINT, {
      method: 'POST',
      signal: AbortSignal.timeout(3000),
      headers: {
        'Content-Type': 'application/json',
        'DD-API-KEY': env.DD_API_KEY,
      },
      body: JSON.stringify([entry]),
    });
  } catch {
    // Non-fatal
  }
}

export function startTimer(): (metric: string, tags?: Record<string, string>) => void {
  const start = Date.now();
  return (metric: string, tags?: Record<string, string>) => {
    const duration = Date.now() - start;
    const tagArray = tags ? Object.entries(tags).map(([k, v]) => `${k}:${v}`) : [];
    datadogMetrics.histogram(metric, duration, tagArray);
  };
}
