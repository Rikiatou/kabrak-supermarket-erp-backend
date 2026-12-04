// Calcule le cash attendu en tiroir pour une journée
// Usage: node check-cash-today.js [deHeure] [aHeure]
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();

function cashPart(t) {
  if (t.paymentMethod === 'cash') return t.total;
  if (t.paymentMethod === 'split' && t.splitBreakdown) {
    try {
      const b = JSON.parse(t.splitBreakdown);
      return b.cash || 0;
    } catch { return 0; }
  }
  return 0;
}

(async () => {
  const fromH = parseFloat(process.argv[2] ?? '0');
  const toH = parseFloat(process.argv[3] ?? '23.9');
  const now = new Date();
  const start = new Date(now); start.setHours(Math.floor(fromH), Math.round((fromH % 1) * 60), 0, 0);
  const end = new Date(now); end.setHours(Math.floor(toH), Math.round((toH % 1) * 60), 0, 0);

  const txs = await p.transaction.findMany({
    where: { createdAt: { gte: start, lt: end }, status: 'completed' },
    select: { total: true, paymentMethod: true, splitBreakdown: true, transactionNumber: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });

  let expected = 0, cashSales = 0, splitCash = 0, nonCash = 0;
  const splits = [];
  for (const t of txs) {
    if (t.paymentMethod === 'cash') { cashSales += t.total; expected += t.total; }
    else if (t.paymentMethod === 'split') {
      const c = cashPart(t);
      splitCash += c; expected += c; nonCash += t.total - c;
      splits.push(`${t.transactionNumber} total=${t.total} cashPart=${c} breakdown=${t.splitBreakdown}`);
    } else { nonCash += t.total; }
  }

  console.log(`Periode ${start.toTimeString().slice(0,8)} - ${end.toTimeString().slice(0,8)}`);
  console.log(`Ventes cash pures: ${cashSales} F`);
  console.log(`Parts cash des splits: ${splitCash} F`);
  console.log(`Non-cash (mobile/orange/card): ${nonCash} F`);
  console.log(`\n>>> CASH ATTENDU EN TIROIR (hors fond de caisse): ${expected} F <<<`);
  if (splits.length) { console.log('\nSplits detailles:'); splits.forEach(s => console.log(' ', s)); }
  await p.$disconnect();
})().catch(e => { console.error(e.message); process.exit(1); });
