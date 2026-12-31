const mongoose = require('mongoose');
const { RecurringTransaction, Transaction, Notification, SavingsGoal } = require('../models');
const { applyEffect } = require('../utils/finance');

function advance(date, freq) {
  const d = new Date(date);
  if (freq === 'daily') d.setDate(d.getDate() + 1);
  else if (freq === 'weekly') d.setDate(d.getDate() + 7);
  else if (freq === 'monthly') d.setMonth(d.getMonth() + 1);
  else if (freq === 'yearly') d.setFullYear(d.getFullYear() + 1);
  return d;
}

// Materialize all due recurring transactions for a user. Returns count created.
async function materializeDue(userId) {
  const due = await RecurringTransaction.find({ user: userId, isActive: true, nextDate: { $lte: new Date() } });
  let created = 0;
  for (const r of due) {
    let guard = 0;
    while (r.isActive && r.nextDate <= new Date() && guard++ < 100) {
      if (r.endDate && r.nextDate > r.endDate) { r.isActive = false; break; }
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const txn = await Transaction.create([{
            user: userId, title: r.title, type: r.type, amount: r.amount, category: r.category,
            account: r.account, destinationAccount: r.destinationAccount, savingsGoal: r.savingsGoal,
            date: r.nextDate, paymentMethod: r.paymentMethod, description: r.description || 'Recurring transaction',
            recurringId: r._id,
          }], { session });
          await applyEffect(txn[0], 1, session);
        });
        created++;
        r.lastExecutedAt = r.nextDate;
        r.nextDate = advance(r.nextDate, r.frequency);
        if (r.endDate && r.nextDate > r.endDate) r.isActive = false;
        await Notification.create({ user: userId, title: 'Recurring transaction executed', message: `${r.title}: ${r.amount} (${r.type})`, type: 'recurring', link: '/transactions' });
      } catch (e) {
        // Skip this occurrence (e.g. insufficient balance) and advance to avoid loops.
        r.nextDate = advance(r.nextDate, r.frequency);
        if (guard > 90) break;
      }
      if (r.endDate && r.nextDate > r.endDate) r.isActive = false;
    }
    await r.save().catch(() => {});
  }
  return created;
}
module.exports = { materializeDue, advance };
