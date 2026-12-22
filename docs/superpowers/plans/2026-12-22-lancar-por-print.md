# Lançar por print — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Execução nativa, nesta sessão.

**Goal:** prints da lista de compras do cartão viram lançamentos conferidos em Cartões.

**Architecture:** o navegador reduz/fatia os prints; uma server action chama o Claude com saída
estruturada; regras puras (`lib/print-review.ts`) decidem fatura, repetidas e avisos; outra action
grava as linhas confirmadas pelos mesmos `addPurchaseToCard`/`addRefundToCard` do bot.

**Tech Stack:** Next 16, Prisma 7, `@anthropic-ai/sdk` 1.18.0, zod 4, vitest, Playwright.

**Spec:** docs/superpowers/specs/2026-12-22-lancar-por-print-design.md

## Global Constraints
- Modelo `claude-opus-5-6`; chave só em `ANTHROPIC_API_KEY`; sem ela o botão não aparece.
- Nada é gravado sem confirmação; o print não é persistido.
- Centavos inteiros; "hoje" em America/Sao_Paulo; requisição < 4 MB.
- Minor bump (1.51.0) + changelog no mesmo commit.

## Review Focus
1. Prints sobrepostos: a compra repetida entra uma vez (Task 1).
2. Duas compras iguais no mesmo print: as duas entram (Task 1).
3. Parcela 3/5 com a data da compra original: cai na fatura em aberto, não na antiga (Task 1).
4. Fatura de destino já paga: recusa com mensagem, sem gravar nada (Task 3).
5. Falha no meio da gravação: o que já entrou fica desmarcado, nova tentativa não duplica (Task 3).

### Task 1: Regras puras — `lib/print-review.ts`, `tests/print-review.test.ts`
**Produces:** `RawPrintLine`, `PrintRow`, `printTargetMonth(card, dateISO, seq, todayISO)`,
`buildPrintRows({ lines, existing, card, todayISO }): { rows, ignoredPayments }`.
- [ ] Testes: fatura pela data; 3/5 antiga → fatura aberta; total ÷ parcelas; já lançada; parecida;
  sobreposição entre prints; iguais no mesmo print; estorno; pagamento ignorado; valor/data ilegível.
- [ ] Falhar → implementar → passar → commit.

### Task 2: Leitura — `lib/print-vision.ts`, `tests/print-vision.test.ts`
**Produces:** `isPrintReadingEnabled()`, `sniffImageType(bytes)`,
`readCardPrints(images, todayISO): Promise<{ lines: RawPrintLine[] } | { error: string }>`.
- [ ] Testes com servidor HTTP local via `ANTHROPIC_BASE_URL`: sucesso, `refusal`,
  `schema_enforcement_failed`, 401, 429.
- [ ] Falhar → implementar → passar → commit.

### Task 3: Gravação e actions — `lib/card-entry.ts`, `app/(app)/cartoes/print-actions.ts`
**Produces:** `addPurchaseToCard` com `meta.bankDescription` e `meta.startSeq`; `addRefundToCard` com
`{ month, bankDescription }`; actions `readPrints(formData)` e `applyPrints(payload)`.
- [ ] Fatura paga recusa tudo; falha parcial devolve os índices gravados.

### Task 4: Tela — `lib/print-image.ts`, `app/(app)/cartoes/PrintDialog.tsx`, `page.tsx`
- [ ] E2E `e2e/lancar-por-print.spec.ts` com Claude simulado: ler, conferir, lançar, reler → já lançada.
- [ ] Screenshots desktop e 390px conferidos.

### Task 5: Entrega
- [ ] `.env.example`, `docs/instancias.md`, `docs/log.md`, `scripts/smoke-vazio.ts`, bump + changelog.
- [ ] `npm test`, `npm run lint`, `tsc --noEmit`, `next build`; revisão do diff.
