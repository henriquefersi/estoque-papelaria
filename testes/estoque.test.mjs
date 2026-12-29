// Rodar na pasta do projeto: node --test
// js/estoque.js importa o increment() do Firebase pela internet. Aqui ele é
// trocado por um de mentira, que só guarda o número: não prova o servidor real.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(alvo, contexto, seguir) {
    return alvo.startsWith("https://www.gstatic.com/")
      ? { url: "data:text/javascript,export const increment = n => ({ somar: n });", shortCircuit: true }
      : seguir(alvo, contexto);
  }
});
const estoque = await import("../js/estoque.js");

// Aplica os campos num produto, como o updateDoc faria no servidor
function gravar(produto, campos) {
  const p = structuredClone(produto);
  for (const [caminho, valor] of Object.entries(campos)) {
    const partes = caminho.split(".");
    const ultimo = partes.pop();
    const alvo   = partes.reduce((o, k) => o[k], p);
    alvo[ultimo] = valor && valor.somar !== undefined ? (alvo[ultimo] || 0) + valor.somar : valor;
  }
  return p;
}

test("editar a Orion não desfaz a saída feita na TH por outro aparelho", () => {
  const naTela   = { qtdLojas: { orionth: 10, orion: 4, site: 0 }, quantidade: 14 };
  const original = estoque.qtdLojasDe(naTela);
  const servidor = gravar(naTela, estoque.camposDeltaQtd(naTela, "orionth", -3)); // outro aparelho
  const campos   = estoque.camposEdicaoQtd(naTela, original, { orionth: 10, orion: 6, site: 0 });
  assert.deepEqual(gravar(servidor, campos),
    { qtdLojas: { orionth: 7, orion: 6, site: 0 }, quantidade: 13 });
});

test("editar a mesma loja soma a diferença ao que o outro aparelho gravou", () => {
  const naTela   = { qtdLojas: { orionth: 10, orion: 0, site: 0 }, quantidade: 10 };
  const servidor = gravar(naTela, estoque.camposDeltaQtd(naTela, "orionth", -3));
  const campos   = estoque.camposEdicaoQtd(naTela, estoque.qtdLojasDe(naTela), { orionth: 12, orion: 0, site: 0 });
  assert.equal(gravar(servidor, campos).qtdLojas.orionth, 9);
});

test("produto do formato antigo é convertido na edição", () => {
  const antigo = { quantidade: 8 };
  const campos = estoque.camposEdicaoQtd(antigo, estoque.qtdLojasDe(antigo), { orionth: 8, orion: 2, site: 0 });
  assert.deepEqual(campos, { qtdLojas: { orionth: 8, orion: 2, site: 0 }, quantidade: 10 });
});
