import { describe, it, expect } from "vitest";
import { buildPrintRows, isRealDate, printTargetMonth, type ExistingRow, type RawPrintLine } from "@/lib/print-review";

// Fecha 4, vence 12: em 22/12 a fatura aberta é a de janeiro.
const card = { closingDay: 4, dueDay: 12 };
const todayISO = "2026-12-22";

const line = (over: Partial<RawPrintLine> = {}): RawPrintLine => ({
  image: 0,
  dateISO: "2026-12-20",
  description: "Mercado Extra",
  amountText: "182,40",
  amountIs: "installment",
  kind: "purchase",
  installment: null,
  doubt: null,
  ...over,
});
const app = (over: Partial<ExistingRow> = {}): ExistingRow => ({
  id: "tx",
  month: "2027-01",
  description: "Mercado Extra",
  cents: 18240,
  dateISO: "2026-12-20",
  installment: null,
  ...over,
});
const build = (lines: RawPrintLine[], existing: ExistingRow[] = []) =>
  buildPrintRows({ lines, existing, card, todayISO, fallbackMonth: "2026-12" });

describe("printTargetMonth", () => {
  const target = (date: string | null, seq = 1) => printTargetMonth(card, date, seq, todayISO, "2026-12");
  it("compra à vista vai pela data", () => {
    expect(target("2026-12-20")).toBe("2027-01");
    expect(target("2026-12-03")).toBe("2026-12");
  });
  it("sem data, fatura aberta", () => expect(target(null)).toBe("2027-01"));
  it("parcela 3 com a data da compra original cai na fatura aberta", () => {
    expect(target("2026-10-20", 3)).toBe("2027-01");
  });
  it("parcela 3 com a data do ciclo atual não é empurrada", () => {
    expect(target("2026-12-10", 3)).toBe("2027-01");
  });
  it("nunca passa da fatura aberta", () => expect(target("2026-12-02", 5)).toBe("2027-01"));
  it("cartão sem fechamento usa o mês informado", () => {
    expect(printTargetMonth({ closingDay: null, dueDay: null }, "2026-12-20", 1, todayISO, "2026-12")).toBe("2026-12");
  });
});

describe("buildPrintRows", () => {
  it("compra nova vem marcada, com o nome do banco guardado", () => {
    const { rows } = build([line()]);
    expect(rows).toEqual([
      {
        dateISO: "2026-12-20", description: "Mercado Extra", bankDescription: "Mercado Extra", cents: 18240,
        kind: "purchase", seq: 1, count: 1, month: "2027-01", selected: true, notes: [],
        withTail: true, move: null,
      },
    ]);
  });

  it("valor com milhar, símbolo e sinal", () => {
    expect(build([line({ amountText: "R$ 1.234,56" })]).rows[0].cents).toBe(123456);
    expect(build([line({ amountText: "−56,71", kind: "refund" })]).rows[0]).toMatchObject({ cents: 5671, kind: "refund" });
  });

  it("total da compra vira valor da parcela; dúvida desmarca", () => {
    const inst = { seq: 1, count: 5 };
    expect(build([line({ amountText: "299,50", amountIs: "total", installment: inst })]).rows[0]).toMatchObject({
      cents: 5990, seq: 1, count: 5, selected: true,
    });
    expect(build([line({ amountIs: "unclear", installment: inst })]).rows[0].selected).toBe(false);
  });

  it("pagamento da fatura fica de fora e é contado", () => {
    const r = build([line({ kind: "payment" }), line()]);
    expect(r.rows).toHaveLength(1);
    expect(r.ignoredPayments).toBe(1);
  });

  it("leitura duvidosa vem desmarcada, com motivo", () => {
    for (const over of [
      { amountText: "???" },
      { dateISO: null },
      { dateISO: "2026-02-31" },
      { dateISO: "2027-03-01" },
      { description: " " },
      { doubt: "Nome cortado" },
      { installment: { seq: 7, count: 5 } },
      { dateISO: "2026-11-20" }, // fatura já fechada
    ]) {
      const [row] = build([line(over)]).rows;
      expect(row.selected, JSON.stringify(over)).toBe(false);
      expect(row.notes.length).toBeGreaterThan(0);
    }
  });

  it("já lançada: mesmo nome, dia e valor", () => {
    const [row] = build([line()], [app({ description: "MERCADO EXTRA SAO PAULO" })]).rows;
    expect(row).toMatchObject({ selected: false, notes: ["Já lançada."] });
  });

  it("parecida: mesmo dia e valor com outro nome, ou mesmo nome em dia vizinho", () => {
    expect(build([line()], [app({ description: "compras da semana" })]).rows[0].notes[0]).toMatch(/^Parecida com/);
    expect(build([line()], [app({ dateISO: "2026-12-19" })]).rows[0].notes[0]).toMatch(/^Parecida com/);
  });

  it("outro valor ou dia distante é outra compra", () => {
    expect(build([line()], [app({ cents: 18241 })]).rows[0].selected).toBe(true);
    expect(build([line()], [app({ dateISO: "2026-12-10" })]).rows[0].selected).toBe(true);
  });

  it("uma linha do app explica uma só do print, e a exata tem prioridade", () => {
    const { rows } = build([line({ dateISO: "2026-12-21" }), line()], [app()]);
    expect(rows.map((r) => r.selected)).toEqual([true, false]);
  });

  it("parcela casa por plano nas duas convenções, tolerando centavos", () => {
    const l = line({ description: "Amazon", amountText: "59,90", installment: { seq: 2, count: 5 } });
    const inst = { seq: 2, count: 5 };
    expect(build([l], [app({ description: "Amazon", cents: 5988, installment: inst })]).rows[0].notes[0]).toBe("Já lançada.");
    expect(build([l], [app({ description: "Amazon - Parcela 2/5", cents: 5990, installment: inst })]).rows[0].notes[0]).toBe("Já lançada.");
    expect(build([l], [app({ description: "Amazon", cents: 5990, installment: { seq: 1, count: 5 } })]).rows[0].selected).toBe(true);
  });

  it("estorno só casa com estorno", () => {
    const l = line({ kind: "refund" });
    expect(build([l], [app()]).rows[0].selected).toBe(true);
    expect(build([l], [app({ cents: -18240 })]).rows[0].selected).toBe(false);
  });

  it("prints sobrepostos: a repetida entra uma vez", () => {
    const { rows } = build([line(), line({ image: 1 })]);
    expect(rows.map((r) => r.selected)).toEqual([true, false]);
    expect(rows[1].notes[0]).toBe("Repetida em outro print.");
  });

  it("duas iguais no MESMO print são duas compras", () => {
    const { rows } = build([line(), line(), line({ image: 1 })]);
    expect(rows.map((r) => r.selected)).toEqual([true, true, false]);
  });
});

