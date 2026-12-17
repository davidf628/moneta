import mariadb from 'mariadb';
import dotenv from 'dotenv';

import { sort_months } from './misc.js';

dotenv.config();

export const pool = mariadb.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    connectionLimit: 5,
    // Return DECIMAL columns as JS numbers (default is strings) and insert
    // ids as numbers (default is BigInt, which JSON.stringify can't handle)
    decimalAsNumber: true,
    insertIdAsNumber: true,
    bigIntAsNumber: true,
    // Return DATE columns as 'YYYY-MM-DD' strings instead of JS Date objects
    // (Date objects shift by your timezone and display a day early)
    dateStrings: true,
});

// Tables whose rows can be reordered. Used to whitelist table names,
// since a table name can't be passed as a ? parameter.
const ORDERED_TABLES = ['budgetitems', 'transactions'];

// Fields of a budget item the client is allowed to change
const EDITABLE_BUDGET_FIELDS = ['name', 'amount', 'increment'];

// Errors with a status are reported to the client with that status and
// message; anything else becomes a generic 500.
const client_error = (status, message) => Object.assign(new Error(message), { status });


// ---------------------------------------------------------------------------
// Connection helpers
//
// with_conn borrows a connection, runs fn(conn), and always gives the
// connection back. with_transaction does the same inside a transaction:
// everything in fn commits together, or nothing does. Errors are re-thrown
// so the route handler can report them.
// ---------------------------------------------------------------------------

async function with_conn(fn) {
    const conn = await pool.getConnection();
    try {
        return await fn(conn);
    } finally {
        conn.release();
    }
}

async function with_transaction(fn) {
    return with_conn(async (conn) => {
        await conn.beginTransaction();
        try {
            const result = await fn(conn);
            await conn.commit();
            return result;
        } catch (err) {
            await conn.rollback();
            throw err;
        }
    });
}


// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

// Returns the preferences row for a user, or null if there isn't one
export async function load_preferences(user) {
    return with_conn(async (conn) => {
        const rows = await conn.query('SELECT * FROM preferences WHERE user = ?', [user]);
        return rows[0] ?? null;
    });
}

export async function save_preferences(user, prefs) {
    return with_conn((conn) => conn.query(
        'UPDATE preferences SET current_month = ?, current_year = ?, current_account = ? WHERE user = ?',
        [prefs.current_month, prefs.current_year, prefs.current_account, user]));
}


// ---------------------------------------------------------------------------
// Navigation data
// ---------------------------------------------------------------------------

// [ { id, name, type }, ... ]
export async function get_accounts() {
    return with_conn((conn) => conn.query('SELECT * FROM accounts ORDER BY name'));
}

// Years that appear in either budget items or transactions for an account,
// newest first. UNION removes duplicates.
export async function get_available_years(account) {
    return with_conn(async (conn) => {
        const rows = await conn.query(
            `SELECT year FROM budgetitems WHERE account = ?
             UNION
             SELECT year FROM transactions WHERE account = ?
             ORDER BY year DESC`, [account, account]);
        return rows.map((r) => r.year);
    });
}

// Months that appear in either table for an account and year, in calendar order
export async function get_available_months(account, year) {
    return with_conn(async (conn) => {
        const rows = await conn.query(
            `SELECT month FROM budgetitems WHERE account = ? AND year = ?
             UNION
             SELECT month FROM transactions WHERE account = ? AND year = ?`,
            [account, year, account, year]);
        return sort_months(rows.map((r) => r.month));
    });
}


// ---------------------------------------------------------------------------
// Placing new rows (shared by budget items and transactions)
//
// If after_id is given, the new row goes directly below that row, in that
// row's own account/year/month (not whatever the preferences say, so a
// second open tab can't put it in the wrong place), and the rows below it
// move down one. Otherwise it is appended to the given account/year/month.
//
// Returns { account, year, month, orderbyte } for the new row. `table` must
// come from ORDERED_TABLES, never from the client.
// ---------------------------------------------------------------------------

