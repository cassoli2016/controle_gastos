import { AskForm, RunButton } from "./AnalysisControls";
import { Money } from "@/components/Money";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { Answer, Overview } from "@/lib/analysis";
import { isClaudeEnabled } from "@/lib/claude";
import { formatCents } from "@/lib/money";
import { prisma } from "@/lib/prisma";

// Vale também para as Server Actions da tela: a análise espera a API do Claude.
export const maxDuration = 120;

const when = (d: Date) =>
  new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" }).format(d);

export default async function AnalisePage() {
  const enabled = isClaudeEnabled();
  const [last, questions] = await Promise.all([
    prisma.aiAnalysis.findFirst({ where: { question: null }, orderBy: { createdAt: "desc" } }),
    prisma.aiAnalysis.findMany({ where: { question: { not: null } }, orderBy: { createdAt: "desc" }, take: 5 }),
  ]);
  const overview = last ? (last.content as unknown as Overview) : null;

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Análise</h1>
          <p className="text-sm text-muted-foreground">
            {last ? `Feita em ${when(last.createdAt)}, com os valores daquele momento.` : "Uma leitura das suas contas, com foco em onde cortar."}
          </p>
        </div>
        {enabled && <RunButton again={overview !== null} />}
      </div>

      {!enabled && (
        <Card>
          <CardContent className="py-8 text-center text-muted-foreground">
            A análise usa a API do Claude, que não está configurada nesta cópia do app.
          </CardContent>
        </Card>
      )}

      {overview && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>Resumo</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 leading-relaxed">
              {overview.summary.map((s, i) => (
                <p key={i}>{s}</p>
              ))}
            </CardContent>
          </Card>

          {overview.cuts.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Onde cortar</CardTitle>
                <CardDescription>A economia é calculada pelo app sobre o gasto mensal de hoje.</CardDescription>
              </CardHeader>
              <CardContent>
                <ul className="divide-y">
                  {overview.cuts.map((c, i) => (
                    <li key={i} className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0 sm:flex-row sm:justify-between sm:gap-6">
                      <div className="min-w-0">
                        <p className="font-medium">{c.title}</p>
                        <p className="text-sm leading-relaxed text-muted-foreground">{c.text}</p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {c.percent}% de {formatCents(c.baseCents)} · {c.baseLabel}
                        </p>
                      </div>
                      <div className="shrink-0 sm:text-right">
                        <Money cents={c.savingCents} tabular={false} className="text-lg font-semibold text-emerald-600 dark:text-emerald-400" />
                        <span className="text-xs text-muted-foreground sm:block"> por mês</span>
                      </div>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}

          {overview.alerts.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Atenção</CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="divide-y">
                  {overview.alerts.map((a, i) => (
                    <li key={i} className="py-3 first:pt-0 last:pb-0">
                      <p className="font-medium text-amber-600 dark:text-amber-400">{a.title}</p>
                      <p className="text-sm leading-relaxed text-muted-foreground">{a.text}</p>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}
        </>
      )}

      {(enabled || questions.length > 0) && (
        <Card>
          <CardHeader>
            <CardTitle>Pergunte</CardTitle>
          </CardHeader>
          <CardContent className="space-y-5">
            {enabled && <AskForm />}
            {questions.length > 0 && (
              <ul className="divide-y border-t">
                {questions.map((q) => (
                  <li key={q.id} className="space-y-1.5 py-4 last:pb-0">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                      <p className="min-w-0 font-medium wrap-anywhere">{q.question}</p>
                      <span className="text-xs text-muted-foreground">{when(q.createdAt)}</span>
                    </div>
                    {(q.content as unknown as Answer).paragraphs.map((p, i) => (
                      <p key={i} className="text-sm leading-relaxed">
                        {p}
                      </p>
                    ))}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}

      {enabled && (
        <p className="text-xs text-muted-foreground">
          Ao analisar ou perguntar, o app envia à Anthropic os totais por mês, as contas e caixinhas com os nomes que você cadastrou, e
          os gastos do cartão por loja. Senhas e números de cartão não são enviados. A análise pode errar na interpretação: confira antes de decidir.
        </p>
      )}
    </div>
  );
}
