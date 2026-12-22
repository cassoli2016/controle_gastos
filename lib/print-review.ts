/**
 * Conferência das compras lidas de prints (pelo Claude) ou do extrato em aberto
 * em PDF (pelo parser do banco).
 *
 * Puro, sem prisma: decide a fatura de cada compra, o que já está no app e o
 * que precisa do olho do usuário. A regra geral é nunca adivinhar — na dúvida a
 * linha aparece DESMARCADA e com o motivo, e quem marca é a pessoa.
 */
import { monthToDate, monthStringFromDate, shortCompetencia } from "@/lib/dates";
import { descriptionsMatch } from "@/lib/description-match";
import { cardTargetMonth } from "@/lib/fatura";
import { CENTS_TOLERANCE } from "@/lib/fatura-core";
import { canonicalFaturaDescription } from "@/lib/fatura-match";
import { formatCents, parseBRLToCents } from "@/lib/money";

export const ALREADY_LAUNCHED = "Já lançada.";

/** Uma linha como o modelo transcreveu, ainda sem nenhuma interpretação. */
export type RawPrintLine = {
  /** Índice da imagem de onde a linha saiu. */
  image: number;
  dateISO: string | null;
  description: string;
  /** Valor como está escrito ("1.234,56"): o modelo transcreve, o código converte. */
  amountText: string;
  /** Em parcelado, o valor escrito é o da parcela ou o da compra inteira? */
  amountIs: "installment" | "total" | "unclear";
  kind: "purchase" | "refund" | "payment";
  installment: { seq: number; count: number } | null;
  /** Motivo da dúvida de leitura, quando houver. */
  doubt: string | null;
};

export type ExistingRow = {
  id: string;
  /** Fatura em que está hoje no app (YYYY-MM). */
  month: string;
  description: string;
  /** Negativo = estorno. */
  cents: number;
  dateISO: string | null;
  installment: { seq: number; count: number } | null;
};

export type PrintRow = {
  dateISO: string | null;
  description: string;
  /** Como o banco escreveu; `description` é a parte que o usuário pode renomear. */
  bankDescription: string;
  /** Sempre positivo e POR PARCELA; `kind` diz se soma ou abate. */
  cents: number;
  kind: "purchase" | "refund";
  seq: number;
  count: number;
  /** Fatura de destino (YYYY-MM). */
  month: string;
  selected: boolean;
  /** Por que veio desmarcada, ou o que conferir. */
  notes: string[];
  /** Lança também as parcelas seguintes? Falso quando outra linha do plano já as cobre. */
  withTail: boolean;
  /** Parcela adiantada pelo banco: já existe no app em outra fatura e só muda de mês. */
  move: { id: string; fromMonth: string } | null;
};

export type PrintCard = { closingDay: number | null; dueDay: number | null };

function shiftMonth(month: string, delta: number): string {
  const d = monthToDate(month);
  d.setUTCMonth(d.getUTCMonth() + delta);
  return monthStringFromDate(d);
}

