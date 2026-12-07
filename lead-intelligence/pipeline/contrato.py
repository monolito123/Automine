"""Aderência de cada oportunidade ao contrato da Automine (minuta v2.2, ainda em revisão jurídica).

Base usada (texto da minuta no branch do PR #1):
- 2.1 objeto: identificar, analisar, negociar e acompanhar oportunidades nas frentes do Quadro-Resumo, remuneração só por êxito;
  2.3 novas frentes entram por comunicação/aditivo.
- 1.1(b) economia líquida = baseline − custo efetivo + recuperações − custos diretos de implantação, tributos e estornos.
- 7.1 remuneração sobre a economia líquida; 7.2 economia recorrente capturada por até 24 meses, recuperação pontual quando realizada;
  7.3 crédito tributário só conta quando restituído ou compensado.
- Anexo II (documentos): faturamento/PGDAS, guias DAS/DARF, folha/pró-labore, extrato de maquininha/gateway, XML de notas de compra,
  contas de energia, água e telefone/internet, extrato bancário.
- Frentes já automatizadas no robô (PR #1): tributário, maquininhas/gateways, fornecedores e estoque (preço por NF-e), energia, água,
  telefonia, tarifas bancárias.

Regra determinística:
  Alta  = documento previsto no Anexo II + frente já automatizada no robô;
  Média = documento do Anexo II, mas análise manual ou investimento a deduzir (economia líquida menor que a bruta);
  Baixa = documento fora do Anexo II ou frente nova (exige inclusão no Quadro-Resumo, cl. 2.3).
"""

FRENTES = {
    'compras': ('Alta', 'XML de notas de compra (Anexo II)', 'Fornecedores e estoque — comparação de preço por NF-e (automatizada)',
                'Economia recorrente: base = preço pago nas NF-e dos últimos meses; captura por até 24 meses (7.2).'),
    'energia': ('Média', 'Conta de energia (Anexo II)', 'Energia (automatizada para tarifa/demanda; troca de equipamento é manual)',
                'Exige investimento: economia líquida deduz equipamento e instalação (1.1 b); medir consumo antes/depois.'),
    'capex': ('Média', 'XML de notas de compra (Anexo II)', 'Fornecedores — análise manual de equipamento',
              'Ganho só na reposição/expansão; pontual, não recorrente. Deduzir custo de implantação.'),
    'software': ('Média', 'Fatura do fornecedor (não listada no Anexo II; pedir junto com notas)', 'Fornecedores — análise manual de licenças',
                 'Recorrente (24 meses). Migração tem custo de implantação a deduzir.'),
    'servico_sem_doc': ('Baixa', 'Contrato do prestador (fora do Anexo II)', 'Frente nova — incluir no Quadro-Resumo (cl. 2.3)',
                        'Sem documento previsto nem automação: registrar a frente antes de trabalhar para garantir a remuneração.'),
}

# Hipóteses de serviço (benchmark.HIPOTESES) -> frente
HIPOTESE_FRENTE = {
    'Energia elétrica — mercado livre (Grupo A)': ('Alta', 'Conta de energia (Anexo II)', 'Energia (automatizada)',
                                                   'Recorrente; migração ao ACL tem custos (adequação de medição, gestora) a deduzir.'),
    'Combustível — diesel S10 (frotas)': ('Média', 'XML de notas de compra / extrato do cartão frota', 'Fornecedores (comparação com série ANP, manual)',
                                          'Recorrente; baseline = preço por litro pago x ANP no mesmo período (normalização 7.3).'),
    'Pneus — gestão por custo/km e recapagem': ('Média', 'XML de notas de compra (Anexo II) + km por veículo (fora do Anexo II)',
                                                'Fornecedores — análise manual', 'Exige histórico de km; economia apurada por custo/km.'),
    'Vigilância — postos x monitoramento eletrônico': ('Baixa', 'Contrato de vigilância (fora do Anexo II)', 'Frente nova (cl. 2.3)',
                                                       'Envolve risco patrimonial; investimento em equipamentos a deduzir.'),
    'Tributário — enquadramento e créditos': ('Alta', 'PGDAS, DAS/DARF, folha (Anexo II)', 'Tributário (automatizado)',
                                              'Crédito só conta quando restituído/compensado (7.3); recuperação é pontual.'),
    'Meios de pagamento e tarifas bancárias': ('Alta', 'Extrato da maquininha/gateway e extrato bancário (Anexo II)',
                                               'Maquininhas e tarifas bancárias (automatizado)', 'Recorrente; 24 meses.'),
}


def aderencia_item(it):
    nivel, doc, frente, obs = FRENTES[it.get('frente', 'compras')]
    return dict(nivel=nivel, documento=doc, frente=frente, observacao=obs)


def aderencia_hipotese(h):
    nivel, doc, frente, obs = HIPOTESE_FRENTE[h['categoria']]
    return dict(nivel=nivel, documento=doc, frente=frente, observacao=obs)


def texto(a):
    return f"{a['nivel']} — {a['frente']}. Documento: {a['documento']}. {a['observacao']}"
