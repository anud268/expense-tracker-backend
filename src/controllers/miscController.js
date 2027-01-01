const mongoose = require('mongoose');
const { Account, Category, Budget, SavingsGoal, RecurringTransaction, Notification, Transaction } = require('../models');
const { asyncHandler } = require('../middleware/auth');
const { applyEffect, validateRefs, round2 } = require('../utils/finance');
const { materializeDue, advance } = require('../services/recurringService');

function crud(opts) {
  const { list, getOne, create, update, remove } = opts;
  return { list, getOne, create, update, remove };
}
async function own(Model, id, userId) {
  const d = await Model.findOne({ _id: id, user: userId });
  if (!d) { const e = new Error(`${Model.modelName} not found`); e.status = 404; throw e; }
  return d;
}
const pickFields = (body, fields) => Object.fromEntries(fields.filter(f => body[f] !== undefined).map(f => [f, body[f]]));

// ---------- Accounts ----------
const accounts = crud({
  list: asyncHandler(async (req, res) => {
    const items = await Account.find({ user: req.user._id }).sort('-createdAt').lean();
    for (const a of items) {
      const agg = await Transaction.aggregate([
        { $match: { user: req.user._id, type: { $in: ['income', 'expense', 'credit', 'debit'] }, account: a._id } },
        { $group: { _id: '$type', total: { $sum: '$amount' } } },
      ]);
      a.income = round2(agg.find(x => x._id === 'income')?.total || 0);
      a.credit = round2(agg.find(x => x._id === 'credit')?.total || 0);
      a.expense = round2(agg.find(x => x._id === 'expense')?.total || 0);
      a.debit = round2(agg.find(x => x._id === 'debit')?.total || 0);
    }
    res.json({ success: true, data: items });
  }),
  getOne: asyncHandler(async (req, res) => res.json({ success: true, data: await own(Account, req.params.id, req.user._id) })),
  create: asyncHandler(async (req, res) => {
    const b = pickFields(req.body, ['name', 'type', 'balance', 'openingBalance', 'currency', 'color', 'notes']);
    if (!b.name) { const e = new Error('Account name required'); e.status = 400; throw e; }
    if (b.openingBalance !== undefined) b.balance = b.openingBalance;
    const d = await Account.create({ ...b, user: req.user._id });
    res.status(201).json({ success: true, data: d });
  }),
  update: asyncHandler(async (req, res) => {
    const d = await own(Account, req.params.id, req.user._id);
    // Balance is transaction-driven; only allow manual adjustment via openingBalance delta documented in UI? Keep balance editable only when no transactions? Spec: account balance managed — allow direct set as adjustment.
    Object.assign(d, pickFields(req.body, ['name', 'type', 'balance', 'openingBalance', 'currency', 'color', 'notes']));
    if (req.body.openingBalance !== undefined && req.body.balance === undefined) d.balance = req.body.openingBalance;
    await d.save();
    res.json({ success: true, data: d });
  }),
  remove: asyncHandler(async (req, res) => {
    const d = await own(Account, req.params.id, req.user._id);
    const n = await Transaction.countDocuments({ user: req.user._id, $or: [{ account: d._id }, { destinationAccount: d._id }] });
    if (n > 0) { const e = new Error('Cannot delete account with transactions. Delete/move its transactions first.'); e.status = 400; throw e; }
    await d.deleteOne(); res.json({ success: true, message: 'Account deleted' });
  }),
});

// ---------- Categories ----------
const categories = crud({
  list: asyncHandler(async (req, res) => res.json({ success: true, data: await Category.find({ user: req.user._id }).sort('name').lean() })),
  getOne: asyncHandler(async (req, res) => res.json({ success: true, data: await own(Category, req.params.id, req.user._id) })),
  create: asyncHandler(async (req, res) => {
    const b = pickFields(req.body, ['name', 'type', 'icon', 'color']);
    if (!b.name) { const e = new Error('Category name required'); e.status = 400; throw e; }
    res.status(201).json({ success: true, data: await Category.create({ ...b, user: req.user._id }) });
  }),
  update: asyncHandler(async (req, res) => { const d = await own(Category, req.params.id, req.user._id); Object.assign(d, pickFields(req.body, ['name', 'type', 'icon', 'color'])); await d.save(); res.json({ success: true, data: d }); }),
  remove: asyncHandler(async (req, res) => {
    const d = await own(Category, req.params.id, req.user._id);
    await Transaction.updateMany({ user: req.user._id, category: d._id }, { $set: { category: null } });
    await d.deleteOne(); res.json({ success: true, message: 'Category deleted' });
  }),
});