describe("extrato em PDF (fatura do documento)", () => {
  const inst = (seq: number, count = 6) => ({ seq, count });
  const amazon = (over: Partial<RawPrintLine>) => line({ description: "AMAZON BR SA", amountText: "18,31", dateISO: "2026-11-20", ...over });
  const inApp = (over: Partial<ExistingRow>) => app({ description: "AMAZON BR", cents: 1832, dateISO: "2026-11-20", ...over });
  const statement = (lines: RawPrintLine[], existing: ExistingRow[] = []) =>
    buildPrintRows({ lines, existing, card, todayISO, fallbackMonth: "2026-12", statementMonth: "2027-01" });

  it("todas as linhas vão para a fatura do documento, qualquer que seja a data", () => {
    const [row] = statement([line({ dateISO: "2026-11-20" })]).rows;
    expect(row).toMatchObject({ month: "2027-01", selected: true, notes: [] });
  });

  it("parcela adiantada é MOVIDA da fatura futura, não lançada de novo", () => {
    const { rows } = statement(
      [amazon({ installment: inst(2) }), amazon({ installment: inst(3) })],
      [inApp({ id: "a", installment: inst(2) }), inApp({ id: "b", month: "2027-02", installment: inst(3) })],
    );
    expect(rows[0]).toMatchObject({ selected: false, notes: ["Já lançada."], move: null });
    expect(rows[1]).toMatchObject({ selected: true, move: { id: "b", fromMonth: "2027-02" } });
  });

  it("mesma parcela em fatura futura com outra data não move sozinha", () => {
    const [row] = statement([amazon({ installment: inst(3) })], [inApp({ month: "2027-02", dateISO: null, installment: inst(3) })]).rows;
    expect(row).toMatchObject({ selected: false, move: null });
    expect(row.notes[0]).toMatch(/fatura de fev\/27/);
  });

  it("mesma loja, valor e parcela em fatura PASSADA é outra compra", () => {
    const [row] = statement([amazon({ installment: inst(1) })], [inApp({ month: "2026-12", installment: inst(1) })]).rows;
    expect(row).toMatchObject({ selected: true, notes: [] });
  });

  it("plano todo adiantado e novo no app: só a última parcela puxa as seguintes", () => {
    const { rows } = statement([4, 2, 3].map((s) => amazon({ installment: inst(s) })));
    expect(rows.map((r) => r.withTail)).toEqual([true, false, false]);
  });

  it("devolve o que o app tem na fatura e o extrato não mostra", () => {
    const { notShown } = statement([line()], [app(), app({ id: "x", cents: 999 }), app({ id: "y", month: "2027-02", cents: 5 })]);
    expect(notShown.map((r) => r.id)).toEqual(["x"]);
  });
});

it("isRealDate recusa data impossível", () => {
  expect(isRealDate("2028-02-29")).toBe(true);
  expect(isRealDate("2026-02-29")).toBe(false);
});
