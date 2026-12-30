import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { CreateTransactionDto } from './dto/create-transaction.dto';
import { getCurrentTenantId } from '../tenant/tenant.context';

const MONTHLY_GOAL_KEY = 'monthlyGoal';

@Injectable()
export class TransactionsService {
  constructor(private prisma: PrismaService) {}

  // Créer une vente (OFFLINE-FIRST)
  // Enregistrement local immédiat + sync plus tard
  async create(createTransactionDto: CreateTransactionDto, opts?: { skipDedup?: boolean }) {
    // FIX: Déduplication robuste — vérifie plusieurs critères pour éviter les doublons
    // quand le réseau revient et que le frontend resoumet une transaction qui avait déjà réussi.
    // On cherche une transaction identique (même caissier, même total, même méthode, mêmes items)
    // dans les 30 dernières minutes (au lieu de 2 min avant).
    const dedupWindow = new Date(Date.now() - 30 * 60 * 1000); // 30 minutes
    // Un échange (retour) n'est jamais une resoumission : pas de déduplication
    const existing = opts?.skipDedup ? null : await this.prisma.transaction.findFirst({
      where: {
        cashierId: createTransactionDto.cashierId,
        total: createTransactionDto.total,
        paymentMethod: createTransactionDto.paymentMethod,
        date: { gte: dedupWindow },
        status: 'completed',
      },
      include: {
        items: { include: { product: true } },
        cashier: true,
      },
      orderBy: { date: 'desc' },
    }).catch(() => null);

    if (existing) {
      // Vérifier que les items correspondent exactement (même produits + mêmes quantités)
      // FIX: Trier les deux listes par productId avant de comparer —
      // la DB ne garantit pas l'ordre des items, et le frontend peut envoyer dans un ordre différent.
      // Sans tri, itemsMatch=false même si c'est la même vente → doublon créé.
      const sortKey = (a: { productId: string }) => a.productId;
      const sortedExisting = [...existing.items].sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
      const sortedDto = [...createTransactionDto.items].sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
      const itemsMatch =
        sortedExisting.length === sortedDto.length &&
        sortedExisting.every((item, i) => {
          const dtoItem = sortedDto[i];
          return (
            item.productId === dtoItem.productId &&
            item.quantity === dtoItem.quantity &&
            item.total === dtoItem.total
          );
        });
      if (itemsMatch) {
        console.log(`⚠️ Transaction dupliquée évitée — retour de ${existing.transactionNumber}`);
        return existing;
      }
    }

    // Générer numéro de transaction unique
    // FIX: Utiliser le MAX au lieu du COUNT pour éviter les collisions après suppressions
    const now = new Date();
    const dateStr = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const prefix = `TXN-${dateStr}-`;
    const lastTx = await this.prisma.transaction.findFirst({
      where: { transactionNumber: { startsWith: prefix } },
      orderBy: { transactionNumber: 'desc' },
      select: { transactionNumber: true },
    });
    let seq = 1;
    if (lastTx) {
      const lastSeq = parseInt(lastTx.transactionNumber.slice(prefix.length), 10);
      if (!isNaN(lastSeq)) seq = lastSeq + 1;
    }
    let transactionNumber = `${prefix}${String(seq).padStart(4, '0')}`;

    // Vérifier que le numéro n'existe pas déjà (retry limité)
    for (let i = 0; i < 10; i++) {
      const exists = await this.prisma.transaction.findFirst({
        where: { transactionNumber },
        select: { id: true },
      });
      if (!exists) break;
      seq++;
      transactionNumber = `${prefix}${String(seq).padStart(4, '0')}`;
    }

    // Transaction dans une transaction DB (atomicité) — timeout 30s pour mini PC
    const tenantId = getCurrentTenantId();
    const creditUsed = createTransactionDto.storeCreditUsed || 0;
    if (creditUsed > 0 && (!createTransactionDto.customerId || creditUsed > createTransactionDto.total)) {
      throw new BadRequestException('Store credit needs the customer, and cannot exceed the total');
    }
    const transaction = await this.prisma.$transaction(async (prisma) => {
      // 0. Avoir : débité seulement s'il est suffisant (pas de solde négatif)
      if (creditUsed > 0) {
        const debited = await prisma.customer.updateMany({
          where: { id: createTransactionDto.customerId, storeCredit: { gte: creditUsed } },
          data: { storeCredit: { decrement: creditUsed }, syncStatus: 'pending' },
        });
        if (debited.count === 0) throw new BadRequestException('Not enough store credit for this customer');
      }

      // 1. Créer la transaction
      const tx = await prisma.transaction.create({
        data: {
          transactionNumber,
          cashierId: createTransactionDto.cashierId,
          registerId: createTransactionDto.registerId,
          subtotal: createTransactionDto.subtotal,
          discount: createTransactionDto.discount || 0,
          tax: createTransactionDto.tax,
          total: createTransactionDto.total,
          paymentMethod: createTransactionDto.paymentMethod,
          cashGiven: createTransactionDto.cashGiven,
          change: createTransactionDto.change,
          splitBreakdown: createTransactionDto.splitBreakdown || null,
          storeCreditUsed: creditUsed,
          customerId: createTransactionDto.customerId,
          tenantId: tenantId || null,
          status: 'completed',
          syncStatus: 'pending', // À synchroniser avec le cloud
          // FIX: Si une date est fournie (resoumission pending), l'utiliser
          // pour préserver l'ordre chronologique des ventes
          ...(createTransactionDto.date ? { date: new Date(createTransactionDto.date) } : {}),
          items: {
            create: createTransactionDto.items.map((item) => ({
              productId: item.productId,
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              discount: item.discount || 0,
              tax: item.tax,
              total: item.total,
            })),
          },
        },
        include: {
          items: {
            include: {
              product: true,
            },
          },
          cashier: true,
        },
      });

      // 2. Mettre à jour le stock pour chaque article
      for (const item of createTransactionDto.items) {
        // Décrémenter le stock
        await prisma.product.update({
          where: { id: item.productId },
          data: {
            stock: {
              decrement: item.quantity,
            },
            syncStatus: 'pending',
          },
        });

        // Créer un mouvement de stock
        await prisma.stockMovement.create({
          data: {
            productId: item.productId,
            type: 'out',
            quantity: -item.quantity,
            reason: 'sale',
            reference: tx.transactionNumber,
            notes: item.discount > 0 ? `Remise article: ${item.discount}` : undefined,
            tenantId: tenantId || null,
            syncStatus: 'pending',
          },
        });
      }

      // 3. Mettre à jour les points fidélité si client
      if (createTransactionDto.customerId) {
        const pointsEarned = Math.floor((createTransactionDto.total - creditUsed) / 100); // 1 point = 100 FCFA payés
        await prisma.customer.update({
          where: { id: createTransactionDto.customerId },
          data: {
            points: { increment: pointsEarned },
            totalSpent: { increment: createTransactionDto.total },
          },
        });

        await prisma.loyaltyHistory.create({
          data: {
            customerId: createTransactionDto.customerId,
            points: pointsEarned,
            reason: 'purchase',
            reference: tx.id,
          },
        });
      }

      return tx;
    }, {
      timeout: 30000, // 30s max pour la transaction (réduit de 60s)
      maxWait: 15000, // attendre max 15s pour obtenir une connexion (réduit de 90s)
    });

    return transaction;
  }

