// Busca tolerante: ignora acentos, aceita plural e 1 letra errada,
// e procura também no código de barras.

// ── Busca tolerante ──────────────────────────────────────────────
// Ignora acentos, maiúsculas e pontuação: "Lápis Nº 2" → "lapis no 2"
export function normalizarBusca(txt) {
  return String(txt || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Distância de edição limitada (para tolerar 1 letra errada/trocada)
export function distanciaAte1(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 1) return 2;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const restoA = a.slice(i), restoB = b.slice(i);
  // troca de 1 letra, letra a mais, letra a menos, ou duas letras invertidas
  if (restoA.slice(1) === restoB.slice(1)) return 1;
  if (restoA.slice(1) === restoB || restoA === restoB.slice(1)) return 1;
  if (restoA.length >= 2 && restoA[0] === restoB[1] && restoA[1] === restoB[0]
      && restoA.slice(2) === restoB.slice(2)) return 1;
  return 2;
}

// Texto normalizado de cada produto (calculado uma vez por carregamento)
export const cacheBusca = new WeakMap();

export function textoBuscaProduto(p) {
  let c = cacheBusca.get(p);
  if (!c) {
    const nome = normalizarBusca(p.nome);
    c = { nome, palavras: nome.split(" ").filter(Boolean) };
    cacheBusca.set(p, c);
  }
  return c;
}

// Produtos de um código de barras LIDO (câmera ou leitor): quem tem o código
// igualzinho; só se ninguém tiver, quem tem o código lido como parte do seu.
export function produtosDoCodigo(produtos, codigo) {
  const iguais = produtos.filter(p => p.codigoBarras && p.codigoBarras === codigo);
  if (iguais.length) return iguais;
  return produtos.filter(p => p.codigoBarras && p.codigoBarras.includes(codigo));
}

// 2 = todas as palavras batem exatamente | 1 = bate com errinho | 0 = não bate
export function pontuarBusca(p, palavrasBusca) {
  const { nome, palavras } = textoBuscaProduto(p);
  const codigo = String(p.codigoBarras || "");
  let exato = true;

  for (const w of palavrasBusca) {
    if (nome.includes(w)) continue;
    if (/^\d+$/.test(w) && codigo.includes(w)) continue;
    // plural: "canetas" acha "caneta"
    if (w.length > 3 && w.endsWith("s") && nome.includes(w.slice(0, -1))) continue;
    // 1 letra errada (só em palavras de 4+ letras, pra não achar coisa demais)
    if (w.length >= 4 && palavras.some(pal =>
          distanciaAte1(w, pal) <= 1 ||
          (pal.length > w.length && distanciaAte1(w, pal.slice(0, w.length)) <= 1))) {
      exato = false;
      continue;
    }
    return 0;
  }
  return exato ? 2 : 1;
}
