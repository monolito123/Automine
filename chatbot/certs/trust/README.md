# Cadeias de confiança (certificados públicos)

Usadas por `automine_bot/contracts/validation.py` para conferir, sem serviço externo, quem assinou o contrato.

| Arquivo | Conteúdo | Origem |
|---|---|---|
| `govbr.pem` | Raiz, intermediária e AC final da assinatura gov.br (Governo Federal do Brasil v1) | Cadeia publicada pelo gov.br (`Cadeia_GovBr-der.p7b`), página “Saiba como importar os certificados do gov.br no Adobe Acrobat Reader” |
| `icp-brasil.pem` | Raízes v5, v6, v7, v10, v11, v12 e todas as ACs credenciadas | Pacote oficial do ITI: `acraiz.icpbrasil.gov.br/credenciadas/CertificadosAC-ICP-Brasil/ACcompactado.zip` |
| `RAIZES-SHA256.txt` | Impressões digitais das raízes | Gerado pelo script |

São certificados **públicos** (não há chave privada aqui), por isso podem ficar no repositório.

Para atualizar (as ACs mudam algumas vezes por ano):

```bash
python scripts/fetch_trust_roots.py --govbr ~/Downloads/Cadeia_GovBr-der.p7b
```

Depois confira as impressões digitais das raízes com as publicadas pelo ITI. Se a validação passar a dar “cadeia não
confirmada” para assinaturas legítimas, é sinal de que uma AC nova entrou em operação: rode o script de novo.
