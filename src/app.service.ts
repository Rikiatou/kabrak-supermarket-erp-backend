import { Injectable } from '@nestjs/common';
import { PrismaService } from './database/prisma.service';

@Injectable()
export class AppService {
  constructor(private readonly prisma: PrismaService) {}

  async getHealth() {
    // Vérifie RÉELLEMENT la connexion à PostgreSQL (pas juste "ok" statique).
    // Permet de diagnostiquer les coupures DB qui rendent l'app "indisponible".
    let database: 'ok' | 'unavailable' = 'unavailable';
    let dbError: string | null = null;
    let activeConnections: number | null = null;
    let maxConnections: number | null = null;
    // Locks: a stuck transaction holding product rows freezes the tills while SELECT 1 stays fast
    let waitingLocks: number | null = null;
    let idleInTransaction: number | null = null;
    let oldestTransactionSec: number | null = null;

    try {
      await this.prisma.$queryRaw`SELECT 1`;
      database = 'ok';

      // Nombre de connexions Postgres actives vs max — détecte la saturation.
      try {
        const rows = await this.prisma.$queryRaw<Array<{ active: bigint; max_conn: string }>>`
          SELECT (SELECT count(*) FROM pg_stat_activity) AS active,
                 current_setting('max_connections') AS max_conn`;
        if (rows && rows[0]) {
          activeConnections = Number(rows[0].active);
          maxConnections = Number(rows[0].max_conn);
        }
      } catch { /* stats non critiques */ }

      try {
        const rows = await this.prisma.$queryRaw<Array<{ waiting: bigint; idle_tx: bigint; oldest: number | null }>>`
          SELECT count(*) FILTER (WHERE wait_event_type = 'Lock') AS waiting,
                 count(*) FILTER (WHERE state LIKE 'idle in transaction%') AS idle_tx,
                 EXTRACT(EPOCH FROM max(now() - xact_start))::float8 AS oldest
          FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`;
        if (rows && rows[0]) {
          waitingLocks = Number(rows[0].waiting);
          idleInTransaction = Number(rows[0].idle_tx);
          oldestTransactionSec = rows[0].oldest == null ? 0 : Math.round(Number(rows[0].oldest));
        }
      } catch { /* stats non critiques */ }
    } catch (e: any) {
      dbError = e?.message?.slice(0, 200) || 'unknown';
    }

    return {
      status: database === 'ok' ? 'ok' : 'degraded',
      backend: 'ok',
      database,
      dbError,
      activeConnections,
      maxConnections,
      waitingLocks,
      idleInTransaction,
      oldestTransactionSec,
      timestamp: new Date().toISOString(),
      service: 'Kabrak Backend API',
      version: '1.0.0',
      environment: process.env.NODE_ENV || 'development',
      sync: process.env.SYNC_ENABLED === 'true' ? 'enabled' : 'disabled',
    };
  }
}
