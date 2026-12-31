const { Transaction, Account, Budget, SavingsGoal } = require('../models');
const { asyncHandler } = require('../middleware/auth');
const { parseRange, round2 } = require('../utils/finance');
const { materializeDue } = require('../services/recurringService');

async function sumByType(userId, match) {
  const agg = await Transaction.aggregate([
    { $match: { user: userId, ...match } },
    { $group: { _id: '$type', total: { $sum: '$amount' }, count: { $sum: 1 } } },
  ]);
  const out = {}; agg.forEach(a => { out[a._id] = { total: round2(a.total), count: a.count }; });
  return out;
}

const dashboard = asyncHandler(async (req, res) => {
  await materializeDue(req.user._id);
  const userId = req.user._id;
  const { from, to } = parseRange(req.query);
  const now = new Date();
  const monthMatch = { date: { $gte: new Date(now.getFullYear(), now.getMonth(), 1), $lte: new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59) } };

  const [accounts, period, month, allTime] = await Promise.all([
    Account.find({ user: userId }).lean(),
    sumByType(userId, { date: { $gte: from, $lte: to } }),
    sumByType(userId, monthMatch),
    sumByType(userId, {}),
  ]);
  const totalBalance = round2(accounts.reduce((s, a) => s + a.balance, 0));
  const t = (o, k) => o[k]?.total || 0;

  // Income vs expense trend restricted to the SELECTED period:
  // daily buckets for spans up to ~3 months, monthly buckets beyond that.
  // Empty buckets inside the range are filled with zeroes.
  const spanDays = Math.floor((to - from) / 86400000);
  const granularity = spanDays <= 92 ? 'day' : 'month';
  const fmtStr = granularity === 'day' ? '%Y-%m-%d' : '%Y-%m';
  const trendAgg = await Transaction.aggregate([
    { $match: { user: userId, date: { $gte: from, $lte: to }, type: { $in: ['income', 'credit', 'expense', 'debit', 'savings'] } } },
    { $group: { _id: { bucket: { $dateToString: { format: fmtStr, date: '$date' } }, type: '$type' }, total: { $sum: '$amount' } } },
  ]);
  const bucketMap = {};
  trendAgg.forEach(a => {
    const b = (bucketMap[a._id.bucket] ||= { income: 0, expense: 0, savings: 0 });
    if (a._id.type === 'income' || a._id.type === 'credit') b.income += a.total;
    else if (a._id.type === 'expense' || a._id.type === 'debit') b.expense += a.total;
    else b.savings += a.total;
  });
  const monthlyTrend = [];
  {
    const cursor = new Date(from); cursor.setUTCHours(0, 0, 0, 0); cursor.setUTCDate(1);
    if (granularity === 'day') cursor.setUTCDate(from.getUTCDate());
    if (granularity === 'month') {
      // Very long ranges (e.g. "all" starts in 1970): start at the earliest
      // month that actually has data instead of emitting decades of zero buckets.
      const months = (to.getUTCFullYear() - cursor.getUTCFullYear()) * 12 + (to.getUTCMonth() - cursor.getUTCMonth()) + 1;
      if (months > 120) {
        const firstKey = Object.keys(bucketMap).sort()[0];
        if (firstKey) cursor.setUTCFullYear(+firstKey.slice(0, 4), +firstKey.slice(5, 7) - 1, 1);
        else cursor.setUTCFullYear(to.getUTCFullYear(), to.getUTCMonth(), 1);
        const span = (to.getUTCFullYear() - cursor.getUTCFullYear()) * 12 + (to.getUTCMonth() - cursor.getUTCMonth()) + 1;
        if (span > 120) cursor.setUTCMonth(cursor.getUTCMonth() + (span - 120));
      }
    }
    const keyOf = (d) => granularity === 'day'
      ? `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
      : `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    let guard = 0;
    while (cursor <= to && guard++ < 500) {
      const k = keyOf(cursor);
      const b = bucketMap[k] || { income: 0, expense: 0, savings: 0 };
      monthlyTrend.push({ label: k, month: k, income: round2(b.income), expense: round2(b.expense), savings: round2(b.savings) });
      if (granularity === 'day') cursor.setUTCDate(cursor.getUTCDate() + 1);
      else cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    }
  }
  // Category breakdown (period)
  const catAgg = await Transaction.aggregate([
    { $match: { user: userId, date: { $gte: from, $lte: to }, type: { $in: ['income', 'expense', 'debit', 'credit'] } } },
    { $group: { _id: { category: '$category', type: '$type' }, total: { $sum: '$amount' } } },
    { $sort: { total: -1 } }, { $limit: 50 },
  ]);
  const catIds = [...new Set(catAgg.map(x => x._id.category).filter(Boolean))];
  const { Category } = require('../models');
  const cats = await Category.find({ _id: { $in: catIds } }).lean();
  const catMap = Object.fromEntries(cats.map(c => [String(c._id), c]));
  const categoryBreakdown = catAgg.map(x => ({
    name: catMap[String(x._id.category)]?.name || (x._id.type === 'income' ? 'Other Income' : x._id.type === 'expense' ? 'Other Expenses' : x._id.type),
    type: x._id.type, total: round2(x.total),
    color: catMap[String(x._id.category)]?.color || '#64748b',
  }));

  // Daily spending in period (last 30 days of range capped)
  const daily = await Transaction.aggregate([
    { $match: { user: userId, date: { $gte: from, $lte: to }, type: { $in: ['expense', 'debit'] } } },
    { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$date' } }, total: { $sum: '$amount' } } },
    { $sort: { _id: 1 } },
  ]).then(r => r.map(x => ({ date: x._id, amount: round2(x.total) })));

  const recent = await Transaction.find({ user: userId, date: { $gte: from, $lte: to } }).populate('category account', 'name color icon').sort('-date').limit(10).lean();
  const goals = await SavingsGoal.find({ user: userId }).lean();
  const budgetsRaw = await Budget.find({ user: userId }).populate('category', 'name').lean();

  res.json({
    success: true,
    data: {
      totalBalance, availableBalance: totalBalance,
      totalIncome: t(allTime, 'income'), totalExpenses: t(allTime, 'expense'),
      totalDebit: t(allTime, 'debit'), totalCredit: t(allTime, 'credit'),
      totalSavings: round2(goals.reduce((s, g) => s + g.currentAmount, 0)),
      savingsContributions: t(allTime, 'savings'),
      period: { income: t(period, 'income'), expenses: t(period, 'expense'), debit: t(period, 'debit'), credit: t(period, 'credit'), savings: t(period, 'savings'), transfers: t(period, 'transfer'), count: Object.values(period).reduce((s, x) => s + (x.count || 0), 0) },
      monthly: { income: t(month, 'income'), expenses: t(month, 'expense'), debit: t(month, 'debit'), credit: t(month, 'credit'), savings: t(month, 'savings') },
      accounts,
      monthlyTrend, trend: monthlyTrend, trendGranularity: granularity, categoryBreakdown, dailySpending: daily,
      recentTransactions: recent,
      savingsGoals: goals.map(g => ({ ...g, progress: g.targetAmount ? round2(Math.min(100, (g.currentAmount / g.targetAmount) * 100)) : 0 })),
      budgets: budgetsRaw,
      cashFlow: round2(t(period, 'income') + t(period, 'credit') - t(period, 'expense') - t(period, 'debit')),
      range: { from, to },
    },
  });
});

module.exports = { dashboard };
