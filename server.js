'use strict';

const crypto = require('crypto');
const path = require('path');
const express = require('express');
const { Pool } = require('pg');

const currencies = ['TWD', 'JPY', 'KRW', 'USD', 'EUR', 'HKD', 'GBP', 'CNY', 'THB'];
const expenseCategories = new Map([
  ['交通費', ['高鐵', '火車', 'Uber', '計程車', '捷運', '公車', '機票', '租車', '停車費', '油錢', '過路費']],
  ['購物', ['伴手禮', '服飾', '美妝', '日用品', '紀念品']],
  ['餐飲', ['早餐', '午餐', '晚餐', '點心', '飲料', '宵夜']],
  ['住宿', ['飯店', '民宿', '住宿稅']],
  ['娛樂', ['門票', '活動費', '表演', '導覽']],
  ['其他', []]
]);

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const pool = new Pool({
  connectionString,
  ssl: /render\.com|sslmode=require/i.test(connectionString) ? { rejectUnauthorized: false } : undefined
});
pool.on('error', error => console.error(error));

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function unit(currency) {
  return ['JPY', 'KRW'].includes(currency) ? 1 : 100;
}

function convertedAmount(original, currency, rate, base) {
  if (!Number.isFinite(rate) || rate <= 0) throw Error('請輸入大於零的換算匯率。');
  const amount = Math.round(original / unit(currency) * rate * unit(base));
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 100000000 * unit(base)) {
    throw Error('換算後的金額須大於零，且不可超過金額上限。');
  }
  return amount;
}

function calculate(book) {
  const people = new Map(book.members.map(({ id }) => [id, { id, paid: 0, share: 0, balance: 0 }]));
  let total = 0;
  for (const expense of book.expenses) {
    total += expense.amount;
    people.get(expense.payer).paid += expense.amount;
    for (const share of expense.shares) people.get(share.id).share += share.amount;
  }
  for (const person of people.values()) person.balance = person.paid - person.share;
  for (const payment of book.payments) {
    people.get(payment.from).balance += payment.amount;
    people.get(payment.to).balance -= payment.amount;
  }
  const debtors = [...people.values()].filter(person => person.balance < 0)
    .map(person => ({ id: person.id, amount: -person.balance }))
    .sort((a, b) => b.amount - a.amount);
  const creditors = [...people.values()].filter(person => person.balance > 0)
    .map(person => ({ id: person.id, amount: person.balance }))
    .sort((a, b) => b.amount - a.amount);
  const transfers = [];
  let debtor = 0;
  let creditor = 0;
  while (debtor < debtors.length && creditor < creditors.length) {
    const from = debtors[debtor];
    const to = creditors[creditor];
    const amount = Math.min(from.amount, to.amount);
    transfers.push({ from: from.id, to: to.id, amount });
    from.amount -= amount;
    to.amount -= amount;
    if (from.amount === 0) debtor += 1;
    if (to.amount === 0) creditor += 1;
  }
  return { total, people: [...people.values()], transfers };
}

function validate(data) {
  const fail = () => { throw Error('這份備份格式不正確，請選擇程式匯出的 JSON。'); };
  const word = value => typeof value === 'string' && value.trim().length > 0;
  const records = (items, check) => {
    if (!Array.isArray(items) || !items.every(item => item && word(item.id) && check(item))) fail();
    if (new Set(items.map(item => item.id)).size !== items.length) fail();
  };
  if (data?.version !== 1) fail();
  records(data.books, book => {
    if (!word(book.title) || !currencies.includes(book.currency)) return false;
    records(book.members, member => word(member.name) &&
      (member.inactive === undefined || typeof member.inactive === 'boolean'));
    const ids = new Set(book.members.map(member => member.id));
    const amount = value => Number.isSafeInteger(value) && value >= 0 && value <= 100000000 * unit(book.currency);
    const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
    records(book.expenses, expense => {
      if (!word(expense.title) || !date(expense.date) || !ids.has(expense.payer) ||
          !amount(expense.amount) || !expense.amount || !['equal', 'exact'].includes(expense.mode) ||
          (expense.category !== undefined && !expenseCategories.has(expense.category))) return false;
      if (expense.fx !== undefined) {
        const fx = expense.fx;
        if (!fx || !currencies.includes(fx.currency) || fx.currency === book.currency ||
            !Number.isSafeInteger(fx.original) || fx.original <= 0 || fx.original > 100000000 * unit(fx.currency)) return false;
        try {
          if (convertedAmount(fx.original, fx.currency, fx.rate, book.currency) !== expense.amount) return false;
        } catch { return false; }
      }
      records(expense.shares, share => ids.has(share.id) && amount(share.amount));
      return expense.shares.length > 0 && expense.shares.reduce((sum, share) => sum + share.amount, 0) === expense.amount;
    });
    records(book.payments, payment => ids.has(payment.from) && ids.has(payment.to) && payment.from !== payment.to &&
      amount(payment.amount) && payment.amount > 0 && date(payment.date));
    return Number.isSafeInteger([...book.expenses, ...book.payments].reduce((sum, item) => sum + item.amount, 0));
  });
  return data;
}

