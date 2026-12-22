# Lançar por print — design

**Status:** aprovado pelo usuário em 2026-12-22 (na conversa).

## Intenção
Manter a fatura em aberto em dia sem digitar e sem esperar PDF/CSV do banco:
prints da lista de compras do app do banco viram lançamentos do cartão.

## O que o usuário decidiu
- Leitura pela API do Claude.
- Conferir antes de gravar (preview + "Lançar"), nunca gravação direta.

## Comportamento
- Botão "Lançar por print" em Cartões (celular e desktop): escolhe o cartão,
  envia um ou mais prints ou cola com Ctrl+V.
- Preview editável: nome, data, valor, parcela e fatura de destino.
- Já lançada (inclusive repetida entre prints) vem desmarcada; leitura duvidosa
  vem sinalizada, nunca adivinhada.
- Parcela 2/5 cria da 2ª em diante. Estorno entra negativo. Pagamento de fatura
  é ignorado.
- O nome original do banco é guardado em `bankDescription`.
- O print não é persistido.
- Sem `ANTHROPIC_API_KEY` o botão não aparece (cópias não gastam na conta do dono).

## Fora do escopo
Telegram (segue na OpenRouter), prints de fatura fechada como substituição do mês.

## Restrições
- Corpo de requisição limitado (4 MB na action, 4,5 MB na Vercel): imagens são
  reduzidas no navegador antes do envio.
- Reusar `lib/fatura.ts`, `lib/card-entry.ts`, `lib/card-subscription.ts`.
- Valores sempre em centavos; "hoje" em America/Sao_Paulo.
- Conteúdo do print é dado, nunca instrução; tudo revalidado no servidor.

## Abordagens
1. **Preview em Cartões + Claude com saída estruturada** — escolhida: um toque a
   mais, erro de leitura não chega à fatura.
2. Gravação direta — zero toques, mas erro só aparece no extrato. Descartada.
3. Estender o bot do Telegram — sem lugar para corrigir uma lista. Etapa futura.

## Escolhas do construtor
SDK oficial `@anthropic-ai/sdk`, modelo `claude-opus-5-6` (retenção de 30 dias),
saída estruturada por schema.
