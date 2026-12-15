// Migrações antigas, rodadas à mão pelo console do navegador.
// Este arquivo só é baixado quando alguém chama migrarFotos() ou
// statusMigracao() no console — não pesa no carregamento do app.
import { collection, doc, getDocs, setDoc, updateDoc, deleteField, serverTimestamp, waitForPendingWrites } from "https://www.gstatic.com/firebasejs/12.10.0/firebase-firestore.js";
import { IMAGENS_COLLECTION } from "./config.js";
import { gerarThumbDeBase64 } from "./imagens.js";

// ── Migração única: separar fotos antigas ────────────────────────
// Converte os produtos que ainda guardam a foto grande no campo "imagem":
//   1. gera a miniatura e grava em "thumb" no próprio produto
//   2. copia a foto grande pra coleção produtosImagens/<id>
//   3. apaga o campo "imagem" do produto (é o que estava pesando na lista)
// Roda pelo console: migrarFotos()
// É segura de rodar mais de uma vez — pula quem já foi migrado, então se
// travar no meio ou você fechar a aba, é só rodar de novo que continua.
//
// IMPORTANTE: com o cache local ativo, setDoc/updateDoc retornam assim que
// gravam no IndexedDB, ANTES do servidor confirmar. Por isso processamos em
// lotes pequenos e usamos waitForPendingWrites() entre eles: assim esperamos
// o servidor de verdade e a fila de envio do Firestore não estoura.
export async function migrarFotos(tamanhoLote = 10) {
  console.log("Buscando produtos direto do servidor...");
  const snapshot = await getDocs(collection(window.db, "produtos"));

  const pendentes = [];
  snapshot.forEach((d) => {
    const dados = d.data();
    if (dados.imagem) pendentes.push({ id: d.id, nome: dados.nome, imagem: dados.imagem });
  });

  if (pendentes.length === 0) {
    console.log("✅ Nada a migrar — todos os produtos já estão no formato novo.");
    return;
  }

  const total = pendentes.length;
  console.log(`Encontrados ${total} produto(s) para migrar.`);
  console.log("Isso leva vários minutos, e é lento de propósito para não");
  console.log("sobrecarregar o Firestore. Deixe a aba aberta e aguarde.");

  let ok = 0, falhas = 0, processados = 0;
  const erros = [];
  const inicio = Date.now();

  async function migrarUm(prod) {
    const thumb = await gerarThumbDeBase64(prod.imagem);

    // 1) guarda a foto grande na coleção separada (cópia ANTES de apagar)
    await setDoc(doc(window.db, IMAGENS_COLLECTION, prod.id), {
      imagem: prod.imagem,
      atualizadoEm: serverTimestamp()
    });

    // 2) grava a miniatura e remove o campo pesado do produto
    await updateDoc(doc(window.db, "produtos", prod.id), {
      thumb,
      imagem: deleteField()
    });
  }

  for (let i = 0; i < total; i += tamanhoLote) {
    const lote = pendentes.slice(i, i + tamanhoLote);

    const resultados = await Promise.allSettled(lote.map(migrarUm));
    resultados.forEach((r, idx) => {
      if (r.status === "fulfilled") {
        ok++;
      } else {
        falhas++;
        erros.push({
          nome: lote[idx].nome,
          id: lote[idx].id,
          erro: r.reason?.message || String(r.reason)
        });
      }
    });
    processados += lote.length;

    // Espera o servidor confirmar TUDO que foi enfileirado até aqui.
    // É esta linha que impede a fila de envio de estourar.
    try {
      await waitForPendingWrites(window.db);
    } catch (err) {
      console.warn("Aguardando reconexão com o servidor...", err?.message || err);
      await new Promise(r => setTimeout(r, 3000));
    }

    const pct = Math.round((processados / total) * 100);
    const seg = Math.round((Date.now() - inicio) / 1000);
    const restante = total - processados;
    const estimativa = processados > 0
      ? Math.round((seg / processados) * restante)
      : 0;
    console.log(
      `${pct}% — ${processados}/${total} confirmados no servidor ` +
      `(${ok} ok, ${falhas} falhas) — ${seg}s decorridos, ~${estimativa}s restantes`
    );
  }

  const segundos = Math.round((Date.now() - inicio) / 1000);
  console.log(`\n=== Migração concluída em ${segundos}s ===`);
  console.log(`${ok} migrado(s), ${falhas} falha(s).`);

  if (falhas > 0) {
    console.log("Produtos que falharam:");
    console.table(erros);
    console.log("Rode migrarFotos() de novo para tentar só os que faltaram.");
  } else {
    console.log("Rode statusMigracao() para confirmar, depois recarregue com Ctrl+Shift+R.");
  }
}

// Mostra quantos produtos ainda faltam migrar, sem alterar nada.
export async function statusMigracao() {
  const snapshot = await getDocs(collection(window.db, "produtos"));
  let comImagemAntiga = 0, comThumb = 0, semFoto = 0;

  snapshot.forEach((d) => {
    const dados = d.data();
    if (dados.imagem) comImagemAntiga++;
    else if (dados.thumb) comThumb++;
    else semFoto++;
  });

  console.log(`Total de produtos: ${snapshot.size}`);
  console.log(`  Falta migrar:     ${comImagemAntiga}`);
  console.log(`  Já migrados:      ${comThumb}`);
  console.log(`  Sem foto:         ${semFoto}`);
}
