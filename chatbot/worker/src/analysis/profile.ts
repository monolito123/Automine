/** Perfil do cliente montado a partir dos documentos (estrutura livre, como o dicionário da versão anterior). */
import type { DateStr } from "../timeutil";
import type { OfferSpec } from "./offers";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type J = Record<string, any>;

export interface Modality {
  bruto: number;
  taxa: number;
  qtd: number;
}

export interface Acquirer extends J {
  months: number;
  modalidades: Record<string, Modality>;
  antecipacao: number;
  aluguel: number;
  aluguel_mensal: number | null;
  antecipacao_taxa_am: number | null | undefined;
  periodo: [string, string] | null;
  meses: Record<string, { aluguel: number; completo: boolean; cobertura: number }>;
  canal?: string;
  misto?: boolean;
}

export interface BankData {
  months: number;
  tarifas: number;
  juros: number;
  itens: Record<string, number>;
}

/** Compra de outra empresa (índice de preços) usada na comparação anônima. */
export interface PeerRow {
  client_id: number;
  unit: string;
  unit_price: number;
  quantity: number;
  supplier_cnpj: string | null;
  supplier_name: string | null;
  uf: string | null;
  issued_on: DateStr;
}

export interface Profile {
  today: DateStr;
  regime: string | null;
  cnae: string | null;
  uf: string | null;
  opened: DateStr | null;
  tax: { pgdas: Record<string, J>; payments: J[]; payroll: Record<string, J>; revenue: Record<string, number> };
  sales_items: J[];
  purchase_items: J[];
  purchase_freight: { frete: number; total: number; months: number };
  payments: {
    acquirers: Record<string, Acquirer>;
    contracted: Record<string, Record<string, number>>;
    prazo_recebimento?: number | null;
  };
  energy: J[];
  water: J[];
  telecom: J[];
  bank: Record<string, BankData>;
  stock: J;
  offers: OfferSpec[];
  peer_prices: Record<string, PeerRow[]>;
}

/** Perfil vazio (testes e clientes sem documentos). */
export function emptyProfile(today: DateStr, init: Partial<Profile> = {}): Profile {
  return {
    today,
    regime: null,
    cnae: null,
    uf: null,
    opened: null,
    tax: { pgdas: {}, payments: [], payroll: {}, revenue: {} },
    sales_items: [],
    purchase_items: [],
    purchase_freight: { frete: 0, total: 0, months: 0 },
    payments: { acquirers: {}, contracted: {} },
    energy: [],
    water: [],
    telecom: [],
    bank: {},
    stock: {},
    offers: [],
    peer_prices: {},
    ...init,
  };
}
