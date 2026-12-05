/**
 * O que está guardado sobre um titular, para a declaração completa (LGPD, art. 19, II) e a cópia eletrônica
 * (art. 19, § 3º): o cadastro da pessoa, a empresa, o contrato, os documentos, as economias, as faturas, as mensagens
 * desta conversa e os pedidos dela. Dados de outras pessoas (outros números da empresa, a equipe) ficam de fora.
 */
import type { DeclarationRow, DeclarationView } from "../contracts/declaration";
import type { Session } from "../db/orm";
import { KINDS } from "../documents/kinds";
import { AuditLog, Client, Contact, Contract, Document, Invoice, Opportunity, type Json } from "../models";
import { competenceLabel, fmtDate, fmtDatetime } from "../timeutil";
import { fmtCnpj, fmtPhone, maskCpf, maskEmail } from "../util";
import { clientContacts } from "./common";
import type { Services } from "./context";
import { DELETED } from "./retention";

const iso = (ts: number | bigint | null | undefined): string | null => (ts ? new Date(Number(ts)).toISOString() : null);
const round2 = (x: number): number => Math.round(x * 100) / 100;

/** Contagem por tipo de documento, do mais frequente ao menos (empate: ordem de chegada). */
export function countByKind(docs: Document[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const d of docs) counts.set(d.kind, (counts.get(d.kind) ?? 0) + 1);
  return [...counts.entries()]
    .map((e, i) => [e, i] as const)
    .sort((a, b) => b[0][1] - a[0][1] || a[1] - b[1])
    .map(([[k, n]]) => [KINDS[k] ? KINDS[k]!.label : k, n]);
}

/** O assinante do contrato é esta pessoa? (o CPF do certificado gov.br é o do cadastro) */
function signedBy(contract: Contract, contact: Contact): boolean {
  return Boolean(contract.signer_cpf && contact.cpf && contract.signer_cpf.replace(/\D/g, "") === contact.cpf.replace(/\D/g, ""));
}

function noneOr(text: string, n: number, none = "nenhum"): string {
  return n > 0 ? text : none;
}

