import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Incident } from '../models';
import { RecoveryRecheckError, requestRecoveryRecheck } from '../services/incident-recovery';

const incidentQuerySchema = z.object({
  status: z.enum(['open', 'investigating', 'mitigating', 'resolved']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/**
 * INCIDENT ROUTES — Full incident lifecycle for dashboard.
 *
 * GET /api/incidents        → List incidents
 * GET /api/incidents/:id    → Single incident with full timeline
 * POST /api/incidents/:id/recheck → Retry bounded verification after escalation
 */
export async function incidentRoutes(fastify: FastifyInstance) {
  fastify.get('/api/incidents', async (request, reply) => {
    const queryResult = incidentQuerySchema.safeParse(request.query);
    if (!queryResult.success) {
      return reply
        .status(400)
        .send({ error: 'Invalid query parameters', details: queryResult.error.issues });
    }

    const { status, limit } = queryResult.data;
    const filter: Record<string, unknown> = {};
    if (status) filter.status = status;

    const incidents = await Incident.find(filter).sort({ createdAt: -1 }).limit(limit).lean();

    return reply.send({ incidents, total: incidents.length });
  });

  fastify.get<{ Params: { id: string } }>('/api/incidents/:id', async (request, reply) => {
    const { id } = request.params;
    if (!/^[a-f\d]{24}$/i.test(id)) return reply.code(400).send({ error: 'Invalid incident ID' });

    const incident = await Incident.findById(id).lean();
    if (!incident) {
      return reply.status(404).send({ error: 'Incident not found' });
    }
    return reply.send(incident);
  });

  fastify.post<{ Params: { id: string } }>('/api/incidents/:id/recheck', async (request, reply) => {
    const { id } = request.params;
    if (!/^[a-f\d]{24}$/i.test(id)) return reply.code(400).send({ error: 'Invalid incident ID' });
    try {
      return reply.code(202).send(await requestRecoveryRecheck(id));
    } catch (error) {
      if (!(error instanceof RecoveryRecheckError)) throw error;
      const statusCode =
        error.code === 'not_found' ? 404 : error.code === 'queue_unavailable' ? 503 : 409;
      return reply.code(statusCode).send({ error: error.message });
    }
  });
}
