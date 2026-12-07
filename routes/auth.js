const express = require('express');
const crypto = require('crypto');
const {
  authClient,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
  makeRequireAdmin
} = require('../auth');
const { fail, parseId, isMissingTable, isMissingFunction } = require('./helpers');

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normaliseName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function mapUser(user) {
  const metadata = user.user_metadata || {};
  return {
    id: user.id,
    email: user.email || '',
    full_name: metadata.full_name || user.email || '',
    role: metadata.role === 'admin' ? 'admin' : 'teacher',
    created_at: user.created_at || null,
    last_sign_in_at: user.last_sign_in_at || null,
    signup_code: metadata.signup_code || null,
    signup_code_id: metadata.signup_code_id != null ? String(metadata.signup_code_id) : null
  };
}

// Unambiguous alphabet (no 0/O, 1/I/L) so codes can be read out over the phone.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function generateSignupCode() {
  const part = () => Array.from(crypto.randomBytes(4), b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  return `AKC-${part()}-${part()}`;
}

async function listAllUsers(supabase) {
  const users = [];
  let page = 1;

  while (true) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;

    const batch = data.users || [];
    users.push(...batch);

    if (!data.nextPage || batch.length === 0) break;
    page = data.nextPage;
  }

  return users;
}

// Counts accounts in Supabase Auth. Fails closed: when the count cannot be
// determined we report that accounts exist, which closes open signup rather
// than letting strangers create accounts.
async function countUsers(supabase) {
  const { data, error } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1 });
  if (error) {
    console.error('[Auth] Could not count users:', error.message || error);
    return 1;
  }
  if (typeof data.total === 'number') return data.total;
  return (data.users || []).length;
}

function isMissingRpc(error) {
  if (!error) return false;
  if (error.code === 'PGRST202') return true;
  return /could not find the function/i.test(String(error.message || ''));
}

async function promoteToAdmin(supabase, user) {
  const { error } = await supabase.auth.admin.updateUserById(user.id, {
    user_metadata: { ...(user.user_metadata || {}), role: 'admin' }
  });
  if (error) {
    console.error('[Auth] Could not set the role on the new account:', error.message || error);
    return false;
  }
  return true;
}

// The very first account becomes the administrator. The claim happens inside
// Postgres (supabase/apply-fixes.sql) under a row lock, so two simultaneous
// signups on an empty database cannot both become admin. When the migration
// is missing, fall back to the previous behaviour.
async function resolveSignupRole(supabase, priorCount, user) {
  if (priorCount !== 0) return 'teacher';

  const { data, error } = await supabase.rpc('claim_first_admin', { p_user_id: user.id });
  const claimed = !error && data === true;
  const rpcMissing = error && isMissingRpc(error);

  if (!claimed && !rpcMissing) {
    if (error) console.error('[Auth] claim_first_admin failed; keeping the account as teacher.', error);
    return 'teacher';
  }

  const promoted = await promoteToAdmin(supabase, user);
  if (promoted) return 'admin';

  if (claimed) {
    // Give the claim back so the next signup can try again.
    try {
      await supabase.rpc('release_first_admin', { p_user_id: user.id });
    } catch (releaseErr) {
      console.error('[Auth] Could not release the first-admin claim:', releaseErr && releaseErr.message);
    }
  }
  return 'teacher';
}

