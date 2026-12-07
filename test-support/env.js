// Shared environment for tests. Loaded before any app modules.
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SECRET_KEY = 'test-secret-key';
process.env.SUPABASE_PUBLISHABLE_KEY = 'test-publishable-key';
process.env.SESSION_SECRET = 'test-session-secret';
delete process.env.SIGNUP_INVITE_CODE;
delete process.env.ALLOW_OPEN_SIGNUP;
