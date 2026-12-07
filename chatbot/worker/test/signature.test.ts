/** Assinatura do contrato: validação (gov.br/ICP-Brasil) e pré-assinatura da Automine, com uma cadeia de teste. */
import { beforeAll, describe, expect, it } from "vitest";
import { loadSettings } from "../src/config";
import { renderContractPdf } from "../src/contracts/render";
import { loadSigner, presignContract, signPdf, type PdfSigner } from "../src/contracts/signing";
import { buildTerms, type Terms } from "../src/contracts/terms";
import { decide, namesMatch, RECUSADA, REVISAR, VALIDADA, validateSignedContract } from "../src/contracts/validation";
import { parseExact } from "../src/crypto/asn1";
import { checkSignedData, parseSignedData } from "../src/crypto/cms";
import { DEFAULT_TRUST, trustFromCertificates, validatePath } from "../src/crypto/trust";
import { certIdentity, parseCertificate } from "../src/crypto/x509";
import { findSignatures, modificationAfter, parsePdfDate, PdfName, PdfReader } from "../src/pdf/read";
import { IncrementalUpdate } from "../src/pdf/update";
import { base64ToBytes, bytesToBase64 } from "../src/util";
import { buildPki, certPem, keyPem, makePerson, type DevPki, type PersonOptions } from "./support/pki";

const CLIENT_CPF = "52998224725"; // CPF válido de exemplo (gerado, não pertence a ninguém)
const AUTOMINE_CNPJ = "45723174000110";
const CREATED = Date.UTC(2026, 11, 2, 15);
const settings = loadSettings({ COMPANY_CNPJ: AUTOMINE_CNPJ, COMPANY_REPRESENTANTE_NOME: "Maria Automine" });
const client = {
  cnpj: "11222333000181",
  razao_social: "PADARIA PAO QUENTE LTDA",
  endereco: "Rua das Flores, 10 — São Paulo/SP",
  regime: "simples",
  plan: "prata",
  commission_mode: "plano",
};
const contact = { wa_id: "5511987654321", name: "Fulano de Tal", cpf: CLIENT_CPF, email: "fulano@exemplo.com.br" };

let pki: DevPki;
let terms: Terms;
let original: Uint8Array;

beforeAll(async () => {
  pki = await buildPki();
  terms = await buildTerms(settings, client, contact, "AM-2026-000001", "2026-12-02");
  original = await renderContractPdf(terms, CREATED);
});

async function signer(name = "FULANO DE TAL", cpf = CLIENT_CPF, opts: PersonOptions = {}): Promise<PdfSigner> {
  const person = await makePerson(pki.intermediate, name, cpf, opts);
  return loadSigner(keyPem(person), certPem(person, pki.intermediate, pki.root), pki.trust);
}

const clientSign = (pdf: Uint8Array, s: PdfSigner, at?: number): Promise<Uint8Array> =>
  signPdf(pdf, s, { reason: "Assinado pelo gov.br (teste)", location: "Brasil", fieldName: "Signature1", at });

const latin1 = (b: Uint8Array): string => Buffer.from(b).toString("latin1");
const bytes = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, "latin1"));

