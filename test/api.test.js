// End-to-end API tests against an in-memory MongoDB replica set
// (a replica set is required because balance mutations run in transactions).
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { advance } = require('../src/services/recurringService');

let app, replSet, counter = 0;

before(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  app = require('../server');
}, { timeout: 180000 });

after(async () => {
  await mongoose.disconnect();
  await replSet.stop();
});

const api = (token) => {
  const make = (method, url) => {
    const req = request(app)[method](url);
    if (token) req.set('Authorization', `Bearer ${token}`);
    return req;
  };
  return { get: u => make('get', u), post: u => make('post', u), put: u => make('put', u), delete: u => make('delete', u) };
};
const bal = async (token, accountId) =>
  (await api(token).get(`/api/accounts/${accountId}`).expect(200)).body.data.balance;

// Register a fresh user (gets seeded categories + Cash Wallet / Primary Bank Account).
async function makeUser(password = 'secret123') {
  const email = `user${++counter}-${Date.now()}@test.local`;
  const reg = await api().post('/api/auth/register').send({ name: 'Test User', email, password }).expect(201);
  const token = reg.body.token;
  const accounts = (await api(token).get('/api/accounts').expect(200)).body.data;
  const categories = (await api(token).get('/api/categories').expect(200)).body.data;
  return {
    token, email, password, userId: reg.body.user.id,
    bank: accounts.find(a => a.name === 'Primary Bank Account'),
    cash: accounts.find(a => a.name === 'Cash Wallet'),
    accounts, categories,
    cat: (name) => categories.find(c => c.name === name),
  };
}
const income = (u, amount, extra = {}) =>
  api(u.token).post('/api/transactions').send({ title: 'Salary', type: 'income', amount, account: u.bank._id, category: u.cat('Salary')._id, ...extra }).expect(201);

