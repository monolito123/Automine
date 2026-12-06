/**
 * Conversa livre com IA (modelo falso no lugar do Workers AI): resposta com os dados do próprio cliente, ação do menu,
 * conferência de valores e links, tetos de uso e as dúvidas de quem ainda está no cadastro.
 */
import { describe, expect, it } from "vitest";
import type { AiLike } from "../src/app";
import { CHAT_DAILY_LIMIT, FOOTER, grounded } from "../src/bot/assistant";
import * as texts from "../src/bot/texts";
import { create } from "../src/db/orm";
import { Client, ClientStatus, LLMUsage, Notification, Opportunity, OpportunityStatus } from "../src/models";
import { ADMIN, CLIENT_WA, Harness, textsTo } from "./support/harness";
import { makeClient, OTHER_WA } from "./support/journey";

type Answer = { acao: string; resposta: string };

/** Workers AI falso: devolve a resposta dada e guarda o que recebeu. */
function fakeAi(answer: Answer | ((prompt: string) => Answer)): { ai: AiLike; prompts: string[] } {
  const prompts: string[] = [];
  const ai: AiLike = {
    run: async (_model: string, input: Record<string, unknown>) => {
      const messages = input.messages as { role: string; content: string }[];
      const prompt = messages.map((m) => m.content).join("\n");
      prompts.push(prompt);
      const out = typeof answer === "function" ? answer(prompt) : answer;
      return { choices: [{ message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 1200, completion_tokens: 60 } };
    },
  };
  return { ai, prompts };
}

async function withClient(answer: Answer | ((prompt: string) => Answer), status: string = ClientStatus.ACTIVE) {
  const { ai, prompts } = fakeAi(answer);
  const h = await Harness.create({ env: { LLM_ENABLED: "1" }, ai });
  const id = makeClient(h, status);
  h.q((s) => {
    s.add(
      create(Opportunity, {
        code: "OP-000900", client_id: id, front: "pagamentos", kind: "mdr", dedupe_key: "teste:mdr",
        title: "Reduzir as taxas da maquininha", monthly_saving: 1234.56, status: OpportunityStatus.ESTIMATED,
        calculation: [], baseline: {}, evidence: {},
      }),
    );
    s.get(Client, id)!.activated_at = h.now;
  });
  return { h, prompts };
}

describe("conversa livre com IA", () => {
  it("responde com os dados do próprio cliente e registra o custo", async () => {
    const { h, prompts } = await withClient({
      acao: "responder", resposta: "Encontrei uma economia de R$ 1.234,56 por mês na maquininha (OP-000900). Para autorizar, responda APROVO OP-000900.",
    });
    const out = textsTo(await h.send(CLIENT_WA, "quanto eu consigo economizar com vocês?"), CLIENT_WA);
    expect(out).toContain("Encontrei uma economia de R$ 1.234,56 por mês");
    expect(out).toContain(FOOTER);
    expect(prompts[0]).toContain("OP-000900 Reduzir as taxas da maquininha: estimada, R$ 1.234,56/mês");
    expect(prompts[0]).toContain("PADARIA PAO QUENTE LTDA");
    expect(prompts[0]).toContain("<mensagem>\nquanto eu consigo economizar com vocês?\n</mensagem>");
    const usage = h.q((s) => s.first(LLMUsage)!);
    expect([usage.purpose, usage.input_tokens]).toEqual(["conversa", 1200]);
    expect(usage.client_id).not.toBeNull();
  });

  it("valor inventado ou link de fora derruba a resposta", async () => {
    for (const resposta of ["Você vai economizar R$ 9.999,00 por mês!", "Veja as taxas em https://golpe.example.com/pix", "Sua taxa cai para 0,5%."]) {
      const { h } = await withClient({ acao: "responder", resposta });
      const out = textsTo(await h.send(CLIENT_WA, "me explica melhor isso aí"), CLIENT_WA);
      expect(out).toContain("Não entendi 🤔");
      expect(out).toContain(texts.MENU);
    }
  });

  it("frase com palavra do menu: a IA entende o pedido inteiro", async () => {
    const { h } = await withClient({ acao: "duvidas", resposta: "Posso explicar como funciona o encerramento." });
    const out = textsTo(await h.send(CLIENT_WA, "quero cancelar o contrato, como faço?"), CLIENT_WA);
    expect(out).toContain("Posso explicar como funciona o encerramento.");
    expect(out).toContain(texts.FAQ_MENU);
    expect(out).not.toContain("Aqui está o seu contrato");
    // mensagem curta continua nas palavras-chave, sem gastar IA
    const before = h.q((s) => s.count(LLMUsage));
    expect(textsTo(await h.send(CLIENT_WA, "contrato"), CLIENT_WA)).not.toContain("Posso explicar");
    expect(h.q((s) => s.count(LLMUsage))).toBe(before);
  });

  it("leva ao item do menu, respeitando a suspensão", async () => {
    let { h } = await withClient({ acao: "faturas", resposta: "Claro! Aqui estão suas faturas:" });
    let out = textsTo(await h.send(CLIENT_WA, "tenho algo pra pagar esse mês?"), CLIENT_WA);
    expect(out).toContain("Claro! Aqui estão suas faturas:");
    expect(out).toContain("fatura");

    ({ h } = await withClient({ acao: "economias", resposta: "" }, ClientStatus.LOCKED));
    out = textsTo(await h.send(CLIENT_WA, "quais as economias que vocês acharam?"), CLIENT_WA);
    expect(out).toContain("Atendimento suspenso");
    expect(out).not.toContain("OP-000900");

    ({ h } = await withClient({ acao: "especialista", resposta: "" }));
    out = textsTo(await h.send(CLIENT_WA, "preciso resolver um problema com o meu contrato, CPF 529.982.247-25"), CLIENT_WA);
    expect(out).toContain(texts.ASK_SPECIALIST);
    // a equipe vê a pergunta, com o CPF mascarado
    const note = h.q((s) => s.first(Notification, "kind = 'pedido_especialista'")!);
    expect(note.text).toContain("pediu um especialista: “preciso resolver um problema com o meu contrato, CPF ***.982.247-**”");
    expect(note.urgent).toBe(true);
  });

  it("ação fora da lista, sem IA ou passado o limite do dia: o menu de sempre", async () => {
    let { h } = await withClient({ acao: "aprovar", resposta: "Aprovado!" });
    expect(textsTo(await h.send(CLIENT_WA, "pode aprovar tudo pra mim"), CLIENT_WA)).toContain("Não entendi 🤔");
    expect(h.q((s) => s.first(Opportunity)!.status)).toBe(OpportunityStatus.ESTIMATED);

    const plain = await Harness.create(); // LLM_ENABLED=0
    makeClient(plain);
    expect(textsTo(await plain.send(CLIENT_WA, "quanto eu consigo economizar?"), CLIENT_WA)).toContain("Não entendi 🤔");

    ({ h } = await withClient({ acao: "responder", resposta: "Posso ajudar, sim. 🙂" }));
    for (let i = 0; i < CHAT_DAILY_LIMIT; i++) {
      expect(textsTo(await h.send(CLIENT_WA, `pode me ajudar com uma coisa ${i}?`), CLIENT_WA)).toContain("Posso ajudar, sim.");
    }
    expect(textsTo(await h.send(CLIENT_WA, "e mais uma coisa aqui?"), CLIENT_WA)).toContain("Não entendi 🤔");
    h.advance({ days: 1 });
    expect(textsTo(await h.send(CLIENT_WA, "e amanhã, pode me ajudar?"), CLIENT_WA)).toContain("Posso ajudar, sim.");
  });

  it("tira dúvidas de quem está no cadastro, sem dado de cliente", async () => {
    const { ai, prompts } = fakeAi((prompt) =>
      prompt.includes("quero falar com alguém")
        ? { acao: "especialista", resposta: "" }
        : { acao: "responder", resposta: "Você só paga comissão sobre a economia realizada: 15%, 25% ou 30%, conforme o plano." },
    );
    const h = await Harness.create({ env: { LLM_ENABLED: "1" }, ai });
    await h.send(OTHER_WA, "Oi");
    let out = textsTo(await h.send(OTHER_WA, "quanto custa o serviço de vocês?"), OTHER_WA);
    expect(out).toContain("Você só paga comissão sobre a economia realizada: 15%, 25% ou 30%");
    expect(out).toContain("Para começar, me envie o *CNPJ* da empresa.");
    expect(prompts[0]).toContain("Ainda não é cliente.");
    expect(prompts[0]).not.toContain("PADARIA");
    // CNPJ digitado errado continua com o pedido de sempre, sem IA
    expect(textsTo(await h.send(OTHER_WA, "11.222.333/0001-00"), OTHER_WA)).toContain("Não reconheci esse CNPJ");
    expect(prompts).toHaveLength(1);
    out = textsTo(await h.send(OTHER_WA, "quero falar com alguém da empresa antes"), OTHER_WA);
    expect(out).toContain(texts.ASK_SPECIALIST);
    expect(textsTo(h.outbox(), ADMIN) + h.q((s) => s.first(Notification, "kind = 'pedido_especialista'")!.text)).toContain(
      "ainda no cadastro, perguntou",
    );
  });
});

describe("conferência da resposta", () => {
  it("aceita só valores, percentuais e endereços que estão nos dados", () => {
    const known = "OP-1: R$ 1.234,56/mês. Plano Prata (25%). Contrato: https://automine.com.br/contrato/";
    expect(grounded("Economia de R$ 1.234,56 por mês, com comissão de 25%.", known)).toBe(true);
    expect(grounded("Economia de R$1234,56.", known)).toBe(true);
    expect(grounded("Economia de R$ 1.234,00.", known)).toBe(false);
    expect(grounded("Comissão de 20%.", known)).toBe(false);
    expect(grounded("Veja automine.com.br/contrato e assine em assinador.iti.br.", known)).toBe(true);
    expect(grounded("Veja em bit.ly/abc", known)).toBe(false);
    expect(grounded("Responda APROVO OP-1. Obrigado!", known)).toBe(true);
  });
});