// ---------- Budgets ----------
async function enrichBudget(b, userId) {
  const o = b.toObject ? b.toObject() : b;
  const now = new Date(); let from, to;
  if (o.period === 'weekly') { from = new Date(now); from.setDate(now.getDate() - now.getDay()); from.setHours(0, 0, 0, 0); to = new Date(from); to.setDate(from.getDate() + 7); }
  else if (o.period === 'yearly') { from = new Date(now.getFullYear(), 0, 1); to = new Date(now.getFullYear() + 1, 0, 1); }
  else { from = new Date(now.getFullYear(), now.getMonth(), 1); to = new Date(now.getFullYear(), now.getMonth() + 1, 1); }
  const q = { user: userId, type: { $in: ['expense', 'debit'] }, date: { $gte: from, $lt: to } };
  const catId = o.category && (o.category._id || o.category); // list() populates category -> object, not ObjectId
  if (catId) q.category = catId;
  const agg = await Transaction.aggregate([{ $match: q }, { $group: { _id: null, total: { $sum: '$amount' } } }]);
  o.spent = round2(agg[0]?.total || 0);
  o.remaining = round2(o.amount - o.spent);
  o.percentage = o.amount ? round2(Math.min(999, (o.spent / o.amount) * 100)) : 0;
  o.exceeded = o.spent > o.amount;
  return o;
}
const budgets = crud({
  list: asyncHandler(async (req, res) => {
    const items = await Budget.find({ user: req.user._id }).populate('category', 'name color icon').sort('-createdAt').lean();
    const enriched = await Promise.all(items.map(b => enrichBudget(b, req.user._id)));
    res.json({ success: true, data: enriched });
  }),
  getOne: asyncHandler(async (req, res) => res.json({ success: true, data: await enrichBudget(await own(Budget, req.params.id, req.user._id), req.user._id) })),
  create: asyncHandler(async (req, res) => {
    const b = pickFields(req.body, ['name', 'amount', 'period', 'category', 'month', 'startDate', 'endDate', 'notes']);
    if (!b.name || !(b.amount > 0)) { const e = new Error('Name and positive amount required'); e.status = 400; throw e; }
    if (!b.month) b.month = new Date().toISOString().slice(0, 7);
    res.status(201).json({ success: true, data: await enrichBudget(await Budget.create({ ...b, user: req.user._id }), req.user._id) });
  }),
  update: asyncHandler(async (req, res) => { const d = await own(Budget, req.params.id, req.user._id); Object.assign(d, pickFields(req.body, ['name', 'amount', 'period', 'category', 'month', 'startDate', 'endDate', 'notes'])); await d.save(); res.json({ success: true, data: await enrichBudget(d, req.user._id) }); }),
  remove: asyncHandler(async (req, res) => { const d = await own(Budget, req.params.id, req.user._id); await d.deleteOne(); res.json({ success: true, message: 'Budget deleted' }); }),
});

