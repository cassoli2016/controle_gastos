import { prisma } from "@/lib/prisma";
import { monthToDate, monthStringFromDate } from "@/lib/dates";
import { decimalToCents, centsToNumber } from "@/lib/money";
import { resolveDefaultPurchaseCategoryId } from "@/lib/purchases";
import { installmentMonths } from "@/lib/installments";
import { cardTargetMonth } from "@/lib/fatura";
import { consumeSubscriptionCharge, consumeSubscriptionChargeWith, loadSubscriptionCandidates } from "@/lib/card-subscription";
import { consumeRenewalCharge, consumeRenewalChargeWith, loadRenewalCandidates } from "@/lib/renewal-provision";

export type CardRef = { id: string; name: string; closingDay: number | null; dueDay: number | null };

export { cardTargetMonth } from "@/lib/fatura";

/**
 * Consolidado da fatura que zerou, não está pago e não tem mais nenhuma linha
 * de extrato: sai de cena em vez de virar uma linha "0,00" no Panorama.
 * Fatura que zera por estorno mantém o consolidado (as transações continuam
 * lá); fatura já paga é histórico e nunca é apagada.
 */
export function shouldDropZeroedCardEntry(totalCents: number, paid: boolean, remainingTx: number): boolean {
  return totalCents === 0 && !paid && remainingTx === 0;
}

/**
 * Total já comprometido por mês em faturas futuras: agrupa consolidados de
 * cartão por mês, soma todos os cartões, ordena e descarta mês zerado.
 * Visibilidade apenas — a despesa continua contando no mês do vencimento.
 */
export function upcomingCardCommitments(
  rows: { month: string; plannedCents: number }[],
): { month: string; totalCents: number }[] {
  const byMonth = new Map<string, number>();
  for (const r of rows) byMonth.set(r.month, (byMonth.get(r.month) ?? 0) + r.plannedCents);
  return [...byMonth.entries()]
    .map(([month, totalCents]) => ({ month, totalCents }))
    .filter((x) => x.totalCents !== 0)
    .sort((a, b) => (a.month < b.month ? -1 : 1));
}

/**
 * Garante o lançamento CONSOLIDADO do cartão no mês — 1 por cartão/mês,
 * identificado por cardId + mês + description = nome do cartão — e soma
 * ("add") ou define ("set") o valor previsto. Retorna o total atualizado.
 */
export async function upsertCardEntry(opts: {
  card: CardRef;
  month: string; // YYYY-MM
  amountCents: number;
  mode: "add" | "set";
}): Promise<{ totalCents: number }> {
  const monthDate = monthToDate(opts.month);
  const existing = await prisma.monthlyEntry.findFirst({
    where: { cardId: opts.card.id, month: monthDate, description: opts.card.name },
  });
  if (!existing) {
    // Nada a registrar: não crie consolidado só para exibir "0,00" no Panorama
    // (a guarda simétrica do outro branch apaga o que zerou).
    if (opts.amountCents === 0) return { totalCents: 0 };
    const categoryId = await resolveDefaultPurchaseCategoryId();
    await prisma.monthlyEntry.create({
      data: {
        description: opts.card.name,
        cardId: opts.card.id,
        categoryId,
        month: monthDate,
        plannedAmount: centsToNumber(opts.amountCents),
      },
    });
    return { totalCents: opts.amountCents };
  }
  const totalCents =
    opts.mode === "add" ? decimalToCents(String(existing.plannedAmount)) + opts.amountCents : opts.amountCents;
  // Consulta o extrato só quando as condições baratas já indicam que pode ser
  // o caso de apagar (evita a query à toa na maioria das chamadas).
  if (totalCents === 0 && !existing.paid) {
    const remaining = await prisma.cardTransaction.count({
      where: { cardId: opts.card.id, month: monthDate },
    });
    if (shouldDropZeroedCardEntry(totalCents, existing.paid, remaining)) {
      await prisma.monthlyEntry.delete({ where: { id: existing.id } });
      return { totalCents: 0 };
    }
  }
  await prisma.monthlyEntry.update({
    where: { id: existing.id },
    data: { plannedAmount: centsToNumber(totalCents) },
  });
  return { totalCents };
}

export type PurchaseMeta = {
  description: string;
  /** Data da compra (YYYY-MM-DD) — vai para o extrato. */
  dateISO?: string;
  /** Texto do banco, quando `description` pode ser um apelido: é ele que casa com assinatura e fatura. */
  bankDescription?: string;
  /** Parcela que cai em startMonth (padrão 1): "3/5" lança só da 3ª em diante. */
  startSeq?: number;
  /** false = lança só a parcela `startSeq`, sem as seguintes. */
  withTail?: boolean;
};

/**
 * Soma uma compra (à vista ou parcelada) no consolidado do cartão E registra
 * o extrato: o valor POR parcela é somado em cada um dos N meses a partir de
 * startMonth, com 1 CardTransaction por mês (seq/count).
 */
