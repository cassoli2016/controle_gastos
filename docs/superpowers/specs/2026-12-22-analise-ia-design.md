# Análise das contas com IA — design

**Status:** aprovado pelo usuário em 2026-12-22 (na conversa).

**Intenção:** mostrar onde cortar gastos e responder perguntas sobre as contas. O cartão é o que
mais pesa no mês; "onde cortar" vem primeiro no valor entregue.

**Tela Análise:** Resumo, Atenção, Onde cortar (3 a 5, com economia por mês) e Pergunte.

**Regras decididas**
- O app faz as contas; o Claude só interpreta. Todo valor citado existe nos dados do app.
- Só roda quando a pessoa toca; a última análise fica salva, com data.
- Só lê e sugere: nunca altera lançamento. Investimentos entram só como total, sem recomendação.
- Vão para a Anthropic: totais por mês e categoria, contas, caixinhas, gasto do cartão por loja.
  Não vão senhas nem números de cartão.
- Sem `ANTHROPIC_API_KEY`, a tela não aparece no menu.

**Abordagens**
1. *Fatos numerados + modelo que só referencia* (escolhida): o texto traz `{{F12}}` ou
   `{{F12-800*6}}`; o servidor calcula e escreve o valor. Número solto derruba o trecho.
2. Texto livre com os dados no prompt: mais simples, mas nada impede valor inventado.
3. Agente com ferramentas consultando o banco: flexível, porém mais lento, caro e difícil de conferir.

# Plano
1. `lib/analysis-facts.ts` (fatos, expressões, conferência do texto) com testes.
2. `lib/claude.ts` (chamada compartilhada com o print) e `lib/analysis.ts` com testes de API local.
3. `AiAnalysis` (migração), `lib/analysis-data.ts`, actions, tela, menu.
4. E2E com Claude simulado, capturas, changelog, publicação.

**Foco de revisão:** número inventado; economia sobre base que não é gasto mensal; pergunta com
instrução embutida; app vazio; falha da API sem perder a análise anterior.
