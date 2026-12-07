import csv, json, sqlite3, re, os, time
from pathlib import Path
from decimal import Decimal
from datetime import date
from urllib.parse import urlsplit
ROOT=Path(__file__).parent
WEIGHTS={'dor':25,'capacidade':15,'recorrencia':15,'decisor':10,'aderencia':15,'replicabilidade':10,'evidencia':10}
STAGES=['Identificado','Em investigação','Qualificado','Aprovado para abordagem','Contato realizado','Reunião agendada','Diagnóstico comercial','Proposta enviada','Negociação','Cliente conquistado','Perdido','Não contatar']
RATES={'text_ids':(None,0),'details_ids':(None,0),'text_pro':(5000,32),'nearby_pro':(5000,32),'details_pro':(5000,17),'details_essentials':(10000,5),'text_enterprise':(1000,35),'nearby_enterprise':(1000,35),'details_enterprise':(1000,20)}
def estimate(sku,n,used=0,fx='5.50'):
 if not (0<=n<=50000 and 0<=used and n+used<=100000): raise ValueError('Faixa suportada: até 100 mil/mês')
 free,rate=RATES[sku];usd=Decimal(0) if free is None else Decimal(max(0,used+n-free)-max(0,used-free))*Decimal(rate)/1000
 return {'usd':str(usd.quantize(Decimal('.01'))),'brl':str((usd*Decimal(str(fx))).quantize(Decimal('.01'))),'fx':str(fx),'fx_tipo':'hipotético; informar câmbio real'}
def cnpj(value):
 s=re.sub(r'\D','',value or '')
 if not s:return None
 if len(s)!=14 or len(set(s))==1:raise ValueError('CNPJ inválido')
 def digit(v,w):
  rem=sum(int(a)*b for a,b in zip(v,w))%11;return str(0 if rem<2 else 11-rem)
 if digit(s[:12],[5,4,3,2,9,8,7,6,5,4,3,2])!=s[12] or digit(s[:13],[6,5,4,3,2,9,8,7,6,5,4,3,2])!=s[13]:raise ValueError('CNPJ inválido')
 return s
def score(values, reasons, confidence):
 if not 0<=confidence<=100:raise ValueError('Confiança inválida')
 if set(values)-set(WEIGHTS):raise ValueError('Critério desconhecido')
 for k,v in values.items():
  if not isinstance(v,(int,float)) or not 0<=v<=WEIGHTS[k] or (v and not str(reasons.get(k,'')).strip()):raise ValueError('Pontuação sem justificativa ou fora do limite')
 raw=sum(values.values());total=min(raw,39 if confidence<40 else 59 if confidence<60 else 79 if confidence<80 else 100)
 return {'score':total,'raw':raw,'confidence':confidence,'priority':'máxima' if total>=80 else 'alta' if total>=60 else 'média' if total>=40 else 'baixa','reasons':reasons}
def db(path=ROOT/'automine.sqlite'):
 c=sqlite3.connect(path);c.row_factory=sqlite3.Row
 c.executescript('''CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY, name TEXT NOT NULL, segment TEXT NOT NULL, region TEXT NOT NULL, cnpj TEXT UNIQUE, source TEXT NOT NULL, license TEXT NOT NULL, evidence TEXT NOT NULL, verified TEXT NOT NULL, approved INTEGER NOT NULL CHECK(approved=1), stage TEXT NOT NULL DEFAULT 'Identificado', score INTEGER DEFAULT 0, confidence INTEGER DEFAULT 0, reasons TEXT DEFAULT '{}', UNIQUE(name,region)); CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL REFERENCES leads(id), stage TEXT NOT NULL, at TEXT DEFAULT CURRENT_TIMESTAMP); CREATE TABLE IF NOT EXISTS optout(lead_id INTEGER PRIMARY KEY REFERENCES leads(id));''');c.execute('PRAGMA foreign_keys=ON');return c
def ingest(c,row):
 # A aprovação é uma atestação humana, não uma validação jurídica automática.
 src=str(row['source']).strip();host=urlsplit(src).hostname or ''
 if row.get('approved') is not True or row.get('license') not in {'CC0','CC BY 4.0','autorização escrita','dados próprios'}:raise ValueError('Fonte sem autorização explícita')
 if 'google' in host.lower() or 'gstatic' in host.lower() or row.get('origin')!='independente':raise ValueError('Conteúdo Google ou origem não atestada')
 if urlsplit(src).scheme!='https' or not host:raise ValueError('URL inválida')
 fields=[str(row[k]).strip() for k in ('name','segment','region','evidence')]
 if not all(fields) or any(len(x)>1000 for x in fields):raise ValueError('Campos inválidos')
 name,seg,reg,evidence=fields
 cur=c.execute('INSERT OR IGNORE INTO leads(name,segment,region,cnpj,source,license,evidence,verified,approved) VALUES(?,?,?,?,?,?,?,?,1)',(name,seg,reg,cnpj(row.get('cnpj')),src,row['license'],evidence,date.today().isoformat()));c.commit();return cur.rowcount

def change_stage(c,i,stage):
 if stage not in STAGES:raise ValueError('Etapa inválida')
 if c.execute('SELECT 1 FROM optout WHERE lead_id=?',(i,)).fetchone() and stage!='Não contatar':raise ValueError('Lead bloqueado por opt-out')
 with c:
  if not c.execute('UPDATE leads SET stage=? WHERE id=?',(stage,i)).rowcount:raise ValueError('Lead inexistente')
  c.execute('INSERT INTO history(lead_id,stage) VALUES(?,?)',(i,stage))
  if stage=='Não contatar':c.execute('INSERT OR IGNORE INTO optout VALUES(?)',(i,))
def export_rows(c):return [dict(r) for r in c.execute('SELECT * FROM leads WHERE approved=1 AND id NOT IN (SELECT lead_id FROM optout) AND stage!=? ORDER BY score DESC,id',('Não contatar',))]
def safe_cell(v):
 s='' if v is None else str(v);return "'"+s if s.lstrip().startswith(('=','+','-','@')) or s.startswith(('\t','\r','\n')) else s
