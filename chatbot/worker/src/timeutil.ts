/**
 * Datas e horas. No banco os instantes ficam em milissegundos UTC (número); as datas de calendário como
 * texto "AAAA-MM-DD". Na tela, horário de Brasília.
 *
 * O relógio é trocável (`clock.now`) para os testes andarem no tempo.
 */
export type Ts = number; // instante em ms desde 1970 (UTC)
export type DateStr = string; // "AAAA-MM-DD"

export const LOCAL_TZ = "America/Sao_Paulo";
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const clock = { now: (): Ts => Date.now() };

export function utcnow(): Ts {
  return clock.now();
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

let formatter: Intl.DateTimeFormat | null = null;
const partsCache = new Map<number, LocalParts>();

/** Partes da data/hora em Brasília (com cache por minuto). */
export function localParts(ts: Ts): LocalParts {
  const key = Math.floor(ts / MINUTE);
  const hit = partsCache.get(key);
  if (hit) return { ...hit, second: Math.floor((ts % MINUTE) / 1000) };
  formatter ??= new Intl.DateTimeFormat("en-US", {
    timeZone: LOCAL_TZ,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const out: Record<string, number> = {};
  for (const p of formatter.formatToParts(new Date(key * MINUTE))) {
    if (p.type !== "literal") out[p.type] = Number(p.value);
  }
  const parts: LocalParts = {
    year: out.year!,
    month: out.month!,
    day: out.day!,
    hour: out.hour! % 24,
    minute: out.minute!,
    second: 0,
  };
  if (partsCache.size > 512) partsCache.clear();
  partsCache.set(key, parts);
  return { ...parts, second: Math.floor((ts % MINUTE) / 1000) };
}

/** Diferença (ms) entre o horário de Brasília e o UTC naquele instante (ex.: -3h). */
export function localOffset(ts: Ts): number {
  const p = localParts(ts);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
  return asUtc - Math.floor(ts / MINUTE) * MINUTE;
}

/** Data de calendário em Brasília de um instante. */
export function localDate(ts: Ts): DateStr {
  const p = localParts(ts);
  return dateOf(p.year, p.month, p.day);
}

/** Instante UTC de uma data/hora de Brasília. */
export function localToUtc(d: DateStr, hour = 0, minute = 0): Ts {
  const [y, m, dd] = ymd(d);
  const naive = Date.UTC(y, m - 1, dd, hour, minute, 0);
  let ts = naive - localOffset(naive);
  ts = naive - localOffset(ts); // segunda passada acerta mudanças de fuso no meio do caminho
  return ts;
}

export function today(): DateStr {
  return localDate(utcnow());
}

// --------------------------------------------------------------------------- datas de calendário

export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function dateOf(year: number, month: number, day: number): DateStr {
  return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
}

export function ymd(d: DateStr): [number, number, number] {
  return [Number(d.slice(0, 4)), Number(d.slice(5, 7)), Number(d.slice(8, 10))];
}

function toUtcDays(d: DateStr): number {
  const [y, m, dd] = ymd(d);
  return Date.UTC(y, m - 1, dd) / DAY;
}

function fromUtcDays(n: number): DateStr {
  const dt = new Date(n * DAY);
  return dateOf(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function addDays(d: DateStr, n: number): DateStr {
  return fromUtcDays(toUtcDays(d) + n);
}

/** Dias de a até b (b - a). */
export function daysBetween(a: DateStr, b: DateStr): number {
  return toUtcDays(b) - toUtcDays(a);
}

/** Dia da semana como no Python: segunda = 0 ... domingo = 6. */
export function weekday(d: DateStr): number {
  const [y, m, dd] = ymd(d);
  return (new Date(Date.UTC(y, m - 1, dd)).getUTCDay() + 6) % 7;
}

export function isValidDate(d: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const [y, m, dd] = ymd(d);
  const dt = new Date(Date.UTC(y, m - 1, dd));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === dd;
}

export function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Soma meses mantendo o dia (limitado ao último dia do mês). */
export function addMonths(d: DateStr, n: number): DateStr {
  const [y, m, dd] = ymd(d);
  const idx = y * 12 + (m - 1) + n;
  const ny = Math.floor(idx / 12);
  const nm = (idx % 12) + 1;
  return dateOf(ny, nm, Math.min(dd, lastDayOfMonth(ny, nm)));
}

// --------------------------------------------------------------------------- formatação

export function fmtDate(d: DateStr | Ts | null | undefined): string {
  if (d === null || d === undefined || d === "") return "-";
  const s = typeof d === "number" ? localDate(d) : d;
  return `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
}

export function fmtDatetime(ts: Ts | null | undefined): string {
  if (ts === null || ts === undefined) return "-";
  const p = localParts(ts);
  return `${pad2(p.day)}/${pad2(p.month)}/${p.year} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** Instante em ISO 8601 (UTC, sem fuso, como o Python guardava). */
export function isoTs(ts: Ts | null | undefined): string | null {
  if (ts === null || ts === undefined) return null;
  return new Date(ts).toISOString().slice(0, 19);
}

export function parseIsoTs(s: string | null | undefined): Ts | null {
  if (!s) return null;
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
  return Number.isNaN(t) ? null : t;
}

// --------------------------------------------------------------------------- competências (AAAA-MM)

export function competenceOf(d: DateStr): string {
  return d.slice(0, 7);
}

export function previousCompetence(d: DateStr): string {
  let [year, month] = ymd(d);
  month -= 1;
  if (month === 0) {
    year -= 1;
    month = 12;
  }
  return `${String(year).padStart(4, "0")}-${pad2(month)}`;
}

export function competenceLabel(comp: string | null | undefined): string {
  if (!comp || comp.length !== 7) return comp || "-";
  return `${comp.slice(5, 7)}/${comp.slice(0, 4)}`;
}

/** Meses completos entre duas datas (end >= start). */
export function monthsBetween(start: DateStr, end: DateStr): number {
  const [sy, sm] = ymd(start);
  const [ey, em] = ymd(end);
  return Math.max(0, (ey - sy) * 12 + (em - sm));
}

/** Competência deslocada em n meses. */
export function shiftCompetence(comp: string, n: number): string {
  const y = Number(comp.slice(0, 4));
  const m = Number(comp.slice(5, 7));
  const idx = y * 12 + (m - 1) + n;
  return `${String(Math.floor(idx / 12)).padStart(4, "0")}-${pad2((idx % 12) + 1)}`;
}
