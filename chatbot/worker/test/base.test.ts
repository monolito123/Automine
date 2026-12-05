/** Base: números e textos iguais à versão Python (casos gerados por ela), feriados, PIX e a camada de dados. */
import { describe, expect, it } from "vitest";
import golden from "./fixtures/golden-util.json";
import holidaysFixture from "./fixtures/holidays.json";
import statsFixture from "./fixtures/golden-stats.json";
import * as util from "../src/util";
import { brCode, crc16 } from "../src/pix";
import { addBusinessDays, competenceDueDate, holidays } from "../src/calendar";
import { Database } from "../src/db/orm";
import { Client, Contact, migrate, nextCode, runOnce } from "../src/models";
import { create } from "../src/db/orm";
import { NodeSql } from "./support/sqlite";
import { storageUsage } from "../src/storage";
import type { Sql } from "../src/db/sql";
import { clock, localDate, localToUtc, fmtDatetime, addMonths, weekday } from "../src/timeutil";

type G = Record<string, unknown[]>;
const g = golden as unknown as G;

describe("números como no Python", () => {
  it("brl", () => {
    for (const [x, a, b] of g.brl as [number, string, string][]) {
      expect(util.brl(x)).toBe(a);
      expect(util.brl(x, false)).toBe(b);
    }
  });
  it("pct", () => {
    for (const [x, a, b, c] of g.pct as [number, string, string, string][]) {
      expect([util.pct(x), util.pct(x, 1), util.pct(x, 0)]).toEqual([a, b, c]);
    }
  });
  it("sum, mean e median exatamente como no Python", () => {
    for (const c of statsFixture as { v: number[]; sum: number; mean: number; median: number }[]) {
      expect(util.sum(c.v)).toBe(c.sum);
      expect(util.mean(c.v)).toBe(c.mean);
      expect(util.median(c.v)).toBe(c.median);
    }
  });
  it("round e formato", () => {
    for (const [x, r2, r0, r1] of g.round as [number, number, number, number][]) {
      expect(util.pyRound(x, 2)).toBe(r2);
      expect(util.pyRound(x)).toBe(r0);
      expect(util.pyRound(x, 1)).toBe(r1);
    }
    for (const [x, s] of g.fixed4 as [number, string][]) expect(util.fmtFixed(x, 4)).toBe(s);
  });
  it("parse_number", () => {
    for (const [s, v] of g.parse as [string, number | null][]) expect([s, util.parseNumber(s)]).toEqual([s, v]);
  });
});

describe("textos e documentos", () => {
  it("normalize", () => {
    for (const [s, v] of g.normalize as [string, string][]) expect(util.normalize(s)).toBe(v);
  });
  it("cnpj e cpf", () => {
    for (const [s, ok, fmt, clean] of g.cnpj as [string, boolean, string, string][]) {
      expect([s, util.validCnpj(s), util.fmtCnpj(s), util.cleanCnpj(s)]).toEqual([s, ok, fmt, clean]);
    }
    for (const [s, ok, fmt, mask] of g.cpf as [string, boolean, string, string][]) {
      expect([s, util.validCpf(s), util.fmtCpf(s), util.maskCpf(s)]).toEqual([s, ok, fmt, mask]);
    }
    for (const [s, v] of g.redact as [string, string][]) expect(util.redactCpf(s)).toBe(v);
  });
  it("telefone, e-mail e divisão de mensagens", () => {
    for (const [s, v] of g.phone as [string, string][]) expect(util.fmtPhone(s)).toBe(v);
    for (const [s, ok, mask] of g.email as [string, boolean, string][]) expect([util.validEmail(s), util.maskEmail(s)]).toEqual([ok, mask]);
    for (const [t, parts] of g.split as [string, string[]][]) expect(util.splitMessage(t, 50)).toEqual(parts);
  });
  it("PIX", () => {
    expect(crc16("123456789")).toBe((g.crc as string[])[0]);
    const [a, b] = g.pix as string[];
    expect(brCode("vendas@automine.com.br", "AUTOMINE GESTÃO", "São Paulo", 1234.5, "FAT-2026-000001", "Fatura FAT-2026-000001")).toBe(a);
    expect(brCode("12345678000190", "Empresa", "Rio", null)).toBe(b);
  });
});

