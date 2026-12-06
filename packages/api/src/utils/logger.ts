import winston from 'winston';
import tracer from 'dd-trace';

/**
 * Structured JSON logger.
 *
 * In production (Docker), logs are collected by the Datadog Agent
 * via the container's stdout. Datadog auto-correlates logs with
 * APM traces when dd-trace is active (it injects dd.trace_id/dd.span_id).
 *
 * Log format: JSON for machine parsing + pretty print in dev.
 */
const isProduction = process.env.NODE_ENV === 'production' || process.env.LOG_FORMAT === 'json';
const serviceName = process.env.DD_SERVICE || 'sensorguard';
const envName = process.env.DD_ENV || 'development';

const injectDatadogTrace = winston.format((info) => {
  try {
    const span = tracer.scope().active();
    if (span && !info.dd) {
      tracer.inject(span, 'log', info);
    }
  } catch {
    // Non-fatal when tracer is disabled or mocked
  }
  return info;
});

export const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss.SSS' }),
    winston.format.errors({ stack: true }),
    injectDatadogTrace(),
    winston.format.json(),
  ),
  defaultMeta: {
    service: serviceName,
    env: envName,
  },
  transports: [
    new winston.transports.Console({
      format: isProduction
        ? winston.format.json()
        : winston.format.combine(winston.format.colorize(), winston.format.simple()),
    }),
  ],
});
