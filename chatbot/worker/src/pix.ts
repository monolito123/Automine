/** PIX "copia e cola" estático (BR Code, padrão EMV do Banco Central). Gratuito e sem API bancária. */
import { fmtFixed, utf8 } from "./util";

function ascii(text: string): string {
  return (text ?? "")
    .normalize("NFKD") // os acentos soltos saem junto com o resto que não é ASCII
    .replace(/[^\x00-\x7f]/g, "");
}

function field(tag: string, value: string): string {
  if (value.length > 99) throw new Error(`campo ${tag} maior que 99 caracteres`);
  return `${tag}${String(value.length).padStart(2, "0")}${value}`;
}

/** CRC16-CCITT (polinômio 0x1021, valor inicial 0xFFFF). */
export function crc16(payload: string): string {
  let crc = 0xffff;
  for (const byte of utf8(payload)) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
      crc &= 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

export function brCode(key: string, name: string, city: string, amount: number | null = null, txid = "***", description = ""): string {
  if (!key) throw new Error("chave PIX não configurada (COMPANY_PIX_CHAVE)");
  let account = field("00", "br.gov.bcb.pix") + field("01", key.trim());
  if (description) account += field("02", ascii(description).slice(0, 40));
  const tx = txid.replace(/[^A-Za-z0-9]/g, "").slice(0, 25) || "***";
  const payload =
    field("00", "01") +
    field("26", account) +
    field("52", "0000") +
    field("53", "986") +
    (amount ? field("54", fmtFixed(amount, 2)) : "") +
    field("58", "BR") +
    field("59", ascii(name).toUpperCase().slice(0, 25) || "AUTOMINE") +
    field("60", ascii(city).toUpperCase().slice(0, 15) || "SAO PAULO") +
    field("62", field("05", tx)) +
    "6304";
  return payload + crc16(payload);
}
