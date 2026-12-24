// Unit tests for app/js/pin.js (run: node --test tests/*.test.js)
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { load } = require('./helpers');

const P = load('app/js/pin.js');
const SM = load('backend/Logic.gs');

// what the tablet injects as sha256Hex; in Chrome it is WebCrypto
const nodeSha256Hex = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const webSha256Hex = async (s) =>
  Buffer.from(await crypto.webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(s))).toString('hex');
// Apps Script's Utilities.computeDigest returns signed bytes
const toSigned = (buf) => Array.from(buf).map((b) => (b > 127 ? b - 256 : b));
const appsScriptSha256Bytes = (s) => toSigned(crypto.createHash('sha256').update(s, 'utf8').digest());

const KEY = '12345678';
const VECTOR = 'e24ecf01b1efecdc2409ac58e97aaa0636e93a2303c082559af5f39b67dcd769';

// ------------------------------------------------------------------ hashing
test('the docs/API.md test vector: key 12345678, E001, PIN 0420', async () => {
  assert.strictEqual(await P.pinHash(nodeSha256Hex, KEY, 'E001', '0420'), VECTOR);
});

test('WebCrypto (the tablet) and the backend produce the same hash', async () => {
  const web = await P.pinHash(webSha256Hex, KEY, 'E001', '0420');
  const backend = SM.pinHash(appsScriptSha256Bytes, KEY, 'E001', '0420');
  assert.strictEqual(web, VECTOR);
  assert.strictEqual(backend, VECTOR);
});

test('the hashed string is pairingKey:empId:pin', () => {
  assert.strictEqual(P.hashInput(KEY, 'E001', '0420'), '12345678:E001:0420');
  assert.strictEqual(P.hashInput(KEY, 'E001', ' 0420 '), '12345678:E001:0420');
});

test('the same PIN hashes differently for a different employee or pairing key', async () => {
  const a = await P.pinHash(nodeSha256Hex, KEY, 'E002', '0420');
  const b = await P.pinHash(nodeSha256Hex, '87654321', 'E001', '0420');
  assert.notStrictEqual(a, VECTOR);
  assert.notStrictEqual(b, VECTOR);
});

// ------------------------------------------------------------------ verify
test('verify accepts the right PIN and rejects a wrong one', async () => {
  assert.strictEqual(await P.verify(nodeSha256Hex, KEY, 'E001', '0420', VECTOR), true);
  assert.strictEqual(await P.verify(nodeSha256Hex, KEY, 'E001', '0421', VECTOR), false);
});

test('verify rejects anything that is not four digits without hashing it', async () => {
  for (const bad of ['042', '04200', '', 'abcd', '04 0', null, undefined]) {
    assert.strictEqual(await P.verify(nodeSha256Hex, KEY, 'E001', bad, VECTOR), false, String(bad));
  }
});

test('verify rejects an empty or missing pinHash', async () => {
  assert.strictEqual(await P.verify(nodeSha256Hex, KEY, 'E001', '0420', ''), false);
  assert.strictEqual(await P.verify(nodeSha256Hex, KEY, 'E001', '0420', null), false);
  assert.strictEqual(P.sameHash('', ''), false);
  assert.strictEqual(P.sameHash(VECTOR, VECTOR.toUpperCase()), true);
});

// ------------------------------------------------------------------ 3 strikes, 1 minute
const T0 = Date.parse('2026-12-09T08:30:00+13:00');

test('two wrong tries do not lock; the third does, for one minute', () => {
  let locks = {};
  locks = P.recordFailure(locks, 'E001', T0);
  assert.strictEqual(P.isLocked(locks, 'E001', T0), false);
  locks = P.recordFailure(locks, 'E001', T0 + 1000);
  assert.strictEqual(P.isLocked(locks, 'E001', T0 + 1000), false);
  locks = P.recordFailure(locks, 'E001', T0 + 2000);
  assert.strictEqual(P.isLocked(locks, 'E001', T0 + 2000), true);
  assert.strictEqual(P.lockedMsLeft(locks, 'E001', T0 + 2000), 60000);
});

test('the lock ends after 60 seconds', () => {
  let locks = {};
  for (let i = 0; i < 3; i++) locks = P.recordFailure(locks, 'E001', T0);
  assert.strictEqual(P.isLocked(locks, 'E001', T0 + 59999), true);
  assert.strictEqual(P.isLocked(locks, 'E001', T0 + 60000), false);
  assert.strictEqual(P.lockedMsLeft(locks, 'E001', T0 + 60000), 0);
});

test('after the lock ends, the count starts again from the next wrong try', () => {
  let locks = {};
  for (let i = 0; i < 3; i++) locks = P.recordFailure(locks, 'E001', T0);
  locks = P.recordFailure(locks, 'E001', T0 + 70000);
  assert.strictEqual(P.isLocked(locks, 'E001', T0 + 70000), false, 'one wrong try must not re-lock');
  locks = P.recordFailure(locks, 'E001', T0 + 71000);
  locks = P.recordFailure(locks, 'E001', T0 + 72000);
  assert.strictEqual(P.isLocked(locks, 'E001', T0 + 72000), true);
});

test('a lock applies to that employee only', () => {
  let locks = {};
  for (let i = 0; i < 3; i++) locks = P.recordFailure(locks, 'E001', T0);
  assert.strictEqual(P.isLocked(locks, 'E001', T0), true);
  assert.strictEqual(P.isLocked(locks, 'E002', T0), false);
});

test('a correct PIN clears the count', () => {
  let locks = {};
  locks = P.recordFailure(locks, 'E001', T0);
  locks = P.recordFailure(locks, 'E001', T0);
  locks = P.clearFailures(locks, 'E001');
  locks = P.recordFailure(locks, 'E001', T0);
  assert.strictEqual(P.isLocked(locks, 'E001', T0), false, 'the earlier two tries must not count');
});

test('recordFailure and clearFailures do not change the object they are given', () => {
  const locks = {};
  const after = P.recordFailure(locks, 'E001', T0);
  assert.deepStrictEqual(locks, {}, 'the stored object is replaced, not mutated');
  assert.strictEqual(after.E001.fails, 1);
});

test('registerAttempt gives the PIN screen what to show and what to store', () => {
  let locks = {};
  let r = P.registerAttempt(locks, 'E001', T0, false);
  assert.deepStrictEqual([r.ok, r.locked, r.triesLeft], [false, false, 2]);
  r = P.registerAttempt(r.locks, 'E001', T0 + 1000, false);
  assert.strictEqual(r.triesLeft, 1);
  r = P.registerAttempt(r.locks, 'E001', T0 + 2000, false);
  assert.deepStrictEqual([r.locked, r.triesLeft, r.lockedMsLeft], [true, 0, 60000]);
  r = P.registerAttempt(r.locks, 'E001', T0 + 61000, true);
  assert.deepStrictEqual([r.ok, r.locked, r.triesLeft], [true, false, P.MAX_FAILS]);
  assert.deepStrictEqual(r.locks, {}, 'a successful sign-in leaves nothing behind');
});

test('pruneLocks drops finished locks and keeps live ones', () => {
  let locks = {};
  for (let i = 0; i < 3; i++) locks = P.recordFailure(locks, 'E001', T0);
  locks = P.recordFailure(locks, 'E002', T0);
  const pruned = P.pruneLocks(locks, T0 + 60001);
  assert.deepStrictEqual(Object.keys(pruned), ['E002'], 'E001 is no longer locked, E002 still has a count');
});
