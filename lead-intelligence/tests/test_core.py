import pytest
from core import *
from places import prepare
from fastapi.testclient import TestClient
from app import app

def row():return dict(name='Fixture fictícia',segment='teste',region='DF',source='https://example.org',license='CC0',evidence='Fixture',approved=True,origin='independente')
def test_dedupe_optout():
 with db(':memory:') as c:
  assert ingest(c,row())==1 and ingest(c,row())==0
  assert len(export_rows(c))==1
  change_stage(c,1,'Não contatar');assert export_rows(c)==[]
  with pytest.raises(ValueError):change_stage(c,1,'Identificado')
@pytest.mark.parametrize('patch',[{'approved':False},{'license':'desconhecida'},{'source':'https://maps.google.com'},{'origin':'google'}])
def test_permission(patch):
 with db(':memory:') as c:
  with pytest.raises(ValueError):ingest(c,row()|patch)
def test_score():
 assert score(WEIGHTS,{k:'fixture' for k in WEIGHTS},20)['score']==39
 with pytest.raises(ValueError):score({'dor':25},{},100)
def test_cost():
 assert estimate('text_pro',10000)['usd']=='160.00'
 assert estimate('text_pro',2,4999)['usd']=='0.03'
 assert estimate('text_ids',50000)['usd']=='0.00'
def test_cnpj():
 assert cnpj('00.000.000/0001-91')=='00000000000191'
 with pytest.raises(ValueError):cnpj('11111111111111')
def test_maps():
 assert prepare('text','text_ids',query='teste')['live_enabled'] is False
 assert prepare('details','details_ids',place_id='abc')['method']=='GET'
 with pytest.raises(ValueError):prepare('nearby','nearby_pro',lat=0,lng=0,page_token='x')
 with pytest.raises(ValueError):prepare('details','details_ids',place_id='../abc')
def test_pilot_and_ui():
 c=TestClient(app);p=c.get('/api/pilot').json();assert len(p)==20 and len({x['segmento'] for x in p})==5
 assert c.get('/').status_code==200 and c.get('/api/cost?sku=text_pro&n=1000').status_code==200
 assert c.get('/api/export').status_code==200

def test_csv_formula():assert safe_cell('=1+1')=="'=1+1"
