"use client";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Sparkles } from "lucide-react";
import { askAboutFinances, runOverview, type AnalysisResult } from "./actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** Chama a action e devolve a mensagem de erro (ou null), inclusive em queda de conexão. */
async function call(action: () => Promise<AnalysisResult>): Promise<string | null> {
  try {
    return (await action()).error ?? null;
  } catch {
    return "A análise não terminou. Confira a conexão e tente de novo.";
  }
}

export function RunButton({ again }: { again: boolean }) {
  const [pending, startTransition] = useTransition();
  return (
    <Button
      type="button"
      variant={again ? "outline" : "default"}
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          const error = await call(runOverview);
          if (error) toast.error(error);
          else toast.success("Análise pronta.");
        })
      }
    >
      <Sparkles className="size-4" />
      {pending ? "Analisando, até 1 minuto…" : again ? "Analisar de novo" : "Analisar minhas contas"}
    </Button>
  );
}

const EXAMPLES = ["Posso assumir uma parcela de R$ 800 por mês?", "Por que as caixinhas estão caindo?", "Qual mês vai ser o mais apertado?"];

export function AskForm() {
  const [question, setQuestion] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        startTransition(async () => {
          setError(null);
          const failure = await call(() => askAboutFinances(question));
          if (failure) setError(failure);
          else setQuestion("");
        });
      }}
    >
      <div className="flex gap-2">
        <Input
          aria-label="Sua pergunta"
          placeholder="Pergunte sobre as suas contas"
          maxLength={500}
          value={question}
          disabled={pending}
          onChange={(e) => setQuestion(e.target.value)}
        />
        <Button type="submit" disabled={pending || question.trim().length < 5}>
          {pending ? "Pensando…" : "Perguntar"}
        </Button>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        {EXAMPLES.map((q) => (
          <button
            key={q}
            type="button"
            disabled={pending}
            onClick={() => setQuestion(q)}
            className="rounded-full border px-3 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {q}
          </button>
        ))}
      </div>
    </form>
  );
}