describe('expense tracker api', () => {
  test('health + auth guards', async () => {
    await api().get('/api/health').expect(200);
    await api().get('/api/accounts').expect(401);                       // no token
    await api('not-a-real-token').get('/api/accounts').expect(401);     // invalid token
    await api().get('/api/does-not-exist').expect(401);                  // auth runs before 404
    const u = await makeUser();
    await api(u.token).get('/api/does-not-exist').expect(404);
  });

  test('registration, login, seeded defaults', async () => {
    await api().post('/api/auth/register').send({ name: 'X' }).expect(400);
    await api().post('/api/auth/register').send({ name: 'X', email: 'a@b.co', password: '123' }).expect(400); // short pw

    const u = await makeUser();
    assert.ok(u.bank && u.cash, 'seeded accounts exist');
    assert.ok(u.cat('Salary') && u.cat('Food'), 'seeded categories exist');

    const dup = await api().post('/api/auth/register').send({ name: 'Dup', email: u.email, password: 'secret123' });
    assert.equal(dup.status, 409);

    await api().post('/api/auth/login').send({ email: u.email, password: 'wrong-password' }).expect(401);
    const login = await api().post('/api/auth/login').send({ email: u.email, password: u.password }).expect(200);
    assert.equal(login.body.user.email, u.email);
    assert.ok(!('password' in login.body.user), 'password never exposed');

    const me = await api(u.token).get('/api/auth/me').expect(200);
    assert.equal(me.body.user.id, u.userId);
  });

  test('transaction balance effects: income, expense, transfer, edit, delete', async () => {
    const u = await makeUser();
    await income(u, 10000);
    assert.equal(await bal(u.token, u.bank._id), 10000);

    const exp = await api(u.token).post('/api/transactions')
      .send({ title: 'Groceries', type: 'expense', amount: 2500, account: u.bank._id, category: u.cat('Food')._id }).expect(201);
    assert.equal(await bal(u.token, u.bank._id), 7500);

    // Insufficient funds: rejected, and nothing persisted.
    await api(u.token).post('/api/transactions')
      .send({ title: 'Too big', type: 'expense', amount: 99999, account: u.bank._id }).expect(400);
    assert.equal(await bal(u.token, u.bank._id), 7500);
    const list1 = await api(u.token).get('/api/transactions').expect(200);
    assert.equal(list1.body.pagination.total, 2);

    // Transfer validation + effect.
    await api(u.token).post('/api/transactions')
      .send({ title: 'Self', type: 'transfer', amount: 100, account: u.bank._id, destinationAccount: u.bank._id }).expect(400);
    await api(u.token).post('/api/transactions')
      .send({ title: 'No dest', type: 'transfer', amount: 100, account: u.bank._id }).expect(400);
    await api(u.token).post('/api/transactions')
      .send({ title: 'To cash', type: 'transfer', amount: 2000, account: u.bank._id, destinationAccount: u.cash._id }).expect(201);
    assert.equal(await bal(u.token, u.bank._id), 5500);
    assert.equal(await bal(u.token, u.cash._id), 2000);

    // Referencing another user's account is rejected.
    const other = await makeUser();
    await api(u.token).post('/api/transactions')
      .send({ title: 'Stolen', type: 'expense', amount: 1, account: other.bank._id }).expect(400);

    // Edit amount 2500 -> 3000 reverses old effect, applies new: 5500 - 500 = 5000.
    await api(u.token).put(`/api/transactions/${exp.body.data._id}`).send({ amount: 3000 }).expect(200);
    assert.equal(await bal(u.token, u.bank._id), 5000);

    // Delete reverses: back to 8000.
    await api(u.token).delete(`/api/transactions/${exp.body.data._id}`).expect(200);
    assert.equal(await bal(u.token, u.bank._id), 8000);
    await api(u.token).get(`/api/transactions/${exp.body.data._id}`).expect(404);
    const list2 = await api(u.token).get('/api/transactions?limit=200').expect(200);
    assert.equal(list2.body.pagination.total, 2, 'only income + transfer remain');
  });

  test('user isolation', async () => {
    const a = await makeUser(); await income(a, 500);
    const b = await makeUser();
    const bAccounts = (await api(b.token).get('/api/accounts').expect(200)).body.data;
    assert.ok(!bAccounts.some(x => x._id === a.bank._id));
    const bTxns = await api(b.token).get('/api/transactions').expect(200);
    assert.equal(bTxns.body.pagination.total, 0);
    const aTxn = (await api(a.token).get('/api/transactions').expect(200)).body.data[0];
    await api(b.token).get(`/api/transactions/${aTxn._id}`).expect(404);
    await api(b.token).get(`/api/accounts/${a.bank._id}`).expect(404);
  });

  test('savings goals: fund via savings txn, add, withdraw', async () => {
    const u = await makeUser();
    await income(u, 10000);
    const goal = (await api(u.token).post('/api/savings-goals')
      .send({ name: 'Emergency', targetAmount: 5000, currentAmount: 1000, account: u.bank._id }).expect(201)).body.data;
    assert.equal(goal.currentAmount, 1000, 'initial funding applied to goal');
    assert.equal(await bal(u.token, u.bank._id), 9000, 'and debited from account');

    await api(u.token).post(`/api/savings-goals/${goal._id}/add-money`).send({ amount: 1500, account: u.bank._id }).expect(200);
    assert.equal(await bal(u.token, u.bank._id), 7500);
    let g = (await api(u.token).get('/api/savings-goals').expect(200)).body.data.find(x => x._id === goal._id);
    assert.equal(g.currentAmount, 2500);
    assert.equal(g.progress, 50);

    await api(u.token).post(`/api/savings-goals/${goal._id}/withdraw`).send({ amount: 2501, account: u.bank._id }).expect(400); // over-withdraw
    await api(u.token).post(`/api/savings-goals/${goal._id}/withdraw`).send({ amount: 500, account: u.bank._id }).expect(200);
    g = (await api(u.token).get('/api/savings-goals').expect(200)).body.data.find(x => x._id === goal._id);
    assert.equal(g.currentAmount, 2000);
    assert.equal(await bal(u.token, u.bank._id), 8000);
  });

  test('budgets enrich spent/exceeded + notifications lifecycle', async () => {
    const u = await makeUser();
    await income(u, 10000);
    const cat = (await api(u.token).post('/api/categories').send({ name: 'BudgetTestCat', type: 'expense' }).expect(201)).body.data;
    const budget = (await api(u.token).post('/api/budgets')
      .send({ name: 'BudgetTest', amount: 100, category: cat._id, period: 'monthly' }).expect(201)).body.data;

    await api(u.token).post('/api/transactions')
      .send({ title: 'Overspend', type: 'expense', amount: 150, account: u.bank._id, category: cat._id }).expect(201);

    const got = (await api(u.token).get(`/api/budgets/${budget._id}`).expect(200)).body.data;
    assert.equal(got.spent, 150);
    assert.equal(got.remaining, -50);
    assert.equal(got.percentage, 150);
    assert.equal(got.exceeded, true);

    const notifs = await api(u.token).get('/api/notifications').expect(200);
    assert.ok(notifs.body.data.some(n => n.type === 'budget'), 'budget-limit notification created');
    const unreadBefore = notifs.body.unread;
    assert.ok(unreadBefore >= 1);
    await api(u.token).put(`/api/notifications/${notifs.body.data[0]._id}/read`).expect(200);
    const after = await api(u.token).get('/api/notifications').expect(200);
    assert.equal(after.body.unread, unreadBefore - 1);
    await api(u.token).put('/api/notifications/read-all').expect(200);
    assert.equal((await api(u.token).get('/api/notifications').expect(200)).body.unread, 0);
  });

  test('recurring transactions materialize due occurrences', async () => {
    const u = await makeUser();
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth() - 2, 15);
    let expected = 0; for (let d = new Date(start); d <= now; d = advance(d, 'monthly')) expected++;
    assert.ok(expected >= 2);

    const rec = (await api(u.token).post('/api/recurring-transactions').send({
      title: 'Stipend', type: 'income', amount: 500, account: u.cash._id,
      category: u.cat('Salary')._id, frequency: 'monthly', startDate: start.toISOString(),
    }).expect(201)).body.data;

    const history = (await api(u.token).get(`/api/recurring-transactions/${rec._id}/history`).expect(200)).body.data;
    assert.equal(history.length, expected);
    assert.equal(await bal(u.token, u.cash._id), expected * 500);

    const fresh = (await api(u.token).get(`/api/recurring-transactions/${rec._id}`).expect(200)).body.data;
    assert.ok(new Date(fresh.nextDate) > now, 'nextDate advanced into the future');

    // Idempotent: listing again creates nothing new.
    await api(u.token).get('/api/transactions').expect(200);
    const again = (await api(u.token).get(`/api/recurring-transactions/${rec._id}/history`).expect(200)).body.data;
    assert.equal(again.length, expected);
  });

  test('dashboard, reports summary consistency, exports, search, calendar, backup', async () => {
    const u = await makeUser();
    await income(u, 7000);
    await api(u.token).post('/api/transactions')
      .send({ title: 'ZebraUniqueTitleXYZ', type: 'expense', amount: 1200, account: u.bank._id, category: u.cat('Food')._id }).expect(201);

    const dash = (await api(u.token).get('/api/dashboard').expect(200)).body.data;
    assert.equal(dash.totalBalance, 5800);
    assert.equal(dash.period.income, 7000);
    assert.equal(dash.period.expenses, 1200);
    assert.equal(dash.trendGranularity, 'month'); // no range param = all time, clamped monthly buckets
    assert.ok(dash.trend.length >= 1); // all-time trend starts at earliest data month, no zero-fill decades
    assert.equal(dash.trend.reduce((s, b) => s + b.income, 0), 7000);
    assert.equal(dash.trend.reduce((s, b) => s + b.expense, 0), 1200);
    assert.deepEqual(dash.monthlyTrend, dash.trend);
    assert.ok(dash.categoryBreakdown.some(c => c.name === 'Food' && c.total === 1200));

    // Summary must agree with the raw transaction list.
    const all = (await api(u.token).get('/api/transactions?limit=200').expect(200)).body.data;
    const sum = (t) => all.filter(x => x.type === t).reduce((s, x) => s + x.amount, 0);
    const summary = (await api(u.token).get('/api/reports/summary').expect(200)).body.data;
    assert.equal(summary.totals.income, sum('income'));
    assert.equal(summary.totals.expense, sum('expense'));
    assert.equal(summary.totals.count, all.length);

    const csv = await api(u.token).get('/api/reports/export/csv').expect(200);
    assert.match(csv.headers['content-type'], /text\/csv/);
    assert.match(csv.text, /ZebraUniqueTitleXYZ/);
    assert.match(csv.text, /"Date","Title","Type","Amount"/);

    const xlsx = await api(u.token).get('/api/reports/export/excel').expect(200);
    assert.match(xlsx.headers['content-type'], /spreadsheetml/);

    const pdf = await api(u.token).get('/api/reports/export/pdf').expect(200);
    assert.match(pdf.headers['content-type'], /application\/pdf/);
    assert.equal(pdf.body.subarray(0, 4).toString(), '%PDF');

    const csvAlias = await api(u.token).get('/api/transactions/export/csv').expect(200);
    assert.match(csvAlias.headers['content-type'], /text\/csv/);

    const found = (await api(u.token).get('/api/search?q=zebra').expect(200)).body.data;
    assert.ok(found.transactions.some(t => t.title === 'ZebraUniqueTitleXYZ'));

    const cal = (await api(u.token).get('/api/transactions/calendar').expect(200)).body.data;
    assert.ok(Array.isArray(cal) && cal.length >= 2);

    const backup = (await api(u.token).get('/api/users/backup').expect(200)).body.data;
    assert.equal(backup.transactions.length, 2);
    assert.equal(backup.accounts.length, 2);
  });

  test('dashboard calculations respect the selected period only', async () => {
    const u = await makeUser();
    const now = new Date();
    const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 15);
    await income(u, 5000, { title: 'This month salary' }); // this month
    await income(u, 3000, { date: lastMonth.toISOString(), title: 'Last month salary' });
    await api(u.token).post('/api/transactions')
      .send({ title: 'This month expense', type: 'expense', amount: 1000, account: u.bank._id, category: u.cat('Food')._id }).expect(201);
    await api(u.token).post('/api/transactions')
      .send({ title: 'Last month expense', type: 'expense', amount: 400, account: u.bank._id, category: u.cat('Food')._id, date: lastMonth.toISOString() }).expect(201);

    const getDash = async (qs) => (await api(u.token).get(`/api/dashboard?${qs}`).expect(200)).body.data;

    const thisMonth = await getDash('range=month');
    assert.equal(thisMonth.period.income, 5000);
    assert.equal(thisMonth.period.expenses, 1000);
    assert.equal(thisMonth.period.count, 2);
    assert.equal(thisMonth.cashFlow, 4000);
    assert.equal(thisMonth.trendGranularity, 'day');
    assert.equal(thisMonth.trend.reduce((s, b) => s + b.income, 0), 5000);
    assert.equal(thisMonth.trend.reduce((s, b) => s + b.expense, 0), 1000);
    assert.equal(thisMonth.recentTransactions.length, 2);
    assert.ok(thisMonth.recentTransactions.every(t => t.title.includes('This month')));
    assert.equal(thisMonth.totalIncome, 8000, 'all-time total stays separate from period'); // all-time fields unchanged

    const lastMo = await getDash('range=last_month');
    assert.equal(lastMo.period.income, 3000);
    assert.equal(lastMo.period.expenses, 400);
    assert.equal(lastMo.period.count, 2);
    assert.ok(lastMo.recentTransactions.every(t => t.title.includes('Last month')));
    assert.equal(lastMo.trend.reduce((s, b) => s + b.income, 0), 3000);

    const today = await getDash('range=today');
    assert.equal(today.period.income, 5000); // only today's income counts
    assert.equal(today.period.expenses, 1000);
    assert.equal(today.recentTransactions.length, 2);

    const lmStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lmEnd = new Date(now.getFullYear(), now.getMonth(), 0);
    const custom = await getDash(`range=custom&from=${lmStart.toISOString().slice(0, 10)}&to=${lmEnd.toISOString().slice(0, 10)}`);
    assert.equal(custom.period.income, 3000);
    assert.equal(custom.period.expenses, 400);

    const all = await getDash('');
    assert.equal(all.period.income, 8000);
    assert.equal(all.period.expenses, 1400);
    assert.equal(all.period.count, 4);
  });

  test('password reset + change + profile update', async () => {
    const u = await makeUser();

    const forgot = await api().post('/api/auth/forgot-password').send({ email: u.email }).expect(200);
    assert.ok(forgot.body.resetToken, 'dev mode returns reset token when SMTP unset');
    await api().post(`/api/auth/reset-password/${forgot.body.resetToken}`).send({ password: 'newsecret456' }).expect(200);
    await api().post('/api/auth/login').send({ email: u.email, password: u.password }).expect(401);
    const relogin = await api().post('/api/auth/login').send({ email: u.email, password: 'newsecret456' }).expect(200);

    await api(relogin.body.token).put('/api/users/change-password')
      .send({ currentPassword: 'wrong', newPassword: 'another789' }).expect(400);
    await api(relogin.body.token).put('/api/users/change-password')
      .send({ currentPassword: 'newsecret456', newPassword: 'another789' }).expect(200);
    await api().post('/api/auth/login').send({ email: u.email, password: 'another789' }).expect(200);

    const upd = await api(relogin.body.token).put('/api/users/profile')
      .send({ currency: 'EUR', currencySymbol: '€', name: 'Renamed' }).expect(200);
    assert.equal(upd.body.user.currency, 'EUR');
    assert.equal(upd.body.user.name, 'Renamed');
  });

  test('monthly book: opening/closing carry-forward + debt lifecycle (payable)', async () => {
    const u = await makeUser();
    const now = new Date();
    const lm = new Date(now.getFullYear(), now.getMonth() - 1, 15);
    const lmPay = new Date(now.getFullYear(), now.getMonth() - 1, 20);
    const summary = async (y, m) => (await api(u.token).get(`/api/monthly/summary?year=${y}&month=${m}`).expect(200)).body.data;

    await income(u, 50000, { date: lm.toISOString(), title: 'Last month salary' });
    const debt = (await api(u.token).post('/api/debts')
      .send({ title: 'Shop credit', party: 'Ravi Stores', amount: 10000, account: u.bank._id, dateTaken: lm.toISOString() }).expect(201)).body.data;
    assert.equal(debt.remainingAmount, 10000);
    assert.equal(debt.status, 'pending');
    assert.equal(await bal(u.token, u.bank._id), 60000, 'borrowed money credited to account');

    const pay1 = await api(u.token).post(`/api/debts/${debt._id}/payments`)
      .send({ amount: 4000, account: u.bank._id, date: lmPay.toISOString() }).expect(201);
    assert.equal(pay1.body.data.remainingAmount, 6000);
    assert.equal(pay1.body.data.status, 'partial');
    assert.equal(await bal(u.token, u.bank._id), 56000, 'repayment debited from account');

    await income(u, 20000, { title: 'This month salary' });
    await api(u.token).post('/api/transactions')
      .send({ title: 'This month expense', type: 'expense', amount: 3000, account: u.bank._id, category: u.cat('Food')._id }).expect(201);

    const lmSum = await summary(lm.getFullYear(), lm.getMonth() + 1);
    assert.equal(lmSum.openingBalance, 0);
    assert.equal(lmSum.totalIncome, 50000);
    assert.equal(lmSum.currentMonthDebits, 10000);
    assert.equal(lmSum.previousMonthPendingDebits, 0);
    assert.equal(lmSum.totalAmountPaid, 4000);
    assert.equal(lmSum.closingBalance, 56000);
    assert.equal(lmSum.remainingBalance, 56000);
    assert.equal(lmSum.totalOutstandingDebt, 6000);
    assert.equal(lmSum.currentDebits.length, 1);
    assert.equal(lmSum.prevPendingDebits.length, 0);

    const tmSum = await summary(now.getFullYear(), now.getMonth() + 1);
    assert.equal(tmSum.openingBalance, 56000, 'prev closing becomes this opening');
    assert.equal(tmSum.totalIncome, 20000);
    assert.equal(tmSum.totalExpenses, 3000);
    assert.equal(tmSum.previousMonthPendingDebits, 6000, 'unpaid carried forward, not duplicated');
    assert.equal(tmSum.prevPendingDebits[0].pendingAtStart, 6000);
    assert.equal(tmSum.currentMonthDebits, 0);
    assert.equal(tmSum.totalAmountPaid, 0);
    assert.equal(tmSum.closingBalance, 73000);
    assert.equal(tmSum.totalOutstandingDebt, 6000);
    assert.equal(tmSum.accounts.find(a => a._id === u.bank._id).closingBalance, 73000);

    await api(u.token).post(`/api/debts/${debt._id}/payments`).send({ amount: 2500, account: u.bank._id }).expect(201);
    assert.equal(await bal(u.token, u.bank._id), 70500);
    const tmSum2 = await summary(now.getFullYear(), now.getMonth() + 1);
    assert.equal(tmSum2.totalAmountPaid, 2500);
    assert.equal(tmSum2.closingBalance, 70500);
    assert.equal(tmSum2.totalOutstandingDebt, 3500);
    assert.equal(tmSum2.paymentsThisMonth.length, 1);
    assert.equal(tmSum2.paymentsThisMonth[0].debtTitle, 'Shop credit');

    // Overpayment and insufficient account balance are rejected atomically.
    await api(u.token).post(`/api/debts/${debt._id}/payments`).send({ amount: 3501, account: u.bank._id }).expect(400);
    await api(u.token).post(`/api/debts/${debt._id}/payments`).send({ amount: 100, account: u.cash._id }).expect(400);
    const debtsNow = (await api(u.token).get('/api/debts').expect(200)).body.data;
    assert.equal(debtsNow.find(d => d._id === debt._id).paidAmount, 6500);

    // Track-only debt (no account): outstanding grows, closing balance untouched.
    const debt2 = (await api(u.token).post('/api/debts')
      .send({ title: 'Advance taken', amount: 1500, dateTaken: now.toISOString() }).expect(201)).body.data;
    const tmSum3 = await summary(now.getFullYear(), now.getMonth() + 1);
    assert.equal(tmSum3.currentMonthDebits, 1500);
    assert.equal(tmSum3.totalOutstandingDebt, 5000);
    assert.equal(tmSum3.closingBalance, 70500);

    // Next month: BOTH unpaid debts carried forward, opening = this closing.
    const nm = now.getMonth() + 1 === 12 ? 1 : now.getMonth() + 2;
    const ny = now.getMonth() + 1 === 12 ? now.getFullYear() + 1 : now.getFullYear();
    const nextSum = await summary(ny, nm);
    assert.equal(nextSum.openingBalance, 70500);
    assert.equal(nextSum.previousMonthPendingDebits, 5000);
    assert.equal(nextSum.prevPendingDebits.length, 2);
    assert.equal(nextSum.currentMonthDebits, 0);

    // Idempotent: repeated summaries never duplicate debts/payments.
    const again = await summary(now.getFullYear(), now.getMonth() + 1);
    assert.equal(again.totalOutstandingDebt, 5000);
    assert.equal((await api(u.token).get('/api/debts').expect(200)).body.data.length, 2);

    // Other users cannot see/pay these debts.
    const other = await makeUser();
    await api(other.token).get(`/api/debts/${debt._id}`).expect(404);
    await api(other.token).post(`/api/debts/${debt._id}/payments`).send({ amount: 1, account: other.bank._id }).expect(404);

    // Deleting a track-only debt is clean; deleting the main debt reverses
    // its credit (+10000) and both repayments (-6500) on the account.
    await api(u.token).delete(`/api/debts/${debt2._id}`).expect(200);
    await api(u.token).delete(`/api/debts/${debt._id}`).expect(200);
    assert.equal(await bal(u.token, u.bank._id), 67000);
    assert.equal((await api(u.token).get('/api/debts').expect(200)).body.data.length, 0);
    const afterDel = await summary(now.getFullYear(), now.getMonth() + 1);
    assert.equal(afterDel.totalOutstandingDebt, 0);
    assert.equal(afterDel.previousMonthPendingDebits, 0);
  });

  test('account & category CRUD guards', async () => {
    const u = await makeUser();
    await income(u, 300);

    const vault = (await api(u.token).post('/api/accounts')
      .send({ name: 'Vault', type: 'savings', openingBalance: 777 }).expect(201)).body.data;
    assert.equal(vault.balance, 777, 'openingBalance initializes balance');

    await api(u.token).delete(`/api/accounts/${u.bank._id}`).expect(400); // has transactions
    await api(u.token).delete(`/api/accounts/${vault._id}`).expect(200); // empty

    const cat = (await api(u.token).post('/api/categories').send({ name: 'TempCat', type: 'income' }).expect(201)).body.data;
    const txn = (await api(u.token).post('/api/transactions')
      .send({ title: 'Temp income', type: 'income', amount: 10, account: u.cash._id, category: cat._id }).expect(201)).body.data;
    await api(u.token).delete(`/api/categories/${cat._id}`).expect(200);
    const after = (await api(u.token).get(`/api/transactions/${txn._id}`).expect(200)).body.data;
    assert.equal(after.category, null, 'deleting a category nulls it on transactions');

    const fakeId = new mongoose.Types.ObjectId();
    await api(u.token).get(`/api/accounts/${fakeId}`).expect(404);
    await api(u.token).put(`/api/categories/${fakeId}`).send({ name: 'x' }).expect(404);
  });
});
