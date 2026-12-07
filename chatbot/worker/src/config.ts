/**
 * Configuração lida das variáveis do Worker (`vars` do wrangler.jsonc) e dos segredos (`wrangler secret put`).
 * Nenhum segredo fica no código. Padrões pensados para custo zero no plano gratuito da Cloudflare.
 */
import { onlyDigits, validCnpj } from "./util";

export interface Company {
  razao_social: string;
  nome_fantasia: string;
  cnpj: string;
  endereco: string;
  cidade_foro: string;
  representante_nome: string;
  representante_cargo: string;
  representante_cpf: string;
  email: string;
  whatsapp: string;
  site: string;
  pix_chave: string;
  pix_cidade: string;
}

export const DEFAULT_COMPANY: Company = {
  razao_social: "AUTOMINE GESTAO DE RECURSOS LTDA",
  nome_fantasia: "Automine",
  cnpj: "",
  endereco: "",
  cidade_foro: "São Paulo/SP",
  representante_nome: "",
  representante_cargo: "Sócio-administrador",
  representante_cpf: "",
  email: "vendas@automine.com.br",
  whatsapp: "5511911468446",
  site: "https://automine.com.br",
  pix_chave: "",
  pix_cidade: "SAO PAULO",
};

/** Modelo padrão: roda no plano gratuito do Workers AI, lê fotos e custa US$ 0,10 por milhão de tokens de entrada. */
export const DEFAULT_LLM_MODEL = "@cf/google/gemma-4-26b-a4b-it";

export interface Settings {
  env: string;

  // Gateway WhatsApp (Baileys num celular/PC ligado). Conecta-se ao Worker por WebSocket com este token.
  gateway_token: string;
  admin_numbers: string[];
  human_pause_minutes: number; // pausa do robô numa conversa depois que alguém da equipe responde pelo celular

  max_doc_mb: number;
  /** Limite do banco do Durable Object (MB), para os avisos: 1000 no plano gratuito, 10000 no Workers Paid. */
  storage_limit_mb: number;

  // IA (Workers AI). Ligada por padrão: o uso cabe na cota gratuita diária.
  llm_enabled: boolean;
  llm_model: string;
  /** Modelo de reserva quando o principal recusa (plano pago exigido, modelo retirado, sem capacidade). */
  llm_fallback_model: string;
  /** Provedor externo compatível com a API da OpenAI (ex.: Kimi pela Moonshot). Chave em LLM_PROVIDER_KEY. */
  llm_provider_url: string;
  llm_provider_model: string;
  llm_provider_key: string;
  /** Preço do provedor externo em US$ por milhão de tokens [entrada, saída] (LLM_PROVIDER_PRICES="0.60,2.50"). */
  llm_provider_prices: [number, number];
  llm_budget_client_month_usd: number;
  llm_budget_day_usd: number;
  /** A IA também responde as mensagens livres (o que não é comando nem opção do menu), dentro dos mesmos tetos. */
  llm_chat: boolean;

  // Dados públicos de mercado
  /** Taxas de juros por banco do Banco Central (semanais, sem chave), para o relatório e o /mercado. */
  market_data: boolean;
  /** Chave da API de busca do Brave (opcional): libera o /pesquisar da equipe. Sem ela, o comando avisa. */
  search_api_key: string;

  // Contrato e assinatura
  /** Chave (PKCS#8 PEM) e certificado (PEM) da Automine para a assinatura própria do contrato — opcionais. */
  signing_key_pem: string;
  signing_cert_pem: string;
  // "review": ativa sozinho só com validação completa; "auto": aceita também cadeia não confirmada;
  // "manual": o administrador sempre confirma (/ativar). Veja contracts/validation.ts.
  signature_policy: string;
  contract_reminder_days: number[];
  signup_keep_days: number; // cadastro sem contrato assinado: dados apagados depois de N dias sem resposta (LGPD)

  // Comercial
  capture_months: number; // meses de captura da economia recorrente por oportunidade
  approval_limit_brl: number; // alçada mensal para aceite com aprovação por silêncio
  penalty_reference_brl: number; // teto da multa por saída na mobilização
  invoice_due_days: number;

  // Obrigações mensais
  monthly_due_business_day: number;
  lock_grace_business_days: number;

  // Armazenamento cifrado dos documentos (AES-256-GCM, chave em base64)
  storage_key: string;

  // Resumo para o administrador (horas locais)
  digest_hours: number[];
  urgent_saving_brl: number; // economia mensal acima disso avisa o admin na hora
  admin_forward_docs: string; // todos | revisar | nenhum — quais documentos de clientes vão para o admin
  analysis_debounce_seconds: number; // espera sem novos arquivos antes de analisar (evita uma mensagem por arquivo)
  daily_jobs_hour: number; // hora local das rotinas diárias (lembretes, bloqueios, faturas)