function validateBook(book) {
  try {
    validate({ version: 1, active: book.id, books: [book] });
  } catch {
    throw httpError(400, '這筆資料無法儲存，請重新整理後再試。');
  }
}

function canonicalBook(book) {
  return {
    id: book.id,
    title: book.title,
    currency: book.currency,
    members: book.members.map(member => {
      const item = { id: member.id, name: member.name };
      if (member.inactive === true) item.inactive = true;
      return item;
    }),
    expenses: book.expenses.map(expense => {
      const item = {
        id: expense.id,
        title: expense.title,
        date: expense.date,
        amount: expense.amount,
        mode: expense.mode,
        payer: expense.payer,
        shares: expense.shares.map(share => ({ id: share.id, amount: share.amount }))
      };
      if (expense.category !== undefined) item.category = expense.category;
      if (expense.fx !== undefined) {
        item.fx = { currency: expense.fx.currency, original: expense.fx.original, rate: expense.fx.rate };
      }
      return item;
    }),
    payments: book.payments.map(payment => ({
      id: payment.id,
      from: payment.from,
      to: payment.to,
      amount: payment.amount,
      date: payment.date
    }))
  };
}

function present(book, role) {
  return { ...canonicalBook(book), role };
}

function assertId(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 80) {
    throw httpError(400, '這筆資料無法儲存，請重新整理後再試。');
  }
  return value.trim();
}

function memberHasRecords(book, id) {
  return book.expenses.some(expense => expense.payer === id || expense.shares.some(share => share.id === id)) ||
    book.payments.some(payment => payment.from === id || payment.to === id);
}

function applyOp(book, op) {
  if (op?.op === 'add-member') {
    const name = typeof op.member?.name === 'string' ? op.member.name.trim() : '';
    if (!name || name.length > 40) throw httpError(400, '成員名稱須為 1 到 40 字。');
    if (book.members.some(member => member.name === name)) throw httpError(400, '請輸入未使用的成員名稱。');
    book.members.push({ id: assertId(op.member.id), name });
    return;
  }
  if (op?.op === 'rename-member') {
    const name = typeof op.name === 'string' ? op.name.trim() : '';
    if (!name || name.length > 40) throw httpError(400, '成員名稱須為 1 到 40 字。');
    const member = book.members.find(item => item.id === op.id);
    if (!member) throw httpError(400, '找不到這位成員。');
    if (book.members.some(item => item.id !== member.id && item.name === name)) {
      throw httpError(400, '這個名稱已經有成員使用。');
    }
    member.name = name;
    return;
  }
  if (op?.op === 'delete-member') {
    if (memberHasRecords(book, op.id)) throw httpError(400, '這位成員已有帳目，請改為停用。');
    const before = book.members.length;
    book.members = book.members.filter(member => member.id !== op.id);
    if (book.members.length === before) throw httpError(400, '找不到這位成員。');
    return;
  }
  if (op?.op === 'set-member-inactive') {
    const member = book.members.find(item => item.id === op.id);
    if (!member) throw httpError(400, '找不到這位成員。');
    if (op.inactive) member.inactive = true;
    else delete member.inactive;
    return;
  }
  if (op?.op === 'upsert-expense') {
    const expense = op.expense;
    if (!expense || typeof expense !== 'object') throw httpError(400, '請完整填寫這筆支出。');
    expense.id = assertId(expense.id);
    const index = book.expenses.findIndex(item => item.id === expense.id);
    if (index < 0) book.expenses.push(expense);
    else book.expenses[index] = expense;
    return;
  }
  if (op?.op === 'delete-expense') {
    const before = book.expenses.length;
    book.expenses = book.expenses.filter(expense => expense.id !== op.id);
    if (book.expenses.length === before) throw httpError(400, '找不到這筆支出。');
    return;
  }
  if (op?.op === 'add-payment') {
    const payment = op.payment || {};
    const amount = payment.amount;
    const match = calculate(book).transfers.find(item => item.from === payment.from && item.to === payment.to);
    if (!Number.isSafeInteger(amount) || amount <= 0 || !match || amount > match.amount) {
      throw httpError(400, '轉帳金額須大於零，且不能超過這筆待轉金額。');
    }
    book.payments.push({
      id: assertId(payment.id),
      from: payment.from,
      to: payment.to,
      amount,
      date: payment.date
    });
    return;
  }
  if (op?.op === 'delete-payment') {
    const before = book.payments.length;
    book.payments = book.payments.filter(payment => payment.id !== op.id);
    if (book.payments.length === before) throw httpError(400, '找不到這筆轉帳。');
    return;
  }
  throw httpError(400, '無法辨識這個操作。');
}

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return '';
}

