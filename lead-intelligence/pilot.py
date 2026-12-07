import csv
from pathlib import Path
# Pesquisa manual em resultados de sites institucionais, 25/11/2026. Não é uma base licenciada.
ROWS = [
('Delco Centro Automotivo','Oficinas','Taguatinga','https://www.delcocentroautomotivo.com/','Oferta de orçamento'),
('Universo Centro Automotivo','Oficinas','Taguatinga Norte','https://www.universocentroautomotivoporto.com/','Serviços mecânicos anunciados'),
('Minas Escapamentos','Oficinas','Asa Norte','https://www.minasescapamentos.com.br/','Orçamento mencionado'),
('Monaco Serviços Automotivos','Oficinas','Asa Norte','https://oficinamonaco.com.br/','Diagnóstico agendado e orçamento'),
('Ceodonto','Odontologia','Águas Claras','https://www.ceodontodf.com.br/','Serviços odontológicos anunciados'),
('Odontocenter','Odontologia','Águas Claras','https://www.odontocenteracdf.com.br/','Chamada para agendamento'),
('Ceorth','Odontologia','Águas Claras','https://www.ceorth.com.br/','Chamada para avaliação'),
('Clínica Consolari','Odontologia','Águas Claras','https://clinicaconsolari.com.br/','Chamada para consulta'),
('Ideal Imob','Imobiliárias','DF (região a confirmar)','https://www.idealimob.com.br/','Catálogo de venda e locação'),
('Parker Imóveis','Imobiliárias','DF (região a confirmar)','https://www.parkerimoveis.com.br/','Venda e locação anunciadas'),
('França e Martins','Imobiliárias','DF (região a confirmar)','https://www.francaemartins.com.br/','Área do cliente e catálogo'),
('SACRA Netimóveis','Imobiliárias','Águas Claras','https://www.sacraimoveis.com.br/','Venda e locação anunciadas'),
('Projette','Móveis planejados','Recanto das Emas','https://projette.bsb.br/','Fábrica e projetos sob medida'),
('Italínea Asa Norte','Móveis planejados','Asa Norte','https://italineaasanorte.com.br/','WhatsApp e solicitação de orçamento'),
('Di Maria','Móveis planejados','SIA','https://www.dimariaplanejados.com.br/perguntas-frequentes','Orçamento por projeto'),
('Evviva Brasília','Móveis planejados','Guará','https://www.evvivabrasilia.com.br/','Projeto executivo e orçamento'),
('Eletrofrig','Manutenção','SIA','https://www.eletrofrig.com.br/manutencao','Orçamentos e contratos mensais'),
('Gold Service','Manutenção','DF (região a confirmar)','https://goldrefrigeracao.com.br/','Solicitação de orçamento'),
('Eletrocasa','Manutenção','DF (região a confirmar)','https://eletrocasadf.com.br/','Instalação e manutenção anunciadas'),
('DX Service DF','Manutenção','DF (região a confirmar)','https://dxservicedf.com.br/','Contato para orçamento e suporte'),
]
PLAY = {
'Oficinas':('Recuperação de orçamentos','Como acompanham os orçamentos que não foram aprovados?'),
'Odontologia':('Agendamento administrativo e lembretes','Como acompanham pedidos de agendamento e faltas sem acessar dados clínicos?'),
'Imobiliárias':('Integração de CRM e follow-up','Como distribuem e acompanham os contatos dos interessados?'),
'Móveis planejados':('Pipeline de projetos e follow-up','Como acompanham os orçamentos entre projeto e fechamento?'),
'Manutenção':('Ordens de serviço e follow-up','Como acompanham chamados, orçamentos e renovações?'),
}
def write(path):
 with open(path,'w',encoding='utf-8-sig',newline='') as f:
  w=csv.writer(f);w.writerow(['nome','segmento','regiao','fonte','evidencia','hipotese_solucao','pergunta','verificado_em','status','permissao','validacao'])
  for n,s,r,u,e in ROWS: w.writerow([n,s,r,u,e,*PLAY[s],'2026-11-25','Em investigação','Pendente; apenas referência manual','0 - dor não confirmada'])
if __name__=='__main__': write(Path(__file__).parent/'reports'/'triagem_piloto.csv')
