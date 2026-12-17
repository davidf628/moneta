import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    load_preferences, save_preferences,
    get_accounts, get_available_years, get_available_months,
    get_budget_items, create_budget_item, update_budget_item, delete_budget_item,
    get_transactions, create_transaction, update_transaction, delete_transaction,
    reorder,
} from './src/db.js';
import { MONTHS, parse_amount, parse_entry_amount, parse_id, parse_date, default_date } from './src/misc.js';

const app = express();
const PORT = process.env.PORT || 8600;
const ROOT = path.dirname(fileURLToPath(import.meta.url));

// Single-user app for now; when logins exist this comes from the session
const USER = 'davidflenner';

app.set('view engine', 'ejs');
app.set('views', path.join(ROOT, 'views'));       // works no matter which folder node starts in
app.set('trust proxy', 1);

app.use(express.static(path.join(ROOT, 'public')));  // shared browser JS
app.use(express.urlencoded({ extended: false }));   // HTML form posts -> req.body
app.use(express.json());                            // fetch() JSON -> req.body

// Express 4 doesn't catch errors thrown in async handlers; this passes them
// to the error handler at the bottom instead of crashing the request.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);


// ---------------------------------------------------------------------------
// Page middleware
//
// Every page that uses the header needs prefs/accounts/months/years, so
// this loads them once into res.locals (EJS sees res.locals automatically).
//
// It also handles the ?account= / ?month= / ?year= links from the navbar:
// validate, save, then redirect to the clean URL so a refresh doesn't
// re-apply the change.
// ---------------------------------------------------------------------------

const nav_context = wrap(async (req, res, next) => {
    const prefs = await load_preferences(USER);
    if (!prefs) return res.status(500).send(`Could not load preferences for user ${USER}`);

    const accounts = await get_accounts();
    const { account, month, year } = req.query;
    let changed = false;

    if (account !== undefined) {
        const match = accounts.find((a) => a.name === account);
        if (!match) return res.status(400).send(`Unknown account: ${account}`);
        prefs.current_account = match.id;
        changed = true;
    }
    if (month !== undefined) {
        if (!MONTHS.includes(month)) return res.status(400).send(`Unknown month: ${month}`);
        prefs.current_month = month;
        changed = true;
    }
    if (year !== undefined) {
        const y = Number(year);
        if (!Number.isInteger(y) || y < 1901 || y > 2155) {   // range of MariaDB's YEAR type
            return res.status(400).send(`Invalid year: ${year}`);
        }
        prefs.current_year = y;
        changed = true;
    }

    if (changed) {
        await save_preferences(USER, prefs);
        return res.redirect(req.path);
    }

    const current = accounts.find((a) => a.id === prefs.current_account);
    Object.assign(res.locals, {
        prefs,
        accounts: accounts.map((a) => a.name),
        current_account: current ? current.name : '(no account)',
        years: await get_available_years(prefs.current_account),
        months: await get_available_months(prefs.current_account, prefs.current_year),
    });
    next();
});


// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

app.get('/', nav_context, wrap(async (req, res) => {
    const { prefs } = res.locals;
    const budget_items = await get_budget_items(
        prefs.current_account, prefs.current_year, prefs.current_month);
    res.render('budget-items', { title: 'Budget', active_tab: 'budget', budget_items });
}));

app.get('/transactions', nav_context, wrap(async (req, res) => {
    const { prefs } = res.locals;
    const period = [prefs.current_account, prefs.current_year, prefs.current_month];
    const [transactions, budget_items] = await Promise.all([
        get_transactions(...period),
        get_budget_items(...period),
    ]);
    res.render('transactions', {
        title: 'Transactions',
        active_tab: 'transactions',
        transactions,
        // choices for the "Budget item" column; blank spacer rows aren't choices
        budget_choices: budget_items.filter((b) => b.name !== '').map(({ id, name }) => ({ id, name })),
        new_date: default_date(prefs.current_year, prefs.current_month),
    });
}));

app.get('/new-budget-item', nav_context, (req, res) => {
    res.render('new-budget-item', { title: 'New Budget Item', error: null, values: {} });
});

// Form submission: append the item to the current account/month/year
app.post('/new-budget-item', nav_context, wrap(async (req, res) => {
    const { prefs } = res.locals;
    const name = (req.body.name ?? '').trim();
    const amount = parse_amount(req.body.amount);

    if (name === '' || amount === null) {
        return res.status(400).render('new-budget-item', {
            title: 'New Budget Item',
            error: name === '' ? 'Please enter a name.' : 'Please enter a valid amount, like 125 or 1,200.50.',
            values: req.body,
        });
    }

    await create_budget_item({
        name, amount,
        account: prefs.current_account,
        year: prefs.current_year,
        month: prefs.current_month,
    });
    res.redirect('/');
}));


// ---------------------------------------------------------------------------
// JSON API helpers
// ---------------------------------------------------------------------------

// Thrown for bad input; the error handler turns it into a 400 JSON reply
const bad_request = (message) => Object.assign(new Error(message), { status: 400 });

function require_id(value, label = 'id') {
    const id = parse_id(value);
    if (id === null) throw bad_request(`Invalid ${label}`);
    return id;
}

