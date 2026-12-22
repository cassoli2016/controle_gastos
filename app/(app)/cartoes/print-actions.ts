"use server";
import { z } from "zod";
import { guardAction } from "@/lib/action-guard";
import { addPurchaseToCard, addRefundToCard, updateCardTransaction, type CardRef } from "@/lib/card-entry";
import { isBradescoExtrato } from "@/lib/bradesco-extrato";
import { formatCompetencia, monthStringFromDate, monthToDate, sanitizeMonth } from "@/lib/dates";
import { resolveDefaultMonth } from "@/lib/default-month";
import { cardTargetMonth, todayISOInSaoPaulo } from "@/lib/fatura";
import type { FaturaLine } from "@/lib/fatura-core";
import { toAppRow } from "@/lib/fatura-match";
import { parseExtrato } from "@/lib/fatura-parse";
import { installmentMonths } from "@/lib/installments";
import { prisma } from "@/lib/prisma";
import { MAX_PRINT_BYTES, MAX_PRINT_IMAGES } from "@/lib/print-limits";
import { buildPrintRows, isRealDate, type ExistingRow, type PrintRow, type RawPrintLine } from "@/lib/print-review";
import { readCardPrints, sniffImageType, type PrintImage } from "@/lib/print-vision";
import { revalidateFinance } from "@/lib/revalidate";

export type ReadPrintsResult = {
  error?: string;
  rows?: PrintRow[];
  ignoredPayments?: number;
  /** Contexto para a tela recalcular a fatura quando a data é corrigida. */
  todayISO?: string;
  fallbackMonth?: string;
  /** Só no extrato em PDF, que é de uma fatura só. */
  statement?: {
    month: string;
    totalCents: number;
    /** O que o app tem nesta fatura e o extrato não mostra. */
    notShown: { description: string; cents: number; installment: { seq: number; count: number } | null }[];
    warnings: string[];
  };
};

/** Linha do parser do banco → a mesma entrada da leitura de print. */
function toRawLine(l: FaturaLine): RawPrintLine {
  return {
    image: 1,
    dateISO: l.dateISO,
    description: l.description,
    amountText: (Math.abs(l.cents) / 100).toFixed(2).replace(".", ","),
    amountIs: "installment",
    kind: l.kind,
    installment: l.installment,
    doubt: null,
  };
}

/** Compras do cartão que podem ser a mesma do documento: 3 faturas atrás em diante. */
async function loadExisting(cardId: string, todayISO: string): Promise<ExistingRow[]> {
  const from = monthToDate(todayISO.slice(0, 7));
  from.setUTCMonth(from.getUTCMonth() - 3);
  const txs = await prisma.cardTransaction.findMany({
    where: { cardId, prepayment: false, month: { gte: from } },
    orderBy: [{ month: "asc" }, { createdAt: "asc" }],
  });
  return txs.map((t) => ({
    ...toAppRow(t),
    month: monthStringFromDate(t.month),
    dateISO: t.purchaseDate?.toISOString().slice(0, 10) ?? null,
  }));
}

/**
 * Lê o EXTRATO EM ABERTO do Bradesco (PDF) para conferência — sem IA: o texto do
 * PDF é exato. Serve ao app do banco que bloqueia print de tela.
 */
