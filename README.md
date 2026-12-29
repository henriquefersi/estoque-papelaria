# Estoque Papelaria

App de estoque por loja (Orion TH, Orion e Site), com listas de reposição, histórico e leitura de código de barras. É HTML e JavaScript puro, sem etapa de build, com os dados no Firebase Firestore. Funciona sem internet e envia as mudanças quando a conexão volta.

## Onde está cada coisa

| Arquivo | O que tem |
|---|---|
| `index.html`, `login.html`, `estilo.css` | telas |
| `script.js` | telas e ações do app |
| `js/config.js` | lojas, coleções e valores padrão |
| `js/estoque.js` | contas de saldo por loja |
| `js/listas.js` | fechar a lista e calcular o que descontar |
| `js/gravacao.js` | gravação que não prende a tela sem internet |
| `js/busca.js`, `js/scanner.js` | busca e câmera |
| `firestore.rules` | regras de acesso do banco |
| `service-worker.js`, `versao.js` | funcionamento sem internet e versão |
| `testes/` | testes das contas |

## Testes

Precisa só do Node, sem instalar nada:

```
node --test
```

Os testes usam um Firebase de mentira. Eles conferem as contas, não o servidor.

## Publicar

1. Rode os testes.
2. Suba a versão em `versao.js`. Sem isso, os aparelhos continuam com os arquivos antigos.
3. Arquivo novo em `js/` precisa entrar em `ASSETS_TO_CACHE`, no `service-worker.js`.
4. Se mudou `firestore.rules`, publique as regras no Firebase também.
5. Atualize todos os aparelhos.

## Cuidados

- Abrir o projeto no computador usa o **mesmo banco da loja**. Para testar, troque `js/firebase-config.js` por um Firebase separado e não envie essa troca.
- Baixe um backup antes de publicar uma mudança. O backup não leva as fotos grandes, e o app não tem botão para restaurar.
