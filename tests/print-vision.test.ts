// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { isClaudeEnabled } from "@/lib/claude";
import { readCardPrints, sniffImageType } from "@/lib/print-vision";

/** Faz o papel da API do Claude: o SDK de verdade roda, só a rede é local. */
let server: Server;
let status = 200;
let reply: unknown;
let received: Record<string, unknown> | null = null;

const message = (text: string, stop_reason = "end_turn") => ({
  id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-6",
  content: text ? [{ type: "text", text }] : [],
  stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
});
const LINE = {
  image: 1, date: "2026-12-20", description: "Amazon", amount: "59,90", amount_is: "installment",
  kind: "purchase", installment_number: 2, installment_count: 5, doubt: null,
};
const images = [{ mediaType: "image/jpeg" as const, base64: "/9j/" }];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received = JSON.parse(body);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(() => {
  server.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "chave-de-teste");
  status = 200;
  received = null;
});

describe("readCardPrints", () => {
  it("transcreve as linhas e manda data e imagem", async () => {
    reply = message(JSON.stringify({ lines: [LINE, { ...LINE, installment_number: null, installment_count: null }] }));
    const r = await readCardPrints(images, "2026-12-22");
    expect(r).toEqual({
      lines: [
        {
          image: 1, dateISO: "2026-12-20", description: "Amazon", amountText: "59,90", amountIs: "installment",
          kind: "purchase", installment: { seq: 2, count: 5 }, doubt: null,
        },
        expect.objectContaining({ installment: null }),
      ],
    });
    expect(received).toMatchObject({ model: "claude-opus-5-6", fallbacks: "default" });
    expect(JSON.stringify(received)).toContain("Hoje é 2026-12-22");
  });

  it.each([
    ["refusal", ""],
    ["schema_enforcement_failed", ""],
    ["schema_enforcement_failed", '{"lines":[{"image'],
    ["max_tokens", '{"lines":[{"image'],
    ["end_turn", ""],
  ])("fim %s vira erro, nunca linhas", async (stop, text) => {
    reply = message(text, stop);
    expect(await readCardPrints(images, "2026-12-22")).toEqual({ error: expect.any(String) });
  });

  it.each([
    [401, /chave/],
    [429, /Limite de uso/],
    [400, /recusou/],
    [500, /Tente de novo/],
  ])("HTTP %i explica o que fazer", async (code, expected) => {
    status = code;
    reply = { type: "error", error: { type: "x", message: "x" } };
    const r = await readCardPrints(images, "2026-12-22");
    expect("error" in r && r.error).toMatch(expected);
  });

  it("sem chave não chama a API", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", " ");
    expect(isClaudeEnabled()).toBe(false);
    expect(await readCardPrints(images, "2026-12-22")).toEqual({ error: expect.stringContaining("ANTHROPIC_API_KEY") });
    expect(received).toBeNull();
  });
});

it("sniffImageType reconhece pela assinatura", () => {
  expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
  expect(sniffImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe("image/png");
  expect(sniffImageType(new TextEncoder().encode("RIFF0000WEBP"))).toBe("image/webp");
  expect(sniffImageType(new TextEncoder().encode("%PDF-1.7"))).toBeNull();
});
