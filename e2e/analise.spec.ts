import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";

/** Tela Análise com o Claude simulado (mesma porta de lancar-por-print.spec.ts). */
let server: Server;

test.beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      // Responde citando fatos que ESTÃO no pedido, como o modelo faria.
      const facts = JSON.parse(body).messages[0].content.map((c: { text: string }) => c.text).join("\n") as string;
      const id = (label: RegExp) => facts.split("\n").find((l) => label.test(l))?.split(" | ")[0] ?? "F1";
      const income = id(/Receitas de .*mês atual/);
      const expense = id(/Despesas de .*mês atual/);
      const fixed = facts.split("\n").find((l) => l.endsWith("| cortável"))?.split(" | ")[0] ?? "F1";
      const out = facts.includes("Pergunta:")
        ? { paragraphs: [`Não cabe neste mês: faltariam {{${expense}+800}}.`] }
        : {
            summary: [`Neste mês saem {{${expense}}} e entram {{${income}}}.`, "Valor inventado: R$ 77.777,77."],
            alerts: [{ title: "Mês sem receita", text: "As despesas seguem abertas." }],
            cuts: [{ title: "Renegocie a conta", text: "Ela pesa {{" + fixed + "}} por mês.", base: fixed, cut_percent: 10 }],
          };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_e2e", type: "message", role: "assistant", model: "claude-opus-5-6",
          content: [{ type: "text", text: JSON.stringify(out) }],
          stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(3198, "127.0.0.1", r));
});
test.afterAll(() => server.close());

test("analisa, guarda, responde pergunta e descarta valor inventado", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/dashboard");
  await page.getByRole("link", { name: "Análise" }).first().click();
  await page.getByRole("button", { name: "Analisar minhas contas" }).click();
  await expect(page.getByText(/Neste mês saem R\$/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/77\.777/)).toHaveCount(0);
  // Economia calculada pelo app: 10% da conta mensal de R$ 300.
  await expect(page.getByText("Renegocie a conta")).toBeVisible();
  await expect(page.getByText(/10% de R\$\s300,00 · MENSAL E2E/)).toBeVisible();

  await page.getByRole("button", { name: "Posso assumir uma parcela de R$ 800 por mês?" }).click();
  await page.getByRole("button", { name: "Perguntar" }).click();
  await expect(page.getByText(/faltariam R\$/)).toBeVisible({ timeout: 20_000 });

  // Fica salva: volta igual ao recarregar.
  await page.reload();
  await expect(page.getByText(/Neste mês saem R\$/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Analisar de novo" })).toBeVisible();
  await page.screenshot({ path: "test-results/analise-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "test-results/analise-mobile.png", fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
