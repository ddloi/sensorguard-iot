import { z } from 'zod';

export const deviceIdSchema = z
  .string()
  .trim()
  .min(1, 'deviceId is required')
  .max(64, 'deviceId must be at most 64 characters')
  .regex(/^[A-Za-z0-9._-]+$/, 'deviceId contains unsupported characters');

export const ingestSchema = z.object({
  deviceId: deviceIdSchema,
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  readings: z
    .array(
      z.object({
        sensorType: z.enum(['temperature', 'vibration', 'pressure', 'rpm']),
        value: z.number().finite(),
        unit: z.string().trim().min(1).max(32),
        quality: z.enum(['good', 'degraded', 'bad', 'unknown']).default('good'),
      }),
    )
    .min(1)
    .max(100),
});

export type IngestPayload = z.infer<typeof ingestSchema>;
