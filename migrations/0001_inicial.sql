-- Leads comerciais e eventos de analytics (sem dados pessoais nos eventos).
CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,              -- UUID v4 gerado no navegador (idempotência)
  recebido TEXT NOT NULL,           -- ISO-8601 UTC
  estagio TEXT NOT NULL DEFAULT 'recebido',
  dados TEXT NOT NULL,              -- JSON validado do formulário
  origem TEXT, midia TEXT, campanha TEXT, conteudo TEXT, termo TEXT,
  pagina TEXT, variante TEXT, ambiente TEXT, pais TEXT, dispositivo TEXT
);
CREATE INDEX IF NOT EXISTS leads_recebido ON leads (recebido);

CREATE TABLE IF NOT EXISTS eventos (
  dia TEXT NOT NULL,                -- AAAA-MM-DD (UTC)
  hora TEXT NOT NULL,               -- ISO-8601 UTC
  evento TEXT NOT NULL,
  pagina TEXT, detalhe TEXT, variante TEXT,
  origem TEXT, midia TEXT, campanha TEXT,
  dispositivo TEXT, pais TEXT, ambiente TEXT, visita TEXT
);
CREATE INDEX IF NOT EXISTS eventos_dia ON eventos (dia, evento);

-- Limite de envios por IP (hash com sal diário; o IP não é guardado).
CREATE TABLE IF NOT EXISTS limites (
  chave TEXT NOT NULL, janela TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chave, janela)
);
