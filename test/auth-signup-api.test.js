require('../test-support/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const authRoutes = require('../routes/auth');

function startServer(supabase, env) {
  if (env.invite === undefined) delete process.env.SIGNUP_INVITE_CODE; else process.env.SIGNUP_INVITE_CODE = env.invite;
  if (env.allowOpen) process.env.ALLOW_OPEN_SIGNUP = env.allowOpen; else delete process.env.ALLOW_OPEN_SIGNUP;
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes({ supabase }));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function signup(url, body) {
  return fetch(`${url}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

function baseSupabase({ priorCount, claimResult, claimError }) {
  const user = { id: 'user-1', email: 'new@school.edu', user_metadata: { full_name: 'New Teacher', role: 'teacher' }, created_at: '2026-01-01T00:00:00Z' };
  return {
    auth: {
      admin: {
        listUsers: async () => ({ data: { total: priorCount, users: priorCount ? [{}] : [] }, error: null }),
        createUser: async () => ({ data: { user }, error: null }),
        updateUserById: async (id, { user_metadata }) => ({ data: { user: { ...user, user_metadata } }, error: null }),
        getUserById: async (id) => ({ data: { user: { ...user, id } }, error: null })
      }
    },
    rpc: async (name) => {
      if (name === 'claim_first_admin') return { data: claimResult, error: claimError || null };
      if (name === 'consume_signup_code') return { data: null, error: { code: 'P0001', message: 'INVALID_CODE' } };
      if (name === 'release_signup_code') return { data: true, error: null };
      return { data: true, error: null };
    }
  };
}

const VALID = { full_name: 'New Teacher', email: 'new@school.edu', password: 'long-enough-password' };

test.afterEach(() => {
  delete process.env.SIGNUP_INVITE_CODE;
  delete process.env.ALLOW_OPEN_SIGNUP;
});

test('open signup is closed once accounts exist (no code configured)', async () => {
  const server = await startServer(baseSupabase({ priorCount: 3 }), { invite: undefined, allowOpen: '' });
  try {
    const res = await signup(`http://127.0.0.1:${server.address().port}`, VALID);
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.match(body.error, /closed/i);
  } finally {
    server.close();
  }
});

test('a valid signup code lets a teacher register', async () => {
  const server = await startServer(baseSupabase({ priorCount: 3, claimResult: false }), { invite: 'let-me-in', allowOpen: '' });
  try {
    const res = await signup(`http://127.0.0.1:${server.address().port}`, { ...VALID, invite_code: 'let-me-in' });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.user.role, 'teacher');
  } finally {
    server.close();
  }
});

test('a wrong signup code is rejected', async () => {
  const server = await startServer(baseSupabase({ priorCount: 3 }), { invite: 'let-me-in', allowOpen: '' });
  try {
    const res = await signup(`http://127.0.0.1:${server.address().port}`, { ...VALID, invite_code: 'nope' });
    assert.equal(res.status, 403);
  } finally {
    server.close();
  }
});

test('the very first account wins the admin claim atomically', async () => {
  const server = await startServer(baseSupabase({ priorCount: 0, claimResult: true }), { invite: undefined, allowOpen: '' });
  try {
    const res = await signup(`http://127.0.0.1:${server.address().port}`, VALID);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.user.role, 'admin');
  } finally {
    server.close();
  }
});

test('a simultaneous first signup that loses the claim stays teacher', async () => {
  const server = await startServer(baseSupabase({ priorCount: 0, claimResult: false }), { invite: undefined, allowOpen: '' });
  try {
    const res = await signup(`http://127.0.0.1:${server.address().port}`, VALID);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.user.role, 'teacher');
  } finally {
    server.close();
  }
});

test('ALLOW_OPEN_SIGNUP=true restores the old open behavior', async () => {
  const server = await startServer(baseSupabase({ priorCount: 3, claimResult: false }), { invite: undefined, allowOpen: 'true' });
  try {
    const res = await signup(`http://127.0.0.1:${server.address().port}`, VALID);
    assert.equal(res.status, 201);
  } finally {
    server.close();
  }
});
