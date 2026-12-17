import express from 'express';
import {
    load_preferences, save_preferences,
    get_accounts, get_available_years, get_available_months,
    get_budget_items, create_budget_item, update_budget_item, delete_budget_item,
    reorder,
} from './src/db.js';
import { MONTHS, parse_amount, parse_id } from './src/misc.js';

const app = express();
const PORT = process.env.PORT || 8600;

// Single-user app for now; when logins exist this comes from the session
const USER = 'davidflenner';

app.set('view engine', 'ejs');
app.set('trust proxy', 1);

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
    res.render('budget-items', { title: 'Budget Items', budget_items });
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
// JSON API used by the table on the budget page
// ---------------------------------------------------------------------------

// Create an item. Body: { after_id } to insert below an existing item, or
// { name, amount } to append to the current month. Returns the new row.
app.post('/api/budgetitems', wrap(async (req, res) => {
    const after_id = req.body.after_id != null ? parse_id(req.body.after_id) : null;
    if (req.body.after_id != null && after_id === null) return res.status(400).json({ error: 'Invalid after_id' });

    let fields = { after_id };
    if (after_id === null) {
        const prefs = await load_preferences(USER);
        fields = {
            account: prefs.current_account,
            year: prefs.current_year,
            month: prefs.current_month,
        };
    }
    if (req.body.name !== undefined) fields.name = String(req.body.name).trim();
    if (req.body.amount !== undefined) {
        fields.amount = parse_amount(req.body.amount);
        if (fields.amount === null) return res.status(400).json({ error: 'Invalid amount' });
    }

    const item = await create_budget_item(fields);
    res.status(201).json(item);
}));

// Edit one or more fields. Body: e.g. { name: "Groceries" } or { amount: "450" }.
// Returns the updated row so the table shows exactly what was saved.
app.patch('/api/budgetitems/:id', wrap(async (req, res) => {
    const id = parse_id(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Invalid id' });

    const fields = {};
    if ('name' in req.body) {
        fields.name = String(req.body.name ?? '').trim().slice(0, 100);   // column is VARCHAR(100)
    }
    for (const key of ['amount', 'increment']) {
        if (key in req.body) {
            const value = parse_amount(req.body[key]);
            if (value === null) return res.status(400).json({ error: `Invalid ${key}` });
            fields[key] = value;
        }
    }

    const item = await update_budget_item(id, fields);
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json(item);
}));

app.delete('/api/budgetitems/:id', wrap(async (req, res) => {
    const id = parse_id(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Invalid id' });

    try {
        const deleted = await delete_budget_item(id);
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

// Save a new display order. Body: { table: 'budgetitems', ids: [ ...in order ] }
app.post('/api/reorder', wrap(async (req, res) => {
    const { table, ids } = req.body;
    if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids must be an array' });
    const parsed = ids.map(parse_id);
    if (parsed.includes(null)) return res.status(400).json({ error: 'ids must be positive integers' });

    await reorder(table, parsed);
    res.sendStatus(204);
}));


// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

app.use((err, req, res, next) => {
    console.error(err);
    const status = err.status ?? 500;
    const message = status === 500 ? 'Server error' : err.message;
    if (req.path.startsWith('/api/')) return res.status(status).json({ error: message });
    res.status(status).send(message);
});

app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}\nPress CTRL+C to quit.`);
});
