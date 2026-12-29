// Constantes do app: lojas, nomes das coleções do Firestore, tamanhos de
// imagem e opções do leitor de código de barras.

// ── Constantes ───────────────────────────────────────────────────
export const LIMITE_ESTOQUE_BAIXO = 2;

// Imagem de "sem foto" embutida (antes vinha do placehold.co e não
// aparecia sem internet). É um SVG simples com um "?" no meio.
export const IMG_SEM_FOTO = "data:image/svg+xml," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="52" height="52" viewBox="0 0 52 52">' +
  '<rect width="52" height="52" fill="#1a1a24"/>' +
  '<text x="26" y="34" font-family="sans-serif" font-size="22" fill="#8888aa" text-anchor="middle">?</text>' +
  '</svg>'
);

// onerror das <img>: troca pela imagem acima (e não tenta de novo)
export const ONERROR_SEM_FOTO = `this.onerror=null;this.src='${IMG_SEM_FOTO}'`;

export const QUALIDADE_IMAGEM     = 0.7;

export const TAMANHO_MAX_IMAGEM   = 400;

// Miniatura guardada dentro do documento do produto: é ela que aparece
// na lista (quadradinho de 52px). Pequena de propósito — o objetivo é que
// carregar a lista inteira seja leve.
export const TAMANHO_MAX_THUMB    = 96;

export const QUALIDADE_THUMB      = 0.55;

// Coleção separada com as fotos em tamanho grande, uma por produto.
// Só é lida quando alguém clica pra ampliar a foto.
export const IMAGENS_COLLECTION   = "produtosImagens";

export const SCANNER_INTERVALO_MS = 500;

export const BARCODE_FORMATS      = ["ean_13","ean_8","code_128","code_39","qr_code","upc_a","upc_e"];

// Coleção de configurações gerais (locais de estoque, etc.)
export const REPOS_COLLECTION = "config";

// Listas de reposição: um documento por lista (várias por loja)
export const LISTAS_COLLECTION = "listasReposicao";

// Histórico: cada mudança de quantidade grava um registro aqui.
// Os registros nunca são alterados nem apagados (as regras do Firestore
// só permitem criar), então servem de prova do que aconteceu.
export const MOV_COLLECTION    = "movimentacoes";

export const STORAGE_APARELHO  = "nomeAparelho";

export const STORAGE_BACKUP    = "ultimoBackup"; // data do último backup baixado neste aparelho

export const HISTORICO_LIMITE  = 50;

// Lojas / áreas de estoque. Cada uma tem quantidade e listas de reposição próprias.
// Para criar mais uma área, basta acrescentar uma linha aqui (o id nunca deve mudar
// depois de criado, porque é ele que fica gravado nos produtos e nas listas).
export const LOJAS = [
  { id: "orionth", nome: "Orion TH" },
  { id: "orion",   nome: "Orion" },
  { id: "site",    nome: "Site" }
];

export const LOJA_PADRAO   = "orionth";

// Loja de onde a lista de reposição desconta, se ninguém trocar na hora
// de finalizar (vale para as listas de todas as lojas).
export const LOJA_BAIXA_PADRAO = "orionth";

export const STORAGE_LOJA  = "lojaAtiva";   // guarda a loja ativa por dispositivo

export const STORAGE_LISTA = "listaAtiva_"; // + id da loja: lista ativa por dispositivo

// Produtos cadastrados antes da divisão por loja têm só "quantidade":
// ela é contada inteira nesta loja até o produto ser alterado pela 1ª vez.
export const LOJA_MIGRACAO_QTD = "orionth";
