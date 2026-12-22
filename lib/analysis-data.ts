import { numberFacts, type Fact, type NewFact } from "@/lib/analysis-facts";
import { plannedBalance, plannedExpense, plannedIncome, remainingToPay, remainingToReceive, savedInMonth } from "@/lib/calc";
import { AVERAGE_WINDOW_DAYS, averageWindowLabel, cardSpend } from "@/lib/card-spend";
import { monthRange, monthStringFromDate, monthToDate, shortCompetencia } from "@/lib/dates";
import { toEntryView } from "@/lib/entries";
import { readInstallment } from "@/lib/fatura-match";
import { calcPortfolio } from "@/lib/investments";
import { decimalToCents, sumCents } from "@/lib/money";
import { freeReserveCents, getDailyBudget, getReserveOutlooks, getReserves, loadSpendTxs, monthlyViewsFromToday, negativeMonths } from "@/lib/planning";
import { prisma } from "@/lib/prisma";
import type { ReserveOutlook } from "@/lib/planning";

const PAST_MONTHS = 3;
const FUTURE_MONTHS = 6;
const TOP_MERCHANTS = 20;
/** A partir de quantas compras na janela a loja conta como hábito. */
const REPEATED = 3;

function shift(month: string, delta: number): string {
  const d = monthToDate(month);
  d.setUTCMonth(d.getUTCMonth() + delta);
  return monthStringFromDate(d);
}
const label = (month: string) => shortCompetencia(monthToDate(month));

function curveFacts(name: string, outlook: ReserveOutlook): NewFact[] {
  const group = `Caixinhas projetadas: ${name}`;
  return outlook.curve.slice(0, 13).map((p) => ({ group, label: `Total ao fim de ${label(p.month)}`, cents: p.reservesCents }));
}

/**
 * Tudo que a análise pode citar, com as MESMAS contas das telas (lib/calc.ts,
 * lib/planning.ts, lib/card-spend.ts): a análise não pode divergir do app.
 */
