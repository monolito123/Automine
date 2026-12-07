"""Cliente de preparação de requests. Transporte real desabilitado nesta versão."""
import re
BASE='https://places.googleapis.com/v1/'
MASKS={'text_ids':'places.id,nextPageToken','text_pro':'places.id,places.displayName,places.formattedAddress,places.googleMapsUri,nextPageToken','nearby_pro':'places.id,places.displayName,places.formattedAddress,places.googleMapsUri','details_ids':'id','details_essentials':'id,formattedAddress','details_pro':'id,displayName,formattedAddress,googleMapsUri'}
def prepare(operation,sku,query=None,page_token=None,lat=None,lng=None,radius=1000,place_id=None):
 if sku not in MASKS or not sku.startswith(operation+'_'):raise ValueError('SKU não permitido para operação')
 headers={'Content-Type':'application/json','X-Goog-FieldMask':MASKS[sku]};body=None
 if operation=='text':
  if not query or len(query)>200:raise ValueError('Consulta inválida')
  url=BASE+'places:searchText';body={'textQuery':query,'languageCode':'pt-BR','regionCode':'BR','pageSize':10}
  if page_token:body['pageToken']=page_token
 elif operation=='nearby':
  if page_token or lat is None or lng is None or not -90<=lat<=90 or not -180<=lng<=180 or not 0<radius<=5000:raise ValueError('Parâmetros inválidos')
  url=BASE+'places:searchNearby';body={'locationRestriction':{'circle':{'center':{'latitude':lat,'longitude':lng},'radius':radius}},'maxResultCount':10,'languageCode':'pt-BR'}
 elif operation=='details':
  if page_token or not re.fullmatch(r'[A-Za-z0-9_-]{1,300}',place_id or ''):raise ValueError('ID inválido')
  url=BASE+'places/'+place_id
 else:raise ValueError('Operação inválida')
 return {'method':'GET' if operation=='details' else 'POST','url':url,'headers':headers,'body':body,'dry_run':True,'live_enabled':False,'persist_allowed':False}
