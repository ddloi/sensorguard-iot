import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  dlqAdd: vi.fn(),
  increment: vi.fn(),
  histogram: vi.fn(),
  sendDatadogLog: vi.fn(),
  findOneAlert: vi.fn(),
  createAlert: vi.fn(),
  updateDevice: vi.fn(),
  findOneIncident: vi.fn(),
  updateIncident: vi.fn(),
  createIncident: vi.fn(),
  remediationAdd: vi.fn(),
  alertProcessor: undefined as
    | ((job: { id?: string; data: Record<string, unknown>; timestamp?: number }) => Promise<void>)
    | undefined,
}));

vi.mock('bullmq', () => ({
  Queue: class {
    constructor(
      public readonly name: string,
      public readonly opts: Record<string, unknown>,
    ) {}
  },
  Worker: class {
    constructor(
      _name: string,
      processor: (job: {
        id?: string;
        data: Record<string, unknown>;
        timestamp?: number;
      }) => Promise<void>,
    ) {
      mocks.alertProcessor = processor;
    }
    on(event: string, fn: (...args: unknown[]) => unknown) {
      mocks.handlers.set(event, fn);
      return this;
    }
  },
}));
vi.mock('../../src/config/redis', () => ({
  createRedisConnection: () => ({}),
  getQueueConnection: () => ({}),
}));
vi.mock('../../src/queues', () => ({
  DEFAULT_JOB_OPTIONS: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
    removeOnComplete: 100,
    removeOnFail: 50,
  },
  getQueues: () => ({
    deadLetterQueue: { add: mocks.dlqAdd },
    remediationQueue: { add: mocks.remediationAdd },
  }),
}));
vi.mock('../../src/config/datadog', () => ({
  datadogMetrics: {
    increment: mocks.increment,
    gauge: vi.fn(),
    histogram: mocks.histogram,
  },
  sendDatadogLog: mocks.sendDatadogLog,
  startTimer: () => vi.fn(),
}));
vi.mock('../../src/utils/logger', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../src/utils/websocket', () => ({
  wsManager: { broadcast: vi.fn() },
}));
vi.mock('../../src/models', () => ({
  Alert: { findOne: mocks.findOneAlert, create: mocks.createAlert },
  Device: { updateOne: mocks.updateDevice },
  Incident: {
    findOne: mocks.findOneIncident,
    updateOne: mocks.updateIncident,
    create: mocks.createIncident,
  },
}));

import { forwardToDeadLetterQueue, attachWorkerLifecycle } from '../../src/workers/dlq';
import { withTimeout } from '../../src/utils/timeout';
import { startAlertWorker } from '../../src/workers/alert.worker';
import { DEFAULT_JOB_OPTIONS } from '../../src/queues';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handlers.clear();
});

describe('Queue retry, DLQ, and timeout reliability', () => {
  it('configures bounded retries with exponential backoff by default', () => {
    expect(DEFAULT_JOB_OPTIONS.attempts).toBe(3);
    expect(DEFAULT_JOB_OPTIONS.backoff).toEqual({ type: 'exponential', delay: 1000 });
  });

  it('does not dead-letter a job while retries remain', async () => {
    await forwardToDeadLetterQueue(
      'threshold-check',
      { id: 'j1', name: 'check', data: {}, attemptsMade: 1, opts: { attempts: 3 } },
      new Error('transient'),
    );
    expect(mocks.increment).toHaveBeenCalledWith('queue.job.failed', 1, ['queue:threshold-check']);
    expect(mocks.dlqAdd).not.toHaveBeenCalled();
  });

  it('captures permanently failed jobs into dead-letter queue and notifies Datadog', async () => {
    await forwardToDeadLetterQueue(
      'alert-process',
      {
        id: 'j2',
        name: 'critical-alert',
        data: { deviceId: 'MOTOR-001' },
        attemptsMade: 3,
        opts: { attempts: 3 },
      },
      new Error('db down'),
    );
    expect(mocks.increment).toHaveBeenCalledWith('queue.job.dead_letter', 1, [
      'queue:alert-process',
    ]);
    expect(mocks.sendDatadogLog).toHaveBeenCalled();
    expect(mocks.dlqAdd).toHaveBeenCalledWith(
      'dlq-alert-process',
      expect.objectContaining({
        originalQueue: 'alert-process',
        originalJobId: 'j2',
        error: 'db down',
        attemptsMade: 3,
      }),
      expect.any(Object),
    );
  });

  it('registers error, stalled, and failed handlers on workers', () => {
    const fakeWorker = { on: vi.fn((event, fn) => mocks.handlers.set(event, fn)) } as never;
    attachWorkerLifecycle(fakeWorker, 'remediation');
    expect(mocks.handlers.has('error')).toBe(true);
    expect(mocks.handlers.has('stalled')).toBe(true);
    expect(mocks.handlers.has('failed')).toBe(true);
  });

  it('rejects stalled queue calls after timeout', async () => {
    await expect(withTimeout(() => new Promise(() => {}), 20, 'Redis stall')).rejects.toThrow(
      'Redis stall',
    );
  });
});

describe('Alert worker idempotency', () => {
  it('skips creating a duplicate alert when sourceJobId already exists', async () => {
    startAlertWorker();
    mocks.findOneAlert.mockReturnValue({
      lean: async () => ({ _id: 'alert-existing', message: 'CRITICAL: temperature' }),
    });
    mocks.findOneIncident.mockReturnValue({
      sort: async () => ({ _id: 'inc-1' }),
    });
    mocks.updateIncident.mockResolvedValue({});

    await mocks.alertProcessor!({
      id: 'alert-MOTOR-001-temperature-critical-10',
      timestamp: Date.now() - 25,
      data: {
        deviceId: 'MOTOR-001',
        sensorType: 'temperature',
        value: 92.4,
        thresholdValue: 85,
        severity: 'critical',
        timestamp: new Date().toISOString(),
      },
    });

    expect(mocks.createAlert).not.toHaveBeenCalled();
    expect(mocks.updateIncident).toHaveBeenCalledWith(
      { _id: 'inc-1', 'timeline.alertId': { $ne: 'alert-existing' } },
      expect.any(Object),
    );
    expect(mocks.histogram).toHaveBeenCalledWith('queue.job.lag', expect.any(Number), [
      'queue:alert-process',
    ]);
  });
});
