/**
 * Validação local (e gratuita) do contrato assinado pelo gov.br ou com certificado ICP-Brasil.
 *
 * O cliente assina o PDF em https://assinador.iti.br (conta gov.br nível prata ou ouro, sem custo) e devolve o
 * arquivo pelo WhatsApp. Aqui conferimos, sem chamar nenhum serviço externo:
 *
 * 1. Integridade — o arquivo não foi alterado depois de assinado (resumo e assinatura CMS).
 * 2. Confiança — o certificado foi emitido pela AC do gov.br ou por uma AC ICP-Brasil (raízes embutidas).
 * 3. Documento certo — o PDF assinado contém o contrato enviado: o original é prefixo exato do arquivo assinado
 *    (assinatura incremental, o normal) ou, se o assinador regravou o arquivo, o texto é idêntico e o marcador
 *    AUTOMINE-CONTRATO:código:hash confere.
 * 4. Signatário — quem assinou é o representante informado: CPF do certificado e, na falta dele, o nome.
 *
 * Resultado em três níveis: "validada" (pode ativar sozinho), "revisar" (vai para o administrador) e "recusada" (o
 * cliente precisa reenviar). A política de ativação (SIGNATURE_POLICY) é aplicada por decide().
 */
import { checkSignedData } from "../crypto/cms";
import { DEFAULT_TRUST, signerKeyUsageOk, validatePath, type TrustStore } from "../crypto/trust";
import { certIdentity, nameAttr, nameText, OID } from "../crypto/x509";
import { coverageOf, findSignatures, latin1Of, modificationAfter, pageTexts, PdfReader, PdfString, type PdfSignature } from "../pdf/read";
import { fmtDatetime } from "../timeutil";
import { maskCpf, normalize, onlyDigits } from "../util";

export const VALIDADA = "validada";
export const REVISAR = "revisar";
export const RECUSADA = "recusada";
export type Level = typeof VALIDADA | typeof REVISAR | typeof RECUSADA;

export const AUTOMINE_FIELD = "AssinaturaAutomine";
const MARKER_RE = /AUTOMINE-CONTRATO:([A-Z0-9-]+):([0-9a-f]{64})/;
const NAME_STOPWORDS = new Set(["da", "de", "do", "das", "dos", "e"]);

export interface SignatureInfo {
  field: string;
  signerName: string;
  signerCpf: string | null;
  signerCnpj: string | null;
  issuer: string;
  signedAt: number | null;
  intact: boolean;
  valid: boolean;
  trusted: boolean;
  coverage: string;
  modification: string;
  govbr: boolean;
  error: string;
  coveredBytes: number;
  /** problemas encontrados (diagnóstico para o administrador) */
  problems: string[];
}

export class SignatureCheck {
  reasons: string[] = [];
  notes: string[] = [];
  signatures: SignatureInfo[] = [];
  client: SignatureInfo | null = null;
  coversOriginal = false;
  coverageMethod = "";
  cpfMatches: boolean | null = null;
  nameMatches = false;

  constructor(
    public level: Level,
    reasons: string[] = [],
  ) {
    this.reasons = reasons;
  }

  get ok(): boolean {
    return this.level === VALIDADA;
  }

  get identityOk(): boolean {
    return this.cpfMatches === true || (this.cpfMatches === null && this.nameMatches);
  }

  /** Relatório curto para o administrador (WhatsApp). */
  summary(): string {
    const icon = { [VALIDADA]: "✅", [REVISAR]: "🟡", [RECUSADA]: "⛔" }[this.level];
    const lines = [`${icon} Assinatura: *${this.level.toUpperCase()}*`];
    const c = this.client;
    if (c) {
      lines.push(`Signatário: ${c.signerName || "-"} · CPF ${c.signerCpf ? maskCpf(c.signerCpf) : "não informado no certificado"}`);
      lines.push(`Emissor: ${c.issuer || "-"}${c.govbr ? " (gov.br)" : ""}`);
      lines.push(`Assinado em: ${fmtDatetime(c.signedAt)}`);
      lines.push(`Íntegro: ${c.intact ? "sim" : "NÃO"} · Cadeia confiável: ${c.trusted ? "sim" : "não confirmada"}`);
    }
    lines.push(
      "Documento: " +
        (this.coversOriginal ? `é o contrato enviado${this.coverageMethod ? ` (${this.coverageMethod})` : ""}` : "NÃO corresponde ao contrato enviado"),
    );
    for (const r of this.reasons) lines.push(`• ${r}`);
    for (const n of this.notes) lines.push(`· ${n}`);
    return lines.join("\n");
  }
}

