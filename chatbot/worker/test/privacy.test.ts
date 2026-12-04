/**
 * Pedidos do titular (LGPD, arts. 18 e 19) em qualquer fase: resumo na hora, pedidos com prazo de 15 dias para a
 * equipe, lembretes e registro da resposta com /lgpd.
 */
import { beforeEach, describe, expect, it } from "vitest";
import * as privacy from "../src/bot/privacy";
import * as retention from "../src/bot/retention";
import { AuditLog, Client, ClientStatus } from "../src/models";
import { fmtDate } from "../src/timeutil";
import { ADMIN, CLIENT_WA, Harness, textsTo } from "./support/harness";
import { activate, clientRow, CNPJ, CNPJ_DIGITS, occurrences, pgdas, terminate } from "./support/journey";

const NEW_WA = "5511955554444";

let h: Harness;
beforeEach(async () => {
  h = await Harness.create();
});

describe("pedidos reconhecidos", () => {
  it.each([
    ["MEUS DADOS", privacy.ACCESS],
    ["lgpd", privacy.ACCESS],
    ["Quais dados vocês têm sobre mim?", privacy.ACCESS],
    ["vocês guardam meus dados?", privacy.ACCESS],
    ["Quero apagar meus dados", privacy.ERASURE],
    ["excluir meu cadastro, por favor", privacy.ERASURE],
    ["apagar", privacy.CLARIFY],
    ["corrigir e-mail novo@empresa.com.br", privacy.CORRECTION],
    ["preciso atualizar meus dados", privacy.CORRECTION],
    ["DECLARAÇÃO COMPLETA", privacy.DECLARATION],
    ["quero uma cópia dos meus dados", privacy.DECLARATION],
    ["mandei a declaração do imposto de renda", null],
    ["portabilidade do número de telefone", null],
    ["enviei meus dados ontem", null],
    ["quais documentos preciso enviar?", null],
    ["corrigir a fatura", null],
    ["1", null],
    ["", null],
  ])("%j → %j", (text, kind) => {
    expect(privacy.requestKind(text)).toBe(kind);
  });
});

it("o resumo sai na hora, mesmo com o atendimento suspenso", async () => {
  await activate(h);
  const out = textsTo(await h.send(CLIENT_WA, "MEUS DADOS"), CLIENT_WA);
  expect(out).toContain("*Seus dados na Automine* (resumo — LGPD, art. 19, I)");
  expect(out).toContain("• Nome: Fulano de Tal");
  expect(out).toContain("• CPF: ***.982.247-**");
  expect(out).not.toContain("52998224725");
  expect(out).toContain("• Contrato AM-");
  expect(out).toContain("assinado em");
  expect(out).toContain("Enquanto o contrato durar");
  expect(out).toContain("*APAGAR MEUS DADOS*");
  expect(h.q((s) => s.first(AuditLog, "action = ?", "lgpd_acesso"))).not.toBeNull();

  await h.send(ADMIN, `/bloquear ${CNPJ_DIGITS} teste de suspensão`);
  expect(clientRow(h).status).toBe(ClientStatus.LOCKED);
  expect(textsTo(await h.send(CLIENT_WA, "lgpd"), CLIENT_WA)).toContain("Seus dados na Automine");
});

it("pedido de eliminação com o contrato ativo: explicado, acompanhado, lembrado e encerrado", async () => {
  await activate(h);
  const out = await h.send(CLIENT_WA, "Quero apagar meus dados");
  const client = textsTo(out, CLIENT_WA);
  const team = textsTo(out, ADMIN);
  expect(client).toContain("Pedido de eliminação registrado (LGPD, art. 18, VI)");
  expect(client).toContain("art. 7º, V");
  expect(client).toContain("com 30 dias de aviso (cláusula 11)");
  expect(client).toContain("A equipe responde por aqui até 17/12/2026.");
  expect(team).toContain("pediu a eliminação dos dados (LGPD, art. 18, VI)");
  expect(team).toContain("Prazo: 17/12/2026");
  expect(team).toContain(`/lgpd ${CNPJ_DIGITS} ok`);

  const again = await h.send(CLIENT_WA, "apagar meus dados"); // repetido: mesmo pedido, sem novo aviso à equipe
  expect(textsTo(again, ADMIN)).toBe("");
  expect(textsTo(again, CLIENT_WA)).toContain("17/12/2026");
  expect(textsTo(await h.send(ADMIN, "/status"), ADMIN)).toContain("1 pedido(s) de titular (LGPD) em aberto");
  const listing = textsTo(await h.send(ADMIN, "/lgpd"), ADMIN);
  expect(listing).toContain("nº 1 eliminação, de Fulano de Tal");
  expect(listing).toContain("prazo 17/12/2026");

  const soon = textsTo(await h.runDays("2026-12-14"), ADMIN);
  expect(soon).toContain("vence em 17/12/2026 e segue sem resposta registrada");
  const late = textsTo(await h.runDays("2026-12-18"), ADMIN);
  expect(late).toContain("venceu em 17/12/2026");
  expect(late).not.toContain("vence em");

  const done = textsTo(await h.send(ADMIN, `/lgpd ${CNPJ_DIGITS} ok expliquei a cláusula 11 por telefone`), ADMIN);
  expect(done).toContain("Resposta registrada: nº 1 (eliminação).");
  expect(textsTo(await h.send(ADMIN, "/lgpd"), ADMIN)).toContain("Nenhum pedido de titular (LGPD) em aberto");
  expect(textsTo(await h.send(ADMIN, `/lgpd ${CNPJ_DIGITS}`), ADMIN)).toContain("respondido em 18/12/2026");
  expect(occurrences(textsTo(await h.runDays("2026-12-22"), ADMIN), "LGPD")).toBe(0);
});

