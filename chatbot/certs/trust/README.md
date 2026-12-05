# Cadeias de confiança (certificados públicos)

Usadas pelo robô para conferir, sem serviço externo, quem assinou o contrato. Elas vão embutidas no Worker, em `worker/src/crypto/trust.generated.ts`, gerado a partir destes arquivos.

| Arquivo | Conteúdo | Origem |
|---|---|---|
| `govbr.pem` | Raiz, intermediária e AC final da assinatura gov.br (Governo Federal do Brasil v1) | Cadeia publicada pelo gov.br (`Cadeia_GovBr-der.p7b`), página “Saiba como importar os certificados do gov.br no Adobe Acrobat Reader” |
| `icp-brasil.pem` | Raízes v5, v6, v7, v10, v11, v12 e todas as ACs credenciadas | Pacote oficial do ITI: `acraiz.icpbrasil.gov.br/credenciadas/CertificadosAC-ICP-Brasil/ACcompactado.zip` |
| `RAIZES-SHA256.txt` | Impressões digitais das raízes | Gerado pelo comando abaixo |

São certificados **públicos** (não há chave privada aqui), por isso podem ficar no repositório.

Para atualizar (as ACs mudam algumas vezes por ano), baixe pelo navegador a cadeia do gov.br (`Cadeia_GovBr-der.p7b`, na
página citada acima) e rode, na pasta `chatbot/worker`:

```bash
npm run trust:atualizar -- --govbr ~/Downloads/Cadeia_GovBr-der.p7b
```

O comando baixa o pacote do ITI, regrava os `.pem` e o `RAIZES-SHA256.txt` e gera de novo o arquivo embutido no Worker.
Depois, confira as impressões digitais das raízes com as publicadas pelo ITI, rode `npm test` e publique o robô
(`npx wrangler deploy`). Se mudar os `.pem` à mão, gere o arquivo embutido com `npm run gen:trust`.

Se a validação passar a dar “cadeia não confirmada” para assinaturas legítimas, é sinal de que uma AC nova entrou em
operação: atualize de novo.