  // Monitor externo (ex.: Healthchecks.io): sinal a cada N minutos; sem sinal ou com /fail, o serviço avisa a equipe
  healthcheck_url: string;
  healthcheck_minutes: number;

  company: Company;
}

export type Env = Record<string, unknown>;

function str(env: Env, name: string, def = ""): string {
  const v = env[name];
  return (v === undefined || v === null ? def : String(v)).trim() || def;
}

function bool(env: Env, name: string, def: boolean): boolean {
  const raw = str(env, name);
  if (!raw) return def;
  return !["0", "false", "nao", "não", "off", "no"].includes(raw.toLowerCase());
}

function int(env: Env, name: string, def: number): number {
  const raw = str(env, name);
  if (!raw) return def;
  const n = Number.parseInt(raw, 10);
  return Number.isNaN(n) ? def : n;
}

function float(env: Env, name: string, def: number): number {
  const raw = str(env, name);
  if (!raw) return def;
  const n = Number(raw.replace(",", "."));
  return Number.isNaN(n) ? def : n;
}

function list(env: Env, name: string): string[] {
  return str(env, name)
    .replace(/;/g, ",")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
}

/** URL de ping do monitor externo; inválida, o monitor fica desligado (o robô sobe mesmo assim). */
export function healthcheckUrl(url: string): string {
  const u = (url || "").trim();
  if (u && !u.startsWith("https://")) {
    console.error("HEALTHCHECK_URL ignorada: precisa começar com https:// (ex.: https://hc-ping.com/<código>)");
    return "";
  }
  return u;
}

export function defaultSettings(overrides: Partial<Settings> = {}): Settings {
  return { ...loadSettings({}), ...overrides };
}

/** "entrada,saída" em US$ por milhão de tokens; sem valor (ou inválido), um teto conservador para o orçamento. */
function providerPrices(text: string): [number, number] {
  const [a, b] = text.split(",").map((x) => Number.parseFloat(x.trim()));
  return a !== undefined && b !== undefined && Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b >= 0 ? [a, b] : [1.0, 4.0];
}

