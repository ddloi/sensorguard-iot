import type { Job, Worker } from 'bullmq';
import { getQueues } from '../queues';
import { datadogMetrics, sendDatadogLog } from '../config/datadog';
import { logger } from '../utils/logger';

export function recordQueueLag(queueName: string, job?: Pick<Job, 'timestamp'>): void {
  if (!job || typeof job.timestamp !== 'number' || !Number.isFinite(job.timestamp)) return;
  const lagMs = Math.max(0, Date.now() - job.timestamp);
  if (typeof datadogMetrics?.histogram === 'function') {
    datadogMetrics.histogram('queue.job.lag', lagMs, [`queue:${queueName}`]);
  }
}

export async function forwardToDeadLetterQueue(
  queueName: string,
  job: Pick<Job, 'id' | 'name' | 'data' | 'attemptsMade' | 'opts'> | undefined,
  err: Error,
): Promise<void> {
  if (typeof datadogMetrics?.increment === 'function') {
    datadogMetrics.increment('queue.job.failed', 1, [`queue:${queueName}`]);
  }

  if (!job) return;
  const maxAttempts = job.opts?.attempts ?? 1;
  if (job.attemptsMade < maxAttempts) return;

  if (typeof datadogMetrics?.increment === 'function') {
    datadogMetrics.increment('queue.job.dead_letter', 1, [`queue:${queueName}`]);
  }

  logger.error?.('Queue job exhausted retries; moving to dead-letter queue', {
    queue: queueName,
    jobId: job.id,
    jobName: job.name,
    attemptsMade: job.attemptsMade,
    error: err.message,
  });

  if (typeof sendDatadogLog === 'function') {
    await sendDatadogLog('error', `Dead-letter job in ${queueName}: ${err.message}`, {
      queue: queueName,
      jobId: job.id,
      jobName: job.name,
      attemptsMade: job.attemptsMade,
    });
  }

  try {
    const queues = getQueues?.();
    await queues?.deadLetterQueue?.add(
      `dlq-${queueName}`,
      {
        originalQueue: queueName,
        originalJobId: job.id,
        jobName: job.name,
        data: job.data,
        error: err.message,
        attemptsMade: job.attemptsMade,
        failedAt: new Date().toISOString(),
      },
      {
        removeOnComplete: 200,
        removeOnFail: 200,
      },
    );
  } catch (dlqError) {
    logger.error?.('Failed to enqueue dead-letter record', {
      queue: queueName,
      jobId: job.id,
      error: dlqError instanceof Error ? dlqError.message : String(dlqError),
    });
  }
}

export function attachWorkerLifecycle<T>(worker: Worker<T>, queueName: string): void {
  worker.on('error', (err) => {
    logger.error?.('BullMQ worker error', {
      queue: queueName,
      error: err.message,
    });
    if (typeof datadogMetrics?.increment === 'function') {
      datadogMetrics.increment('queue.worker.error', 1, [`queue:${queueName}`]);
    }
  });

  worker.on('stalled', (jobId) => {
    logger.warn?.('BullMQ job stalled', {
      queue: queueName,
      jobId,
    });
    if (typeof datadogMetrics?.increment === 'function') {
      datadogMetrics.increment('queue.job.stalled', 1, [`queue:${queueName}`]);
    }
  });

  worker.on('failed', (job, err) => {
    logger.error?.('Queue job failed', {
      queue: queueName,
      jobId: job?.id,
      attemptsMade: job?.attemptsMade,
      error: err.message,
    });
    void forwardToDeadLetterQueue(queueName, job, err);
  });
}
