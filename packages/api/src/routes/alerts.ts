import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { deviceIdSchema } from '../domain/telemetry';
import { Alert } from '../models';

const alertQuerySchema = z.object({
  status: z.enum(['active', 'acknowledged', 'resolved']).optional(),
  severity: z.enum(['warning', 'critical']).optional(),
  deviceId: deviceIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/**
 * ALERT ROUTES — Dashboard reads alerts from here.
 *
 * GET /api/alerts            → List alerts (filterable)
 * PATCH /api/alerts/:id/ack  → Acknowledge an alert
 */
export async function alertRoutes(fastify: FastifyInstance) {
  fastify.get('/api/alerts', async (request, reply) => {
    const queryResult = alertQuerySchema.safeParse(request.query);
    if (!queryResult.success) {
      return reply
        .status(400)
        .send({ error: 'Invalid query parameters', details: queryResult.error.issues });
    }

    const { status, severity, deviceId, limit } = queryResult.data;
    const filter: Record<string, unknown> = {};
    if (status) filter.status = status;
    if (severity) filter.severity = severity;
    if (deviceId) filter.deviceId = deviceId;

    const alerts = await Alert.find(filter).sort({ createdAt: -1 }).limit(limit).lean();

    return reply.send({ alerts, total: alerts.length });
  });

  // Acknowledge an alert
  fastify.patch<{ Params: { id: string } }>('/api/alerts/:id/ack', async (request, reply) => {
    const { id } = request.params;
    if (!/^[a-f\d]{24}$/i.test(id)) {
      return reply.status(400).send({ error: 'Invalid alert ID' });
    }

    const alert = await Alert.findByIdAndUpdate(
      id,
      {
        $set: {
          status: 'acknowledged',
          acknowledgedAt: new Date(),
        },
      },
      { new: true },
    );

    if (!alert) {
      return reply.status(404).send({ error: 'Alert not found' });
    }

    return reply.send(alert);
  });
}
