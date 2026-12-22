// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { analyzeOverview, answerQuestion } from "@/lib/analysis";
import { numberFacts } from "@/lib/analysis-facts";

let server: Server;
let output: unknown;
let received = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    received = "";
    req.on("data", (c) => (received += c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "m", type: "message", role: "assistant", model: "claude-opus-5-6",
          content: [{ type: "text", text: JSON.stringify(output) }],
          stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv("ANTHROPIC_API_KEY", "chave-de-teste");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(() => {
  server.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const facts = numberFacts([
  { group: "Meses", label: "Receitas de jan/27", cents: 1_000_000 },
  { group: "Cartão", label: "Grupo Restaurantes, média por mês", cents: 120_000, cuttable: true },
  { group: "Cartão", label: "Grupo Mercado, média por mês", cents: 200_000, cuttable: true },
]);
const cut = (over: object) => ({ title: "Reduza", text: "Pesa {{F2}}.", base: "F2", cut_percent: 30, ...over });

describe("analyzeOverview", () => {
  it("economia é calculada no app e ordenada; trecho sem origem cai", async () => {
    output = {
      summary: ["Entram {{F1}}.", "Sobram R$ 123,45."],
      alerts: [{ title: "Aperto", text: "Em jan/27." }, { title: "Falso", text: "Faltam R$ 9.999,00" }],
      cuts: [
        cut({}),
        cut({ base: "F3", cut_percent: 25 }),
        cut({ base: "F2", title: "Base repetida" }),
        cut({ base: "F1", title: "Receita não se corta" }),
        cut({ base: "F9", title: "Não existe" }),
      ],
    };
    const r = await analyzeOverview(facts, "2026-12-22");
    if ("error" in r) throw new Error(r.error);
    expect(r.data.summary).toHaveLength(1);
    expect(r.data.alerts.map((a) => a.title)).toEqual(["Aperto"]);
    expect(r.data.cuts.map((c) => c.savingCents)).toEqual([50_000, 36_000]);
  });

  it("resumo todo inválido é erro, não tela vazia", async () => {
    output = { summary: ["São R$ 1,00"], alerts: [], cuts: [] };
    expect(await analyzeOverview(facts, "2026-12-22")).toEqual({ error: expect.any(String) });
  });
});

describe("answerQuestion", () => {
  it("usa o valor da pergunta na conta", async () => {
    output = { paragraphs: ["Cabe: sobram {{F1-F2-F3-800}}."] };
    const r = await answerQuestion(facts, "Cabe uma parcela de R$ 800?", "2026-12-22");
    expect("data" in r && r.data.paragraphs[0].replace(/\u00a0/g, " ")).toBe("Cabe: sobram R$ 6.000,00.");
    expect(received).toContain("Cabe uma parcela de R$ 800?");
  });
  it("um parágrafo inválido descarta a resposta inteira", async () => {
    output = { paragraphs: ["Sim, cabe.", "Mas faltam R$ 5.000,00 em março."] };
    expect(await answerQuestion(facts, "Cabe?", "2026-12-22")).toEqual({ error: expect.stringContaining("não confere") });
  });
});