  // Liste paginée
  async findAll(
    page: number = 1,
    limit: number = 50,
    cashierId?: string,
    startDate?: string,
    endDate?: string,
    search?: string,
  ) {
    const skip = (page - 1) * limit;
    const where: any = {};

    if (cashierId) {
      where.cashierId = cashierId;
    }

    // Retours : n'importe quelle caissière retrouve la vente d'une autre, même ancienne,
    // par n° de ticket (scan du ticket), code-barres/nom d'un produit, ou nom/téléphone du client
    const term = search?.trim();
    if (term) {
      where.OR = [
        { transactionNumber: { contains: term, mode: 'insensitive' } },
        {
          items: {
            some: {
              product: {
                OR: [
                  { barcode: term },
                  { sku: term },
                  { packBarcode: term },
                  { name: { contains: term, mode: 'insensitive' } },
                ],
              },
            },
          },
        },
        {
          customer: {
            OR: [
              { firstName: { contains: term, mode: 'insensitive' } },
              { lastName: { contains: term, mode: 'insensitive' } },
              { phone: { contains: term } },
            ],
          },
        },
      ];
    }

    if (startDate || endDate) {
      where.date = {};
      // FIX: Interpréter les dates en heure LOCALE (pas UTC).
      // new Date("2026-07-31") = minuit UTC, mais on veut minuit local.
      // Ajouter "T00:00:00" (sans Z) force l'interprétation en heure locale du serveur,
      // pour que les ventes après minuit local s'affichent sous le bon jour.
      if (startDate) {
        where.date.gte = new Date(`${startDate}T00:00:00`);
      }
      if (endDate) {
        where.date.lte = new Date(`${endDate}T23:59:59.999`);
      }
    }

    const [transactions, total] = await Promise.all([
      this.prisma.transaction.findMany({
        where,
        skip,
        take: limit,
        include: {
          cashier: true,
          customer: true,
          items: {
            include: {
              product: true,
            },
          },
        },
        orderBy: { date: 'desc' },
      }),
      this.prisma.transaction.count({ where }),
    ]);

    return {
      data: transactions,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  // Détail d'une transaction
  async findOne(id: string) {
    const transaction = await this.prisma.transaction.findUnique({
      where: { id },
      include: {
        cashier: true,
        items: {
          include: {
            product: true,
          },
        },
        customer: true,
      },
    });

    if (!transaction) {
      throw new NotFoundException(`Transaction #${id} non trouvée`);
    }

    return transaction;
  }

  // Transactions non synchronisées (pour sync)
  async findPendingSync() {
    return this.prisma.transaction.findMany({
      where: { syncStatus: 'pending' },
      include: {
        items: {
          include: {
            product: true,
          },
        },
      },
      orderBy: { date: 'asc' },
    });
  }

  // Marquer comme synchronisé
  async markAsSynced(id: string) {
    return this.prisma.transaction.update({
      where: { id },
      data: {
        syncStatus: 'synced',
        syncedAt: new Date(),
      },
    });
  }

  // Statistiques du jour
  // Retours faits pendant la période (déduits du chiffre du jour, comme le Z)
  private async returnedBetween(start: Date, end?: Date): Promise<number> {
    const agg = await this.prisma.productReturn.aggregate({
      where: { returnDate: end ? { gte: start, lt: end } : { gte: start }, status: 'completed' },
      _sum: { totalRefunded: true },
    });
    return agg._sum.totalRefunded || 0;
  }

  async getTodayStats() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const [transactions, totalRevenue, totalItems] = await Promise.all([
      this.prisma.transaction.count({
        where: {
          date: { gte: today },
          status: 'completed',
        },
      }),
      this.prisma.transaction.aggregate({
        where: {
          date: { gte: today },
          status: 'completed',
        },
        _sum: { total: true },
      }),
      this.prisma.transactionItem.aggregate({
        where: {
          transaction: {
            date: { gte: today },
            status: 'completed',
          },
        },
        _sum: { quantity: true },
      }),
    ]);

    const revenue = (totalRevenue._sum.total || 0) - (await this.returnedBetween(today));
    const avgBasket = transactions > 0 ? revenue / transactions : 0;

    return {
      transactions,
      revenue,
      itemsSold: totalItems._sum.quantity || 0,
      avgBasket: Math.round(avgBasket),
    };
  }

  // Stats d'hier (pour comparaison dashboard)
  async getYesterdayStats() {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    yesterday.setHours(0, 0, 0, 0);
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const [transactions, totalRevenue, totalItems] = await Promise.all([
      this.prisma.transaction.count({
        where: {
          date: { gte: yesterday, lt: todayStart },
          status: 'completed',
        },
      }),
      this.prisma.transaction.aggregate({
        where: {
          date: { gte: yesterday, lt: todayStart },
          status: 'completed',
        },
        _sum: { total: true },
      }),
      this.prisma.transactionItem.aggregate({
        where: {
          transaction: {
            date: { gte: yesterday, lt: todayStart },
            status: 'completed',
          },
        },
        _sum: { quantity: true },
      }),
    ]);

    const revenue = (totalRevenue._sum.total || 0) - (await this.returnedBetween(yesterday, todayStart));
    const avgBasket = transactions > 0 ? revenue / transactions : 0;

    return {
      transactions,
      revenue,
      itemsSold: totalItems._sum.quantity || 0,
      avgBasket: Math.round(avgBasket),
    };
  }

  // Ventes des 7 derniers jours (pour graphique de tendance)
  async getWeekTrend() {
    const days: Array<{ date: string; label: string; revenue: number; transactions: number }> = [];
    const dayLabels = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];

    for (let i = 6; i >= 0; i--) {
      const start = new Date();
      start.setDate(start.getDate() - i);
      start.setHours(0, 0, 0, 0);
      const end = new Date(start);
      end.setDate(end.getDate() + 1);

      const [count, revenue] = await Promise.all([
        this.prisma.transaction.count({
          where: { date: { gte: start, lt: end }, status: 'completed' },
        }),
        this.prisma.transaction.aggregate({
          where: { date: { gte: start, lt: end }, status: 'completed' },
          _sum: { total: true },
        }),
      ]);

      days.push({
        date: start.toISOString().slice(0, 10),
        label: dayLabels[start.getDay()],
        revenue: (revenue._sum.total || 0) - (await this.returnedBetween(start, end)),
        transactions: count,
      });
    }

    return days;
  }