export async function addPurchaseToCard(
  card: CardRef,
  startMonth: string,
  amountCents: number,
  installments: number,
  meta: PurchaseMeta,
): Promise<{ months: string[]; firstMonthTotalCents: number; replacedProvision: boolean }> {
  const startSeq = meta.startSeq ?? 1;
  const months = installmentMonths(startMonth, meta.withTail === false ? 1 : installments - startSeq + 1);
  const chargeName = meta.bankDescription ?? meta.description;

  // Cobrança de assinatura chegando de verdade (compra 1x): CONSOME a linha
  // provisionada da assinatura (marca paga e abate o previsto) — o custo
  // passa a viver dentro do consolidado do cartão, sem contar em dobro.
  let subscriptionId: string | null = null;
  let replacedProvision = false;
  if (installments === 1) {
    const consumed = await consumeSubscriptionCharge(card, months[0], chargeName, amountCents, meta.dateISO);
    subscriptionId = consumed.subscriptionId;
    replacedProvision = subscriptionId !== null;
  }
  // Renovação parcelada (seguro 5x): cada parcela consome a provisão do item
  // no seu mês (marca paga e abate) — sem contar em dobro com a fatura.
  if (subscriptionId === null) {
    for (const month of months) {
      const consumed = await consumeRenewalCharge(month, chargeName, amountCents, meta.dateISO);
      if (consumed) replacedProvision = true;
    }
  }

  let firstMonthTotalCents = 0;
  for (let i = 0; i < months.length; i++) {
    const { totalCents } = await upsertCardEntry({ card, month: months[i], amountCents, mode: "add" });
    if (i === 0) firstMonthTotalCents = totalCents;
  }
  await prisma.cardTransaction.createMany({
    data: months.map((month, i) => ({
      cardId: card.id,
      month: monthToDate(month),
      description: meta.description,
      bankDescription: meta.bankDescription ?? null,
      amount: centsToNumber(amountCents),
      purchaseDate: meta.dateISO ? new Date(meta.dateISO + "T00:00:00Z") : null,
      installmentSeq: installments > 1 ? startSeq + i : null,
      installmentCount: installments > 1 ? installments : null,
      subscriptionId,
    })),
  });
  return { months, firstMonthTotalCents, replacedProvision };
}

/**
 * Pagamento antecipado da fatura: abate o consolidado do mês-alvo (data +
 * fechamento) e registra linha negativa no extrato com prepayment=true —
 * preservada quando o CSV substitui o mês.
 */
export async function addPrepaymentToCard(
  card: CardRef,
  dateISO: string,
  amountCents: number,
): Promise<{ month: string; totalCents: number }> {
  const month = cardTargetMonth(card, dateISO, dateISO.slice(0, 7));
  const { totalCents } = await upsertCardEntry({ card, month, amountCents: -amountCents, mode: "add" });
  await prisma.cardTransaction.create({
    data: {
      cardId: card.id,
      month: monthToDate(month),
      description: "Pagamento antecipado",
      amount: centsToNumber(-amountCents),
      purchaseDate: new Date(dateISO + "T00:00:00Z"),
      prepayment: true,
    },
  });
  return { month, totalCents };
}

/**
 * Estorno lançado à mão (bot): linha NEGATIVA no extrato da fatura em aberto,
 * abatendo o consolidado — o espelho de addPrepaymentToCard, sem a flag
 * prepayment (estorno é lançamento da fatura, não pagamento dela).
 *
 * Quando a fatura fechada chegar, o casamento é por VALOR entre negativos
 * (findOrphans, 2º passe): a descrição livre daqui não vira órfã mesmo que o
 * banco escreva 'Crédito de "…"'.
 */
export async function addRefundToCard(
  card: CardRef,
  dateISO: string,
  amountCents: number,
  description: string,
  /** Quem já conferiu a fatura e o texto do banco (lançamento por print) informa os dois. */
  known?: { month: string; bankDescription: string },
): Promise<{ month: string; totalCents: number }> {
  const month = known?.month ?? cardTargetMonth(card, dateISO, dateISO.slice(0, 7));
  const { totalCents } = await upsertCardEntry({ card, month, amountCents: -amountCents, mode: "add" });
  await prisma.cardTransaction.create({
    data: {
      cardId: card.id,
      month: monthToDate(month),
      description,
      bankDescription: known?.bankDescription ?? null,
      amount: centsToNumber(-amountCents),
      purchaseDate: new Date(dateISO + "T00:00:00Z"),
    },
  });
  return { month, totalCents };
}

export type CardMonthRow = {
  description: string;
  /** Negativo = estorno. */
  amountCents: number;
  dateISO?: string;
  /**
   * Texto original do banco. Guardado para o casamento com a fatura seguinte
   * sobreviver a você renomear a linha.
   */
  bankDescription?: string;
};

