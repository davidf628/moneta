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
});

// Tables whose rows can be reordered. Used to whitelist table names,
// since a table name can't be passed as a ? parameter.
const ORDERED_TABLES = ['budgetitems', 'transactions'];

// Fields of a budget item the client is allowed to change
const EDITABLE_BUDGET_FIELDS = ['name', 'amount', 'increment'];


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
// Budget items
// ---------------------------------------------------------------------------

// Visible budget items for one account/year/month, in display order
export async function get_budget_items(account, year, month) {
    return with_conn((conn) => conn.query(
        `SELECT * FROM budgetitems
         WHERE account = ? AND year = ? AND month = ? AND hidden = 0
         ORDER BY orderbyte, id`, [account, year, month]));
}

async function get_budget_item_with(conn, id) {
    const rows = await conn.query('SELECT * FROM budgetitems WHERE id = ?', [id]);
    return rows[0] ?? null;
}

// Creates a budget item and returns the new row.
//
// If after_id is given, the item goes directly below that item, in that
// item's own account/year/month (not whatever the preferences say, so a
// second open tab can't put it in the wrong place). Otherwise it is
// appended to the end of the given account/year/month.
export async function create_budget_item({ name = '', amount = 0, account, year, month, after_id = null }) {
    return with_transaction(async (conn) => {
        let orderbyte;

        if (after_id != null) {
            const anchor = await get_budget_item_with(conn, after_id);
            if (!anchor) throw Object.assign(new Error(`Budget item ${after_id} not found`), { status: 404 });
            ({ account, year, month } = anchor);
            orderbyte = anchor.orderbyte + 1;

            // make room: push everything below the anchor down one
            await conn.query(
                `UPDATE budgetitems SET orderbyte = orderbyte + 1
                 WHERE account = ? AND year = ? AND month = ? AND hidden = 0 AND orderbyte >= ?`,
                [account, year, month, orderbyte]);
        } else {
            const rows = await conn.query(
                `SELECT COALESCE(MAX(orderbyte) + 1, 0) AS next FROM budgetitems
                 WHERE account = ? AND year = ? AND month = ? AND hidden = 0`,
                [account, year, month]);
            orderbyte = rows[0].next;
        }

        const result = await conn.query(
            `INSERT INTO budgetitems (name, amount, orderbyte, increment, account, year, month)
             VALUES (?, ?, ?, 0, ?, ?, ?)`,
            [name, amount, orderbyte, account, year, month]);

        return get_budget_item_with(conn, result.insertId);
    });
}

// Updates whitelisted fields of a budget item and returns the updated row,
// or null if the item doesn't exist. Values must already be validated.
export async function update_budget_item(id, fields) {
    const keys = Object.keys(fields).filter((k) => EDITABLE_BUDGET_FIELDS.includes(k));
    if (keys.length === 0) throw Object.assign(new Error('No editable fields given'), { status: 400 });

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
// Ordering
// ---------------------------------------------------------------------------

// Sets orderbyte = position in `ids` for every id given, all in one
// transaction. The client sends the full visible order after a drag, so
// there's no up/down/insert arithmetic to get wrong.
export async function reorder(table, ids) {
    if (!ORDERED_TABLES.includes(table)) {
        throw Object.assign(new Error(`Table ${table} cannot be reordered`), { status: 400 });
    }
    if (ids.length === 0) return;

    return with_transaction((conn) => conn.batch(
        `UPDATE ${table} SET orderbyte = ? WHERE id = ?`,
        ids.map((id, i) => [i, id])));
}
