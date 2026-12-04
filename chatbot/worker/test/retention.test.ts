/** Cláusula 9.5: documentos de cliente encerrado saem no prazo, com aviso, guardando o que prova comissões. */
import { beforeEach, describe, expect, it } from "vitest";
import { FRONTS } from "../src/analysis/findings";
import * as retention from "../src/bot/retention";
import { isBusinessDay } from "../src/calendar";
import { queueDocument } from "../src/bot/transport";
import { create } from "../src/db/orm";
import { KINDS } from "../src/documents/kinds";
import { AuditLog, Client, ClientStatus, Document, Invoice, Opportunity, OpportunityStatus } from "../src/models";
import { addDays, DAY, daysBetween, fmtDate, type DateStr, type Ts } from "../src/timeutil";
import { ADMIN, CLIENT_CNPJ, Harness, textsTo } from "./support/harness";
import { makeClient } from "./support/journey";

const TERMINATED: DateStr = "2026-12-02"; // o harness começa nesse dia, 10h em Brasília
const ENCERRAR = `/encerrar ${CLIENT_CNPJ} cliente pediu a saída`;

let h: Harness;
beforeEach(async () => {
  h = await Harness.create();
});

let unique = 0;

async function addDoc(clientId: number, kind: string, competence = "2026-10", received: Ts | null = null): Promise<number> {
  const data = new Uint8Array(Buffer.from(`${kind} ${competence} ${++unique} ${Math.random()}`));
  const [path, digest] = await h.sv.storage.put(data, "docs");
  return h.q((s) => {
    const doc = s.add(
      create(Document, {
        client_id: clientId, kind, competence, filename: `${kind}-joao-silva.pdf`, mime: "application/pdf", size: data.length,
        sha256: digest, storage_path: path, status: "processado", extracted: { valor: 123.45 }, summary: `${kind} lido`, source: "teste",
        created_at: received ?? h.now - 20 * DAY, // antes do encerramento (relógio do harness)
      }),
    );
    s.flush();
    return doc.id;
  });
}

function addOpp(clientId: number, front: string, status: string, notified = true): void {
  h.q((s) => {
    const n = s.count(Opportunity) + 1;
    s.add(
      create(Opportunity, {
        code: `OP-${String(n).padStart(6, "0")}`, client_id: clientId, front, kind: `teste_${front}`, dedupe_key: `${front}:${n}`,
        title: `Economia ${front}`, monthly_saving: 100.0, status, notified_at: notified ? h.now : null,
        approved_at: status === OpportunityStatus.APPROVED || status === OpportunityStatus.IMPLEMENTED ? h.now : null,
        implemented_at: status === OpportunityStatus.IMPLEMENTED ? h.now : null,
      }),
    );
  });
}

const doc = (id: number): Document => h.q((s) => s.get(Document, id)!);

function businessDayOnOrBefore(d: DateStr): DateStr {
  while (!isBusinessDay(d)) d = addDays(d, -1);
  return d;
}

const KIND_LIST = ["contrato_assinado", "extrato_maquininha", "taxas_contratadas", "conta_energia", "extrato_bancario", "pgdas", "outro"] as const;
type Kind = (typeof KIND_LIST)[number];

/**
 * Cliente com economia aprovada nas maquininhas, economia apresentada na energia e nada nos bancos.
 *
 * Aprovada e não implementada: sem captura, não há fatura depois do encerramento (essa parte está em
 * after-termination.test.ts) e o prazo das provas de comissão conta do término.
 */
async function scenario(): Promise<{ cid: number; ids: Record<Kind, number> }> {
  const cid = makeClient(h);
  addOpp(cid, "pagamentos", OpportunityStatus.APPROVED);
  addOpp(cid, "energia", OpportunityStatus.ESTIMATED); // apresentada, não aprovada
  addOpp(cid, "bancos", OpportunityStatus.ESTIMATED, false); // nunca chegou ao cliente
  const ids = {} as Record<Kind, number>;
  for (const kind of KIND_LIST) ids[kind] = await addDoc(cid, kind);
  return { cid, ids };
}

