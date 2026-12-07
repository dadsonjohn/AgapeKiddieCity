const { sectionRank, classRank } = require('../constants');

function fail(res, err, message) {
  console.error(err);
  return res.status(500).json({ error: message });
}

// PostgREST reports a missing table as PGRST205 (its schema cache), while a
// direct Postgres connection reports 42P01. Accept both.
function isMissingTable(error) {
  return Boolean(error) && (error.code === '42P01' || error.code === 'PGRST205');
}

function isMissingColumn(error, column) {
  if (!error) return false;
  const missing = error.code === '42703' || error.code === 'PGRST204';
  if (!missing) return false;
  if (!column) return true;
  return String(error.message || '').toLowerCase().includes(String(column).toLowerCase());
}

// PostgREST reports an ON CONFLICT target without a matching unique index as
// 42P10 ("there is no unique or exclusion constraint...").
function isMissingUniqueConstraint(error) {
  if (!error) return false;
  if (error.code === '42P10') return true;
  return /no unique or exclusion constraint/i.test(String(error.message || ''));
}

// The transactional payment RPC is not visible to PostgREST until the schema
// cache is reloaded; report that as "function not found" (PGRST202).
function isMissingFunction(error) {
  if (!error) return false;
  if (error.code === 'PGRST202') return true;
  return /could not find the function/i.test(String(error.message || ''));
}

function parseId(value) {
  const text = String(value ?? '');
  return /^\d+$/.test(text) ? Number(text) : null;
}

// Validates a YYYY-MM-DD date. Returns the normalized string or null.
function parseISODate(value) {
  const text = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;

  const [year, month, day] = text.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day) {
    return null;
  }

  return text;
}

function comparePupils(a, b) {
  return sectionRank(a.section) - sectionRank(b.section)
    || classRank(a.class_level) - classRank(b.class_level)
    || String(a.full_name || '').localeCompare(String(b.full_name || ''));
}

function mapInvoice(row) {
  const pupil = row.pupil || {};
  const { pupil: _pupil, ...invoice } = row;
  const billed = Number(invoice.amount_billed || 0);
  const paid = Number(invoice.amount_paid || 0);

  return {
    ...invoice,
    amount_billed: billed,
    amount_paid: paid,
    pupil_name: pupil.full_name || 'Unknown pupil',
    pupil_section: pupil.section || '',
    pupil_class: pupil.class_level || pupil.section || '',
    balance_due: Math.max(0, billed - paid)
  };
}

function compareInvoices(a, b) {
  return sectionRank(a.pupil_section) - sectionRank(b.pupil_section)
    || classRank(a.pupil_class) - classRank(b.pupil_class)
    || String(a.pupil_name || '').localeCompare(String(b.pupil_name || ''));
}

module.exports = {
  fail,
  parseId,
  parseISODate,
  comparePupils,
  mapInvoice,
  compareInvoices,
  isMissingTable,
  isMissingColumn,
  isMissingUniqueConstraint,
  isMissingFunction
};
