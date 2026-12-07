/**
 * Assinatura opcional da Automine com certificado A1 (e-CNPJ) — PAdES básico, em atualização incremental.
 *
 * Sem certificado configurado, o contrato segue sem a assinatura da Automine: a proposta identificada por código e
 * hash já manifesta a vontade da intermediadora (cláusula de formação). Com SIGNING_KEY_PEM e SIGNING_CERT_PEM
 * definidos (segredos do Worker; converta o .pfx com `npm run pfx -- arquivo.pfx`), o PDF sai pré-assinado — o
 * cliente vê "assinado pela Automine, falta só você", o que costuma acelerar a assinatura.
 *
 * A assinatura é de aprovação (não de certificação/DocMDP), então o assinador do gov.br aceita a do cliente depois.
 * As ACs intermediárias que faltarem no PEM são completadas pela cadeia ICP-Brasil embutida.
 */
import { createSignedData, importSigningKey, type SigningKey } from "../crypto/cms";
import { DEFAULT_TRUST, validatePath, type TrustStore } from "../crypto/trust";
import { digest } from "../crypto/verify";
import { parseCertificate, pemCertificates, type Certificate } from "../crypto/x509";
import { pdfDate, pdfTextString } from "../pdf/doc";
import { PdfName, PdfReader, PdfRef, PdfString, isDict, latin1Of, type PdfDict, type PdfValue } from "../pdf/read";
import { hexOf, IncrementalUpdate } from "../pdf/update";
import { base64ToBytes, bytesToBase64 } from "../util";
import { AUTOMINE_FIELD } from "./validation";

export const FIELD_NAME = AUTOMINE_FIELD;
/** Espaço para o CMS: certificados + atributos assinados + assinatura (até RSA 4096), com folga. */
function reservedFor(s: PdfSigner): number {
  const certs = [s.cert, ...s.chain].reduce((n, c) => n + c.der.length, 0);
  return Math.ceil((certs + 2048) / 256) * 256;
}

export interface PdfSigner {
  key: SigningKey;
  cert: Certificate;
  /** ACs intermediárias (sem a raiz), da mais próxima à mais distante */
  chain: Certificate[];
}

export class SigningUnavailable extends Error {}

function pemBody(pem: string, label: RegExp): Uint8Array | null {
  const m = new RegExp(`-----BEGIN (${label.source})-----([\\s\\S]*?)-----END \\1-----`).exec(pem);
  return m ? base64ToBytes(m[2]!.replace(/\s+/g, "")) : null;
}

/** Componentes públicos da chave (n de RSA; x,y de EC) para achar o certificado que corresponde à chave privada. */
async function publicId(key: CryptoKey): Promise<string> {
  const jwk = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
  return jwk.kty === "RSA" ? `RSA:${jwk.n}` : `EC:${jwk.crv}:${jwk.x}:${jwk.y}`;
}

async function certPublicId(cert: Certificate): Promise<string | null> {
  try {
    if (cert.keyAlg.oid === "1.2.840.113549.1.1.1") {
      return publicId(await crypto.subtle.importKey("spki", cert.spki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, true, ["verify"]));
    }
    for (const crv of ["P-256", "P-384", "P-521"]) {
      try {
        return publicId(await crypto.subtle.importKey("spki", cert.spki, { name: "ECDSA", namedCurve: crv }, true, ["verify"]));
      } catch {
        // tenta a próxima curva
      }
    }
  } catch {
    // chave que a WebCrypto não lê
  }
  return null;
}

async function privatePublicId(pkcs8: Uint8Array): Promise<string | null> {
  const tries: ({ name: string; hash: string } | { name: string; namedCurve: string })[] = [
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    { name: "ECDSA", namedCurve: "P-256" },
    { name: "ECDSA", namedCurve: "P-384" },
    { name: "ECDSA", namedCurve: "P-521" },
  ];
  for (const alg of tries) {
    try {
      return await publicId(await crypto.subtle.importKey("pkcs8", pkcs8, alg, true, ["sign"]));
    } catch {
      // outro tipo de chave
    }
  }
  return null;
}

/**
 * Carrega a chave privada (PKCS#8 em PEM, "BEGIN PRIVATE KEY") e o certificado (PEM, com ou sem a cadeia).
 * O certificado do signatário é o que corresponde à chave; os demais viram a cadeia.
 */
