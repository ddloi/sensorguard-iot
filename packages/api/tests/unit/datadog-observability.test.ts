import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  activeSpan: null as Record<string, unknown> | null,
  inject: vi.fn((_span: unknown, _format: string, carrier: Record<string, unknown>) => {
    carrier.dd = {
      trace_id: '1234567890abcdef',
      span_id: 'fedcba0987654321',
      service: 'sensorguard',
      env: 'development',
    };
  }),
  fetch: vi.fn(),
}));

vi.mock('dd-trace', () => ({
  default: {
    scope: () => ({ active: () => mocks.activeSpan }),
    inject: mocks.inject,
  },
}));

vi.mock('../../src/config/env', () => ({
  env: {
    DD_API_KEY: 'test-dd-api-key',
    DD_SITE: 'us5.datadoghq.com',
    DD_SERVICE: 'sensorguard',
    DD_ENV: 'development',
  },
}));

vi.mock('../../src/utils/logger', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { datadogMetrics, flushMetrics, sendDatadogLog } from '../../src/config/datadog';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.activeSpan = null;
  mocks.fetch.mockResolvedValue({ ok: true, text: async () => '' });
  vi.stubGlobal('fetch', mocks.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Datadog observability consistency and trace-log correlation', () => {
  it('injects active dd-trace context into HTTP Datadog logs', async () => {
    mocks.activeSpan = { context: () => ({}) };

    await sendDatadogLog('info', 'Incident resolved', { deviceId: 'MOTOR-001' });

    expect(mocks.inject).toHaveBeenCalledOnce();
    expect(mocks.fetch).toHaveBeenCalledOnce();
    const [, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Array<Record<string, unknown>>;
    expect(body[0]).toMatchObject({
      service: 'sensorguard',
      ddtags: 'env:development,service:sensorguard',
      message: 'Incident resolved',
      dd: {
        trace_id: '1234567890abcdef',
        span_id: 'fedcba0987654321',
      },
    });
  });

  it('normalizes metric prefixes and tags when flushing to HTTP API', async () => {
    datadogMetrics.increment('remediation.executed', 1, [
      'Device:MOTOR-001',
      'action:auto cooling',
    ]);
    await flushMetrics();

    expect(mocks.fetch).toHaveBeenCalledOnce();
    const [, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    const payload = JSON.parse(String(init.body)) as {
      series: Array<{ metric: string; tags: string[] }>;
    };
    expect(payload.series[0].metric).toBe('sensorguard.remediation.executed');
    expect(payload.series[0].tags).toEqual([
      'env:development',
      'service:sensorguard',
      'device:motor-001',
      'action:auto_cooling',
    ]);
  });

  it('ships valid Datadog monitor definitions with Runbook sections and matching service tags', () => {
    const monitorsPath = path.resolve(__dirname, '../../../../datadog/monitors.json');
    const parsed = JSON.parse(fs.readFileSync(monitorsPath, 'utf8')) as {
      monitors: Array<{ name: string; query: string; message: string; tags: string[] }>;
    };
    expect(parsed.monitors).toHaveLength(5);
    for (const monitor of parsed.monitors) {
      expect(monitor.query).toContain('sensorguard.');
      expect(monitor.tags).toContain('service:sensorguard');
      expect(monitor.message).toContain('### Runbook');
      expect(monitor.message).toContain('Kiểm tra nhanh');
    }
  });
});
