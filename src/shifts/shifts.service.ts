import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { OpenShiftDto } from './dto/open-shift.dto';
import { CloseShiftDto } from './dto/close-shift.dto';

@Injectable()
export class ShiftsService {
  constructor(private prisma: PrismaService) {}

  async openShift(dto: OpenShiftDto) {
    const alreadyOpen = await this.prisma.shift.findFirst({
      where: { registerId: dto.registerId, status: 'open' },
      orderBy: { openedAt: 'desc' },
    });
    if (alreadyOpen) {
      throw new BadRequestException(
        `La caisse ${dto.registerName || dto.registerId} a déjà un shift ouvert (par ${alreadyOpen.employeeName || 'un caissier'} depuis ${alreadyOpen.openedAt.toISOString()}). Clôturez-le d'abord.`,
      );
    }
    return this.prisma.shift.create({
      data: {
        registerId: dto.registerId,
        registerName: dto.registerName || null,
        employeeId: dto.employeeId,
        employeeName: dto.employeeName || null,
        openingCash: dto.openingCash,
        status: 'open',
      },
    });
  }

  async closeShift(id: string, dto: CloseShiftDto) {
    const existing = await this.prisma.shift.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`Shift #${id} introuvable`);
    }
    if (existing.status === 'closed') {
      throw new BadRequestException('Ce shift est déjà clôturé');
    }
    const difference = dto.closingCash - dto.expectedCash;

    return this.prisma.shift.update({
      where: { id },
      data: {
        closedAt: new Date(),
        closingCash: dto.closingCash,
        expectedCash: dto.expectedCash,
        difference,
        status: 'closed',
        notes: dto.notes,
        syncStatus: 'pending',
        syncedAt: null,
      },
    });
  }

  async findActive() {
    return this.prisma.shift.findMany({
      where: { status: 'open' },
      orderBy: { openedAt: 'desc' },
    });
  }

  async findByEmployee(employeeId: string) {
    return this.prisma.shift.findMany({
      where: { employeeId },
      orderBy: { openedAt: 'desc' },
    });
  }

  async findAll(page: number = 1, limit: number = 100) {
    const skip = (page - 1) * limit;
    const shifts = await this.prisma.shift.findMany({
      orderBy: { openedAt: 'desc' },
      skip,
      take: limit,
    });

    // Retourner un array direct (le frontend fait .filter() dessus)
    return shifts;
  }

  // Z-Report: rapport de clôture de caisse
  async getZReport(shiftId: string) {
    const shift = await this.prisma.shift.findUnique({
      where: { id: shiftId },
    });

    if (!shift) {
      throw new NotFoundException('Shift not found');
    }

    // Si employeeName est null, récupérer le nom depuis l'employé
    let employeeName = shift.employeeName || '';
    if (!employeeName) {
      const employee = await this.prisma.employee.findUnique({
        where: { id: shift.employeeId },
        select: { firstName: true, lastName: true },
      });
      if (employee) {
        employeeName = `${employee.firstName} ${employee.lastName}`;
      }
    }

    const startTime = shift.openedAt;
    const endTime = shift.closedAt || new Date();

    // Toutes les transactions de cette caisse pendant le shift
    let transactions: any[] = await this.prisma.transaction.findMany({
      where: {
        registerId: shift.registerId,
        date: { gte: startTime, lte: endTime },
        status: 'completed',
      },
      include: {
        items: {
          select: {
            id: true,
            productId: true,
            quantity: true,
            unitPrice: true,
            total: true,
            product: { select: { name: true } },
          },
        },
      },
      orderBy: { date: 'asc' },
    });

    // Fallback: si aucune transaction trouvée par registerId (par exemple si
    // registerId était null dans les anciennes transactions), chercher par
    // cashierId (l'employé du shift) dans la période — uniquement si le
    // registerId du shift est null pour éviter de mélanger les caisses
    if (transactions.length === 0 && !shift.registerId) {
      transactions = await this.prisma.transaction.findMany({
        where: {
          cashierId: shift.employeeId,
          date: { gte: startTime, lte: endTime },
          status: 'completed',
        },
        include: {
          items: {
            select: {
              id: true,
              productId: true,
              quantity: true,
              unitPrice: true,
              total: true,
            },
          },
        },
        orderBy: { date: 'asc' },
      });
    }

    // Agrégations
    const grossSales = transactions.reduce((s, t) => s + t.subtotal, 0);
    const totalDiscount = transactions.reduce((s, t) => s + t.discount, 0);
    const totalTax = transactions.reduce((s, t) => s + t.tax, 0);
    const netSales = transactions.reduce((s, t) => s + t.total, 0);
    const customerCount = transactions.length;
    const averageSale = customerCount > 0 ? Math.round(netSales / customerCount) : 0;

    // Receipts by method of payment (montant des ventes, pas cashGiven)
    // Pour les splits, décomposer le breakdown en cash/card/mobile/orange
    let cashReceipts = 0, cardReceipts = 0, mobileReceipts = 0, orangeReceipts = 0, splitReceipts = 0;
    let splitCash = 0, splitCard = 0, splitMobile = 0, splitOrange = 0;
    // Avoir utilisé : partie du total sans argent reçu, retirée de la méthode de paiement
    let storeCreditUsed = 0;
    for (const t of transactions) {
      const credit = t.storeCreditUsed || 0;
      storeCreditUsed += credit;
      const paid = t.total - credit;
      if (t.paymentMethod === 'cash') {
        cashReceipts += paid;
      } else if (t.paymentMethod === 'card') {
        cardReceipts += paid;
      } else if (t.paymentMethod === 'mobile') {
        mobileReceipts += paid;
      } else if (t.paymentMethod === 'orange') {
        orangeReceipts += paid;
      } else if (t.paymentMethod === 'split' || t.paymentMethod === 'mixed') {
        splitReceipts += paid;
        // Décomposer le split si breakdown disponible
        if (t.splitBreakdown) {
          try {
            const bd = JSON.parse(t.splitBreakdown);
            const card = bd.card || 0;
            const mobile = bd.mobile || 0;
            const orange = bd.orange || 0;
            // Les portions électroniques (carte/mobile/orange) sont des montants exacts.
            // La part cash est DÉDUITE (total - électronique) pour que la somme des
            // méthodes = total de la vente. Sinon un cash sur-saisi (monnaie rendue non
            // enregistrée) gonfle les receipts et rend Total Receipts > Net Sales.
            const cash = Math.max(0, paid - card - mobile - orange);
            splitCash += cash; cashReceipts += cash;
            splitCard += card; cardReceipts += card;
            splitMobile += mobile; mobileReceipts += mobile;
            splitOrange += orange; orangeReceipts += orange;
          } catch {}
        }
      }
    }

    // Cash physically received (cashGiven) and change given (monnaie rendue)
    const cashReceived = transactions
      .filter((t) => t.paymentMethod === 'cash')
      .reduce((s, t) => s + (t.cashGiven || Math.max(0, t.total - (t.storeCreditUsed || 0))), 0)
      + splitCash; // inclure le cash des splits
    const changeGiven = transactions.reduce((s, t) => s + (t.change || 0), 0);

    // Returns & credits — from refunded transactions (informatif uniquement : ces
    // transactions sont déjà EXCLUES de `transactions` (status completed), donc ni
    // dans netSales ni dans receipts — les re-soustraire les déduirait deux fois).
    const refundedTx = await this.prisma.transaction.aggregate({
      where: {
        registerId: shift.registerId,
        date: { gte: startTime, lte: endTime },
        status: 'refunded',
      },
      _sum: { total: true },
    });
    const refundedTransactions = refundedTx._sum.total || 0;

    const { returnsByMethod, nonCashReturns, returnsAndCredits } =
      await this.computeReturns(shift.employeeId, startTime, endTime);
    const cashReturns = returnsByMethod.cash;

    // Net receipts par méthode = ventes de la méthode - remboursements de la méthode
    cashReceipts = cashReceipts - returnsByMethod.cash;
    cardReceipts = cardReceipts - returnsByMethod.card;
    mobileReceipts = mobileReceipts - returnsByMethod.mobile;
    orangeReceipts = orangeReceipts - returnsByMethod.orange;

    // Total receipts = somme des ventes par méthode (chaque méthode déjà nette de ses remboursements)
    // Invariant : totalReceipts = netSales + nonCashReturns (échanges/avoirs sans sortie d'argent)
    const totalReceipts = cashReceipts + cardReceipts + mobileReceipts + orangeReceipts;

    // Cash drawer = opening cash + cash physically received - change given - cash refunds
    const cashDrawerTotal = shift.openingCash + cashReceived - changeGiven - cashReturns;

    // Total expected = opening cash + all sales (non-cash) - change given - cash refunds
    const totalExpected = shift.openingCash + cardReceipts + mobileReceipts + orangeReceipts + cashReceived - changeGiven - cashReturns;

    // Invoice payments collected by this cashier during the shift
    const invoicePayments = await this.prisma.invoicePayment.findMany({
      where: {
        cashierId: shift.employeeId,
        date: { gte: startTime, lte: endTime },
      },
      select: { amount: true, method: true },
    });

    const invoiceCash = invoicePayments.filter(p => p.method === 'cash').reduce((s, p) => s + p.amount, 0);
    const invoiceCard = invoicePayments.filter(p => p.method === 'card').reduce((s, p) => s + p.amount, 0);
    const invoiceMobile = invoicePayments.filter(p => p.method === 'mobile' || p.method === 'orange').reduce((s, p) => s + p.amount, 0);
    const invoiceTotal = invoicePayments.reduce((s, p) => s + p.amount, 0);

    // Credit invoices — factures créées pendant le shift avec solde impayé (crédit client)
    const creditInvoices = await this.buildCreditInvoices(shift.employeeId, startTime, endTime);

    // Invoice discounts — remises appliquées sur les factures créées pendant le shift.
    // Les paiements INV-PAY ont discount=0, donc la remise facture n'apparaissait pas.
    // On l'ajoute au grossSales ET au totalDiscount pour que la ligne remise du Z-report
    // reflète aussi les remises factures (net inchangé : gross+X - discount+X = net).
    const invoiceDiscountAgg = await this.prisma.invoice.aggregate({
      where: {
        createdBy: shift.employeeId,
        date: { gte: startTime, lte: endTime },
      },
      _sum: { discount: true },
    });
    const invoiceDiscount = invoiceDiscountAgg._sum.discount || 0;
    const grossSalesTotal = grossSales + invoiceDiscount;
    const totalDiscountAll = totalDiscount + invoiceDiscount;

    // Net sales = POS sales (incluant les transactions INV-PAY-) - returns
    // Les paiements de factures sont déjà dans les transactions (préfixe INV-PAY-)
    // donc ils sont déjà comptés dans cashReceipts et netSales
    const adjustedNetSales = netSales - returnsAndCredits;

    return {
      shiftId: shift.id,
      creditInvoices,
      registerId: shift.registerId,
      registerName: shift.registerName || shift.registerId,
      employeeId: shift.employeeId,
      employeeName,
      openedAt: shift.openedAt,
      closedAt: shift.closedAt,
      openingCash: shift.openingCash,
      closingCash: shift.closingCash,
      expectedCash: shift.expectedCash,
      difference: shift.difference,
      notes: shift.notes,

      grossSales: grossSalesTotal,
      returnsAndCredits,
      cashReturns,
      nonCashReturns,
      refundedTransactions,
      totalDiscount: totalDiscountAll,
      totalTax,
      netSales: adjustedNetSales,
      nonTaxableSales: adjustedNetSales - totalTax,

      // Invoice payments collected during this shift (informational)
      invoicePayments: {
        cash: invoiceCash,
        card: invoiceCard,
        mobile: invoiceMobile,
        total: invoiceTotal,
      },

      // Receipts = tout le cash reçu (POS + factures) dans cash
      // Pas de ligne facture séparée pour éviter la confusion
      receiptsByMethod: {
        cash: cashReceipts,           // POS cash + invoice cash (via transactions INV-PAY-)
        card: cardReceipts,           // POS card + invoice card
        mobile: mobileReceipts,       // POS mobile + invoice mobile
        orange: orangeReceipts,
        split: splitReceipts,
      },
      totalReceipts: totalReceipts,   // Pas + invoiceTotal (déjà dans cashReceipts)
      storeCreditUsed, // ventes payées par avoir : dans Net Sales, pas dans Total Receipts
      changeGiven,
      cashReceived,
      cashDrawerTotal: cashDrawerTotal,
      totalExpected: totalExpected,  // invoiceCash déjà inclus via transactions INV-PAY-

      customerCount,
      averageSale,

      // Détail des transactions avec les produits vendus
      transactions: transactions.map((t) => ({
        id: t.id,
        transactionNumber: t.transactionNumber,
        date: t.date,
        subtotal: t.subtotal,
        discount: t.discount,
        total: t.total,
        paymentMethod: t.paymentMethod,
        items: t.items || [],
      })),

      // Détail des produits vendus (agrégé)
      soldProducts: this.aggregateSoldProducts(transactions),
    };
  }

  // Agréger les produits vendus depuis les transactions
  private aggregateSoldProducts(transactions: any[]) {
    const productMap = new Map<string, { productId: string; productName: string; quantity: number; total: number }>();

    for (const tx of transactions) {
      if (!tx.items) continue;
      for (const item of tx.items) {
        const key = item.productId;
        const name = item.product?.name || 'Produit supprimé';
        const existing = productMap.get(key);
        if (existing) {
          existing.quantity += item.quantity;
          existing.total += item.total;
        } else {
          productMap.set(key, {
            productId: key,
            productName: name,
            quantity: item.quantity,
            total: item.total,
          });
        }
      }
    }

    return Array.from(productMap.values()).sort((a, b) => b.total - a.total);
  }

  // Retours (ProductReturn) d'un caissier sur une période, ventilés par méthode de remboursement.
  // - returnsByMethod : remboursés en argent (cash/card/mobile/orange) → déduits du CA ET de la méthode
  // - nonCashReturns  : échange / avoir (refundMethod null) → déduits du CA mais aucune sortie d'argent,
  //                     donc Total Receipts = Net Sales + nonCashReturns (écart légitime, affiché)
  // - returnsAndCredits : total des retours (réduit le CA)
  private async computeReturns(employeeId: string, start: Date, end: Date) {
    const agg = await this.prisma.productReturn.groupBy({
      by: ['refundMethod'],
      where: {
        createdBy: employeeId,
        returnDate: { gte: start, lte: end },
        status: 'completed',
      },
      _sum: { totalRefunded: true },
    });
    const returnsByMethod: Record<string, number> = { cash: 0, card: 0, mobile: 0, orange: 0 };
    let nonCashReturns = 0;
    for (const r of agg) {
      const m = r.refundMethod || '';
      const amount = r._sum.totalRefunded || 0;
      if (m in returnsByMethod) returnsByMethod[m] += amount;
      else nonCashReturns += amount;
    }
    const returnsAndCredits =
      returnsByMethod.cash + returnsByMethod.card + returnsByMethod.mobile + returnsByMethod.orange + nonCashReturns;
    return { returnsByMethod, nonCashReturns, returnsAndCredits };
  }

  // Construire la liste des factures à crédit (impayées ou partiellement payées)
  // créées pendant la période par ce caissier — pour affichage informatif dans le Z-Report.
  // Ces montants NE sont PAS ajoutés au total du jour (seuls les versements reçus le sont).
  private async buildCreditInvoices(
    employeeId: string,
    start: Date,
    end: Date,
  ) {
    const invoices = await this.prisma.invoice.findMany({
      where: {
        createdBy: employeeId,
        date: { gte: start, lte: end },
        status: { in: ['sent', 'partial', 'overdue', 'draft'] },
        balance: { gt: 0 },
      },
      select: {
        number: true,
        clientName: true,
        total: true,
        paidAmount: true,
        balance: true,
        status: true,
        items: { select: { description: true, quantity: true } },
      },
      orderBy: { date: 'asc' },
    });

    return invoices.map((inv) => ({
      number: inv.number,
      clientName: inv.clientName,
      total: inv.total,
      paidAmount: inv.paidAmount,
      balance: inv.balance,
      // "partial" si un acompte a été versé, sinon "unpaid"
      status: inv.paidAmount > 0 ? 'partial' : 'unpaid',
      items: inv.items
        .map((it) => `${it.description} x${it.quantity}`)
        .join(', '),
    }));
  }

  // Z-Report journalier par caissier (sans dépendre des shifts)
  // Agrège toutes les transactions d'un employé pour une date donnée
  async getDailyZReport(employeeId: string, dateStr: string) {
    const employee = await this.prisma.employee.findUnique({
      where: { id: employeeId },
      select: { id: true, firstName: true, lastName: true, employeeNumber: true },
    });

    if (!employee) {
      throw new NotFoundException('Employé introuvable');
    }

    const employeeName = `${employee.firstName} ${employee.lastName}`;

    // Construire la plage de la journée (00:00 → 23:59:59)
    const dayStart = new Date(`${dateStr}T00:00:00.000`);
    const dayEnd = new Date(`${dateStr}T23:59:59.999`);

    // Toutes les transactions complétées de ce caissier ce jour
    const transactions: any[] = await this.prisma.transaction.findMany({
      where: {
        cashierId: employeeId,
        date: { gte: dayStart, lte: dayEnd },
        status: 'completed',
      },
      include: {
        items: {
          select: {
            id: true,
            productId: true,
            quantity: true,
            unitPrice: true,
            total: true,
            product: { select: { name: true } },
          },
        },
      },
      orderBy: { date: 'asc' },
    });

    // Agrégations
    const grossSales = transactions.reduce((s, t) => s + t.subtotal, 0);
    const totalDiscount = transactions.reduce((s, t) => s + t.discount, 0);
    const totalTax = transactions.reduce((s, t) => s + t.tax, 0);
    const netSales = transactions.reduce((s, t) => s + t.total, 0);
    const customerCount = transactions.length;
    const averageSale = customerCount > 0 ? Math.round(netSales / customerCount) : 0;

    // Receipts by method — décomposer les splits
    let cashReceipts = 0, cardReceipts = 0, mobileReceipts = 0, orangeReceipts = 0, splitReceipts = 0;
    let splitCash = 0;
    // Avoir utilisé : partie du total sans argent reçu, retirée de la méthode de paiement
    let storeCreditUsed = 0;
    for (const t of transactions) {
      const credit = t.storeCreditUsed || 0;
      storeCreditUsed += credit;
      const paid = t.total - credit;
      if (t.paymentMethod === 'cash') {
        cashReceipts += paid;
      } else if (t.paymentMethod === 'card') {
        cardReceipts += paid;
      } else if (t.paymentMethod === 'mobile') {
        mobileReceipts += paid;
      } else if (t.paymentMethod === 'orange') {
        orangeReceipts += paid;
      } else if (t.paymentMethod === 'split' || t.paymentMethod === 'mixed') {
        splitReceipts += paid;
        if (t.splitBreakdown) {
          try {
            const bd = JSON.parse(t.splitBreakdown);
            const card = bd.card || 0;
            const mobile = bd.mobile || 0;
            const orange = bd.orange || 0;
            const cash = Math.max(0, paid - card - mobile - orange);
            splitCash += cash; cashReceipts += cash;
            cardReceipts += card;
            mobileReceipts += mobile;
            orangeReceipts += orange;
          } catch {}
        }
      }
    }

    const cashReceived = transactions
      .filter((t) => t.paymentMethod === 'cash')
      .reduce((s, t) => s + (t.cashGiven || Math.max(0, t.total - (t.storeCreditUsed || 0))), 0)
      + splitCash;
    const changeGiven = transactions.reduce((s, t) => s + (t.change || 0), 0);

    // Returns — refunded transactions (informatif : déjà exclues de `transactions`)
    const refundedTx = await this.prisma.transaction.aggregate({
      where: {
        cashierId: employeeId,
        date: { gte: dayStart, lte: dayEnd },
        status: 'refunded',
      },
      _sum: { total: true },
    });
    const refundedTransactions = refundedTx._sum.total || 0;

    const { returnsByMethod, nonCashReturns, returnsAndCredits } =
      await this.computeReturns(employeeId, dayStart, dayEnd);
    const cashReturns = returnsByMethod.cash;

    // Net receipts par méthode = ventes de la méthode - remboursements de la méthode
    cashReceipts = cashReceipts - returnsByMethod.cash;
    cardReceipts = cardReceipts - returnsByMethod.card;
    mobileReceipts = mobileReceipts - returnsByMethod.mobile;
    orangeReceipts = orangeReceipts - returnsByMethod.orange;

    // Total receipts = netSales + nonCashReturns
    const totalReceipts = cashReceipts + cardReceipts + mobileReceipts + orangeReceipts;

    // Invoice payments collected by this cashier during the day
    const invoicePayments = await this.prisma.invoicePayment.findMany({
      where: {
        cashierId: employeeId,
        date: { gte: dayStart, lte: dayEnd },
      },
      select: { amount: true, method: true },
    });

    const invoiceCash = invoicePayments.filter(p => p.method === 'cash').reduce((s, p) => s + p.amount, 0);
    const invoiceCard = invoicePayments.filter(p => p.method === 'card').reduce((s, p) => s + p.amount, 0);
    const invoiceMobile = invoicePayments.filter(p => p.method === 'mobile' || p.method === 'orange').reduce((s, p) => s + p.amount, 0);
    const invoiceTotal = invoicePayments.reduce((s, p) => s + p.amount, 0);

    // Credit invoices — factures créées ce jour avec solde impayé (crédit client)
    const creditInvoices = await this.buildCreditInvoices(employeeId, dayStart, dayEnd);

    // Invoice discounts — remises appliquées sur les factures créées ce jour.
    const invoiceDiscountAgg = await this.prisma.invoice.aggregate({
      where: {
        createdBy: employeeId,
        date: { gte: dayStart, lte: dayEnd },
      },
      _sum: { discount: true },
    });
    const invoiceDiscount = invoiceDiscountAgg._sum.discount || 0;
    const grossSalesTotal = grossSales + invoiceDiscount;
    const totalDiscountAll = totalDiscount + invoiceDiscount;

    // Net sales = POS sales (incluant INV-PAY-) - returns
    // Les paiements de factures sont déjà dans les transactions (préfixe INV-PAY-)
    const adjustedNetSales = netSales - returnsAndCredits;

    // Chercher les shifts de ce caissier ce jour (pour info)
    const shifts = await this.prisma.shift.findMany({
      where: {
        employeeId,
        OR: [
          { openedAt: { gte: dayStart, lte: dayEnd } },
          { closedAt: { gte: dayStart, lte: dayEnd } },
        ],
      },
      orderBy: { openedAt: 'asc' },
    });

    const openingCash = shifts.reduce((s, sh) => s + (sh.openingCash || 0), 0);
    const closingCash = shifts.reduce((s, sh) => s + (sh.closingCash || 0), 0);
    const cashDrawerTotal = openingCash + cashReceived - changeGiven - cashReturns;

    const registerId = shifts[0]?.registerId || transactions[0]?.registerId || 'N/A';
    const registerName = shifts[0]?.registerName || registerId;

    return {
      shiftId: `daily-${dateStr}-${employeeId}`,
      creditInvoices,
      registerId,
      registerName,
      employeeId,
      employeeName,
      openedAt: dayStart,
      closedAt: dayEnd,
      openingCash,
      closingCash,
      expectedCash: cashDrawerTotal,
      difference: closingCash - cashDrawerTotal,
      notes: `Z-Report journalier — ${dateStr}`,

      grossSales: grossSalesTotal,
      returnsAndCredits,
      cashReturns,
      nonCashReturns,
      refundedTransactions,
      totalDiscount: totalDiscountAll,
      totalTax,
      netSales: adjustedNetSales,
      nonTaxableSales: adjustedNetSales - totalTax,

      // Invoice payments collected during this day (informational)
      invoicePayments: {
        cash: invoiceCash,
        card: invoiceCard,
        mobile: invoiceMobile,
        total: invoiceTotal,
      },

      // Receipts = POS sales by method (incluant INV-PAY- dans cash)
      // invoice = ligne informative (sous-ensemble, pas à ajouter au total)
      receiptsByMethod: {
        cash: cashReceipts,           // POS cash + invoice cash (via INV-PAY-)
        card: cardReceipts,           // POS card + invoice card
        mobile: mobileReceipts,       // POS mobile + invoice mobile
        orange: orangeReceipts,
        split: splitReceipts,
        invoice: invoiceTotal,        // Informatif : montant des paiements de factures
      },
      totalReceipts: totalReceipts,   // Pas + invoiceTotal (déjà dans cashReceipts)
      storeCreditUsed, // ventes payées par avoir : dans Net Sales, pas dans Total Receipts
      changeGiven,
      cashReceived,
      cashDrawerTotal,
      totalExpected: totalReceipts + openingCash - changeGiven - cashReturns,

      customerCount,
      averageSale,

      // Détail des transactions avec les produits vendus
      transactions: transactions.map((t) => ({
        id: t.id,
        transactionNumber: t.transactionNumber,
        date: t.date,
        subtotal: t.subtotal,
        discount: t.discount,
        total: t.total,
        paymentMethod: t.paymentMethod,
        items: t.items || [],
      })),

      // Détail des produits vendus (agrégé)
      soldProducts: this.aggregateSoldProducts(transactions),
    };
  }
}
