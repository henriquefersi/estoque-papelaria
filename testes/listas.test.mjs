// Rodar na pasta do projeto: node --test
// O batch daqui é um FAZ DE CONTA que segue a documentação do Firestore (update
// exige que o documento exista; ou grava tudo, ou nada). Não prova o servidor real.
import test from "node:test";
import assert from "node:assert/strict";
import {
  fecharListaNoBatch, lerBaixasPendentes, anotarBaixaPendente, esquecerBaixaPendente, mensagemBaixaRecusada,
  contaDaBaixa
} from "../js/listas.js";

function batchDeMentira(banco) {
  const passos = [];
  return {
    update: (id, dados) => passos.push(b => {
      if (!b.has(id)) throw Object.assign(new Error("documento não existe"), { code: "not-found" });
      b.set(id, { ...b.get(id), ...dados });
    }),
    delete: (id) => passos.push(b => b.delete(id)),
    somar: (id, n) => passos.push(b => b.set(id, { qtd: b.get(id).qtd + n })),
    commit() {
      const copia = new Map(banco);
      passos.forEach(p => p(copia));
      banco.clear();
      copia.forEach((v, k) => banco.set(k, v));
    }
  };
}

test("a segunda finalização da mesma lista é recusada e não desconta", () => {
  const banco = new Map([["boneca", { qtd: 20 }], ["lista", {}]]);
  const finalizar = () => {
    const batch = batchDeMentira(banco);
    batch.somar("boneca", -5);
    fecharListaNoBatch(batch, "lista", { atualizadoEm: 1 });
    batch.commit();
  };
  finalizar();
  assert.throws(finalizar, { code: "not-found" });
  assert.equal(banco.get("boneca").qtd, 15);
  assert.equal(banco.has("lista"), false);
});

test("baixa pendente fica anotada até ser conferida", () => {
  const dados = new Map();
  const storage = { getItem: k => dados.get(k) ?? null, setItem: (k, v) => dados.set(k, v) };
  assert.deepEqual(lerBaixasPendentes(storage), []);
  anotarBaixaPendente(storage, { movId: "m1", listaId: "a", nome: "Lista 1" });
  anotarBaixaPendente(storage, { movId: "m2", listaId: "b", nome: "Lista 2" });
  esquecerBaixaPendente(storage, "m1");
  assert.deepEqual(lerBaixasPendentes(storage).map(b => b.movId), ["m2"]);
});

test("a mensagem separa lista já finalizada de outros motivos", () => {
  assert.match(mensagemBaixaRecusada("Lista 1", false), /já foi finalizada em outro aparelho/);
  assert.doesNotMatch(mensagemBaixaRecusada("Lista 1", true), /já foi finalizada/);
});

test("a conta da baixa registra o que faltou", () => {
  const conta = contaDaBaixa([
    { produtoId: "a", nome: "Boneca", qtdLevar: 5, temNaLoja: 2 },
    { produtoId: "b", nome: "Cola",   qtdLevar: 1, temNaLoja: 4 },
    { produtoId: "c", nome: "Giz",    qtdLevar: 2, temNaLoja: -1 }
  ]);
  assert.deepEqual(conta.itens.map(i => i.desconto), [2, 1, 0]);
  assert.deepEqual(conta.faltas, [
    { produtoId: "a", nome: "Boneca", qtd: 3 },
    { produtoId: "c", nome: "Giz",    qtd: 2 }
  ]);
  assert.equal(conta.temOQueDescontar, true);
});

test("lista sem nada em estoque não tem o que descontar", () => {
  const conta = contaDaBaixa([{ produtoId: "a", nome: "Boneca", qtdLevar: 3, temNaLoja: 0 }]);
  assert.equal(conta.temOQueDescontar, false);
});