async function place_new_row(conn, table, { account, year, month, after_id = null }) {
    if (after_id != null) {
        const rows = await conn.query(
            `SELECT account, year, month, orderbyte FROM ${table} WHERE id = ?`, [after_id]);
        const anchor = rows[0];
        if (!anchor) throw client_error(404, `Row ${after_id} not found`);

        const orderbyte = anchor.orderbyte + 1;
        await conn.query(
            `UPDATE ${table} SET orderbyte = orderbyte + 1
             WHERE account = ? AND year = ? AND month = ? AND hidden = 0 AND orderbyte >= ?`,
            [anchor.account, anchor.year, anchor.month, orderbyte]);
        return { account: anchor.account, year: anchor.year, month: anchor.month, orderbyte };
    }

    const rows = await conn.query(
        `SELECT COALESCE(MAX(orderbyte) + 1, 0) AS next FROM ${table}
         WHERE account = ? AND year = ? AND month = ? AND hidden = 0`,
        [account, year, month]);
    return { account, year, month, orderbyte: rows[0].next };
}


// ---------------------------------------------------------------------------
// Budget items
// ---------------------------------------------------------------------------

// Budget item rows include `paid`: the total money moved by the visible
// transactions filed under the item. It's the size of the net amount, so a
// $3,000 paycheck under "Paycheck" and $82.17 spent under "Groceries" both
// count as paid, and a refund reduces what's been paid.
const SELECT_BUDGET_ITEM = `
    SELECT b.*,
           COALESCE((SELECT ABS(SUM(t.debit - t.credit)) FROM transactions t
                     WHERE t.budgetitem = b.id AND t.hidden = 0), 0) AS paid
    FROM budgetitems b`;

// Visible budget items for one account/year/month, in display order
export async function get_budget_items(account, year, month) {
    return with_conn((conn) => conn.query(
        `${SELECT_BUDGET_ITEM}
         WHERE b.account = ? AND b.year = ? AND b.month = ? AND b.hidden = 0
         ORDER BY b.orderbyte, b.id`, [account, year, month]));
}

async function get_budget_item_with(conn, id) {
    const rows = await conn.query(`${SELECT_BUDGET_ITEM} WHERE b.id = ?`, [id]);
    return rows[0] ?? null;
}

// Creates a budget item (see place_new_row for where it goes) and returns it
export async function create_budget_item({ name = '', amount = 0, account, year, month, after_id = null }) {
    return with_transaction(async (conn) => {
        const place = await place_new_row(conn, 'budgetitems', { account, year, month, after_id });
        const result = await conn.query(
            `INSERT INTO budgetitems (name, amount, orderbyte, increment, account, year, month)
             VALUES (?, ?, ?, 0, ?, ?, ?)`,
            [name, amount, place.orderbyte, place.account, place.year, place.month]);
        return get_budget_item_with(conn, result.insertId);
    });
}

// Updates whitelisted fields of a budget item and returns the updated row,
// or null if the item doesn't exist. Values must already be validated.
export async function update_budget_item(id, fields) {
    const keys = Object.keys(fields).filter((k) => EDITABLE_BUDGET_FIELDS.includes(k));
    if (keys.length === 0) throw client_error(400, 'No editable fields given');

    return with_conn(async (conn) => {
        const sets = keys.map((k) => `\`${k}\` = ?`).join(', ');
        await conn.query(`UPDATE budgetitems SET ${sets} WHERE id = ?`,
            [...keys.map((k) => fields[k]), id]);
        return get_budget_item_with(conn, id);
    });
}

// Returns true if a row was deleted
export async function delete_budget_item(id) {
    return with_conn(async (conn) => {
        const result = await conn.query('DELETE FROM budgetitems WHERE id = ?', [id]);
        return result.affectedRows > 0;
    });
}


// ---------------------------------------------------------------------------
// Transactions
//
// The table stores money in two columns, credit and debit, both positive.
// The app works with one signed amount: amount = credit - debit, so money
// coming in is positive and money going out is negative.
// ---------------------------------------------------------------------------

