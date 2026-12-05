/**
 * Jornada completa pelo robô em memória (sem WhatsApp, sem rede, sem IA paga).
 *
 * Cadastro → contrato → assinatura gov.br (cadeia de teste) → documentos → economias → validação humana → aprovação →
 * implementação → fatura com PIX → pendências mensais, suspensão e liberação. Mais os comandos do administrador.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as texts from "../src/bot/texts";
import { handleEvent } from "../src/bot/router";
import { create } from "../src/db/orm";
import {
  Client, ClientStatus, Contact, Contract, Document, Invoice, Obligation, Opportunity, OpportunityStatus, Realization, Reference,
} from "../src/models";
import { crc16 } from "../src/pix";
import { addDays } from "../src/timeutil";
import { ADMIN, CLIENT_CPF, CLIENT_WA, fixtureText, Harness, show, START, textPdf, textsTo, type Sent } from "./support/harness";
import * as journey from "./support/journey";
import { CNPJ, CNPJ_DIGITS, das, fileIn, occurrences, OTHER_WA, pdfStart, pgdas } from "./support/journey";

// Erro simulado no cadastro: só liga dentro do teste de erros.
const boom = vi.hoisted(() => ({ on: false }));
vi.mock("../src/bot/onboarding", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/bot/onboarding")>();
  return {
    ...mod,
    handle: (...args: Parameters<typeof mod.handle>) => {
      if (boom.on) throw new Error("falha simulada");
      return mod.handle(...args);
    },
  };
});

let h: Harness;
beforeEach(async () => {
  boom.on = false;
  h = await Harness.create();
});

const clientRow = () => journey.clientRow(h);
const onboard = () => journey.onboard(h);
const activate = () => journey.activate(h);

// --------------------------------------------------------------------------- cadastro e contrato

describe("cadastro e contrato", () => {
  it("cadastro e assinatura gov.br ativam o cliente", async () => {
    expect(textsTo(await h.send(CLIENT_WA, "Oi"), CLIENT_WA)).toContain("CNPJ");
    expect(textsTo(await h.send(CLIENT_WA, CNPJ), CLIENT_WA)).toContain("Encontrei: *EMPRESA TESTE 11222333 LTDA*");
    expect(textsTo(await h.send(CLIENT_WA, "1"), CLIENT_WA)).toContain("nome completo"); // regime já veio da consulta
    expect(textsTo(await h.send(CLIENT_WA, "Fulano de Tal"), CLIENT_WA)).toContain("CPF");
    expect(textsTo(await h.send(CLIENT_WA, "123.456.789-00"), CLIENT_WA)).toContain("não parece válido");
    expect(textsTo(await h.send(CLIENT_WA, CLIENT_CPF), CLIENT_WA)).toContain("e-mail");
    expect(textsTo(await h.send(CLIENT_WA, "fulano@exemplo.com.br"), CLIENT_WA)).toContain("modelo de comissão");
    const summary = textsTo(await h.send(CLIENT_WA, "prata"), CLIENT_WA);
    expect(summary).toContain("Prata (25%)");
    expect(summary).toContain("***.982.247-**");
    const out = await h.send(CLIENT_WA, "1");
    const pdf = fileIn(out);
    expect(pdf.filename).toBe("Contrato-Automine-AM-2026-000001.pdf");
    expect(pdfStart(await h.fileBytes(pdf))).toBe("%PDF-");
    expect(textsTo(out, CLIENT_WA)).toContain("assinador.iti.br");
    expect(clientRow().status).toBe(ClientStatus.AWAITING_SIGNATURE);

    expect(textsTo(await h.send(CLIENT_WA, "2"), CLIENT_WA).toLowerCase()).toContain("nível");
    const photo = new Uint8Array(Buffer.from("\x89PNG....", "latin1"));
    expect(textsTo(await h.send(CLIENT_WA, "", { data: photo, filename: "foto.png" }), CLIENT_WA)).toContain("arquivo PDF");

    const signed = await h.signAs(await h.fileBytes(pdf), "Fulano de Tal", CLIENT_CPF);
    const done = await h.send(CLIENT_WA, "", { data: signed, filename: "Contrato-assinado.pdf" });
    const clientMsgs = textsTo(done, CLIENT_WA);
    expect(clientMsgs).toContain("Contrato validado!");
    expect(clientMsgs).toContain("Diagnóstico inicial");
    expect(clientMsgs).toContain("*Menu*");
    const adminMsgs = done.filter((m) => m.to === ADMIN);
    expect(adminMsgs.some((m) => show(m).includes("Cliente ativo") && show(m).includes("VALIDADA"))).toBe(true);
    expect(adminMsgs.some((m) => m.isFile && m.filename!.endsWith("-assinado.pdf"))).toBe(true);
    expect(clientRow().status).toBe(ClientStatus.ACTIVE);
    const contract = h.q((s) => s.first(Contract)!);
    expect(contract.status).toBe("validado");
    expect(contract.validation.nivel).toBe("validada");
    expect(contract.signer_cpf).toBe(CLIENT_CPF);
  });

  it("assinatura de outra pessoa espera o administrador", async () => {
    const pdf = await onboard();
    const signed = await h.signAs(await h.fileBytes(pdf), "Beltrano Silva", "11144477735");
    const out = await h.send(CLIENT_WA, "", { data: signed, filename: "assinado.pdf" });
    expect(textsTo(out, CLIENT_WA)).toContain("conferindo a assinatura");
    expect(textsTo(out, ADMIN)).toContain(`/ativar ${CNPJ_DIGITS}`);
    expect(textsTo(await h.send(CLIENT_WA, "oi"), CLIENT_WA)).toContain("em conferência");

    const ok = await h.send(ADMIN, `/ativar ${CNPJ_DIGITS}`);
    expect(textsTo(ok, CLIENT_WA)).toContain("Contrato validado!");
    expect(clientRow().status).toBe(ClientStatus.ACTIVE);
  });

  it("arquivo assinado de outro documento é recusado", async () => {
    await onboard();
    const signed = await h.signAs(textPdf("Outro documento qualquer ".repeat(20)), "Fulano de Tal", CLIENT_CPF);
    const out = await h.send(CLIENT_WA, "", { data: signed, filename: "assinado.pdf" });
    expect(textsTo(out, CLIENT_WA)).toContain("não consegui aceitar a assinatura");
    expect(clientRow().status).toBe(ClientStatus.AWAITING_SIGNATURE);
    expect(h.q((s) => s.first(Contract)!).status).toBe("enviado");
  });

  it("o administrador pode recusar uma assinatura", async () => {
    const pdf = await onboard();
    const signed = await h.signAs(await h.fileBytes(pdf), "Beltrano Silva", "11144477735");
    await h.send(CLIENT_WA, "", { data: signed, filename: "assinado.pdf" });
    const out = await h.send(ADMIN, `/recusar ${CNPJ_DIGITS} assinado por pessoa sem poderes de representação`);
    expect(textsTo(out, CLIENT_WA)).toContain("não pôde aceitar");
    expect(clientRow().status).toBe(ClientStatus.AWAITING_SIGNATURE);
  });
});

// --------------------------------------------------------------------------- documentos, análise e negociação

describe("documentos, análise e negociação", () => {
  it("documentos, análise, validação e aprovação tácita", async () => {
    await activate();
    const replies = [
      await h.sendFile(CLIENT_WA, "maquininha_stone.csv", "", "vendas-stone.csv"),
      await h.sendFile(CLIENT_WA, "nfe_compra.xml"),
      await h.send(CLIENT_WA, "", { data: pgdas(), filename: "PGDAS-10-2026.pdf" }),
      await h.send(CLIENT_WA, "", { data: das(), filename: "DAS.pdf" }),
      await h.send(CLIENT_WA, "", { data: textPdf(fixtureText("energia_2026_10.txt")), filename: "luz.pdf" }),
    ];
    for (const msg of replies) expect(textsTo(msg, CLIENT_WA)).toContain("✅");
    expect(textsTo(await h.sendFile(CLIENT_WA, "nfe_compra.xml"), CLIENT_WA)).toContain("já tinha chegado");
    h.advance({ seconds: 5 });
    await h.tick();
    expect(textsTo(h.outbox(), CLIENT_WA)).not.toContain("Encontrei"); // espera mais arquivos antes de analisar
    h.advance({ seconds: 60 });
    await h.tick();
    const out = h.outbox();
    const report = textsTo(out, CLIENT_WA);
    expect(report).toContain("Encontrei");
    expect(report).toContain("OP-0000");
    expect(textsTo(out, ADMIN)).toContain("economia(s) encontrada(s)");

    const opps = h.q((s) => s.all(Opportunity));
    let mdr = opps.find((o) => o.kind === "mdr")!;
    expect(mdr.status).toBe(OpportunityStatus.IN_VALIDATION); // depende de negociação: vai para a equipe

    const proposal = await h.send(ADMIN, `/proposta ${mdr.code} debito=0,99 vista=2,49 2a6=2,99 7a12=3,49 Stone reduziu`);
    expect(textsTo(proposal, CLIENT_WA)).toContain("validada pela equipe");
    expect(textsTo(proposal, CLIENT_WA)).toContain("cláusula 6.2");
    mdr = h.q((s) => s.get(Opportunity, mdr.id)!);
    expect(mdr.status).toBe(OpportunityStatus.VALIDATED);
    expect(mdr.validated_monthly).toBeGreaterThan(0);
    expect(mdr.calculation.some((line) => line.includes("Débito"))).toBe(true);
    expect(textsTo(await h.send(CLIENT_WA, `DETALHES ${mdr.code}`), CLIENT_WA)).toContain("Memória de cálculo");

    const other = opps.find((o) => o.status === OpportunityStatus.ESTIMATED)!;
    expect(textsTo(await h.send(CLIENT_WA, `RECUSO ${other.code}`), CLIENT_WA)).toContain("não vamos seguir");
    expect(h.q((s) => s.get(Opportunity, other.id)!).status).toBe(OpportunityStatus.DISCARDED);

    const deadline: string = mdr.evidence.validacao.prazo_aprovacao;
    await h.runDays(deadline);
    expect(h.q((s) => s.get(Opportunity, mdr.id)!).status).toBe(OpportunityStatus.VALIDATED); // ainda no prazo
    const sent = await h.runDays(addDays(deadline, 3));
    expect(textsTo(sent, CLIENT_WA)).toContain("foi aprovada (cláusula 6.2");
    mdr = h.q((s) => s.get(Opportunity, mdr.id)!);
    expect(mdr.status).toBe(OpportunityStatus.APPROVED);
    expect(String(mdr.evidence.aprovacao.forma).startsWith("tácita")).toBe(true);

    const impl = await h.send(ADMIN, `/implementado ${mdr.code} 2026-12`);
    expect(textsTo(impl, CLIENT_WA)).toContain("Economia implementada");
    mdr = h.q((s) => s.get(Opportunity, mdr.id)!);
    expect(mdr.status).toBe(OpportunityStatus.IMPLEMENTED);
    expect(mdr.evidence.captura_inicio).toBe("2026-12");
  });

  it("o cliente aprova e vê as economias", async () => {
    await activate();
    await h.send(CLIENT_WA, "", { data: das(), filename: "DAS.pdf" }); // DAS com multa: economia imediata
    h.advance({ seconds: 60 });
    await h.tick();
    expect(textsTo(h.outbox(), CLIENT_WA)).toContain("Multas e juros");
    const out = await h.send(CLIENT_WA, "aprovo");
    expect(textsTo(out, CLIENT_WA)).toContain("*Aprovado!*");
    expect(textsTo(out, ADMIN)).toContain("Cliente aprovou");
    expect(textsTo(await h.send(CLIENT_WA, "2"), CLIENT_WA)).not.toContain("Implementadas");
    expect(textsTo(await h.send(CLIENT_WA, "minhas economias"), CLIENT_WA).toLowerCase()).toContain("aprovada");
  });
});

// --------------------------------------------------------------------------- faturamento

function implementedOpportunity(monthly = 1000, start = "2026-12"): string {
  return h.q((s) => {
    const client = s.first(Client)!;
    const opp = s.add(
      create(Opportunity, {
        code: "OP-000900", client_id: client.id, front: "pagamentos", kind: "mdr", dedupe_key: "teste:mdr",
        title: "Reduzir as taxas da maquininha", monthly_saving: monthly, status: OpportunityStatus.IMPLEMENTED,
        implemented_at: h.now, evidence: { captura_inicio: start }, calculation: [], baseline: {},
      }),
    );
    return opp.code;
  });
}

describe("faturamento", () => {
  it("fatura mensal com PIX, contestação, cancelamento, reemissão e pagamento", async () => {
    await activate();
    implementedOpportunity();
    await h.send(ADMIN, `/dispensar ${CNPJ_DIGITS} guias`); // foco no faturamento
    await h.send(ADMIN, `/dispensar ${CNPJ_DIGITS} faturamento`);
    const sent = await h.runDays("2027-01-11"); // 5º dia útil de janeiro = 08/01; fatura no dia útil seguinte
    const pdf = sent.find((m) => m.isFile && m.to === CLIENT_WA)!;
    expect(pdf.filename).toBe("Fatura-FAT-2027-000001.pdf");
    expect(pdfStart(await h.fileBytes(pdf))).toBe("%PDF-");
    const text = textsTo(sent, CLIENT_WA);
    expect(text).toContain("R$ 250,00");
    expect(text).toContain("CONTESTO");
    const payload = sent.find((m) => m.to === CLIENT_WA && (m.text || "").startsWith("000201"))!.text!;
    expect(crc16(payload.slice(0, -4))).toBe(payload.slice(-4));
    expect(payload).toContain("250.00");

    expect(textsTo(await h.send(CLIENT_WA, "pix"), CLIENT_WA)).toContain(payload);
    const contest = await h.send(CLIENT_WA, "contesto a taxa nova só começou no meio de dezembro");
    expect(textsTo(contest, CLIENT_WA)).toContain("conciliação");
    expect(textsTo(contest, ADMIN)).toContain("contestada");

    expect(textsTo(await h.send(ADMIN, "/cancelar FAT-2027-1 economia de dezembro foi parcial"), CLIENT_WA)).toContain("cancelada");
    expect(textsTo(await h.send(ADMIN, "/realizado OP-900 600 2026-12 medido no extrato de dezembro"), ADMIN)).toContain("R$ 600,00");
    expect(textsTo(await h.send(ADMIN, `/fatura ${CNPJ_DIGITS} 2026-12`), CLIENT_WA)).toContain("R$ 150,00");
    const inv = h.q((s) => s.all(Invoice, "1=1 ORDER BY id DESC")[0]!);
    expect(inv.code).toBe("FAT-2027-000002");
    expect(inv.amount).toBe(150);
    expect(inv.details.canceladas).toHaveLength(1);
    const real = h.q((s) => s.first(Realization)!);
    expect(real.method).toBe("medida");
    expect(real.invoice_id).toBe(inv.id);

    expect(textsTo(await h.send(ADMIN, "/pago FAT-2027-2"), CLIENT_WA)).toContain("confirmado");
    expect(h.q((s) => s.get(Invoice, inv.id)!).status).toBe("paga");
  });

  it("lembretes de fatura vencida", async () => {
    await activate();
    implementedOpportunity();
    for (const req of ["guias", "faturamento"]) await h.send(ADMIN, `/dispensar ${CNPJ_DIGITS} ${req}`);
    await h.runDays("2027-01-11");
    const inv = h.q((s) => s.first(Invoice)!);
    const sent = await h.runDays(addDays(inv.due_date!, 16));
    const text = textsTo(sent, CLIENT_WA);
    expect(occurrences(text, `A fatura ${inv.code}`)).toBeGreaterThanOrEqual(2);
    expect(text).toContain("cláusula 8.5");
    expect(textsTo(sent, ADMIN)).toContain("dias de atraso");
    expect(h.q((s) => s.first(Invoice)!).status).toBe("vencida");
  });
});

// --------------------------------------------------------------------------- pendências mensais

describe("pendências mensais", () => {
  it("documentos do mês em falta suspendem; entregues, liberam", async () => {
    await activate();
    expect(textsTo(await h.runDays("2027-01-07"), CLIENT_WA)).toContain("📅 Lembrete");
    expect(textsTo(await h.runDays("2027-01-08"), CLIENT_WA)).toContain("Hoje é o último dia");
    expect(textsTo(await h.runDays("2027-01-11"), CLIENT_WA)).toContain("Notificação — documentos em atraso");
    expect(textsTo(await h.runDays("2027-01-18"), CLIENT_WA)).toContain("⛔ *Atendimento suspenso*");
    expect(clientRow().status).toBe(ClientStatus.LOCKED);

    expect(textsTo(await h.send(CLIENT_WA, "2"), CLIENT_WA)).toContain("suspenso");
    expect(textsTo(await h.send(CLIENT_WA, "6"), CLIENT_WA)).toContain(texts.ASK_SPECIALIST);

    const first = await h.send(CLIENT_WA, "", { data: pgdas("11"), filename: "PGDAS-11-2026.pdf" }); // declarado em dezembro
    expect(textsTo(first, CLIENT_WA)).toContain("pendência do mês cumprida");
    expect(clientRow().status).toBe(ClientStatus.LOCKED);
    const second = await h.send(CLIENT_WA, "", { data: das("Novembro", "11"), filename: "DAS-11-2026.pdf" }); // pago em dezembro
    expect(textsTo(second, CLIENT_WA)).toContain("Acesso liberado");
    expect(clientRow().status).toBe(ClientStatus.ACTIVE);
    expect(h.q((s) => s.all(Obligation, "status = 'pendente'"))).toEqual([]);
  });

  it("bloqueio manual não é liberado por documentos", async () => {
    await activate();
    await h.send(ADMIN, `/bloquear ${CNPJ_DIGITS} pagamento em atraso`);
    expect(clientRow().status).toBe(ClientStatus.LOCKED);
    await h.send(CLIENT_WA, "", { data: pgdas("11"), filename: "PGDAS.pdf" });
    expect(clientRow().status).toBe(ClientStatus.LOCKED);
    const out = await h.send(ADMIN, `/desbloquear ${CNPJ_DIGITS}`);
    expect(textsTo(out, CLIENT_WA)).toContain("Acesso liberado");
    expect(clientRow().status).toBe(ClientStatus.ACTIVE);
  });
});

// --------------------------------------------------------------------------- administrador

describe("administrador", () => {
  it("comandos do administrador", async () => {
    await activate();
    const adminSays = async (text: string) => textsTo(await h.send(ADMIN, text), ADMIN);
    expect(await adminSays("/ajuda")).toContain("/validar");
    expect(await adminSays("/status")).toContain("Clientes");
    expect(await adminSays("/clientes ativos")).toContain("#1");
    expect(await adminSays(`/cliente ${CNPJ_DIGITS}`)).toContain("11.222.333/0001-81");
    expect(await adminSays(`/docs ${CNPJ_DIGITS}`)).toContain("contrato_assinado");
    expect((await h.send(ADMIN, "/doc 1")).some((m) => m.isFile)).toBe(true);
    expect((await h.send(ADMIN, `/contrato ${CNPJ_DIGITS}`)).some((m) => m.isFile)).toBe(true);
    expect(await adminSays("/ref taxa_alvo")).toContain("taxa_alvo.debito");
    await h.send(ADMIN, "/ref taxa_alvo.debito 0,95 proposta Stone dez/26");
    const ref = h.q((s) => s.first(Reference, "category = ? AND key = ?", "taxa_alvo", "debito")!);
    expect(ref.value).toBe(0.95);
    expect(ref.source).toBe("proposta Stone dez/26");
    const custos = await adminSays("/custos");
    expect(custos).toContain("IA para documentos difíceis: desligada");
    expect(custos).toContain("Limites: US$ 2,00/dia · US$ 1,00/cliente/mês");
    expect(textsTo(await h.send(ADMIN, `/msg ${CNPJ_DIGITS} Olá do time Automine`), CLIENT_WA)).toContain("Olá do time");
    expect(await adminSays("/xyz")).toContain("Não conheço o comando");
    expect(await adminSays("bom dia")).toContain("/ajuda");
    expect(await adminSays("/validar OP-999")).toContain("⚠️");
    expect(await adminSays("/cliente 99.999.999/0001-91")).toContain("⚠️");

    await h.send(ADMIN, `/pausar ${CLIENT_WA} 2`);
    expect(await h.send(CLIENT_WA, "oi")).toEqual([]);
    await h.send(ADMIN, `/retomar ${CLIENT_WA}`);
    expect(textsTo(await h.send(CLIENT_WA, "oi"), CLIENT_WA)).toContain("*Menu*");

    await h.send(ADMIN, `/exigir ${CNPJ_DIGITS} energia`);
    await h.send(ADMIN, `/dispensar ${CNPJ_DIGITS} guias`);
    const reqs: string[] = clientRow().profile.requirements;
    expect(reqs).toContain("conta_energia");
    expect(reqs).not.toContain("guias_impostos");

    const docPdf = textPdf("Relatório interno sem formato conhecido ".repeat(10));
    const out = await h.send(ADMIN, `/anexar ${CNPJ_DIGITS} conta_energia 2026-12`, { data: docPdf, filename: "conta-dez.pdf" });
    expect(textsTo(out, ADMIN)).toContain("Anexado");
    const docId = h.q((s) => Math.max(...s.all(Document).map((d) => d.id)));
    expect(await adminSays(`/doc ${docId} tipo conta_energia 2026-12`)).toContain("confirmado como conta_energia");
  });

  it("conversa consigo mesmo do número do robô vale como administrador; resumo", async () => {
    await activate();
    const me = "5511911468446";
    h.sv.state.set("me", me);
    expect(textsTo(await h.send(me, "/status", { selfChat: true }), me)).toContain("Clientes");
    await h.send(CLIENT_WA, "especialista"); // urgente: vai na hora
    await h.send(ADMIN, `/msg ${CNPJ_DIGITS} teste`);
    const digest = textsTo(await h.send(ADMIN, "/resumo"), ADMIN);
    expect(digest.includes("Resumo") || digest.includes("Nenhum aviso")).toBe(true);
  });

  it("resposta de alguém da equipe pelo celular pausa o robô", async () => {
    await activate();
    await h.humanReply(CLIENT_WA);
    expect(await h.send(CLIENT_WA, "oi, tudo bem?")).toEqual([]);
    h.advance({ minutes: h.sv.settings.human_pause_minutes + 1 });
    expect(textsTo(await h.send(CLIENT_WA, "oi"), CLIENT_WA)).toContain("*Menu*");
  });

  it("segundo número é vinculado pelo administrador", async () => {
    await activate();
    await h.send(OTHER_WA, "oi");
    const out = await h.send(OTHER_WA, CNPJ);
    expect(textsTo(out, OTHER_WA)).toContain("outro número");
    expect(textsTo(out, ADMIN)).toContain(`/vincular ${OTHER_WA} ${CNPJ_DIGITS}`);
    const linked = await h.send(ADMIN, `/vincular ${OTHER_WA} ${CNPJ_DIGITS}`);
    expect(textsTo(linked, OTHER_WA)).toContain("Acesso autorizado");
    expect(textsTo(await h.send(OTHER_WA, "2"), OTHER_WA)).toContain("Ainda não encontrei");
    const contact = h.q((s) => s.first(Contact, "wa_id = ?", OTHER_WA)!);
    expect(contact.client_id).toBe(clientRow().id);
    expect(contact.is_primary).toBe(false);
  });
});

// --------------------------------------------------------------------------- robustez

describe("robustez", () => {
  it("eventos repetidos são ignorados", async () => {
    const payload = { event: "message", id: "ABC123", from: CLIENT_WA, type: "text", text: "oi" };
    await handleEvent(h.sv, payload);
    expect(h.outbox().length).toBeGreaterThan(0);
    await handleEvent(h.sv, payload);
    expect(h.outbox()).toEqual([]);
  });

  it("erros chegam ao cliente e à equipe", async () => {
    boom.on = true;
    const out = await h.send(CLIENT_WA, "oi");
    expect(textsTo(out, CLIENT_WA)).toContain(texts.ERROR);
    expect(textsTo(out, ADMIN)).toContain("falha simulada");
  });

  it("áudio e mensagens que o robô não lê", async () => {
    expect(textsTo(await h.send(CLIENT_WA, "", { kind: "audio" }), CLIENT_WA)).toContain(texts.AUDIO);
    expect(textsTo(await h.send(CLIENT_WA, "stickerMessage", { kind: "unsupported" }), CLIENT_WA)).toContain(texts.UNSUPPORTED);
  });

  it("o relógio do teste é o do robô", () => {
    expect(h.sv.now()).toBe(START);
    expect(h.sv.today()).toBe("2026-12-02");
  });
});
