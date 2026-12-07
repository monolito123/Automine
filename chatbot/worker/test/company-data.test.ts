/**
 * Dados da Automine que faltam na configuração: o contrato espera (e sai sozinho quando os dados chegam) e a fatura sem
 * PIX avisa o cliente e a equipe e recebe o código assim que a chave existir.
 */
import { describe, expect, it } from "vitest";
import * as signups from "../src/bot/signups";
import { missingContractData } from "../src/config";
import { create } from "../src/db/orm";
import { AuditLog, Client, ClientStatus, Contact, Contract, Invoice, Opportunity, OpportunityStatus } from "../src/models";
import { crc16 } from "../src/pix";
import { ADMIN, CLIENT_WA, Harness, textsTo } from "./support/harness";
import * as journey from "./support/journey";
import { CNPJ, CNPJ_DIGITS, fileIn } from "./support/journey";

const NO_COMPANY = { COMPANY_CNPJ: "", COMPANY_ENDERECO: "", COMPANY_REPRESENTANTE_NOME: "" };

/** Cadastro até a confirmação dos dados (o "1" que pede o contrato fica para o teste). */
async function confirmData(h: Harness): Promise<void> {
  for (const text of ["Oi", CNPJ, "1", "Fulano de Tal", "52998224725", "pular", "2"]) await h.send(CLIENT_WA, text);
}

function configure(h: Harness): void {
  Object.assign(h.sv.settings.company, {
    cnpj: "98765432000198", endereco: "Rua Fictícia, 1 — São Paulo/SP", representante_nome: "Representante Fictício",
  });
}

describe("contrato à espera dos dados da Automine", () => {
  it("lista o que falta", () => {
    expect(missingContractData({ cnpj: "", endereco: "", representante_nome: "" } as never)).toEqual([
      "COMPANY_CNPJ", "COMPANY_ENDERECO", "COMPANY_REPRESENTANTE_NOME",
    ]);
    expect(missingContractData({ cnpj: "98765432000199", endereco: "x", representante_nome: "y" } as never)).toEqual(["COMPANY_CNPJ"]);
    expect(missingContractData({ cnpj: "98765432000198", endereco: "x", representante_nome: "y" } as never)).toEqual([]);
  });

  it("segura o contrato, avisa a equipe e envia sozinho quando os dados chegam", async () => {
    const h = await Harness.create({ env: NO_COMPANY });
    await confirmData(h);
    const held = await h.send(CLIENT_WA, "1");
    expect(held.some((m) => m.isFile)).toBe(false);
    expect(textsTo(held, CLIENT_WA)).toContain("Seu contrato está sendo preparado");
    const alert = textsTo(held, ADMIN);
    expect(alert).toContain("COMPANY_CNPJ, COMPANY_ENDERECO, COMPANY_REPRESENTANTE_NOME");
    expect(alert).toContain("npx wrangler secret put");
    expect(h.q((s) => s.count(Contract))).toBe(0);
    expect(journey.clientRow(h).status).toBe(ClientStatus.ONBOARDING);

    // enquanto espera: a resposta é a mesma, a rotina não emite nada e a equipe vê a pendência
    expect(textsTo(await h.send(CLIENT_WA, "e aí, cadê?"), CLIENT_WA)).toContain("Seu contrato está sendo preparado");
    expect(textsTo(await h.send(CLIENT_WA, "", { data: new Uint8Array([1, 2, 3]), filename: "x.pdf" }), CLIENT_WA)).toContain(
      "Seu contrato está sendo preparado",
    );
    await h.tick();
    expect(h.outbox().some((m) => m.isFile)).toBe(false);
    const status = textsTo(await h.send(ADMIN, "/status"), ADMIN);
    expect(status).toContain("Faltam dados da Automine para o contrato");
    expect(status).toContain("1 contrato(s) esperando");

    // o prazo de eliminação de cadastro parado não corre contra quem espera a Automine
    const client = journey.clientRow(h);
    expect(h.q((s) => signups.deletionDate(h.sv, s, s.get(Client, client.id)!))).toBeNull();
    expect(textsTo(await h.send(ADMIN, `/guardar ${CNPJ_DIGITS}`), ADMIN)).toContain("contrato à espera dos dados da Automine");

    configure(h);
    h.advance({ minutes: 5 });
    await h.tick();
    const out = h.outbox();
    const pdf = fileIn(out);
    expect(pdf.filename).toBe("Contrato-Automine-AM-2026-000001.pdf");
    expect(textsTo(out, CLIENT_WA)).toContain("assinador.iti.br");
    expect(journey.clientRow(h).status).toBe(ClientStatus.AWAITING_SIGNATURE);
    const contract = h.q((s) => s.first(Contract)!);
    expect(contract.terms.automine.cnpj).toBe("98.765.432/0001-98");
    expect(contract.terms.automine.representante_nome).toBe("Representante Fictício");
    expect(h.q((s) => s.count(AuditLog, "action = 'contrato_liberado'"))).toBe(1);
    expect(h.q((s) => s.first(Contact, "wa_id = ?", CLIENT_WA)!.state)).toBe("aguardando_assinatura");

    // a rotina seguinte não emite de novo
    h.advance({ minutes: 5 });
    await h.tick();
    expect(h.outbox().some((m) => m.isFile)).toBe(false);
    expect(h.q((s) => s.count(Contract))).toBe(1);
  });

  it("dados corrigidos durante a espera; mensagem depois da configuração já recebe o contrato", async () => {
    const h = await Harness.create({ env: NO_COMPANY });
    await confirmData(h);
    await h.send(CLIENT_WA, "1");
    expect(textsTo(await h.send(CLIENT_WA, "2"), CLIENT_WA)).toContain("O que você quer corrigir?");
    expect(textsTo(await h.send(CLIENT_WA, "4"), CLIENT_WA)).toContain("e-mail");
    expect(textsTo(await h.send(CLIENT_WA, "fulano@exemplo.com.br"), CLIENT_WA)).toContain("fulano@exemplo.com.br");
    expect(textsTo(await h.send(CLIENT_WA, "1"), CLIENT_WA)).toContain("Seu contrato está sendo preparado");

    configure(h);
    const out = await h.send(CLIENT_WA, "oi"); // antes da rotina do minuto
    expect(fileIn(out).filename).toBe("Contrato-Automine-AM-2026-000001.pdf");
    expect(h.q((s) => s.first(Contract)!.terms.contratante.email)).toBe("fulano@exemplo.com.br");
  });

  it("APAGAR durante a espera apaga na hora", async () => {
    const h = await Harness.create({ env: NO_COMPANY });
    await confirmData(h);
    await h.send(CLIENT_WA, "1");
    expect(textsTo(await h.send(CLIENT_WA, "APAGAR"), CLIENT_WA)).toContain("apaguei os dados do cadastro");
    expect(h.q((s) => s.count(Client))).toBe(0);
  });
});

