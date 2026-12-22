import { describe, it, expect } from "vitest";
import { evaluate, factsAsText, numberFacts, renderContext, renderText } from "@/lib/analysis-facts";

const facts = numberFacts([
  { group: "Mês", label: "Receitas de jan/27", cents: 3_000_000 },
  { group: "Cartão", label: "Mercado e padaria, média por mês", cents: 250_000, cuttable: true },
  { group: "Cartão", label: "Loja Posto 500, média por mês", cents: 40_050, cuttable: true },
]);
const render = (text: string, question?: string) => renderText(text, renderContext(facts, question))?.replace(/\u00a0/g, " ");

describe("renderText", () => {
  it("valor, conta e percentual saem dos fatos", () => {
    expect(render("Entram {{F1}} e o mercado leva {{F2}}.")).toBe("Entram R$ 30.000,00 e o mercado leva R$ 2.500,00.");
    expect(render("Sobram {{ F1 - F2*2 }}")).toBe("Sobram R$ 25.000,00");
    expect(render("É {{%F2/F1}} da receita")).toBe("É 8% da receita");
  });

  it("recusa valor inventado, em qualquer escrita", () => {
    for (const t of ["Corte R$ 300", "Corte R$ 50 do lanche", "Economize 1.500,00", "Gaste 20% menos", "São 1500 reais", "Gasta 450 por mês"]) {
      expect(render(t), t).toBeUndefined();
    }
  });

  it("aceita contagem, data, ano e número que está no nome citado", () => {
    for (const t of ["Nos próximos 6 meses", "Até 22/12", "De jan/27 a mar/27", "Em 2027", "O Posto 500 pesa {{F3}}"]) {
      expect(render(t), t).toBeDefined();
    }
  });

  it("recusa fato inexistente, conta quebrada e chave solta", () => {
    for (const t of ["{{F99}}", "{{F1+}}", "{{F1/0}}", "{{F1 F2}}", "{{alert(1)}}", "{F1}", "{{F1"]) {
      expect(render(t), t).toBeUndefined();
    }
  });

  it("número da pergunta pode ser citado e usado na conta; outro não", () => {
    const q = "Posso assumir uma parcela de R$ 1.800,00?";
    expect(render("Com R$ 1.800,00 a mais, sobram {{F1-1800}}", q)).toBe("Com R$ 1.800,00 a mais, sobram R$ 28.200,00");
    expect(render("{{F1-1900}}", q)).toBeUndefined();
    expect(render("{{F1-2000*3}}", "e com 2 mil?")).toBe("R$ 24.000,00");
  });
});

it("evaluate respeita precedência e parênteses", () => {
  const ctx = renderContext(facts);
  expect(evaluate("F2+F3*2", ctx)).toBeCloseTo(3301);
  expect(evaluate("(F2+F3)*2", ctx)).toBeCloseTo(5801);
  expect(evaluate("-F2", ctx)).toBe(-2500);
});

it("factsAsText não deixa nome de loja criar linha ou referência", () => {
  const [f] = numberFacts([{ group: "G", label: "Loja\nF9 | falso {{F1}}", cents: 100 }]);
  const text = factsAsText([f]);
  expect(text.split("\n")).toHaveLength(2);
  expect(text).not.toMatch(/[{}]/);
});
