const mongoose = require('mongoose');
const { Debt, DebtPayment, Transaction, Account } = require('../models');
const { asyncHandler } = require('../middleware/auth');
const { applyEffect, round2 } = require('../utils/finance');

async function ownDebt(id, userId) {
  const d = await Debt.findOne({ _id: id, user: userId });
  if (!d) { const e = new Error('Debt not found'); e.status = 404; throw e; }
  return d;
}
async function paidTotal(debtId) {
  const agg = await DebtPayment.aggregate([{ $match: { debt: new mongoose.Types.ObjectId(debtId) } }, { $group: { _id: null, total: { $sum: '$amount' } } }]);
  return round2(agg[0]?.total || 0);
}
function enrich(d, paid) {
  const o = d.toObject ? d.toObject() : d;
  o.paidAmount = round2(paid);
  o.remainingAmount = round2(Math.max(0, o.amount - paid));
  o.percentage = o.amount ? round2(Math.min(100, (paid / o.amount) * 100)) : 0;
  o.status = o.remainingAmount <= 0 ? 'paid' : paid > 0 ? 'partial' : 'pending';
  return o;
}
async function enrichAll(debts) {
  if (!debts.length) return [];
  const agg = await DebtPayment.aggregate([
    { $match: { debt: { $in: debts.map(d => d._id) } } },
    { $group: { _id: '$debt', total: { $sum: '$amount' } } },
  ]);
  const paidMap = Object.fromEntries(agg.map(a => [String(a._id), a.total]));
  return debts.map(d => enrich(d, paidMap[String(d._id)] || 0));
}

const bad = (msg) => { const e = new Error(msg); e.status = 400; return e; };
const pick = (body, fields) => Object.fromEntries(fields.filter(f => body[f] !== undefined).map(f => [f, body[f]]));

const debts = {
  list: asyncHandler(async (req, res) => {
    let items = await enrichAll(await Debt.find({ user: req.user._id }).populate('account', 'name').sort('-dateTaken').lean());
    if (req.query.status) items = items.filter(d => d.status === req.query.status);
    res.json({ success: true, data: items });
  }),
  getOne: asyncHandler(async (req, res) => {
    const d = await ownDebt(req.params.id, req.user._id);
    res.json({ success: true, data: enrich(d, await paidTotal(d._id)) });
  }),
  // Take a new debt (payable). If an account is given, the borrowed money is
  // credited to it via a linked 'credit' transaction inside one DB transaction.
  create: asyncHandler(async (req, res) => {
    const b = pick(req.body, ['title', 'party', 'amount', 'account', 'dateTaken', 'dueDate', 'notes']);
    b.amount = Number(b.amount);
    if (!b.title || !(b.amount > 0)) throw bad('Title and positive amount required');
    if (b.account) {
      if (!await Account.findOne({ _id: b.account, user: req.user._id })) throw bad('Account not found');
    } else b.account = null;
    b.dateTaken = b.dateTaken ? new Date(b.dateTaken) : new Date();
    let saved;
    const session = await mongoose.startSession();
    await session.withTransaction(async () => {
      const [d] = await Debt.create([{ ...b, user: req.user._id }], { session });
      if (b.account) {
        const [t] = await Transaction.create([{
          user: req.user._id, title: `Borrowed: ${b.title}`, type: 'credit', amount: b.amount,
          account: b.account, debt: d._id, date: b.dateTaken, description: b.notes || 'Debt taken',
        }], { session });
        await applyEffect(t, 1, session);
        d.creationTransaction = t._id;
        await d.save({ session });
      }
      saved = d;
    });
    session.endSession();
    res.status(201).json({ success: true, data: enrich(saved, 0) });
  }),
  update: asyncHandler(async (req, res) => {
    const d = await ownDebt(req.params.id, req.user._id);
    const fields = pick(req.body, ['title', 'party', 'dueDate', 'notes']);
    Object.assign(d, fields);
    let newAmount = d.amount;
    if (req.body.amount !== undefined) {
      newAmount = Number(req.body.amount);
      if (!(newAmount > 0)) throw bad('Amount must be positive');
      if (newAmount < await paidTotal(d._id)) throw bad('Amount cannot be less than amount already paid');
    }
    if (newAmount !== d.amount && d.creationTransaction) {
      // Re-price the linked credit transaction: reverse old effect, apply new.
      const session = await mongoose.startSession();
      await session.withTransaction(async () => {
        const t = await Transaction.findById(d.creationTransaction).session(session);
        if (t) {
          await applyEffect(t, -1, session);
          t.amount = newAmount;
          await t.save({ session });
          await applyEffect(t, 1, session);
        }
        d.amount = newAmount;
        await d.save({ session });
      });
      session.endSession();
    } else {
      d.amount = newAmount;
      await d.save();
    }
    res.json({ success: true, data: enrich(d, await paidTotal(d._id)) });
  }),
  // Deletes the debt, its payments and their linked transactions, reversing
  // every balance effect. Aborts (400) if reversing would overdraw an account.
  remove: asyncHandler(async (req, res) => {
    const d = await ownDebt(req.params.id, req.user._id);
    const session = await mongoose.startSession();
    await session.withTransaction(async () => {
      const payments = await DebtPayment.find({ debt: d._id }).session(session);
      for (const p of payments) {
        if (p.transaction) {
          const t = await Transaction.findById(p.transaction).session(session);
          if (t) { await applyEffect(t, -1, session); await t.deleteOne({ session }); }
        }
      }
      await DebtPayment.deleteMany({ debt: d._id }, { session });
      if (d.creationTransaction) {
        const t = await Transaction.findById(d.creationTransaction).session(session);
        if (t) { await applyEffect(t, -1, session); await t.deleteOne({ session }); }
      }
      await d.deleteOne({ session });
    });
    session.endSession();
    res.json({ success: true, message: 'Debt deleted and balances reversed' });
  }),
};

