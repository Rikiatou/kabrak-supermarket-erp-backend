// Réconciliation caisse d'un employé pour aujourd'hui
// Usage: node check-shift-cash.js [nomEmploye]   (défaut: RAHEAL)
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();

function cashPart(t) {
  if (t.paymentMethod === 'cash') return t.total;
  if (t.paymentMethod === 'split' && t.splitBreakdown) {
    try { return JSON.parse(t.splitBreakdown).cash || 0; } catch { return 0; }
  }
  return 0;
}

(async () => {
  const name = (process.argv[2] || 'RAHEAL').toUpperCase();
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(); dayEnd.setHours(23, 59, 59, 999);

  // 1. Shift(s) du jour pour cet employé
  const shifts = await p.shift.findMany({
    where: {
      openedAt: { gte: dayStart, lte: dayEnd },
      OR: [
        { employeeName: { contains: name, mode: 'insensitive' } },
        { employee: { OR: [{ firstName: { contains: name, mode: 'insensitive' } }, { lastName: { contains: name, mode: 'insensitive' } }] } },
      ],
    },
    include: { register: { select: { name: true, code: true } } },
    orderBy: { openedAt: 'asc' },
  });

  console.log(`=== SHIFTS ${name} aujourd'hui ===`);
  if (!shifts.length) console.log('Aucun shift trouvé');
  for (const s of shifts) {
    console.log(`Shift ${s.id.slice(-6)} | ${s.register?.name || s.registerName || '?'} | ouvert ${s.openedAt.toTimeString().slice(0, 8)} | ${s.status === 'closed' ? 'fermé ' + (s.closedAt ? s.closedAt.toTimeString().slice(0, 8) : '') : 'ENCORE OUVERT'}`);
    console.log(`  Fond ouverture: ${s.openingCash} F | clôture saisie: ${s.closingCash ?? '-'} F | expectedCash: ${s.expectedCash ?? '-'} F | difference: ${s.difference ?? '-'} F`);
  }

  // 2. Fenêtre = du premier openedAt au closedAt (ou maintenant)
  if (!shifts.length) { await p.$disconnect(); return; }
  const s = shifts[0];
  const from = s.openedAt;
  const to = s.closedAt || new Date();

  const txs = await p.transaction.findMany({
    where: { createdAt: { gte: from, lt: to }, status: 'completed' },
    select: { total: true, paymentMethod: true, splitBreakdown: true, transactionNumber: true, createdAt: true, cashierId: true },
    orderBy: { createdAt: 'asc' },
  });

  // Filtrer par caissier si l'employee a un id
  const empId = s.employeeId;
  const mine = txs.filter(t => t.cashierId === empId);
  const others = txs.filter(t => t.cashierId !== empId);

  function summarize(list, label) {
    let cash = 0, splitCash = 0, nonCash = 0, count = 0;
    for (const t of list) {
      count++;
      if (t.paymentMethod === 'cash') cash += t.total;
      else if (t.paymentMethod === 'split') { const c = cashPart(t); splitCash += c; nonCash += t.total - c; }
      else nonCash += t.total;
    }
    console.log(`\n--- ${label}: ${count} ventes ---`);
    console.log(`  Ventes cash: ${cash} F`);
    console.log(`  Parts cash des splits: ${splitCash} F`);
    console.log(`  Non-cash: ${nonCash} F`);
    console.log(`  CASH ATTENDU TIROIR = fond ${s.openingCash} + ${cash + splitCash} = ${s.openingCash + cash + splitCash} F`);
    return cash + splitCash;
  }

  console.log(`\nFenêtre: ${from.toTimeString().slice(0, 8)} -> ${to.toTimeString().slice(0, 8)}`);
  summarize(mine, `${name} uniquement`);
  if (others.length) summarize(others, 'AUTRES caissiers sur meme caisse/periode');

  // 4. Détection doublons: même total + même nb d'articles à < 3 min d'intervalle
  const withItems = await p.transaction.findMany({
    where: { createdAt: { gte: from, lt: to }, status: 'completed', cashierId: empId },
    include: { items: { select: { quantity: true } } },
    orderBy: { createdAt: 'asc' },
  });
  console.log('\n--- Detection doublons (meme total, <3min) ---');
  let dupFound = false;
  for (let i = 1; i < withItems.length; i++) {
    const a = withItems[i - 1], b = withItems[i];
    const gap = (b.createdAt - a.createdAt) / 1000;
    const sameTotal = a.total === b.total;
    const sameItems = a.items.length === b.items.length && a.items.every((it, j) => it.quantity === b.items[j].quantity);
    if (sameTotal && sameItems && gap < 180) {
      dupFound = true;
      console.log(`  SUSPECT: ${a.transactionNumber} et ${b.transactionNumber} | ${a.total}F | ecart ${Math.round(gap)}s`);
    }
  }
  if (!dupFound) console.log('  Aucun doublon evidant');

  // 5. Ventes annulées/remboursées dans la fenêtre
  const bad = await p.transaction.findMany({
    where: { createdAt: { gte: from, lt: to }, status: { not: 'completed' } },
    select: { transactionNumber: true, total: true, status: true, paymentMethod: true },
  });
  if (bad.length) {
    console.log('\n--- Ventes non completees ---');
    bad.forEach(t => console.log(`  ${t.transactionNumber} ${t.total}F ${t.paymentMethod} ${t.status}`));
  }

  // 6. RETOURS dans la fenêtre — un remboursement sort du tiroir.
  // Si retour enregistre mais jamais paye (ou resolution echange) -> excedent en caisse.
  try {
    const rets = await p.productReturn.findMany({
      where: { returnDate: { gte: from, lt: to } },
      include: { items: true },
    });
    console.log('\n--- RETOURS dans la fenetre ---');
    if (!rets.length) console.log('  Aucun retour');
    let refundTotal = 0;
    for (const r of rets) {
      refundTotal += r.resolution === 'refund' ? r.totalRefunded : 0;
      console.log(`  ${r.returnDate.toTimeString().slice(0, 8)} | ${r.totalRefunded}F | ${r.resolution} | ${r.refundMethod || '?'} | ${r.clientName || 'client?'} | ${r.reason}`);
    }
    if (refundTotal) console.log(`  TOTAL remboursements a deduire du tiroir: ${refundTotal} F`);
  } catch (e) { console.log('  (lecture retours impossible:', e.message.slice(0, 120) + ')'); }

  // 7. Grosses ventes NON-cash — suspect n1 de l'excedent: une vente encaissee
  // en ESPECES mais enregistree comme orange/mobile -> l'app attend moins de cash.
  console.log('\n--- Ventes NON-CASH > 5000 F (verifier si certaines etaient en especes!) ---');
  const bigNonCash = mine.filter(t => t.paymentMethod !== 'cash' && t.total >= 5000);
  if (!bigNonCash.length) console.log('  Aucune');
  for (const t of bigNonCash) {
    console.log(`  ${t.createdAt.toTimeString().slice(0, 8)} | ${t.transactionNumber} | ${t.total} F | ${t.paymentMethod}${t.splitBreakdown ? ' ' + t.splitBreakdown : ''}`);
  }
  console.log('\n--- Plus grosses ventes CASH ---');
  const bigCash = mine.filter(t => t.paymentMethod === 'cash').sort((a, b) => b.total - a.total).slice(0, 8);
  for (const t of bigCash) {
    console.log(`  ${t.createdAt.toTimeString().slice(0, 8)} | ${t.transactionNumber} | ${t.total} F`);
  }

  await p.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
