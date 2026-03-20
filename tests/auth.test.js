'use strict';

// Force in-memory store for tests
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-for-unit-tests-only-32bytes';

const { authService, AuthError } = require('../../src/auth/service');
const store = require('../../src/infrastructure/store');

beforeAll(async () => {
  await store.connect();
});

afterAll(async () => {
  await store.disconnect();
});

describe('AuthService', () => {
  describe('registerDevice', () => {
    it('should register a device and return deviceId + password', async () => {
      const result = await authService.registerDevice({ alias: 'Test PC' });

      expect(result.deviceId).toMatch(/^\d{3}-\d{3}-\d{3}$/);
      expect(result.password).toHaveLength(8);
      expect(result.device.alias).toBe('Test PC');
    });

    it('should accept a custom password', async () => {
      const result = await authService.registerDevice({ password: 'custom123' });
      expect(result.deviceId).toBeDefined();
    });

    it('should set default permissions', async () => {
      const result = await authService.registerDevice();
      expect(result.device.permissions.allowControl).toBe(true);
      expect(result.device.permissions.allowView).toBe(true);
    });
  });

  describe('authenticate', () => {
    let deviceId, password;

    beforeEach(async () => {
      const reg = await authService.registerDevice();
      deviceId = reg.deviceId;
      password = reg.password;
    });

    it('should return a JWT token on valid credentials', async () => {
      const result = await authService.authenticate(deviceId, password);
      expect(result.token).toBeDefined();
      expect(result.deviceId).toBe(deviceId);
      expect(typeof result.token).toBe('string');
    });

    it('should throw INVALID_CREDENTIALS for wrong password', async () => {
      await expect(authService.authenticate(deviceId, 'wrong-pw')).rejects.toMatchObject({
        code: 'INVALID_CREDENTIALS',
      });
    });

    it('should throw INVALID_CREDENTIALS for unknown deviceId', async () => {
      await expect(authService.authenticate('000-000-000', 'anything')).rejects.toMatchObject({
        code: 'INVALID_CREDENTIALS',
      });
    });
  });

  describe('verifyToken', () => {
    let token, deviceId;

    beforeEach(async () => {
      const reg = await authService.registerDevice();
      deviceId = reg.deviceId;
      const auth = await authService.authenticate(deviceId, reg.password);
      token = auth.token;
    });

    it('should verify a valid token', async () => {
      const payload = await authService.verifyToken(token);
      expect(payload.sub).toBe(deviceId);
      expect(payload.type).toBe('access');
    });

    it('should throw TOKEN_INVALID for garbage token', async () => {
      await expect(authService.verifyToken('not.a.valid.token')).rejects.toMatchObject({
        code: 'TOKEN_INVALID',
      });
    });

    it('should throw TOKEN_REVOKED after revoking', async () => {
      await authService.revokeToken(token);
      await expect(authService.verifyToken(token)).rejects.toMatchObject({
        code: 'TOKEN_REVOKED',
      });
    });
  });

  describe('getDevice', () => {
    it('should not return passwordHash', async () => {
      const reg = await authService.registerDevice();
      const device = await authService.getDevice(reg.deviceId);
      expect(device).not.toHaveProperty('passwordHash');
      expect(device).toHaveProperty('id');
    });

    it('should return null for unknown device', async () => {
      const result = await authService.getDevice('999-999-999');
      expect(result).toBeNull();
    });
  });

  describe('generateIceServers', () => {
    it('should return at least one STUN server', () => {
      const servers = authService.generateIceServers('123-456-789');
      expect(servers.length).toBeGreaterThanOrEqual(1);
      expect(servers[0].urls).toContain('stun:');
    });
  });

  describe('brute force protection', () => {
    it('should throw BRUTE_FORCE after max attempts', async () => {
      const ip = `10.0.0.${Math.floor(Math.random() * 255)}`;

      // Exhaust the limit (config.rateLimit.authMax = 10 by default)
      for (let i = 0; i < 10; i++) {
        await authService.checkBruteForce(ip);
      }

      await expect(authService.checkBruteForce(ip)).rejects.toMatchObject({
        code: 'BRUTE_FORCE',
      });

      await authService.resetBruteForce(ip);
    });
  });
});