export async function loadSigner(keyPem: string, certPem: string, trust: TrustStore = DEFAULT_TRUST): Promise<PdfSigner> {
  if (/BEGIN (RSA |EC |ENCRYPTED )PRIVATE KEY/.test(keyPem)) {
    throw new SigningUnavailable("a chave precisa estar em PKCS#8 sem senha (BEGIN PRIVATE KEY); use npm run pfx");
  }
  const pkcs8 = pemBody(keyPem, /PRIVATE KEY/);
  if (!pkcs8) throw new SigningUnavailable("chave privada ausente ou ilegível");
  const certs = pemCertificates(certPem).map(parseCertificate);
  if (!certs.length) throw new SigningUnavailable("certificado ausente ou ilegível");
  const want = await privatePublicId(pkcs8);
  let cert: Certificate | undefined;
  for (const c of certs) {
    if (want && (await certPublicId(c)) === want) {
      cert = c;
      break;
    }
  }
  if (!cert) throw new SigningUnavailable("a chave privada não corresponde a nenhum certificado informado");
  const key = await importSigningKey(pkcs8, cert);
  const leaf = cert;
  const extra = certs.filter((c) => c !== leaf);
  // completa as intermediárias pela cadeia embutida (sem a raiz, como os assinadores costumam fazer)
  const path = await validatePath(leaf, extra, trust);
  const intermediates = path.path.length > 2 ? path.path.slice(1, -1) : [];
  const seen = new Set<string>([bytesToBase64(leaf.der)]);
  const uniq = [...intermediates, ...extra].filter((c) => {
    const k = bytesToBase64(c.der);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { key, cert: leaf, chain: uniq };
}

export interface SignOptions {
  reason: string;
  location: string;
  name?: string;
  fieldName?: string;
  /** horário declarado no /M (ms); padrão: agora */
  at?: number;
}

const PLACEHOLDER = "0000000000";

/** Acrescenta uma assinatura PAdES (CAdES destacada, SHA-256) num campo invisível da primeira página. */
export async function signPdf(pdf: Uint8Array, signer: PdfSigner, opts: SignOptions): Promise<Uint8Array> {
  const reader = await PdfReader.open(pdf);
  const update = new IncrementalUpdate(pdf, reader);
  const rootRef = reader.trailer.get("Root");
  const catalog = await reader.dict(rootRef);
  if (!(rootRef instanceof PdfRef) || !catalog) throw new Error("PDF sem catálogo");
  const pages = await reader.pages();
  const page = pages[0];
  if (!page?.ref) throw new Error("PDF sem páginas");

  const fieldName = opts.fieldName ?? FIELD_NAME;
  const sigRef = update.reserve();
  const appearance = update.addStream(
    new Map<string, PdfValue>([
      ["Type", new PdfName("XObject")],
      ["Subtype", new PdfName("Form")],
      ["BBox", [0, 0, 0, 0]],
      ["Resources", new Map()],
    ]),
    new Uint8Array(0),
  );
  const fieldRef = update.add(
    new Map<string, PdfValue>([
      ["Type", new PdfName("Annot")],
      ["Subtype", new PdfName("Widget")],
      ["FT", new PdfName("Sig")],
      ["T", new PdfString(Uint8Array.from(fieldName, (c) => c.charCodeAt(0) & 0xff))],
      ["V", sigRef],
      ["F", 132],
      ["Rect", [0, 0, 0, 0]],
      ["P", page.ref],
      ["AP", new Map<string, PdfValue>([["N", appearance]])],
    ]),
  );

  // anotação na página
  const annots = page.dict.get("Annots");
  if (annots instanceof PdfRef) {
    const arr = await reader.resolve(annots);
    update.set(annots, [...(Array.isArray(arr) ? arr : []), fieldRef]);
  } else {
    const p = new Map(page.dict);
    p.set("Annots", [...(Array.isArray(annots) ? annots : []), fieldRef]);
    update.set(page.ref, p);
  }

  // formulário do documento (/AcroForm) com o campo e SigFlags 3 (há assinaturas; só acréscimos)
  const af = catalog.get("AcroForm");
  const withField = async (form: PdfDict): Promise<PdfDict> => {
    const out = new Map(form);
    const fields = form.get("Fields");
    if (fields instanceof PdfRef) {
      const arr = await reader.resolve(fields);
      update.set(fields, [...(Array.isArray(arr) ? arr : []), fieldRef]);
    } else out.set("Fields", [...(Array.isArray(fields) ? fields : []), fieldRef]);
    out.set("SigFlags", 3);
    return out;
  };
  if (af instanceof PdfRef) {
    const form = await reader.dict(af);
    update.set(af, await withField(form ?? new Map()));
  } else {
    const cat = new Map(catalog);
    cat.set("AcroForm", await withField(isDict(af) ? af : new Map()));
    update.set(rootRef, cat);
  }

  const reserved = reservedFor(signer);
  const contents = "0".repeat(reserved * 2);
  update.setText(
    sigRef,
    [
      "<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached",
      `/ByteRange [0 ${PLACEHOLDER} ${PLACEHOLDER} ${PLACEHOLDER}]`,
      `/Contents <${contents}>`,
      `/M ${pdfTextString(pdfDate(opts.at ?? Date.now()))}`,
      opts.name ? `/Name ${pdfTextString(opts.name)}` : "",
      `/Reason ${pdfTextString(opts.reason)}`,
      `/Location ${pdfTextString(opts.location)}`,
      ">>",
    ]
      .filter(Boolean)
      .join("\n"),
  );
  const out = update.finish();

  // posições finais do /Contents e do /ByteRange
  const tail = latin1Of(out.subarray(pdf.length));
  const ct = tail.indexOf(`/Contents <${contents.slice(0, 64)}`);
  const br = tail.indexOf(`/ByteRange [0 ${PLACEHOLDER}`);
  if (ct < 0 || br < 0) throw new Error("marcadores da assinatura não encontrados");
  const start = pdf.length + ct + "/Contents ".length; // "<"
  const end = start + contents.length + 2; // depois de ">"
  const range = `[0 ${start} ${end} ${out.length - end}]`;
  const slot = `[0 ${PLACEHOLDER} ${PLACEHOLDER} ${PLACEHOLDER}]`;
  if (range.length > slot.length) throw new Error("arquivo grande demais para o /ByteRange");
  const brAt = pdf.length + br + "/ByteRange ".length;
  out.set(
    Uint8Array.from(range.padEnd(slot.length, " "), (c) => c.charCodeAt(0)),
    brAt,
  );

  const signed = new Uint8Array(start + (out.length - end));
  signed.set(out.subarray(0, start), 0);
  signed.set(out.subarray(end), start);
  const md = await digest("SHA-256", signed);
  const cms = await createSignedData(md, signer.key, signer.cert, signer.chain);
  if (cms.length > reserved) throw new Error(`assinatura maior que o espaço reservado (${cms.length} bytes)`);
  out.set(
    Uint8Array.from(hexOf(cms), (c) => c.charCodeAt(0)),
    start + 1,
  );
  return out;
}

export interface PresignConfig {
  keyPem: string;
  certPem: string;
  location: string;
  trust?: TrustStore;
  at?: number;
}

const signerCache = new Map<string, Promise<PdfSigner>>();

/** (pdf, assinado?) — devolve o PDF sem mudança se não houver certificado ou se a assinatura falhar. */
export async function presignContract(pdf: Uint8Array, cfg: PresignConfig, code: string): Promise<[Uint8Array, boolean]> {
  if (!cfg.keyPem || !cfg.certPem) return [pdf, false];
  try {
    const cacheKey = `${cfg.keyPem}\n${cfg.certPem}`;
    let signer = cfg.trust ? null : signerCache.get(cacheKey);
    if (!signer) {
      signer = loadSigner(cfg.keyPem, cfg.certPem, cfg.trust);
      if (!cfg.trust) signerCache.set(cacheKey, signer);
      signer.catch(() => signerCache.delete(cacheKey));
    }
    const out = await signPdf(pdf, await signer, {
      reason: `Proposta de contrato ${code} emitida pela Automine`,
      location: cfg.location,
      at: cfg.at,
    });
    return [out, true];
  } catch (exc) {
    // sem a assinatura da Automine o contrato continua válido
    console.error(`pré-assinatura do contrato ${code} falhou: ${(exc as Error).message}`);
    return [pdf, false];
  }
}
