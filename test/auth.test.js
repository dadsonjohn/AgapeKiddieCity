require('../test-support/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const {
  createSessionToken, verifySessionToken, parseCookies,
  requireAuth, requireAdmin, makeRequireAdmin
} = require('../auth');

const SECRET = process.env.SESSION_SECRET;

function mockRes() {
  const res = {};
  res.statusCode = null;
  res.body = null;
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (obj) => { res.body = obj; return res; };
  return res;
}

test('session token round-trips and preserves role', () => {
  const token = createSessionToken({ id: 'u1', email: 'a@b.c', full_name: 'Ama', role: 'teacher' });
  const user = verifySessionToken(token);
  assert.equal(user.id, 'u1');
  assert.equal(user.role, 'teacher');
  assert.equal(user.email, 'a@b.c');
});

test('tampered signature is rejected', () => {
  const token = createSessionToken({ id: 'u1', email: 'a@b.c', full_name: 'Ama', role: 'admin' });
  const [payload, signature] = token.split('.');
  const forged = payload + '.' + signature.replace(/.$/, signature.endsWith('A') ? 'B' : 'A');
  assert.equal(verifySessionToken(forged), null);
});

test('expired tokens are rejected', () => {
  const payload = Buffer.from(JSON.stringify({
    uid: 'u1', email: 'a@b.c', role: 'admin', exp: Math.floor(Date.now() / 1000) - 60
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  assert.equal(verifySessionToken(`${payload}.${signature}`), null);
});

test('parseCookies handles multiple and broken values', () => {
  const cookies = parseCookies('a=1; b=two%20words; broken; %bad%=oops; c=three');
  assert.equal(cookies.a, '1');
  assert.equal(cookies.b, 'two words');
  assert.equal(cookies.c, 'three');
  assert.equal(cookies.broken, undefined);
});

test('requireAuth blocks anonymous requests', () => {
  const res = mockRes();
  let called = false;
  requireAuth({ headers: {} }, res, () => { called = true; });
  assert.equal(res.statusCode, 401);
  assert.equal(called, false);
});

test('requireAuth lets signed-in users through', () => {
  const res = mockRes();
  let called = false;
  requireAuth({ user: { id: 'u1', role: 'teacher' } }, res, () => { called = true; });
  assert.equal(called, true);
});

test('strict admin guard trusts fresh role from Supabase Auth, not the cookie', async () => {
  const adminRes = mockRes();
  const teacherRes = mockRes();
  const errorRes = mockRes();
  const supabase = {
    auth: {
      admin: {
        getUserById: async (id) => {
          if (id === 'admin-id') return { data: { user: { id, email: 'x@y.z', user_metadata: { role: 'admin', full_name: 'Boss' } } }, error: null };
          if (id === 'gone-id') return { data: { user: null }, error: { message: 'not found' } };
          if (id === 'boom-id') throw new Error('network down');
          return { data: { user: { id, email: 't@y.z', user_metadata: { role: 'teacher' } } }, error: null };
        }
      }
    }
  };
  const guard = makeRequireAdmin(supabase);

  let nextCalled = false;
  await guard({ user: { id: 'admin-id', role: 'admin' } }, adminRes, () => { nextCalled = true; });
  assert.equal(nextCalled, true);

  nextCalled = false;
  await guard({ user: { id: 'teacher-id', role: 'admin' } }, teacherRes, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(teacherRes.statusCode, 403);

  await guard({ user: { id: 'gone-id', role: 'admin' } }, errorRes, () => {});
  assert.equal(errorRes.statusCode, 401);

  const boomRes = mockRes();
  await guard({ user: { id: 'boom-id', role: 'admin' } }, boomRes, () => {});
  assert.equal(boomRes.statusCode, 503);
});
