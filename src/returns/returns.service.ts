import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { TransactionsService } from '../transactions/transactions.service';

const MONEY_METHODS = ['cash', 'card', 'mobile', 'orange'];

type ReturnLineInput = {
  productId?: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  total: number;
  exchangeProductId?: string;
  exchangeProductName?: string;
  exchangeTotal?: number;
};

type ExchangeInput = {
  items: Array<{ productId: string; quantity: number }>;
  paymentMethod: string;
  registerId?: string;
};

function effectivePrice(p: { price: number; markdownPrice: number | null; markdownExpiresAt: Date | null }) {
  if (p.markdownPrice != null && p.markdownPrice > 0 && !(p.markdownExpiresAt && p.markdownExpiresAt < new Date())) {
    return p.markdownPrice;
  }
  return p.price;
}

@Injectable()
export class ReturnsService {
  constructor(
    private prisma: PrismaService,
    private transactions: TransactionsService,
  ) {}

  // Quantités déjà rendues par produit pour une vente (pour bloquer un 2e retour du même article)
  async returnedQuantities(transactionId: string): Promise<Record<string, number>> {
    const sale = await this.prisma.transaction.findFirst({ where: { id: transactionId }, select: { id: true } });
    if (!sale) return {};
    const rows = await this.prisma.returnItem.groupBy({
      by: ['productId'],
      where: { productReturn: { originalTransactionId: transactionId, status: 'completed' } },
      _sum: { quantity: true },
    });
    const out: Record<string, number> = {};
    for (const r of rows) if (r.productId) out[r.productId] = r._sum.quantity || 0;
    return out;
  }