export const readStatementPdf = guardAction(async function readStatementPdf(formData: FormData): Promise<ReadPrintsResult> {
  const cardId = formData.get("cardId");
  const card = typeof cardId === "string" ? await prisma.creditCard.findUnique({ where: { id: cardId } }) : null;
  if (!card) return { error: "Cartão não encontrado." };
  const file = formData.get("pdf");
  if (!(file instanceof File) || file.size === 0) return { error: "Selecione o PDF do extrato." };
  if (file.size > MAX_PRINT_BYTES) return { error: "PDF grande demais. Baixe o extrato direto do app do banco." };

  let text: string;
  try {
    const { extractText, getDocumentProxy } = await import("unpdf");
    text = (await extractText(await getDocumentProxy(new Uint8Array(await file.arrayBuffer())), { mergePages: true })).text;
  } catch {
    return { error: "Não consegui ler o PDF (arquivo corrompido ou protegido)." };
  }
  if (!isBradescoExtrato(text)) {
    return {
      error: "Aqui entra o extrato em aberto do app do Bradesco. Para fatura fechada, use Importar fatura no cartão.",
    };
  }
  const extrato = parseExtrato(text);
  if ("error" in extrato) return { error: extrato.error };

  // Cartão trocado lançaria a fatura inteira no lugar errado. Só barra quando dá
  // para saber: há um cartão com o nome do banco e não é o escolhido.
  if (!/bradesco/i.test(card.name)) {
    const right = await prisma.creditCard.findFirst({
      where: { active: true, name: { contains: "bradesco", mode: "insensitive" } },
    });
    if (right) return { error: `Este extrato é do Bradesco. Escolha o cartão ${right.name}.` };
  }

  const todayISO = todayISOInSaoPaulo();
  const [existing, fallbackMonth] = await Promise.all([loadExisting(card.id, todayISO), resolveDefaultMonth()]);
  const month = cardTargetMonth(card, extrato.generatedISO, fallbackMonth);
  const { rows, ignoredPayments, notShown } = buildPrintRows({
    lines: extrato.lines.map(toRawLine),
    existing,
    card,
    todayISO,
    fallbackMonth,
    statementMonth: month,
  });
  return {
    rows,
    ignoredPayments,
    todayISO,
    fallbackMonth,
    statement: {
      month,
      totalCents: extrato.statementTotalCents,
      notShown: notShown.map(({ description, cents, installment }) => ({ description, cents, installment })),
      warnings: extrato.warnings,
    },
  };
});

/** Lê os prints e devolve a lista para conferência — nada é gravado, nem o print. */
export const readPrints = guardAction(async function readPrints(formData: FormData): Promise<ReadPrintsResult> {
  const cardId = formData.get("cardId");
  const card = typeof cardId === "string" ? await prisma.creditCard.findUnique({ where: { id: cardId } }) : null;
  if (!card) return { error: "Cartão não encontrado." };

  const files = formData.getAll("prints").filter((f): f is File => f instanceof File && f.size > 0);
  if (files.length === 0) return { error: "Selecione ao menos um print." };
  if (files.length > MAX_PRINT_IMAGES || files.reduce((a, f) => a + f.size, 0) > MAX_PRINT_BYTES) {
    return { error: "São muitos prints de uma vez. Envie em partes." };
  }
  const images: PrintImage[] = [];
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const mediaType = sniffImageType(bytes);
    if (!mediaType) return { error: "Envie os prints como imagem (PNG, JPEG ou WebP)." };
    images.push({ mediaType, base64: Buffer.from(bytes).toString("base64") });
  }

  const todayISO = todayISOInSaoPaulo();
  const [read, fallbackMonth] = await Promise.all([readCardPrints(images, todayISO), resolveDefaultMonth()]);
  if ("error" in read) return { error: read.error };

  const existing = await loadExisting(card.id, todayISO);
  const { rows, ignoredPayments } = buildPrintRows({ lines: read.lines, existing, card, todayISO, fallbackMonth });
  if (rows.length === 0) return { error: "Não encontrei compras nesses prints." };
  return { rows, ignoredPayments, todayISO, fallbackMonth };
});

