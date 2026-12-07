/** Histórico de mensagens: CPF guardado mascarado e texto das conversas apagado junto com as provas de comissão. */
import { beforeEach, describe, expect, it } from "vitest";
import { create } from "../src/db/orm";
import { AuditLog, Contact, MessageLog } from "../src/models";
import { redactCpf } from "../src/util";
import { ADMIN, CLIENT_CPF, CLIENT_WA, Harness, textsTo } from "./support/harness";
import { activate, CNPJ_DIGITS, onboard, terminate } from "./support/journey";

let h: Harness;
beforeEach(async () => {
  h = await Harness.create();
});

const bodies = (wa = CLIENT_WA) => h.q((s) => s.all(MessageLog, "wa_id = ? ORDER BY id", wa).map((m) => m.body));

describe("CPF mascarado", () => {
  it.each([
    ["meu cpf é 529.982.247-25", "meu cpf é ***.982.247-**"],
    ["52998224725", "***.982.247-**"],
    ["CPF 123.456.789-00", "CPF 123.456.789-00"], // inválido: não é CPF
    ["CNPJ 11.222.333/0001-81 e 11222333000181", "CNPJ 11.222.333/0001-81 e 11222333000181"],
    ["fone 5511988887777", "fone 5511988887777"],
    ["", ""],
    [null, null],
  ])("redactCpf(%j) = %j", (text, expected) => {
    expect(redactCpf(text)).toBe(expected);
  });
});

it("o CPF digitado no cadastro fica guardado mascarado", async () => {
  await onboard(h);
  const stored = bodies().map((b) => b || "").join("\n");
  expect(stored).not.toContain(CLIENT_CPF);
  expect(stored).toContain("***.982.247-**");
  expect(h.q((s) => s.first(Contact, "wa_id = ?", CLIENT_WA)!.cpf)).toBe(CLIENT_CPF);
});

it("histórico gravado antes da máscara é corrigido uma vez", async () => {
  h.q((s) =>
    s.add(create(MessageLog, { wa_message_id: "antiga", wa_id: CLIENT_WA, direction: "in", msg_type: "text", body: "meu cpf: 529.982.247-25" })),
  );
  await h.runDays("2026-12-03");
  expect(bodies()).toEqual(["meu cpf: ***.982.247-**"]);
});

it("o texto do histórico sai junto com as provas de comissão", async () => {
  await activate(h);
  await terminate(h);
  expect(textsTo(await h.send(ADMIN, `/guardar ${CNPJ_DIGITS}`), ADMIN)).toContain("• texto do histórico de mensagens: ");
  const before = bodies();
  expect(before.length).toBeGreaterThan(0);
  expect(before.every(Boolean)).toBe(true);

  h.goto("2031-11-25");
  await h.tick();
  expect(textsTo(h.outbox(), ADMIN)).toContain(`Em 02/12/2031 saem ${before.length} mensagens (texto do histórico de mensagens)`);

  h.goto("2031-12-02");
  await h.tick();
  const after = bodies();
  expect(after).toHaveLength(before.length); // fica o registro de cada mensagem, sem o texto
  expect(after.some(Boolean)).toBe(false);
  expect(h.q((s) => s.first(AuditLog, "action = ?", "historico_eliminado")!.details.quantidade)).toBe(before.length);
});