  // Ventes par caisse
  async getSalesByRegister() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const registers = await this.prisma.cashRegister.findMany({
      include: {
        transactions: {
          where: {
            date: { gte: today },
            status: 'completed',
          },
          select: {
            total: true,
            id: true,
          },
        },
      },
    });

    return registers.map((reg) => ({
      id: reg.id,
      name: reg.name,
      code: reg.code,
      status: reg.status,
      transactionsCount: reg.transactions.length,
      revenue: reg.transactions.reduce((sum, t) => sum + t.total, 0),
    }));
  }

  // Ventes par heure (pour graphique dashboard)
  async getSalesByHour() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const transactions = await this.prisma.transaction.findMany({
      where: {
        date: { gte: today },
        status: 'completed',
      },
      select: {
        date: true,
        total: true,
      },
    });

    // Grouper par heure
    const hourlyData: { hour: string; revenue: number; transactions: number }[] = [];
    const hourMap = new Map<number, { revenue: number; transactions: number }>();

    // Initialiser toutes les heures (8h - 22h)
    for (let h = 8; h <= 22; h++) {
      hourMap.set(h, { revenue: 0, transactions: 0 });
    }

    transactions.forEach((tx) => {
      const hour = tx.date.getHours();
      const data = hourMap.get(hour);
      if (data) {
        data.revenue += tx.total;
        data.transactions += 1;
      }
    });

    hourMap.forEach((data, hour) => {
      hourlyData.push({
        hour: `${String(hour).padStart(2, '0')}h`,
        revenue: data.revenue,
        transactions: data.transactions,
      });
    });

    return hourlyData;
  }

  // Marge par catégorie (pour graphique dashboard)
  // CA et marge réels des ventes du mois, par catégorie (prix d'achat actuel)
  async getMarginByCategory() {
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const tenantId = getCurrentTenantId();

    const rows = await this.prisma.$queryRaw<Array<{ category: string | null; revenue: bigint | number; cost: bigint | number }>>(Prisma.sql`
      SELECT p.category AS category,
             COALESCE(SUM(ti.total), 0) AS revenue,
             COALESCE(SUM(ti.quantity * p."costPrice"), 0) AS cost
      FROM transaction_items ti
      JOIN transactions t ON t.id = ti."transactionId"
      JOIN products p ON p.id = ti."productId"
      WHERE t.status = 'completed' AND t.date >= ${startOfMonth}
      ${tenantId ? Prisma.sql`AND t."tenantId" = ${tenantId}` : Prisma.empty}
      GROUP BY p.category`);

    const categoryMap = new Map<string, { revenue: number; cost: number }>();
    for (const r of rows) {
      const cat = r.category || 'Autres';
      const data = categoryMap.get(cat) || { revenue: 0, cost: 0 };
      data.revenue += Number(r.revenue);
      data.cost += Number(r.cost);
      categoryMap.set(cat, data);
    }

    return Array.from(categoryMap.entries())
      .map(([category, data]) => {
        const margin = data.revenue - data.cost;
        return {
          category,
          revenue: data.revenue,
          margin,
          marginRate: data.revenue > 0 ? Math.round((margin / data.revenue) * 100) : 0,
        };
      })
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 7);
  }

  // Annuler/rembourser une transaction
  async refund(id: string, reason: string) {
    const transaction = await this.findOne(id);

    if (transaction.status === 'refunded') {
      throw new Error('Transaction déjà remboursée');
    }

    // Rembourser dans une transaction DB
    return this.prisma.$transaction(async (prisma) => {
      // 1. Marquer comme remboursée
      const updated = await prisma.transaction.update({
        where: { id },
        data: {
          status: 'refunded',
          syncStatus: 'pending', // Re-sync
        },
      });

      // 2. Remettre en stock
      for (const item of transaction.items) {
        await prisma.product.update({
          where: { id: item.productId },
          data: {
            stock: {
              increment: item.quantity,
            },
            syncStatus: 'pending',
          },
        });

        await prisma.stockMovement.create({
          data: {
            productId: item.productId,
            type: 'in',
            quantity: item.quantity,
            reason: 'refund',
            reference: id,
            syncStatus: 'pending',
          },
        });
      }

      return updated;
    });
  }

  // Objectif mensuel (CA du mois vs objectif réglé par le patron, null = pas encore fixé)
  async getMonthlyGoal() {
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);

    const [result, setting] = await Promise.all([
      this.prisma.transaction.aggregate({
        where: {
          date: { gte: startOfMonth, lte: endOfMonth },
          status: 'completed',
        },
        _sum: { total: true },
        _count: true,
      }),
      this.prisma.appSetting.findFirst({ where: { key: MONTHLY_GOAL_KEY } }),
    ]);

    const current = result._sum.total || 0;
    const parsed = setting ? parseInt(setting.value, 10) : NaN;
    const goal = Number.isFinite(parsed) && parsed > 0 ? parsed : null;

    return {
      current,
      goal,
      progress: goal ? Math.round((current / goal) * 100) : 0,
      transactions: result._count,
      remaining: goal ? Math.max(0, goal - current) : 0,
    };
  }

  async setMonthlyGoal(goal: number) {
    if (!Number.isFinite(goal) || goal < 0) {
      throw new BadRequestException('Objectif invalide');
    }
    const value = String(Math.round(goal));
    const existing = await this.prisma.appSetting.findFirst({ where: { key: MONTHLY_GOAL_KEY } });
    if (existing) {
      await this.prisma.appSetting.update({ where: { id: existing.id }, data: { value } });
    } else {
      await this.prisma.appSetting.create({ data: { key: MONTHLY_GOAL_KEY, value } });
    }
    return this.getMonthlyGoal();
  }

  // Top produits vendus (ce mois)
  async getTopProducts(limit: number = 5) {
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const items = await this.prisma.transactionItem.groupBy({
      by: ['productId'],
      where: {
        transaction: {
          date: { gte: startOfMonth },
          status: 'completed',
        },
      },
      _sum: {
        quantity: true,
        total: true,
      },
      orderBy: {
        _sum: {
          quantity: 'desc',
        },
      },
      take: limit,
    });

    const products = await this.prisma.product.findMany({
      where: { id: { in: items.map((i) => i.productId) } },
      select: { id: true, name: true, sku: true, price: true },
    });

    return items.map((item) => {
      const product = products.find((p) => p.id === item.productId);
      return {
        productId: item.productId,
        productName: product?.name || 'Produit inconnu',
        sku: product?.sku || '',
        quantity: item._sum.quantity || 0,
        revenue: item._sum.total || 0,
      };
    });
  }

  // Panier moyen (aujourd'hui)
  async getAverageBasket() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const result = await this.prisma.transaction.aggregate({
      where: {
        date: { gte: today },
        status: 'completed',
      },
      _sum: { total: true },
      _count: true,
    });

    const total = result._sum.total || 0;
    const count = result._count || 0;
    const average = count > 0 ? Math.round(total / count) : 0;

    return {
      average,
      total,
      transactions: count,
    };
  }
}
