// Monitor PostgreSQL activity — snapshot toutes les 10s vers logs/db-monitor.log
// Usage: node db-monitor.js   (ou via PM2)
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const fs = require('fs');
const path = require('path');

const p = new PrismaClient();
const log = path.join(__dirname, '..', 'logs', 'db-monitor.log');

async function snap() {
  try {
    const rows = await p.$queryRawUnsafe(
      "SELECT pid,state,now()-query_start AS duree,left(query,120) AS requete FROM pg_stat_activity WHERE datname='kabrak_local' AND pid<>pg_backend_pid() AND state<>'idle' ORDER BY duree DESC NULLS LAST LIMIT 15"
    );
    const counts = await p.$queryRawUnsafe(
      "SELECT state,count(*)::int AS n FROM pg_stat_activity WHERE datname='kabrak_local' GROUP BY state"
    );
    let out = `\n=== ${new Date().toISOString()} ===\n${JSON.stringify(counts)}\n`;
    rows.forEach((x) => {
      out += `pid=${x.pid} state=${x.state} duree=${x.duree} | ${x.requete}\n`;
    });
    fs.appendFileSync(log, out);
  } catch (e) {
    fs.appendFileSync(log, `ERR ${e.message}\n`);
  }
}

snap();
setInterval(snap, 10000);
console.log('Monitoring -> ' + log);
