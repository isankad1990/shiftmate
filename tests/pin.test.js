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

test('the hashed string is salt:empId:pin', () => {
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

// ================================================================= M6-0 (docs/M6-PLAN.md)
const A = load('app/js/auth.js');
const SALT = 'a'.repeat(32);

// ------------------------------------------------------------------ which salt, which algorithm
test('the salt comes from policy.pinSalt once the Sheet sends one', () => {
  const info = P.saltFor({ pinAlgo: 'sha256-salt-v2', pinSalt: SALT }, { key: '12345678' });
  assert.deepStrictEqual(info, { algo: 'sha256-salt-v2', salt: SALT });
});

test('a tablet upgraded from 1.0.x still salts with the key it saved', () => {
  // no policy at all: a cached staff list from the older deployment
  assert.deepStrictEqual(P.saltFor(null, { key: '12345678' }),
    { algo: 'sha256-v1', salt: '12345678' });
  assert.deepStrictEqual(P.saltFor({ pinAlgo: 'sha256-v1' }, { key: '12345678' }),
    { algo: 'sha256-v1', salt: '12345678' });
});

test('no salt to be had means no PIN check, not a guess', () => {
  // the key has been forgotten (as it is after connecting) and no policy has arrived yet
  assert.strictEqual(P.saltFor(null, { key: '' }), null);
  assert.strictEqual(P.saltFor({ pinAlgo: 'sha256-salt-v2' }, { key: '' }), null, 'no pinSalt');
  assert.strictEqual(P.saltFor({ pinAlgo: 'pbkdf2-100k-v3', pinSalt: SALT }, {}), null,
    'an algorithm this version does not know');
});

test('verifyWith refuses a PIN when the algorithm is unknown, however right the digits are', async () => {
  const emp = { id: 'E001', pinLength: 4, pinHash: VECTOR };
  const future = { pinAlgo: 'pbkdf2-100k-v3', pinSalt: SALT };
  assert.strictEqual(await P.verifyWith(nodeSha256Hex, future, { key: KEY }, emp, '0420'), false);
  // the same employee, with the rule the hash was really made under
  assert.strictEqual(await P.verifyWith(nodeSha256Hex, { pinAlgo: 'sha256-v1' }, { key: KEY }, emp, '0420'), true);
});

test('verifyWith checks a 6-digit manager PIN against the salted hash, and the backend agrees', async () => {
  const pin = '481902';
  const hash = SM.pinHashFor('sha256-salt-v2', appsScriptSha256Bytes, SALT, 'E001', pin);
  const emp = { id: 'E001', manager: true, pinLength: 6, pinHash: hash };
  const policy = { pinAlgo: 'sha256-salt-v2', pinSalt: SALT };
  assert.strictEqual(await P.verifyWith(nodeSha256Hex, policy, {}, emp, pin), true);
  assert.strictEqual(await P.verifyWith(nodeSha256Hex, policy, {}, emp, '481903'), false);
  // four digits of a six-digit PIN are not accepted, and are never even hashed
  assert.strictEqual(await P.verifyWith(nodeSha256Hex, policy, {}, emp, '4819'), false);
});

test('verify takes the length it is given: four by default, six for a manager', async () => {
  const pin = '481902';
  const hash = SM.pinHashFor('sha256-salt-v2', appsScriptSha256Bytes, SALT, 'E001', pin);
  assert.strictEqual(await P.verify(nodeSha256Hex, SALT, 'E001', pin, hash, 6), true);
  assert.strictEqual(await P.verify(nodeSha256Hex, SALT, 'E001', pin, hash), false,
    'six digits are not a four-digit PIN');
  assert.strictEqual(await P.verify(nodeSha256Hex, SALT, 'E001', '0420', VECTOR, 4), false,
    'and this hash was made with the pairing key, not the salt');
});

test('rotating PIN_SALT makes every cached hash stop matching (the stolen-tablet runbook)', async () => {
  const emp = { id: 'E001', pinLength: 4,
                pinHash: SM.pinHashFor('sha256-salt-v2', appsScriptSha256Bytes, SALT, 'E001', '0420') };
  const before = { pinAlgo: 'sha256-salt-v2', pinSalt: SALT };
  const after = { pinAlgo: 'sha256-salt-v2', pinSalt: 'b'.repeat(32) };
  assert.strictEqual(await P.verifyWith(nodeSha256Hex, before, {}, emp, '0420'), true);
  assert.strictEqual(await P.verifyWith(nodeSha256Hex, after, {}, emp, '0420'), false);
});

// ------------------------------------------------------------------ the lockout, both copies
test('the tablet keypad and the server count strikes identically', () => {
  // Same inputs, same outputs — the two copies of the 3-strikes rule may never drift
  // (app/js/pin.js and SM in backend/Logic.gs), the way buildShifts and floorMinute are pinned.
  const t0 = Date.UTC(2026, 11, 30, 10, 0, 0);
  const runs = [
    [false, false, false, false],          // three strikes, then one more while locked
    [false, true, false, false],           // a right PIN in the middle clears the count
    [false, false, true],
    [true, true],
  ];
  runs.forEach((attempts) => {
    let app = {};
    let server = {};
    attempts.forEach((ok, i) => {
      const at = t0 + i * 1000;
      const a = P.registerAttempt(app, 'E001', at, ok);
      const s = SM.registerAttempt(server, 'E001', at, ok);
      app = a.locks;
      server = JSON.parse(JSON.stringify(s.locks));
      assert.deepStrictEqual(app, server, `locks after ${JSON.stringify(attempts.slice(0, i + 1))}`);
      assert.strictEqual(a.locked, s.locked);
      assert.strictEqual(a.triesLeft, s.triesLeft);
      assert.strictEqual(a.lockedMsLeft, s.lockedMsLeft);
    });
    // and they agree about when the lock lifts
    [0, 59000, 60000, 60001, 120000].forEach((ms) => {
      assert.strictEqual(P.isLocked(app, 'E001', t0 + ms), SM.isLocked(server, 'E001', t0 + ms),
        `locked at +${ms}ms`);
    });
  });
  assert.strictEqual(P.MAX_FAILS, SM.MAX_FAILS);
  assert.strictEqual(P.LOCK_MS, SM.LOCK_MS);
});

// ------------------------------------------------------------------ the unlock window
test('a typed manager PIN is remembered for five minutes and then forgotten', () => {
  const t0 = Date.UTC(2026, 11, 30, 10, 0, 0);
  A.close();
  assert.strictEqual(A.isOpen(t0), false);
  assert.strictEqual(A.authBlock(t0), null);

  A.openWindow('E001', '481902', t0);
  assert.strictEqual(A.isOpen(t0), true);
  assert.strictEqual(A.who(t0), 'E001');
  assert.deepStrictEqual(A.authBlock(t0 + 1000), { empId: 'E001', pin: '481902' });
  assert.strictEqual(A.msLeft(t0 + 60000), 4 * 60 * 1000);

  assert.strictEqual(A.isOpen(t0 + A.WINDOW_MS - 1), true);
  assert.strictEqual(A.isOpen(t0 + A.WINDOW_MS), false, 'five minutes exactly, and it is shut');
  assert.strictEqual(A.authBlock(t0 + A.WINDOW_MS), null, 'nothing to send with a write');
  assert.strictEqual(A.msLeft(t0 + A.WINDOW_MS + 1000), 0);
});

test('closing the window says why, once, and leaves nothing behind', () => {
  const t0 = Date.UTC(2026, 11, 30, 10, 0, 0);
  const reasons = [];
  A.onClose((why) => reasons.push(why));
  A.openWindow('E001', '481902', t0);
  A.close('BAD_PIN');
  assert.deepStrictEqual(reasons, ['BAD_PIN']);
  assert.strictEqual(A.isOpen(t0), false);
  assert.strictEqual(A.who(t0), null);
  A.close('again');
  assert.deepStrictEqual(reasons, ['BAD_PIN'], 'closing a shut window tells nobody twice');
});

test('the pairing key is held for one screen and is never a stored thing', () => {
  A.clearAdminKey();
  assert.strictEqual(A.hasAdminKey(), false);
  assert.strictEqual(A.getAdminKey(), null);
  A.setAdminKey('12345678');
  assert.strictEqual(A.hasAdminKey(), true);
  A.clearAdminKey();
  assert.strictEqual(A.hasAdminKey(), false);
  A.setAdminKey('');
  assert.strictEqual(A.hasAdminKey(), false, 'an empty box is not a key');
});

test('the unlock window and the admin key are separate secrets', () => {
  const t0 = Date.UTC(2026, 11, 30, 10, 0, 0);
  A.close();
  A.setAdminKey('12345678');
  A.openWindow('E001', '481902', t0);
  A.close('timeout');
  assert.strictEqual(A.hasAdminKey(), true, 'a closed PIN window does not forget the admin key');
  A.clearAdminKey();
  A.openWindow('E001', '481902', t0);
  assert.strictEqual(A.isOpen(t0), true, 'and clearing the key does not shut the PIN window');
  A.close();
});
