/**
 * Dias úteis: feriados nacionais e estaduais (mesmas regras da biblioteca python-holidays usada antes,
 * a partir de 2000). Feriados municipais não entram (o prazo usa o calendário estadual).
 */
import { addDays, dateOf, ymd, weekday, type DateStr } from "./timeutil";

function easter(year: number): DateStr {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return dateOf(year, month, day);
}

/** Primeiro domingo na data ou depois dela. */
function firstSundayFrom(d: DateStr): DateStr {
  return addDays(d, (6 - weekday(d) + 7) % 7);
}

/** Acre: feriados de terça, quarta ou quinta passam para a sexta seguinte (desde 2009). */
function acreMovable(year: number, month: number, day: number): DateStr {
  const d = dateOf(year, month, day);
  if (year < 2009) return d;
  const shift: Record<number, number> = { 1: 3, 2: 2, 3: 1 };
  const s = shift[weekday(d)];
  return s ? addDays(d, s) : d;
}

function stateHolidays(uf: string, year: number): DateStr[] {
  const d = (m: number, dd: number) => dateOf(year, m, dd);
  const out: DateStr[] = [];
  const add = (cond: boolean, date: DateStr) => {
    if (cond) out.push(date);
  };
  switch (uf) {
    case "AC":
      add(year >= 2005, acreMovable(year, 1, 23));
      add(year >= 2002, acreMovable(year, 3, 8));
      add(true, d(6, 15));
      add(year >= 2004, acreMovable(year, 9, 5));
      add(true, acreMovable(year, 11, 17));
      break;
    case "AL":
      add(true, d(6, 24));
      add(true, d(6, 29));
      add(true, d(9, 16));
      add(year <= 2023, d(11, 20));
      add(year >= 2013, d(11, 30));
      break;
    case "AM":
      add(true, d(9, 5));
      add(year >= 2010 && year <= 2023, d(11, 20));
      break;
    case "AP":
      add(year >= 2003, d(3, 19));
      add(year >= 2012, d(7, 25));
      add(true, d(9, 13));
      add(year >= 2008 && year <= 2023, d(11, 20));
      break;
    case "BA":
      add(true, d(7, 2));
      break;
    case "CE":
      add(true, d(3, 19));
      add(true, d(3, 25));
      add(year >= 2004, d(8, 15));
      break;
    case "DF":
      add(true, d(4, 21));
      add(true, d(11, 30));
      break;
    case "ES":
      add(year >= 2020, addDays(easter(year), 8));
      break;
    case "GO":
      add(true, d(7, 26));
      add(true, d(10, 24));
      break;
    case "MA":
      add(true, d(7, 28));
      break;
    case "MG":
      add(true, d(4, 21));
      break;
    case "MS":
      add(true, d(10, 11));
      break;
    case "MT":
      add(year >= 2003 && year <= 2023, d(11, 20));
      break;
    case "PA":
      add(true, d(8, 15));
      break;
    case "PB":
      add(true, d(8, 5));
      break;
    case "PE":
      if (year >= 2018) add(true, d(3, 6));
      else if (year >= 2008) add(true, firstSundayFrom(d(3, 1)));
      break;
    case "PI":
      add(true, d(10, 19));
      break;
    case "PR":
      add(true, year >= 2014 ? d(11, 15) : d(12, 19));
      break;
    case "RJ":
      add(year >= 2009, addDays(easter(year), -47));
      add(year >= 2008, d(4, 23));
      add(year >= 2002 && year <= 2023, d(11, 20));
      break;
    case "RN":
      add(year >= 2000, d(8, 7));
      add(year >= 2007, d(10, 3));
      break;
    case "RO":
      add(true, d(1, 4));
      add(year >= 2002, d(6, 18));
      break;
    case "RR":
      add(true, d(10, 5));
      break;
    case "RS":
      add(true, d(9, 20));
      break;
    case "SC":
      if (year >= 2004) add(true, year >= 2005 ? firstSundayFrom(d(8, 11)) : d(8, 11));
      add(true, year >= 1999 && year !== 2004 ? firstSundayFrom(d(11, 25)) : d(11, 25));
      break;
    case "SE":
      add(true, d(7, 8));
      break;
    case "SP":
      add(year >= 1997, d(7, 9));
      break;
    case "TO":
      add(year >= 1998, d(3, 18));
      add(true, d(9, 8));
      add(true, d(10, 5));
      break;
    default:
      break;
  }
  return out;
}

const cache = new Map<string, Set<DateStr>>();

export function holidays(uf: string, year: number): Set<DateStr> {
  const key = `${uf}:${year}`;
  let set = cache.get(key);
  if (set) return set;
  const d = (m: number, dd: number) => dateOf(year, m, dd);
  const list = [d(1, 1), addDays(easter(year), -2), d(4, 21), d(5, 1), d(9, 7), d(10, 12), d(11, 2), d(11, 15), d(12, 25)];
  if (year >= 2024) list.push(d(11, 20));
  list.push(...stateHolidays(uf, year));
  set = new Set(list);
  if (cache.size > 128) cache.clear();
  cache.set(key, set);
  return set;
}

export function isBusinessDay(d: DateStr, uf = "SP"): boolean {
  return weekday(d) < 5 && !holidays(uf || "SP", ymd(d)[0]).has(d);
}

export function addBusinessDays(d: DateStr, n: number, uf = "SP"): DateStr {
  const step = n >= 0 ? 1 : -1;
  let remaining = Math.abs(n);
  let current = d;
  while (remaining) {
    current = addDays(current, step);
    if (isBusinessDay(current, uf)) remaining -= 1;
  }
  return current;
}

export function nthBusinessDay(year: number, month: number, n: number, uf = "SP"): DateStr {
  let current = dateOf(year, month, 1);
  let count = 0;
  for (;;) {
    if (isBusinessDay(current, uf)) {
      count += 1;
      if (count === n) return current;
    }
    current = addDays(current, 1);
  }
}

/** Dias úteis em (start, end]. */
export function businessDaysBetween(start: DateStr, end: DateStr, uf = "SP"): number {
  if (end <= start) return 0;
  let count = 0;
  let current = start;
  while (current < end) {
    current = addDays(current, 1);
    if (isBusinessDay(current, uf)) count += 1;
  }
  return count;
}

export function nextMonth(year: number, month: number): [number, number] {
  return month === 12 ? [year + 1, 1] : [year, month + 1];
}

/** Prazo de entrega dos documentos de uma competência: N-ésimo dia útil do mês seguinte. */
export function competenceDueDate(competence: string, businessDay: number, uf = "SP"): DateStr {
  const year = Number(competence.slice(0, 4));
  const month = Number(competence.slice(5, 7));
  const [y, m] = nextMonth(year, month);
  return nthBusinessDay(y, m, businessDay, uf);
}