describe("validação do contrato assinado", () => {
  it("valida a assinatura certa sobre o contrato enviado", async () => {
    const signed = await clientSign(original, await signer());
    const check = await validateSignedContract(signed, original, {
      expectedCpf: CLIENT_CPF,
      expectedName: "Fulano de Tal",
      trust: pki.trust,
      contractCode: terms.codigo,
      contentHash: terms.hash,
      issuedAt: CREATED,
    });
    expect(check.level, check.summary()).toBe(VALIDADA);
    expect(check.client?.signerCpf).toBe(CLIENT_CPF);
    expect(check.cpfMatches).toBe(true);
    expect(check.coversOriginal).toBe(true);
    expect(check.coverageMethod).toContain("incremental");
    expect(check.client?.field).toBe("Signature1");
    expect(check.client?.coverage).toBe("ENTIRE_FILE");
    expect(decide(check, "review")).toBe("ativar");
    expect(decide(check, "manual")).toBe("admin");
    expect(check.summary()).toContain("VALIDADA");
    expect(check.summary()).toContain("***.982.247-**");
  });

  it("assinatura de outra pessoa vai para revisão", async () => {
    const signed = await clientSign(original, await signer("BELTRANO SILVA", "11144477735"));
    const check = await validateSignedContract(signed, original, { expectedCpf: CLIENT_CPF, expectedName: "Fulano de Tal", trust: pki.trust });
    expect(check.level).toBe(REVISAR);
    expect(check.cpfMatches).toBe(false);
    expect(decide(check, "auto")).toBe("admin");
  });

  it("arquivo alterado depois de assinado é recusado", async () => {
    const signed = await clientSign(original, await signer());
    const idx = latin1(signed).indexOf("/Producer");
    expect(idx).toBeGreaterThan(0);
    signed[idx + 1] = "Q".charCodeAt(0); // altera um byte coberto pela assinatura
    const check = await validateSignedContract(signed, original, { expectedCpf: CLIENT_CPF, trust: pki.trust });
    expect(check.level).toBe(RECUSADA);
    expect(decide(check, "auto")).toBe("recusar");
  });

  it("outro documento assinado é recusado", async () => {
    const otherTerms = await buildTerms(settings, { ...client, razao_social: "OUTRA EMPRESA LTDA" }, contact, "AM-2026-000002", "2026-12-02");
    const other = await renderContractPdf(otherTerms, CREATED);
    const signed = await clientSign(other, await signer());
    const check = await validateSignedContract(signed, original, { expectedCpf: CLIENT_CPF, trust: pki.trust });
    expect(check.level).toBe(RECUSADA);
    expect(check.coversOriginal).toBe(false);
  });

  it("cadeia não confirmada vai para revisão, salvo na política automática", async () => {
    const signed = await clientSign(original, await signer());
    const check = await validateSignedContract(signed, original, {
      expectedCpf: CLIENT_CPF,
      expectedName: "Fulano de Tal",
      trust: trustFromCertificates([]),
    });
    expect(check.level).toBe(REVISAR);
    expect(check.client?.trusted).toBe(false);
    expect(check.client?.intact).toBe(true);
    expect(decide(check, "review")).toBe("admin");
    expect(decide(check, "auto")).toBe("ativar");
  });

  it("PDF sem assinatura e arquivo que não é PDF são recusados", async () => {
    expect((await validateSignedContract(original, original, { trust: pki.trust })).level).toBe(RECUSADA);
    expect((await validateSignedContract(bytes("GIF89a...."), original, { trust: pki.trust })).level).toBe(RECUSADA);
    const enc = await validateSignedContract(bytes("%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<< /Root 1 0 R /Encrypt 2 0 R >>\n%%EOF\n"), original);
    expect(enc.level).toBe(RECUSADA);
  });

  it("pré-assinatura da Automine e depois a do cliente: validada, com duas assinaturas", async () => {
    const automine = await makePerson(pki.intermediate, "AUTOMINE GESTAO DE RECURSOS LTDA", "39053344705", { cnpj: AUTOMINE_CNPJ, kind: "rsa" });
    const [presigned, ok] = await presignContract(
      original,
      { keyPem: keyPem(automine), certPem: certPem(automine), location: "São Paulo/SP", trust: pki.trust },
      "AM-2026-000001",
    );
    expect(ok).toBe(true);
    expect(Buffer.from(presigned.subarray(0, original.length)).equals(Buffer.from(original))).toBe(true);
    // a cadeia que faltava no PEM foi completada pela cadeia de confiança
    const cms = parseSignedData(findSignatures(presigned)[0]!.cms);
    expect(cms.certificates.length).toBe(2);
    expect(latin1(presigned)).toContain("/Reason (Proposta de contrato AM-2026-000001 emitida pela Automine)");

    const signed = await clientSign(presigned, await signer());
    const check = await validateSignedContract(signed, presigned, {
      expectedCpf: CLIENT_CPF,
      expectedName: "Fulano de Tal",
      trust: pki.trust,
      automineCnpj: AUTOMINE_CNPJ,
    });
    expect(check.level, check.summary()).toBe(VALIDADA);
    expect(check.signatures.length).toBe(2);
    expect(check.client?.signerCpf).toBe(CLIENT_CPF);
    const auto = check.signatures.find((s) => s !== check.client)!;
    expect(auto.signerCnpj).toBe(AUTOMINE_CNPJ);
    expect(auto.intact && auto.trusted).toBe(true);
    expect(auto.field).toBe("AssinaturaAutomine");
    expect(auto.modification).toBe("FORM_FILLING");
  });

  it("sem certificado (ou com certificado errado) a pré-assinatura não muda o PDF", async () => {
    expect(await presignContract(original, { keyPem: "", certPem: "", location: "SP" }, "X")).toEqual([original, false]);
    const a = await makePerson(pki.intermediate, "AUTOMINE", "39053344705", { cnpj: AUTOMINE_CNPJ });
    const b = await makePerson(pki.intermediate, "OUTRA", "39053344705", { cnpj: AUTOMINE_CNPJ });
    const [same, ok] = await presignContract(original, { keyPem: keyPem(a), certPem: certPem(b), location: "SP", trust: pki.trust }, "X");
    expect(ok).toBe(false);
    expect(same).toBe(original);
    await expect(loadSigner("-----BEGIN RSA PRIVATE KEY-----\nAA==\n-----END RSA PRIVATE KEY-----", certPem(a))).rejects.toThrow(/PKCS#8/);
  });

  it("identidade pelo otherName quando o nome comum não traz o CPF", async () => {
    const person = await makePerson(pki.intermediate, "FULANO DE TAL", CLIENT_CPF, { cnWithCpf: false });
    expect(certIdentity(parseCertificate(person.der))).toEqual({ name: "FULANO DE TAL", cpf: CLIENT_CPF, cnpj: null });
    const pj = await makePerson(pki.intermediate, "AUTOMINE GESTAO DE RECURSOS LTDA", "39053344705", { cnpj: AUTOMINE_CNPJ });
    expect(certIdentity(parseCertificate(pj.der))).toEqual({ name: "AUTOMINE GESTAO DE RECURSOS LTDA", cpf: "39053344705", cnpj: AUTOMINE_CNPJ });
  });

  it("confere nomes sem acento e sem preposições", () => {
    expect(namesMatch("Fulano de Tal", "FULANO DE TAL")).toBe(true);
    expect(namesMatch("José da Silva", "JOSE CARLOS DA SILVA")).toBe(true);
    expect(namesMatch("José da Silva", "JOAO DA SILVA")).toBe(false);
    expect(namesMatch("", "JOAO")).toBe(false);
  });

  it("assinatura com chave RSA (e-CPF A1 comum) também é validada", async () => {
    const signed = await clientSign(original, await signer("FULANO DE TAL", CLIENT_CPF, { kind: "rsa" }));
    const check = await validateSignedContract(signed, original, { expectedCpf: CLIENT_CPF, expectedName: "Fulano de Tal", trust: pki.trust });
    expect(check.level, check.summary()).toBe(VALIDADA);
  });

  it("certificado sem não repúdio, vencido ou com data anterior à emissão vai para revisão", async () => {
    const noNr = await clientSign(original, await signer("FULANO DE TAL", CLIENT_CPF, { noNonRepudiation: true }));
    const c1 = await validateSignedContract(noNr, original, { expectedCpf: CLIENT_CPF, trust: pki.trust });
    expect(c1.level).toBe(REVISAR);
    expect(c1.client?.trusted).toBe(false);

    const now = Date.now();
    const expired = await clientSign(original, await signer("FULANO DE TAL", CLIENT_CPF, { notBefore: now - 400 * 86_400_000, notAfter: now - 86_400_000 }));
    const c2 = await validateSignedContract(expired, original, { expectedCpf: CLIENT_CPF, trust: pki.trust });
    expect(c2.level).toBe(REVISAR);
    expect(c2.notes.join(" ")).toContain("vencido");

    const early = await clientSign(original, await signer(), CREATED - 5 * 3600_000);
    const c3 = await validateSignedContract(early, original, { expectedCpf: CLIENT_CPF, trust: pki.trust, issuedAt: CREATED });
    expect(c3.level).toBe(REVISAR);
    expect(c3.reasons.join(" ")).toContain("anterior à emissão");
  });

  it("arquivo regravado pelo assinador: aceita quando o texto é idêntico", async () => {
    // mesmo conteúdo, bytes diferentes (como um assinador que salva o arquivo de novo)
    const src = latin1(original);
    const resaved = bytes(src.replace("/Producer (Automine PDF)", "/Producer (Outro    PDF)"));
    expect(resaved.length).toBe(original.length);
    const signed = await clientSign(resaved, await signer());
    const check = await validateSignedContract(signed, original, {
      expectedCpf: CLIENT_CPF,
      trust: pki.trust,
      contractCode: terms.codigo,
      contentHash: terms.hash,
    });
    expect(check.level, check.summary()).toBe(VALIDADA);
    expect(check.coverageMethod).toBe("texto idêntico e marcador do contrato conferido");
  });

  it("alteração de página depois da assinatura do cliente vai para revisão; nova assinatura não", async () => {
    const signed = await clientSign(original, await signer());
    // outra pessoa acrescenta uma assinatura: só preenchimento de formulário
    const cosigned = await signPdf(signed, await signer("TESTEMUNHA UM", "11144477735"), { reason: "Testemunha", location: "Brasil", fieldName: "Testemunha" });
    const ok = await validateSignedContract(cosigned, original, { expectedCpf: CLIENT_CPF, trust: pki.trust });
    expect(ok.level, ok.summary()).toBe(VALIDADA);
    expect(ok.client?.modification).toBe("FORM_FILLING");

    // troca do conteúdo da primeira página numa atualização incremental
    const reader = await PdfReader.open(signed);
    const page = (await reader.pages())[0]!;
    const up = new IncrementalUpdate(signed, reader);
    const content = up.addStream(new Map(), bytes("BT /F1 12 Tf 72 720 Td (Clausula nova) Tj ET"));
    const changed = new Map(page.dict);
    changed.set("Contents", content);
    up.set(page.ref!, changed);
    const tampered = up.finish();
    expect(await modificationAfter(tampered, signed.length)).toBe("OTHER");
    const bad = await validateSignedContract(tampered, original, { expectedCpf: CLIENT_CPF, trust: pki.trust });
    expect(bad.level).toBe(REVISAR);
    expect(bad.reasons.join(" ")).toContain("alterações depois da assinatura");
  });

  it("assina e valida PDF com tabela xref em fluxo", async () => {
    const pdf = xrefStreamPdf("Contrato de teste em xref comprimida");
    const signed = await clientSign(pdf, await signer());
    const reader = await PdfReader.open(signed);
    expect(reader.rebuilt).toBe(false);
    expect(reader.trailer.get("Type")).toBeInstanceOf(PdfName);
    const check = await validateSignedContract(signed, pdf, { expectedCpf: CLIENT_CPF, trust: pki.trust });
    expect(check.level, check.summary()).toBe(VALIDADA);
    // e uma segunda assinatura por cima da primeira
    const twice = await clientSign(signed, await signer("BELTRANO SILVA", "11144477735"));
    const sigs = findSignatures(twice);
    expect(sigs.length).toBe(2);
    for (const s of sigs) {
      const [a, b, c, d] = s.byteRange;
      const data = Buffer.concat([twice.subarray(a, a + b), twice.subarray(c, c + d)]);
      expect((await checkSignedData(s.cms, new Uint8Array(data))).valid).toBe(true);
    }
  });
});

describe("leitura das assinaturas", () => {
  it("lê /M e /T com escapes, como o pyHanko e outros assinadores gravam", () => {
    const head = "%PDF-1.7\n7 0 obj\n<< /Type /Sig /M (D\\07220261204144607Z) /Contents ";
    const contents = `<${"00".repeat(8)}>`;
    const b = head.length;
    const c = b + contents.length;
    const pad = (n: number): string => String(n).padStart(5, "0");
    const rest = (d: number): string => ` /ByteRange [0 ${pad(b)} ${pad(c)} ${pad(d)}] >>\nendobj\n8 0 obj\n<< /FT /Sig /T (Assinatura\\040do\\040cliente) /V 7 0 R >>\nendobj\n`;
    const d = rest(0).length;
    const pdf = bytes(head + contents + rest(d));
    const [sig] = findSignatures(pdf);
    expect(sig?.signedAt).toBe(Date.UTC(2026, 11, 4, 14, 46, 7));
    expect(sig?.fieldName).toBe("Assinatura do cliente");
    expect(parsePdfDate("D:20261204114607-03'00'")).toBe(Date.UTC(2026, 11, 4, 14, 46, 7));
    expect(parsePdfDate("D:2026")).toBe(Date.UTC(2026, 0, 1));
    expect(parsePdfDate("ontem")).toBeNull();
  });
});

describe("cadeia de confiança embutida (gov.br + ICP-Brasil)", () => {
  it("tem as raízes do gov.br e da ICP-Brasil e as intermediárias", () => {
    const roots = DEFAULT_TRUST.entries.filter((e) => e.root).map((e) => e.cn);
    expect(roots.some((n) => n.includes("Governo Federal do Brasil"))).toBe(true);
    expect(roots.some((n) => n.includes("Raiz Brasileira v12"))).toBe(true);
    expect(DEFAULT_TRUST.entries.filter((e) => !e.root).length).toBeGreaterThan(100);
  });

  it("cada AC intermediária chega a uma raiz conferindo as assinaturas", async () => {
    let found = 0;
    const failures: string[] = [];
    for (const e of DEFAULT_TRUST.entries.filter((x) => !x.root)) {
      const cert = parseCertificate(base64ToBytes(e.der));
      const res = await validatePath(cert, [], DEFAULT_TRUST);
      if (res.path.length >= 2) found++;
      else failures.push(`${e.cn}: ${res.problems.join("; ")}`);
    }
    expect(failures, failures.join("\n")).toEqual([]);
    expect(found).toBeGreaterThan(100);
  });

  it("acha o emissor pelo nome canônico quando o nome em DER vem com outra codificação", async () => {
    const person = await makePerson(pki.intermediate, "FULANO DE TAL", CLIENT_CPF);
    const exact = trustFromCertificates([pki.root.der, pki.intermediate.der]);
    // a AC intermediária guardada com o nome em PrintableString e sem identificador de chave: o índice exato não acha
    const store = {
      entries: exact.entries.map((e) => (e.root ? e : { ...e, ski: "", subject: printableName(e.subject) })),
    };
    expect(store.entries.find((e) => !e.root)!.subject).not.toBe(exact.entries.find((e) => !e.root)!.subject);
    const res = await validatePath(parseCertificate(person.der), [], store);
    expect(res.problems).toEqual([]);
    expect(res.trusted).toBe(true);
    expect(res.path.length).toBe(3);
  });

  it("a cadeia do gov.br é reconhecida como gov.br", async () => {
    const final = DEFAULT_TRUST.entries.find((e) => e.cn === "AC Final do Governo Federal do Brasil v1")!;
    const res = await validatePath(parseCertificate(base64ToBytes(final.der)), [], DEFAULT_TRUST);
    expect(res.path.length).toBe(3);
    expect(res.govbr).toBe(true);
  });
});

/** O mesmo nome em DER (base64) com os textos em PrintableString no lugar de UTF8String: outra codificação. */
function printableName(b64: string): string {
  const der = base64ToBytes(b64);
  const name = parseExact(der);
  for (const rdn of name.children) {
    for (const atv of rdn.children) {
      const value = atv.children[1]!;
      if (der[value.start] === 0x0c) der[value.start] = 0x13;
    }
  }
  return bytesToBase64(der);
}

/** PDF mínimo de uma página com xref em fluxo (como os salvos por alguns assinadores e editores). */
function xrefStreamPdf(text: string): Uint8Array {
  const content = `BT /F1 14 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let out = "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xrefAt = out.length;
  const rows: number[] = [0, 0, 0, 0, 0xff, 0xff];
  for (const off of [...offsets, xrefAt]) rows.push(1, (off >> 16) & 255, (off >> 8) & 255, off & 255, 0, 0);
  const data = String.fromCharCode(...rows);
  out += `6 0 obj\n<< /Type /XRef /Size 7 /W [1 3 2] /Root 1 0 R /ID [<0123456789abcdef0123456789abcdef> <0123456789abcdef0123456789abcdef>] /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`;
  return bytes(out);
}