describe("fatura sem a chave PIX configurada", () => {
  it("avisa o cliente e a equipe e manda o PIX quando a chave existe", async () => {
    const h = await Harness.create({ env: { COMPANY_PIX_CHAVE: "" } });
    await journey.activate(h);
    h.q((s) => {
      const client = s.first(Client)!;
      s.add(
        create(Opportunity, {
          code: "OP-000900", client_id: client.id, front: "pagamentos", kind: "mdr", dedupe_key: "teste:mdr",
          title: "Reduzir as taxas da maquininha", monthly_saving: 1000, status: OpportunityStatus.IMPLEMENTED,
          implemented_at: h.now, evidence: { captura_inicio: "2026-12" }, calculation: [], baseline: {},
        }),
      );
    });
    for (const req of ["guias", "faturamento"]) await h.send(ADMIN, `/dispensar ${CNPJ_DIGITS} ${req}`);
    const sent = await h.runDays("2027-01-11");
    const inv = h.q((s) => s.first(Invoice)!);
    expect(inv.pix_payload).toBeNull();
    expect(textsTo(sent, CLIENT_WA)).toContain("O código PIX para o pagamento chega em seguida");
    expect(textsTo(sent, ADMIN)).toContain("Saiu sem PIX");

    const asked = await h.send(CLIENT_WA, "pix");
    expect(textsTo(asked, CLIENT_WA)).toContain("ainda não está disponível");
    expect(textsTo(asked, CLIENT_WA)).not.toContain("Não há fatura em aberto");
    expect(textsTo(asked, ADMIN)).toContain("COMPANY_PIX_CHAVE");
    expect(textsTo(await h.send(ADMIN, "/status"), ADMIN)).toContain("COMPANY_PIX_CHAVE não configurada");

    h.sv.settings.company.pix_chave = "vendas@automine.com.br";
    const later = await h.runDays("2027-01-12");
    const payload = later.find((m) => m.to === CLIENT_WA && (m.text || "").startsWith("000201"))!.text!;
    expect(crc16(payload.slice(0, -4))).toBe(payload.slice(-4));
    expect(payload).toContain("250.00");
    expect(h.q((s) => s.first(Invoice)!.pix_payload)).toBe(payload);
    expect(textsTo(await h.send(CLIENT_WA, "pix"), CLIENT_WA)).toContain(payload);
  });
});
