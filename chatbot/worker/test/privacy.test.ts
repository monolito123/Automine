/**
 * Pedidos do titular (LGPD, arts. 18 e 19) em qualquer fase: resumo na hora, declaração completa (PDF e cópia em JSON)
 * e cópia dos documentos na hora, pedidos com prazo de 15 dias para a equipe, lembretes e registro da resposta com /lgpd.
 */
import { beforeEach, describe, expect, it } from "vitest";
import * as privacy from "../src/bot/privacy";
import * as retention from "../src/bot/retention";
import { create } from "../src/db/orm";
import { AuditLog, Client, ClientStatus, Contact, Document } from "../src/models";
import { fmtDate } from "../src/timeutil";
import { ADMIN, CLIENT_WA, Harness, textsTo, type Sent } from "./support/harness";
import { activate, clientRow, CNPJ, CNPJ_DIGITS, occurrences, onboard, OTHER_WA, pgdas, terminate } from "./support/journey";
import { pageTexts } from "./support/pdftext";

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
    ["CÓPIA DOS DOCUMENTOS", privacy.DOC_COPY],
    ["cópia dos meus documentos.", privacy.DOC_COPY],
    ["Pode me mandar a cópia dos documentos que enviei?", privacy.DOC_COPY],
    ["quero receber cópia dos arquivos", privacy.DOC_COPY],
    ["segue a cópia dos documentos", null],
    ["vou mandar a cópia dos documentos amanhã", null],
    ["preciso enviar cópia dos documentos?", null],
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

const filesTo = (out: Sent[], wa: string): Sent[] => out.filter((m) => m.to === wa && m.isFile);
const textOf = async (sent: Sent): Promise<string> => new TextDecoder().decode(await h.fileBytes(sent));
const pdfText = async (sent: Sent): Promise<string> => pageTexts(await h.fileBytes(sent)).join(" ");

