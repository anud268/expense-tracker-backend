const mongoose = require('mongoose');
const { Transaction, Budget, Notification, SavingsGoal } = require('../models');
const { asyncHandler } = require('../middleware/auth');
const { applyEffect, validateRefs, parseRange, round2 } = require('../utils/finance');
const { materializeDue } = require('../services/recurringService');

function pick(body, file) {
  const b = {
    title: body.title, type: body.type, amount: Number(body.amount),
    category: body.category || null, account: body.account,
    destinationAccount: body.destinationAccount || null,
    savingsGoal: body.savingsGoal || null,
    date: body.date ? new Date(body.date) : new Date(),
    paymentMethod: body.paymentMethod || 'bank',
    description: body.description || '',
  };
  if (file) b.attachment = `/uploads/${file.filename}`;
  return b;
}

async function checkBudget(userId, txn) {
  try {
    const month = new Date(txn.date).toISOString().slice(0, 7);
    const budgets = await Budget.find({ user: userId });
    for (const b of budgets) {
      let spent = 0;
      const q = { user: userId, type: { $in: ['expense', 'debit'] }, date: { $gte: new Date(new Date(txn.date).getFullYear(), new Date(txn.date).getMonth(), 1), $lte: new Date(new Date(txn.date).getFullYear(), new Date(txn.date).getMonth() + 1, 0, 23, 59, 59) } };
      if (b.category) q.category = b.category;
      if (b.period === 'weekly') {
        const d = new Date(txn.date); const start = new Date(d); start.setDate(d.getDate() - d.getDay()); start.setHours(0, 0, 0, 0);
        const end = new Date(start); end.setDate(start.getDate() + 7);
        q.date = { $gte: start, $lt: end };
      }
      spent = await Transaction.aggregate([{ $match: q }, { $group: { _id: null, total: { $sum: '$amount' } } }]).then(r => r[0]?.total || 0);
      if (spent >= b.amount) {
        await Notification.create({ user: userId, title: 'Budget limit reached', message: `Budget "${b.name}" is at ${round2(spent)}/${b.amount}`, type: 'budget', link: '/budgets' });
      }
    }
  } catch (e) { /* notification is best-effort */ }
}

const list = asyncHandler(async (req, res) => {
  await materializeDue(req.user._id);
  const q = { user: req.user._id };
  const { search, type, category, account, sort = '-date', page = 1, limit = 20 } = req.query;
  if (type) q.type = type;
  if (category) q.category = category;
  if (account) q.account = account;
  if (req.query.from || req.query.to || req.query.range) { const { from, to } = parseRange(req.query); q.date = { $gte: from, $lte: to }; }
  if (search) q.$or = [{ title: { $regex: search, $options: 'i' } }, { description: { $regex: search, $options: 'i' } }];
  const pageN = Math.max(1, +page), limitN = Math.min(200, Math.max(1, +limit));
  const total = await Transaction.countDocuments(q);
  const items = await Transaction.find(q).populate('category account destinationAccount savingsGoal', 'name color icon type').sort(sort).skip((pageN - 1) * limitN).limit(limitN).lean();
  res.json({ success: true, data: items, pagination: { page: pageN, limit: limitN, total, pages: Math.ceil(total / limitN) } });
});

const getOne = asyncHandler(async (req, res) => {
  const t = await Transaction.findOne({ _id: req.params.id, user: req.user._id }).populate('category account destinationAccount savingsGoal', 'name color icon type balance');
  if (!t) { const e = new Error('Transaction not found'); e.status = 404; throw e; }
  res.json({ success: true, data: t });
});

const create = asyncHandler(async (req, res) => {
  const body = pick(req.body, req.file);
  if (!body.title || !body.type || !body.account || !(body.amount > 0)) { const e = new Error('Title, type, account and positive amount required'); e.status = 400; throw e; }
  await validateRefs(req.user._id, body);
  body.user = req.user._id;
  let saved;
  const session = await mongoose.startSession();
  await session.withTransaction(async () => {
    const [t] = await Transaction.create([body], { session });
    await applyEffect(t, 1, session);
    saved = t;
  });
  session.endSession();
  await checkBudget(req.user._id, saved);
  if (saved.savingsGoal) {
    const g = await SavingsGoal.findById(saved.savingsGoal);
    if (g && g.currentAmount >= g.targetAmount) await Notification.create({ user: req.user._id, title: 'Savings goal completed', message: `"${g.name}" target reached`, type: 'goal', link: '/goals' });
  }
  const full = await Transaction.findById(saved._id).populate('category account destinationAccount savingsGoal', 'name color icon type');
  res.status(201).json({ success: true, data: full });
});

const update = asyncHandler(async (req, res) => {
  const existing = await Transaction.findOne({ _id: req.params.id, user: req.user._id });
  if (!existing) { const e = new Error('Transaction not found'); e.status = 404; throw e; }
  const body = pick({ ...existing.toObject(), ...req.body }, req.file);
  // Preserve attachment unless replaced
  if (!req.file && req.body.attachment === undefined) body.attachment = existing.attachment;
  await validateRefs(req.user._id, body);
  let saved;
  const session = await mongoose.startSession();
  await session.withTransaction(async () => {
    await applyEffect(existing, -1, session); // reverse old impact exactly
    Object.assign(existing, body);
    await existing.save({ session });
    await applyEffect(existing, 1, session); // apply new impact
    saved = existing;
  });
  session.endSession();
  const full = await Transaction.findById(saved._id).populate('category account destinationAccount savingsGoal', 'name color icon type');
  res.json({ success: true, data: full });
});

const remove = asyncHandler(async (req, res) => {
  const existing = await Transaction.findOne({ _id: req.params.id, user: req.user._id });
  if (!existing) { const e = new Error('Transaction not found'); e.status = 404; throw e; }
  const session = await mongoose.startSession();
  await session.withTransaction(async () => {
    await applyEffect(existing, -1, session);
    await existing.deleteOne({ session });
  });
  session.endSession();
  res.json({ success: true, message: 'Transaction deleted and balance reversed' });
});

const calendar = asyncHandler(async (req, res) => {
  await materializeDue(req.user._id);
  const { from, to } = parseRange({ ...req.query, range: req.query.range || 'month' });
  const items = await Transaction.find({ user: req.user._id, date: { $gte: from, $lte: to } }).populate('category', 'name color icon').sort('date').lean();
  res.json({ success: true, data: items });
});

module.exports = { list, getOne, create, update, remove, calendar };
