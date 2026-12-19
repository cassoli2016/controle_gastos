import { describe, it, expect } from "vitest";
import { cardSpend, averageWindowLabel, AVERAGE_WINDOW_DAYS } from "@/lib/card-spend";

const tx = (dateISO: string, reais: number, description: string) => ({ dateISO, cents: Math.round(reais * 100), description });

describe("cardSpend", () => {
  const txs = [
    tx("2026-11-03", 300, "Festval Torres"),
    tx("2026-11-10", 120, "Restaurante Kharina"),
    tx("2026-11-20", 200, "Festval Torres"),
    tx("2026-11-25", 999, "Festval Torres"), // depois de hoje: fora
    tx("2026-08-05", 310, "Festval Torres"), // antes da janela de 90 dias: fora
    tx("2026-09-05", 310, "Festval Torres"),
    tx("2026-10-05", 310, "Abastec*Abastece Ai"),
    tx("2026-07-30", 5000, "Ita Thermas Resort e S"), // antes da janela: fora
  ];
  const r = cardSpend(txs, "2026-11-21");

  it("mês corrente até hoje e ritmo por dia", () => {
    expect(r.month).toBe("2026-11");
    expect(r.daysElapsed).toBe(21);
    expect(r.currentCents).toBe(62000);
    expect(r.currentPerDayCents).toBe(Math.round(62000 / 21));
    expect(r.lastPurchaseISO).toBe("2026-11-20");
  });

  it("média móvel: os 90 dias que terminam na última compra registrada", () => {
    expect(AVERAGE_WINDOW_DAYS).toBe(90);
    // 23/08 a 20/11 = 9 + 30 + 31 + 20 = 90 dias
    expect(r.averageFromISO).toBe("2026-08-23");
    expect(r.averageToISO).toBe("2026-11-20");
    expect(r.averageTxCount).toBe(5);
    expect(r.averagePerDayCents).toBe(Math.round(124000 / 90));
    expect(r.averageCents).toBe(Math.round(124000 / 3)); // por mês de 30 dias
  });

  it("a janela anda todo dia: termina ontem quando já há compra de hoje", () => {
    const hoje = cardSpend([...txs, tx("2026-11-21", 50, "Festval Torres")], "2026-11-21");
    expect(hoje.averageToISO).toBe("2026-11-20");
    expect(hoje.averageFromISO).toBe("2026-08-23");
    const amanha = cardSpend(txs, "2026-11-22");
    expect(amanha.averageToISO).toBe("2026-11-20"); // sem compra em 21/11, para na última registrada
  });

  it("importação atrasada não puxa a média para baixo: a janela para na última compra", () => {
    const atrasada = cardSpend(txs.filter((t) => t.dateISO <= "2026-11-10"), "2026-11-21");
    expect(atrasada.averageToISO).toBe("2026-11-10");
    expect(atrasada.averageFromISO).toBe("2026-08-13");
  });

  it("sem compra nenhuma, a janela termina ontem e a média é zero", () => {
    const vazio = cardSpend([], "2026-11-21");
    expect(vazio.averageToISO).toBe("2026-11-20");
    expect(vazio.averageTxCount).toBe(0);
    expect(vazio.averagePerDayCents).toBe(0);
  });

  it("grupos com mês corrente e média da janela, maiores primeiro; grupo vazio some", () => {
    expect(r.groups.map((g) => [g.id, g.currentCents, g.averageCents])).toEqual([
      ["mercado", 50000, 27000],
      ["restaurantes", 12000, 4000],
      ["transporte", 0, 10333],
    ]);
    expect(r.groups[0].top).toEqual([{ name: "Festval Torres", cents: 50000 }]);
    // sem compra no mês, os destaques vêm da média
    expect(r.groups[2].top[0].name).toBe("Abastec*Abastece Ai");
  });

  it("rótulo da janela", () => {
    expect(averageWindowLabel(r)).toBe("dos últimos 90 dias, de 23/08 a 20/11");
  });
});