const SELECT_TRANSACTION = 'SELECT t.*, t.credit - t.debit AS amount FROM transactions t';

// Visible transactions for one account/year/month, in display order
export async function get_transactions(account, year, month) {
    return with_conn((conn) => conn.query(
        `${SELECT_TRANSACTION}
         WHERE t.account = ? AND t.year = ? AND t.month = ? AND t.hidden = 0
         ORDER BY t.orderbyte, t.id`, [account, year, month]));
}

async function get_transaction_with(conn, id) {
    const rows = await conn.query(`${SELECT_TRANSACTION} WHERE t.id = ?`, [id]);
    return rows[0] ?? null;
}

// Signed amount -> the table's two positive columns
function split_amount(amount) {
    return amount >= 0 ? { credit: amount, debit: 0 } : { credit: 0, debit: -amount };
}

// A transaction may only be filed under a budget item from its own
// account/year/month, or under none (null = uncategorized).
async function check_budgetitem(conn, budgetitem, { account, year, month }) {
    if (budgetitem === null) return;
    const rows = await conn.query(
        'SELECT id FROM budgetitems WHERE id = ? AND account = ? AND year = ? AND month = ?',
        [budgetitem, account, year, month]);
    if (rows.length === 0) throw client_error(400, 'That budget item isn\'t part of this month\'s budget');
}

// Creates a transaction (see place_new_row for where it goes) and returns it.
// `date` is required; the rest default to an empty, uncategorized $0 row.
export async function create_transaction({ date, description = '', amount = 0, budgetitem = null,
                                           account, year, month, after_id = null }) {
    return with_transaction(async (conn) => {
        const place = await place_new_row(conn, 'transactions', { account, year, month, after_id });
        await check_budgetitem(conn, budgetitem, place);
        const { credit, debit } = split_amount(amount);
        const result = await conn.query(
            `INSERT INTO transactions
                 (\`date\`, description, credit, debit, budgetitem, year, month, orderbyte, account)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [date, description, credit, debit, budgetitem,
             place.year, place.month, place.orderbyte, place.account]);
        return get_transaction_with(conn, result.insertId);
    });
}

// Updates any of { date, description, amount, budgetitem, local } and returns the
// updated row, or null if it doesn't exist. Values must already be validated.
export async function update_transaction(id, fields) {
    return with_conn(async (conn) => {
        const current = await get_transaction_with(conn, id);
        if (!current) return null;

        const sets = {};
        if ('date' in fields) sets.date = fields.date;
        if ('description' in fields) sets.description = fields.description;
        if ('local' in fields) sets.local = fields.local;
        if ('amount' in fields) Object.assign(sets, split_amount(fields.amount));
        if ('budgetitem' in fields) {
            await check_budgetitem(conn, fields.budgetitem, current);
            sets.budgetitem = fields.budgetitem;
        }

        const keys = Object.keys(sets);
        if (keys.length === 0) throw client_error(400, 'No editable fields given');
        await conn.query(
            `UPDATE transactions SET ${keys.map((k) => `\`${k}\` = ?`).join(', ')} WHERE id = ?`,
            [...keys.map((k) => sets[k]), id]);
        return get_transaction_with(conn, id);
    });
}

// Returns true if a row was deleted
export async function delete_transaction(id) {
    return with_conn(async (conn) => {
        const result = await conn.query('DELETE FROM transactions WHERE id = ?', [id]);
        return result.affectedRows > 0;
    });
}


// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

// Sets orderbyte = position in `ids` for every id given, all in one
// transaction. The client sends the full visible order after a drag, so
// there's no up/down/insert arithmetic to get wrong.
export async function reorder(table, ids) {
    if (!ORDERED_TABLES.includes(table)) throw client_error(400, `Table ${table} cannot be reordered`);
    if (ids.length === 0) return;

    return with_transaction((conn) => conn.batch(
        `UPDATE ${table} SET orderbyte = ? WHERE id = ?`,
        ids.map((id, i) => [i, id])));
}
