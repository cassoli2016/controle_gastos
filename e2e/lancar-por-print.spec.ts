import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";

/**
 * Lançar por print, ponta a ponta: envia a imagem, confere, corrige, lança e
 * relê. O Claude é simulado nesta porta (ANTHROPIC_BASE_URL no playwright.config):
 * o que se testa aqui é o app, não a leitura da imagem.
 */
const PORT = 3198;
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());

const line = (over: Record<string, unknown>) => ({
  image: 1, date: today, description: "Mercado E2E", amount: "182,40", amount_is: "installment",
  kind: "purchase", installment_number: null, installment_count: null, doubt: null, ...over,
});
const LINES = [
  line({}),
  line({ description: "Amazon E2E", amount: "59,90", installment_number: 2, installment_count: 5 }),
  line({ description: "Loja E2E", amount: "10,00", kind: "refund" }),
  line({ description: "Pagamento recebido", amount: "900,00", kind: "payment" }),
  line({ description: "Posto E2E", amount: "???", doubt: "Valor borrado." }),
];

let server: Server;
let imagesReceived = 0;

test.beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const content = JSON.parse(body).messages[0].content as { type: string }[];
      imagesReceived = content.filter((c) => c.type === "image").length;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_e2e", type: "message", role: "assistant", model: "claude-opus-5-6",
          content: [{ type: "text", text: JSON.stringify({ lines: LINES }) }],
          stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(PORT, "127.0.0.1", r));
});
test.afterAll(() => server.close());

test("lê o print, confere, lança e reconhece na segunda leitura", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/cartoes");
  await page.getByRole("button", { name: "Novo cartão" }).click();
  await page.fill('input[name="name"]', "Cartão Print");
  await page.fill('input[name="closingDay"]', "28");
  await page.fill('input[name="dueDay"]', "5");
  await page.getByRole("button", { name: "Criar" }).click();
  await expect(page.getByText("Cartão criado.")).toBeVisible();

  const png = await page.screenshot();
  const read = async () => {
    await page.getByRole("button", { name: "Lançar por print" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Cartão").click();
    await page.getByRole("option", { name: "Cartão Print" }).click();
    await dialog.getByLabel("Prints ou PDF", { exact: true }).setInputFiles({ name: "print.png", mimeType: "image/png", buffer: png });
    await expect(dialog.getByText("1 print pronto")).toBeVisible();
    await dialog.getByRole("button", { name: "Ler prints" }).click();
    await expect(dialog.getByText("Mercado E2E")).toBeVisible({ timeout: 20_000 });
    return dialog;
  };

  const dialog = await read();
  expect(imagesReceived).toBe(1);
  await expect(dialog.getByText("1 pagamento de fatura ficou de fora.")).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: "Lançar Mercado E2E" })).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "Lançar Posto E2E" })).not.toBeChecked();
  await expect(dialog.getByText(/Valor ilegível/)).toBeVisible();
  // 182,40 + 59,90 − 10,00
  await expect(dialog.getByRole("button", { name: /Lançar 3 compras · R\$\s232,30/ })).toBeVisible();
  await page.screenshot({ path: "test-results/print-desktop.png" });

  // Fechar não perde a leitura.
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Lançar por print" }).click();
  await expect(dialog.getByText("Mercado E2E")).toBeVisible();
  await page.waitForTimeout(400); // fim da animação de abertura
  await page.screenshot({ path: "test-results/print-mobile.png" });
  const overflow = await dialog.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  // Completa a duvidosa (o formulário já veio aberto) e lança.
  await dialog.getByLabel("Valor", { exact: true }).fill("20000");
  await dialog.getByRole("checkbox", { name: "Lançar Posto E2E" }).check();
  await dialog.getByRole("button", { name: /Lançar 4 compras · R\$\s432,30/ }).click();
  await expect(page.getByText("4 compras lançadas.")).toBeVisible({ timeout: 30_000 });

  // Relê: o que já entrou é reconhecido e nada fica marcado.
  await page.setViewportSize({ width: 1280, height: 800 });
  await read();
  await expect(dialog.getByText("Já lançada.")).toHaveCount(3);
  await expect(dialog.getByRole("button", { name: /Lançar 0 compras/ })).toBeDisabled();
  await dialog.getByRole("button", { name: "Descartar" }).click();
  await page.keyboard.press("Escape");

  // A fatura de destino fecha no total conferido. Vence dia 5: a compra de hoje
  // cai no mês seguinte ao do fechamento.
  const [y, m, d] = today.split("-").map(Number);
  const month = new Date(Date.UTC(y, m - 1 + (d <= 28 ? 1 : 2), 1)).toISOString().slice(0, 7);
  await page.goto(`/cartoes?month=${month}`);
  await expect(page.getByText(/432,30/).first()).toBeVisible();
  // As parcelas 3, 4 e 5 seguem nos meses seguintes; a 1 não foi inventada.
  await expect(page.getByText(/59,90/)).toHaveCount(3);
});