it("cliente encerrado vê o que fica e até quando", async () => {
  await activate(h);
  await h.send(CLIENT_WA, "", { data: pgdas(), filename: "pgdas-outubro.pdf" });
  await terminate(h);
  const out = await h.send(CLIENT_WA, "Quero excluir meus dados");
  const client = textsTo(out, CLIENT_WA);
  const team = textsTo(out, ADMIN);
  const gone = fmtDate(retention.cleanupDate("2026-12-02"));
  expect(client).toContain("Contrato encerrado em 02/12/2026");
  expect(client).toContain(`• cópias operacionais: 1 documento — saem em ${gone}`);
  expect(client).toContain("• texto do histórico de mensagens: ");
  expect(client).toContain("mensagens — ficam até 02/12/2031");
  expect(client).toContain("pode sair antes: a equipe responde por aqui até 17/12/2026.");
  expect(team).toContain("Plano de guarda (cláusula 9.5)");
  expect(team).toContain("cópias operacionais");
});

it("declaração e correção vão para a equipe com os dados novos", async () => {
  await activate(h);
  let out = await h.send(CLIENT_WA, "DECLARAÇÃO COMPLETA");
  expect(textsTo(out, CLIENT_WA)).toContain("sai por aqui até 17/12/2026");
  expect(textsTo(out, ADMIN)).toContain(`/docs ${CNPJ_DIGITS}`);

  out = await h.send(CLIENT_WA, "corrigir e-mail novo@empresa.com.br");
  expect(textsTo(out, CLIENT_WA)).toContain("Pedido de correção registrado");
  expect(textsTo(out, ADMIN)).toContain("novo@empresa.com.br");
  out = await h.send(CLIENT_WA, "corrigir nome Fulano de Tal Souza"); // o dado certo também chega à equipe
  expect(textsTo(out, ADMIN)).toContain("Fulano de Tal Souza");
  const items = privacy.requestsOf(clientRow(h));
  expect(items.map((r) => [r.n, r.tipo])).toEqual([
    [1, privacy.DECLARATION],
    [2, privacy.CORRECTION],
  ]);
  expect(items[1]!.texto).toContain("novo@empresa.com.br | corrigir nome Fulano de Tal Souza");

  expect(textsTo(await h.send(ADMIN, `/lgpd ${CNPJ_DIGITS} ok 2 e-mail e nome trocados`), ADMIN)).toContain("nº 2 (correção)");
  const still = privacy.requestsOf(clientRow(h));
  expect(still[1]!.resposta?.nota).toBe("e-mail e nome trocados");
  expect(still[0]!.resposta).toBeFalsy();
});

it("antes de assinar, o cadastro continua com o próprio APAGAR e o próprio corrigir", async () => {
  expect(textsTo(await h.send(NEW_WA, "lgpd"), NEW_WA)).toContain("Sem empresa cadastrada");
  for (const text of ["Oi", CNPJ, "1", "Fulano de Tal"]) await h.send(CLIENT_WA, text);
  const summary = textsTo(await h.send(CLIENT_WA, "meus dados"), CLIENT_WA);
  expect(summary).toContain("Se o contrato não for assinado, saem em");
  expect(summary).toContain("Preparar e enviar o contrato");
  expect(textsTo(await h.send(CLIENT_WA, "quero excluir meus dados"), CLIENT_WA)).toContain("responda *APAGAR*");
  expect(h.q((s) => s.first(Client))).not.toBeNull(); // pedido amplo não apaga sem o APAGAR
  expect(privacy.requestKind("corrigir nome")).toBe(privacy.CORRECTION);
  expect(privacy.applies(clientRow(h), privacy.CORRECTION)).toBe(false); // o cadastro tem o próprio "corrigir"
});