/** Nome do cadastro × nome do certificado (sem acento, ignorando "da/de/dos"). */
export function namesMatch(expected: string | null | undefined, actual: string | null | undefined): boolean {
  const words = (s: string | null | undefined): string[] =>
    normalize(s)
      .replace(/\./g, " ")
      .split(/\s+/)
      .filter((w) => w && !NAME_STOPWORDS.has(w));
  const a = words(expected);
  const b = words(actual);
  if (!a.length || !b.length) return false;
  if (a.length === b.length && a.every((w, i) => w === b[i])) return true;
  const setB = new Set(b);
  return a[0] === b[0] && a[a.length - 1] === b[b.length - 1] && a.every((w) => setB.has(w));
}

function signedContent(pdf: Uint8Array, sig: PdfSignature): Uint8Array {
  const [a, b, c, d] = sig.byteRange;
  const out = new Uint8Array(b + d);
  out.set(pdf.subarray(a, a + b), 0);
  out.set(pdf.subarray(c, c + d), b);
  return out;
}

async function inspect(pdf: Uint8Array, sig: PdfSignature, trust: TrustStore, now: number): Promise<SignatureInfo> {
  const info: SignatureInfo = {
    field: sig.fieldName,
    signerName: "",
    signerCpf: null,
    signerCnpj: null,
    issuer: "",
    signedAt: null,
    intact: false,
    valid: false,
    trusted: false,
    coverage: "",
    modification: "",
    govbr: false,
    error: "",
    coveredBytes: sig.coveredEnd,
    problems: [],
  };
  const cms = await checkSignedData(sig.cms, signedContent(pdf, sig));
  info.problems.push(...cms.problems);
  const signer = cms.signer;
  if (signer) {
    const id = certIdentity(signer);
    info.signerName = id.name;
    info.signerCpf = id.cpf;
    info.signerCnpj = id.cnpj;
    info.issuer = nameAttr(signer.issuer, OID.CN) ?? nameText(signer.issuer);
  } else info.error = cms.problems[0] ?? "certificado ilegível";
  info.intact = cms.intact;
  info.valid = cms.valid;
  if (signer && cms.valid) {
    const path = await validatePath(signer, cms.certificates, trust, now);
    info.problems.push(...path.problems);
    const usage = signerKeyUsageOk(signer);
    if (!usage) info.problems.push("o certificado do signatário não tem o uso de chave de assinatura (não repúdio)");
    info.trusted = path.trusted && usage;
    info.govbr = path.govbr;
  } else if (signer) {
    info.govbr = normalize(info.issuer).includes("governo federal do brasil");
  }
  if (!info.intact && !info.error) info.error = cms.problems[0] ?? "";
  info.coverage = coverageOf(sig, pdf);
  info.modification = info.coverage === "ENTIRE_FILE" ? "NONE" : await modificationAfter(pdf, sig.coveredEnd).catch(() => "OTHER");
  info.signedAt = cms.timestamp ?? cms.signingTime ?? sig.signedAt;
  return info;
}

async function marker(pdf: Uint8Array, reader: PdfReader | null): Promise<[string, string] | null> {
  const m = MARKER_RE.exec(latin1Of(pdf));
  if (m) return [m[1]!, m[2]!];
  // arquivo regravado: os metadados podem estar comprimidos
  const info = reader ? await reader.dict(reader.trailer.get("Info")) : null;
  const kw = info?.get("Keywords");
  const k = kw instanceof PdfString ? MARKER_RE.exec(kw.text()) : null;
  return k ? [k[1]!, k[2]!] : null;
}

