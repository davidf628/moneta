// Shared browser helpers for Moneta's table pages.
// Loaded by header.ejs, so every page can use these.

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

// fetch() wrapper: sends/receives JSON and throws with the server's error
// message if the request fails.
async function api(method, url, body) {
    const res = await fetch(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
        let message = `Request failed (${res.status})`;
        try { message = (await res.json()).error ?? message; } catch {}
        throw new Error(message);
    }
    return res.status === 204 ? null : res.json();
}

// Opens the editor on a freshly added row. A new row makes the table taller,
// and Tabulator redraws every row when its size changes, which closes any
// open editor. That redraw happens during the next frame, so open the
// editor in the frame after it.
function editAfterRedraw(row, field) {
    requestAnimationFrame(() => requestAnimationFrame(() => row.getCell(field).edit()));
}

// After a drag, send the full new order. If saving fails, reload so the
// page shows the order that's actually in the database.
function saveOrderOnMove(table, tableName, afterSave = () => {}) {
    table.on('rowMoved', async () => {
        const ids = table.getRows('active').map((r) => r.getData().id);
        try {
            await api('POST', '/api/reorder', { table: tableName, ids });
            afterSave();
        } catch (err) {
            alert(`Couldn't save the new order: ${err.message}`);
            location.reload();
        }
    });
}

// The insert / delete buttons at the end of each row
function actionButtons() {
    return `
        <button data-action="insert" title="Insert row below"><i class="bi bi-plus-lg text-success"></i></button>
        <button data-action="delete" title="Delete"><i class="bi bi-x-lg text-danger"></i></button>`;
}

// ---------------------------------------------------------------------------
// Transaction amounts
//
// Stored signed (money in positive, money out negative), but shown and typed
// so that spending, the usual case, needs no sign:
//   money out:  shown "$82.17"            typed  82.17
//   money in:   shown "+$3,000.00" green  typed +3000
// ---------------------------------------------------------------------------

function entryHtml(value) {
    const n = Number(value) || 0;
    return n > 0 ? `<span class="text-success">+${usd.format(n)}</span>` : usd.format(Math.abs(n));
}

// The text the editor starts with, in the same form you'd type it
function entryText(value) {
    const n = Number(value) || 0;
    if (n === 0) return '';
    return n > 0 ? `+${n.toFixed(2)}` : Math.abs(n).toFixed(2);
}

// Tabulator editor for transaction amounts. Pre-fills the value as you'd
// type it, so opening and closing a cell without changes saves nothing
// (otherwise "3000" would come back as money out).
function entryEditor(cell, onRendered, success, cancel) {
    const original = entryText(cell.getValue());
    const input = document.createElement('input');
    input.type = 'text';
    input.inputMode = 'decimal';
    input.value = original;
    input.placeholder = '82.17 or +3000';
    Object.assign(input.style, { width: '100%', boxSizing: 'border-box', padding: '4px', textAlign: 'right' });

    let done = false;   // Enter closes the editor, which also fires blur; act once
    const finish = (save) => {
        if (done) return;
        done = true;
        if (save && input.value.trim() !== original) success(input.value);
        else cancel();
    };
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') finish(true);
        if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));

    onRendered(() => { input.focus(); input.select(); });
    return input;
}