describe("declaração completa (art. 19, II)", () => {
  it("sai na hora, em PDF e com a cópia eletrônica, e o pedido fica respondido", async () => {
    await activate(h);
    await h.send(CLIENT_WA, "", { data: pgdas(), filename: "pgdas-outubro.pdf" });
    const out = await h.send(CLIENT_WA, "DECLARAÇÃO COMPLETA");
    const client = textsTo(out, CLIENT_WA);
    expect(client).toContain("*Declaração completa dos seus dados* (LGPD, art. 19, II) — pedido nº 1");
    expect(client).toContain("responda *CÓPIA DOS DOCUMENTOS*");
    const [pdf, json] = filesTo(out, CLIENT_WA);
    expect([pdf!.filename, json!.filename]).toEqual([
      `declaracao-de-dados-${CNPJ_DIGITS}-2026-12-02.pdf`,
      `copia-dos-dados-${CNPJ_DIGITS}-2026-12-02.json`,
    ]);

    const text = await pdfText(pdf!);
    expect(text).toContain("Declaração completa dos seus dados");
    expect(text).toContain("Pedido nº 1 · 02/12/2026");
    expect(text).toContain("CPF ***.982.247-** Informado por você nesta conversa; conferido no certificado da assinatura gov.br");
    expect(text).not.toContain("52998224725");
    expect(text).toContain("E-mail nenhum — —"); // a inexistência de registro também se declara
    expect(text).toContain("Enviados pela conversa: 2 por você e 0 por outros números da empresa");
    expect(text).toContain("Faturas nenhuma");
    expect(text).toContain("(cláusula 5.3)");
    expect(text).toContain("(LGPD, art. 20)");
    expect(text).toContain("Enquanto o contrato durar.");
    expect(text).toContain(`Junto com esta declaração vai o arquivo ${json!.filename}`);

    const copy = JSON.parse(await textOf(json!));
    expect(copy.titular.cpf).toBe("52998224725"); // a cópia é da própria pessoa: vai completa
    expect(copy.contratos[0].assinante.cpf).toBe("52998224725");
    expect(copy.documentos.map((d: { arquivo: string; enviado_por: string }) => [d.arquivo, d.enviado_por])).toEqual([
      ["contrato-assinado.pdf", "você"],
      ["pgdas-outubro.pdf", "você"],
    ]);
    expect(copy.mensagens.at(-1)).toMatchObject({ sentido: "recebida", texto: "DECLARAÇÃO COMPLETA" });
    expect(copy.mensagens.map((m: { texto: string }) => m.texto)).toContain("***.982.247-**"); // como está guardado
    expect(copy.pedidos_lgpd).toEqual([
      { numero: 1, tipo: "declaração completa", em: "2026-12-02", prazo: "2026-12-17", texto: "DECLARAÇÃO COMPLETA", respondido_em: "2026-12-02" },
    ]);

    const [req] = privacy.requestsOf(clientRow(h));
    expect(req!.resposta).toMatchObject({ em: "2026-12-02", por: "sistema" });
    const team = textsTo(out, ADMIN);
    expect(team).toContain("o pedido nº 1 ficou registrado como respondido");
    expect(filesTo(out, ADMIN).map((m) => m.filename)).toEqual([pdf!.filename]);
    expect(textsTo(await h.send(ADMIN, "/lgpd"), ADMIN)).toContain("Nenhum pedido de titular (LGPD) em aberto");
    expect(textsTo(await h.send(ADMIN, `/lgpd ${CNPJ_DIGITS}`), ADMIN)).toContain("respondido em 02/12/2026 (pelo robô)");
  });

  it("pedido repetido em 24 horas recebe os mesmos arquivos; 30 dias depois eles saem", async () => {
    await activate(h);
    const first = filesTo(await h.send(CLIENT_WA, "DECLARAÇÃO COMPLETA"), CLIENT_WA);
    h.advance({ hours: 3 });
    const again = await h.send(CLIENT_WA, "quero a declaração completa dos meus dados");
    expect(textsTo(again, CLIENT_WA)).toContain("Reenviando a declaração do pedido nº 1, gerada em 02/12/2026 10:00");
    expect(filesTo(again, CLIENT_WA).map((m) => m.storagePath)).toEqual(first.map((m) => m.storagePath));
    expect(textsTo(again, ADMIN)).toBe("");
    expect(privacy.requestsOf(clientRow(h))).toHaveLength(1);

    h.advance({ days: 1 });
    const next = await h.send(CLIENT_WA, "DECLARAÇÃO COMPLETA");
    expect(textsTo(next, CLIENT_WA)).toContain("— pedido nº 2");
    const second = filesTo(next, CLIENT_WA);
    expect(second.map((m) => m.storagePath)).not.toEqual(first.map((m) => m.storagePath));

    await h.runDays("2027-01-05");
    const items = privacy.requestsOf(clientRow(h));
    expect(items.map((r) => [r.n, r.resposta?.arquivos ?? null])).toEqual([
      [1, null],
      [2, null],
    ]);
    for (const m of [...first, ...second]) expect(h.sv.storage.exists(m.storagePath!)).toBe(false);
    // sem os arquivos, um pedido novo gera outra declaração
    expect(textsTo(await h.send(CLIENT_WA, "DECLARAÇÃO COMPLETA"), CLIENT_WA)).toContain("— pedido nº 3");
  });

  it("de outro número da empresa, só com os dados daquela pessoa", async () => {
    await activate(h);
    await h.send(CLIENT_WA, "", { data: pgdas(), filename: "pgdas-outubro.pdf" });
    await h.send(ADMIN, `/anexar ${CNPJ_DIGITS} pgdas 2026-09`, { data: pgdas("09"), filename: "pgdas-setembro.pdf" });
    await h.send(ADMIN, `/vincular ${OTHER_WA} ${CNPJ_DIGITS}`);
    const out = await h.send(OTHER_WA, "DECLARAÇÃO COMPLETA");
    const [pdf, json] = filesTo(out, OTHER_WA);
    const text = await pdfText(pdf!);
    expect(text).not.toContain("982.247");
    expect(text).toContain("CPF nenhum — —");
    expect(text).toContain("assinado em 02/12/2026 por outro representante");
    expect(text).toContain("Enviados pela conversa: 0 por você e 2 por outros números da empresa; 1 anexado(s) pela equipe");
    expect(text).toContain("Outros 1 número(s) da empresa têm cadastro próprio e não entram nesta declaração");
    expect(textsTo(out, OTHER_WA)).not.toContain("CÓPIA DOS DOCUMENTOS"); // não mandou nenhum

    const raw = await textOf(json!);
    expect(raw).not.toContain("52998224725");
    const copy = JSON.parse(raw);
    expect(copy.titular.whatsapp).toBe(OTHER_WA);
    expect(copy.contratos[0].assinante).toBeNull();
    // documentos de outra pessoa: o que é da empresa fica, o nome do arquivo não
    expect(copy.documentos.map((d: { arquivo: string | null; enviado_por: string; tipo: string }) => [d.arquivo, d.enviado_por, d.tipo])).toEqual([
      [null, "outro número da empresa", "Contrato assinado"],
      [null, "outro número da empresa", "Extrato do PGDAS-D (Simples Nacional)"],
      [null, "equipe", "Extrato do PGDAS-D (Simples Nacional)"],
    ]);
    expect(raw).not.toContain("pgdas-outubro.pdf");
    expect(copy.mensagens.map((m: { texto: string }) => m.texto)).toEqual(["DECLARAÇÃO COMPLETA"]);

    // cada titular tem o seu pedido
    const first = await h.send(CLIENT_WA, "DECLARAÇÃO COMPLETA");
    expect(textsTo(first, CLIENT_WA)).toContain("— pedido nº 2");
    expect(privacy.requestsOf(clientRow(h)).map((r) => r.numero)).toEqual([OTHER_WA, CLIENT_WA]);
  });

  it("antes da assinatura, só a preparação do contrato; APAGAR leva os arquivos junto", async () => {
    await onboard(h);
    const out = await h.send(CLIENT_WA, "DECLARAÇÃO COMPLETA");
    const [pdf, json] = filesTo(out, CLIENT_WA);
    const text = await pdfText(pdf!);
    expect(text).toContain("Antes da assinatura, a Automine trata os dados só para preparar e enviar o contrato.");
    expect(text).toContain("Preparar e enviar o contrato e conferir a assinatura.");
    expect(text).toContain("Análise: nenhuma.");
    expect(text).not.toContain("cláusula 5.3");
    expect(text).toContain("Se o contrato não for assinado, saem em");
    expect(text).toContain("ainda sem assinatura");

    await h.send(CLIENT_WA, "APAGAR");
    expect(h.q((s) => s.first(Client))).toBeNull();
    for (const m of [pdf!, json!]) expect(h.sv.storage.exists(m.storagePath!)).toBe(false);
  });

  it("se a geração falhar, o pedido segue para a equipe com prazo", async () => {
    await activate(h);
    const put = h.sv.storage.put.bind(h.sv.storage);
    h.sv.storage.put = async () => {
      throw new Error("armazenamento indisponível");
    };
    const out = await h.send(CLIENT_WA, "DECLARAÇÃO COMPLETA");
    h.sv.storage.put = put;
    expect(textsTo(out, CLIENT_WA)).toContain("sai por aqui até 17/12/2026");
    expect(filesTo(out, CLIENT_WA)).toEqual([]);
    expect(textsTo(out, ADMIN)).toContain(`/docs ${CNPJ_DIGITS}`);
    expect(privacy.requestsOf(clientRow(h))[0]!.resposta).toBeFalsy();

    // o pedido seguinte da mesma pessoa tenta de novo e fecha o que estava aberto
    const retry = await h.send(CLIENT_WA, "DECLARAÇÃO COMPLETA");
    expect(textsTo(retry, CLIENT_WA)).toContain("— pedido nº 1");
    expect(privacy.requestsOf(clientRow(h))[0]!.resposta?.por).toBe("sistema");
  });
});

