"use client";
import { useState, useTransition, type ClipboardEvent } from "react";
import { toast } from "sonner";
import { ImageUp, Pencil } from "lucide-react";
import { applyPrints, readPrints, readStatementPdf, type ReadPrintsResult } from "./print-actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { digitsToCents } from "@/lib/currency-mask";
import { monthToDate, monthStringFromDate, shortCompetencia } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { preparePrint } from "@/lib/print-image";
import { MAX_PRINT_BYTES, MAX_PRINT_IMAGES } from "@/lib/print-limits";
import { ALREADY_LAUNCHED, printTargetMonth, type PrintRow } from "@/lib/print-review";
import { cn } from "@/lib/utils";

type CardOption = { id: string; name: string; closingDay: number | null; dueDay: number | null };
type Row = PrintRow & { id: number; editing: boolean };
type Review = {
  rows: Row[];
  ignoredPayments: number;
  todayISO: string;
  fallbackMonth: string;
  statement: ReadPrintsResult["statement"];
};

const isPdf = (f: File) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);

const monthLabel = (month: string) => shortCompetencia(monthToDate(month));

/** Faturas oferecidas na correção: em volta da que a linha já tem. */
function monthOptions(month: string): string[] {
  return [-2, -1, 0, 1, 2].map((delta) => {
    const d = monthToDate(month);
    d.setUTCMonth(d.getUTCMonth() + delta);
    return monthStringFromDate(d);
  });
}

/**
 * Lançar por print ou PDF: escolhe o cartão, envia, confere a lista e lança.
 * Print é lido pelo Claude; o extrato em aberto do Bradesco (PDF), pelo próprio app.
 * Fechar o diálogo NÃO descarta a leitura — ela custou uma chamada paga.
 */