function startsWith(buf: Uint8Array, prefix: Uint8Array): boolean {
  if (buf.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (buf[i] !== prefix[i]) return false;
  return true;
}

const squash = (texts: string[]): string => normalize(texts.join(" ")).replace(/\s+/g, "");

/** Mesmo texto? true/false, ou null quando não deu para extrair o texto de um dos dois. */
async function sameText(revision: Uint8Array, original: Uint8Array, toText?: (pdf: Uint8Array) => Promise<string | null>): Promise<boolean | null> {
  try {
    const [a, b] = await Promise.all([PdfReader.open(revision).then(pageTexts), PdfReader.open(original).then(pageTexts)]);
    if (a.ok && b.ok && a.texts.length && b.texts.length) {
      const x = squash(a.texts);
      const y = squash(b.texts);
      if (x && y) return x === y;
    }
  } catch {
    // segue para o conversor externo
  }
  if (toText) {
    const [x, y] = await Promise.all([toText(revision), toText(original)]);
    if (x && y) return squash([x]) === squash([y]);
  }
  return null;
}

export interface ValidateOptions {
  expectedCpf?: string | null;
  expectedName?: string | null;
  trust?: TrustStore;
  contractCode?: string | null;
  contentHash?: string | null;
  /** emissão do contrato (ms) */
  issuedAt?: number | null;
  automineCnpj?: string | null;
  /** momento da validação (ms); padrão: agora */
  now?: number;
  /** conversor PDF → texto (aparelho do gateway), para arquivos regravados com fontes que não lemos */
  toText?: (pdf: Uint8Array) => Promise<string | null>;
}

/** Confere o PDF devolvido pelo cliente. `original` é o PDF exatamente como foi enviado. */
export async function validateSignedContract(signed: Uint8Array, original: Uint8Array | null, opts: ValidateOptions = {}): Promise<SignatureCheck> {
  let i = 0;
  while (i < signed.length && [0x20, 0x09, 0x0a, 0x0d, 0x0b, 0x0c].includes(signed[i]!)) i++;
  if (latin1Of(signed.subarray(i, i + 4)) !== "%PDF") return new SignatureCheck(RECUSADA, ["O arquivo enviado não é um PDF."]);
  let reader: PdfReader;
  let sigs: PdfSignature[];
  try {
    reader = await PdfReader.open(signed);
    if (reader.trailer.get("Encrypt")) return new SignatureCheck(RECUSADA, ["O PDF está protegido por senha."]);
    sigs = findSignatures(signed);
  } catch (exc) {
    return new SignatureCheck(RECUSADA, [`Não consegui ler o PDF (${(exc as Error).name}).`]);
  }
  if (!sigs.length) {
    return new SignatureCheck(RECUSADA, ["O PDF não tem assinatura digital. Assine pelo assinador.iti.br e envie o arquivo baixado."]);
  }

  const trust = opts.trust ?? DEFAULT_TRUST;
  const now = opts.now ?? Date.now();
  const infos: SignatureInfo[] = [];
  for (const s of sigs) infos.push(await inspect(signed, s, trust, now));
  const check = new SignatureCheck(REVISAR);
  check.signatures = infos;

  // 1) qual assinatura é a do cliente: a do CPF esperado; senão a última que não é da Automine
  const expCpf = onlyDigits(opts.expectedCpf ?? "") || null;
  const autoCnpj = onlyDigits(opts.automineCnpj ?? "") || null;
  const candidates = infos.filter((x) => !(autoCnpj && x.signerCnpj === autoCnpj) && x.field !== AUTOMINE_FIELD);
  const reversed = [...candidates].reverse();
  const client =
    reversed.find((x) => expCpf && x.signerCpf === expCpf) ??
    reversed.find((x) => namesMatch(opts.expectedName, x.signerName)) ??
    candidates[candidates.length - 1] ??
    infos[infos.length - 1]!;
  check.client = client;

  // 2) integridade
  if (!client.intact) {
    check.level = RECUSADA;
    check.reasons.push("A assinatura não confere com o conteúdo: o arquivo foi alterado depois de assinado ou está corrompido.");
    if (client.error) check.notes.push(client.error);
    return check;
  }

  // 3) o documento assinado é o contrato enviado?
  const signedRevision = client.coveredBytes ? signed.subarray(0, client.coveredBytes) : signed;
  const markerOk = async (): Promise<boolean> => {
    const m = await marker(signedRevision, await PdfReader.open(signedRevision).catch(() => null));
    return m !== null && (!opts.contractCode || m[0] === opts.contractCode) && (!opts.contentHash || m[1] === opts.contentHash);
  };
  if (original) {
    const isPrefix = startsWith(signed, original);
    if (isPrefix && client.coveredBytes >= original.length) {
      check.coversOriginal = true;
      check.coverageMethod = "assinatura incremental sobre o arquivo original";
    } else {
      const mOk = await markerOk();
      const same = await sameText(signedRevision, original, opts.toText);
      if (same === true) {
        check.coversOriginal = true;
        check.coverageMethod = `texto idêntico${mOk ? " e marcador do contrato conferido" : ""}`;
        if (!mOk) check.notes.push("O assinador regravou o arquivo; o texto é idêntico ao contrato enviado.");
      } else if (same === false) {
        check.level = RECUSADA;
        check.reasons.push("O PDF assinado não é o contrato enviado (o conteúdo é diferente). Assine o arquivo original, sem editar.");
        return check;
      } else {
        check.coversOriginal = mOk;
        check.coverageMethod = mOk ? "marcador do contrato (texto não comparado)" : "";
        check.reasons.push("O assinador regravou o arquivo e não consegui comparar o texto com o contrato enviado; confira manualmente.");
      }
    }
  } else {
    check.coversOriginal = await markerOk();
    check.coverageMethod = check.coversOriginal ? "marcador do contrato" : "";
    if (!check.coversOriginal) check.reasons.push("Não há o contrato original para comparar e o marcador do contrato não confere.");
  }

  // 4) signatário
  if (expCpf && client.signerCpf) {
    check.cpfMatches = client.signerCpf === expCpf;
    if (!check.cpfMatches) check.reasons.push("Assinado com o CPF de outra pessoa, diferente do representante cadastrado.");
  } else {
    check.cpfMatches = null;
    if (!client.signerCpf) check.notes.push("O certificado não traz o CPF; conferido pelo nome.");
  }
  check.nameMatches = namesMatch(opts.expectedName, client.signerName);
  if (check.cpfMatches === null && !check.nameMatches) check.reasons.push("O nome no certificado não confere com o representante cadastrado.");

  // 5) cadeia de confiança, alterações posteriores e data
  if (!client.trusted) {
    check.reasons.push(
      "Não foi possível confirmar a cadeia do certificado (gov.br/ICP-Brasil). Atualize certs/trust ou confira manualmente em validar.iti.gov.br.",
    );
    for (const p of client.problems) check.notes.push(p);
  }
  if (client.modification === "OTHER") check.reasons.push("O arquivo recebeu alterações depois da assinatura do cliente.");
  if (opts.issuedAt && client.signedAt && client.signedAt < opts.issuedAt - 3600_000) {
    check.reasons.push("A data da assinatura é anterior à emissão do contrato.");
  }
  const othersBad = infos.filter((x) => x !== client && !x.intact);
  if (othersBad.length) check.notes.push(`${othersBad.length} outra(s) assinatura(s) no arquivo não confere(m).`);

  check.level = !check.reasons.length && check.coversOriginal && check.identityOk && client.trusted ? VALIDADA : REVISAR;
  return check;
}

export type Decision = "ativar" | "admin" | "recusar";

/**
 * Aplica SIGNATURE_POLICY:
 * - manual: nunca ativa sozinho; tudo vai para o administrador.
 * - review (padrão): ativa só quando a validação é completa; o resto vai para o administrador.
 * - auto: ativa também quando só falta confirmar a cadeia (raízes desatualizadas), desde que o arquivo esteja
 *   íntegro, seja o contrato enviado e o signatário confira.
 */
export function decide(check: SignatureCheck, policy: string | null | undefined): Decision {
  const p = (policy || "review").toLowerCase();
  if (check.level === RECUSADA) return "recusar";
  if (p === "manual") return "admin";
  if (check.level === VALIDADA) return "ativar";
  if (
    p === "auto" &&
    check.client &&
    check.client.intact &&
    check.coversOriginal &&
    check.identityOk &&
    check.reasons.every((r) => r.includes("cadeia do certificado"))
  ) {
    return "ativar";
  }
  return "admin";
}
