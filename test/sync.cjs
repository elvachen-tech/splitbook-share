'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const port = 8799;
const base = 'http://127.0.0.1:' + port;
const root = path.join(__dirname, '..');

function loadEnv(file) {
  return Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => {
    const index = line.indexOf('=');
    return [line.slice(0, index), line.slice(index + 1)];
  }));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function agent() {
  let cookie = '';
  return async (method, urlPath, body) => {
    const response = await fetch(base + urlPath, {
      method,
      headers: { 'content-type': 'application/json', cookie },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    for (const item of response.headers.getSetCookie?.() || []) {
      const pair = item.split(';')[0];
      if (pair.startsWith('sb_uid=')) cookie = pair;
    }
    const text = await response.text();
    let parsed = null;
    if (text) parsed = JSON.parse(text);
    return { status: response.status, body: parsed };
  };
}

function expense(id, title, amount, payer, category) {
  const half = Math.floor(amount / 2);
  return {
    id, title, category, date: '2026-12-07', amount, mode: 'equal', payer,
    shares: [{ id: 'm-a', amount: half }, { id: 'm-b', amount: amount - half }]
  };
}

async function main() {
  const env = { ...process.env, ...loadEnv(path.join(root, '.env')), PORT: String(port) };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  try {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const response = await fetch(base + '/health');
        if (response.ok) break;
      } catch { /* retry */ }
      if (child.exitCode != null) throw new Error('server exited\n' + logs);
      await new Promise(resolve => setTimeout(resolve, 500));
      if (attempt === 39) throw new Error('server did not start\n' + logs);
    }

    const owner = agent();
    const guest = agent();
    assert((await owner('POST', '/api/session')).status === 200, 'owner session');
    assert((await guest('POST', '/api/session')).status === 200, 'guest session');

    const shared = await owner('POST', '/api/books', { title: '測試共編', currency: 'JPY' });
    assert(shared.status === 201, 'create shared book');
    const privateBook = await owner('POST', '/api/books', { title: '私人帳', currency: 'TWD' });
    assert(privateBook.status === 201, 'create private book');
    const sharedId = shared.body.id;
    const privateId = privateBook.body.id;

    for (const name of [['m-a', '小明'], ['m-b', '小華']]) {
      const added = await owner('POST', '/api/books/' + sharedId + '/ops', { op: 'add-member', member: { id: name[0], name: name[1] } });
      assert(added.status === 200, 'add member ' + name[1] + ' ' + JSON.stringify(added.body));
    }

    const invite = await owner('GET', '/api/books/' + sharedId + '/invite');
    assert(invite.status === 200 && invite.body.token, 'invite token');
    const joined = await guest('POST', '/api/join/' + invite.body.token);
    assert(joined.status === 200 && joined.body.book.id === sharedId, 'guest joins shared book');
    const guestBooks = await guest('GET', '/api/books');
    assert(guestBooks.body.books.length === 1 && guestBooks.body.books[0].id === sharedId, 'guest sees only the invited book');
    assert((await guest('GET', '/api/books/' + privateId)).status === 404, 'guest cannot open the other book');
    assert((await guest('DELETE', '/api/books/' + privateId)).status === 404, 'guest cannot delete the other book');
    assert((await guest('DELETE', '/api/books/' + sharedId)).status === 403, 'guest cannot delete the shared book');
    assert((await guest('POST', '/api/join/not-a-real-token')).status === 404, 'bad invite');

    const [first, second] = await Promise.all([
      owner('POST', '/api/books/' + sharedId + '/ops', { op: 'upsert-expense', expense: expense('e-owner', '晚餐', 900, 'm-a', '餐飲') }),
      guest('POST', '/api/books/' + sharedId + '/ops', { op: 'upsert-expense', expense: expense('e-guest', '計程車', 300, 'm-b', '交通費') })
    ]);
    assert(first.status === 200 && second.status === 200, 'concurrent expenses ' + first.status + ' ' + second.status);

    const ownerView = await owner('GET', '/api/books/' + sharedId);
    const guestView = await guest('GET', '/api/books/' + sharedId);
    const ids = book => book.expenses.map(item => item.id).sort().join(',');
    assert(ids(ownerView.body) === 'e-guest,e-owner', 'both expenses kept for owner');
    assert(ids(guestView.body) === ids(ownerView.body), 'guest sees the same expenses');
    assert(ownerView.body.expenses.reduce((sum, item) => sum + item.amount, 0) === 1200, 'total is 1200');
    assert(JSON.stringify(ownerView.body.expenses) === JSON.stringify(guestView.body.expenses), 'expense lists match');

    const paid = await owner('POST', '/api/books/' + sharedId + '/ops', {
      op: 'add-payment',
      payment: { id: 'pay-1', from: 'm-b', to: 'm-a', amount: 100, date: '2026-12-07' }
    });
    assert(paid.status === 200, 'partial transfer ' + JSON.stringify(paid.body?.error || paid.status));
    const afterPay = await guest('GET', '/api/books/' + sharedId);
    assert(afterPay.body.payments.length === 1 && afterPay.body.payments[0].amount === 100, 'partial transfer is shared');
    const balances = new Map([['m-a', 0], ['m-b', 0]]);
    for (const item of afterPay.body.expenses) {
      balances.set(item.payer, balances.get(item.payer) + item.amount);
      for (const share of item.shares) balances.set(share.id, balances.get(share.id) - share.amount);
    }
    for (const item of afterPay.body.payments) {
      balances.set(item.from, balances.get(item.from) + item.amount);
      balances.set(item.to, balances.get(item.to) - item.amount);
    }
    assert(balances.get('m-a') === 200 && balances.get('m-b') === -200, 'settlement balances match after partial transfer');

    const fukuoka = {
      version: 1,
      active: 'fukuoka',
      books: [{
        id: 'fukuoka',
        title: '福岡',
        currency: 'JPY',
        members: [{ id: 'a', name: '資婷' }, { id: 'b', name: '朋友' }],
        expenses: [{
          id: 'dinner',
          category: '餐飲',
          title: '晚餐',
          date: '2026-04-02',
          amount: 450,
          mode: 'equal',
          payer: 'a',
          fx: { currency: 'TWD', original: 10000, rate: 4.5 },
          shares: [{ id: 'a', amount: 225 }, { id: 'b', amount: 225 }]
        }],
        payments: [{ id: 'part', from: 'b', to: 'a', amount: 100, date: '2026-04-03' }]
      }]
    };
    const imported = await owner('POST', '/api/import', fukuoka);
    assert(imported.status === 200, 'import fukuoka ' + JSON.stringify(imported.body?.error || imported.status));
    const saved = imported.body.books.find(book => book.id === 'fukuoka');
    assert(saved && saved.title === '福岡', 'fukuoka title');
    assert(saved.expenses[0].category === '餐飲' && saved.expenses[0].fx.rate === 4.5 && saved.expenses[0].fx.original === 10000, 'fx and category survived');
    assert(saved.payments[0].amount === 100, 'partial transfer survived import');
    const guestAfterImport = await guest('GET', '/api/books');
    assert(!guestAfterImport.body.books.some(book => book.id === 'fukuoka' || book.id === privateId), 'import did not reveal other books');

    assert((await owner('DELETE', '/api/books/' + sharedId)).status === 200, 'owner deletes shared book');
    assert((await guest('GET', '/api/books/' + sharedId)).status === 404, 'deleted book is gone');
    assert((await owner('DELETE', '/api/books/' + privateId)).status === 200, 'owner deletes private book');
    assert((await owner('DELETE', '/api/books/fukuoka')).status === 200, 'owner deletes imported book');
    console.log('sync checks passed');
  } finally {
    child.kill();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
