const { Transaction, Account, Debt, DebtPayment } = require('../models');
const { asyncHandler } = require('../middleware/auth');
const { round2 } = require('../utils/finance');
const { materializeDue } = require('../services/recurringService');

// Balance effect of a transaction type on the account it belongs to.
// Transfers net to zero across all accounts, so they don't change totals.
const SIGN = { income: 1, credit: 1, expense: -1, debit: -1, savings: -1, transfer: 0 };
const TYPES = ['income', 'expense', 'debit', 'credit', 'transfer', 'savings'];

async function sumByType(userId, match) {
  const agg = await Transaction.aggregate([
    { $match: { user: userId, ...match } },
    { $group: { _id: '$type', total: { $sum: '$amount' }, count: { $sum: 1 } } },
  ]);
  const out = {};
  TYPES.forEach(t => { out[t] = { total: 0, count: 0 }; });
  agg.forEach(a => { out[a._id] = { total: round2(a.total), count: a.count }; });
  return out;
}
const netOf = (byType) => round2(TYPES.reduce((s, t) => s + SIGN[t] * byType[t].total, 0));

// Net effect on ONE account in a date window (sources minus, transfer-in plus).
async function accountNet(userId, accountId, from, to) {
  const window = { date: { $gte: from, $lt: to } };
  const asSource = await sumByType(userId, { ...window, account: accountId });
  const asDest = await Transaction.aggregate([
    { $match: { user: userId, ...window, type: 'transfer', destinationAccount: accountId } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  return round2(netOf(asSource) + (asDest[0]?.total || 0));
}

// GET /monthly/summary?year=2026&month=12  (month is 1-12)
// Everything is DERIVED from transactions + debts, never stored separately:
//   opening(M)  = sum(account.openingBalance) + net effects of txns before M
//   closing(M)  = opening(M) + net effects of txns in M
// so closing(M) === opening(M+1) by construction — no duplication, no drift.
const summary = asyncHandler(async (req, res) => {
  await materializeDue(req.user._id);
  const userId = req.user._id;
  const now = new Date();
  let year = parseInt(req.query.year, 10) || now.getFullYear();
  let month = parseInt(req.query.month, 10) || now.getMonth() + 1;
  if (month < 1 || month > 12 || year < 1970 || year > 2100) {
    const e = new Error('Invalid month/year'); e.status = 400; throw e;
  }
  const monthStart = new Date(year, month - 1, 1);
  const nextMonthStart = new Date(year, month, 1);
  const inMonth = { date: { $gte: monthStart, $lt: nextMonthStart } };

  const accounts = await Account.find({ user: userId }).lean();
  const beforeByType = await sumByType(userId, { date: { $lt: monthStart } });
  const monthByType = await sumByType(userId, inMonth);

  const openingBase = round2(accounts.reduce((s, a) => s + (a.openingBalance || 0), 0));
  const openingBalance = round2(openingBase + netOf(beforeByType));
  const closingBalance = round2(openingBalance + netOf(monthByType));

  // Per-account opening -> closing for transparency.
  const accountBreakdown = await Promise.all(accounts.map(async (a) => {
    const open = round2((a.openingBalance || 0) + await accountNet(userId, a._id, new Date(0), monthStart));
    const close = round2(open + await accountNet(userId, a._id, monthStart, nextMonthStart));
    return { _id: a._id, name: a.name, color: a.color, type: a.type, openingBalance: open, closingBalance: close, balance: a.balance };
  }));

  // ---- Debts (payables) ----
  const allDebts = await Debt.find({ user: userId }).sort('dateTaken').lean();
  const allPayments = await DebtPayment.find({ user: userId }).sort('date').lean();
  const acctName = Object.fromEntries(accounts.map(a => [String(a._id), a.name]));
  const paidBetween = (debtId, from, to) => round2(allPayments
    .filter(p => String(p.debt) === String(debtId) && (!from || p.date >= from) && (!to || p.date < to))
    .reduce((s, p) => s + p.amount, 0));

  const enrichDebt = (d) => {
    const paidBefore = paidBetween(d._id, null, monthStart);
    const paidInMonth = paidBetween(d._id, monthStart, nextMonthStart);
    const paidTotal = paidBetween(d._id, null, null);
    return {
      ...d,
      paidBeforeMonth: paidBefore,
      paidInMonth,
      paidAmount: paidTotal,
      pendingAtStart: round2(Math.max(0, d.amount - paidBefore)),
      remainingAmount: round2(Math.max(0, d.amount - paidTotal)),
      remainingAtMonthEnd: round2(Math.max(0, d.amount - paidBetween(d._id, null, nextMonthStart))),
      status: paidTotal >= d.amount ? 'paid' : paidTotal > 0 ? 'partial' : 'pending',
    };
  };
  const enriched = allDebts.map(enrichDebt);

  const prevPendingDebits = enriched.filter(d => d.dateTaken < monthStart && d.pendingAtStart > 0);
  const currentDebits = enriched.filter(d => d.dateTaken >= monthStart && d.dateTaken < nextMonthStart);
  const outstandingAtMonthEnd = enriched.filter(d => d.dateTaken < nextMonthStart);

  const paymentsThisMonth = allPayments
    .filter(p => p.date >= monthStart && p.date < nextMonthStart)
    .map(p => {
      const debt = allDebts.find(d => String(d._id) === String(p.debt));
      return { ...p, debtTitle: debt?.title || 'Debt', party: debt?.party || '', accountName: acctName[String(p.account)] || '' };
    });

  const transactions = await Transaction.find({ user: userId, ...inMonth })
    .populate('category account destinationAccount savingsGoal debt', 'name color icon title party amount')
    .sort('date').lean();

  res.json({
    success: true,
    data: {
      year, month,
      monthLabel: monthStart.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }),
      monthStart, monthEnd: new Date(nextMonthStart - 1),
      // The 8 headline figures
      openingBalance,
      totalIncome: monthByType.income.total,
      totalExpenses: monthByType.expense.total,
      previousMonthPendingDebits: round2(prevPendingDebits.reduce((s, d) => s + d.pendingAtStart, 0)),
      currentMonthDebits: round2(currentDebits.reduce((s, d) => s + d.amount, 0)),
      totalAmountPaid: round2(paymentsThisMonth.reduce((s, p) => s + p.amount, 0)),
      remainingBalance: closingBalance,
      closingBalance,
      totalOutstandingDebt: round2(outstandingAtMonthEnd.reduce((s, d) => s + d.remainingAtMonthEnd, 0)),
      // Breakdowns
      byType: monthByType,
      totalCredit: monthByType.credit.total,
      totalDebitTxns: monthByType.debit.total,
      totalSavingsTxns: monthByType.savings.total,
      totalTransfers: monthByType.transfer.total,
      prevPendingDebits,
      currentDebits,
      paymentsThisMonth,
      outstandingDebts: enriched.filter(d => d.remainingAtMonthEnd > 0),
      accounts: accountBreakdown,
      transactions,
    },
  });
});

module.exports = { summary };