export async function loadFacts(todayISO: string): Promise<Fact[]> {
  const current = todayISO.slice(0, 7);
  const from = shift(current, -PAST_MONTHS);
  const to = shift(current, FUTURE_MONTHS);
  const range = { gte: monthToDate(from), lte: monthToDate(to) };

  const [entries, forward, outlooks, reserves, budget, spendTxs, cards, installmentRows, subscriptions, budgets, assets] =
    await Promise.all([
      prisma.monthlyEntry.findMany({
        where: { month: range },
        include: { item: { include: { category: true } }, category: true, card: true },
      }),
      monthlyViewsFromToday(todayISO),
      getReserveOutlooks(),
      getReserves(),
      getDailyBudget(),
      loadSpendTxs(todayISO),
      prisma.creditCard.findMany({ where: { active: true }, orderBy: { name: "asc" } }),
      prisma.cardTransaction.findMany({
        where: { month: { gte: monthToDate(shift(current, 1)), lte: monthToDate(to) }, prepayment: false },
        select: { month: true, amount: true, description: true, bankDescription: true, installmentSeq: true, installmentCount: true },
      }),
      prisma.cardSubscription.findMany({ where: { active: true }, orderBy: { amount: "desc" } }),
      prisma.category.findMany({ where: { budgetAmount: { not: null } }, orderBy: { name: "asc" } }),
      prisma.investmentAsset.findMany({ where: { active: true, quantity: { gt: 0 } } }),
    ]);

  const facts: NewFact[] = [];
  const add = (group: string, text: string, cents: number, cuttable = false) => facts.push({ group, label: text, cents, cuttable });
  const byMonth = (month: string) => entries.filter((e) => monthStringFromDate(e.month) === month);

  for (const month of monthRange(from, to)) {
    // Do mês atual em diante, as linhas já trazem a reserva do dia a dia, como nas telas.
    const views = forward.get(month) ?? byMonth(month).map((e) => toEntryView(e as never));
    if (views.length === 0) continue;
    const when = `${label(month)}${month === current ? " (mês atual)" : month < current ? " (passado)" : ""}`;
    add("Meses", `Receitas de ${when}`, plannedIncome(views));
    add("Meses", `Despesas de ${when}`, plannedExpense(views));
    add("Meses", `Saldo do mês de ${when}`, plannedBalance(views));
    if (month <= current) add("Meses", `Guardado nas caixinhas em ${when}, já descontadas as retiradas`, savedInMonth(views));
    if (month === current) {
      add("Meses", `Ainda a receber em ${when}`, remainingToReceive(views));
      add("Meses", `Ainda a pagar em ${when}`, remainingToPay(views));
    }
  }

  // Contas fixas pelo próximo mês: ainda não há cobrança de cartão abatendo assinatura.
  const next = shift(current, 1);
  const subscribed = new Set(subscriptions.flatMap((s) => (s.itemId ? [s.itemId] : [])));
  const fixed = byMonth(next)
    .filter((e) => e.item && e.item.category.type === "EXPENSE" && !e.item.category.isTransfer && !subscribed.has(e.item.id))
    .map((e) => ({ item: e.item!, cents: decimalToCents(String(e.plannedAmount)) }))
    .filter((e) => e.cents > 0)
    .sort((a, b) => b.cents - a.cents);
  for (const { item, cents } of fixed) {
    const monthly = item.intervalMonths === 1;
    const cadence = monthly ? "por mês" : `em ${label(next)}, a cada ${item.intervalMonths} meses`;
    add("Contas fixas", `${item.name} (${item.category.name}), ${cadence}`, cents, monthly);
  }
  for (const s of subscriptions) add("Assinaturas no cartão", `${s.description}, por mês`, decimalToCents(String(s.amount)), true);

  for (const card of cards) {
    for (const month of monthRange(from, shift(current, 3))) {
      const rows = byMonth(month).filter((e) => e.cardId === card.id && e.description === card.name);
      if (rows.length === 0) continue;
      const cents = sumCents(rows.map((e) => decimalToCents(String(e.plannedAmount))));
      add("Faturas", `Fatura ${card.name} que vence em ${label(month)}${rows.every((e) => e.paid) ? " (paga)" : ""}`, cents);
    }
    if (card.monthlyEstimate) add("Faturas", `Teto mensal definido para ${card.name}`, decimalToCents(String(card.monthlyEstimate)));
  }
  const committed = new Map<string, number>();
  for (const t of installmentRows) {
    const row = { description: t.bankDescription ?? t.description, installmentSeq: t.installmentSeq, installmentCount: t.installmentCount };
    if (readInstallment(row) === null) continue;
    const month = monthStringFromDate(t.month);
    committed.set(month, (committed.get(month) ?? 0) + decimalToCents(String(t.amount)));
  }
  for (const [month, cents] of [...committed].sort()) add("Faturas", `Parcelas já comprometidas em ${label(month)}, todos os cartões`, cents);

  const spend = cardSpend(spendTxs, todayISO);
  if (spend.averageTxCount > 0) {
    const group = `Gasto à vista no cartão (média ${averageWindowLabel(spend)})`;
    add(group, "Total, média por mês", spend.averageCents);
    add(group, "Total, média por dia", spend.averagePerDayCents);
    add(group, `Total neste mês até hoje, dia ${spend.daysElapsed}`, spend.currentCents);
    if (budget) add(group, "Meta por dia (reserva do dia a dia)", budget.perDayCents);
    for (const g of spend.groups) {
      add(group, `Grupo ${g.label}, média por mês`, g.averageCents, g.averageCents > 0);
      add(group, `Grupo ${g.label}, neste mês até hoje`, g.currentCents);
    }
    const merchants = new Map<string, { cents: number; count: number }>();
    for (const t of spendTxs) {
      if (t.dateISO < spend.averageFromISO || t.dateISO > spend.averageToISO) continue;
      const m = merchants.get(t.description) ?? { cents: 0, count: 0 };
      merchants.set(t.description, { cents: m.cents + t.cents, count: m.count + 1 });
    }
    for (const [name, m] of [...merchants].sort((a, b) => b[1].cents - a[1].cents).slice(0, TOP_MERCHANTS)) {
      const group = "Maiores lojas no cartão, à vista";
      // Compra que não se repete não é gasto mensal: média dela sugeriria um corte que não existe.
      if (m.count >= REPEATED) {
        const monthly = Math.round((m.cents * 30) / AVERAGE_WINDOW_DAYS);
        add(group, `Loja ${name}, média por mês (${m.count} compras em ${AVERAGE_WINDOW_DAYS} dias)`, monthly, true);
      } else {
        add(group, `Loja ${name}, total em ${AVERAGE_WINDOW_DAYS} dias (${m.count === 1 ? "compra única" : `${m.count} compras`})`, m.cents);
      }
    }
  }

  for (const c of budgets) {
    add("Metas por categoria", `${c.budgetIsFloor ? "Mínimo" : "Máximo"} por mês em ${c.name}`, decimalToCents(String(c.budgetAmount)));
  }

  // Caixinha única = o total logo abaixo: o nome dela não acrescenta nada.
  for (const r of reserves) {
    if (reserves.length === 1 && r.goalCents === null) break;
    add("Caixinhas", `Caixinha ${r.name}, hoje`, r.amountCents);
    if (r.goalCents !== null) add("Caixinhas", `Meta da caixinha ${r.name}${r.goalMonth ? ` até ${label(r.goalMonth)}` : ""}`, r.goalCents);
  }
  add("Caixinhas", "Total das caixinhas, hoje", outlooks.startCents);
  add("Caixinhas", "Livre nas caixinhas, já descontados os meses no vermelho", freeReserveCents(outlooks.startCents, negativeMonths(forward)));
  facts.push(...curveFacts("plano", outlooks.plan));
  if (outlooks.trend) facts.push(...curveFacts("tendência", outlooks.trend.outlook));

  if (assets.length > 0) {
    const total = calcPortfolio(
      assets.map((a) => ({
        quantity: a.quantity,
        avgPriceCents: Number(a.avgPrice) * 100,
        lastPriceCents: a.lastPrice !== null ? Math.round(Number(a.lastPrice) * 100) : null,
      })),
    ).valueCents;
    add("Investimentos", "Total investido em ações, valor de hoje", total);
  }
  return numberFacts(facts);
}
