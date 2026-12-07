/**
 * Passos da jornada usados por vários arquivos de teste (como os helpers de test_flow.py e test_measurement.py):
 * cadastro até o contrato, ativação com a assinatura gov.br de teste, extratos e guias de exemplo, encerramento.
 */
import { create, type Entity, type ModelClass } from "../../src/db/orm";
import { Client, ClientStatus, Contact, Opportunity } from "../../src/models";
import type { SqlValue } from "../../src/db/sql";
import { lastDayOfMonth, type DateStr } from "../../src/timeutil";
import { fmtFixed, pyRound } from "../../src/util";
import { ADMIN, CLIENT_CNPJ, CLIENT_CPF, CLIENT_WA, fixtureText, show, textPdf, type Harness, type Sent } from "./harness";

export const CNPJ = "11.222.333/0001-81";
export const CNPJ_DIGITS = CLIENT_CNPJ;
export const OTHER_WA = "5511977776666";

export function clientRow(h: Harness): Client {
  return h.q((s) => s.first(Client, "cnpj = ?", CNPJ_DIGITS)!);
}

export function count<T extends Entity>(h: Harness, model: ModelClass<T>, where = "", ...params: SqlValue[]): number {
  return h.q((s) => s.count(model, where, ...params));
}

export function pdfStart(data: Uint8Array): string {
  return Buffer.from(data.subarray(0, 5)).toString("latin1");
}

export function fileIn(out: Sent[]): Sent {
  const file = out.find((m) => m.isFile);
  if (!file) throw new Error(`nenhum arquivo nas mensagens:\n${out.map(show).join("\n")}`);
  return file;
}

export function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** Vai para o dia (10h em Brasília), roda as rotinas e devolve o que saiu. */
export async function day(h: Harness, when: DateStr): Promise<Sent[]> {
  h.goto(when);
  await h.tick();
  return h.outbox();
}

/** Conversa de cadastro até o contrato; devolve a mensagem com o PDF. */
export async function onboard(h: Harness, wa = CLIENT_WA, name = "Fulano de Tal", cpf = CLIENT_CPF): Promise<Sent> {
  for (const text of ["Oi", CNPJ, "1", name, cpf, "pular", "2"]) await h.send(wa, text);
  return fileIn(await h.send(wa, "1"));
}

/** Cadastro, contrato e assinatura gov.br pela própria pessoa: cliente ativo. */
export async function activate(h: Harness, wa = CLIENT_WA): Promise<Sent[]> {
  const pdf = await onboard(h, wa);
  const signed = await h.signAs(await h.fileBytes(pdf), "Fulano de Tal", CLIENT_CPF);
  return h.send(wa, "", { data: signed, filename: "contrato-assinado.pdf" });
}

export function terminate(h: Harness): Promise<Sent[]> {
  return h.send(ADMIN, `/encerrar ${CNPJ_DIGITS} cliente pediu a saída`);
}

/** Cliente pronto (o sample_client do conftest.py), sem passar pelo cadastro. Devolve o id. */
export function makeClient(h: Harness, status: string = ClientStatus.ACTIVE): number {
  return h.q((s) => {
    const client = s.add(
      create(Client, {
        cnpj: CLIENT_CNPJ, razao_social: "PADARIA PAO QUENTE LTDA", nome_fantasia: "Pão Quente", regime: "simples",
        plan: "prata", commission_mode: "plano", municipio: "São Paulo", uf: "SP", endereco: "Rua das Flores, 10 — São Paulo/SP",
        fronts: [], profile: {}, company_data: {}, status,
      }),
    );
    s.flush();
    s.add(
      create(Contact, {
        wa_id: CLIENT_WA, name: "Fulano de Tal", cpf: CLIENT_CPF, email: "fulano@exemplo.com.br", state: "novo", state_data: {},
        client_id: client.id,
      }),
    );
    return client.id;
  });
}

// --------------------------------------------------------------------------- documentos de exemplo

export function pgdas(month = "10"): Uint8Array {
  return textPdf(fixtureText("pgdas_2026_10.txt").replaceAll("10/2026", `${month}/2026`));
}

export function das(monthName = "Outubro", month = "10"): Uint8Array {
  const text = fixtureText("das_2026_10.txt").replaceAll("Outubro/2026", `${monthName}/2026`);
  return textPdf(text.replaceAll("/11/2026", `/${String(Number(month) + 1).padStart(2, "0")}/2026`));
}

const KINDS: Record<string, [string, number]> = {
  debito: ["Débito", 1],
  credito_vista: ["Crédito", 1],
  credito_2a6: ["Crédito parcelado", 3],
};

export const OLD: Record<string, number> = { debito: 1.89, credito_vista: 3.79, credito_2a6: 8.5 };
export const NEW: Record<string, number> = { debito: 1.2, credito_vista: 2.99, credito_2a6: 6.5 };

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Extrato da Stone (CSV) com as vendas de cada dia do mês, a partir do dia `first`. */
export function stoneMonth(year: number, month: number, perDay: Record<string, number>, rates: Record<string, number>, first = 1): Uint8Array {
  const rows = ["Data da venda;Tipo;Bandeira;Qtd parcelas;Valor bruto;Valor da taxa;Valor líquido;Status"];
  for (let d = first; d <= lastDayOfMonth(year, month); d++) {
    for (const [bucket, gross] of Object.entries(perDay)) {
      const [kind, installments] = KINDS[bucket]!;
      const fee = pyRound((gross * rates[bucket]!) / 100, 2);
      const money = (x: number) => fmtFixed(x, 2).replace(".", ",");
      rows.push(`${pad2(d)}/${pad2(month)}/${year};${kind};Visa;${installments};${money(gross)};${money(fee)};${money(gross - fee)};Aprovada`);
    }
  }
  return new Uint8Array(Buffer.from(rows.join("\n"), "utf-8"));
}

/** Outubro com as taxas antigas → proposta da equipe → aprovação → implementada a partir de novembro. */
export async function implementedRateCut(h: Harness): Promise<Opportunity> {
  await activate(h);
  await h.send(CLIENT_WA, "", {
    data: stoneMonth(2026, 10, { debito: 500, credito_vista: 600, credito_2a6: 300 }, OLD),
    filename: "vendas-stone-2026-10.csv",
  });
  h.advance({ seconds: 60 });
  await h.tick();
  const mdr = h.q((s) => s.first(Opportunity, "kind = 'mdr'")!);
  await h.send(ADMIN, `/proposta ${mdr.code} debito=1,2 vista=2,99 2a6=6,5 Stone reduziu`);
  await h.send(CLIENT_WA, `APROVO ${mdr.code}`);
  await h.send(ADMIN, `/implementado ${mdr.code} 2026-11`);
  h.outbox();
  return h.q((s) => s.get(Opportunity, mdr.id)!);
}

/** Extrato de novembro (a partir do dia `first`) e a análise que vem um minuto depois. */
export async function sendNovember(h: Harness, rates: Record<string, number>, first = 1, tag = ""): Promise<Sent[]> {
  await h.send(CLIENT_WA, "", {
    data: stoneMonth(2026, 11, { debito: 600, credito_vista: 600, credito_2a6: 300 }, rates, first),
    filename: `vendas-stone-2026-11-${first}${tag}.csv`,
  });
  h.advance({ seconds: 60 });
  await h.tick();
  return h.outbox();
}
