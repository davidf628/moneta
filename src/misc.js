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

// Parses a positive integer id from a route param or JSON body.
// Returns null if it isn't one.
export function parse_id(value) {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
}
