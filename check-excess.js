// Explique un ecart de caisse (surplus / manque) d'une caissiere. LECTURE SEULE : ne modifie rien.
//
//   node check-excess.js PELAGIE                -> ses caisses d'aujourd'hui
//   node check-excess.js PELAGIE 2026-12-22     -> ses caisses de ce jour-la
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();

const NAME = process.argv[2];
const DAY = process.argv[3];
const f = (n) => `${Math.round(n || 0).toLocaleString('fr-FR')} F`;
const hm = (d) => (d ? new Date(d).toLocaleTimeString('fr-FR') : '?');
const line = (t) => `   ${hm(t.date)}  ${t.transactionNumber.padEnd(20)} ${String(t.paymentMethod).padEnd(7)} total ${f(t.total)}  recu ${f(t.cashGiven)}  monnaie ${f(t.change)}`;

(async () => {
  if (!NAME) { console.log('Usage: node check-excess.js NOM [AAAA-MM-JJ]'); return; }
  const start = DAY ? new Date(`${DAY}T00:00:00`) : new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date(start); end.setHours(23, 59, 59, 999);

  const shifts = await p.shift.findMany({
    where: {
      openedAt: { gte: start, lte: end },
      OR: [
        { employeeName: { contains: NAME, mode: 'insensitive' } },
        { employee: { OR: [{ firstName: { contains: NAME, mode: 'insensitive' } }, { lastName: { contains: NAME, mode: 'insensitive' } }] } },
      ],
    },
    include: { register: true, employee: true },
    orderBy: { openedAt: 'asc' },
  });
  if (!shifts.length) { console.log(`Aucune caisse ouverte par "${NAME}" le ${start.toLocaleDateString('fr-FR')}`); return; }

  for (const s of shifts) {
    const from = s.openedAt, to = s.closedAt || new Date();
    const who = `${s.employee.firstName} ${s.employee.lastName}`;
    console.log('\n==================================================================');
    console.log(`${who} | ${s.register?.name || s.registerName} | ${hm(from)} -> ${s.closedAt ? hm(to) : 'ENCORE OUVERTE'}`);
    console.log(`Fond de caisse ${f(s.openingCash)} | attendu ${f(s.expectedCash)} | compte ${f(s.closingCash)} | ECART ${f(s.difference)}`);

    const win = { gte: from, lte: to };
    const txs = await p.transaction.findMany({ where: { registerId: s.registerId, date: win, status: 'completed' }, orderBy: { date: 'asc' } });

    // Meme calcul que le rapport Z
    const split = (t) => { try { return JSON.parse(t.splitBreakdown || '{}'); } catch { return {}; } };
    let cashSales = 0, other = 0, cashReceived = 0;
    for (const t of txs) {
      const paid = t.total - (t.storeCreditUsed || 0);
      if (t.paymentMethod === 'cash') { cashSales += paid; cashReceived += t.cashGiven || paid; }
      else if (t.paymentMethod === 'split' || t.paymentMethod === 'mixed') {
        const b = split(t);
        const c = Math.max(0, paid - (b.card || 0) - (b.mobile || 0) - (b.orange || 0));
        cashSales += c; cashReceived += c; other += paid - c;
      } else other += paid;
    }
    const change = txs.reduce((a, t) => a + (t.change || 0), 0);
    const returns = await p.productReturn.findMany({
      where: { createdBy: s.employeeId, returnDate: win, status: 'completed' },
      include: { items: true }, orderBy: { returnDate: 'asc' },
    });
    const cashReturns = returns.filter((r) => r.refundMethod === 'cash').reduce((a, r) => a + r.totalRefunded, 0);
    const expected = s.openingCash + cashReceived - change - cashReturns;

    console.log(`\n${txs.length} ventes sur cette caisse : especes ${f(cashSales)} | autres moyens ${f(other)}`);
    console.log(`Tiroir attendu = fond ${f(s.openingCash)} + especes recues ${f(cashReceived)} - monnaie ${f(change)} - remboursements especes ${f(cashReturns)} = ${f(expected)}`);
    if (s.closingCash != null) console.log(`Compte ${f(s.closingCash)}  ->  ecart recalcule ${f(s.closingCash - expected)}`);

    console.log(`\n--- 1. RETOURS faits par ${who} pendant sa caisse : ${returns.length} ---`);
    console.log('   (un remboursement "cash" baisse le tiroir attendu : si l\'argent n\'est pas sorti -> SURPLUS)');
    for (const r of returns) {
      const o = r.originalTransactionId ? await p.transaction.findUnique({ where: { id: r.originalTransactionId }, select: { transactionNumber: true } }) : null;
      console.log(`   ${hm(r.returnDate)}  ${String(r.resolution).padEnd(9)} ${String(r.refundMethod || '-').padEnd(7)} ${f(r.totalRefunded).padStart(12)}  ticket ${o?.transactionNumber || '?'}  "${r.reason}"`);
      for (const i of r.items) console.log(`              ${i.quantity} x ${i.productName} = ${f(i.total)}${i.exchangeProductName ? '  -> ' + i.exchangeProductName : ''}`);
    }

    const gone = await p.transaction.findMany({ where: { registerId: s.registerId, date: win, status: { not: 'completed' } }, orderBy: { date: 'asc' } });
    console.log(`\n--- 2. VENTES annulees / remboursees sur cette caisse : ${gone.length} (${f(gone.reduce((a, t) => a + t.total, 0))}) ---`);
    console.log('   (elles ne comptent plus dans le tiroir attendu : si l\'argent est reste -> SURPLUS)');
    for (const t of gone) console.log(line(t) + `  [${t.status}]`);

    const odd = txs.filter((t) => t.paymentMethod === 'cash' && t.cashGiven != null && (t.cashGiven < t.total || (t.change || 0) !== t.cashGiven - t.total));
    const oddChange = txs.filter((t) => t.paymentMethod !== 'cash' && (t.change || 0) > 0);
    console.log(`\n--- 3. VENTES especes avec montant recu / monnaie incoherents : ${odd.length + oddChange.length} ---`);
    for (const t of [...odd, ...oddChange]) console.log(line(t));

    const notHers = txs.filter((t) => t.cashierId !== s.employeeId);
    console.log(`\n--- 4. VENTES d'une autre personne sur cette caisse : ${notHers.length} (${f(notHers.reduce((a, t) => a + t.total, 0))}) ---`);
    for (const t of notHers) console.log(line(t));

    const elsewhere = await p.transaction.findMany({
      where: { cashierId: s.employeeId, date: win, status: 'completed', NOT: { registerId: s.registerId } }, orderBy: { date: 'asc' },
    });
    console.log(`\n--- 5. SES ventes hors de cette caisse (pas dans son Z, argent peut-etre dans son tiroir) : ${elsewhere.length} (${f(elsewhere.reduce((a, t) => a + t.total, 0))}) ---`);
    for (const t of elsewhere) console.log(line(t));

    const big = txs.filter((t) => t.total >= 50000 && t.paymentMethod !== 'cash');
    console.log(`\n--- 6. GROSSES ventes payees autrement qu'en especes (>= 50 000) : ${big.length} ---`);
    console.log('   (si la cliente a en fait paye en especes -> SURPLUS du meme montant)');
    for (const t of big) console.log(line(t));
  }
})().catch((e) => console.error(e)).finally(() => p.$disconnect());
