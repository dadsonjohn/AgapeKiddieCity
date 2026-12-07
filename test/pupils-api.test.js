require('../test-support/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const pupilRoutes = require('../routes/pupils');

function startServer(supabase) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { id: 'u1', email: 'admin@example.com', full_name: 'Admin', role: 'admin' };
    next();
  });
  const requireAdmin = (req, res, next) => next();
  app.use('/api/pupils', pupilRoutes({ supabase, requireAdmin }));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function baseUrl(server) {
  return `http://127.0.0.1:${server.address().port}`;
}

// A small stateful Supabase stub good enough for the pupil write paths.
function stubSupabase() {
  return {
    from(table) {
      const state = { insertPayload: null };
      const self = {
        select: () => self,
        eq: () => self,
        or: () => self,
        order: () => self,
        limit: () => self,
        in: () => self,
        gte: () => self,
        lte: () => self,
        range: async () => ({ data: [], error: null }),
        insert: (rows) => { state.insertPayload = rows; return self; },
        update: () => self,
        delete: () => self,
        upsert: () => self,
        single: async () => ({
          data: state.insertPayload ? { id: 42, ...state.insertPayload } : { id: 42 },
          error: null
        }),
        maybeSingle: async () => ({ data: null, error: null }),
        then: (resolve) => resolve({ data: [], error: null })
      };
      return self;
    }
  };
}

test('POST /api/pupils rejects a guardian phone that is not 10 digits', async () => {
  const server = await startServer(stubSupabase());
  try {
    const res = await fetch(`${baseUrl(server)}/api/pupils`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Ama Test', section: 'Kindergarten', class_level: 'Kindergarten 1',
        guardian_name: 'Kofi Test', guardian_phone: '055 123 4567', enrollment_status: 'Active'
      })
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /10 digits/);
  } finally {
    server.close();
  }
});

test('POST /api/pupils rejects an invalid birthday', async () => {
  const server = await startServer(stubSupabase());
  try {
    const res = await fetch(`${baseUrl(server)}/api/pupils`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Ama Test', section: 'Kindergarten', class_level: 'Kindergarten 1',
        guardian_name: 'Kofi Test', guardian_phone: '0551234567',
        date_of_birth: '2026-02-30', enrollment_status: 'Active'
      })
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('POST /api/pupils rejects an enrollment_status outside the whitelist (stored-XSS guard)', async () => {
  const server = await startServer(stubSupabase());
  try {
    const res = await fetch(`${baseUrl(server)}/api/pupils`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Ama Test', section: 'Kindergarten', class_level: 'Kindergarten 1',
        guardian_name: 'Kofi Test', guardian_phone: '0551234567',
        enrollment_status: 'Active" onmouseover="alert(1)'
      })
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /Enrollment status/);
  } finally {
    server.close();
  }
});

test('POST /api/pupils accepts a valid pupil', async () => {
  const server = await startServer(stubSupabase());
  try {
    const res = await fetch(`${baseUrl(server)}/api/pupils`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Ama Test', section: 'Kindergarten', class_level: 'Kindergarten 1',
        guardian_name: 'Kofi Test', guardian_phone: '0551234567', enrollment_status: 'Active'
      })
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.full_name, 'Ama Test');
    assert.equal(body.enrollment_status, 'Active');
  } finally {
    server.close();
  }
});

test('PUT /api/pupils/:id rejects a bogus enrollment_status', async () => {
  const server = await startServer(stubSupabase());
  try {
    const res = await fetch(`${baseUrl(server)}/api/pupils/42`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Ama Test', section: 'Kindergarten', class_level: 'Kindergarten 1',
        guardian_name: 'Kofi Test', guardian_phone: '0551234567',
        enrollment_status: '<img src=x onerror=alert(1)>'
      })
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});
