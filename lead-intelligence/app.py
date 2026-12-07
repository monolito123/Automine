import csv,io,json,html
from pathlib import Path
from fastapi import FastAPI,HTTPException
from fastapi.responses import HTMLResponse,StreamingResponse
from core import db,ingest,score,change_stage,export_rows,safe_cell,estimate,ROOT,STAGES
from places import prepare
app=FastAPI(title='Automine Lead Intelligence',version='0.1.0')
@app.get('/api/pilot')
def pilot():
 with open(ROOT/'reports'/'triagem_piloto.csv',encoding='utf-8-sig') as f:return list(csv.DictReader(f))
@app.get('/api/leads')
def leads():
 with db() as c:return [dict(r) for r in c.execute('SELECT * FROM leads ORDER BY score DESC,id')]
@app.post('/api/leads')
def add(row:dict):
 try:
  with db() as c:return {'inserted':ingest(c,row)}
 except (ValueError,KeyError,TypeError) as e:raise HTTPException(400,str(e))
@app.post('/api/leads/{i}/score')
def scoring(i:int,row:dict):
 try:
  result=score(row['values'],row['reasons'],row['confidence'])
  with db() as c:
   if not c.execute('UPDATE leads SET score=?,confidence=?,reasons=? WHERE id=?',(result['score'],result['confidence'],json.dumps(result['reasons'],ensure_ascii=False),i)).rowcount:raise ValueError('Lead inexistente')
  return result
 except (ValueError,KeyError,TypeError) as e:raise HTTPException(400,str(e))
@app.post('/api/leads/{i}/stage')
def stage(i:int,row:dict):
 try:
  with db() as c:change_stage(c,i,row['stage'])
  return {'ok':True}
 except (ValueError,KeyError,TypeError) as e:raise HTTPException(400,str(e))
@app.get('/api/export')
def export():
 with db() as c:rows=export_rows(c)
 f=io.StringIO();w=csv.writer(f);keys=list(rows[0]) if rows else ['id','name','segment','region','source','license'];w.writerow(keys)
 for r in rows:w.writerow([safe_cell(r[k]) for k in keys])
 return StreamingResponse(iter(['\ufeff'+f.getvalue()]),media_type='text/csv',headers={'Content-Disposition':'attachment; filename=leads-autorizados.csv'})
@app.get('/api/cost')
def cost(sku:str,n:int,used:int=0,fx:float=5.50):
 try:
  if not 0<fx<100:raise ValueError('Câmbio inválido')
  return estimate(sku,n,used,fx)
 except (ValueError,KeyError,TypeError) as e:raise HTTPException(400,str(e))
@app.post('/api/maps/prepare')
def maps(row:dict):
 try:return prepare(**row)
 except (ValueError,TypeError) as e:raise HTTPException(400,str(e))
@app.get('/',response_class=HTMLResponse)
def home():return (ROOT/'dashboard.html').read_text(encoding='utf8')
