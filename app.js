const express = require('express');
const path = require('path');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const { supabase, checkConnection } = require('./supabase');
const { attachUser, requireAuth, makeRequireAdmin } = require('./auth');
const authRoutes = require('./routes/auth');
const pupilRoutes = require('./routes/pupils');
const feeRoutes = require('./routes/fees');
const attendanceRoutes = require('./routes/attendance');
const dashboardRoutes = require('./routes/dashboard');
const messageRoutes = require('./routes/messages');
const scoreRoutes = require('./routes/scores');

const app = express();

// We sit behind Vercel's (or a local) reverse proxy; trust the first hop so
// req.secure and rate limiting behave correctly.
app.set('trust proxy', 1);

// Security headers. CSP is left off because the frontend uses inline
// onclick="..." handlers; tightening CSP would require moving to
// addEventListener everywhere. helmet still sets X-Content-Type-Options,
// X-Frame-Options, Strict-Transport-Security, and hides X-Powered-By.
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));

// Middleware
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Serve static frontend files
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

// Rate limit credential endpoints (brute-force / signup abuse protection).
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait a few minutes and try again.' }
});

// Outbound SMS costs money; cap it too.
const smsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many messages sent. Please wait a few minutes and try again.' }
});

app.use('/api/auth/login', authLimiter);
app.use('/api/auth/signup', authLimiter);
app.use('/api/messages/send', smsLimiter);

// If the database client could not be built, answer every /api call with a
// helpful 503 JSON response instead of crashing or hanging.
app.use('/api', (req, res, next) => {
  if (!supabase) {
    return res.status(503).json({
      ok: false,
      error: 'The database is not configured. Set SUPABASE_URL and SUPABASE_SECRET_KEY (see .env.example).',
      setupRequired: true
    });
  }
  next();
});

// Attach the signed-in user (if any) to every API request.
app.use('/api', attachUser);

// Health check (also useful for verifying the Supabase schema)
app.get('/api/health', async (req, res) => {
  try {
    await checkConnection();
    res.json({ ok: true, database: 'supabase' });
  } catch (err) {
    res.status(503).json({ ok: false, database: 'supabase', error: err.message });
  }
});

// Destructive and financial operations re-verify the caller's role against
// Supabase Auth on every request, so a demoted or removed admin loses access
// immediately instead of at cookie expiry.
const requireAdminFresh = makeRequireAdmin(supabase);

// Authentication routes (login, signup, logout, account management)
app.use('/api/auth', authRoutes({ supabase }));

// API routes. Teachers can read pupils and manage attendance; everything
// financial and every pupil mutation is admin-only.
app.use('/api/pupils', requireAuth, pupilRoutes({ supabase, requireAdmin: requireAdminFresh }));
app.use('/api/fees', requireAdminFresh, feeRoutes({ supabase }));
app.use('/api/attendance', requireAuth, attendanceRoutes({ supabase }));
app.use('/api/dashboard', requireAuth, dashboardRoutes({ supabase }));
app.use('/api/messages', requireAdminFresh, messageRoutes({ supabase }));
app.use('/api/scores', requireAuth, scoreRoutes({ supabase, requireAdmin: requireAdminFresh }));

// Unknown API routes get a JSON 404 (not Express's default HTML page).
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Fallback: serve index.html for any non-API route (SPA-style)
app.get('*', (req, res) => {
  if (!req.path.startsWith('/api')) {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
});

// Central error handler: malformed JSON bodies, oversized payloads, and
// anything thrown outside a route handler.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body too large.' });
  }
  console.error(err);
  res.status(500).json({ error: 'Unexpected server error.' });
});

module.exports = app;
