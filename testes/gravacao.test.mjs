// Rodar na pasta do projeto: node --test
// As promessas daqui imitam o commit() do Firestore: não provam o servidor real.
import test from "node:test";
import assert from "node:assert/strict";
import { esperarGravacao, mensagemGravacaoRecusada } from "../js/gravacao.js";

const depois = (ms) => new Promise(r => setTimeout(r, ms));

test("gravação confirmada no prazo", async () => {
  assert.equal(await esperarGravacao(Promise.resolve(), { ms: 20 }), "confirmada");
});

test("recusa no prazo lança o erro", async () => {
  let tarde = false;
  await assert.rejects(
    esperarGravacao(Promise.reject(new Error("recusada")), { ms: 20, aoRecusar: () => { tarde = true; } }),
    /recusada/);
  assert.equal(tarde, false);
});

test("sem resposta no prazo devolve pendente e não prende", { timeout: 1000 }, async () => {
  assert.equal(await esperarGravacao(new Promise(() => {}), { ms: 20 }), "pendente");
});

test("recusa depois do prazo chama aoRecusar", { timeout: 1000 }, async () => {
  let recusar;
  const promessa = new Promise((_, reject) => { recusar = reject; });
  const erros = [];
  assert.equal(await esperarGravacao(promessa, { ms: 10, aoRecusar: e => erros.push(e.code) }), "pendente");
  recusar(Object.assign(new Error("x"), { code: "not-found" }));
  await depois(5);
  assert.deepEqual(erros, ["not-found"]);
});

test("a mensagem diz o que não foi gravado", () => {
  assert.match(mensagemGravacaoRecusada('o cadastro de "Cola"'), /Não foi gravado no banco: o cadastro de "Cola"/);
});
