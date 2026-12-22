"use server";
import { revalidatePath } from "next/cache";
import { guardAction } from "@/lib/action-guard";
import { analyzeOverview, answerQuestion } from "@/lib/analysis";
import { loadFacts } from "@/lib/analysis-data";
import { todayISOInSaoPaulo } from "@/lib/fatura";
import { prisma } from "@/lib/prisma";

export type AnalysisResult = { ok?: boolean; error?: string };

const NO_DATA = "Ainda não há lançamentos suficientes para analisar.";

/** Faz a análise geral e guarda. Em erro, a análise anterior continua na tela. */
export const runOverview = guardAction(async function runOverview(): Promise<AnalysisResult> {
  const today = todayISOInSaoPaulo();
  const facts = await loadFacts(today);
  if (!facts.some((f) => f.group === "Meses")) return { error: NO_DATA };
  const r = await analyzeOverview(facts, today);
  if ("error" in r) return { error: r.error };
  await prisma.aiAnalysis.create({ data: { content: r.data } });
  revalidatePath("/analise");
  return { ok: true };
});

export const askAboutFinances = guardAction(async function askAboutFinances(question: unknown): Promise<AnalysisResult> {
  const text = typeof question === "string" ? question.trim() : "";
  if (text.length < 5) return { error: "Escreva a pergunta." };
  if (text.length > 500) return { error: "Pergunta longa demais. Use até 500 caracteres." };
  const today = todayISOInSaoPaulo();
  const facts = await loadFacts(today);
  if (!facts.some((f) => f.group === "Meses")) return { error: NO_DATA };
  const r = await answerQuestion(facts, text, today);
  if ("error" in r) return { error: r.error };
  await prisma.aiAnalysis.create({ data: { question: text, content: r.data } });
  revalidatePath("/analise");
  return { ok: true };
});
