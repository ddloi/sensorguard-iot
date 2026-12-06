import Fastify, { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findDevices: vi.fn(),
  findDeviceById: vi.fn(),
  updateDevice: vi.fn(),
  findAlerts: vi.fn(),
  updateAlert: vi.fn(),
  findIncidents: vi.fn(),
  findIncidentById: vi.fn(),
  aggregateSensorData: vi.fn(),
}));

vi.mock('../../src/models', () => ({
  Device: {
    find: mocks.findDevices,
    findById: mocks.findDeviceById,
    findByIdAndUpdate: mocks.updateDevice,
  },
  Alert: {
    find: mocks.findAlerts,
    findByIdAndUpdate: mocks.updateAlert,
  },
  Incident: {
    find: mocks.findIncidents,
    findById: mocks.findIncidentById,
  },
  SensorData: {
    aggregate: mocks.aggregateSensorData,
  },
}));
vi.mock('../../src/services/incident-recovery', () => ({
  RecoveryRecheckError: class extends Error {},
  requestRecoveryRecheck: vi.fn(),
}));

import { deviceRoutes } from '../../src/routes/devices';
import { alertRoutes } from '../../src/routes/alerts';
import { incidentRoutes } from '../../src/routes/incidents';
import { analyticsRoutes } from '../../src/routes/analytics';

let app: FastifyInstance;

beforeEach(async () => {
  vi.resetAllMocks();
  app = Fastify();
  await app.register(deviceRoutes);
  await app.register(alertRoutes);
  await app.register(incidentRoutes);
  await app.register(analyticsRoutes);
});

afterEach(async () => {
  await app.close();
});

describe('Route input validation', () => {
  it('rejects missing body or invalid device ID on PATCH /api/devices/:id', async () => {
    expect((await app.inject({ method: 'PATCH', url: '/api/devices/MOTOR-001' })).statusCode).toBe(
      400,
    );
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: '/api/devices/$bad',
          payload: { status: 'online' },
        })
      ).statusCode,
    ).toBe(400);
    expect(mocks.updateDevice).not.toHaveBeenCalled();
  });

  it('rejects invalid query limits and malformed alert ObjectId', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/alerts?limit=abc' })).statusCode).toBe(
      400,
    );
    expect((await app.inject({ method: 'GET', url: '/api/alerts?limit=5000' })).statusCode).toBe(
      400,
    );
    expect(
      (await app.inject({ method: 'PATCH', url: '/api/alerts/not-an-object-id/ack' })).statusCode,
    ).toBe(400);
    expect(mocks.findAlerts).not.toHaveBeenCalled();
    expect(mocks.updateAlert).not.toHaveBeenCalled();
  });

  it('rejects invalid incident query limits and malformed incident ObjectId on GET', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/incidents?limit=0' })).statusCode).toBe(
      400,
    );
    expect((await app.inject({ method: 'GET', url: '/api/incidents/bad-id' })).statusCode).toBe(
      400,
    );
    expect(mocks.findIncidents).not.toHaveBeenCalled();
    expect(mocks.findIncidentById).not.toHaveBeenCalled();
  });

  it('rejects invalid analytics query parameters before querying MongoDB', async () => {
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/analytics/timeseries?deviceId=MOTOR-001&sensorType=temperature&bucketSeconds=0',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: 'GET', url: '/api/analytics/anomalies?zThreshold=-1' }))
        .statusCode,
    ).toBe(400);
    expect(mocks.aggregateSensorData).not.toHaveBeenCalled();
  });
});
