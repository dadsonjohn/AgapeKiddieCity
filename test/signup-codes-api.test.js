require('../test-support/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createSessionToken, attachUser } = require('../auth');
const authRoutes = require('../routes/auth');

const ADMIN = { id: 'admin-1', email: 'admin@school.edu', full_name: 'Boss Admin', role: 'admin' };

function adminCookie() {
  return `agape_session=${encodeURIComponent(createSessionToken(ADMIN))}`;
}

function startServer(supabase) {
  const app = express();
  app.use(express.json());
  app.use(attachUser);
  app.use('/api/auth', authRoutes({ supabase }));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// Chainable query-builder fake for supabase.from('signup_codes').
// table: initial rows; tracks inserts/updates so tests can assert.
function makeSignupCodesTable(table) {
  const state = { rows: [...table], inserted: [], updated: [] };
  const builder = {
    insert(rows) {
      const row = Array.isArray(rows) ? rows[0] : rows;
      const record = { id: state.rows.length + 1, created_at: '2026-12-07T00:00:00Z', consumed_at: null, consumed_by: null, revoked_at: null, ...row };
      state.inserted.push(record);
      state.rows.push(record);
      return {
        select: () => ({
          single: async () => {
            if (state.failInsertWith) return { data: null, error: state.failInsertWith };
            return { data: record, error: null };
          }
        })
      };
    },
    select() {
      const chain = {
        order: () => ({ limit: async () => ({ data: state.rows, error: null }) }),
        eq: () => chain,
        maybeSingle: async () => ({ data: state.rows[0] || null, error: null })
      };
      return chain;
    },
    update(values) {
      state.updated.push(values);
      const chain = {
        eq: () => chain,
        is: () => chain,
        select: () => ({ maybeSingle: async () => ({ data: state.updated.length ? { id: 1 } : null, error: null }) })
      };
      return chain;
    }
  };
  return { builder, state };
}

function makeSupabase({ table, users = [], rpcImpl, priorCount = 3 }) {
  const signupCodes = makeSignupCodesTable(table);
  const created = [];
  const released = [];

  const supabase = {
    auth: {
      admin: {
        listUsers: async () => ({ data: { total: priorCount, users, nextPage: null }, error: null }),
        getUserById: async () => ({
          data: { user: { ...ADMIN, user_metadata: { full_name: ADMIN.full_name, role: 'admin' } } },
          error: null
        }),
        createUser: async (args) => {
          if (users.find(u => u.email === args.email)) {
            return { data: { user: null }, error: { message: 'User already registered' } };
          }
          const user = {
            id: `new-${created.length + 1}`,
            email: args.email,
            created_at: '2026-12-07T00:00:00Z',
            user_metadata: args.user_metadata
          };
          created.push({ args, user });
          return { data: { user }, error: null };
        },
        updateUserById: async (id, { user_metadata }) => ({
          data: { user: { id, user_metadata } },
          error: null
        }),
        deleteUser: async () => ({ error: null })
      }
    },
    rpc: async (name, args) => {
      if (rpcImpl && rpcImpl[name]) return rpcImpl[name](args);
      if (name === 'consume_signup_code') return { data: null, error: { code: 'P0001', message: 'INVALID_CODE' } };
      if (name === 'release_signup_code') { released.push(args.p_code); return { data: true, error: null }; }
      if (name === 'claim_first_admin') return { data: false, error: null };
      return { data: true, error: null };
    },
    from(tableName) {
      if (tableName === 'signup_codes') return signupCodes.builder;
      throw new Error(`Unexpected table: ${tableName}`);
    }
  };

  return { supabase, signupCodes, created, released };
}

test('admin can generate a single-use code for each role', async () => {
  const { supabase, signupCodes } = makeSupabase({ table: [] });
  const server = await startServer(supabase);
  try {
    for (const role of ['teacher', 'admin']) {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/signup-codes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie() },
        body: JSON.stringify({ role, label: role === 'admin' ? 'School owner' : '' })
      });
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.match(body.code.code, /^AKC-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      assert.equal(body.code.role, role);
    }
    assert.equal(signupCodes.state.inserted.length, 2);
  } finally {
    server.close();
  }
});

