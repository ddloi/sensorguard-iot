import { Queue, type DefaultJobOptions } from 'bullmq';
import { getQueueConnection } from '../config/redis';
import { logger } from '../utils/logger';

/**
 * BullMQ Queue Registry.
 *
 * Queues use a fast-failing producer connection so disconnected Redis does not hang API requests.
 * Each queue handles a specific concern in the sensor pipeline:
 *
 * 1. threshold-check: Compare sensor readings against configured thresholds
 * 2. alert-process:   Create alerts and send metrics to Datadog
 * 3. remediation:     Auto-fix actions (reduce speed, cooling, etc.)
 * 4. device-health:   Periodic check for offline devices (no data)
 * 5. dead-letter:     Passive capture of jobs that exhausted retries (0 idle polling cost)
 */

export const DEFAULT_JOB_OPTIONS: DefaultJobOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 1000 },
  removeOnComplete: 100,
  removeOnFail: 50,
};

let thresholdQueue: Queue;
let alertQueue: Queue;
let remediationQueue: Queue;
let deviceHealthQueue: Queue;
let deadLetterQueue: Queue;

export function initQueues() {
  const connection = getQueueConnection();

  thresholdQueue = new Queue('threshold-check', {
    connection,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
  alertQueue = new Queue('alert-process', {
    connection,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
  remediationQueue = new Queue('remediation', {
    connection,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
  deviceHealthQueue = new Queue('device-health', {
    connection,
    defaultJobOptions: {
      attempts: 2,
      backoff: { type: 'fixed', delay: 2000 },
      removeOnComplete: 10,
      removeOnFail: 20,
    },
  });
  deadLetterQueue = new Queue('dead-letter', {
    connection,
    defaultJobOptions: {
      removeOnComplete: 200,
      removeOnFail: 200,
    },
  });

  logger.info('✅ BullMQ queues initialized', {
    queues: ['threshold-check', 'alert-process', 'remediation', 'device-health', 'dead-letter'],
  });

  return { thresholdQueue, alertQueue, remediationQueue, deviceHealthQueue, deadLetterQueue };
}

export function getQueues() {
  return { thresholdQueue, alertQueue, remediationQueue, deviceHealthQueue, deadLetterQueue };
}

export async function closeQueues(): Promise<void> {
  const queues = [
    thresholdQueue,
    alertQueue,
    remediationQueue,
    deviceHealthQueue,
    deadLetterQueue,
  ].filter((q): q is Queue => Boolean(q));
  await Promise.allSettled(queues.map((q) => q.close()));
}
