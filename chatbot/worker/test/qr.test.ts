import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { QrCode, qrPdfOps } from "../src/pdf/qr";

// Matrizes geradas pela biblioteca qrcode (Python) com a mesma versão e máscara: o gerador próprio tem de bater bit a bit.
const EXPECTED = JSON.parse(readFileSync(new URL("./fixtures/qr-expected.json", import.meta.url), "utf8")) as {
  text: string;
  version: number;
  mask: number;
  rows: string[];
}[];

describe("QR Code do PIX", () => {
  test("igual à biblioteca de referência (modo byte, nível M)", () => {
    for (const c of EXPECTED) {
      const qr = QrCode.encode(c.text, c.mask);
      expect(qr.version).toBe(c.version);
      expect(qr.modules.map((r) => r.map((v) => (v ? "1" : "0")).join(""))).toEqual(c.rows);
    }
  });

  test("escolhe a menor versão e uma máscara válida", () => {
    const qr = QrCode.encode(EXPECTED.find((c) => c.text.startsWith("0002"))!.text);
    expect(qr.size).toBe(qr.version * 4 + 17);
    expect(qr.mask).toBeGreaterThanOrEqual(0);
    expect(qr.mask).toBeLessThan(8);
    const ops = qrPdfOps(qr, 10, 10, 100, 800);
    expect(ops.startsWith("q 0 0 0 rg")).toBe(true);
    expect(ops.endsWith("f Q")).toBe(true);
  });

  test("texto longo demais", () => {
    expect(() => QrCode.encode("x".repeat(3000))).toThrow();
  });
});