/** Linhas e dados da declaração em PDF (o texto fixo fica em contracts/declaration.ts). */
export function declarationView(
  sv: Services,
  s: Session,
  client: Client,
  contact: Contact,
  opts: { numero: number; assinado: boolean; guarda: string[]; copia: string },
): DeclarationView {
  const docs = s.all(Document, "client_id = ? ORDER BY id", client.id);
  const kept = docs.filter((d) => d.status !== DELETED);
  const gone = docs.length - kept.length;
  const mine = kept.filter((d) => d.contact_id === contact.id).length;
  const byTeam = kept.filter((d) => d.contact_id === null).length; // anexados pela equipe (/anexar)
  const contracts = s.all(Contract, "client_id = ? ORDER BY id", client.id);
  const signed = [...contracts].reverse().find((c) => c.signed_at) ?? null;
  const latest = contracts[contracts.length - 1] ?? null;
  const messages = s.rows<{ n: number; first: number | null; last: number | null }>(
    "SELECT COUNT(*) AS n, MIN(created_at) AS first, MAX(created_at) AS last FROM message_log WHERE wa_id = ?",
    contact.wa_id,
  )[0] ?? { n: 0, first: null, last: null };
  const opps = s.count(Opportunity, "client_id = ?", client.id);
  const invoices = s.count(Invoice, "client_id = ?", client.id);
  const records = s.count(AuditLog, "actor = ?", contact.wa_id);
  const since = fmtDate(contact.created_at);
  const fromYou = "Informado por você nesta conversa";

  const rows: DeclarationRow[] = [
    { dado: "Nome", conteudo: contact.name || "nenhum", origem: contact.name ? fromYou : "—", desde: contact.name ? since : "" },
    {
      dado: "CPF",
      conteudo: contact.cpf ? maskCpf(contact.cpf) : "nenhum",
      origem: contact.cpf ? fromYou + (signed && signedBy(signed, contact) ? "; conferido no certificado da assinatura gov.br" : "") : "—",
      desde: contact.cpf ? since : "",
    },
    {
      dado: "E-mail",
      conteudo: contact.email ? maskEmail(contact.email) : "nenhum",
      origem: contact.email ? fromYou : "—",
      desde: contact.email ? since : "",
    },
    { dado: "WhatsApp", conteudo: fmtPhone(contact.wa_id), origem: "Desta conversa, enviado pelo aplicativo", desde: since },
    {
      dado: "Nome no perfil do WhatsApp",
      conteudo: contact.profile_name || "nenhum",
      origem: contact.profile_name ? "Enviado pelo aplicativo do WhatsApp" : "—",
      desde: contact.profile_name ? since : "",
    },
    {
      dado: "Empresa",
      conteudo: [client.razao_social, `CNPJ ${fmtCnpj(client.cnpj)}`, client.endereco].filter(Boolean).join(" · "),
      origem: "Informados por você e completados pela consulta pública do CNPJ (Receita Federal, pela BrasilAPI ou pela ReceitaWS)",
      desde: fmtDate(client.created_at),
    },
    {
      dado: "Contrato",
      conteudo: signed
        ? `${signed.code}, assinado em ${fmtDate(signed.signed_at)}${signedBy(signed, contact) ? " por você" : " por outro representante"}`
        : latest ? `${latest.code} (${latest.status}), ainda sem assinatura` : "nenhum",
      origem: "Gerado pela Automine; a assinatura gov.br traz o nome e o CPF do certificado de quem assinou",
      desde: latest ? fmtDate(latest.created_at) : "",
    },
    {
      dado: "Documentos",
      conteudo: noneOr(
        `${kept.length} documento(s) cifrado(s): ` + countByKind(kept).map(([label, n]) => `${label} (${n})`).join(", "),
        kept.length,
      ),
      origem: noneOr(
        `Enviados pela conversa: ${mine} por você e ${kept.length - mine - byTeam} por outros números da empresa` +
          (byTeam ? `; ${byTeam} anexado(s) pela equipe` : ""),
        kept.length,
        "—",
      ),
      desde: kept.length ? fmtDate(kept[0]!.created_at) : "",
    },
  ];
  if (gone) {
    rows.push({ dado: "Documentos eliminados", conteudo: `${gone} (fica só o registro de que existiram)`, origem: "Cláusula 9.5 e Anexo IV", desde: "" });
  }
  rows.push(
    {
      dado: "Mensagens desta conversa",
      conteudo: noneOr(
        `${messages.n} mensagem(ns), de ${fmtDate(messages.first)} a ${fmtDate(messages.last)}`,
        Number(messages.n),
        "nenhuma",
      ),
      origem: "Esta conversa; o CPF digitado fica mascarado no texto guardado",
      desde: messages.first ? fmtDate(messages.first) : "",
    },
    { dado: "Economias analisadas", conteudo: noneOr(String(opps), opps, "nenhuma"), origem: "Calculadas pela Automine a partir dos documentos", desde: "" },
    { dado: "Faturas", conteudo: noneOr(String(invoices), invoices, "nenhuma"), origem: "Emitidas pela Automine (Anexo V do contrato)", desde: "" },
    {
      dado: "Registros de aceites, aprovações e pedidos",
      conteudo: noneOr(String(records), records),
      origem: "Gerados pelo sistema a cada ação sua, para prova",
      desde: "",
    },
    {
      dado: "Ciência do aviso de privacidade",
      conteudo: contact.privacy_ack_at ? fmtDatetime(contact.privacy_ack_at) : "nenhum",
      origem: "Registrada nesta conversa",
      desde: "",
    },
  );
  return {
    numero: opts.numero,
    emitida_em: sv.now(),
    titular: { nome: contact.name || contact.profile_name || "", whatsapp: fmtPhone(contact.wa_id) },
    empresa: { razao_social: client.razao_social || client.display_name, cnpj: client.cnpj },
    assinado: opts.assinado,
    linhas: rows,
    outros_numeros: Math.max(0, clientContacts(s, client).length - 1),
    ia: sv.settings.llm_enabled,
    guarda: opts.guarda,
    copia: opts.copia,
  };
}

/** Pedidos LGPD desta pessoa, como entram na cópia (sem as notas internas da equipe). */
export interface CopyRequest {
  numero: number;
  tipo: string;
  em: string;
  prazo: string;
  texto: string;
  respondido_em: string | null;
}