export function PrintDialog({
  cards,
  defaultCardId,
  printsEnabled,
}: {
  cards: CardOption[];
  defaultCardId: string;
  /** Sem a chave da API do Claude, só o PDF funciona. */
  printsEnabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [cardId, setCardId] = useState(defaultCardId);
  const [files, setFiles] = useState<File[]>([]);
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const card = cards.find((c) => c.id === cardId) ?? cards[0];
  const chosen = review?.rows.filter((r) => r.selected) ?? [];
  // No extrato inteiro (dezenas de linhas), o que já está certo só atrapalha.
  const visible = review?.rows.filter((r) => !review.statement || r.notes[0] !== ALREADY_LAUNCHED) ?? [];
  const totalCents = chosen.reduce((a, r) => a + (r.kind === "refund" ? -r.cents : r.cents), 0);

  const addFiles = (list: Iterable<File>) => {
    const all = [...list];
    const pdf = all.find(isPdf);
    if (pdf) {
      // Um extrato por vez: ele já é a fatura inteira.
      setError(null);
      setFiles([pdf]);
      return;
    }
    const images = printsEnabled ? all.filter((f) => f.type.startsWith("image/")) : [];
    if (images.length > 0) {
      setError(null);
      setFiles((prev) => [...prev.filter((f) => !isPdf(f)), ...images]);
    } else if (all.length > 0) {
      setError(printsEnabled ? "Envie imagens ou o PDF do extrato." : "Envie o PDF do extrato.");
    }
  };
  const onPaste = (e: ClipboardEvent) => {
    if (review === null && !pending) addFiles(e.clipboardData.files);
  };

  const read = () =>
    startTransition(async () => {
      setError(null);
      const formData = new FormData();
      formData.set("cardId", card.id);
      const pdf = files.find(isPdf);
      if (pdf) formData.set("pdf", pdf);
      else try {
        const tiles = (await Promise.all(files.map(preparePrint))).flat();
        if (tiles.length > MAX_PRINT_IMAGES || tiles.reduce((a, t) => a + t.size, 0) > MAX_PRINT_BYTES) {
          setError("São muitos prints de uma vez. Envie em partes.");
          return;
        }
        tiles.forEach((t, i) => formData.append("prints", t, `print-${i + 1}.jpg`));
      } catch {
        setError("Não consegui abrir uma das imagens. Envie os prints em PNG ou JPEG.");
        return;
      }
      try {
        const r = await (pdf ? readStatementPdf(formData) : readPrints(formData));
        if (!("rows" in r) || !r.rows) {
          setError(r.error ?? "Não consegui ler os prints. Tente de novo.");
          return;
        }
        setReview({
          rows: r.rows.map((row, id) => ({
            ...row,
            id,
            // Falta um dado obrigatório: já abre para preencher.
            editing: row.cents === 0 || row.dateISO === null || row.description === "",
          })),
          ignoredPayments: r.ignoredPayments ?? 0,
          todayISO: r.todayISO ?? "",
          fallbackMonth: r.fallbackMonth ?? "",
          statement: r.statement,
        });
      } catch {
        setError("A leitura não terminou. Confira a conexão e tente de novo.");
      }
    });

  const reset = () => {
    setReview(null);
    setFiles([]);
    setError(null);
  };

  const apply = () =>
    startTransition(async () => {
      setError(null);
      try {
        const r = await applyPrints({
          cardId: card.id,
          rows: chosen.map(({ description, bankDescription, dateISO, cents, kind, seq, count, month, withTail, move }) => ({
            description,
            bankDescription,
            dateISO: dateISO ?? "",
            cents,
            kind,
            seq,
            count,
            month,
            withTail,
            moveId: move?.id ?? null,
          })),
        });
        const saved = "saved" in r ? (r.saved ?? 0) : 0;
        if (r.error) {
          // O que entrou sai da lista: tentar de novo não pode duplicar.
          const done = new Set(chosen.slice(0, saved).map((c) => c.id));
          setReview((p) => p && { ...p, rows: p.rows.filter((row) => !done.has(row.id)) });
          setError(r.error);
          return;
        }
        toast.success(saved === 1 ? "1 compra lançada." : `${saved} compras lançadas.`);
        setOpen(false);
        reset();
      } catch {
        // Sem resposta não dá para saber se gravou.
        setError("A conexão caiu durante o lançamento. Confira o extrato do cartão antes de tentar de novo.");
      }
    });

  const patch = (id: number, change: Partial<Row>) =>
    setReview((p) => p && { ...p, rows: p.rows.map((r) => (r.id === id ? { ...r, ...change } : r)) });

  /** Data ou parcela corrigida muda a fatura de destino. */
  const patchTarget = (row: Row, change: Partial<Pick<Row, "dateISO" | "seq" | "count">>) => {
    if (!review) return;
    const next = { ...row, ...change };
    patch(row.id, {
      ...change,
      // No extrato em PDF a fatura é a do documento, qualquer que seja a data.
      month: review.statement
        ? row.month
        : printTargetMonth(card, next.dateISO, next.seq, review.todayISO, review.fallbackMonth),
    });
  };

  return (
    <Dialog open={open} onOpenChange={(o) => (o || !pending) && setOpen(o)}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline">
          <ImageUp className="size-4" />
          {printsEnabled ? "Lançar por print ou PDF" : "Lançar por PDF"}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl" onPaste={onPaste}>
        <DialogHeader>
          <DialogTitle>{printsEnabled ? "Lançar por print ou PDF" : "Lançar por PDF"}{review && ` · ${card.name}`}</DialogTitle>
          <DialogDescription>
            {review === null
              ? "Envie a lista de compras do app do banco. Você confere, e só então as compras são lançadas."
              : "Confira antes de lançar. Só entram as compras marcadas."}
          </DialogDescription>
        </DialogHeader>

        {review === null ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="print-card">Cartão</Label>
              <Select value={card.id} onValueChange={setCardId} disabled={pending}>
                <SelectTrigger id="print-card" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {cards.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="print-files">{printsEnabled ? "Prints ou PDF" : "PDF"}</Label>
              <Input
                id="print-files"
                type="file"
                accept={printsEnabled ? "image/*,application/pdf" : "application/pdf"}
                multiple
                disabled={pending}
                onChange={(e) => {
                  addFiles(e.target.files ?? []);
                  // Limpa o campo para dar para escolher mais, inclusive o mesmo arquivo.
                  e.target.value = "";
                }}
              />
              <p className="text-xs text-muted-foreground">
                PDF: o extrato em aberto do app do Bradesco, lido aqui mesmo.
                {printsEnabled &&
                  " Prints: de qualquer banco, e dá para colar com Ctrl+V. As imagens são enviadas à Anthropic para leitura e não ficam salvas no app."}
              </p>
            </div>
            {files.length > 0 && (
              <div className="flex items-center justify-between gap-2 rounded-md border px-3 py-1.5 text-sm">
                <span className="min-w-0 truncate">{isPdf(files[0]) ? files[0].name : files.length === 1 ? "1 print pronto" : `${files.length} prints prontos`}</span>
                <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => setFiles([])}>
                  Limpar
                </Button>
              </div>
            )}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" disabled={pending || files.length === 0} onClick={read}>
                {pending ? "Lendo…" : files.some(isPdf) ? "Ler PDF" : "Ler prints"}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-3">
            {review.statement && (
              <p className="text-sm">
                Extrato de {monthLabel(review.statement.month)}:{" "}
                <strong className="tabular-nums">{formatCents(review.statement.totalCents)}</strong>
                <span className="text-muted-foreground">
                  {" "}
                  · {review.rows.length} lançamentos, {review.rows.length - visible.length} já no app
                </span>
              </p>
            )}
            {review.statement?.warnings.map((w) => (
              <p key={w} className="text-xs text-amber-600 dark:text-amber-400">
                {w}
              </p>
            ))}
            {visible.length === 0 && <p className="text-sm">Todas as compras do extrato já estão no app.</p>}
            <ul className={cn("divide-y rounded-md border", visible.length === 0 && "hidden")}>
              {visible.map((row) => (
                <li key={row.id} className="px-3 py-2">
                  <div className="flex items-start gap-3">
                    <input
                      type="checkbox"
                      className="mt-1 size-4 shrink-0 accent-primary"
                      checked={row.selected}
                      disabled={pending}
                      onChange={(e) => patch(row.id, { selected: e.target.checked })}
                      aria-label={`Lançar ${row.description || "compra sem nome"}`}
                    />
                    <div className={cn("min-w-0 flex-1", !row.selected && "opacity-60")}>
                      <div className="flex items-baseline justify-between gap-3">
                        <span className="min-w-0 truncate text-sm font-medium">{row.description || "Sem nome"}</span>
                        <span
                          className={cn(
                            "shrink-0 text-sm tabular-nums",
                            row.kind === "refund" && "text-emerald-600 dark:text-emerald-400",
                          )}
                        >
                          {formatCents(row.kind === "refund" ? -row.cents : row.cents)}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {[
                          row.dateISO ? `${row.dateISO.slice(8, 10)}/${row.dateISO.slice(5, 7)}` : "sem data",
                          row.count > 1 ? `parcela ${row.seq}/${row.count}` : null,
                          row.kind === "refund" ? "estorno" : null,
                          `fatura de ${monthLabel(row.month)}`,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      className={cn(row.move && "invisible")}
                      size="icon-sm"
                      disabled={pending}
                      aria-expanded={row.editing}
                      aria-label={`Corrigir ${row.description || "compra sem nome"}`}
                      onClick={() => patch(row.id, { editing: !row.editing })}
                    >
                      <Pencil className="size-4" />
                    </Button>
                  </div>
                  {row.move && (
                    <p className="mt-1 pl-7 text-xs text-muted-foreground">
                      O banco adiantou: sai da fatura de {monthLabel(row.move.fromMonth)} e vem para esta.
                    </p>
                  )}
                  {row.notes.length > 0 && (
                    <p className="mt-1 pl-7 text-xs text-amber-600 dark:text-amber-400">{row.notes.join(" ")}</p>
                  )}
                  {row.editing && (
                    <fieldset disabled={pending} className="mt-2 grid grid-cols-2 gap-2 pl-7 sm:grid-cols-4">
                      <Input
                        className="col-span-2 sm:col-span-4"
                        aria-label="Nome"
                        placeholder="Nome da compra"
                        maxLength={120}
                        value={row.description}
                        onChange={(e) => patch(row.id, { description: e.target.value })}
                      />
                      <Input
                        type="date"
                        aria-label="Data"
                        max={review.todayISO}
                        value={row.dateISO ?? ""}
                        onChange={(e) => patchTarget(row, { dateISO: e.target.value || null })}
                      />
                      <Input
                        inputMode="numeric"
                        aria-label={row.count > 1 ? "Valor da parcela" : "Valor"}
                        className="text-right tabular-nums"
                        value={formatCents(row.cents)}
                        onChange={(e) => patch(row.id, { cents: digitsToCents(e.target.value) })}
                      />
                      {row.kind === "purchase" ? (
                        <div className="flex items-center gap-1">
                          <Input
                            type="number"
                            min={1}
                            max={row.count}
                            aria-label="Parcela"
                            value={row.seq}
                            onChange={(e) => patchTarget(row, { seq: Math.max(1, Math.trunc(Number(e.target.value)) || 1) })}
                          />
                          <span className="text-sm text-muted-foreground">/</span>
                          <Input
                            type="number"
                            min={1}
                            max={120}
                            aria-label="Total de parcelas"
                            value={row.count}
                            onChange={(e) => patch(row.id, { count: Math.max(1, Math.trunc(Number(e.target.value)) || 1) })}
                          />
                        </div>
                      ) : (
                        <span className="self-center text-sm text-muted-foreground">Estorno</span>
                      )}
                      <Select value={row.month} onValueChange={(month) => patch(row.id, { month })}>
                        <SelectTrigger className="w-full" aria-label="Fatura">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {monthOptions(row.month).map((m) => (
                            <SelectItem key={m} value={m}>
                              {monthLabel(m)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </fieldset>
                  )}
                </li>
              ))}
            </ul>
            {review.statement && review.statement.notShown.length > 0 && (
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer">
                  {review.statement.notShown.length} no app que o extrato não mostra (
                  {formatCents(review.statement.notShown.reduce((a, r) => a + r.cents, 0))})
                </summary>
                <p className="mt-1">
                  O extrato em aberto pode vir incompleto, então nada é apagado. Confira de novo quando a fatura fechar.
                </p>
                <ul className="mt-1 space-y-0.5">
                  {review.statement.notShown.map((r, i) => (
                    <li key={i} className="flex justify-between gap-3">
                      <span className="min-w-0 truncate">
                        {r.description}
                        {r.installment && !/\d\/\d/.test(r.description) && ` ${r.installment.seq}/${r.installment.count}`}
                      </span>
                      <span className="shrink-0 tabular-nums">{formatCents(r.cents)}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {review.ignoredPayments > 0 && (
              <p className="text-xs text-muted-foreground">
                {review.ignoredPayments === 1
                  ? "1 pagamento de fatura ficou de fora."
                  : `${review.ignoredPayments} pagamentos de fatura ficaram de fora.`}
              </p>
            )}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <DialogFooter className="gap-2">
              <Button type="button" variant="ghost" disabled={pending} onClick={reset}>
                Descartar
              </Button>
              <Button type="button" disabled={pending || chosen.length === 0} onClick={apply}>
                {pending
                  ? "Lançando…"
                  : `Lançar ${chosen.length} ${chosen.length === 1 ? "compra" : "compras"} · ${formatCents(totalCents)}`}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
