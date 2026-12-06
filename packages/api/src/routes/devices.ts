import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { deviceIdSchema } from '../domain/telemetry';
import { Device } from '../models';

const deviceStatusBodySchema = z.object({
  status: z.enum(['online', 'warning', 'critical', 'offline', 'maintenance']),
});

/**
 * DEVICE ROUTES — Dashboard reads device info from here.
 *
 * GET /api/devices          → List all devices with status
 * GET /api/devices/:id      → Single device detail
 * PATCH /api/devices/:id    → Update device status (manual override)
 */
export async function deviceRoutes(fastify: FastifyInstance) {
  // List all devices
  fastify.get('/api/devices', async (_request, reply) => {
    const devices = await Device.find().sort({ status: 1, _id: 1 }).lean();

    return reply.send({ devices, total: devices.length });
  });

  // Get single device
  fastify.get<{ Params: { id: string } }>('/api/devices/:id', async (request, reply) => {
    const idResult = deviceIdSchema.safeParse(request.params.id);
    if (!idResult.success) {
      return reply.status(400).send({ error: 'Invalid device ID' });
    }

    const device = await Device.findById(idResult.data).lean();
    if (!device) {
      return reply.status(404).send({ error: 'Device not found' });
    }
    return reply.send(device);
  });

  // Update device status (manual override from dashboard)
  fastify.patch<{ Params: { id: string }; Body: unknown }>(
    '/api/devices/:id',
    async (request, reply) => {
      const idResult = deviceIdSchema.safeParse(request.params.id);
      if (!idResult.success) {
        return reply.status(400).send({ error: 'Invalid device ID' });
      }

      const bodyResult = deviceStatusBodySchema.safeParse(request.body);
      if (!bodyResult.success) {
        return reply.status(400).send({
          error: 'Invalid status. Must be one of: online, warning, critical, offline, maintenance',
        });
      }

      const device = await Device.findByIdAndUpdate(
        idResult.data,
        { $set: { status: bodyResult.data.status } },
        { new: true },
      );

      if (!device) {
        return reply.status(404).send({ error: 'Device not found' });
      }

      return reply.send(device);
    },
  );
}