describe("cópia dos documentos", () => {
  /** Documentos guardados de um número, sem passar pela leitura (só os arquivos importam aqui). */
  async function storeDocs(wa: string, n: number): Promise<void> {
    const paths: string[] = [];
    for (let i = 0; i < n; i++) paths.push((await h.sv.storage.put(new TextEncoder().encode(`arquivo ${i + 1}`), "docs", ".txt"))[0]);
    h.q((s) => {
      const contact = s.first(Contact, "wa_id = ?", wa)!;
      for (const [i, path] of paths.entries()) {
        s.add(create(Document, {
          client_id: contact.client_id, contact_id: contact.id, kind: "outro", filename: `nota-${i + 1}.txt`, mime: "text/plain",
          size: 9, sha256: "0".repeat(64), storage_path: path, status: "processado", created_at: h.now,
        }));
      }
    });
  }

  it("devolve o que a pessoa mandou, 30 por vez, dos mais recentes aos mais antigos, sem repetir sem querer", async () => {
    await activate(h);
    await h.send(CLIENT_WA, "", { data: pgdas(), filename: "pgdas-outubro.pdf" });
    await storeDocs(CLIENT_WA, 31); // 33 no total, com o contrato assinado e o PGDAS
    await h.send(ADMIN, `/vincular ${OTHER_WA} ${CNPJ_DIGITS}`);
    await storeDocs(OTHER_WA, 1);

    const out = await h.send(CLIENT_WA, "CÓPIA DOS DOCUMENTOS");
    const text = textsTo(out, CLIENT_WA);
    expect(text).toContain("Enviando 30 documento(s) que você mandou por este número (recebidos de 02/12/2026 a 02/12/2026)");
    expect(text).toContain("Faltam 3 mais antigo(s)");
    expect(text).toContain("Os 1 documento(s) mandados por outros números da empresa (ou pela equipe) não entram");
    const files = filesTo(out, CLIENT_WA);
    expect(files.map((m) => m.filename)).toEqual(Array.from({ length: 30 }, (_, i) => `nota-${i + 2}.txt`));
    expect(files[0]!.text).toBe("Outro documento · recebido em 02/12/2026");
    expect(await textOf(files[29]!)).toBe("arquivo 31");
    expect(textsTo(out, ADMIN)).toBe(""); // vai no resumo do dia

    const rest = filesTo(await h.send(CLIENT_WA, "quero a cópia dos meus documentos"), CLIENT_WA);
    expect(rest.map((m) => m.filename)).toEqual(["contrato-assinado.pdf", "pgdas-outubro.pdf", "nota-1.txt"]);
    expect(rest[1]!.text).toBe("Extrato do PGDAS-D (Simples Nacional) · 10/2026 · recebido em 02/12/2026");

    const repeated = await h.send(CLIENT_WA, "CÓPIA DOS DOCUMENTOS");
    expect(textsTo(repeated, CLIENT_WA)).toContain("foram enviados em 02/12/2026 10:00 e podem levar alguns minutos para chegar");
    expect(textsTo(repeated, CLIENT_WA)).toContain("a partir de 03/12/2026 10:00");
    expect(filesTo(repeated, CLIENT_WA)).toEqual([]);

    h.advance({ days: 1 });
    expect(filesTo(await h.send(CLIENT_WA, "CÓPIA DOS DOCUMENTOS"), CLIENT_WA)).toHaveLength(30); // começa de novo

    const other = await h.send(OTHER_WA, "cópia dos documentos");
    expect(filesTo(other, OTHER_WA).map((m) => m.filename)).toEqual(["nota-1.txt"]);
    expect(textsTo(other, OTHER_WA)).toContain("Os 33 documento(s) mandados por outros números");
    expect(h.q((s) => s.count(AuditLog, "action = ?", "lgpd_copia_documentos"))).toBe(4);
  });

  it("documentos já eliminados não voltam", async () => {
    await activate(h);
    h.q((s) => {
      for (const d of s.all(Document)) d.status = retention.DELETED;
    });
    const out = await h.send(CLIENT_WA, "CÓPIA DOS DOCUMENTOS");
    expect(textsTo(out, CLIENT_WA)).toContain("Não há documentos mandados por este número guardados.");
    expect(filesTo(out, CLIENT_WA)).toEqual([]);
  });
});

