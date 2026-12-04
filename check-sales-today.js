// Liste les ventes du jour entre 2 heures (heure locale du serveur)
// Usage: node check-sales-today.js [deHeure] [aHeure]  (défaut: 8 et 14.5)
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();

(async () => {
  const fromH = parseFloat(process.argv[2] ?? '8');
  const toH = parseFloat(process.argv[3] ?? '14.5');

  const now = new Date();
  const start = new Date(now);
  start.setHours(Math.floor(fromH), Math.round((fromH % 1) * 60), 0, 0);
  const end = new Date(now);
  end.setHours(Math.floor(toH), Math.round((toH % 1) * 60), 0, 0);

  console.log(`Ventes du ${now.toDateString()} entre ${fromH}h et ${toH}h (${start.toTimeString().slice(0, 8)} - ${end.toTimeString().slice(0, 8)})\n`);

  const txs = await p.transaction.findMany({
    where: { createdAt: { gte: start, lt: end } },
    include: {
      cashier: { select: { firstName: true, lastName: true } },
      register: { select: { name: true, code: true } },
      items: { select: { quantity: true, unitPrice: true, total: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  let totalSum = 0;
  const byMethod = {};
  const byCashier = {};

  for (const t of txs) {
    const time = t.createdAt.toTimeString().slice(0, 8);
    const items = t.items.reduce((s, i) => s + i.quantity, 0);
    const cash = t.cashier ? `${t.cashier.firstName || ''} ${t.cashier.lastName || ''}`.trim() || '?' : '?';
    const reg = t.register ? `${t.register.name || t.register.code}` : '-';
    totalSum += t.total;
    byMethod[t.paymentMethod] = (byMethod[t.paymentMethod] || 0) + t.total;
    byCashier[cash] = (byCashier[cash] || 0) + t.total;
    console.log(
      `${time} | ${t.transactionNumber} | ${cash} | caisse:${reg} | ${items} art | ${t.total}F | ${t.paymentMethod} | ${t.status} | sync:${t.syncStatus}`
    );
  }

  console.log(`\n=== ${txs.length} ventes | TOTAL: ${totalSum} F ===`);
  console.log('Par moyen de paiement:', byMethod);
  console.log('Par caissier:', byCashier);

  // Aussi: ventes annulées/remboursées dans la même plage
  const cancelled = await p.transaction.count({
    where: { createdAt: { gte: start, lt: end }, status: { not: 'completed' } },
  });
  console.log(`Ventes non-complétées (annulées/remboursées): ${cancelled}`);

  await p.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
