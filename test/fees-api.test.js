require('../test-support/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const feeRoutes = require('../routes/fees');

const PAID_UP_INVOICE = {
  id: 1, pupil_id: 5, term: '1', academic_year: '2026',
  description: 'Fees', amount_billed: 100, amount_paid: 100, status: 'Paid',
  pupil: { full_name: 'Ama Mensah', section: 'Primary', class_level: 'Primary 1' }
};

function startServer(supabase) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { id: 'u1', email: 'admin@example.com', full_name: 'Admin', role: 'admin' };
    next();
  });
  app.use('/api/fees', feeRoutes({ supabase }));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function url(server) {
  return `http://127.0.0.1:${server.address().port}`;
}

function postJSON(fetchUrl, body) {
  return fetch(fetchUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

// Invoice reads resolve to PAID_UP_INVOICE (nothing owed).
function fallbackSupabase() {
  const self = {
    select: () => self,
    eq: () => self,
    or: () => self,
    order: () => self,
    limit: () => self,
    in: () => self,
    maybeSingle: async () => ({ data: PAID_UP_INVOICE, error: null }),
    single: async () => ({ data: PAID_UP_INVOICE, error: null }),
    then: (resolve) => resolve({ data: [], error: null })
  };
  return {
    rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.record_payment' } }),
    from: () => self
  };
}

test('POST /api/fees rejects a negative invoice amount', async () => {
  const server = await startServer({
    from: () => { throw new Error('database must not be reached for invalid input'); }
  });
  try {
    const res = await postJSON(`${url(server)}/api/fees`, {
      pupil_id: 1, term: '1', academic_year: '2026', amount_billed: -50
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('POST /:id/payments rejects overpayment when the DB function is missing (fallback path)', async () => {
  const server = await startServer(fallbackSupabase());
  try {
    const res = await postJSON(`${url(server)}/api/fees/1/payments`, { amount_paid: 25 });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /outstanding balance/);
  } finally {
    server.close();
  }
});

test('POST /:id/payments rejects overpayment reported by the DB function', async () => {
  const supabase = {
    rpc: async () => ({ data: null, error: { code: 'P0001', message: 'OVERPAYMENT:0.00' } }),
    from: () => { throw new Error('invoice read should not happen when the RPC rejects the payment'); }
  };
  const server = await startServer(supabase);
  try {
    const res = await postJSON(`${url(server)}/api/fees/1/payments`, { amount_paid: 25 });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /outstanding balance/);
  } finally {
    server.close();
  }
});

test('POST /:id/payments returns the saved receipt on the happy path (RPC)', async () => {
  const receipt = { id: 9, receipt_number: 'AKC-20261207-0001', amount_paid: 100 };
  const updatedInvoice = { ...PAID_UP_INVOICE, amount_paid: 100, status: 'Paid' };
  const supabase = {
    rpc: async () => ({ data: { invoice_id: 1, receipt, setup_required: false }, error: null }),
    from: () => ({
      select: () => ({
        eq: () => ({
          single: async () => ({ data: updatedInvoice, error: null })
        })
      })
    })
  };
  const server = await startServer(supabase);
  try {
    const res = await postJSON(`${url(server)}/api/fees/1/payments`, { amount_paid: 100 });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.receipt.receipt_number, 'AKC-20261207-0001');
    assert.equal(body.invoice.balance_due, 0);
  } finally {
    server.close();
  }
});

test('POST /bulk skips (pupil_id, term, academic_year) duplicates atomically, with plain-insert fallback', async () => {
  const calls = [];
  const supabase = {
    from(table) {
      const state = { upsertError: null, inserted: null };
      const self = {
        select: () => self,
        eq: () => self,
        or: () => self,
        order: () => self,
        limit: () => self,
        in: () => self,
        upsert: (rows, opts) => { calls.push(['upsert', rows.length]); state.upsertError = { code: '42P10', message: 'there is no unique or exclusion constraint matching the ON CONFLICT specification' }; return self; },
        insert: (rows) => { calls.push(['insert', rows.length]); state.inserted = rows.map((_, i) => ({ id: 100 + i })); state.upsertError = null; return self; },
        single: async () => ({ data: {}, error: null }),
        maybeSingle: async () => ({ data: null, error: null }),
        then: (resolve) => {
          if (table === 'pupils') return resolve({ data: [{ id: 1 }, { id: 2 }], error: null });
          if (state.upsertError) return resolve({ data: null, error: state.upsertError });
          if (state.inserted) return resolve({ data: state.inserted, error: null });
          return resolve({ data: [], error: null }); // existing invoices check: nobody billed yet
        }
      };
      return self;
    }
  };
  const server = await startServer(supabase);
  try {
    const res = await postJSON(`${url(server)}/api/fees/bulk`, {
      target: 'Primary', term: '1', academic_year: '2026', amount_billed: 500, description: 'Fees'
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.created, 2);
    assert.equal(body.skipped, 0);
    assert.deepEqual(calls.map(c => c[0]), ['upsert', 'insert']); // upsert first, fallback on missing index
  } finally {
    server.close();
  }
});