describe("regras", () => {
  it("todo tipo de documento e toda frente têm uma regra", () => {
    const classified = new Set(Object.values(retention.FRONT_KINDS).flat());
    expect(new Set(Object.keys(KINDS).filter((k) => !classified.has(k)))).toEqual(new Set(["outro", "contrato_assinado"]));
    expect(new Set(Object.keys(retention.FRONT_KINDS))).toEqual(new Set(Object.keys(FRONTS)));
  });

  it("a limpeza é em até 30 dias, num dia útil", () => {
    for (const start of ["2026-12-02", "2027-02-03", "2027-03-05", "2027-10-02"]) {
      const end = retention.cleanupDate(start);
      expect(isBusinessDay(end)).toBe(true);
      expect(daysBetween(start, end)).toBeGreaterThanOrEqual(23);
      expect(daysBetween(start, end)).toBeLessThanOrEqual(30);
    }
  });
});

it("o encerramento mostra o que fica e o que sai", async () => {
  await scenario();
  const reply = textsTo(await h.send(ADMIN, ENCERRAR), ADMIN);
  const cleanup = retention.cleanupDate(TERMINATED);
  expect(reply).toContain("*Documentos (cláusula 9.5)*");
  expect(reply).toContain("contrato assinado: 1 documento — ficam (registro da Automine)");
  expect(reply).toContain("provas de comissão (linha de base e medição): 2 documentos — ficam até 02/12/2031");
  expect(reply).toContain("economias apresentadas (cláusula 6.3): 1 documento — ficam até 02/12/2027");
  expect(reply).toContain(`cópias operacionais: 3 documentos — saem em ${fmtDate(cleanup)}`);
  expect(reply).toContain(`/guardar ${CLIENT_CNPJ} <motivo>`);
});

it("as cópias operacionais saem em até 30 dias, depois de um aviso", async () => {
  const { ids } = await scenario();
  await h.send(ADMIN, ENCERRAR);
  const cleanup = retention.cleanupDate(TERMINATED);
  const sent = await h.runDays(addDays(cleanup, -1));
  const notices = sent.filter((m) => m.to === ADMIN && m.text && m.text.includes("cláusula 9.5")).map((m) => m.text!);
  expect(notices.some((t) => t.includes(`Em ${fmtDate(cleanup)} saem 3 documentos (cópias operacionais)`))).toBe(true);
  expect(doc(ids.outro).status).toBe("processado"); // o aviso vem antes; nada saiu ainda
  expect(h.q((s) => s.first(AuditLog, "action = ?", "documentos_eliminados"))).toBeNull();

  await h.runDays(cleanup);
  for (const kind of ["extrato_bancario", "pgdas", "outro"] as const) {
    // sem economia apresentada: sai
    const gone = doc(ids[kind]);
    expect(gone.status).toBe(retention.DELETED);
    expect(gone.extracted).toEqual({});
    expect(gone.filename).toBeNull();
    expect(gone.storage_path).toBe("");
    expect(gone.summary!.startsWith(`Eliminado em ${fmtDate(cleanup)} (cláusula 9.5)`)).toBe(true);
    expect(gone.sha256).toBeTruthy(); // o registro fica para a auditoria
    expect(gone.kind).toBe(kind);
    expect(gone.competence).toBe("2026-10");
  }
  for (const kind of ["contrato_assinado", "extrato_maquininha", "taxas_contratadas", "conta_energia"] as const) {
    const kept = doc(ids[kind]);
    expect(kept.status).toBe("processado");
    expect((await h.sv.storage.get(kept.storage_path)).length).toBeGreaterThan(0);
  }
  const row = h.q((s) => s.first(AuditLog, "action = ?", "documentos_eliminados")!);
  expect(row.details.grupo).toBe("operacionais");
  expect([...row.details.documentos].sort()).toEqual([ids.extrato_bancario, ids.pgdas, ids.outro].sort());
});

it("o próprio arquivo é apagado", async () => {
  const { ids } = await scenario();
  const path = doc(ids.outro).storage_path;
  expect(h.sv.storage.exists(path)).toBe(true);
  await h.send(ADMIN, ENCERRAR);
  await h.runDays(retention.cleanupDate(TERMINATED));
  expect(h.sv.storage.exists(path)).toBe(false);
});