function setUserCookie(req, res, id) {
  const secure = req.secure || req.get('x-forwarded-proto') === 'https';
  res.setHeader('Set-Cookie',
    `sb_uid=${encodeURIComponent(id)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000${secure ? '; Secure' : ''}`);
}

async function userFromRequest(req) {
  const id = readCookie(req, 'sb_uid');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const found = await pool.query('SELECT id FROM users WHERE id = $1', [id]);
  return found.rows[0]?.id || null;
}

async function requireUser(req) {
  const userId = await userFromRequest(req);
  if (!userId) throw httpError(401, '請重新整理頁面後再試。');
  return userId;
}

async function listBooks(userId) {
  const result = await pool.query(
    `SELECT b.document, m.role
     FROM books b
     JOIN memberships m ON m.book_id = b.id
     WHERE m.user_id = $1
     ORDER BY b.created_at ASC, b.id ASC`,
    [userId]
  );
  return result.rows.map(row => present(row.document, row.role));
}

async function insertBook(client, userId, book) {
  const token = crypto.randomBytes(18).toString('base64url');
  await client.query(
    `INSERT INTO books (id, owner_id, invite_token, title, currency, document)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [book.id, userId, token, book.title, book.currency, JSON.stringify(book)]
  );
  await client.query(
    `INSERT INTO memberships (user_id, book_id, role) VALUES ($1, $2, 'owner')`,
    [userId, book.id]
  );
}

async function saveBook(client, book) {
  await client.query(
    `UPDATE books SET document = $2::jsonb, title = $3, currency = $4, updated_at = now() WHERE id = $1`,
    [book.id, JSON.stringify(book), book.title, book.currency]
  );
}

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.get('/health', (req, res) => res.json({ ok: true }));

app.post('/api/session', wrap(async (req, res) => {
  const existing = await userFromRequest(req);
  if (existing) {
    res.json({ id: existing });
    return;
  }
  const id = crypto.randomUUID();
  await pool.query('INSERT INTO users (id) VALUES ($1)', [id]);
  setUserCookie(req, res, id);
  res.json({ id });
}));

app.get('/api/books', wrap(async (req, res) => {
  const userId = await requireUser(req);
  res.json({ version: 1, books: await listBooks(userId) });
}));

app.post('/api/books', wrap(async (req, res) => {
  const userId = await requireUser(req);
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const currency = req.body?.currency;
  if (!title || title.length > 60) throw httpError(400, '請輸入帳本名稱');
  if (!currencies.includes(currency)) throw httpError(400, '請選擇幣別。');
  const book = canonicalBook({ id: crypto.randomUUID(), title, currency, members: [], expenses: [], payments: [] });
  validateBook(book);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await insertBook(client, userId, book);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  res.status(201).json(present(book, 'owner'));
}));

app.get('/api/books/:id', wrap(async (req, res) => {
  const userId = await requireUser(req);
  const result = await pool.query(
    `SELECT b.document, m.role
     FROM books b
     JOIN memberships m ON m.book_id = b.id AND m.user_id = $2
     WHERE b.id = $1`,
    [req.params.id, userId]
  );
  if (!result.rows.length) throw httpError(404, '找不到這本帳。');
  res.json(present(result.rows[0].document, result.rows[0].role));
}));

app.delete('/api/books/:id', wrap(async (req, res) => {
  const userId = await requireUser(req);
  const result = await pool.query(
    `SELECT m.role FROM memberships m WHERE m.book_id = $1 AND m.user_id = $2`,
    [req.params.id, userId]
  );
  if (!result.rows.length) throw httpError(404, '找不到這本帳。');
  if (result.rows[0].role !== 'owner') throw httpError(403, '只有帳本擁有者可以刪除帳本。');
  await pool.query('DELETE FROM books WHERE id = $1 AND owner_id = $2', [req.params.id, userId]);
  res.json({ ok: true });
}));

app.post('/api/books/:id/ops', wrap(async (req, res) => {
  const userId = await requireUser(req);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT b.document, m.role
       FROM books b
       JOIN memberships m ON m.book_id = b.id AND m.user_id = $2
       WHERE b.id = $1
       FOR UPDATE OF b`,
      [req.params.id, userId]
    );
    if (!found.rows.length) throw httpError(404, '找不到這本帳。');
    const book = canonicalBook(found.rows[0].document);
    applyOp(book, req.body);
    validateBook(book);
    const clean = canonicalBook(book);
    await saveBook(client, clean);
    await client.query('COMMIT');
    res.json(present(clean, found.rows[0].role));
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/books/:id/invite', wrap(async (req, res) => {
  const userId = await requireUser(req);
  const result = await pool.query(
    `SELECT b.invite_token
     FROM books b
     JOIN memberships m ON m.book_id = b.id AND m.user_id = $2
     WHERE b.id = $1`,
    [req.params.id, userId]
  );
  if (!result.rows.length) throw httpError(404, '找不到這本帳。');
  res.json({ token: result.rows[0].invite_token });
}));