// ---------- Savings Goals ----------
const goals = crud({
  list: asyncHandler(async (req, res) => {
    const items = await SavingsGoal.find({ user: req.user._id }).sort('-createdAt').lean();
    items.forEach(g => { g.progress = g.targetAmount ? round2(Math.min(100, (g.currentAmount / g.targetAmount) * 100)) : 0; g.completed = g.currentAmount >= g.targetAmount; });
    res.json({ success: true, data: items });
  }),
  getOne: asyncHandler(async (req, res) => res.json({ success: true, data: await own(SavingsGoal, req.params.id, req.user._id) })),
  create: asyncHandler(async (req, res) => {
    const b = pickFields(req.body, ['name', 'targetAmount', 'currentAmount', 'targetDate', 'color', 'icon', 'notes', 'account']);
    if (!b.name || !(b.targetAmount > 0)) { const e = new Error('Name and positive target required'); e.status = 400; throw e; }
    // Initial funding via a savings transaction from account if requested
    if (b.currentAmount > 0 && req.body.account) {
      const acct = await Account.findOne({ _id: req.body.account, user: req.user._id });
      if (!acct) { const e = new Error('Funding account not found'); e.status = 400; throw e; }
    }
    const goal = await SavingsGoal.create({ ...pickFields(b, ['name', 'targetAmount', 'targetDate', 'color', 'icon', 'notes']), user: req.user._id, currentAmount: 0 });
    if (b.currentAmount > 0 && req.body.account) {
      const session = await mongoose.startSession();
      await session.withTransaction(async () => {
        const [t] = await Transaction.create([{ user: req.user._id, title: `Initial funding: ${goal.name}`, type: 'savings', amount: b.currentAmount, account: req.body.account, savingsGoal: goal._id, date: new Date(), description: 'Savings goal initial funding' }], { session });
        await applyEffect(t, 1, session);
      }); session.endSession();
    }
    if (b.currentAmount > 0 && req.body.account) {
      // applyEffect loads+saves its own copy of the goal inside the transaction;
      // saving this stale instance afterwards would overwrite the funded amount,
      // so just sync this instance from the DB for the response.
      const fresh = await SavingsGoal.findById(goal._id).lean();
      if (fresh) goal.currentAmount = fresh.currentAmount;
    } else {
      if (b.currentAmount) goal.currentAmount = b.currentAmount;
      await goal.save();
    }
    res.status(201).json({ success: true, data: goal });
  }),
  update: asyncHandler(async (req, res) => { const d = await own(SavingsGoal, req.params.id, req.user._id); Object.assign(d, pickFields(req.body, ['name', 'targetAmount', 'targetDate', 'color', 'icon', 'notes'])); await d.save(); res.json({ success: true, data: d }); }),
  remove: asyncHandler(async (req, res) => { const d = await own(SavingsGoal, req.params.id, req.user._id); await d.deleteOne(); res.json({ success: true, message: 'Goal deleted' }); }),
});

const goalAddMoney = asyncHandler(async (req, res) => {
  const goal = await own(SavingsGoal, req.params.id, req.user._id);
  const { amount, account } = req.body;
  if (!(amount > 0) || !account) { const e = new Error('Amount and account required'); e.status = 400; throw e; }
  const session = await mongoose.startSession();
  let t;
  await session.withTransaction(async () => { [t] = await Transaction.create([{ user: req.user._id, title: `Added to ${goal.name}`, type: 'savings', amount, account, savingsGoal: goal._id, date: new Date(), description: 'Savings goal contribution' }], { session }); await applyEffect(t, 1, session); });
  session.endSession();
  const fresh = await SavingsGoal.findById(goal._id);
  if (fresh.currentAmount >= fresh.targetAmount) await Notification.create({ user: req.user._id, title: 'Savings goal completed', message: `"${fresh.name}" target reached!`, type: 'goal', link: '/goals' });
  res.json({ success: true, data: fresh, transaction: t });
});
const goalWithdraw = asyncHandler(async (req, res) => {
  const goal = await own(SavingsGoal, req.params.id, req.user._id);
  const { amount, account } = req.body;
  if (!(amount > 0) || !account) { const e = new Error('Amount and account required'); e.status = 400; throw e; }
  if (amount > goal.currentAmount) { const e = new Error('Cannot withdraw more than saved in goal'); e.status = 400; throw e; }
  const session = await mongoose.startSession();
  await session.withTransaction(async () => {
    // Reverse a savings contribution: goal decreases, account increases (exactly the inverse of a savings txn).
    const fake = { type: 'savings', amount: Number(amount), account, savingsGoal: goal._id };
    await applyEffect(fake, -1, session);
    // Record the withdrawal as a credit transaction for the audit trail (balance already moved above).
    await Transaction.create([{ user: req.user._id, title: `Withdrew from ${goal.name}`, type: 'credit', amount: Number(amount), account, date: new Date(), description: 'Savings goal withdrawal' }], { session });
  });
  session.endSession();
  res.json({ success: true, data: await SavingsGoal.findById(goal._id), message: 'Withdrawn to account' });
});

