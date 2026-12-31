// Central financial logic — the ONLY place balance effects are applied.
// direction = +1 apply, -1 reverse (for edit/delete).
// income/credit: +account | expense/debit: -account
// savings: -account, +goal (if linked) — money moves, not income/expense
// transfer: -source, +destination — never counted as income/expense
const { Account, SavingsGoal } = require('../models');

async function adjustAccount(id, delta, session) {
  if (!id || !delta) return;
  const acct = await Account.findById(id).session(session);
  if (!acct) throw new Error('Account not found');
  const next = Math.round((acct.balance + delta) * 100) / 100;
  if (next < 0) {
    const err = new Error(`Insufficient balance in account "${acct.name}" (balance ${acct.balance}, tried ${delta < 0 ? -delta : 0})`);
    err.status = 400; throw err;
  }
  acct.balance = next;
  await acct.save({ session });
}

async function applyEffect(txn, direction = 1, session = null) {
  const a = txn.amount * direction;
  switch (txn.type) {
    case 'income': case 'credit':
      await adjustAccount(txn.account, a, session); break;
    case 'expense': case 'debit':
      await adjustAccount(txn.account, -a, session); break;
    case 'transfer':
      await adjustAccount(txn.account, -a, session);
      await adjustAccount(txn.destinationAccount, a, session); break;
    case 'savings': {
      await adjustAccount(txn.account, -a, session);
      if (txn.savingsGoal) {
        const g = await SavingsGoal.findById(txn.savingsGoal).session(session);
        if (g) { g.currentAmount = Math.max(0, Math.round((g.currentAmount + a) * 100) / 100); await g.save({ session }); }
      }
      break;
    }
    default: throw new Error(`Unknown transaction type: ${txn.type}`);
  }
}

// Validate references belong to user & transfer rules before mutation.
async function validateRefs(userId, body) {
  const { type, account, destinationAccount, category, savingsGoal } = body;
  if (type === 'transfer') {
    if (!destinationAccount) { const e = new Error('Destination account is required for transfers'); e.status = 400; throw e; }
    if (String(destinationAccount) === String(account)) { const e = new Error('Source and destination accounts must differ'); e.status = 400; throw e; }
  }
  if (type === 'savings' && !savingsGoal) { /* account-only savings allowed */ }
  const checks = [];
  if (account) checks.push(['Account', account]);
  if (destinationAccount) checks.push(['Account', destinationAccount]);
  if (category) checks.push(['Category', category]);
  if (savingsGoal) checks.push(['SavingsGoal', savingsGoal]);
  const models = { Account: require('../models').Account, Category: require('../models').Category, SavingsGoal: require('../models').SavingsGoal };
  for (const [name, id] of checks) {
    const doc = await models[name].findOne({ _id: id, user: userId });
    if (!doc) { const e = new Error(`${name} not found`); e.status = 400; throw e; }
  }
}

function parseRange(query) {
  const now = new Date(); let from, to = new Date(now); to.setHours(23, 59, 59, 999);
  switch (query.range || query.period) {
    case 'today': from = new Date(now); from.setHours(0, 0, 0, 0); break;
    case 'week': case 'this_week': from = new Date(now); from.setDate(now.getDate() - now.getDay()); from.setHours(0, 0, 0, 0); break;
    case 'month': case 'this_month': from = new Date(now.getFullYear(), now.getMonth(), 1); break;
    case 'last_month': from = new Date(now.getFullYear(), now.getMonth() - 1, 1); to = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999); break;
    case 'year': case 'this_year': from = new Date(now.getFullYear(), 0, 1); break;
    case 'custom':
      from = query.from ? new Date(query.from) : new Date(0);
      to = query.to ? new Date(query.to) : to; to.setHours(23, 59, 59, 999); break;
    default:
      from = query.from ? new Date(query.from) : new Date(1970, 0, 1);
      if (query.to) { to = new Date(query.to); to.setHours(23, 59, 59, 999); }
  }
  return { from, to };
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
module.exports = { applyEffect, adjustAccount, validateRefs, parseRange, round2 };
