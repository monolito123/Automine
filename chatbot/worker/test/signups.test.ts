/**
 * Cadastros que não chegam ao contrato assinado: dados apagados depois de 90 dias sem resposta, com aviso, ou na hora
 * a pedido da pessoa (LGPD).
 */
import { beforeEach, expect, it } from "vitest";
import * as signups from "../src/bot/signups";
import { handleEvent } from "../src/bot/router";
import { create } from "../src/db/orm";
import { AuditLog, Client, ClientStatus, Contact, Contract, MessageLog, Notification } from "../src/models";
import { ADMIN, CLIENT_CPF, CLIENT_WA, Harness, textsTo } from "./support/harness";
import { CNPJ, CNPJ_DIGITS, count, day, onboard, OTHER_WA } from "./support/journey";

const NOTICE = "2027-02-23"; // primeiro dia útil a 7 dias do prazo: 02/12/2026 + 90 dias = 02/03/2027
const DUE = "2027-03-02";

let h: Harness;
beforeEach(async () => {
  h = await Harness.create();
});

function contractFiles(): string[] {
  return h.q((s) => s.all(Contract).map((r) => r.pdf_path!));
}

const notificationText = (kind: string) => h.q((s) => s.first(Notification, "kind = ?", kind)?.text ?? "");

it("cadastro parado é avisado e apagado depois de 90 dias", async () => {
  await onboard(h); // contrato enviado em 02/12/2026 e nunca devolvido
  const files = contractFiles();
  expect(files.length).toBeGreaterThan(0);
  expect(files.every((f) => h.sv.storage.exists(f))).toBe(true);
  expect(textsTo(await h.send(ADMIN, `/guardar ${CNPJ_DIGITS}`), ADMIN)).toContain("os dados saem em 02/03/2027");

  expect(textsTo(await day(h, "2027-02-22"), CLIENT_WA)).not.toContain("parado");
  const notice = textsTo(await day(h, NOTICE), CLIENT_WA);
  expect(notice).toContain("O cadastro da *Empresa Teste* na Automine está parado desde 02/12/2026");
  expect(notice).toContain("Falta só assinar o contrato AM-2026-000001 no gov.br");
  expect(notice).toContain("Se não houver resposta até 02/03/2027, apago os dados");
  expect(notice).toContain("*APAGAR*");
  const team = notificationText("cadastro_parado");
  expect(team).toContain("em 02/03/2027 saem os dados");
  expect(team).toContain(`/guardar ${CNPJ_DIGITS} <motivo>`);

  await day(h, "2027-03-01");
  expect(count(h, Client)).toBe(1); // o aviso dá 7 dias inteiros
  expect(textsTo(await day(h, DUE), CLIENT_WA)).toBe(""); // sai sem nova mensagem para a pessoa
  for (const model of [Client, Contact, Contract]) expect(count(h, model as typeof Client)).toBe(0);
  expect(files.some((f) => h.sv.storage.exists(f))).toBe(false); // o contrato com nome, CPF e e-mail saiu do armazenamento
  expect(count(h, MessageLog, "wa_id = ?", CLIENT_WA)).toBe(0);
  expect(count(h, AuditLog, "actor = ?", CLIENT_WA)).toBe(0); // a auditoria fica, sem o telefone
  expect(count(h, AuditLog, "actor = ? AND action = ?", signups.SUBJECT, "contrato_emitido")).toBe(1);
  const erased = h.q((s) => s.first(AuditLog, "action = ?", "cadastro_eliminado")!);
  expect(erased.details.cnpj).toBe(CNPJ_DIGITS);
  expect(erased.details.contratos).toBe(1);
  const texts = h.q((s) => s.all(Notification).map((n) => n.text));
  expect(texts.some((t) => t.includes("Fulano"))).toBe(false);
  expect(texts.some((t) => t.includes(`Cadastro ${CNPJ} apagado depois de 90 dias sem resposta`))).toBe(true);

  const out = await h.send(CLIENT_WA, "Oi"); // a pessoa volta: cadastro novo, do zero
  expect(textsTo(out, CLIENT_WA)).toContain("CNPJ");
  expect(h.q((s) => s.first(Contact, "wa_id = ?", CLIENT_WA)!.state)).toBe("aguardando_cnpj");
});

it("qualquer resposta recomeça o prazo", async () => {
  for (const text of ["Oi", CNPJ, "1", "Fulano de Tal", CLIENT_CPF]) await h.send(CLIENT_WA, text); // parou no e-mail
  const notice = textsTo(await day(h, NOTICE), CLIENT_WA);
  expect(notice).toContain("é só responder a pergunta abaixo");
  expect(notice).toContain("e-mail"); // repete a pergunta que ficou

  h.goto("2027-02-25");
  await h.send(CLIENT_WA, "pular");
  await day(h, DUE);
  expect(count(h, Client)).toBe(1);
  expect(h.q((s) => s.first(Client)!.profile)).not.toHaveProperty(signups.NOTICE_KEY); // aviso velho não vale mais
  expect(textsTo(await day(h, "2027-05-19"), CLIENT_WA)).toContain("até 26/05/2027"); // 25/02 + 90 dias, com aviso novo
});

