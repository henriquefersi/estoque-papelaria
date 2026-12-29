// Quantidades por loja: leitura dos produtos e campos para gravar.
import { increment } from "https://www.gstatic.com/firebasejs/12.10.0/firebase-firestore.js";
import { LOJAS, LOJA_MIGRACAO_QTD, LIMITE_ESTOQUE_BAIXO } from "./config.js";

// Quantidade de cada loja de um produto: { orionth: 4, orion: 5 }
export function qtdLojasDe(produto) {
  const r = {};
  LOJAS.forEach(l => { r[l.id] = 0; });
  const q = produto && produto.qtdLojas;
  if (q && typeof q === "object") {
    LOJAS.forEach(l => { r[l.id] = Math.max(0, Number(q[l.id]) || 0); });
  } else {
    r[LOJA_MIGRACAO_QTD] = Math.max(0, Number(produto && produto.quantidade) || 0);
  }
  return r;
}

export function qtdNaLoja(produto, lojaId) {
  return qtdLojasDe(produto)[lojaId] || 0;
}

export function qtdTotal(produto) {
  return Object.values(qtdLojasDe(produto)).reduce((a, b) => a + b, 0);
}

// Lojas (diferentes da informada) que têm o produto: ["Orion"]
export function outrasLojasComEstoque(produto, lojaId) {
  const q = qtdLojasDe(produto);
  return LOJAS.filter(l => l.id !== lojaId && q[l.id] > 0).map(l => l.nome);
}

// Campos a gravar no produto. "quantidade" continua guardando o TOTAL.
export function camposQuantidade(qtdLojas) {
  const limpo = {};
  LOJAS.forEach(l => { limpo[l.id] = Math.max(0, Number(qtdLojas[l.id]) || 0); });
  return {
    qtdLojas:   limpo,
    quantidade: Object.values(limpo).reduce((a, b) => a + b, 0)
  };
}

// Campos para SOMAR/SUBTRAIR uma quantidade numa loja, direto no servidor.
// Usa increment(): se dois aparelhos mexerem ao mesmo tempo, as duas
// alterações valem (antes, a última gravação apagava a outra).
// Produto do formato antigo (sem qtdLojas) ainda grava tudo de uma vez,
// pra fazer a conversão; depois disso passa a usar increment().
export function camposDeltaQtd(produto, lojaId, delta) {
  if (produto && produto.qtdLojas && typeof produto.qtdLojas === "object") {
    return {
      [`qtdLojas.${lojaId}`]: increment(delta),
      quantidade: increment(delta)
    };
  }
  const novo = qtdLojasDe(produto);
  novo[lojaId] = Math.max(0, (novo[lojaId] || 0) + delta);
  return camposQuantidade(novo);
}

// Campos para gravar a edição das quantidades: soma só a DIFERENÇA das lojas
// que a pessoa mudou (original = o que estava na tela quando ela abriu).
// Assim a edição não desfaz o que outro aparelho mexeu nesse meio tempo.
// Produto do formato antigo ainda grava tudo de uma vez, pra fazer a conversão.
export function camposEdicaoQtd(produto, original, novas) {
  if (!(produto && produto.qtdLojas && typeof produto.qtdLojas === "object")) {
    return camposQuantidade(novas);
  }
  const campos = {};
  let total = 0;
  LOJAS.forEach(l => {
    const delta = (novas[l.id] || 0) - (original[l.id] || 0);
    if (delta === 0) return;
    campos[`qtdLojas.${l.id}`] = increment(delta);
    total += delta;
  });
  if (total !== 0) campos.quantidade = increment(total);
  return campos;
}

// Nome de exibição da loja
export function nomeLoja(lojaId) {
  const l = LOJAS.find(x => x.id === lojaId);
  return l ? l.nome : lojaId;
}

// Limite de "estoque baixo" do produto: o que foi definido na edição
// (campo alertaMinimo) ou o padrão do app.
export function limiteBaixo(produto) {
  const n = produto && produto.alertaMinimo;
  return Number.isFinite(n) && n >= 0 ? n : LIMITE_ESTOQUE_BAIXO;
}