/**
 * Cópia eletrônica dos dados (JSON), com tudo o que está guardado sobre esta pessoa e a empresa dela. Dos documentos
 * mandados por outras pessoas fica só o que é da empresa (tipo, competência, resumo), sem o nome do arquivo.
 */
export function dataCopy(sv: Services, s: Session, client: Client, contact: Contact, requests: CopyRequest[]): Record<string, Json> {
  const co = sv.settings.company;
  const docs = s.all(Document, "client_id = ? ORDER BY id", client.id);
  const contracts = s.all(Contract, "client_id = ? ORDER BY id", client.id);
  const opps = s.all(Opportunity, "client_id = ? ORDER BY id", client.id);
  const invoices = s.all(Invoice, "client_id = ? ORDER BY id", client.id);
  // consulta direta, sem montar entidades: um número antigo tem milhares de mensagens (5 mil custam ~10 ms de CPU assim)
  const messages = s.rows<{ created_at: number; direction: string; msg_type: string; body: string | null }>(
    "SELECT created_at, direction, msg_type, body FROM message_log WHERE wa_id = ? ORDER BY id",
    contact.wa_id,
  );
  return {
    formato: "Cópia eletrônica dos dados pessoais (LGPD, art. 19, § 3º) · Automine",
    gerada_em: iso(sv.now()),
    controlador: { razao_social: co.razao_social, cnpj: co.cnpj || null, contato_privacidade: co.email },
    titular: {
      nome: contact.name,
      cpf: contact.cpf,
      email: contact.email,
      whatsapp: contact.wa_id,
      nome_no_whatsapp: contact.profile_name,
      funcao: contact.role,
      cadastro_em: iso(contact.created_at),
      ciencia_do_aviso_de_privacidade_em: iso(contact.privacy_ack_at),
    },
    empresa: {
      cnpj: client.cnpj,
      razao_social: client.razao_social,
      nome_fantasia: client.nome_fantasia,
      endereco: client.endereco,
      municipio: client.municipio,
      uf: client.uf,
      cnae: client.cnae_codigo ? `${client.cnae_codigo} ${client.cnae_descricao || ""}`.trim() : null,
      data_abertura: client.data_abertura,
      situacao_cadastral: client.situacao_cadastral,
      regime: client.regime,
      plano: client.plan,
      situacao_no_atendimento: client.status,
      ativada_em: iso(client.activated_at),
      encerrada_em: iso(client.terminated_at),
    },
    contratos: contracts.map((c) => ({
      codigo: c.code,
      versao: c.template_version,
      situacao: c.status,
      enviado_em: iso(c.sent_at),
      assinado_em: iso(c.signed_at),
      // nome e CPF do certificado só quando quem assinou foi esta pessoa
      assinante: signedBy(c, contact) ? { nome: c.signer_name, cpf: c.signer_cpf } : null,
    })),
    documentos: docs.map((d) => ({
      id: d.id,
      tipo: KINDS[d.kind] ? KINDS[d.kind]!.label : d.kind,
      competencia: d.competence ? competenceLabel(d.competence) : null,
      arquivo: d.contact_id === contact.id ? d.filename : null,
      formato: d.mime,
      tamanho_bytes: d.size,
      sha256: d.sha256,
      recebido_em: iso(d.created_at),
      enviado_por: d.contact_id === contact.id ? "você" : d.contact_id === null ? "equipe" : "outro número da empresa",
      situacao: d.status,
      resumo: d.status === DELETED ? null : d.summary,
    })),
    economias: opps.map((o) => ({
      codigo: o.code,
      frente: o.front,
      titulo: o.title,
      economia_mensal: round2(o.best_monthly),
      economia_unica: round2(o.best_one_off),
      situacao: o.status,
      criada_em: iso(o.created_at),
    })),
    faturas: invoices.map((i) => ({
      codigo: i.code,
      competencia: competenceLabel(i.period),
      economia: round2(i.savings_period),
      valor: round2(i.amount),
      vencimento: i.due_date,
      situacao: i.status,
      paga_em: iso(i.paid_at),
    })),
    mensagens: messages.map((m) => ({
      em: iso(m.created_at),
      sentido: m.direction === "in" ? "recebida" : "enviada",
      tipo: m.msg_type,
      texto: m.body,
    })),
    pedidos_lgpd: requests,
  };
}