export function loadSettings(env: Env): Settings {
  const company: Company = {
    razao_social: str(env, "COMPANY_RAZAO_SOCIAL", DEFAULT_COMPANY.razao_social),
    nome_fantasia: str(env, "COMPANY_NOME_FANTASIA", DEFAULT_COMPANY.nome_fantasia),
    cnpj: onlyDigits(str(env, "COMPANY_CNPJ")),
    endereco: str(env, "COMPANY_ENDERECO"),
    cidade_foro: str(env, "COMPANY_CIDADE_FORO", DEFAULT_COMPANY.cidade_foro),
    representante_nome: str(env, "COMPANY_REPRESENTANTE_NOME"),
    representante_cargo: str(env, "COMPANY_REPRESENTANTE_CARGO", DEFAULT_COMPANY.representante_cargo),
    representante_cpf: onlyDigits(str(env, "COMPANY_REPRESENTANTE_CPF")),
    email: str(env, "COMPANY_EMAIL", DEFAULT_COMPANY.email),
    whatsapp: onlyDigits(str(env, "COMPANY_WHATSAPP", DEFAULT_COMPANY.whatsapp)),
    site: str(env, "COMPANY_SITE", DEFAULT_COMPANY.site),
    pix_chave: str(env, "COMPANY_PIX_CHAVE"),
    pix_cidade: str(env, "COMPANY_PIX_CIDADE", DEFAULT_COMPANY.pix_cidade),
  };
  const reminders = list(env, "CONTRACT_REMINDER_DAYS").map((x) => Number.parseInt(x, 10)).filter((x) => !Number.isNaN(x));
  const digest = list(env, "ADMIN_DIGEST_HOURS").map((x) => Number.parseInt(x, 10)).filter((x) => !Number.isNaN(x));
  return {
    env: str(env, "APP_ENV", "producao"),
    gateway_token: str(env, "GATEWAY_TOKEN"),
    admin_numbers: list(env, "ADMIN_NUMBERS").map(onlyDigits).filter(Boolean),
    human_pause_minutes: int(env, "HUMAN_PAUSE_MINUTES", 120),
    max_doc_mb: Math.min(int(env, "MAX_DOC_MB", 25), 30),
    storage_limit_mb: Math.max(int(env, "STORAGE_LIMIT_MB", 1000), 100),
    llm_enabled: bool(env, "LLM_ENABLED", true),
    llm_model: str(env, "LLM_MODEL", DEFAULT_LLM_MODEL),
    llm_fallback_model: str(env, "LLM_FALLBACK_MODEL", DEFAULT_LLM_MODEL),
    llm_provider_url: str(env, "LLM_PROVIDER_URL").replace(/\/+$/, ""),
    llm_provider_model: str(env, "LLM_PROVIDER_MODEL"),
    llm_provider_key: str(env, "LLM_PROVIDER_KEY"),
    llm_provider_prices: providerPrices(str(env, "LLM_PROVIDER_PRICES")),
    llm_budget_client_month_usd: float(env, "LLM_BUDGET_CLIENT_MONTH_USD", 1.0),
    llm_budget_day_usd: float(env, "LLM_BUDGET_DAY_USD", 2.0),
    llm_chat: bool(env, "LLM_CHAT", true),
    market_data: bool(env, "MARKET_DATA", true),
    search_api_key: str(env, "BRAVE_SEARCH_KEY"),
    signing_key_pem: str(env, "SIGNING_KEY_PEM"),
    signing_cert_pem: str(env, "SIGNING_CERT_PEM"),
    signature_policy: str(env, "SIGNATURE_POLICY", "review"),
    contract_reminder_days: reminders.length ? reminders : [1, 3, 7],
    signup_keep_days: Math.max(int(env, "SIGNUP_KEEP_DAYS", 90), 30),
    capture_months: int(env, "CAPTURE_MONTHS", 24),
    approval_limit_brl: float(env, "APPROVAL_LIMIT_BRL", 5000),
    penalty_reference_brl: float(env, "PENALTY_REFERENCE_BRL", 3000),
    invoice_due_days: int(env, "INVOICE_DUE_DAYS", 10),
    monthly_due_business_day: int(env, "MONTHLY_DUE_BUSINESS_DAY", 5),
    lock_grace_business_days: int(env, "LOCK_GRACE_BUSINESS_DAYS", 5),
    storage_key: str(env, "STORAGE_KEY"),
    digest_hours: digest.length ? digest : [9, 18],
    urgent_saving_brl: float(env, "URGENT_SAVING_BRL", 2000),
    admin_forward_docs: str(env, "ADMIN_FORWARD_DOCS", "revisar").toLowerCase(),
    analysis_debounce_seconds: int(env, "ANALYSIS_DEBOUNCE_SECONDS", 40),
    daily_jobs_hour: int(env, "DAILY_JOBS_HOUR", 8),
    healthcheck_url: healthcheckUrl(str(env, "HEALTHCHECK_URL")),
    healthcheck_minutes: Math.max(1, int(env, "HEALTHCHECK_MINUTES", 5)),
    company,
  };
}

/**
 * Dados da Automine sem os quais o contrato não sai: a qualificação da contratada (CNPJ, sede e quem assina por ela).
 * Devolve os nomes das variáveis que faltam; enquanto faltar alguma, o contrato espera e a equipe é avisada.
 */
export function missingContractData(co: Company): string[] {
  const out: string[] = [];
  if (!co.cnpj || !validCnpj(co.cnpj)) out.push("COMPANY_CNPJ");
  if (!co.endereco) out.push("COMPANY_ENDERECO");
  if (!co.representante_nome) out.push("COMPANY_REPRESENTANTE_NOME");
  return out;
}

/** Configuração que funciona, mas merece atenção (aparece no /status do administrador e no /health do gateway). */
export function configWarnings(s: Settings, hasLlm: boolean): string[] {
  const out: string[] = [];
  if (!s.gateway_token) out.push("GATEWAY_TOKEN não configurado: o gateway não consegue conectar");
  else if (s.gateway_token.length < 24) out.push("GATEWAY_TOKEN curto: use pelo menos 24 caracteres (openssl rand -hex 24)");
  if (!s.storage_key) out.push("STORAGE_KEY não configurada: os documentos usam uma chave gerada e guardada no próprio banco");
  if (!s.admin_numbers.length) out.push("ADMIN_NUMBERS vazio: os avisos vão para a conversa “comigo” do número do robô");
  const missing = missingContractData(s.company);
  if (missing.length) {
    out.push(`dados da Automine incompletos (${missing.join(", ")}): os contratos esperam até eles serem configurados`);
  }
  if (!s.company.pix_chave) out.push("COMPANY_PIX_CHAVE não configurada: as faturas saem sem o PIX copia e cola");
  if (s.llm_enabled && !hasLlm) out.push("IA ligada, mas sem o binding AI nem provedor externo: documentos difíceis ficam para a equipe");
  return out;
}

export function isAdminNumber(settings: Settings, waId: string): boolean {
  const d = onlyDigits(waId);
  return settings.admin_numbers.some((n) => onlyDigits(n) === d);
}
