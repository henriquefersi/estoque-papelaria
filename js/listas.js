// Fechamento das listas de reposição: evita descontar a mesma lista duas vezes.

// Apaga a lista exigindo que ela ainda exista. Um delete sozinho não reclama
// de documento que já foi apagado; o update reclama, e aí o Firestore recusa
// o batch INTEIRO (inclusive o desconto do estoque).
// Vale também sem internet: a conferência é feita quando a gravação chega ao servidor.
export function fecharListaNoBatch(batch, refLista, dados) {
  batch.update(refLista, dados);
  batch.delete(refLista);
}

// ── Conta da baixa ───────────────────────────────────────────────
// itens: [{ produtoId, nome, qtdLevar, temNaLoja }]
// Cada um ganha "desconto" (nunca mais do que a loja tem). O que não deu para
// descontar vai em "faltas": [{ produtoId, nome, qtd }].
export function contaDaBaixa(itens) {
  const comDesconto = itens.map(i => ({
    ...i, desconto: Math.max(0, Math.min(i.qtdLevar, i.temNaLoja))
  }));
  return {
    itens:  comDesconto,
    faltas: comDesconto
      .filter(i => i.desconto < i.qtdLevar)
      .map(i => ({ produtoId: i.produtoId, nome: i.nome, qtd: i.qtdLevar - i.desconto })),
    temOQueDescontar: comDesconto.some(i => i.desconto > 0)
  };
}

// ── Baixas aguardando o servidor ─────────────────────────────────
// Sem internet, a baixa fica guardada no aparelho e só é aceita ou recusada
// quando a conexão volta. Se a página foi recarregada nesse meio tempo, ninguém
// está esperando a resposta: por isso anotamos a baixa aqui e conferimos depois.
const STORAGE_BAIXAS = "baixasPendentes";

export function lerBaixasPendentes(storage) {
  try {
    const salvas = JSON.parse(storage.getItem(STORAGE_BAIXAS));
    return Array.isArray(salvas) ? salvas : [];
  } catch { return []; }
}

// baixa: { movId, listaId, nome }
export function anotarBaixaPendente(storage, baixa) {
  try { storage.setItem(STORAGE_BAIXAS, JSON.stringify([...lerBaixasPendentes(storage), baixa])); } catch {}
}

export function esquecerBaixaPendente(storage, movId) {
  try {
    storage.setItem(STORAGE_BAIXAS,
      JSON.stringify(lerBaixasPendentes(storage).filter(b => b.movId !== movId)));
  } catch {}
}

// Texto para a pessoa quando a baixa foi recusada.
export function mensagemBaixaRecusada(nome, listaAindaExiste) {
  return listaAindaExiste
    ? `A baixa da lista "${nome}" não foi aceita. Nada foi descontado agora.\n\n` +
      `Um produto dela pode ter sido excluído em outro aparelho. Abra a lista, confira e finalize de novo.`
    : `Esta lista já foi finalizada em outro aparelho (ou excluída): "${nome}".\n\n` +
      `Nada foi descontado de novo.`;
}