// ---------- Recurring ----------
const recurring = crud({
  list: asyncHandler(async (req, res) => { await materializeDue(req.user._id); res.json({ success: true, data: await RecurringTransaction.find({ user: req.user._id }).populate('category account destinationAccount savingsGoal', 'name color icon').sort('nextDate').lean() }); }),
  getOne: asyncHandler(async (req, res) => { await materializeDue(req.user._id); res.json({ success: true, data: await own(RecurringTransaction, req.params.id, req.user._id) }); }),
  create: asyncHandler(async (req, res) => {
    const b = pickFields(req.body, ['title', 'type', 'amount', 'category', 'account', 'destinationAccount', 'savingsGoal', 'frequency', 'startDate', 'endDate', 'isActive', 'paymentMethod', 'description']);
    if (!b.title || !b.type || !(b.amount > 0) || !b.account) { const e = new Error('Title, type, amount and account required'); e.status = 400; throw e; }
    await validateRefs(req.user._id, b);
    b.nextDate = b.nextDate || b.startDate || new Date();
    if (!b.startDate) b.startDate = b.nextDate;
    const d = await RecurringTransaction.create({ ...b, user: req.user._id, nextDate: new Date(b.nextDate) });
    await materializeDue(req.user._id);
    res.status(201).json({ success: true, data: d });
  }),
  update: asyncHandler(async (req, res) => { const d = await own(RecurringTransaction, req.params.id, req.user._id); Object.assign(d, pickFields(req.body, ['title', 'type', 'amount', 'category', 'account', 'destinationAccount', 'savingsGoal', 'frequency', 'startDate', 'endDate', 'nextDate', 'isActive', 'paymentMethod', 'description'])); await validateRefs(req.user._id, d.toObject()); await d.save(); res.json({ success: true, data: d }); }),
  remove: asyncHandler(async (req, res) => { const d = await own(RecurringTransaction, req.params.id, req.user._id); await d.deleteOne(); res.json({ success: true, message: 'Recurring transaction deleted' }); }),
});
const recurringHistory = asyncHandler(async (req, res) => {
  await own(RecurringTransaction, req.params.id, req.user._id);
  res.json({ success: true, data: await Transaction.find({ user: req.user._id, recurringId: req.params.id }).sort('-date').lean() });
});

// ---------- Notifications ----------
const notifications = {
  list: asyncHandler(async (req, res) => res.json({
    success: true,
    data: await Notification.find({ user: req.user._id }).sort('-createdAt').limit(100).lean(),
    unread: await Notification.countDocuments({ user: req.user._id, isRead: false }),
  })),
  markRead: asyncHandler(async (req, res) => { const n = await Notification.findOneAndUpdate({ _id: req.params.id, user: req.user._id }, { isRead: true }, { new: true }); if (!n) { const e = new Error('Notification not found'); e.status = 404; throw e; } res.json({ success: true, data: n }); }),
  markAllRead: asyncHandler(async (req, res) => { await Notification.updateMany({ user: req.user._id, isRead: false }, { isRead: true }); res.json({ success: true, message: 'All marked read' }); }),
  remove: asyncHandler(async (req, res) => { const n = await Notification.findOneAndDelete({ _id: req.params.id, user: req.user._id }); if (!n) { const e = new Error('Not found'); e.status = 404; throw e; } res.json({ success: true, message: 'Deleted' }); }),
};

// ---------- Global search ----------
const globalSearch = asyncHandler(async (req, res) => {
  const q = req.query.q || '';
  if (!q) return res.json({ success: true, data: { transactions: [], accounts: [], categories: [], goals: [] } });
  const rx = { $regex: q, $options: 'i' };
  const [transactions, accounts, categories, goals] = await Promise.all([
    Transaction.find({ user: req.user._id, $or: [{ title: rx }, { description: rx }] }).sort('-date').limit(10).lean(),
    Account.find({ user: req.user._id, name: rx }).limit(10).lean(),
    Category.find({ user: req.user._id, name: rx }).limit(10).lean(),
    SavingsGoal.find({ user: req.user._id, name: rx }).limit(10).lean(),
  ]);
  res.json({ success: true, data: { transactions, accounts, categories, goals } });
});

module.exports = { accounts, categories, budgets, goals, goalAddMoney, goalWithdraw, recurring, recurringHistory, notifications, globalSearch };
