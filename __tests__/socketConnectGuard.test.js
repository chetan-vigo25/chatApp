// node --test __tests__/socketConnectGuard.test.js
// Guards the private socket.io-client field io._readyState (checked on 4.8.3).
const test = require('node:test');
const assert = require('node:assert');
const { isConnectInFlight, connectSocketSafely } = require('../src/Redux/Services/Socket/socketConnectGuard');

const fake = ({ connected = false, active = false, readyState = 'closed' } = {}) => {
  const calls = [];
  return {
    connected, active, io: { _readyState: readyState }, calls,
    connect() { calls.push('connect'); },
    disconnect() { calls.push('disconnect'); },
  };
};

test('idle socket → connect() once', () => {
  const s = fake();
  assert.strictEqual(connectSocketSafely(s), true);
  assert.deepStrictEqual(s.calls, ['connect']);
});

test('already connected → nothing', () => {
  const s = fake({ connected: true, active: true, readyState: 'open' });
  assert.strictEqual(connectSocketSafely(s), false);
  assert.deepStrictEqual(s.calls, []);
});

test('CONNECT in flight → no second CONNECT', () => {
  const s = fake({ active: true, readyState: 'open' });
  assert.strictEqual(isConnectInFlight(s), true);
  assert.strictEqual(connectSocketSafely(s), false);
  assert.deepStrictEqual(s.calls, []);
});

test('CONNECT in flight + restartIfConnecting → disconnect then one connect', () => {
  const s = fake({ active: true, readyState: 'open' });
  assert.strictEqual(connectSocketSafely(s, { restartIfConnecting: true }), true);
  assert.deepStrictEqual(s.calls, ['disconnect', 'connect']);
});

test('backoff / transport opening → connect() is safe', () => {
  for (const readyState of ['closed', 'opening']) {
    const s = fake({ active: true, readyState });
    assert.strictEqual(isConnectInFlight(s), false);
    assert.strictEqual(connectSocketSafely(s), true);
    assert.deepStrictEqual(s.calls, ['connect']);
  }
});

test('null / missing io → safe', () => {
  assert.strictEqual(connectSocketSafely(null), false);
  assert.strictEqual(isConnectInFlight(undefined), false);
  const s = { connected: false, active: true, calls: [], connect() { this.calls.push('connect'); } };
  assert.strictEqual(connectSocketSafely(s), true);
});
