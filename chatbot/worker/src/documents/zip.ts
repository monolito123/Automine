/**
 * Leitor de arquivos .zip (e do .xlsx, que é um zip) sem dependências: lê o diretório central e descompacta com o
 * DecompressionStream nativo do Worker. Protegido contra "bomba de zip": nunca descompacta além do tamanho declarado.
 */

export interface ZipEntry {
  /** nome com o caminho, como no zip ("pasta/arquivo.xml") */
  filename: string;
  /** tamanho descompactado declarado */
  fileSize: number;
  compressedSize: number;
  method: number;
  flags: number;
  offset: number;
  isDir: boolean;
}

export class BadZipFile extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadZipFile";
  }
}

// CP437: nome dos arquivos de zips antigos (sem a marca de UTF-8), como o zipfile do Python decodifica
const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";

function cp437(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80];
  return out;
}

function u16(d: Uint8Array, i: number): number {
  return d[i]! | (d[i + 1]! << 8);
}

function u32(d: Uint8Array, i: number): number {
  return (d[i]! | (d[i + 1]! << 8) | (d[i + 2]! << 16) | (d[i + 3]! << 24)) >>> 0;
}

function u64(d: Uint8Array, i: number): number {
  return u32(d, i) + u32(d, i + 4) * 2 ** 32;
}

/** Entradas do diretório central, na ordem do arquivo (como `ZipFile.infolist()`). */
export function listZip(data: Uint8Array): ZipEntry[] {
  const minEocd = 22;
  if (data.length < minEocd) throw new BadZipFile("File is not a zip file");
  let eocd = -1;
  for (let i = data.length - minEocd; i >= Math.max(0, data.length - minEocd - 0xffff); i--) {
    if (u32(data, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new BadZipFile("File is not a zip file");
  let count = u16(data, eocd + 10);
  let cdSize = u32(data, eocd + 12);
  let cdOffset = u32(data, eocd + 16);
  // ZIP64: o localizador fica logo antes do fim do diretório central
  let zip64 = false;
  const loc = eocd - 20;
  if (loc >= 0 && u32(data, loc) === 0x07064b50) {
    const z64 = u64(data, loc + 8);
    if (z64 + 56 <= data.length && u32(data, z64) === 0x06064b50) {
      zip64 = true;
      count = u64(data, z64 + 32);
      cdSize = u64(data, z64 + 40);
      cdOffset = u64(data, z64 + 48);
    }
  }
  // zip com dados antes (ex.: autoextraível): tudo fica deslocado, como o zipfile do Python calcula
  const base = eocd - cdSize - cdOffset - (zip64 ? 56 + 20 : 0);
  const entries: ZipEntry[] = [];
  let p = cdOffset + base;
  for (let n = 0; n < count; n++) {
    if (p + 46 > data.length || u32(data, p) !== 0x02014b50) throw new BadZipFile("Bad magic number for central directory");
    const flags = u16(data, p + 8);
    const method = u16(data, p + 10);
    let compressedSize = u32(data, p + 20);
    let fileSize = u32(data, p + 24);
    const nameLen = u16(data, p + 28);
    const extraLen = u16(data, p + 30);
    const commentLen = u16(data, p + 32);
    let offset = u32(data, p + 42);
    const nameBytes = data.subarray(p + 46, p + 46 + nameLen);
    const filename = flags & 0x800 ? new TextDecoder("utf-8").decode(nameBytes) : cp437(nameBytes);
    // campos ZIP64 no "extra" quando os tamanhos não cabem em 32 bits
    let e = p + 46 + nameLen;
    const extraEnd = e + extraLen;
    while (e + 4 <= extraEnd) {
      const id = u16(data, e);
      const size = u16(data, e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (fileSize === 0xffffffff) (fileSize = u64(data, q)), (q += 8);
        if (compressedSize === 0xffffffff) (compressedSize = u64(data, q)), (q += 8);
        if (offset === 0xffffffff) offset = u64(data, q);
      }
      e += 4 + size;
    }
    entries.push({ filename, fileSize, compressedSize, method, flags, offset: offset + base, isDir: filename.endsWith("/") });
    p = extraEnd + commentLen;
  }
  return entries;
}

async function inflateRaw(input: Uint8Array, limit: number): Promise<Uint8Array> {
  const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const take = Math.min(value.length, limit - total);
    if (take > 0) parts.push(take === value.length ? value : value.subarray(0, take));
    total += take;
    if (total >= limit) {
      await reader.cancel();
      break;
    }
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const part of parts) {
    out.set(part, o);
    o += part.length;
  }
  return out;
}

/** Conteúdo de uma entrada (no máximo o tamanho declarado). */
export async function readZipEntry(data: Uint8Array, entry: ZipEntry): Promise<Uint8Array> {
  if (entry.flags & 0x1) throw new BadZipFile(`File ${entry.filename} is encrypted, password required for extraction`);
  const h = entry.offset;
  if (h + 30 > data.length || u32(data, h) !== 0x04034b50) throw new BadZipFile("Bad magic number for file header");
  const start = h + 30 + u16(data, h + 26) + u16(data, h + 28);
  const raw = data.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return raw.slice(0, entry.fileSize);
  if (entry.method === 8) return inflateRaw(raw, entry.fileSize);
  throw new BadZipFile(`compression method ${entry.method} not supported`);
}

/** Lê os arquivos pedidos de um zip (nome exato, sem diferenciar maiúsculas). */
export async function readZipFiles(data: Uint8Array, names: string[]): Promise<Map<string, Uint8Array>> {
  const wanted = new Map(names.map((n) => [n.toLowerCase(), n]));
  const out = new Map<string, Uint8Array>();
  for (const entry of listZip(data)) {
    const key = wanted.get(entry.filename.toLowerCase());
    if (key !== undefined && !out.has(key)) out.set(key, await readZipEntry(data, entry));
  }
  return out;
}