const applySchema = z.object({
  cardId: z.string().min(1),
  rows: z
    .array(
      z
        .object({
          description: z.string().trim().min(1, "Preencha o nome de todas as compras marcadas.").max(120),
          bankDescription: z.string().trim().max(120),
          dateISO: z.string().refine(isRealDate, "Preencha a data de todas as compras marcadas."),
          cents: z.number().int().positive("Preencha o valor de todas as compras marcadas.").max(100_000_000),
          kind: z.enum(["purchase", "refund"]),
          seq: z.number().int().min(1),
          count: z.number().int().min(1).max(120),
          month: z.string().refine((m) => sanitizeMonth(m) !== null, "Fatura inválida."),
          withTail: z.boolean(),
          /** Parcela adiantada: muda de fatura em vez de entrar de novo. */
          moveId: z.string().min(1).nullable(),
        })
        .refine((r) => r.seq <= r.count, "Há parcela maior que o total de parcelas."),
    )
    .min(1, "Marque ao menos uma compra.")
    .max(300),
});

export type ApplyPrintsResult = {
  error?: string;
  /** Quantas linhas, na ordem enviada, foram gravadas. */
  saved?: number;
};

/** Grava as linhas confirmadas, pelo mesmo caminho das compras do bot. */
export const applyPrints = guardAction(async function applyPrints(payload: unknown): Promise<ApplyPrintsResult> {
  const parsed = applySchema.safeParse(payload);
  if (!parsed.success) return { error: parsed.error.issues[0].message };
  const { cardId, rows } = parsed.data;
  const row = await prisma.creditCard.findUnique({ where: { id: cardId } });
  if (!row) return { error: "Cartão não encontrado." };
  const card: CardRef = { id: row.id, name: row.name, closingDay: row.closingDay, dueDay: row.dueDay };

  // Fatura paga é histórico: somar nela mudaria o previsto sem mudar o pago.
  // Confere antes de gravar qualquer linha.
  const moveIds = rows.flatMap((r) => (r.moveId ? [r.moveId] : []));
  const moving = new Map(
    (await prisma.cardTransaction.findMany({ where: { id: { in: moveIds }, cardId, prepayment: false } })).map((t) => [t.id, t]),
  );
  if (moving.size !== moveIds.length) return { error: "O extrato do cartão mudou desde a leitura. Leia o arquivo de novo." };
  const months = [
    ...new Set([
      ...rows.flatMap((r) => (r.moveId || !r.withTail ? [r.month] : installmentMonths(r.month, r.count - r.seq + 1))),
      ...[...moving.values()].map((t) => monthStringFromDate(t.month)),
    ]),
  ];
  const paid = await prisma.monthlyEntry.findFirst({
    where: { cardId, description: card.name, paid: true, month: { in: months.map(monthToDate) } },
    orderBy: { month: "asc" },
  });
  if (paid) {
    return {
      error: `A fatura de ${formatCompetencia(paid.month)} já está paga. Mude a fatura dessas compras ou desmarque-as.`,
    };
  }

  // Em sequência: cada linha soma no mesmo consolidado. Se uma falhar, a tela
  // fica sabendo o que já entrou e não reenvia.
  let saved = 0;
  try {
    for (const r of rows) {
      const bankDescription = r.bankDescription || r.description;
      const moved = r.moveId ? moving.get(r.moveId) : undefined;
      if (moved) {
        // O nome fica como está no app: pode ser apelido.
        const res = await updateCardTransaction({
          txId: moved.id,
          description: moved.description,
          amountCents: r.cents,
          monthISO: r.month,
        });
        if (!res.ok) throw new Error(res.error);
      } else if (r.kind === "refund") {
        await addRefundToCard(card, r.dateISO, r.cents, r.description, { month: r.month, bankDescription });
      } else {
        await addPurchaseToCard(card, r.month, r.cents, r.count, {
          description: r.description,
          dateISO: r.dateISO,
          bankDescription,
          startSeq: r.seq,
          withTail: r.withTail,
        });
      }
      saved++;
    }
  } catch (err) {
    console.error("[applyPrints]", err);
  }
  revalidateFinance();
  if (saved < rows.length) {
    return {
      saved,
      error: `Só ${saved} de ${rows.length} compras entraram. Confira “${rows[saved].description}” no extrato antes de tentar de novo.`,
    };
  }
  return { saved };
});
