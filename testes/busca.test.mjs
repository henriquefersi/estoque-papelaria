import test from "node:test";
import assert from "node:assert/strict";
import { produtosDoCodigo } from "../js/busca.js";

const produtos = [
  { id: "caixa",  codigoBarras: "17891234567895" },
  { id: "bola",   codigoBarras: "7891234567895" },
  { id: "bola2",  codigoBarras: "7891234567895" },
  { id: "semCod", codigoBarras: "" },
  { id: "antigo" }
];
const ids = (codigo) => produtosDoCodigo(produtos, codigo).map(p => p.id);

test("código lido mostra só quem tem o código igual", () => {
  assert.deepEqual(ids("7891234567895"), ["bola", "bola2"]);
});

test("sem código igual, vale o trecho; sem trecho, nada", () => {
  assert.deepEqual(ids("1789123"), ["caixa"]);
  assert.deepEqual(ids("999999"), []);
});
