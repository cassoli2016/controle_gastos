import { SPEND_GROUPS, spendGroupOf, type SpendGroupId } from "@/lib/spend-groups";

/**
 * Gasto à vista no cartão por grupo, pela DATA DA COMPRA: o mês corrente até
 * hoje contra a média móvel dos últimos 90 dias.
 *
 * Por data da compra, e não por fatura, de propósito: a pergunta é "quanto
 * estou gastando agora?", e a fatura mistura o fim de um mês com o começo do
 * outro (o Nubank fecha dia 4).
 *
 * A média é a MESMA que a tendência das reservas projeta (lib/planning.ts).
 * Até a v1.50 eram duas: a tendência só contava faturas fechadas e pagas, e a
 * daqui, os três meses-calendário anteriores. As duas só mudavam uma vez por
 * mês, e a da tendência andava ~45 dias atrás (em 19/12/2026 cobria compras de
 * 05/09 a 04/12, com o rótulo "out/26, nov/26 e dez/26"). Parecia parada.
 *
 * A janela termina na última compra registrada (no máximo ontem): o extrato da
 * fatura aberta chega quando é importado, e dias ainda sem importação contariam
 * como dias sem gasto.
 *
 * Só entra o que `countsAsVariableSpend` aceita (à vista, positiva, sem linha
 * fixa no Mês).
 *
 * Puro — quem lê o banco é `getCardSpend` em lib/planning.ts.
 */
export type SpendTx = { dateISO: string; cents: number; description: string };

export type GroupSpend = {
  id: SpendGroupId;
  label: string;
  color: string;
  /** Mês corrente até hoje. */
  currentCents: number;
  /** Média da janela de 90 dias, em mês de 30 dias. */
  averageCents: number;
  /** Maiores estabelecimentos do mês corrente (ou da média, se o mês está vazio). */
  top: { name: string; cents: number }[];
};

export type CardSpend = {
  month: string;
  daysElapsed: number;
  currentCents: number;
  currentPerDayCents: number;
  /** Janela da média móvel, inclusive nas duas pontas ("YYYY-MM-DD"). */
  averageFromISO: string;
  averageToISO: string;
  /** Compras dentro da janela; 0 = não há o que medir. */
  averageTxCount: number;
  /** Média da janela em mês de 30 dias. */
  averageCents: number;
  averagePerDayCents: number;
  /** Data da compra mais recente registrada: o retrato vale até ela. */
  lastPurchaseISO: string | null;
  groups: GroupSpend[];
};

const TOP_N = 3;

/** Tamanho da janela da média móvel. 90 dias ≈ três faturas, sem depender delas. */
export const AVERAGE_WINDOW_DAYS = 90;

function addDaysISO(iso: string, days: number): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function ddmm(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
}

/** "dos últimos 90 dias, de 23/08 a 20/11" — completa "média …". */
export function averageWindowLabel(spend: Pick<CardSpend, "averageFromISO" | "averageToISO">): string {
  return `dos últimos ${AVERAGE_WINDOW_DAYS} dias, de ${ddmm(spend.averageFromISO)} a ${ddmm(spend.averageToISO)}`;
}

function topMerchants(txs: SpendTx[]): { name: string; cents: number }[] {
  const by = new Map<string, number>();
  for (const t of txs) by.set(t.description, (by.get(t.description) ?? 0) + t.cents);
  return [...by]
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_N)
    .map(([name, cents]) => ({ name, cents }));
}

export function cardSpend(txs: SpendTx[], todayISO: string): CardSpend {
  const month = todayISO.slice(0, 7);
  const daysElapsed = Number(todayISO.slice(8, 10));
  const yesterday = addDaysISO(todayISO, -1);
  const dates = txs.map((t) => t.dateISO).filter((d) => d <= todayISO).sort();
  const lastPurchaseISO = dates.length > 0 ? dates[dates.length - 1] : null;
  // Termina na última compra registrada, nunca depois de ontem: hoje ainda não acabou.
  const averageToISO = lastPurchaseISO !== null && lastPurchaseISO < yesterday ? lastPurchaseISO : yesterday;
  const averageFromISO = addDaysISO(averageToISO, -(AVERAGE_WINDOW_DAYS - 1));
  const perMonth = (cents: number) => Math.round((cents * 30) / AVERAGE_WINDOW_DAYS);

  const current = txs.filter((t) => t.dateISO.slice(0, 7) === month && t.dateISO <= todayISO);
  const previous = txs.filter((t) => t.dateISO >= averageFromISO && t.dateISO <= averageToISO);
  const sum = (l: SpendTx[]) => l.reduce((a, t) => a + t.cents, 0);

  const groups = SPEND_GROUPS.map((g) => {
    const cur = current.filter((t) => spendGroupOf(t.description) === g.id);
    const prev = previous.filter((t) => spendGroupOf(t.description) === g.id);
    return {
      id: g.id,
      label: g.label,
      color: g.color,
      currentCents: sum(cur),
      averageCents: perMonth(sum(prev)),
      top: topMerchants(cur.length > 0 ? cur : prev),
    };
  })
    .filter((g) => g.currentCents > 0 || g.averageCents > 0)
    .sort((a, b) => b.currentCents - a.currentCents || b.averageCents - a.averageCents);

  const currentCents = sum(current);
  const previousCents = sum(previous);
  return {
    month,
    daysElapsed,
    currentCents,
    currentPerDayCents: daysElapsed > 0 ? Math.round(currentCents / daysElapsed) : 0,
    averageFromISO,
    averageToISO,
    averageTxCount: previous.length,
    averageCents: perMonth(previousCents),
    averagePerDayCents: Math.round(previousCents / AVERAGE_WINDOW_DAYS),
    lastPurchaseISO,
    groups,
  };
}