module.exports = ({ supabase }) => {
  const router = express.Router();
  // Team management is destructive, so the caller's role is re-checked against
  // Supabase Auth on every request instead of trusting the 7-day cookie.
  const requireAdmin = makeRequireAdmin(supabase);

  // Create an account. Open signup is disabled by default: once at least one
  // account exists, a signup code (SIGNUP_INVITE_CODE) is required unless the
  // deployment explicitly sets ALLOW_OPEN_SIGNUP=true. The very first account
  // becomes the administrator; every later account is a teacher.
  router.post('/signup', async (req, res) => {
    try {
      const fullName = normaliseName(req.body.full_name);
      const email = String(req.body.email || '').trim().toLowerCase();
      const password = String(req.body.password || '');

      if (!fullName) {
        return res.status(400).json({ error: 'Please enter your full name.' });
      }
      if (!EMAIL_PATTERN.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }
      if (password.length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters.' });
      }
      if (password.length > 72) {
        return res.status(400).json({ error: 'Password must be 72 characters or fewer.' });
      }

      const priorCount = await countUsers(supabase);
      const inviteCode = process.env.SIGNUP_INVITE_CODE;
      const allowOpen = /^(1|true|yes)$/i.test(String(process.env.ALLOW_OPEN_SIGNUP || ''));
      const enteredCode = String(req.body.invite_code || '').trim();
      let dynamicCode = null; // { id, code, role } when a database code is consumed

      if (priorCount > 0 && !allowOpen) {
        // The static SIGNUP_INVITE_CODE keeps working as a teacher-role fallback;
        // database codes take precedence and carry their own role.
        if (!enteredCode) {
          return res.status(403).json({ error: 'Sign ups are closed. Ask the administrator for a signup code.' });
        }
        const legacyMatch = Boolean(inviteCode) && enteredCode === inviteCode;
        if (!legacyMatch) {
          const { data: consumed, error: consumeError } = await supabase.rpc('consume_signup_code', { p_code: enteredCode });
          if (consumeError) {
            if (isMissingFunction(consumeError)) {
              // Migration not applied yet: only the static code can work.
              return res.status(403).json({ error: 'Invalid signup code.' });
            }
            if (consumeError.code === 'P0001' || /INVALID_CODE/i.test(String(consumeError.message || ''))) {
              return res.status(403).json({ error: 'Invalid signup code.' });
            }
            console.error('[Auth] Could not verify the signup code:', consumeError);
            return res.status(503).json({ error: 'Could not verify the signup code right now. Please try again.' });
          }
          dynamicCode = consumed;
        }
      }

      const metadata = { full_name: fullName, role: dynamicCode ? dynamicCode.role : 'teacher' };
      if (dynamicCode) {
        metadata.signup_code_id = String(dynamicCode.id);
        metadata.signup_code = dynamicCode.code;
      }

      const { data, error } = await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: metadata
      });

      if (error) {
        // Account creation failed after the code was consumed: give the code back.
        if (dynamicCode) {
          try {
            await supabase.rpc('release_signup_code', { p_code: dynamicCode.code });
          } catch (releaseErr) {
            console.error('[Auth] Could not release the signup code:', releaseErr && releaseErr.message);
          }
        }
        const message = /already|registered|exists/i.test(error.message || '')
          ? 'An account with this email already exists.'
          : error.message || 'Could not create the account.';
        return res.status(400).json({ error: message });
      }

      if (dynamicCode) {
        // Best effort: stamp the code with the new account id. The Team page
        // joins on user_metadata.signup_code_id, so a failure here is harmless.
        try {
          await supabase.from('signup_codes').update({ consumed_by: data.user.id }).eq('id', dynamicCode.id);
        } catch (stampErr) {
          console.error('[Auth] Could not stamp the signup code:', stampErr && stampErr.message);
        }
      }

      const role = dynamicCode ? dynamicCode.role : await resolveSignupRole(supabase, priorCount, data.user);
      const user = { id: data.user.id, email, full_name: fullName, role };
      setSessionCookie(res, user, req);
      res.status(201).json({ user });
    } catch (err) {
      fail(res, err, 'Failed to create account');
    }
  });

  // Log in with email and password.
  router.post('/login', async (req, res) => {
    try {
      const email = String(req.body.email || '').trim().toLowerCase();
      const password = String(req.body.password || '');

      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required.' });
      }

      if (!authClient) {
        return res.status(503).json({ error: 'Sign-in is not configured on the server. See .env.example.' });
      }

      const { data, error } = await authClient.auth.signInWithPassword({ email, password });
      if (error || !data || !data.user) {
        return res.status(401).json({ error: 'Incorrect email or password.' });
      }

      const user = mapUser(data.user);
      setSessionCookie(res, user, req);
      res.json({ user });
    } catch (err) {
      fail(res, err, 'Failed to log in');
    }
  });

  router.post('/logout', (req, res) => {
    clearSessionCookie(res, req);
    res.json({ ok: true });
  });

  router.get('/me', requireAuth, (req, res) => {
    res.json({ user: req.user });
  });

  // Admin-only: generate a single-use signup code scoped to a role.
  router.post('/signup-codes', requireAdmin, async (req, res) => {
    try {
      const role = String(req.body.role || '');
      const label = String(req.body.label || '').trim().slice(0, 80);
      if (!['admin', 'teacher'].includes(role)) {
        return res.status(400).json({ error: 'Role must be admin or teacher.' });
      }

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const code = generateSignupCode();
        const { data, error } = await supabase.from('signup_codes')
          .insert({
            code,
            role,
            label: label || null,
            created_by: req.user.id,
            created_by_email: req.user.email || null
          })
          .select('id, code, role, label, created_at')
          .single();

        if (!error) return res.status(201).json({ code: data });
        if (error.code === '23505') continue; // unique collision: regenerate
        if (isMissingTable(error)) {
          return res.status(503).json({ error: 'Signup codes are not set up yet. Apply supabase/signup-codes.sql.', setupRequired: true });
        }
        throw error;
      }

      return res.status(500).json({ error: 'Could not generate a unique code. Please try again.' });
    } catch (err) {
      fail(res, err, 'Failed to create the signup code');
    }
  });

  // Admin-only: list codes and the account that consumed each one.
  router.get('/signup-codes', requireAdmin, async (req, res) => {
    try {
      const { data: codes, error } = await supabase.from('signup_codes')
        .select('id, code, role, label, created_at, created_by_email, consumed_at, consumed_by, revoked_at')
        .order('created_at', { ascending: false })
        .limit(200);
      if (error) {
        if (isMissingTable(error)) {
          return res.status(503).json({ error: 'Signup codes are not set up yet. Apply supabase/signup-codes.sql.', setupRequired: true });
        }
        throw error;
      }

      const users = await listAllUsers(supabase);
      const accountsByCodeId = {};
      users.forEach(user => {
        const metadata = user.user_metadata || {};
        if (metadata.signup_code_id != null) {
          const key = String(metadata.signup_code_id);
          (accountsByCodeId[key] = accountsByCodeId[key] || []).push(mapUser(user));
        }
      });

      const result = (codes || []).map(code => ({
        ...code,
        accounts: accountsByCodeId[String(code.id)] || []
      }));
      res.json({ codes: result });
    } catch (err) {
      fail(res, err, 'Failed to load the signup codes');
    }
  });

  // Admin-only: revoke an unused code. Already-used codes cannot be revoked.
  router.post('/signup-codes/:id/revoke', requireAdmin, async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (!id) return res.status(400).json({ error: 'Invalid code id.' });

      const { data, error } = await supabase.from('signup_codes')
        .update({ revoked_at: new Date().toISOString() })
        .eq('id', id)
        .is('consumed_at', null)
        .is('revoked_at', null)
        .select('id')
        .maybeSingle();
      if (error) {
        if (isMissingTable(error)) {
          return res.status(503).json({ error: 'Signup codes are not set up yet. Apply supabase/signup-codes.sql.', setupRequired: true });
        }
        throw error;
      }
      if (data) return res.json({ ok: true });

      // Nothing was updated: work out why, so the admin gets a useful answer.
      const { data: existing, error: lookupError } = await supabase.from('signup_codes')
        .select('id, consumed_at, revoked_at')
        .eq('id', id)
        .maybeSingle();
      if (lookupError) throw lookupError;
      if (!existing) return res.status(404).json({ error: 'Code not found.' });
      if (existing.consumed_at) return res.status(400).json({ error: 'This code has already been used.' });
      return res.json({ ok: true }); // already revoked; keep this idempotent
    } catch (err) {
      fail(res, err, 'Failed to revoke the code');
    }
  });

  // Admin-only: list accounts.
  router.get('/users', requireAdmin, async (req, res) => {
    try {
      const users = await listAllUsers(supabase);
      res.json({ users: users.map(mapUser) });
    } catch (err) {
      fail(res, err, 'Failed to load accounts');
    }
  });

  // Admin-only: promote/demote an account.
  router.patch('/users/:id', requireAdmin, async (req, res) => {
    try {
      const role = String(req.body.role || '');
      if (!['admin', 'teacher'].includes(role)) {
        return res.status(400).json({ error: 'Role must be admin or teacher.' });
      }
      if (req.params.id === req.user.id) {
        return res.status(400).json({ error: 'You cannot change your own role.' });
      }

      const users = await listAllUsers(supabase);
      const target = users.find(user => user.id === req.params.id);
      if (!target) return res.status(404).json({ error: 'Account not found.' });

      const targetRole = target.user_metadata && target.user_metadata.role === 'admin'
        ? 'admin'
        : 'teacher';
      const adminCount = users.filter(user => user.user_metadata && user.user_metadata.role === 'admin').length;

      if (targetRole === 'admin' && role !== 'admin' && adminCount <= 1) {
        return res.status(400).json({ error: 'At least one administrator is required.' });
      }

      const { data, error } = await supabase.auth.admin.updateUserById(target.id, {
        user_metadata: { ...(target.user_metadata || {}), role }
      });
      if (error) throw error;

      res.json({ user: mapUser(data.user) });
    } catch (err) {
      fail(res, err, 'Failed to update account');
    }
  });

  // Admin-only: remove an account.
  router.delete('/users/:id', requireAdmin, async (req, res) => {
    try {
      if (req.params.id === req.user.id) {
        return res.status(400).json({ error: 'You cannot delete your own account.' });
      }

      const users = await listAllUsers(supabase);
      const target = users.find(user => user.id === req.params.id);
      if (!target) return res.status(404).json({ error: 'Account not found.' });

      const targetIsAdmin = target.user_metadata && target.user_metadata.role === 'admin';
      const adminCount = users.filter(user => user.user_metadata && user.user_metadata.role === 'admin').length;
      if (targetIsAdmin && adminCount <= 1) {
        return res.status(400).json({ error: 'At least one administrator is required.' });
      }

      const { error } = await supabase.auth.admin.deleteUser(target.id);
      if (error) throw error;

      res.json({ ok: true });
    } catch (err) {
      fail(res, err, 'Failed to delete account');
    }
  });

  return router;
};
