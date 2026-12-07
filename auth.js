const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const COOKIE_NAME = 'agape_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

// Sign the session cookie with a dedicated secret when available. Falling back
// to the Supabase secret keeps existing deployments working without new env vars.
const sessionSecret = process.env.SESSION_SECRET
  || process.env.SUPABASE_SECRET_KEY
  || process.env.SUPABASE_SERVICE_ROLE_KEY
  || '';

if (!sessionSecret) {
  console.warn('[Auth] SESSION_SECRET (or SUPABASE_SECRET_KEY) is not set. Login sessions cannot be signed.');
} else if (!process.env.SESSION_SECRET) {
  const level = (process.env.NODE_ENV === 'production' || process.env.VERCEL) ? 'ERROR' : 'WARN';
  console.warn(`[Auth] ${level}: SESSION_SECRET is not set; sessions are signed with the Supabase secret key. Set SESSION_SECRET to a long random string.`);
}

// Password checks go through the publishable/anon client. Admin user
// management uses the service client in supabase.js. Created lazily so that
// a missing configuration does not crash the whole process at require time
// (Vercel would surface an opaque FUNCTION_INVOCATION_FAILED instead of JSON).
const authKey = process.env.SUPABASE_PUBLISHABLE_KEY
  || process.env.SUPABASE_ANON_KEY
  || process.env.SUPABASE_SECRET_KEY;

let authClient = null;
try {
  if (process.env.SUPABASE_URL && authKey) {
    authClient = createClient(process.env.SUPABASE_URL, authKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false
      }
    });
  } else {
    console.error('[Auth] SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY are not set. Login is unavailable.');
  }
} catch (err) {
  console.error('[Auth] Could not create the auth client: ' + (err && err.message ? err.message : err));
}

function sign(value) {
  return crypto.createHmac('sha256', sessionSecret).update(value).digest('base64url');
}

function createSessionToken(user) {
  const payload = Buffer.from(JSON.stringify({
    uid: user.id,
    email: user.email,
    full_name: user.full_name,
    role: user.role,
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
  })).toString('base64url');

  return `${payload}.${sign(payload)}`;
}

function verifySessionToken(token) {
  if (!token || !sessionSecret) return null;

  const [payload, signature] = String(token).split('.');
  if (!payload || !signature) return null;

  const expected = sign(payload);
  const provided = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);

  if (provided.length !== expectedBuffer.length
    || !crypto.timingSafeEqual(provided, expectedBuffer)) {
    return null;
  }

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    if (!data.uid || !data.role) return null;

    return {
      id: data.uid,
      email: data.email || '',
      full_name: data.full_name || data.email || '',
      role: data.role === 'admin' ? 'admin' : 'teacher'
    };
  } catch (err) {
    return null;
  }
}

function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;

  String(header).split(';').forEach(part => {
    const index = part.indexOf('=');
    if (index === -1) return;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key) return;
    try {
      cookies[key] = decodeURIComponent(value);
    } catch (err) {
      cookies[key] = value;
    }
  });

  return cookies;
}

function cookieAttributes(req) {
  const secure = req.secure
    || req.headers['x-forwarded-proto'] === 'https'
    || process.env.NODE_ENV === 'production'
    || Boolean(process.env.VERCEL);

  return `Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

function setSessionCookie(res, user, req) {
  const token = createSessionToken(user);
  res.append(
    'Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(token)}; Max-Age=${SESSION_TTL_SECONDS}; ${cookieAttributes(req)}`
  );
}

function clearSessionCookie(res, req) {
  res.append('Set-Cookie', `${COOKIE_NAME}=; Max-Age=0; ${cookieAttributes(req)}`);
}

function attachUser(req, res, next) {
  const cookies = parseCookies(req.headers.cookie);
  req.user = verifySessionToken(cookies[COOKIE_NAME]);
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Please log in to continue.' });
  }
  next();
}

// Cookie-only admin check. Kept for backwards compatibility; prefer
// makeRequireAdmin(supabase) (see below) for destructive and financial routes,
// because a signed cookie can describe a role the account no longer has.
function requireAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Please log in to continue.' });
  }
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only an administrator can do that.' });
  }
  next();
}

// Builds an admin guard that re-reads the caller's role from Supabase Auth on
// every request. Demoting or deleting an account takes effect immediately
// instead of at cookie expiry (up to 7 days later). Fails closed: if the role
// cannot be verified, the request is rejected.
function makeRequireAdmin(supabase) {
  return async function requireAdminFresh(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: 'Please log in to continue.' });
    }

    if (!supabase) {
      return res.status(503).json({ error: 'The database is not configured. See .env.example.', setupRequired: true });
    }

    try {
      const { data, error } = await supabase.auth.admin.getUserById(req.user.id);
      if (error || !data || !data.user) {
        return res.status(401).json({ error: 'Your account is no longer available. Please log in again.' });
      }

      const metadata = data.user.user_metadata || {};
      if (metadata.role !== 'admin') {
        return res.status(403).json({ error: 'Only an administrator can do that.' });
      }

      req.user = {
        ...req.user,
        email: data.user.email || req.user.email,
        full_name: metadata.full_name || req.user.full_name,
        role: 'admin'
      };
      return next();
    } catch (err) {
      console.error('[Auth] Could not verify the caller’s role:', err && err.message ? err.message : err);
      return res.status(503).json({ error: 'Could not verify your account role right now. Please try again.' });
    }
  };
}

module.exports = {
  COOKIE_NAME,
  authClient,
  createSessionToken,
  verifySessionToken,
  parseCookies,
  setSessionCookie,
  clearSessionCookie,
  attachUser,
  requireAuth,
  requireAdmin,
  makeRequireAdmin
};