test('generating a code rejects a bad role', async () => {
  const { supabase } = makeSupabase({ table: [] });
  const server = await startServer(supabase);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/signup-codes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie() },
      body: JSON.stringify({ role: 'superadmin' })
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('generating a code requires an admin', async () => {
  const { supabase } = makeSupabase({ table: [] });
  const server = await startServer(supabase);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/signup-codes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'teacher' })
    });
    assert.equal(res.status, 401);
  } finally {
    server.close();
  }
});

test('codes list groups the account that consumed each code', async () => {
  const table = [
    { id: 7, code: 'AKC-AAAA-BBBB', role: 'teacher', label: null, created_at: '2026-12-01T00:00:00Z', consumed_at: '2026-12-02T00:00:00Z', consumed_by: 'user-9', revoked_at: null, created_by_email: ADMIN.email }
  ];
  const users = [
    { id: 'user-9', email: 'kojo@school.edu', created_at: '2026-12-02T00:00:00Z', user_metadata: { full_name: 'Kojo Teacher', role: 'teacher', signup_code_id: '7', signup_code: 'AKC-AAAA-BBBB' } }
  ];
  const { supabase } = makeSupabase({ table, users, priorCount: users.length + 1 });
  const server = await startServer(supabase);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/signup-codes`, {
      headers: { Cookie: adminCookie() }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.codes.length, 1);
    assert.equal(body.codes[0].accounts.length, 1);
    assert.equal(body.codes[0].accounts[0].email, 'kojo@school.edu');
  } finally {
    server.close();
  }
});

test('signup with an admin-role code creates an admin account', async () => {
  const { supabase, created } = makeSupabase({
    table: [],
    rpcImpl: {
      consume_signup_code: () => Promise.resolve({
        data: { id: 42, code: 'AKC-ADMN-0001', role: 'admin' },
        error: null
      })
    }
  });
  const server = await startServer(supabase);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name: 'New Boss', email: 'boss2@school.edu', password: 'long-enough-password', invite_code: 'AKC-ADMN-0001' })
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.user.role, 'admin');
    assert.equal(created.length, 1);
    assert.equal(created[0].args.user_metadata.role, 'admin');
    assert.equal(created[0].args.user_metadata.signup_code_id, '42');
    assert.equal(created[0].args.user_metadata.signup_code, 'AKC-ADMN-0001');
  } finally {
    server.close();
  }
});

test('signup with an unknown code is rejected and no account is created', async () => {
  const { supabase, created } = makeSupabase({ table: [] });
  const server = await startServer(supabase);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name: 'Sneaky', email: 'sneaky@school.edu', password: 'long-enough-password', invite_code: 'AKC-FAKE-0000' })
    });
    assert.equal(res.status, 403);
    assert.equal(created.length, 0);
  } finally {
    server.close();
  }
});

test('a consumed code is released when account creation fails', async () => {
  const users = [{ id: 'existing', email: 'boss2@school.edu', user_metadata: { full_name: 'Existing', role: 'teacher' } }];
  const { supabase, released } = makeSupabase({
    table: [],
    users,
    rpcImpl: {
      consume_signup_code: () => Promise.resolve({
        data: { id: 43, code: 'AKC-TEAC-0001', role: 'teacher' },
        error: null
      })
    }
  });
  const server = await startServer(supabase);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name: 'Duplicate', email: 'boss2@school.edu', password: 'long-enough-password', invite_code: 'AKC-TEAC-0001' })
    });
    assert.equal(res.status, 400);
    assert.deepEqual(released, ['AKC-TEAC-0001']);
  } finally {
    server.close();
  }
});
