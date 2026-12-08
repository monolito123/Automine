from pathlib import Path
from bs4 import BeautifulSoup as B
from urllib.parse import urlsplit, unquote
from collections import Counter
import json
root=Path(__file__).resolve().parents[1]; result={}
for directory in ('site','homologacao-interna'):
 p=root/directory; files=list(p.rglob('*.html')); titles=[]; descs=[]; errors=[]; links=0
 for f in files:
  s=B(f.read_text(),'html.parser'); rel=f.relative_to(p).as_posix()
  for selector in ('main','h1','title','meta[name=description]','link[rel=canonical]'):
   if selector=='link[rel=canonical]' and rel=='404.html':continue # a página de erro não tem URL canônica
   if selector=='link[rel=canonical]' and directory=='homologacao-interna' and (rel=='cases.html' or rel.startswith('cases/')):continue # casos privados não têm URL pública canônica
   if len(s.select(selector))!=1: errors.append([rel,selector])
  titles.append(s.title.get_text(strip=True)); d=s.select_one('meta[name=description]');descs.append(d.get('content','') if d else '')
  robots=s.select_one('meta[name=robots]')
  if directory!='site' and (not robots or 'noindex' not in robots.get('content',''))):errors.append([rel,'noindex']) # site/ indexado desde 08/12/2026
  for el in s.select('input:not([type=hidden]),select,textarea'):
   if not(el.find_parent('label') or (el.get('id') and s.find('label',attrs={'for':el['id']})) or el.get('aria-label') or el.get('aria-labelledby')):errors.append([rel,'unlabelled field'])
  for el in s.select('[href],[src]'):
   u=urlsplit(el.get('href') or el.get('src'))
   if u.scheme or u.netloc:continue
   links+=1; target=((p/unquote(u.path).lstrip('/')) if u.path.startswith('/') else (f.parent/unquote(u.path))).resolve() if u.path else f
   if not target.is_file():errors.append([rel,'missing',u.path]);continue
   if u.fragment and target.suffix=='.html' and not u.fragment.startswith('contato?') and not B(target.read_text(),'html.parser').find(id=unquote(u.fragment)):errors.append([rel,'anchor',u.fragment])
  if directory=='site' and ('cases/caso-' in f.read_text() or 'cases.html' in f.read_text()): errors.append([rel,'internal case reference'])
 result[directory]={'pages':len(files),'local_references':links,'duplicate_titles':[k for k,v in Counter(titles).items() if v>1],'duplicate_descriptions':[k for k,v in Counter(descs).items() if v>1],'errors':errors}
print(json.dumps(result,ensure_ascii=False,indent=2));(root/'scripts/quality-static.json').write_text(json.dumps(result,ensure_ascii=False,indent=2))
if any(x['errors'] or x['duplicate_titles'] for x in result.values()):raise SystemExit(1)
