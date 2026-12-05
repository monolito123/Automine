/**
 * Pipeline de documentos no Worker: arquivo cifrado no banco, duplicados, .zip, texto vindo do gateway guardado para
 * reler, leitura de foto pela IA (Workers AI falso), modelo de reserva, provedor externo e teto de gasto.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { crc32, deflateRawSync } from "node:zlib";
import { loadSettings, type Settings } from "../src/config";
import { create, Session } from "../src/db/orm";
import { LLMReader, type AiBinding } from "../src/documents/llm";
import { DocumentPipeline } from "../src/documents/pipeline";
import { Client, Document, LLMUsage, migrate } from "../src/models";
import { newStorageKey, Storage } from "../src/storage";
import { utf8 } from "../src/util";
import { NodeSql } from "./support/sqlite";

/** Zip mínimo (deflate ou sem compressão), para testar a leitura de .zip. */
function makeZip(files: { name: string; data: Uint8Array; store?: boolean }[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, "utf-8");
    const body = f.store ? Buffer.from(f.data) : deflateRawSync(f.data);
    const crc = crc32(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(f.store ? 0 : 8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(f.store ? 0 : 8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(f.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, end]));
}

const NFE = `<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe"><NFe><infNFe Id="NFe35261099888777000166550010000012341000012345">
<ide><nNF>1234</nNF><dhEmi>2026-10-05T10:00:00-03:00</dhEmi><tpNF>1</tpNF></ide>
<emit><CNPJ>99888777000166</CNPJ><xNome>DISTRIBUIDORA FARMA LTDA</xNome></emit>
<det nItem="1"><prod><cProd>A1</cProd><xProd>DIPIRONA</xProd><NCM>30049099</NCM><CFOP>5405</CFOP><uCom>CX</uCom><qCom>100</qCom><vUnCom>10</vUnCom><vProd>1000.00</vProd></prod></det>
<total><ICMSTot><vNF>1000.00</vNF></ICMSTot></total></infNFe></NFe></nfeProc>`;

const DAS_TEXT = `Documento de Arrecadação do Simples Nacional
Período de Apuração: Outubro/2026   Data de Vencimento 20/11/2026
Valor Total do Documento 7.063,31
Totais   6.993,38   69,93   0,00   7.063,31`;

const LEITURA_LUZ = {
  tipo: "conta_energia", competencia: "2026-10", valor_total: 1653.18, pago: false, multa_e_juros: 34.38, codigo_receita: null,
  receita_do_mes: null, receita_12_meses: null, folha_12_meses: null, anexo_simples: null, consumo: 1850, demanda_contratada_kw: null,
  demanda_medida_kw: null, energia_reativa_rs: 86.4, linhas_telefonicas: null, total_folha: null, pro_labore: null,
  tarifas_bancarias: null, juros_bancarios: null, empresa_emissora: "Enel", vendas_por_modalidade: [], taxas_contratadas: [],
  confianca: 0.9,
};

class FakeAi implements AiBinding {
  calls: { model: string; inputs: Record<string, unknown> }[] = [];
  failing = new Set<string>();
  reply: unknown = LEITURA_LUZ;

  async run(model: string, inputs: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ model, inputs });
    if (this.failing.has(model)) throw new Error("5035: requires the Workers Paid plan");
    return {
      choices: [{ message: { role: "assistant", content: "```json\n" + JSON.stringify(this.reply) + "\n```" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4000, completion_tokens: 300, total_tokens: 4300 },
    };
  }
}

describe("pipeline de documentos no Worker", () => {
  let sql: NodeSql;
  let s: Session;
  let storage: Storage;
  let settings: Settings;
  let ai: FakeAi;
  let client: Client;
  let pdfCalls: number;

  const pipe = (llm: LLMReader | null = new LLMReader(settings, ai)): DocumentPipeline =>
    new DocumentPipeline(settings, storage, llm, async () => {
      pdfCalls += 1;
      return DAS_TEXT;
    });

  beforeEach(() => {
    sql = new NodeSql();
    migrate(sql);
    s = new Session(sql);
    storage = new Storage(sql, newStorageKey());
    settings = loadSettings({ LLM_MODEL: "@cf/moonshotai/kimi-k2.6" });
    ai = new FakeAi();
    pdfCalls = 0;
    client = s.add(create(Client, { cnpj: "11222333000181", razao_social: "COMERCIO EXEMPLO LTDA" }));
    s.flush();
  });

  it("guarda cifrado, lê e não repete o mesmo arquivo", async () => {
    const data = utf8(DAS_TEXT);
    const [first] = await pipe().ingest(s, { client, contact: null, data, filename: "das.txt", mime: "text/plain" });
    expect(first!.kind).toBe("das");
    expect(first!.needs_review).toBe(false);
    expect(first!.summary).toBe("DAS 10/2026: R$ 7.063,31, multa/juros R$ 69,93");
    const stored = sql.all<{ data: Uint8Array }>("SELECT data FROM file_chunks")[0]!.data;
    expect(Buffer.from(stored).includes(Buffer.from("Simples Nacional"))).toBe(false); // cifrado
    expect(await storage.get(first!.document.storage_path)).toEqual(data);
    const [again] = await pipe().ingest(s, { client, contact: null, data, filename: "outro-nome.txt", mime: "text/plain" });
    expect(again!.duplicate).toBe(true);
    expect(again!.document.id).toBe(first!.document.id);
    expect(ai.calls.length).toBe(0); // regras bastaram: nada de IA
  });

  it("abre .zip: ignora pastas, arquivos ocultos e zip dentro de zip", async () => {
    const zip = makeZip([
      { name: "notas/nota1.xml", data: utf8(NFE) },
      { name: "notas/.DS_Store", data: utf8("x") },
      { name: "notas/", data: new Uint8Array(0), store: true },
      { name: "dentro.zip", data: utf8("PK"), store: true },
      { name: "guias/das outubro.txt", data: utf8(DAS_TEXT), store: true },
    ]);
    const out = await pipe().ingest(s, { client, contact: null, data: zip, filename: "documentos.zip", mime: "application/zip" });
    expect(out.map((i) => [i.document.filename, i.kind])).toEqual([["nota1.xml", "nfe"], ["das outubro.txt", "das"]]);
    expect(out[0]!.summary).toBe("NF-e 1234 de DISTRIBUIDORA FARMA LTDA: R$ 1.000,00, 1 itens (compra)");
  });

  it("PDF com texto do gateway: lê, guarda o texto e relê sem converter de novo", async () => {
    const pdf = utf8("%PDF-1.4 fake");
    const [doc] = await pipe().ingest(s, {
      client, contact: null, data: pdf, filename: "DAS.pdf", mime: "application/pdf", pretext: { text: DAS_TEXT, method: "pdf" },
    });
    expect(doc!.kind).toBe("das");
    expect(doc!.document.text_method).toBe("pdf");
    expect(pdfCalls).toBe(0);
    const again = await pipe().reprocess(s, doc!.document, client, "das");
    expect(again.kind).toBe("das");
    expect(pdfCalls).toBe(0);
  });

  it("PDF sem texto do gateway: converte no Worker (toMarkdown) e guarda o texto", async () => {
    const [doc] = await pipe().ingest(s, { client, contact: null, data: utf8("%PDF-1.4 b"), filename: "guia.pdf", mime: "application/pdf" });
    expect(pdfCalls).toBe(1);
    expect(doc!.kind).toBe("das");
    expect(doc!.document.text_path).toBeTruthy();
    await pipe().reprocess(s, doc!.document, client);
    expect(pdfCalls).toBe(1);
  });

  it("foto sem OCR: a IA lê a imagem; o modelo pago recusou e o Gemma respondeu", async () => {
    ai.failing.add("@cf/moonshotai/kimi-k2.6");
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const [doc] = await pipe().ingest(s, { client, contact: null, data: jpg, filename: "conta.jpg", mime: "image/jpeg", caption: "conta de luz" });
    expect(ai.calls.map((c) => c.model)).toEqual(["@cf/moonshotai/kimi-k2.6", "@cf/google/gemma-4-26b-a4b-it"]);
    const sent = ai.calls[1]!.inputs as { messages: { content: unknown }[]; response_format: { type: string }; chat_template_kwargs: unknown };
    expect(sent.response_format.type).toBe("json_schema");
    expect(sent.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(JSON.stringify(sent.messages[1]!.content)).toContain("data:image/jpeg;base64,/9j/4AECAw==");
    expect(doc!.kind).toBe("conta_energia");
    expect(doc!.document.extracted._lido_por_ia).toBe(true);
    expect(doc!.summary).toBe("Energia 10/2026: R$ 1.653,18, 1850 kWh");
    const usage = s.all(LLMUsage);
    expect(usage.map((u) => [u.model, u.cost_usd])).toEqual([["@cf/google/gemma-4-26b-a4b-it", 0.00049]]);
  });

  it("teto de gasto atingido: não chama a IA e manda para revisão", async () => {
    s.add(create(LLMUsage, { client_id: client.id, purpose: "documento", model: "x", input_tokens: 1, output_tokens: 1, cost_usd: 5 }));
    s.flush();
    const [doc] = await pipe().ingest(s, { client, contact: null, data: new Uint8Array([0xff, 0xd8, 9]), filename: "f.jpg", mime: "image/jpeg" });
    expect(ai.calls.length).toBe(0);
    expect(doc!.needs_review).toBe(true);
    expect(doc!.document.status).toBe("revisar");
  });

  it("provedor externo compatível com OpenAI tem prioridade", async () => {
    settings = loadSettings({ LLM_PROVIDER_URL: "https://api.exemplo.ai/v1/", LLM_PROVIDER_MODEL: "kimi-k2.6", LLM_PROVIDER_KEY: "sk-teste" });
    const requests: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(LEITURA_LUZ) } }], usage: { prompt_tokens: 1000, completion_tokens: 100 },
      }));
    }) as unknown as typeof fetch;
    const llm = new LLMReader(settings, ai, fetcher);
    expect(llm.models).toEqual(["kimi-k2.6", "@cf/google/gemma-4-26b-a4b-it"]); // o Workers AI fica de reserva
    const [doc] = await pipe(llm).ingest(s, { client, contact: null, data: new Uint8Array([0xff, 0xd8, 7]), filename: "x.jpg", mime: "image/jpeg" });
    expect(doc!.kind).toBe("conta_energia");
    expect(ai.calls.length).toBe(0);
    expect(requests[0]!.url).toBe("https://api.exemplo.ai/v1/chat/completions");
    expect((requests[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer sk-teste");
    const body = JSON.parse(String(requests[0]!.init.body));
    expect(body.model).toBe("kimi-k2.6");
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(s.all(LLMUsage)[0]!.cost_usd).toBe(0.0014); // preço conservador sem LLM_PROVIDER_PRICES
  });

  it("resposta fora do esquema não vira leitura", async () => {
    ai.reply = { tipo: "desconhecido", confianca: 0.99 };
    const [doc] = await pipe().ingest(s, { client, contact: null, data: new Uint8Array([0xff, 0xd8, 1]), filename: "y.jpg", mime: "image/jpeg" });
    expect(doc!.kind).toBe("outro");
    expect(doc!.summary).toBe("y.jpg: não identifiquei o conteúdo");
    expect(s.count(Document)).toBe(1);
  });
});
