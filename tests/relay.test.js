'use strict';

process.env.NODE_ENV = 'test';

const { RelaySession } = require('../../src/relay/server');

describe('RelaySession', () => {
  let session;

  beforeEach(() => {
    session = new RelaySession('test-session-id');
  });

  it('should start with zero peers', () => {
    expect(session.peerCount).toBe(0);
  });

  it('should add peers correctly', () => {
    const mockSocket = { writable: true, write: jest.fn() };
    session.addPeer('peer-a', mockSocket);
    expect(session.peerCount).toBe(1);
  });

  it('should remove peers correctly', () => {
    const mockSocket = { writable: true, write: jest.fn() };
    session.addPeer('peer-a', mockSocket);
    session.removePeer('peer-a');
    expect(session.peerCount).toBe(0);
  });

  it('should forward data to all other peers', () => {
    const socketA = { writable: true, write: jest.fn() };
    const socketB = { writable: true, write: jest.fn() };
    const socketC = { writable: true, write: jest.fn() };

    session.addPeer('peer-a', socketA);
    session.addPeer('peer-b', socketB);
    session.addPeer('peer-c', socketC);

    const data = Buffer.from('hello relay');
    session.forward('peer-a', data);

    // A should NOT receive its own data
    expect(socketA.write).not.toHaveBeenCalled();
    // B and C should receive it
    expect(socketB.write).toHaveBeenCalledWith(data);
    expect(socketC.write).toHaveBeenCalledWith(data);
  });

  it('should accumulate byte counters', () => {
    const socketA = { writable: true, write: jest.fn() };
    const socketB = { writable: true, write: jest.fn() };
    session.addPeer('peer-a', socketA);
    session.addPeer('peer-b', socketB);

    session.forward('peer-a', Buffer.alloc(512));
    session.forward('peer-a', Buffer.alloc(256));

    expect(session.byteForwarded).toBe(768);
    expect(session.packetCount).toBe(2);
  });

  it('should detect idle sessions', () => {
    session.lastActivity = Date.now() - 100_000;
    expect(session.isIdle(60_000)).toBe(true);
    expect(session.isIdle(200_000)).toBe(false);
  });

  it('should update lastActivity on forward', () => {
    const socketA = { writable: true, write: jest.fn() };
    const socketB = { writable: true, write: jest.fn() };
    session.addPeer('peer-a', socketA);
    session.addPeer('peer-b', socketB);

    const before = session.lastActivity;
    session.lastActivity = Date.now() - 5000;
    session.forward('peer-a', Buffer.from('x'));

    expect(session.lastActivity).toBeGreaterThanOrEqual(before - 1);
  });

  it('should not throw when forwarding to unwritable socket', () => {
    const socketA = { writable: false, write: jest.fn() };
    const socketB = { writable: true, write: jest.fn() };
    session.addPeer('peer-a', socketA);
    session.addPeer('peer-b', socketB);

    expect(() => session.forward('peer-a', Buffer.from('data'))).not.toThrow();
    expect(socketB.write).toHaveBeenCalled();
  });
});