/** Data real no formato YYYY-MM-DD ("2026-02-31" não passa). */
export function isRealDate(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

/**
 * Fatura de destino de uma linha do print.
 *
 * Da 2ª parcela em diante a data é ambígua: há banco que mostra o dia da COMPRA
 * original e banco que mostra o dia em que a parcela entrou no ciclo. Se a data
 * já cai na fatura aberta, é ela. Se cai antes, conta as parcelas a partir da
 * compra, sem nunca passar da fatura aberta: o app do banco lista o que já foi
 * cobrado, não o futuro.
 */
export function printTargetMonth(
  card: PrintCard,
  dateISO: string | null,
  seq: number,
  todayISO: string,
  fallbackMonth: string,
): string {
  const open = cardTargetMonth(card, todayISO, fallbackMonth);
  if (dateISO === null) return open;
  const byDate = cardTargetMonth(card, dateISO, fallbackMonth);
  if (seq <= 1 || byDate >= open) return byDate;
  const shifted = shiftMonth(byDate, seq - 1);
  return shifted < open ? shifted : open;
}

const MARKER_RE = /(?: - parcela \d+\/\d+|\s*\(\d{2}\/\d{2}\)|\s\d{1,2}\/\d{1,2})$/;

/** Nome do estabelecimento, sem marcador de parcela, comparável entre os dois lados. */
function baseName(description: string): string {
  return canonicalFaturaDescription(description).replace(MARKER_RE, "").trim();
}

function daysApart(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

function readCents(text: string): number {
  try {
    return Math.abs(parseBRLToCents(text.replace(/[−–-]/g, "")));
  } catch {
    return 0;
  }
}

/** Quanto a linha do app se parece com a lida. 2 = é ela; 1 = parecida; 0 = outra. */
function likeness(row: PrintRow, app: ExistingRow): 0 | 1 | 2 {
  const signed = row.kind === "refund" ? -row.cents : row.cents;
  const sameName = descriptionsMatch(baseName(row.bankDescription), baseName(app.description));

  if (row.count > 1) {
    // A data não entra: ela muda de sentido entre bancos. Plano, parcela e valor bastam.
    if (app.installment?.seq !== row.seq || app.installment.count !== row.count) return 0;
    if (Math.abs(app.cents - signed) > CENTS_TOLERANCE) return 0;
    return sameName ? 2 : 1;
  }

  if (app.installment || app.cents !== signed) return 0;
  const days = row.dateISO && app.dateISO ? daysApart(row.dateISO, app.dateISO) : null;
  if (sameName && days === 0) return 2;
  // Mesmo nome e valor com data vizinha ou ausente, ou mesmo dia e valor com
  // outro nome ("mercado 250" do bot contra o nome do banco).
  if (sameName && (days === null || days <= 2)) return 1;
  return days === 0 ? 1 : 0;
}

function shortDate(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
}

export function buildPrintRows(opts: {
  lines: RawPrintLine[];
  existing: ExistingRow[];
  card: PrintCard;
  todayISO: string;
  /** Usado só quando o cartão não tem dia de fechamento. */
  fallbackMonth: string;
  /**
   * Fatura do documento, quando ele é de UMA fatura (extrato em PDF): manda em
   * todas as linhas, no lugar da data de cada uma.
   */
  statementMonth?: string;
}): {
  rows: PrintRow[];
  ignoredPayments: number;
  /** Só com `statementMonth`: o que o app tem nesta fatura e o documento não mostra. */
  notShown: ExistingRow[];
} {
  const { lines, existing, card, todayISO, fallbackMonth, statementMonth } = opts;
  const openMonth = cardTargetMonth(card, todayISO, fallbackMonth);
  const charges = lines.filter((l) => l.kind !== "payment");

  const entries = charges.map((line) => {
    const notes: string[] = [];
    const description = line.description.trim().slice(0, 120);
    if (!description) notes.push("Nome ilegível.");

    let dateISO = line.dateISO && isRealDate(line.dateISO) ? line.dateISO : null;
    if (dateISO === null) notes.push("Data ilegível.");
    else if (dateISO > todayISO) {
      notes.push(`A data lida (${shortDate(dateISO)}) está no futuro.`);
      dateISO = null;
    }

    // Estorno não abre plano: abate de uma vez.
    let installment = line.kind === "purchase" ? line.installment : null;
    if (installment && (installment.seq < 1 || installment.count > 120 || installment.seq > installment.count)) {
      notes.push(`Parcela lida como ${installment.seq}/${installment.count}.`);
      installment = null;
    }
    const seq = installment?.seq ?? 1;
    const count = installment?.count ?? 1;

    let cents = readCents(line.amountText);
    if (cents === 0) notes.push("Valor ilegível.");
    else if (count > 1 && line.amountIs === "total") cents = Math.round(cents / count);
    else if (count > 1 && line.amountIs === "unclear") notes.push("Confira se o valor é o da parcela ou o total.");

    if (line.doubt?.trim()) notes.push(line.doubt.trim().slice(0, 160));

    const month = statementMonth ?? printTargetMonth(card, dateISO, seq, todayISO, fallbackMonth);
    if (!statementMonth && month < openMonth) notes.push("Cai em uma fatura que já fechou.");

    const row: PrintRow = {
      dateISO,
      description,
      bankDescription: description,
      cents,
      kind: line.kind === "refund" ? "refund" : "purchase",
      seq,
      count,
      month,
      selected: notes.length === 0,
      notes,
      withTail: true,
      move: null,
    };
    return { row, image: line.image, settled: false };
  });

  // Prints sobrepostos: a mesma compra aparece no fim de um e no começo do
  // outro. Dentro de UM print, linhas iguais são compras diferentes; então vale
  // a maior contagem encontrada num print só, e o excedente é repetição.
  const groups = new Map<string, typeof entries>();
  for (const e of entries) {
    const k = [e.row.dateISO, baseName(e.row.bankDescription), e.row.cents, e.row.kind, e.row.seq, e.row.count].join("|");
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  for (const group of groups.values()) {
    const perImage = new Map<number, number>();
    for (const e of group) perImage.set(e.image, (perImage.get(e.image) ?? 0) + 1);
    for (const e of group.slice(Math.max(...perImage.values()))) {
      e.settled = true;
      e.row.selected = false;
      e.row.notes.unshift("Repetida em outro print.");
    }
  }

  // Cada linha do app explica UMA do print. O casamento certo consome primeiro,
  // para o parecido nunca roubar a linha de quem casou de verdade.
  //
  // Parcela é procurada primeiro na própria fatura. Em outra, mesmo nº, valor e
  // loja podem ser OUTRA compra (toda compra da Amazon tem o mesmo nome), então
  // nunca passa de "parecida".
  const pool = existing.map((app) => ({ app, taken: false }));
  const elsewhere = (row: PrintRow, app: ExistingRow) => row.count > 1 && app.month !== row.month;
  if (statementMonth) {
    // O exato na própria fatura primeiro; só o que sobrar pode ter sido adiantado.
    const sameMonth = pool.filter((p) => p.app.month === statementMonth);
    const pending = entries.filter((e) => {
      const hit = e.row.count > 1 && sameMonth.find((p) => !p.taken && likeness(e.row, p.app) === 2);
      if (!hit) return true;
      hit.taken = true;
      e.settled = true;
      e.row.selected = false;
      e.row.notes = [ALREADY_LAUNCHED];
      return false;
    });
    for (const e of pending) {
      const { row } = e;
      if (row.count === 1) continue;
      const hit = pool.find(
        (p) =>
          !p.taken && p.app.month > statementMonth && p.app.dateISO !== null &&
          p.app.dateISO === row.dateISO && likeness(row, p.app) === 2,
      );
      if (!hit) continue;
      hit.taken = true;
      e.settled = true;
      row.move = { id: hit.app.id, fromMonth: hit.app.month };
    }
  }
  for (const level of [2, 1] as const) {
    for (const e of entries) {
      if (e.settled || e.row.cents === 0) continue;
      const hit = pool.find((p) => {
        if (p.taken) return false;
        const like = likeness(e.row, p.app);
        if (!elsewhere(e.row, p.app)) return like === level;
        // Com a fatura certa (documento), a mesma parcela em mês PASSADO é outra compra.
        return like === 2 && level === 1 && (!statementMonth || p.app.month > statementMonth);
      });
      if (!hit) continue;
      hit.taken = true;
      e.settled = true;
      e.row.selected = false;
      const when = hit.app.dateISO ? ` de ${shortDate(hit.app.dateISO)}` : "";
      e.row.notes.unshift(
        level === 2
          ? ALREADY_LAUNCHED
          : `Parecida com “${hit.app.description}”${when}, ${formatCents(hit.app.cents)}, que já está no app` +
            (elsewhere(e.row, hit.app) ? `, na fatura de ${shortCompetencia(monthToDate(hit.app.month))}.` : "."),
      );
    }
  }

  // Quitação adiantada: várias parcelas do MESMO plano no documento. Só a última
  // puxa as seguintes; senão cada uma criaria a própria cauda.
  for (const { row } of entries) {
    if (row.count === 1) continue;
    row.withTail = !entries.some(
      ({ row: o }) =>
        o !== row && o.kind === row.kind && o.count === row.count && o.seq > row.seq && o.dateISO === row.dateISO &&
        o.dateISO !== null && Math.abs(o.cents - row.cents) <= CENTS_TOLERANCE &&
        baseName(o.bankDescription) === baseName(row.bankDescription),
    );
  }

  return {
    rows: entries.map((e) => e.row),
    ignoredPayments: lines.length - charges.length,
    notShown: statementMonth ? pool.filter((p) => !p.taken && p.app.month === statementMonth).map((p) => p.app) : [],
  };
}