/**
 * Substitui a fatura de um mês (importação de CSV): apaga o extrato do mês,
 * grava as linhas novas e DEFINE o total consolidado — reimportar o mesmo
 * arquivo atualiza em vez de duplicar.
 */
export async function replaceCardMonth(card: CardRef, month: string, rows: CardMonthRow[]): Promise<{ totalCents: number }> {
  const monthDate = monthToDate(month);
  // Antecipações manuais são preservadas: no CSV elas viram "Pagamento
  // recebido" (ignorado), então apagá-las perderia o abatimento.
  await prisma.cardTransaction.deleteMany({
    where: { cardId: card.id, month: monthDate, prepayment: false },
  });
  if (rows.length > 0) {
    // Candidatas carregadas UMA vez: dentro do laço, cada linha custava duas
    // consultas que devolviam sempre a mesma lista. Numa fatura de 228 linhas
    // eram ~456 idas ao Postgres remoto, o que fazia a importação passar de 60s
    // e ameaçava o limite de duração da função na Vercel.
    const subs = await loadSubscriptionCandidates(card.id);
    const renewals = await loadRenewalCandidates();

    // Cobrança de assinatura no CSV: consome a linha provisionada (marca paga)
    // e etiqueta a linha do extrato com a assinatura.
    const data = [];
    for (const r of rows) {
      const { subscriptionId } =
        r.amountCents > 0
          ? await consumeSubscriptionChargeWith(subs, month, r.description, r.amountCents, r.dateISO)
          : { subscriptionId: null };
      if (r.amountCents > 0 && subscriptionId === null) {
        await consumeRenewalChargeWith(renewals, month, r.description, r.amountCents, r.dateISO);
      }
      data.push({
        cardId: card.id,
        month: monthDate,
        description: r.description,
        bankDescription: r.bankDescription ?? null,
        amount: centsToNumber(r.amountCents),
        purchaseDate: r.dateISO ? new Date(r.dateISO + "T00:00:00Z") : null,
        subscriptionId,
      });
    }
    await prisma.cardTransaction.createMany({ data });
  }
  const kept = await prisma.cardTransaction.aggregate({
    where: { cardId: card.id, month: monthDate, prepayment: true },
    _sum: { amount: true },
  });
  const keptCents = kept._sum.amount ? decimalToCents(String(kept._sum.amount)) : 0;
  const totalCents = rows.reduce((acc, r) => acc + r.amountCents, 0) + keptCents;
  return upsertCardEntry({ card, month, amountCents: totalCents, mode: "set" });
}

/**
 * Edita uma linha do extrato ajustando os consolidados: subtrai o valor
 * antigo da fatura antiga e soma o novo na fatura nova (pode MOVER de mês).
 */
export async function updateCardTransaction(opts: {
  txId: string;
  description: string;
  amountCents: number;
  monthISO: string; // fatura de destino (YYYY-MM)
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const tx = await prisma.cardTransaction.findUnique({ where: { id: opts.txId }, include: { card: true } });
  if (!tx) return { ok: false, error: "Lançamento não encontrado." };
  const card: CardRef = { id: tx.card.id, name: tx.card.name, closingDay: tx.card.closingDay, dueDay: tx.card.dueDay };
  const oldMonth = monthStringFromDate(tx.month);
  const oldCents = decimalToCents(String(tx.amount));

  // Move o extrato ANTES de acertar os consolidados, pelo mesmo motivo de
  // deleteCardTransaction: a decisão de apagar o consolidado zerado do mês
  // antigo depende do extrato já atualizado.
  await prisma.cardTransaction.update({
    where: { id: tx.id },
    data: {
      description: opts.description,
      amount: centsToNumber(opts.amountCents),
      month: monthToDate(opts.monthISO),
    },
  });
  await upsertCardEntry({ card, month: oldMonth, amountCents: -oldCents, mode: "add" });
  await upsertCardEntry({ card, month: opts.monthISO, amountCents: opts.amountCents, mode: "add" });
  return { ok: true };
}

/** Exclui uma linha do extrato e abate o valor da fatura consolidada. */
export async function deleteCardTransaction(txId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const tx = await prisma.cardTransaction.findUnique({ where: { id: txId }, include: { card: true } });
  if (!tx) return { ok: false, error: "Lançamento não encontrado." };
  const card: CardRef = { id: tx.card.id, name: tx.card.name, closingDay: tx.card.closingDay, dueDay: tx.card.dueDay };
  // Apaga o extrato ANTES de acertar o consolidado: upsertCardEntry olha
  // quantas linhas restaram no mês para decidir se o consolidado zerado sai.
  await prisma.cardTransaction.delete({ where: { id: tx.id } });
  await upsertCardEntry({
    card,
    month: monthStringFromDate(tx.month),
    amountCents: -decimalToCents(String(tx.amount)),
    mode: "add",
  });
  return { ok: true };
}
