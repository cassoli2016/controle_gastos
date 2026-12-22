import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";

/**
 * Porta única para a API do Claude: um pedido, uma resposta no formato pedido.
 * O erro volta como mensagem pronta para a tela.
 */
const MODEL = "claude-opus-5-6";
/** Abaixo do maxDuration (120 s) das telas que chamam, para a mensagem de erro chegar. */
const TIMEOUT_MS = 100_000;

/** Sem chave os recursos somem da tela: as cópias do app não gastam na conta do dono. */
export function isClaudeEnabled(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
}

export async function askClaude<S extends z.ZodType>(opts: {
  /** Só para o log do servidor. */
  label: string;
  system: string;
  content: Anthropic.Beta.BetaContentBlockParam[];
  schema: S;
  /** O que dizer quando a resposta não coube, demorou demais ou veio inutilizável. */
  messages: { tooLong: string; timeout: string; unusable: string };
}): Promise<{ data: z.infer<S> } | { error: string }> {
  if (!isClaudeEnabled()) return { error: "Recurso não configurado (ANTHROPIC_API_KEY)." };
  // Sem nova tentativa automática: ela estouraria o tempo da função no servidor.
  const client = new Anthropic({ timeout: TIMEOUT_MS, maxRetries: 0 });

  let response;
  try {
    response = await client.beta.messages.parse({
      model: MODEL,
      max_tokens: 16000,
      // Recusa indevida do classificador: a API refaz em outro modelo na mesma chamada.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: opts.system,
      output_config: { effort: "medium", format: betaZodOutputFormat(opts.schema) },
      messages: [{ role: "user", content: opts.content }],
    });
  } catch (err) {
    // Só tipo e status no log: o conteúdo do pedido é financeiro.
    console.error(`[${opts.label}]`, err instanceof Error ? err.name : "erro", (err as { status?: number }).status ?? "");
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
      return { error: "A chave da API do Claude foi recusada. Confira a ANTHROPIC_API_KEY na Vercel." };
    }
    if (err instanceof Anthropic.RateLimitError) {
      return { error: "Limite de uso da API do Claude atingido. Tente de novo em alguns minutos." };
    }
    if (err instanceof Anthropic.APIConnectionTimeoutError) return { error: opts.messages.timeout };
    if (err instanceof Anthropic.APIConnectionError) {
      return { error: "Não consegui falar com a API do Claude. Tente de novo." };
    }
    if (err instanceof Anthropic.BadRequestError) {
      return { error: "A API do Claude recusou o pedido. Confira os créditos da conta no Console da Anthropic." };
    }
    return { error: opts.messages.unusable };
  }

  // Qualquer outro fim (recusa, corte, saída fora do formato) não é resposta confiável.
  if (response.stop_reason === "max_tokens") return { error: opts.messages.tooLong };
  if (response.stop_reason !== "end_turn" || !response.parsed_output) {
    console.error(`[${opts.label}] stop_reason:`, response.stop_reason);
    return { error: opts.messages.unusable };
  }
  return { data: response.parsed_output };
}