// Body has after_id -> { after_id }; otherwise the current period from prefs
async function placement(body) {
    if (body.after_id != null) return { after_id: require_id(body.after_id, 'after_id') };
    const prefs = await load_preferences(USER);
    return { account: prefs.current_account, year: prefs.current_year, month: prefs.current_month };
}

// Copies validated values from the request body into `fields`, for each key
// in `parsers` that the body actually contains
function pick_fields(body, parsers) {
    const fields = {};
    for (const [key, parse] of Object.entries(parsers)) {
        if (key in body) fields[key] = parse(body[key]);
    }
    return fields;
}

const text = (max) => (value) => String(value ?? '').trim().slice(0, max);
const money = (label) => (value) => {
    const n = parse_amount(value);
    if (n === null) throw bad_request(`Invalid ${label}`);
    return n;
};
// Transaction amounts: "82.17" = money out, "+3000" = money in
const entry_amount = (value) => {
    const n = parse_entry_amount(value);
    if (n === null) throw bad_request('Invalid amount (e.g. 82.17 for money out, +3000 for money in)');
    return n;
};
const date = (value) => {
    const d = parse_date(value);
    if (d === null) throw bad_request('Invalid date (use YYYY-MM-DD)');
    return d;
};
// Checkbox values: true/false (also 1/0 and "true"/"false") -> 1/0
const flag = (value) => {
    if ([true, 1, '1', 'true'].includes(value)) return 1;
    if ([false, 0, '0', 'false'].includes(value)) return 0;
    throw bad_request('Invalid checkbox value');
};
// '' or null means "uncategorized"
const budgetitem_ref = (value) => (value === '' || value === null ? null : require_id(value, 'budget item'));

const BUDGET_FIELDS = { name: text(100), amount: money('amount'), increment: money('increment') };
const TRANSACTION_FIELDS = {
    date, description: text(100), amount: entry_amount, budgetitem: budgetitem_ref,
    local: flag,
};


// ---------------------------------------------------------------------------
// JSON API: budget items
// ---------------------------------------------------------------------------

// Create an item. Body: { after_id } to insert below an existing item, or
// { name, amount } to append to the current month. Returns the new row.
app.post('/api/budgetitems', wrap(async (req, res) => {
    const fields = { ...await placement(req.body), ...pick_fields(req.body, BUDGET_FIELDS) };
    res.status(201).json(await create_budget_item(fields));
}));

// Edit fields, e.g. { name: "Groceries" } or { amount: "450" }. Returns the
// saved row so the table shows exactly what was stored.
app.patch('/api/budgetitems/:id', wrap(async (req, res) => {
    const item = await update_budget_item(require_id(req.params.id), pick_fields(req.body, BUDGET_FIELDS));
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json(item);
}));

app.delete('/api/budgetitems/:id', wrap(async (req, res) => {
    try {
        const deleted = await delete_budget_item(require_id(req.params.id));
        if (!deleted) return res.status(404).json({ error: 'Not found' });
        res.sendStatus(204);
    } catch (err) {
        // 1451 = a foreign key blocks the delete (transactions use this item)
        if (err.errno === 1451) {
            return res.status(409).json({ error: 'This budget item has transactions assigned to it, so it can\'t be deleted.' });
        }
        throw err;
    }
}));


// ---------------------------------------------------------------------------
// JSON API: transactions
// ---------------------------------------------------------------------------

// Create a transaction. Body: { date, after_id? , description?, amount?, budgetitem? }
// Without after_id it's appended to the current month.
app.post('/api/transactions', wrap(async (req, res) => {
    if (!('date' in req.body)) throw bad_request('A date is required');
    const fields = { ...await placement(req.body), ...pick_fields(req.body, TRANSACTION_FIELDS) };
    res.status(201).json(await create_transaction(fields));
}));

// Edit any of { date, description, amount, budgetitem, local }; returns the saved row
app.patch('/api/transactions/:id', wrap(async (req, res) => {
    const row = await update_transaction(require_id(req.params.id), pick_fields(req.body, TRANSACTION_FIELDS));
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json(row);
}));

app.delete('/api/transactions/:id', wrap(async (req, res) => {
    const deleted = await delete_transaction(require_id(req.params.id));
    if (!deleted) return res.status(404).json({ error: 'Not found' });
    res.sendStatus(204);
}));


// ---------------------------------------------------------------------------
// JSON API: ordering
// ---------------------------------------------------------------------------

// Save a new display order. Body: { table: 'budgetitems' | 'transactions', ids: [ ...in order ] }
app.post('/api/reorder', wrap(async (req, res) => {
    const { table, ids } = req.body;
    if (!Array.isArray(ids)) throw bad_request('ids must be an array');
    const parsed = ids.map(parse_id);
    if (parsed.includes(null)) throw bad_request('ids must be positive integers');

    await reorder(table, parsed);
    res.sendStatus(204);
}));


// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

app.use((err, req, res, next) => {
    const status = err.status ?? 500;
    if (status === 500) console.error(err);
    const message = status === 500 ? 'Server error' : err.message;
    if (req.path.startsWith('/api/')) return res.status(status).json({ error: message });
    res.status(status).send(message);
});

app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}\nPress CTRL+C to quit.`);
});