// Record a repayment: creates the payment + a linked 'debit' transaction
// (money out of the chosen account) atomically. Rejects overpayment.
const addPayment = asyncHandler(async (req, res) => {
  const debt = await ownDebt(req.params.id, req.user._id);
  const amount = Number(req.body.amount);
  const { account, notes } = req.body;
  if (!(amount > 0)) throw bad('Positive payment amount required');
  if (!account) throw bad('Account required for payment');
  if (!await Account.findOne({ _id: account, user: req.user._id })) throw bad('Account not found');
  const paid = await paidTotal(debt._id);
  if (round2(paid + amount) > debt.amount) throw bad(`Payment exceeds outstanding amount (${round2(debt.amount - paid)} remaining)`);
  const date = req.body.date ? new Date(req.body.date) : new Date();
  let savedPayment;
  const session = await mongoose.startSession();
  await session.withTransaction(async () => {
    const [t] = await Transaction.create([{
      user: req.user._id, title: `Debt payment: ${debt.title}`, type: 'debit', amount,
      account, debt: debt._id, date, description: notes || 'Debt repayment',
    }], { session });
    await applyEffect(t, 1, session); // may throw insufficient-balance -> whole payment aborts
    const [p] = await DebtPayment.create([{
      user: req.user._id, debt: debt._id, amount, account, transaction: t._id, date, notes: notes || '',
    }], { session });
    savedPayment = p;
  });
  session.endSession();
  const fresh = await Debt.findById(debt._id);
  res.status(201).json({ success: true, data: enrich(fresh, await paidTotal(fresh._id)), payment: savedPayment });
});

const listPayments = asyncHandler(async (req, res) => {
  await ownDebt(req.params.id, req.user._id);
  const data = await DebtPayment.find({ debt: req.params.id, user: req.user._id }).populate('account', 'name').sort('-date').lean();
  res.json({ success: true, data });
});

module.exports = { debts, addPayment, listPayments, enrich, paidTotal };