describe("calendário", () => {
  it("feriados nacionais e estaduais iguais aos da biblioteca python-holidays", () => {
    const fx = holidaysFixture as Record<string, string[]>;
    for (const [uf, dates] of Object.entries(fx)) {
      const mine: string[] = [];
      for (let y = 2024; y <= 2032; y++) mine.push(...holidays(uf, y));
      expect([uf, [...new Set(mine)].sort()]).toEqual([uf, dates]);
    }
  });
  it("prazos em dias úteis", () => {
    for (const [c, n, uf, d] of g.due as [string, number, string, string][]) expect(competenceDueDate(c, n, uf)).toBe(d);
    for (const [d, n, v] of g.addbd as [string, number, string][]) expect(addBusinessDays(d, n, "SP")).toBe(v);
  });
  it("horário de Brasília", () => {
    const ts = Date.UTC(2026, 11, 2, 13, 0);
    expect(localDate(ts)).toBe("2026-12-02");
    expect(fmtDatetime(ts)).toBe("02/12/2026 10:00");
    expect(localToUtc("2026-12-02", 10)).toBe(ts);
    expect(localDate(Date.UTC(2026, 11, 3, 2, 59))).toBe("2026-12-02");
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(weekday("2026-12-04")).toBe(4);
  });
});

describe("camada de dados", () => {
  function db(): Database {
    const sql = new NodeSql();
    migrate(sql);
    return new Database(sql);
  }

  it("mapa de identidade, JSON alterado por dentro e flush automático", async () => {
    const d = db();
    await d.session((s) => {
      const c = s.add(create(Client, { cnpj: "11222333000181", razao_social: "PADARIA" }));
      s.flush();
      expect(c.id).toBe(1);
      expect(s.get(Client, 1)).toBe(c);
      c.profile.faturamento = 1000; // alteração interna de JSON
      const ct = s.add(create(Contact, { wa_id: "5511999999999", client_id: c.id, name: "joão da silva" }));
      expect(ct.first_name).toBe("João");
      expect(s.first(Contact, "client_id = ?", c.id)).toBe(ct);
    });
    await d.session((s) => {
      const c = s.get(Client, 1)!;
      expect(c.profile).toEqual({ faturamento: 1000 });
      expect(c.display_name).toBe("PADARIA");
      expect(c.status).toBe("onboarding");
      expect(s.count(Contact)).toBe(1);
    });
  });

  it("rollback desfaz inclusões, alterações e exclusões, mesmo depois de await", async () => {
    const d = db();
    await d.session((s) => {
      s.add(create(Client, { cnpj: "1", razao_social: "A" }));
      s.add(create(Client, { cnpj: "2", razao_social: "B" }));
    });
    await expect(
      d.session(async (s) => {
        const a = s.first(Client, "cnpj = ?", "1")!;
        a.razao_social = "MUDOU";
        s.delete(s.first(Client, "cnpj = ?", "2")!);
        s.add(create(Client, { cnpj: "3" }));
        s.flush();
        await new Promise((r) => setTimeout(r, 1));
        throw new Error("falhou");
      }),
    ).rejects.toThrow("falhou");
    await d.session((s) => {
      const rows = s.all(Client, "ORDER BY id").map((c) => [c.cnpj, c.razao_social]);
      expect(rows).toEqual([
        ["1", "A"],
        ["2", "B"],
      ]);
    });
  });

  it("códigos sequenciais, execução única e updated_at", async () => {
    const d = db();
    clock.now = () => Date.UTC(2026, 11, 2, 13);
    await d.session((s) => {
      expect(nextCode(s, "op", "OP-")).toBe("OP-000001");
      expect(nextCode(s, "op", "OP-")).toBe("OP-000002");
      expect(runOnce(s, "lembrete", "2026-12-02")).toBe(true);
      expect(runOnce(s, "lembrete", "2026-12-02")).toBe(false);
      s.add(create(Client, { cnpj: "9" }));
    });
    clock.now = () => Date.UTC(2026, 11, 3, 13);
    await d.session((s) => {
      const c = s.first(Client)!;
      c.plan = "prata";
    });
    await d.session((s) => {
      const c = s.first(Client)!;
      expect(c.updated_at).toBe(Date.UTC(2026, 11, 3, 13));
      expect(c.created_at).toBe(Date.UTC(2026, 11, 2, 13));
    });
    clock.now = () => Date.now();
  });
});

describe("espaço do banco", () => {
  const sized = (bytes: number) => ({ size: () => bytes }) as unknown as Sql;

  it("avisa a partir de 80% do limite do plano", () => {
    expect(storageUsage(sized(120_000_000), 1000)).toEqual({ mb: 120, pct: 12, warning: null });
    const near = storageUsage(sized(850_400_000), 1000);
    expect(near.warning).toBe(
      "banco com 850 MB de 1000 MB (85%): cheio, o robô para de gravar — veja docs/CUSTOS.md (armazenamento)",
    );
    expect(storageUsage(sized(850_400_000), 10_000).warning).toBeNull(); // Workers Paid: 10 GB por objeto
  });

  it("tamanho real do SQLite", () => {
    const sql = new NodeSql();
    sql.run("CREATE TABLE t (x BLOB)");
    sql.run("INSERT INTO t VALUES (?)", new Uint8Array(2_000_000));
    expect(storageUsage(sql, 1000).mb).toBeGreaterThan(2);
  });
});
