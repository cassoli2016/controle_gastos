/**
 * Fatos numerados: a ponte entre os números do app e o texto do Claude.
 *
 * O modelo nunca escreve um valor. Ele escreve `{{F12}}` ou uma conta entre
 * fatos (`{{F12-800*6}}`, `{{%F3/F9}}`), e é aqui que o valor é calculado e
 * formatado. Texto com número solto que não veio dos dados nem da pergunta é
 * recusado — valor plausível e errado é o pior erro que esta tela pode cometer.
 *
 * Puro, sem prisma e sem rede.
 */
import { formatCents } from "@/lib/money";

export type Fact = {
  /** "F1", "F2"… */
  id: string;
  group: string;
  label: string;
  cents: number;
  /** Gasto MENSAL que a pessoa pode reduzir: só ele serve de base para economia. */
  cuttable: boolean;
};

export type NewFact = Omit<Fact, "id" | "cuttable"> & { cuttable?: boolean };

export function numberFacts(facts: NewFact[]): Fact[] {
  return facts.map((f, i) => ({ ...f, id: `F${i + 1}`, cuttable: f.cuttable === true }));
}

/** Uma linha por fato, do jeito que vai no pedido. */
export function factsAsText(facts: Fact[]): string {
  const out: string[] = [];
  let group = "";
  for (const f of facts) {
    if (f.group !== group) out.push(`\n## ${(group = f.group)}`);
    // Nome de loja é texto de terceiros: sem quebra de linha, não vira outro fato.
    const label = f.label.replace(/\s+/g, " ").replace(/[{}|]/g, " ");
    out.push(`${f.id} | ${label} | ${formatCents(f.cents)}${f.cuttable ? " | cortável" : ""}`);
  }
  return out.join("\n").trim();
}

const digits = (s: string) => s.replace(/[.,]+$/, "");

/** Números escritos num texto livre, em valor ("1.500,00" → 1500). */
function numbersIn(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of text.matchAll(/\d[\d.,]*/g)) {
    const raw = digits(m[0]);
    const n = Number(raw.includes(",") ? raw.replace(/\./g, "").replace(",", ".") : /^\d{1,3}(\.\d{3})+$/.test(raw) ? raw.replace(/\./g, "") : raw);
    if (Number.isFinite(n)) out.add(n);
  }
  // "2 mil", "1,5 mil"
  for (const m of text.matchAll(/(\d+(?:[.,]\d+)?)\s*mil\b/gi)) out.add(Number(m[1].replace(",", ".")) * 1000);
  return out;
}

/** Contagem pequena (meses, compras, dias): não é valor em dinheiro. */
const isSmallCount = (n: number) => Number.isInteger(n) && n >= 0 && n <= 120;

export type RenderContext = {
  facts: Map<string, Fact>;
  /** Números que a própria pessoa escreveu na pergunta. */
  allowed: Set<number>;
};

export function renderContext(facts: Fact[], question = ""): RenderContext {
  return { facts: new Map(facts.map((f) => [f.id, f])), allowed: numbersIn(question) };
}

/** Avalia + - * / e parênteses entre fatos (em reais) e números permitidos. null = inválida. */
export function evaluate(expr: string, ctx: RenderContext): number | null {
  const tokens = expr.match(/F\d+|\d+(?:\.\d+)?|[-+*/()]|\S/g) ?? [];
  let i = 0;
  const fail = () => {
    throw new Error("expressão inválida");
  };
  const factor = (): number => {
    const t = tokens[i++];
    if (t === "(") {
      const v = sum();
      if (tokens[i++] !== ")") fail();
      return v;
    }
    if (t === "-") return -factor();
    if (t && /^F\d+$/.test(t)) {
      const fact = ctx.facts.get(t);
      if (!fact) return fail()!;
      return fact.cents / 100;
    }
    if (t && /^\d/.test(t)) {
      const n = Number(t);
      if (!isSmallCount(n) && !ctx.allowed.has(n)) fail();
      return n;
    }
    return fail()!;
  };
  const product = (): number => {
    let v = factor();
    while (tokens[i] === "*" || tokens[i] === "/") v = tokens[i++] === "*" ? v * factor() : v / factor();
    return v;
  };
  const sum = (): number => {
    let v = product();
    while (tokens[i] === "+" || tokens[i] === "-") v = tokens[i++] === "+" ? v + product() : v - product();
    return v;
  };
  try {
    const v = sum();
    return i === tokens.length && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Troca as referências por valores e confere o resto do texto. null quando há
 * referência inválida ou número que não veio dos dados nem da pergunta.
 */
export function renderText(text: string, ctx: RenderContext): string | null {
  const TOKEN = /\{\{\s*(%?)\s*([^{}]+?)\s*\}\}/g;
  const rest = text.replace(TOKEN, " ");
  if (/[{}]/.test(rest)) return null;

  const known = new Set(ctx.allowed);
  for (const f of ctx.facts.values()) {
    // Número que faz parte de um nome citado ("Posto 500") não é valor.
    const name = f.label.split(",")[0].replace(/^(Loja|Grupo|Caixinha) /, "");
    for (const n of numbersIn(f.label)) if (rest.includes(name)) known.add(n);
  }
  for (const m of rest.matchAll(/(R\$\s*)?(\d[\d.,]*)(\s*%)?/g)) {
    const [n] = numbersIn(m[2]);
    const isMoney = Boolean(m[1]) || Boolean(m[3]) || /,\d{2}$/.test(digits(m[2]));
    const isYear = Number.isInteger(n) && n >= 2020 && n <= 2099;
    if (!(known.has(n) || (!isMoney && (isSmallCount(n) || isYear)))) return null;
  }

  let ok = true;
  const out = text.replace(TOKEN, (_, pct: string, expr: string) => {
    const v = evaluate(expr, ctx);
    if (v === null) {
      ok = false;
      return "";
    }
    return pct ? `${Math.round(v * 100)}%` : formatCents(Math.round(v * 100));
  });
  return ok ? out.replace(/\s+/g, " ").trim() : null;
}
