import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import mongoose from 'mongoose';
import { env } from './config/env';
import { connectDatabase, disconnectDatabase } from './config/database';
import { flushMetrics } from './config/datadog';
import { initQueues, getQueues, closeQueues } from './queues';
import { startThresholdWorker } from './workers/threshold.worker';
import { startAlertWorker } from './workers/alert.worker';
import { startRemediationWorker } from './workers/remediation.worker';
import { startDeviceHealthWorker } from './workers/deviceHealth.worker';
import { ingestRoutes } from './routes/ingest';
import { deviceRoutes } from './routes/devices';
import { alertRoutes } from './routes/alerts';
import { incidentRoutes } from './routes/incidents';
import { analyticsRoutes } from './routes/analytics';
import { websocketRoutes } from './routes/ws';
import { demoRoutes } from './routes/demo';
import { registerDashboard } from './routes/dashboard';
import { logger } from './utils/logger';
import {
  disconnectRedis,
  getQueueConnection,
  getRedisConnection,
  waitForRedisReady,
} from './config/redis';
import { getServiceHealth } from './services/health';

export async function buildServer() {
  const fastify = Fastify({
    logger: false,
    bodyLimit: 128 * 1024,
  });

  const corsOrigin =
    env.CORS_ORIGIN === '*'
      ? true
      : env.CORS_ORIGIN.split(',')
          .map((origin) => origin.trim())
          .filter(Boolean);

  await fastify.register(cors, {
    origin: corsOrigin,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
  });

  await fastify.register(websocket);

  fastify.get('/health', async (_request, reply) => {
    const health = await getServiceHealth({
      pingMongo: async () => {
        if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
          throw new Error('MongoDB disconnected');
        }
        await mongoose.connection.db.admin().ping();
      },
      pingRedis: async () => {
        const redis = getRedisConnection();
        if (redis.status !== 'ready') throw new Error('Redis disconnected');
        await redis.ping();
      },
      datadogConfigured: Boolean(env.DD_API_KEY),
      uptime: process.uptime(),
    });
    return reply.code(health.status === 'ok' ? 200 : 503).send(health);
  });

  await connectDatabase();

  initQueues();

  const workers = [
    startThresholdWorker(),
    startAlertWorker(),
    startRemediationWorker(),
    startDeviceHealthWorker(),
  ];

  await fastify.register(ingestRoutes);
  await fastify.register(deviceRoutes);
  await fastify.register(alertRoutes);
  await fastify.register(incidentRoutes);
  await fastify.register(analyticsRoutes);
  await fastify.register(websocketRoutes);
  await fastify.register(demoRoutes);
  // Called directly (not as a plugin) so the SPA not-found handler applies to the root.
  if (env.SERVE_DASHBOARD === 'true') await registerDashboard(fastify);

  const scheduleDeviceHealthCheck = async () => {
    const { deviceHealthQueue } = getQueues();
    await deviceHealthQueue.add(
      'health-check',
      {},
      {
        repeat: { every: 30_000 }, // Every 30 seconds
        removeOnComplete: 10,
        removeOnFail: 5,
      },
    );
    logger.info('✅ Repeatable device health check scheduled (every 30s)');
  };

  const queueConn = getQueueConnection();
  const ready = await waitForRedisReady(queueConn, 5000);
  if (ready) {
    try {
      await scheduleDeviceHealthCheck();
    } catch (error) {
      logger.warn('Failed to schedule initial device health check; will retry on Redis ready', {
        error: error instanceof Error ? error.message : String(error),
      });
      queueConn.once('ready', () => {
        void scheduleDeviceHealthCheck().catch((err) => {
          logger.warn('Retry scheduling device health check failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      });
    }
  } else {
    logger.warn('Redis unavailable at startup; deferring device health schedule until ready');
    queueConn.once('ready', () => {
      void scheduleDeviceHealthCheck().catch((err) => {
        logger.warn('Deferred device health check scheduling failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });
  }

  fastify.addHook('onClose', async () => {
    await Promise.allSettled(workers.map((worker) => worker.close()));
    await closeQueues();
    await flushMetrics();
    await disconnectRedis();
    await disconnectDatabase();
  });

  return fastify;
}

export async function startServer() {
  const fastify = await buildServer();

  try {
    await fastify.listen({ port: env.API_PORT, host: env.API_HOST });
    logger.info(`🚀 SensorGuard API running on http://${env.API_HOST}:${env.API_PORT}`);
  } catch (err) {
    logger.error('Failed to start server', {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  }

  let shuttingDown = false;
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  for (const signal of signals) {
    process.on(signal, async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info(`Received ${signal}, shutting down...`);
      const forceTimer = setTimeout(() => process.exit(1), 10_000);
      forceTimer.unref();
      try {
        await fastify.close();
        clearTimeout(forceTimer);
        process.exit(0);
      } catch (err) {
        logger.error('Error during graceful shutdown', {
          error: err instanceof Error ? err.message : String(err),
        });
        process.exit(1);
      }
    });
  }
}
