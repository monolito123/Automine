# Google Maps Platform
Consulta documental 25/11/2026, Places API (New), v1.
1. Acesse https://console.cloud.google.com/ com conta autorizada; selecione projeto ou crie automine-lead-intelligence somente se autorizado.
2. Em https://console.cloud.google.com/apis/library habilite Places API (New) após revisão de faturamento e contrato. Não insira cartão sem autorização.
3. Em https://console.cloud.google.com/apis/credentials crie uma chave de backend, restrita à Places API e a IPs de saída quando possível. Nunca compartilhe a chave no chat ou no Git. Verifique quotas, consumo e franquia disponíveis na conta.
4. Configure quotas/alertas e avalie limites efetivos de gastos; alerta não é teto. A versão entregue não lê nem envia chave, mesmo quando configurada. O transporte deve ser desenvolvido e homologado separadamente.
5. Para teste local sem consumo, POST /api/maps/prepare com {"operation":"text","sku":"text_ids","query":"oficinas Brasília"}. O resultado é apenas descrição de request. Text Search aceita token de página; Nearby não. Field masks limitadas por SKU; website, telefone, rating e horários não estão habilitados nesta versão. Não exportar conteúdo para CRM.

Referências consultadas: https://developers.google.com/maps/documentation/places/web-service/text-search ; https://developers.google.com/maps/documentation/places/web-service/nearby-search ; https://developers.google.com/maps/documentation/places/web-service/place-details ; https://developers.google.com/maps/documentation/places/web-service/usage-and-billing ; https://developers.google.com/maps/documentation/places/web-service/policies ; https://cloud.google.com/maps-platform/terms .
Pendentes de revisão integral: termos específicos/regionais, segurança de API, credenciais, Routes, Geocoding, JavaScript, Aggregate, Maps URLs, demonstrações/créditos e quotas específicas da conta. Links no prompt original.
