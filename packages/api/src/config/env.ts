import { z } from 'zod';
import dotenv from 'dotenv';
import path from 'node:path';

// src/config and dist/config share the same depth below the repository root.
// Environment loading must not depend on the shell's working directory.
dotenv.config({ path: path.resolve(__dirname, '../../../../.env') });

const envSchema = z.object({
  // MongoDB
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  MONGODB_DB_NAME: z.string().default('sensorguard'),

  // Upstash Redis
  UPSTASH_REDIS_URL: z.string().min(1, 'UPSTASH_REDIS_URL is required'),
  UPSTASH_REDIS_TOKEN: z.string().optional(),
  // TLS follows the URL scheme by default: rediss:// (Upstash) uses TLS, redis:// (local) does not.
  REDIS_TLS: z.enum(['auto', 'true', 'false']).default('auto'),

  // Device credentials for POST /api/ingest. When unset, ingest stays open (local demo only).
  // Supports raw secrets (>=16 chars) or "sha256:<64-hex>" digests, plus PREVIOUS for rotation.
  DEVICE_API_KEY: z
    .string()
    .min(16, 'DEVICE_API_KEY must be at least 16 characters')
    .optional()
    .or(z.literal('').transform(() => undefined)),
  DEVICE_API_KEY_PREVIOUS: z
    .string()
    .min(16, 'DEVICE_API_KEY_PREVIOUS must be at least 16 characters')
    .optional()
    .or(z.literal('').transform(() => undefined)),

  // Ingestion rate limiting
  INGEST_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
  INGEST_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(100_000).default(600),
  INGEST_DEVICE_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(10_000).default(120),

  // Datadog
  DD_API_KEY: z.string().optional(),
  DD_SITE: z.string().default('datadoghq.com'),
  DD_SERVICE: z.string().default('sensorguard'),
  DD_ENV: z.string().default('development'),
  DD_TRACE_ENABLED: z.enum(['true', 'false']).default('true'),

  // API
  API_PORT: z.string().default('3001').transform(Number),
  API_HOST: z.string().default('0.0.0.0'),
  CORS_ORIGIN: z.string().default('*'),
  // Hosted single-service mode: the API also serves packages/dashboard/dist.
  SERVE_DASHBOARD: z.enum(['true', 'false']).default('false'),
});

function loadEnv() {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    console.error('❌ Invalid environment variables:');
    for (const issue of parsed.error.issues) {
      console.error(`   ${issue.path.join('.')}: ${issue.message}`);
    }
    process.exit(1);
  }

  return parsed.data;
}

export const env = loadEnv();
export type Env = z.infer<typeof envSchema>;