it("economias apresentadas ficam 12 meses e as provas de comissão, 5 anos", async () => {
  const { ids } = await scenario();
  await h.send(ADMIN, ENCERRAR);
  const rounds: [DateStr, Kind[]][] = [
    ["2027-12-02", ["conta_energia"]],
    ["2031-12-02", ["extrato_maquininha", "taxas_contratadas"]],
  ];
  for (const [until, kinds] of rounds) {
    h.goto(businessDayOnOrBefore(addDays(until, -3)));
    await h.tick();
    expect(kinds.every((k) => doc(ids[k]).status === "processado")).toBe(true);
    const notice = textsTo(h.outbox(), ADMIN); // resumo do dia para a equipe
    expect(notice).toContain(`Em ${fmtDate(until)} saem`);
    h.goto(addDays(until, 7));
    await h.tick();
    expect(kinds.every((k) => doc(ids[k]).status === retention.DELETED)).toBe(true);
  }
  expect(doc(ids.contrato_assinado).status).toBe("processado"); // o contrato fica
});

it("fatura em aberto segura as provas de comissão", async () => {
  const { cid, ids } = await scenario();
  h.q((s) =>
    s.add(
      create(Invoice, {
        code: "FAT-2026-000001", client_id: cid, period: "2026-11", amount: 50.0, status: "vencida", due_date: "2026-12-10",
        created_at: Date.UTC(2026, 11, 1, 15, 0), // sem relógio real
      }),
    ),
  );
  await h.send(ADMIN, ENCERRAR);
  const reply = textsTo(await h.send(ADMIN, `/guardar ${CLIENT_CNPJ}`), ADMIN);
  expect(reply).toContain("provas de comissão (linha de base e medição): 2 documentos — ficam (fatura em aberto: FAT-2026-000001)");
  h.goto("2032-01-05");
  await h.tick();
  expect(doc(ids.extrato_maquininha).status).toBe("processado");
  h.q((s) => {
    s.first(Invoice)!.status = "paga";
  });
  h.q((s) => {
    // paga: 5 anos contados da fatura (vencimento 10/12/2026)
    const plan = new Map(retention.plan(s, s.get(Client, cid)!).map((b) => [b.code, b]));
    expect(plan.get("comissoes")!.until).toBe("2031-12-10");
  });
});

it("a guarda segura tudo e a liberação dá um aviso novo", async () => {
  const { cid, ids } = await scenario();
  await h.send(ADMIN, ENCERRAR);
  let reply = textsTo(await h.send(ADMIN, `/guardar ${CLIENT_CNPJ} cobrança judicial da fatura de novembro`), ADMIN);
  expect(reply).toContain("Nenhum documento de");
  expect(reply).toContain(`/guardar ${CLIENT_CNPJ} fim`);
  h.goto("2028-03-01");
  await h.tick();
  expect(doc(ids.outro).status).toBe("processado");
  expect(doc(ids.conta_energia).status).toBe("processado");
  reply = textsTo(await h.send(ADMIN, `/guardar ${CLIENT_CNPJ}`), ADMIN);
  expect(reply).toContain("⏸️ Guarda pedida em");
  expect(reply).toContain("cobrança judicial");

  reply = textsTo(await h.send(ADMIN, `/guardar ${CLIENT_CNPJ} fim`), ADMIN);
  expect(reply).toContain("liberada");
  expect(reply).toContain("prazo vencido: saem 7 dias depois do aviso à equipe");
  await h.tick(); // mesmo dia: a rotina já rodou
  h.goto("2028-03-02");
  await h.tick();
  expect(textsTo(h.outbox(), ADMIN)).toContain("Em 09/03/2028 saem 3 documentos (cópias operacionais)");
  expect(doc(ids.outro).status).toBe("processado"); // o aviso vem antes, mesmo com o prazo vencido
  h.goto("2028-03-09");
  await h.tick();
  expect(doc(ids.outro).status).toBe(retention.DELETED);
  expect(doc(ids.conta_energia).status).toBe(retention.DELETED); // os 12 meses da cláusula 6.3 também já passaram
  expect(doc(ids.extrato_maquininha).status).toBe("processado");
  const actions = h.q((s) => s.all(AuditLog, "client_id = ?", cid).map((a) => a.action));
  expect(actions).toContain("guarda_pedida");
  expect(actions).toContain("guarda_liberada");
});

