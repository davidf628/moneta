// Calendar order of months, matching the ENUM in the database
export const MONTHS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

// Sorts a list of month names into calendar order (returns a new array)
export function sort_months(months) {
    return [...months].sort((a, b) => MONTHS.indexOf(a) - MONTHS.indexOf(b));
}

// Turns user input like "1,200.50", "$ 45", or "-12" into a number rounded
// to cents. Returns null if the input isn't a usable amount.
export function parse_amount(value) {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
    }
    if (typeof value !== 'string') return null;
    const cleaned = value.replace(/[$,\s]/g, '');
    if (cleaned === '' || !/^-?\d*\.?\d+$/.test(cleaned)) return null;
    return Math.round(Number(cleaned) * 100) / 100;
}

// Transaction amounts as typed in the table: a plain number is money out,
// "+" in front means money in. "-" in front is also accepted as money out.
// Returns the signed amount (in = positive, out = negative), or null.
// A JSON number is taken as already signed.
export function parse_entry_amount(value) {
    if (typeof value === 'number') return parse_amount(value);
    if (typeof value !== 'string') return null;
    const s = value.trim();
    const sign = s.startsWith('+') ? 1 : -1;
    const rest = /^[+-]/.test(s) ? s.slice(1).trim() : s;
    if (/^[+-]/.test(rest)) return null;              // "+-5", "--5"
    const n = parse_amount(rest);
    if (n === null) return null;
    return n === 0 ? 0 : sign * n;
}

// Parses a positive integer id from a route param or JSON body.
// Returns null if it isn't one.
export function parse_id(value) {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
}

// Accepts a real calendar date written as YYYY-MM-DD and returns it
// unchanged; returns null for anything else (including 2026-02-30).
export function parse_date(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const [y, m, d] = value.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
        ? value : null;
}

// The date a new transaction should start with: today if the period being
// viewed is the current month, otherwise the 1st of that month.
export function default_date(year, month) {
    const now = new Date();
    const m = MONTHS.indexOf(month) + 1;
    const pad = (n) => String(n).padStart(2, '0');
    if (now.getFullYear() === Number(year) && now.getMonth() + 1 === m) {
        return `${year}-${pad(m)}-${pad(now.getDate())}`;
    }
    return `${year}-${pad(m)}-01`;
}