  async create(
    dto: {
      originalTransactionId?: string;
      originalInvoiceId?: string;
      clientName?: string;
      reason: string;
      resolution: string;
      note?: string;
      refundMethod?: string;
      items: ReturnLineInput[];
      exchange?: ExchangeInput;
      customerId?: string;
    },
    licenseKey?: string,
    createdBy?: string,
  ) {
    let items = (dto.items || []).filter((i) => Number.isInteger(i.quantity) && i.quantity > 0);
    if (items.length === 0) throw new BadRequestException('Select at least one item to return');

    // Retour sur une vente : on ne rend jamais plus que ce qui reste (vendu − déjà rendu),
    // et le prix remboursé est celui réellement payé (remise du ticket répartie)
    let customerId: string | undefined;
    if (dto.originalTransactionId) {
      const sale = await this.prisma.transaction.findFirst({
        where: { id: dto.originalTransactionId },
        include: { items: { include: { product: { select: { name: true } } } } },
      });
      if (!sale) throw new BadRequestException('Sale not found');
      if (sale.status === 'refunded') throw new BadRequestException('This sale was already fully refunded');
      customerId = sale.customerId || undefined;

      const lines = new Map<string, { sold: number; value: number; name: string }>();
      for (const it of sale.items) {
        const line = lines.get(it.productId) || { sold: 0, value: 0, name: it.product?.name || 'Product' };
        line.sold += it.quantity;
        line.value += it.total;
        lines.set(it.productId, line);
      }
      const itemsValue = sale.items.reduce((s, it) => s + it.total, 0);
      const ratio = itemsValue > 0 ? sale.total / itemsValue : 1;
      const already = await this.returnedQuantities(sale.id);

      const asked = new Map<string, number>();
      for (const i of items) {
        if (!i.productId || !lines.has(i.productId)) {
          throw new BadRequestException(`${i.productName || 'This item'} is not in this sale`);
        }
        asked.set(i.productId, (asked.get(i.productId) || 0) + i.quantity);
      }
      for (const [pid, qty] of asked) {
        const line = lines.get(pid)!;
        const done = already[pid] || 0;
        const left = line.sold - done;
        if (qty > left) {
          throw new BadRequestException(
            left > 0
              ? `Only ${left} × ${line.name} can still be returned (${done} already returned)`
              : `${line.name} was already returned`,
          );
        }
      }

      items = items.map((i) => {
        const line = lines.get(i.productId!)!;
        const unit = line.sold > 0 ? (line.value / line.sold) * ratio : 0;
        return { ...i, productName: line.name, unitPrice: Math.round(unit), total: Math.round(unit * i.quantity) };
      });
    }

    let refundMethod = dto.refundMethod || null;
    let note = dto.note || null;

    // Avoir : crédité sur la fiche du client, utilisable à la caisse (aucun argent ne sort)
    let creditCustomerId: string | null = null;
    if (dto.resolution === 'store_credit') {
      creditCustomerId = dto.customerId || customerId || null;
      if (!creditCustomerId) throw new BadRequestException('Choose the customer who gets the store credit');
      const customer = await this.prisma.customer.findFirst({ where: { id: creditCustomerId }, select: { id: true } });
      if (!customer) throw new BadRequestException('Customer not found');
      refundMethod = null;
    }

    // Échange avec différence : les nouveaux articles sont une vraie vente (stock, caisse, Z),
    // le retour est remboursé avec le même moyen. La caisse voit donc seulement la différence.
    let exchangeTransaction: Awaited<ReturnType<TransactionsService['create']>> | null = null;
    if (dto.resolution === 'exchange' && dto.exchange?.items?.length) {
      const method = dto.exchange.paymentMethod;
      if (!MONEY_METHODS.includes(method)) throw new BadRequestException('Choose how the difference is paid');
      if (!createdBy) throw new BadRequestException('Cashier unknown, log in again');
      const wanted = dto.exchange.items.filter((i) => Number.isInteger(i.quantity) && i.quantity > 0);
      if (wanted.length === 0) throw new BadRequestException('Add the new items for the exchange');
      const products = await this.prisma.product.findMany({
        where: { id: { in: [...new Set(wanted.map((i) => i.productId))] } },
        select: { id: true, price: true, markdownPrice: true, markdownExpiresAt: true },
      });
      const byId = new Map(products.map((p) => [p.id, p]));
      const saleItems = wanted.map((i) => {
        const p = byId.get(i.productId);
        if (!p) throw new BadRequestException('New item not found');
        const unit = effectivePrice(p);
        return { productId: p.id, quantity: i.quantity, unitPrice: unit, discount: 0, tax: 0, total: unit * i.quantity };
      });
      const total = saleItems.reduce((s, i) => s + i.total, 0);
      exchangeTransaction = await this.transactions.create(
        {
          cashierId: createdBy,
          registerId: dto.exchange.registerId,
          subtotal: total,
          discount: 0,
          tax: 0,
          total,
          paymentMethod: method,
          cashGiven: total,
          change: 0,
          customerId,
          items: saleItems,
        },
        { skipDedup: true },
      );
      refundMethod = method;
      note = [note, `Exchange: new sale ${exchangeTransaction.transactionNumber}`].filter(Boolean).join(' · ');
    }

    const totalRefunded = items.reduce((sum, item) => sum + item.total, 0);

    // Create the return record
    const ret = await this.prisma.productReturn.create({
      data: {
        licenseKey: licenseKey || null,
        originalTransactionId: dto.originalTransactionId || null,
        originalInvoiceId: dto.originalInvoiceId || null,
        clientName: dto.clientName || null,
        reason: dto.reason,
        resolution: dto.resolution,
        note,
        refundMethod,
        totalRefunded,
        status: 'completed',
        createdBy: createdBy || null,
        items: {
          create: items.map((item) => ({
            productId: item.productId || null,
            productName: item.productName,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            total: item.total,
            exchangeProductId: item.exchangeProductId || null,
            exchangeProductName: item.exchangeProductName || null,
            exchangeTotal: item.exchangeTotal || null,
          })),
        },
      },
      include: { items: true },
    });

    if (creditCustomerId) {
      await this.prisma.customer.update({
        where: { id: creditCustomerId },
        data: { storeCredit: { increment: totalRefunded }, syncStatus: 'pending' },
      });
    }

    // Update stock: add back returned quantities
    for (const item of items) {
      if (item.productId) {
        await this.prisma.product
          .update({
            where: { id: item.productId },
            data: { stock: { increment: item.quantity } },
          })
          .catch(() => {}); // ignore if product not found

        // Create stock movement
        await this.prisma.stockMovement
          .create({
            data: {
              productId: item.productId,
              type: 'in',
              quantity: item.quantity,
              reason: 'return',
              reference: ret.id,
              notes: `Retour client — ${dto.reason}`,
            },
          })
          .catch(() => {});
      }

      // Échange : le produit emporté par le client sort du stock (sinon il reste
      // compté en rayon alors qu'il est parti — stock fantôme à chaque échange).
      if (dto.resolution === 'exchange' && item.exchangeProductId) {
        await this.prisma.product
          .update({
            where: { id: item.exchangeProductId },
            data: { stock: { decrement: item.quantity } },
          })
          .catch(() => {});

        await this.prisma.stockMovement
          .create({
            data: {
              productId: item.exchangeProductId,
              type: 'out',
              quantity: item.quantity,
              reason: 'exchange',
              reference: ret.id,
              notes: `Échange client — remplace ${item.productName}`,
            },
          })
          .catch(() => {});
      }
    }

    return { ...ret, exchangeTransaction };
  }

  async findAll(licenseKey?: string) {
    return this.prisma.productReturn.findMany({
      where: licenseKey ? { licenseKey } : {},
      include: { items: true },
      orderBy: { returnDate: 'desc' },
      take: 100,
    });
  }

  async getStats(licenseKey?: string) {
    const returns = await this.prisma.productReturn.findMany({
      where: licenseKey ? { licenseKey } : {},
      include: { items: true },
    });
    const total = returns.length;
    const totalAmount = returns.reduce((s, r) => s + r.totalRefunded, 0);
    const byReason = returns.reduce(
      (acc, r) => {
        acc[r.reason] = (acc[r.reason] || 0) + 1;
        return acc;
      },
      {} as Record<string, number>,
    );
    return { total, totalAmount, byReason };
  }
}