it("cliente encerrado antes da regra recebe um aviso primeiro", async () => {
  const cid = makeClient(h, ClientStatus.TERMINATED);
  h.q((s) => {
    s.get(Client, cid)!.terminated_at = Date.UTC(2026, 8, 1, 15, 0);
  });
  const old = await addDoc(cid, "extrato_bancario", "2026-10", Date.UTC(2026, 7, 3, 15, 0));
  await h.tick(); // 02/12/2026: o prazo de 30 dias já passou, mas a equipe ainda não foi avisada
  expect(doc(old).status).toBe("processado");
  expect(textsTo(h.outbox(), ADMIN)).toContain("Em 09/12/2026 saem 1 documento (cópias operacionais)");
  await h.runDays("2026-12-08");
  expect(doc(old).status).toBe("processado");
  await h.runDays("2026-12-09");
  expect(doc(old).status).toBe(retention.DELETED);
});

it("cliente ativo guarda tudo", async () => {
  const { ids } = await scenario();
  h.goto("2027-06-01");
  await h.tick();
  expect(Object.values(ids).every((id) => doc(id).status === "processado")).toBe(true);
  const reply = textsTo(await h.send(ADMIN, `/guardar ${CLIENT_CNPJ}`), ADMIN);
  expect(reply).toContain("Contrato em vigor: os documentos ficam enquanto ele durar");
});

it("documento eliminado nos comandos do administrador e no reenvio", async () => {
  const { cid, ids } = await scenario();
  await h.send(ADMIN, ENCERRAR);
  await h.runDays(retention.cleanupDate(TERMINATED));
  const sent = await h.send(ADMIN, `/doc ${ids.outro}`);
  expect(sent.every((m) => m.storagePath === null)).toBe(true); // sem arquivo para mandar
  expect(textsTo(sent, ADMIN)).toContain("Eliminado em");
  expect(textsTo(await h.send(ADMIN, `/doc ${ids.outro} ok`), ADMIN)).toContain("foi eliminado");
  expect(textsTo(await h.send(ADMIN, `/docs ${CLIENT_CNPJ}`), ADMIN)).toContain("🗑️");

  const gone = doc(ids.extrato_bancario);
  const data = new Uint8Array(Buffer.from("mesmo arquivo"));
  const [, digest] = await h.sv.storage.put(data, "docs");
  await h.sv.db.session(async (s) => {
    // o mesmo arquivo chegando de novo (cliente que volta) é lido de novo
    const client = s.get(Client, cid)!;
    s.get(Document, gone.id)!.sha256 = digest;
    const again = await h.sv.pipeline.ingest(s, { client, contact: null, data, filename: "extrato.pdf", mime: "application/pdf" });
    expect(again[0]!.duplicate).toBe(false);
    expect(again[0]!.document.id).not.toBe(gone.id);
  });
});

it("documento esperando na fila de envio fica para a próxima rodada", async () => {
  const { ids } = await scenario();
  await h.send(ADMIN, ENCERRAR);
  const cleanup = retention.cleanupDate(TERMINATED);
  await h.runDays(addDays(cleanup, -1));
  const path = doc(ids.outro).storage_path;
  h.q((s) => queueDocument(s, ADMIN, path, "outro.pdf")); // a equipe pediu o arquivo e o WhatsApp ainda não entregou
  h.goto(cleanup);
  await h.tick(); // sem h.outbox(): a mensagem continua na fila
  expect(doc(ids.outro).status).toBe("processado");
  expect(doc(ids.pgdas).status).toBe(retention.DELETED);
  expect(h.outbox().some((m) => m.filename === "outro.pdf")).toBe(true); // o arquivo ainda estava lá para sair
  await h.runDays(addDays(cleanup, 5));
  expect(doc(ids.outro).status).toBe(retention.DELETED);
});
