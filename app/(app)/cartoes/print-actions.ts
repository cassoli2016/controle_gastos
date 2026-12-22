"use server";
import { z } from "zod";
import { guardAction } from "@/lib/action-guard";
import { addPurchaseToCard, addRefundToCard, type CardRef } from "@/lib/card-entry";
import { formatCompetencia, monthToDate, sanitizeMonth } from "@/lib/dates";
import { resolveDefaultMonth } from "@/lib/default-month";
import { todayISOInSaoPaulo } from "@/lib/fatura";
import { toAppRow } from "@/lib/fatura-match";
import { installmentMonths } from "@/lib/installments";
import { prisma } from "@/lib/prisma";
import { MAX_PRINT_BYTES, MAX_PRINT_IMAGES } from "@/lib/print-limits";
import { buildPrintRows, isRealDate, type ExistingRow, type PrintRow } from "@/lib/print-review";
import { readCardPrints, sniffImageType, type PrintImage } from "@/lib/print-vision";
import { revalidateFinance } from "@/lib/revalidate";

export type ReadPrintsResult = {
  error?: string;
  rows?: PrintRow[];
  ignoredPayments?: number;
  /** Contexto para a tela recalcular a fatura quando a data é corrigida. */
  todayISO?: string;
  fallbackMonth?: string;
};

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

  // Só o que pode ser a mesma compra: a partir de 3 faturas antes do mês
  // corrente. Parcela é comparada por n/N, então os meses futuros também entram.
  const from = monthToDate(todayISO.slice(0, 7));
  from.setUTCMonth(from.getUTCMonth() - 3);
  const txs = await prisma.cardTransaction.findMany({
    where: { cardId: card.id, prepayment: false, month: { gte: from } },
    orderBy: [{ month: "asc" }, { createdAt: "asc" }],
  });
  const existing: ExistingRow[] = txs.map((t) => {
    const { description, cents, installment } = toAppRow(t);
    return { description, cents, installment, dateISO: t.purchaseDate?.toISOString().slice(0, 10) ?? null };
  });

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
  const months = [...new Set(rows.flatMap((r) => installmentMonths(r.month, r.count - r.seq + 1)))];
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
      if (r.kind === "refund") {
        await addRefundToCard(card, r.dateISO, r.cents, r.description, { month: r.month, bankDescription });
      } else {
        await addPurchaseToCard(card, r.month, r.cents, r.count, {
          description: r.description,
          dateISO: r.dateISO,
          bankDescription,
          startSeq: r.seq,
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
