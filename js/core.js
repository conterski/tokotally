/**
 * Pure business rules, ported 1:1 from the desktop backend.
 *
 * Everything here mirrors backend/constants.py, backend/discounts.py and
 * backend/dates.py. These are the rules a sale's money depends on, so
 * they are kept together, free of DOM/storage concerns, and covered by
 * tests.js against the same cases the Python suite uses.
 */

// The Price/Unit field is interpreted in thousands: the entered value is
// multiplied by this before any math. One source of truth, exactly as in
// backend/constants.py.
export const PRICE_MULTIPLIER = 1000;

// Default quantity for a fresh line, so a price alone yields a total.
export const DEFAULT_QTY = 1;

/**
 * Multiplicative factor for a '+'-separated percent chain.
 *
 * "10+5" -> 0.9 * 0.95. Each link may itself be a sum ("100/3"), read
 * as the number fields read one. Blank or unparseable parts are skipped;
 * a blank chain yields 1.0, so a line with no discount is left alone.
 */
export function discountFactor(text) {
  let factor = 1.0;
  for (const part of String(text ?? '').split('+')) {
    const pct = evaluate(part);
    if (pct === null) continue;
    factor *= (100.0 - pct) / 100.0;
  }
  return factor;
}

/** qty x (price x 1000) x discount-chain factor — the one line-total rule. */
export function lineTotal(item) {
  return (
    Number(item.qty || 0) *
    Number(item.price || 0) *
    PRICE_MULTIPLIER *
    discountFactor(item.discount || '')
  );
}

// Indonesian VAT. Kept as a rate rather than a boolean everywhere it is
// stored, so a sale logged at 11% keeps 11% even if this constant later
// changes — the rate a sale was charged at is history, not a setting.
// Mirrors PPN_RATE in backend/money.py.
export const PPN_RATE = 0.11;

/** Sum of the line totals, before any tax. */
export function subtotal(items) {
  return items.reduce((sum, item) => sum + lineTotal(item), 0);
}

/** The tax on a subtotal at `rate` (0 when the sale is untaxed). */
export function ppnAmount(sub, rate) {
  return sub * Number(rate || 0);
}

/**
 * What the sale is worth: its lines plus their PPN.
 *
 * `rate` is the sale's own rate — the setting's while it is being
 * composed, the stored one once it is logged — so re-deriving an old
 * sale's total cannot quietly re-tax it at today's setting.
 */
export function saleTotal(items, rate = 0) {
  const sub = subtotal(items);
  return sub + ppnAmount(sub, rate);
}

/** How the rate is written wherever it is shown: "PPN 11%". */
export function ppnLabel(rate = PPN_RATE) {
  // 0.11 * 100 is 11.000000000000002 in binary floating point.
  const percent = String(Number((rate * 100).toFixed(2)));
  return `PPN ${percent}%`;
}

// Accepted date inputs, tried in order — the same set backend/dates.py
// hands to strptime. The ISO form requires a 4-digit year so a string
// like "24-01-02" reads as dd-mm-yy rather than the year 24.
const DATE_FORMATS = [
  { re: /^(\d{4})-(\d{1,2})-(\d{1,2})$/, order: 'ymd' },
  { re: /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, order: 'dmy' },
  { re: /^(\d{1,2})-(\d{1,2})-(\d{4})$/, order: 'dmy' },
  { re: /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/, order: 'dmy2' },
  { re: /^(\d{1,2})-(\d{1,2})-(\d{2})$/, order: 'dmy2' },
];

/** Python's %y window: 00-68 -> 2000s, 69-99 -> 1900s. */
function expandTwoDigitYear(yy) {
  return yy <= 68 ? 2000 + yy : 1900 + yy;
}

function pad(n, width = 2) {
  return String(n).padStart(width, '0');
}

/**
 * Normalise a typed date to ISO YYYY-MM-DD.
 *
 * Returns "" for blank input (the date is optional), the ISO string for a
 * recognised date, or null when the text is non-empty but unparseable —
 * which is what blocks completion and lights the field red.
 */
export function parseUserDate(text) {
  const t = String(text ?? '').trim();
  if (!t) return '';
  for (const { re, order } of DATE_FORMATS) {
    const m = t.match(re);
    if (!m) continue;
    let y, mo, d;
    if (order === 'ymd') {
      [y, mo, d] = [+m[1], +m[2], +m[3]];
    } else {
      [d, mo, y] = [+m[1], +m[2], +m[3]];
      if (order === 'dmy2') y = expandTwoDigitYear(y);
    }
    // strptime rejects impossible dates (31/02); Date silently rolls them
    // over, so verify the parts survived the round trip.
    const dt = new Date(y, mo - 1, d);
    if (
      dt.getFullYear() !== y ||
      dt.getMonth() !== mo - 1 ||
      dt.getDate() !== d
    ) {
      return null;
    }
    return `${pad(y, 4)}-${pad(mo)}-${pad(d)}`;
  }
  return null;
}

