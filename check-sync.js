// Diagnostic sync cloud : temps de reponse du cloud, ventes/achats en attente, dernieres erreurs
// Usage: node check-sync.js
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
const fmt = (d) => (d ? new Date(d).toLocaleString('fr-FR') : '-');

(async () => {
  const url = process.env.CLOUD_API_URL;
  console.log('=== CLOUD ===');
  console.log('URL:', url || 'NON CONFIGURE', '| SYNC_ENABLED:', process.env.SYNC_ENABLED, '| intervalle:', (parseInt(process.env.SYNC_INTERVAL || '7200000') / 60000) + ' min');
  for (let i = 1; i <= 3; i++) {
    const t0 = Date.now();
    try {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 60000);
      const r = await fetch(`${url}/health`, { signal: ctrl.signal });
      clearTimeout(to);
      console.log(`  Essai ${i}: HTTP ${r.status} en ${Date.now() - t0} ms ${Date.now() - t0 > 5000 ? '<-- PLUS DE 5s : l ancien code abandonne' : ''}`);
    } catch (e) {
      console.log(`  Essai ${i}: ECHEC apres ${Date.now() - t0} ms (${e.name === 'AbortError' ? 'pas de reponse en 60s' : e.message})`);
    }
  }

  console.log('\n=== EN ATTENTE D ENVOI ===');
  const tables = ['transaction', 'purchaseOrder', 'shift', 'productReturn', 'stockMovement', 'expense', 'product'];
  for (const t of tables) {
    try {
      const n = await p[t].count({ where: { syncStatus: 'pending' } });
      const oldest = n ? await p[t].findFirst({ where: { syncStatus: 'pending' }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }) : null;
      const last = await p[t].findFirst({ where: { syncStatus: 'synced' }, orderBy: { syncedAt: 'desc' }, select: { syncedAt: true } }).catch(() => null);
      console.log(`  ${t.padEnd(14)} en attente: ${String(n).padStart(5)} | plus ancien: ${fmt(oldest?.createdAt)} | dernier envoi reussi: ${fmt(last?.syncedAt)}`);
    } catch (e) {
      console.log(`  ${t}: ${e.message.slice(0, 80)}`);
    }
  }

  console.log('\n=== 10 DERNIERES ERREURS SYNC ===');
  const errs = await p.syncLog.findMany({ where: { status: 'failed' }, orderBy: { lastAttempt: 'desc' }, take: 10 }).catch(() => []);
  if (!errs.length) console.log('  Aucune');
  errs.forEach((e) => console.log(`  ${fmt(e.lastAttempt)} | ${e.entityType} | ${(e.error || '').slice(0, 150)}`));

  await p.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