/** Extrato em aberto do Bradesco, com o texto no formato que o app do banco gera. */
const extratoHtml = (rows: string[], total: string) => {
  const [y, m, d] = today.split("-");
  return `<pre style="font-size:9px">Aplicativo Bradesco Cartões
Data: ${d}/${m}/${y} - 10:00
Situação do Extrato: EM ABERTO
US$ Cotação US$ R$
${rows.map((r) => `${d}/${m} ${r}`).join("\n")}
. Total da Fatura em Real . . . R$ ${total}</pre>`;
};

test("extrato em PDF: lança o que falta e move a parcela adiantada", async ({ page, context }) => {
  test.setTimeout(90_000);
  const pdf = async (rows: string[], total: string) => {
    const p = await context.newPage();
    await p.setContent(extratoHtml(rows, total));
    const buffer = await p.pdf();
    await p.close();
    return { name: "extrato.pdf", mimeType: "application/pdf", buffer };
  };
  await page.goto("/cartoes");
  await page.getByRole("button", { name: "Novo cartão" }).click();
  await page.fill('input[name="name"]', "Bradesco E2E");
  await page.fill('input[name="closingDay"]', "28");
  await page.fill('input[name="dueDay"]', "5");
  await page.getByRole("button", { name: "Criar" }).click();
  await expect(page.getByText("Cartão criado.")).toBeVisible();

  const dialog = page.getByRole("dialog");
  const read = async (file: Awaited<ReturnType<typeof pdf>>) => {
    await page.getByRole("button", { name: "Lançar por print ou PDF" }).click();
    await dialog.getByLabel("Cartão").click();
    await page.getByRole("option", { name: "Bradesco E2E" }).click();
    await dialog.getByLabel("Prints ou PDF", { exact: true }).setInputFiles(file);
    await dialog.getByRole("button", { name: "Ler PDF" }).click();
  };

  await read(await pdf(["LOJA PDF SA 1/3 000 0,00 0,00 R$ 0,00 30,00"], "30,00"));
  await dialog.getByRole("button", { name: /Lançar 1 compra · R\$\s30,00/ }).click();
  await expect(page.getByText("1 compra lançada.")).toBeVisible({ timeout: 30_000 });

  // O banco adiantou a 2/3 para a mesma fatura.
  const segundo = await pdf(
    ["LOJA PDF SA 1/3 000 0,00 0,00 R$ 0,00 30,00", "LOJA PDF SA 2/3 000 0,00 0,00 R$ 0,00 30,00"],
    "60,00",
  );
  await read(segundo);
  await expect(dialog.getByText(/O banco adiantou/)).toHaveCount(1);
  await expect(dialog.getByText(/2 lançamentos, 1 já no app/)).toBeVisible();
  await page.waitForTimeout(400);
  await page.screenshot({ path: "test-results/extrato-pdf.png" });
  await dialog.getByRole("button", { name: /Lançar 1 compra/ }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });

  // Nada a lançar na releitura: a parcela mudou de fatura, não duplicou.
  await read(segundo);
  await expect(dialog.getByText("Todas as compras do extrato já estão no app.")).toBeVisible();
});