/** ISO YYYY-MM-DD -> dd/mm/yyyy for display; '' stays ''. */
export function formatDateDisplay(iso) {
  if (!iso) return '';
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(iso);
  return `${m[3]}/${m[2]}/${m[1]}`;
}

/** "YYYY-MM-DD HH:MM:SS" -> "HH:MM"; anything else passes through. */
export function formatTime(createdAt) {
  const m = String(createdAt ?? '').match(/^\d{4}-\d{2}-\d{2} (\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : String(createdAt ?? '');
}

/** Local "YYYY-MM-DD HH:MM:SS", matching the desktop timestamp format. */
export function nowStamp(d = new Date()) {
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/** Local calendar day as ISO YYYY-MM-DD (the Today KPI's "today"). */
export function todayIso(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * A sale's effective date: the user-entered sale date when set, else the
 * day it was logged. Mirrors the CASE expression in Database.today_total.
 */
export function effectiveDate(record) {
  const sd = record.saleDate || '';
  return sd || String(record.createdAt || '').slice(0, 10);
}

// Indonesian convention ('.' groups thousands, ',' decimals), the same
// locale the desktop app formats through. Formatters are cached because
// building one per binding is the expensive part.
const fmtCache = new Map();

function numberFormatter(decimals) {
  let f = fmtCache.get(decimals);
  if (!f) {
    f = new Intl.NumberFormat('id-ID', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
    fmtCache.set(decimals, f);
  }
  return f;
}

/** Format a bare number to the configured decimals. */
export function formatNumber(value, decimals) {
  const n = Number(value);
  return numberFormatter(decimals).format(Number.isFinite(n) ? n : 0);
}

/** Format money: the currency symbol (when set) plus the number. */
export function formatMoney(value, decimals, currency) {
  const prefix = currency ? `${currency} ` : '';
  return prefix + formatNumber(value, decimals);
}

/**
 * The arithmetic the number fields accept: any number of + - * / (also
 * x, X, × and ÷), * and / before + and -, a comma as the decimal point.
 * No brackets. Written out rather than handed to eval(). Mirrors
 * backend/expression.py.
 *
 * Returns null when the text is not a sum that can be done. An operator
 * still waiting for its number is ignored, so "12+" reads as 12.
 */
export function evaluate(text) {
  const s = String(text ?? '')
    .replace(/,/g, '.')
    .replace(/[×xX]/g, '*')
    .replace(/÷/g, '/')
    .replace(/[-+*/\s]+$/, '');

  const token = /\s*([0-9]+(?:\.[0-9]*)?|\.[0-9]+|[-+*/])/y;
  const tokens = [];
  while (token.lastIndex < s.length) {
    const match = token.exec(s);
    if (!match) return null;
    tokens.push(match[1]);
  }

  let i = 0;
  const factor = () => {
    let sign = 1;
    while (tokens[i] === '+' || tokens[i] === '-') {
      if (tokens[i++] === '-') sign = -sign;
    }
    // A stray * or /, or nothing at all, comes out as NaN.
    return sign * Number(tokens[i++] ?? NaN);
  };
  const term = () => {
    let value = factor();
    while (tokens[i] === '*' || tokens[i] === '/') {
      value = tokens[i++] === '*' ? value * factor() : value / factor();
    }
    return value;
  };

  let total = term();
  while (i < tokens.length) {
    const op = tokens[i++];
    if (op !== '+' && op !== '-') return null; // two numbers, nothing between
    total = op === '+' ? total + term() : total - term();
  }
  // Dividing by zero lands here too. Rounding drops the float dust, so
  // 0.1+0.2 reads 0.3.
  return Number.isFinite(total) ? Number(total.toFixed(10)) : null;
}

/**
 * Set (or, for '', drop) the sum a line's qty was typed as. Only a line
 * with one carries `qtyText`. Returns the line.
 */
export function keepQtyText(line, text) {
  if (text) line.qtyText = String(text);
  else delete line.qtyText;
  return line;
}

/** A field's value: its sum, or 0 when it holds none. */
export function parseField(s) {
  return evaluate(s) ?? 0;
}

/**
 * True for text that needs no working out, and so stays exactly as typed:
 * anything but a sum. Mirrors is_plain_number() in backend/expression.py.
 */
export function isPlainNumber(text) {
  return /^\s*-?[0-9]*[.,]?[0-9]*\s*$/.test(text);
}