it("correção vai para a equipe com os dados novos", async () => {
  await activate(h);
  let out = await h.send(CLIENT_WA, "corrigir e-mail novo@empresa.com.br");
  expect(textsTo(out, CLIENT_WA)).toContain("Pedido de correção registrado");
  expect(textsTo(out, ADMIN)).toContain("novo@empresa.com.br");
  out = await h.send(CLIENT_WA, "corrigir nome Fulano de Tal Souza"); // o dado certo também chega à equipe
  expect(textsTo(out, ADMIN)).toContain("Fulano de Tal Souza");
  await h.send(CLIENT_WA, "DECLARAÇÃO COMPLETA");
  const items = privacy.requestsOf(clientRow(h));
  expect(items.map((r) => [r.n, r.tipo])).toEqual([
    [1, privacy.CORRECTION],
    [2, privacy.DECLARATION],
  ]);
  expect(items[0]!.texto).toContain("novo@empresa.com.br | corrigir nome Fulano de Tal Souza");

  expect(textsTo(await h.send(ADMIN, `/lgpd ${CNPJ_DIGITS} ok 1 e-mail e nome trocados`), ADMIN)).toContain("nº 1 (correção)");
  const still = privacy.requestsOf(clientRow(h));
  expect(still[0]!.resposta?.nota).toBe("e-mail e nome trocados");
  expect(still[1]!.resposta?.por).toBe("sistema");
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
