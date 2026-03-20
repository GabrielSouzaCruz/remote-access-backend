'use strict';

process.env.NODE_ENV = 'test';

const { sessionManager, SessionState, SessionError } = require('../../src/session/manager');
const store = require('../../src/infrastructure/store');

beforeAll(async () => {
  await store.connect();
});

afterAll(async () => {
  await store.disconnect();
  sessionManager.removeAllListeners();
});

describe('SessionManager', () => {
  describe('createSession', () => {
    it('should create a session with INIT state', async () => {
      const session = await sessionManager.createSession('host-1', 'client-1');
      expect(session.id).toBeDefined();
      expect(session.status).toBe(SessionState.INIT);
      expect(session.hostId).toBe('host-1');
      expect(session.clientId).toBe('client-1');
    });

    it('should emit "created" event', async () => {
      const onCreated = jest.fn();
      sessionManager.once('created', onCreated);
      await sessionManager.createSession('host-2', 'client-2');
      expect(onCreated).toHaveBeenCalledTimes(1);
    });
  });

  describe('transition', () => {
    it('should allow INIT → AUTHENTICATING', async () => {
      const session = await sessionManager.createSession('host-3', 'client-3');
      const updated = await sessionManager.transition(session.id, SessionState.AUTHENTICATING);
      expect(updated.status).toBe(SessionState.AUTHENTICATING);
    });

    it('should allow AUTHENTICATING → CONNECTING → ACTIVE', async () => {
      const session = await sessionManager.createSession('host-4', 'client-4');
      await sessionManager.transition(session.id, SessionState.AUTHENTICATING);
      await sessionManager.transition(session.id, SessionState.CONNECTING);
      const active = await sessionManager.transition(session.id, SessionState.ACTIVE);
      expect(active.status).toBe(SessionState.ACTIVE);
    });

    it('should reject invalid transitions', async () => {
      const session = await sessionManager.createSession('host-5', 'client-5');
      await expect(
        sessionManager.transition(session.id, SessionState.ACTIVE) // INIT → ACTIVE is invalid
      ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
    });

    it('should reject transitions after TERMINATED', async () => {
      const session = await sessionManager.createSession('host-6', 'client-6');
      await sessionManager.terminate(session.id, 'TEST');
      await expect(
        sessionManager.transition(session.id, SessionState.AUTHENTICATING)
      ).rejects.toMatchObject({ code: 'ALREADY_TERMINATED' });
    });
  });

  describe('terminate', () => {
    it('should set status to TERMINATED', async () => {
      const session = await sessionManager.createSession('host-7', 'client-7');
      await sessionManager.terminate(session.id, 'TEST_REASON');
      const result = await sessionManager.getSession(session.id);
      expect(result.status).toBe(SessionState.TERMINATED);
      expect(result.terminationReason).toBe('TEST_REASON');
    });

    it('should emit "terminated" event', async () => {
      const onTerminated = jest.fn();
      sessionManager.once('terminated', onTerminated);
      const session = await sessionManager.createSession('host-8', 'client-8');
      await sessionManager.terminate(session.id, 'TEST');
      expect(onTerminated).toHaveBeenCalledTimes(1);
    });

    it('should silently handle non-existent session', async () => {
      await expect(sessionManager.terminate('no-such-id', 'TEST')).resolves.not.toThrow();
    });
  });

  describe('getActiveSessions', () => {
    it('should not include terminated sessions', async () => {
      const s1 = await sessionManager.createSession('host-9', 'client-9');
      const s2 = await sessionManager.createSession('host-10', 'client-10');
      await sessionManager.terminate(s2.id, 'TEST');

      const active = sessionManager.getActiveSessions();
      const ids = active.map((s) => s.id);
      expect(ids).toContain(s1.id);
      expect(ids).not.toContain(s2.id);
    });
  });

  describe('touch', () => {
    it('should update lastActivityAt', async () => {
      const session = await sessionManager.createSession('host-11', 'client-11');
      const before = session.lastActivityAt;
      await new Promise((r) => setTimeout(r, 5));
      await sessionManager.touch(session.id, { bytesSent: 1024 });
      const updated = sessionManager.getActiveSessions().find((s) => s.id === session.id);
      expect(updated.lastActivityAt).not.toBe(before);
      expect(updated.stats.bytesSent).toBe(1024);
    });
  });
});