app.post('/api/join/:token', wrap(async (req, res) => {
  const userId = await requireUser(req);
  if (!/^[A-Za-z0-9_-]{10,80}$/.test(req.params.token)) throw httpError(404, '這個邀請連結無效。');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      'SELECT id, document FROM books WHERE invite_token = $1 FOR UPDATE',
      [req.params.token]
    );
    if (!found.rows.length) throw httpError(404, '這個邀請連結無效。');
    const bookId = found.rows[0].id;
    await client.query(
      `INSERT INTO memberships (user_id, book_id, role) VALUES ($1, $2, 'editor')
       ON CONFLICT (user_id, book_id) DO NOTHING`,
      [userId, bookId]
    );
    const role = await client.query(
      'SELECT role FROM memberships WHERE user_id = $1 AND book_id = $2',
      [userId, bookId]
    );
    await client.query('COMMIT');
    res.json({ book: present(found.rows[0].document, role.rows[0].role) });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/import', wrap(async (req, res) => {
  const userId = await requireUser(req);
  let data;
  try {
    data = validate(req.body);
  } catch (error) {
    throw httpError(400, error.message);
  }
  const client = await pool.connect();
  const ids = {};
  try {
    await client.query('BEGIN');
    for (const source of data.books) {
      const book = canonicalBook(source);
      validateBook(book);
      const existing = await client.query('SELECT owner_id FROM books WHERE id = $1 FOR UPDATE', [book.id]);
      if (!existing.rows.length) {
        await insertBook(client, userId, book);
        ids[source.id] = book.id;
        continue;
      }
      if (existing.rows[0].owner_id === userId) {
        await saveBook(client, book);
        ids[source.id] = book.id;
        continue;
      }
      book.id = crypto.randomUUID();
      await insertBook(client, userId, book);
      ids[source.id] = book.id;
    }
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    throw error;
  } finally {
    client.release();
  }
  res.json({ books: await listBooks(userId), ids });
}));

function sendApp(res) {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'splitbook.html'));
}

app.get('/', (req, res) => sendApp(res));
app.get('/join/:token', (req, res) => sendApp(res));
app.use('/api', (req, res) => res.status(404).json({ error: '找不到這個功能。' }));
app.use((error, req, res, next) => {
  const status = error.status || 500;
  if (status === 500) console.error(error);
  res.status(status).json({ error: status === 500 ? '帳本暫時無法儲存，請稍後再試。' : error.message });
});

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS books (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id),
  invite_token TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  currency TEXT NOT NULL,
  document JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS memberships (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor')),
  PRIMARY KEY (user_id, book_id)
);`;

async function initDb() {
  let lastError;
  for (let attempt = 1; attempt <= 15; attempt += 1) {
    try {
      await pool.query(schema);
      return;
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }
  throw lastError;
}

initDb().then(() => {
  const port = Number(process.env.PORT) || 8787;
  app.listen(port, () => console.log('splitbook listening on ' + port));
}).catch(error => {
  console.error(error);
  process.exit(1);
});