it("guarda pedida pela equipe mantém os dados", async () => {
  await onboard(h);
  const reply = textsTo(await h.send(ADMIN, `/guardar ${CNPJ_DIGITS} cliente pediu para esperar o contador`), ADMIN);
  expect(reply).toContain("Nenhum dado de Empresa Teste será apagado");
  expect(textsTo(await day(h, NOTICE), CLIENT_WA)).not.toContain("parado");
  await day(h, DUE);
  expect(count(h, Client)).toBe(1);

  expect(textsTo(await h.send(ADMIN, `/guardar ${CNPJ_DIGITS} fim`), ADMIN)).toContain(
    "os prazos do cadastro parado (LGPD) voltam a valer",
  );
  expect(textsTo(await day(h, "2027-03-03"), CLIENT_WA)).toContain("até 10/03/2027"); // prazo vencido: 7 dias depois do aviso
  await day(h, "2027-03-10");
  expect(count(h, Client)).toBe(0);
});

it("a pessoa pode pedir para apagar na hora", async () => {
  const welcome = textsTo(await h.send(CLIENT_WA, "Oi"), CLIENT_WA);
  expect(welcome).toContain("apago os dados depois de 90 dias sem resposta; para apagar na hora, responda *APAGAR*");
  for (const text of [CNPJ, "1", "Fulano de Tal", CLIENT_CPF]) await h.send(CLIENT_WA, text);
  const out = await h.send(CLIENT_WA, "APAGAR");
  expect(textsTo(out, CLIENT_WA)).toContain("Pronto: apaguei os dados do cadastro");
  expect(count(h, Client)).toBe(0);
  expect(count(h, Contact)).toBe(0);
  const bodies = h.q((s) => s.all(MessageLog).map((m) => m.body || ""));
  expect(bodies.some((b) => b.includes(CLIENT_CPF) || b.includes("Fulano"))).toBe(false);
  expect(notificationText("cadastro_eliminado")).toContain("a pedido da pessoa (LGPD, art. 18)");
  const kept = h.q((s) => s.first(MessageLog, "wa_id = ?", signups.SUBJECT)!);
  expect(kept.body).toBeNull(); // do pedido fica só o identificador da mensagem
  await handleEvent(h.sv, { event: "message", id: kept.wa_message_id!, from: CLIENT_WA, type: "text", text: "APAGAR" });
  expect(h.outbox()).toEqual([]); // o gateway reenviou o pedido: não trata de novo
  expect(count(h, Contact)).toBe(0);

  await h.send(OTHER_WA, "Oi"); // só disse oi: some o número e a conversa
  expect(textsTo(await h.send(OTHER_WA, "apagar meus dados"), OTHER_WA)).toContain("apaguei este número");
  expect(count(h, Contact, "wa_id = ?", OTHER_WA)).toBe(0);
});

it("contrato assinado à espera da equipe não é apagado", async () => {
  const pdf = await onboard(h);
  const signed = await h.signAs(await h.fileBytes(pdf), "Beltrano Silva", "11144477735"); // outra pessoa assinou
  await h.send(CLIENT_WA, "", { data: signed, filename: "assinado.pdf" });
  expect(h.q((s) => s.first(Contract)!.status)).toBe("assinado");
  const out = await h.send(CLIENT_WA, "apagar");
  expect(textsTo(out, CLIENT_WA)).toContain("passei para a equipe");
  expect(textsTo(out, ADMIN)).toContain("contrato assinado à espera da conferência");
  await day(h, "2027-03-15");
  expect(count(h, Client)).toBe(1);
  expect(count(h, Contract)).toBe(1);
});

it("números que nunca confirmaram uma empresa saem em silêncio", async () => {
  await h.send(OTHER_WA, "Oi");
  h.q((s) => {
    // cliente ativo que não escreve há meses: nada muda
    const client = s.add(
      create(Client, {
        cnpj: "11444777000161", razao_social: "MERCADO BOM LTDA", status: ClientStatus.ACTIVE, fronts: [], profile: {}, company_data: {},
      }),
    );
    s.flush();
    s.add(create(Contact, { wa_id: CLIENT_WA, name: "Ciclano", client_id: client.id, state: "ativo", state_data: {}, last_inbound_at: h.now }));
  });
  expect(textsTo(await day(h, "2027-03-01"), OTHER_WA)).toBe(""); // 89 dias: ainda fica
  expect(count(h, Contact, "wa_id = ?", OTHER_WA)).toBe(1);
  expect(textsTo(await day(h, DUE), OTHER_WA)).toBe("");
  expect(count(h, Contact, "wa_id = ?", OTHER_WA)).toBe(0);
  expect(count(h, Contact, "wa_id = ?", CLIENT_WA)).toBe(1);
  expect(count(h, Client)).toBe(1);
  expect(h.q((s) => s.first(AuditLog, "action = ?", "contatos_eliminados")!.details)).toEqual({ quantidade: 1 });
});
