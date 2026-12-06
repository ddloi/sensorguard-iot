import { Worker, Job } from 'bullmq';
import { createRedisConnection } from '../config/redis';
import { WORKER_TUNING } from '../config/bullmq';
import { Device } from '../models';
import { datadogMetrics } from '../config/datadog';
import { logger } from '../utils/logger';
import { attachWorkerLifecycle, recordQueueLag } from './dlq';

const OFFLINE_THRESHOLD_MS = 30_000; // 30 seconds without data = offline

/**
 * DeviceHealthWorker: Periodically checks for offline devices.
 *
 * Runs as a repeatable job (every 30s). Compares each device's
 * lastSeen timestamp against the current time. Devices that haven't
 * reported in 30+ seconds are marked offline.
 */
export function startDeviceHealthWorker(): Worker {
  const connection = createRedisConnection();

  const worker = new Worker(
    'device-health',
    async (job: Job) => {
      recordQueueLag('device-health', job);
      const now = Date.now();
      const cutoff = new Date(now - OFFLINE_THRESHOLD_MS);

      // Find devices that are not already offline/maintenance
      // but haven't sent data recently
      const staleDevices = await Device.find({
        status: { $in: ['online', 'warning'] },
        lastSeen: { $lt: cutoff },
      }).lean();

      for (const device of staleDevices) {
        await Device.updateOne({ _id: device._id }, { $set: { status: 'offline' } });

        datadogMetrics.increment('device.status.change', 1, [
          `device:${device._id}`,
          `new_status:offline`,
        ]);

        logger.warn('Device marked offline (no data)', {
          deviceId: device._id,
          lastSeen: device.lastSeen,
          offlineFor: `${Math.round((now - device.lastSeen.getTime()) / 1000)}s`,
        });
      }

      // Also check: devices that were offline but are now sending data again
      // lastSeen is throttled to 15s by ingest; use the same 30s freshness window.
      const recentCutoff = cutoff;
      const recoveredDevices = await Device.find({
        status: 'offline',
        lastSeen: { $gte: recentCutoff },
      }).lean();

      for (const device of recoveredDevices) {
        await Device.updateOne({ _id: device._id }, { $set: { status: 'online' } });

        datadogMetrics.increment('device.status.change', 1, [
          `device:${device._id}`,
          `new_status:online`,
        ]);

        logger.info('Device recovered (back online)', {
          deviceId: device._id,
        });
      }

      // Gauge: current device counts by status
      const statusCounts = await Device.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]);

      // Emit zero as well so an offline monitor can recover after the last device reconnects.
      for (const status of ['online', 'warning', 'critical', 'offline', 'maintenance']) {
        const count = statusCounts.find((group) => group._id === status)?.count ?? 0;
        datadogMetrics.gauge('device.count', count, [`status:${status}`]);
      }
    },
    {
      connection,
      ...WORKER_TUNING,
      concurrency: 1,
    },
  );

  attachWorkerLifecycle(worker, 'device-health');

  logger.info('✅ DeviceHealthWorker started');
  return worker;
}
