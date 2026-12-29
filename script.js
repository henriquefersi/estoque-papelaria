import {
  collection,
  addDoc,
  getDocs,
  getDoc,
  getDocFromServer,
  doc,
  updateDoc,
  deleteDoc,
  writeBatch,
  setDoc,
  onSnapshot,
  deleteField,
  increment,
  serverTimestamp,
  arrayUnion,
  arrayRemove,
  waitForPendingWrites,
  query,
  where,
  orderBy,
  limit
} from "https://www.gstatic.com/firebasejs/12.10.0/firebase-firestore.js";
import {
  normalizarBusca, pontuarBusca, produtosDoCodigo
} from "./js/busca.js";
import {
  IMG_SEM_FOTO, ONERROR_SEM_FOTO, IMAGENS_COLLECTION, REPOS_COLLECTION, LISTAS_COLLECTION, MOV_COLLECTION, STORAGE_APARELHO, STORAGE_BACKUP, HISTORICO_LIMITE, LOJAS, LOJA_PADRAO, STORAGE_LOJA, STORAGE_LISTA, LOJA_BAIXA_PADRAO
} from "./js/config.js";
import {
  qtdLojasDe, qtdNaLoja, qtdTotal, outrasLojasComEstoque, camposQuantidade, camposDeltaQtd, camposEdicaoQtd, nomeLoja, limiteBaixo, temEmAlgumaLoja, precisaConferir, qtdEditadaValida, perguntaExcluir
} from "./js/estoque.js";
import {
  comprimirImagem
} from "./js/imagens.js";
import {
  fecharListaNoBatch, lerBaixasPendentes, anotarBaixaPendente, esquecerBaixaPendente, mensagemBaixaRecusada,
  contaDaBaixa
} from "./js/listas.js";
import {
  esperarGravacao, mensagemGravacaoRecusada, AVISO_PENDENTE
} from "./js/gravacao.js";
import {
  iniciarScannerGenerico, pararScannerGenerico
} from "./js/scanner.js";
import {
  showLoading, hideLoading, showToast, abrirModal, fecharModal, formatarDataCurta, escapeHtml, formatarDataHora, debounce, rotuloBackup
} from "./js/util.js";



















// ── Histórico de movimentações ───────────────────────────────────
// Nome deste aparelho (aparece no histórico). Dá pra trocar na tela do
// histórico; até lá usa um nome automático, tipo "Android · 4f2a".
function nomeAparelho() {
  try {
    const salvo = localStorage.getItem(STORAGE_APARELHO);
    if (salvo) return salvo;
    const ua  = navigator.userAgent || "";
    const sis = /iPhone|iPad/.test(ua) ? "iPhone"
              : /Android/.test(ua)     ? "Android"
              : /Windows/.test(ua)     ? "Windows"
              : /Mac/.test(ua)         ? "Mac"
              : "Aparelho";
    const nome = `${sis} · ${Math.random().toString(16).slice(2, 6)}`;
    localStorage.setItem(STORAGE_APARELHO, nome);
    return nome;
  } catch {
    return "Aparelho";
  }
}

// Gravação que ficou pendente (sem internet) e depois o servidor recusou.
// É alert (e não toast) porque pode chegar bem depois.
function avisarRecusa(oQue) {
  return (err) => {
    console.error(err);
    alert(mensagemGravacaoRecusada(oQue));
  };
}

// Acrescenta um registro de movimentação no batch (grava junto com a
// mudança do produto: ou as duas coisas acontecem, ou nenhuma).
// itens: [{ produtoId, nome, loja, delta }]
// Devolve o id do registro (ou null, se não havia nada a registrar).
function registrarMovimento(batch, tipo, itens, extra = {}) {
  let limpos = itens.filter(i => i.delta !== 0);
  if (limpos.length === 0) {
    // Excluir um produto zerado também fica registrado
    if (tipo !== "exclusao" || itens.length === 0) return null;
    limpos = [{ ...itens[0], loja: null, delta: 0 }];
  }
  // Produto que só teve falta na lista também aparece no histórico dele
  const comFalta = (extra.faltas || []).map(f => f.produtoId);
  const ref = doc(collection(window.db, MOV_COLLECTION));
  batch.set(ref, {
    tipo,
    itens:      limpos,
    produtoIds: [...new Set([...limpos.map(i => i.produtoId), ...comFalta])],
    aparelho:   nomeAparelho(),
    data:       serverTimestamp(),
    dataLocal:  Date.now(),
    ...extra
  });
  return ref.id;
}

// Itens de movimentação a partir de quantidades por loja: { orionth: 2, ... }
function itensDeQtds(produtoId, nome, qtds, sinal = 1) {
  return LOJAS.map(l => ({ produtoId, nome, loja: l.id, delta: sinal * (Number(qtds[l.id]) || 0) }));
}

// ID do documento ANTIGO (uma lista só por loja) — usado só na migração
function docReposicaoLegadoId(lojaId) {
  return `listaReposicao_${lojaId}`;
}


// ── Locais de estoque (gerenciáveis pelo app, salvos no Firestore) ──
// Documento: config/locaisEstoque = { locais: { "1": "Sheila", ... }, atualizadoEm: ts }
const LOCAIS_DOC_ID = "locaisEstoque";

// Locais iniciais — usados só na primeira vez, se o documento ainda não existir
const LOCAIS_PADRAO = {
  "1": "Sheila",
  "2": "Palanque",
  "3": "Restaurante",
  "4": "Salão"
};

// Locais atuais em memória (preenchido pelo listener do Firestore)
let ESTOQUES = { ...LOCAIS_PADRAO };

// Quantidade de cores disponíveis para as tags (ciclam quando passa disso)
const TOTAL_CORES_LOCAL = 10;

// Nome do local a partir do código guardado no produto ("" = sem local)
function nomeEstoque(codigo) {
  return ESTOQUES[String(codigo)] || "";
}

// Rótulo completo pra exibição: "2 · Palanque"
function rotuloEstoque(codigo) {
  const nome = nomeEstoque(codigo);
  return nome ? `${codigo} · ${nome}` : "";
}

// Classe de cor da tag, derivada do número do local (cicla a paleta)
function corEstoque(codigo) {
  const n = parseInt(codigo, 10);
  if (!n || n < 1) return "sem";
  return "c" + (((n - 1) % TOTAL_CORES_LOCAL) + 1);
}

// Números dos locais em ordem crescente
function codigosEstoqueOrdenados() {
  return Object.keys(ESTOQUES)
    .filter(k => ESTOQUES[k])
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
}

// Próximo número livre (maior existente + 1)
function proximoNumeroEstoque() {
  const nums = Object.keys(ESTOQUES).map(k => parseInt(k, 10)).filter(n => !isNaN(n));
  return nums.length ? Math.max(...nums) + 1 : 1;
}

// Quantos produtos estão guardados em determinado local
function contarProdutosNoLocal(codigo) {
  return estado.todosProdutos.filter(p => String(p.estoque || "") === String(codigo)).length;
}

// Limpa lixo do localStorage de versões anteriores
try { localStorage.removeItem("listaReposicao"); } catch {}

// ── Estado centralizado ──────────────────────────────────────────
const estado = {
  todosProdutos:    [],
  imagemThumb:      "",        // miniatura da foto escolhida no formulário
  imagemFull:       "",        // versão grande da foto escolhida no formulário
  imagemCarregando: false,
  // Cache em memória das fotos grandes já baixadas (evita reler o Firestore
  // toda vez que a mesma foto é ampliada): { [produtoId]: base64 }
  cacheImagens:     {},
  produtoAtual:     { id: null, nome: "", qtd: 0 },
  editarId:         null,
  termoBusca:       "",          // texto da busca (normalizado) — continua ativo após alterações
  codigoLido:       "",          // código que veio da câmera/leitor (e não da digitação)
  filtroEstoque:    "",          // "" = todos | "1".."4" = local | "sem" = sem local
  scannerBusca:     { stream: null, interval: null, ativo: false, zxingControls: null, sessao: 0 },
  scannerEditar:    { stream: null, interval: null, ativo: false, zxingControls: null, sessao: 0 },
  scannerAdd:       { stream: null, interval: null, ativo: false, zxingControls: null, sessao: 0 },
  // Listas abertas da loja ativa: [{ id, nome, numero, produtos, ordem, ... }]
  listas:           [],
  // Lista em que os produtos estão sendo marcados agora
  listaAtivaId:     null,
  // Listas criadas neste aparelho que ainda não voltaram no snapshot
  listasCriando:    {},
  migracaoListasFeita: false,
  // Foto escolhida no modal de editar
  editarFoto:       { thumb: "", full: "", alterada: false, remover: false, carregando: false },
  // Produtos da lista ATIVA (sincronizada via Firestore): { [produtoId]: quantidade }
  reposicao:        {},
  // Ordem de seleção dos produtos (na sequência em que foram marcados)
  ordemReposicao:   [],
  // Flag para distinguir limpeza/finalização LOCAL de REMOTA (outro dispositivo)
  finalizandoLocal: false,
  // Flag pra saber se o listener da reposição já foi iniciado
  listenerReposicaoAtivo: false,
  // Flag pra saber se o listener dos locais de estoque já foi iniciado
  listenerLocaisAtivo: false,
  // Listener em tempo real dos produtos
  listenerProdutosAtivo: false,
  unsubProdutos:    null,
  // Loja ativa no momento (cada loja tem sua própria lista de reposição)
  lojaAtiva:        carregarLojaAtiva(),
  lojaBaixa:        null,   // loja de onde descontar ao finalizar a lista
  // Loja para a qual o listener atual está apontando
  lojaListener:     null,
  // Função para cancelar o listener atual (ao trocar de loja)
  unsubReposicao:   null
};

// Lê a loja ativa salva neste dispositivo (ou usa a padrão)
function carregarLojaAtiva() {
  try {
    const salva = localStorage.getItem(STORAGE_LOJA);
    if (salva && LOJAS.some(l => l.id === salva)) return salva;
  } catch {}
  return LOJA_PADRAO;
}

// ── Elementos do DOM ─────────────────────────────────────────────
const lista   = document.getElementById("listaProdutos");






// ── Listas de Reposição: sincronização com Firestore ────────────
// Cada lista é um documento em listasReposicao/<id>:
//   { loja, nome, numero, produtos: {[id]: qtd}, ordem: [...], criadoEm, criadoEmLocal, atualizadoEm }
// Uma loja pode ter várias listas abertas ao mesmo tempo. A "lista ativa"
// é aquela em que os produtos são marcados (lembrada por dispositivo).

function carregarListaAtivaSalva(lojaId) {
  try { return localStorage.getItem(STORAGE_LISTA + lojaId) || null; } catch { return null; }
}

function salvarListaAtiva() {
  try {
    const chave = STORAGE_LISTA + estado.lojaAtiva;
    if (estado.listaAtivaId) localStorage.setItem(chave, estado.listaAtivaId);
    else localStorage.removeItem(chave);
  } catch {}
}

function listaAtiva() {
  return estado.listas.find(l => l.id === estado.listaAtivaId) || null;
}

function nomeListaAtiva() {
  const l = listaAtiva();
  return l ? l.nome : "Lista de Reposição";
}

// Copia os produtos da lista ativa para estado.reposicao / estado.ordemReposicao
function aplicarListaAtivaNoEstado() {
  const l = listaAtiva();
  estado.reposicao      = l ? { ...(l.produtos || {}) } : {};
  estado.ordemReposicao = l && Array.isArray(l.ordem) ? [...l.ordem] : [];
}



// Inicia (ou reinicia) o listener em tempo real das listas da loja ativa.
function iniciarListenerReposicao(forcar = false) {
  if (!forcar && estado.listenerReposicaoAtivo && estado.lojaListener === estado.lojaAtiva) {
    return;
  }

  // Cancela o listener anterior, se houver (ao trocar de loja)
  if (estado.unsubReposicao) {
    estado.unsubReposicao();
    estado.unsubReposicao = null;
  }
  estado.listenerReposicaoAtivo = true;
  const loja = estado.lojaAtiva;
  estado.lojaListener = loja;

  const q = query(collection(window.db, LISTAS_COLLECTION), where("loja", "==", loja));

  estado.unsubReposicao = onSnapshot(q, (snap) => {
    if (estado.lojaListener !== loja) return; // chegou atrasado de outra loja

    const listas = [];
    snap.forEach(d => listas.push({ id: d.id, ...d.data() }));

    // Listas recém-criadas neste aparelho que o snapshot ainda não trouxe
    for (const [id, dados] of Object.entries(estado.listasCriando)) {
      if (!listas.some(l => l.id === id)) listas.push({ id, ...dados });
    }

    listas.sort((a, b) =>
      (Number(a.numero) || 0) - (Number(b.numero) || 0) ||
      (Number(a.criadoEmLocal) || 0) - (Number(b.criadoEmLocal) || 0)
    );

    const idAnterior = estado.listaAtivaId;
    estado.listas = listas;

    // A lista ativa deixou de existir? (finalizada/excluída aqui ou em outro aparelho)
    const sumiu = !!idAnterior && !listas.some(l => l.id === idAnterior);

    if (!estado.listaAtivaId || sumiu) {
      const salva     = carregarListaAtivaSalva(loja);
      const escolhida = listas.find(l => l.id === salva && l.id !== idAnterior) || listas[0] || null;
      estado.listaAtivaId = escolhida ? escolhida.id : null;
      salvarListaAtiva();
    }

    aplicarListaAtivaNoEstado();
    renderizarSeletorListas();
    atualizarBannerReposicao();
    atualizarCheckboxesVisuais();

    const modal       = document.getElementById("modalReposicao");
    const modalAberto = modal && modal.classList.contains("ativo");

    if (sumiu) {
      const ehLocal = estado.finalizandoLocal;
      estado.finalizandoLocal = false;
      if (modalAberto) {
        fecharModal("modalReposicao");
        if (!ehLocal) showToast("Lista finalizada em outro dispositivo", "ℹ️");
      }
    } else if (modalAberto) {
      // Re-renderiza pra refletir mudanças vindas de outros dispositivos
      renderizarModalReposicao();
    }
  }, (err) => {
    console.error("Erro no listener das listas de reposição:", err);
  });
}

// Troca a loja ativa: salva, recria o listener e atualiza a interface
function trocarLoja(lojaId) {
  if (lojaId === estado.lojaAtiva) return;
  if (!LOJAS.some(l => l.id === lojaId)) return;

  estado.lojaAtiva = lojaId;
  try { localStorage.setItem(STORAGE_LOJA, lojaId); } catch {}

  // Zera o estado local (o listener da nova loja vai preencher)
  estado.listas        = [];
  estado.listaAtivaId  = null;
  estado.listasCriando = {};
  aplicarListaAtivaNoEstado();

  // Fecha o modal se estiver aberto (a lista mudou de contexto)
  fecharModal("modalReposicao");

  atualizarBotoesLoja();
  renderizarSeletorListas();
  atualizarBannerReposicao();
  renderizarLista(produtosFiltrados());

  // Reinicia o listener apontando para as listas da nova loja
  iniciarListenerReposicao(true);

  showToast(`Listas da loja ${nomeLoja(lojaId)}`, "🏬");
}

// Atualiza o destaque visual dos botões de loja
function atualizarBotoesLoja() {
  document.querySelectorAll(".chip-loja").forEach(btn => {
    btn.classList.toggle("ativo", btn.dataset.loja === estado.lojaAtiva);
  });
  // Atualiza rótulos que mostram a loja ativa
  document.querySelectorAll(".loja-ativa-nome").forEach(el => {
    el.textContent = nomeLoja(estado.lojaAtiva);
  });
}

// ── Seletor de listas abertas ────────────────────────────────────
function renderizarSeletorListas() {
  const cont = document.getElementById("seletorListas");
  if (!cont) return;

  let html = "";
  if (estado.listas.length === 0) {
    html += `<span class="seletor-listas-label">📝 Nenhuma lista aberta — marque um produto ou crie uma nova</span>`;
  } else {
    html += `<span class="seletor-listas-label">📝 Marcando na lista:</span>`;
  }

  html += `<div class="seletor-listas-botoes">`;
  estado.listas.forEach(l => {
    const qtd   = Object.keys(l.produtos || {}).length;
    const ativo = l.id === estado.listaAtivaId;
    const dica  = ativo ? "Lista ativa — toque para abrir" : "Toque para marcar produtos nesta lista";
    html += `
      <button class="chip-lista${ativo ? " ativo" : ""}" data-lista="${l.id}" title="${dica}">
        <span class="chip-lista-nome">${escapeHtml(l.nome)}</span>
        <span class="chip-lista-qtd">${qtd}</span>
      </button>`;
  });
  html += `<button class="chip-lista chip-lista-nova" id="btnNovaLista" title="Começar outra lista para esta loja">➕ Nova lista</button>`;
  html += `</div>`;

  cont.innerHTML = html;

  cont.querySelectorAll(".chip-lista[data-lista]").forEach(btn => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.lista;
      if (id === estado.listaAtivaId) abrirModalReposicao();
      else selecionarLista(id);
    });
  });
  document.getElementById("btnNovaLista").addEventListener("click", () => criarNovaLista());
}

function selecionarLista(id) {
  const l = estado.listas.find(x => x.id === id);
  if (!l) return;
  estado.listaAtivaId = id;
  salvarListaAtiva();
  aplicarListaAtivaNoEstado();
  renderizarSeletorListas();
  atualizarBannerReposicao();
  atualizarCheckboxesVisuais();
  showToast(`Marcando em "${l.nome}"`, "📝");
}

// Cria uma lista nova para a loja ativa e já a deixa como ativa.
// Pode nascer com produtos (quando é criada ao marcar o 1º produto).
async function criarNovaLista(produtosIniciais = {}, ordemInicial = []) {
  const numero = estado.listas.reduce((m, l) => Math.max(m, Number(l.numero) || 0), 0) + 1;
  const ref    = doc(collection(window.db, LISTAS_COLLECTION));
  const nome   = `Lista ${numero} · ${formatarDataCurta()}`;
  const dados  = {
    loja:          estado.lojaAtiva,
    nome,
    numero,
    produtos:      produtosIniciais,
    ordem:         ordemInicial,
    criadoEmLocal: Date.now()
  };

  // Atualização otimista: a lista aparece na hora
  estado.listasCriando[ref.id] = dados;
  estado.listas = [...estado.listas, { id: ref.id, ...dados }];
  estado.listaAtivaId = ref.id;
  salvarListaAtiva();
  aplicarListaAtivaNoEstado();
  renderizarSeletorListas();
  atualizarBannerReposicao();
  atualizarCheckboxesVisuais();
  showToast(`${nome} criada`, "🆕");

  try {
    const situacao = await esperarGravacao(setDoc(ref, {
      ...dados,
      criadoEm:     serverTimestamp(),
      atualizadoEm: serverTimestamp()
    }), { aoRecusar: avisarRecusa(`a criação da "${nome}"`) });
    if (situacao === "pendente") showToast(AVISO_PENDENTE, "📴");
    return ref.id;
  } catch (err) {
    // Desfaz
    estado.listas = estado.listas.filter(l => l.id !== ref.id);
    if (estado.listaAtivaId === ref.id) {
      estado.listaAtivaId = estado.listas[0] ? estado.listas[0].id : null;
      salvarListaAtiva();
    }
    aplicarListaAtivaNoEstado();
    renderizarSeletorListas();
    atualizarBannerReposicao();
    atualizarCheckboxesVisuais();
    showToast("Erro ao criar lista", "❌");
    console.error(err);
    return null;
  } finally {
    delete estado.listasCriando[ref.id];
  }
}

async function renomearListaAtiva() {
  const l = listaAtiva();
  if (!l) return;
  const novo = prompt("Nome da lista:", l.nome);
  if (novo === null) return;
  const limpo = novo.trim();
  if (!limpo || limpo === l.nome) return;

  try {
    await updateDoc(doc(window.db, LISTAS_COLLECTION, l.id), {
      nome: limpo,
      atualizadoEm: serverTimestamp()
    });
    showToast("Lista renomeada", "✏️");
  } catch (err) {
    showToast("Erro ao renomear lista", "❌");
    console.error(err);
  }
}

// Migração única: as versões antigas tinham UMA lista por loja em
// config/listaReposicao_<loja>. Se houver algo lá, vira a "Lista 1" da loja.
// O id fixo (antiga_<loja>) evita duplicar se dois aparelhos rodarem juntos.
// Roda uma vez por aparelho: depois de dar certo, fica marcado no aparelho
// e não faz mais as 3 leituras a cada abertura do app.
const STORAGE_MIGRACAO_LISTAS = "migracaoListasOk";
async function migrarListasAntigas() {
  if (estado.migracaoListasFeita) return;
  estado.migracaoListasFeita = true;
  try { if (localStorage.getItem(STORAGE_MIGRACAO_LISTAS)) return; } catch {}

  let tudoCerto = true;
  for (const loja of LOJAS) {
    try {
      const refAntiga = doc(window.db, REPOS_COLLECTION, docReposicaoLegadoId(loja.id));
      const snap = await getDoc(refAntiga);
      if (!snap.exists()) continue;

      const dados    = snap.data() || {};
      const produtos = dados.produtos || {};

      if (Object.keys(produtos).length > 0) {
        const batch = writeBatch(window.db);
        batch.set(doc(window.db, LISTAS_COLLECTION, `antiga_${loja.id}`), {
          loja:          loja.id,
          nome:          `Lista 1 · ${formatarDataCurta()}`,
          numero:        1,
          produtos,
          ordem:         Array.isArray(dados.ordem) ? dados.ordem : Object.keys(produtos),
          criadoEm:      serverTimestamp(),
          criadoEmLocal: Date.now(),
          atualizadoEm:  serverTimestamp()
        });
        batch.delete(refAntiga);
        await batch.commit();
      } else {
        await deleteDoc(refAntiga);
      }
    } catch (err) {
      tudoCerto = false;
      console.error(`Erro ao migrar a lista antiga da loja ${loja.id}:`, err);
    }
  }
  if (tudoCerto) { try { localStorage.setItem(STORAGE_MIGRACAO_LISTAS, "1"); } catch {} }
}

// ── Locais de estoque: sincronização com Firestore ───────────────
function refLocais() {
  return doc(window.db, REPOS_COLLECTION, LOCAIS_DOC_ID);
}

// Escuta os locais em tempo real; cria os padrões na primeira vez
function iniciarListenerLocais() {
  if (estado.listenerLocaisAtivo) return;
  estado.listenerLocaisAtivo = true;

  let locaisNaTela = null; // o que já foi desenhado (pra não redesenhar à toa)

  // includeMetadataChanges: avisa também quando o servidor confirma que o
  // documento não existe (senão a 1ª execução nunca criaria os locais)
  onSnapshot(refLocais(), { includeMetadataChanges: true }, async (snap) => {
    if (!snap.exists()) {
      // Só o cache disse que não existe: espera o servidor, senão os padrões
      // apagariam os nomes que a equipe já mudou
      if (snap.metadata.fromCache) return;
      // Primeira execução: grava os locais padrão
      try {
        await setDoc(refLocais(), {
          locais: LOCAIS_PADRAO,
          atualizadoEm: serverTimestamp()
        });
      } catch (err) {
        console.error("Erro ao criar locais padrão:", err);
      }
      return; // o próprio snapshot seguinte trará os dados
    }

    const dados = snap.data() || {};
    const texto = JSON.stringify(dados.locais || {});
    if (texto === locaisNaTela) return; // só a metadata mudou
    locaisNaTela = texto;
    ESTOQUES = dados.locais || {};

    // Redesenha tudo que depende dos locais
    renderizarFiltrosEstoque();
    renderizarSelectsEstoque();
    renderizarGerenciarLocais();
    renderizarLista(produtosFiltrados());
  }, (err) => {
    console.error("Erro no listener dos locais:", err);
  });
}

// Cria um local novo com o próximo número livre
async function adicionarLocalEstoque(nome) {
  const limpo = (nome || "").trim();
  if (!limpo) {
    showToast("Digite o nome do local", "⚠️");
    return false;
  }

  // Evita nomes repetidos (ignorando maiúsculas/minúsculas)
  const jaExiste = Object.values(ESTOQUES).some(
    n => n.trim().toLowerCase() === limpo.toLowerCase()
  );
  if (jaExiste) {
    showToast(`"${limpo}" já existe`, "⚠️");
    return false;
  }

  const numero = String(proximoNumeroEstoque());
  try {
    const situacao = await esperarGravacao(setDoc(refLocais(), {
      locais: { [numero]: limpo },
      atualizadoEm: serverTimestamp()
    }, { merge: true }), { aoRecusar: avisarRecusa(`o local "${numero} · ${limpo}"`) });
    if (situacao === "pendente") showToast(AVISO_PENDENTE, "📴");
    else showToast(`Local "${numero} · ${limpo}" criado`, "✅");
    return true;
  } catch (err) {
    showToast("Erro ao criar local", "❌");
    console.error(err);
    return false;
  }
}

// Renomeia um local existente (o número não muda)
async function renomearLocalEstoque(codigo, novoNome) {
  const limpo = (novoNome || "").trim();
  if (!limpo) {
    showToast("O nome não pode ficar vazio", "⚠️");
    return false;
  }
  if (limpo === ESTOQUES[String(codigo)]) return true; // nada mudou

  const jaExiste = Object.entries(ESTOQUES).some(
    ([k, n]) => k !== String(codigo) && n.trim().toLowerCase() === limpo.toLowerCase()
  );
  if (jaExiste) {
    showToast(`"${limpo}" já existe`, "⚠️");
    return false;
  }

  try {
    const situacao = await esperarGravacao(setDoc(refLocais(), {
      locais: { [String(codigo)]: limpo },
      atualizadoEm: serverTimestamp()
    }, { merge: true }), { aoRecusar: avisarRecusa(`o novo nome "${limpo}" do local ${codigo}`) });
    if (situacao === "pendente") showToast(AVISO_PENDENTE, "📴");
    else showToast(`Renomeado para "${limpo}"`, "✅");
    return true;
  } catch (err) {
    showToast("Erro ao renomear", "❌");
    console.error(err);
    return false;
  }
}

// Exclui um local — só permite se não houver produtos guardados nele
async function excluirLocalEstoque(codigo) {
  const nome  = nomeEstoque(codigo);
  const usados = contarProdutosNoLocal(codigo);

  if (usados > 0) {
    alert(
      `Não dá pra excluir "${codigo} · ${nome}".\n\n` +
      `${usados} produto(s) ainda estão guardados nesse local.\n\n` +
      `Mude esses produtos para outro local primeiro (use o filtro "${codigo} · ${nome}" na lista para achá-los).`
    );
    return false;
  }

  if (!confirm(`Excluir o local "${codigo} · ${nome}"?`)) return false;

  try {
    const situacao = await esperarGravacao(setDoc(refLocais(), {
      locais: { [String(codigo)]: deleteField() },
      atualizadoEm: serverTimestamp()
    }, { merge: true }), { aoRecusar: avisarRecusa(`a exclusão do local "${nome}"`) });

    // Se o filtro ativo era esse local, volta pra "Todos"
    if (estado.filtroEstoque === String(codigo)) {
      estado.filtroEstoque = "";
    }
    if (situacao === "pendente") showToast(AVISO_PENDENTE, "📴");
    else showToast(`Local "${nome}" excluído`, "🗑️");
    return true;
  } catch (err) {
    showToast("Erro ao excluir local", "❌");
    console.error(err);
    return false;
  }
}

// Operações de escrita na lista ativa.
// updateDoc (e não setDoc com merge) de propósito: se a lista foi finalizada
// em outro aparelho, a escrita falha em vez de recriar uma lista fantasma.
async function setItemReposicao(produtoId, quantidade, listaId = estado.listaAtivaId) {
  if (!listaId) throw new Error("Nenhuma lista aberta");
  await updateDoc(doc(window.db, LISTAS_COLLECTION, listaId), {
    [`produtos.${produtoId}`]: quantidade,
    ordem: arrayUnion(produtoId),   // adiciona ao fim da ordem (sem duplicar)
    atualizadoEm: serverTimestamp()
  });
}

async function removerItemReposicao(produtoId, listaId = estado.listaAtivaId) {
  if (!listaId) throw new Error("Nenhuma lista aberta");
  await updateDoc(doc(window.db, LISTAS_COLLECTION, listaId), {
    [`produtos.${produtoId}`]: deleteField(),
    ordem: arrayRemove(produtoId),  // remove da ordem também
    atualizadoEm: serverTimestamp()
  });
}

// Retorna os IDs da lista de reposição na ordem em que foram selecionados.
// IDs sem posição registrada (dados antigos) vão para o fim.
function idsReposicaoOrdenados() {
  const ordem     = estado.ordemReposicao || [];
  const presentes = new Set(Object.keys(estado.reposicao));
  const resultado = [];

  for (const id of ordem) {
    if (presentes.has(id)) {
      resultado.push(id);
      presentes.delete(id);
    }
  }
  // Qualquer produto sem ordem registrada entra no fim
  for (const id of presentes) resultado.push(id);

  return resultado;
}

function totalProdutosReposicao() {
  return Object.keys(estado.reposicao).length;
}

function atualizarBannerReposicao() {
  const banner = document.getElementById("bannerReposicao");
  const sub    = document.getElementById("bannerReposicaoSub");
  const titulo = document.getElementById("bannerReposicaoTitulo");
  const total  = totalProdutosReposicao();

  if (titulo) titulo.textContent = `${nomeLoja(estado.lojaAtiva)} · ${nomeListaAtiva()}`;

  if (total === 0) {
    banner.style.display = "none";
  } else {
    banner.style.display = "block";
    const outras = estado.listas.length - 1;
    const txtOutras = outras > 0 ? ` · +${outras} lista${outras > 1 ? "s" : ""} aberta${outras > 1 ? "s" : ""}` : "";
    sub.textContent = (total === 1
      ? "1 produto para buscar"
      : `${total} produtos para buscar`) + txtOutras;
  }
}

// Produtos com estoque zerado na loja também podem entrar na lista.
async function toggleReposicao(produtoId) {
  // Produto zerado nas 3 lojas não entra na lista (não tem de onde buscar).
  // Tirar da lista continua liberado.
  const jaMarcado = estado.reposicao[produtoId] !== undefined;
  if (!jaMarcado) {
    const produto = estado.todosProdutos.find(p => p.id === produtoId);
    if (produto && !temEmAlgumaLoja(produto)) {
      showToast(`"${produto.nome}" está zerado nas 3 lojas — não dá pra pôr na lista`, "⚠️");
      return;
    }
  }

  // Nenhuma lista aberta nesta loja: cria uma já com este produto
  if (!listaAtiva()) {
    await criarNovaLista({ [produtoId]: 1 }, [produtoId]);
    return;
  }

  const listaId = estado.listaAtivaId;
  const jaTem   = estado.reposicao[produtoId] !== undefined;

  // Atualização otimista local (UI responde rápido)
  if (jaTem) {
    delete estado.reposicao[produtoId];
    estado.ordemReposicao = estado.ordemReposicao.filter(x => x !== produtoId);
  } else {
    estado.reposicao[produtoId] = 1;
    // adiciona ao fim da ordem (se ainda não estiver lá)
    if (!estado.ordemReposicao.includes(produtoId)) {
      estado.ordemReposicao.push(produtoId);
    }
  }
  atualizarBannerReposicao();
  atualizarCheckboxesVisuais();

  // Persistir no Firestore (sincroniza com outros dispositivos)
  try {
    if (jaTem) {
      await removerItemReposicao(produtoId, listaId);
    } else {
      await setItemReposicao(produtoId, 1, listaId);
    }
  } catch (err) {
    // Reverter atualização otimista (só se ainda estivermos na mesma lista)
    if (estado.listaAtivaId === listaId) {
      if (jaTem) {
        estado.reposicao[produtoId] = 1;
        if (!estado.ordemReposicao.includes(produtoId)) {
          estado.ordemReposicao.push(produtoId);
        }
      } else {
        delete estado.reposicao[produtoId];
        estado.ordemReposicao = estado.ordemReposicao.filter(x => x !== produtoId);
      }
      atualizarBannerReposicao();
      atualizarCheckboxesVisuais();
    }
    showToast("Erro ao atualizar lista", "❌");
    console.error(err);
  }
}

function atualizarCheckboxesVisuais() {
  const porId = new Map(estado.todosProdutos.map(p => [p.id, p]));
  document.querySelectorAll(".produto-item").forEach(li => {
    const id = li.dataset.produtoId;
    const check = li.querySelector(".reposicao-check");
    if (!check) return;
    const marcado = estado.reposicao[id] !== undefined;
    const produto = porId.get(id);
    const zerado  = !!produto && !temEmAlgumaLoja(produto);
    check.classList.toggle("ativo", marcado);
    check.classList.toggle("bloqueado", !marcado && zerado);
    li.classList.toggle("produto-marcado", marcado);
  });
}

// ── Upload de imagem ─────────────────────────────────────────────
const uploadArea = document.getElementById("uploadArea");
const fileInput  = document.getElementById("fileInput");
const preview    = document.getElementById("uploadPreview");



fileInput.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;

  estado.imagemCarregando = true;
  try {
    const { thumb, full } = await comprimirImagem(file);
    estado.imagemThumb = thumb;
    estado.imagemFull  = full;
    preview.src = thumb;
    uploadArea.classList.add("has-image");
  } catch {
    showToast("Erro ao processar imagem", "❌");
    estado.imagemThumb = "";
    estado.imagemFull  = "";
  } finally {
    estado.imagemCarregando = false;
  }
});

function resetUpload() {
  estado.imagemThumb      = "";
  estado.imagemFull       = "";
  estado.imagemCarregando = false;
  preview.src             = "";
  uploadArea.classList.remove("has-image");
  fileInput.value = "";
}

// ── Produtos ─────────────────────────────────────────────────────
// Os produtos chegam por um listener em tempo real (onSnapshot):
// - mudanças feitas em outro aparelho aparecem sozinhas;
// - um +/− aparece na hora (o Firestore aplica a gravação local antes
//   de o servidor confirmar), sem tela de "Carregando...";
// - só os documentos que mudaram são baixados de novo, e não a coleção inteira.

// Chamada pelo login (index.html). Nas chamadas seguintes só redesenha.
async function mostrarProdutos() {
  if (estado.listenerProdutosAtivo) {
    renderizarLista(produtosFiltrados());
    return;
  }
  estado.listenerProdutosAtivo = true;
  showLoading("Buscando produtos...");

  try {
    await iniciarListenerProdutos();

    // Converte a lista antiga (1 por loja) para o formato novo — só roda uma vez
    await migrarListasAntigas();

    // Inicia o listener das listas de reposição (uma única vez por sessão)
    iniciarListenerReposicao();
    iniciarListenerLocais();
    conferirBaixasPendentes(); // sem await: espera a internet em segundo plano

    // Limpa das listas abertas qualquer produto que não existe mais.
    // (Produtos com estoque zerado continuam na lista de propósito.)
    const existentes = new Set(estado.todosProdutos.map(p => p.id));
    for (const l of estado.listas) {
      for (const id of Object.keys(l.produtos || {})) {
        if (existentes.has(id)) continue;
        try {
          await removerItemReposicao(id, l.id);
        } catch (err) {
          console.error("Erro ao sincronizar ajuste da reposição:", err);
        }
      }
    }

    atualizarBannerReposicao();
  } catch (err) {
    estado.listenerProdutosAtivo = false;
    showToast("Erro ao carregar produtos", "❌");
    console.error(err);
  } finally {
    hideLoading();
  }
}

// Liga o listener e resolve quando a primeira leva de produtos chegar.
function iniciarListenerProdutos() {
  return new Promise((resolve, reject) => {
    let primeira = true;
    estado.unsubProdutos = onSnapshot(collection(window.db, "produtos"), (snap) => {
      if (primeira) {
        primeira = false;
        estado.todosProdutos = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        renderizarLista(produtosFiltrados());
        resolve();
        return;
      }
      aplicarMudancasProdutos(snap.docChanges());
    }, (err) => {
      console.error("Erro no listener dos produtos:", err);
      if (primeira) { primeira = false; reject(err); }
      else showToast("Sem conexão com o banco — tentando de novo", "⚠️");
    });
  });
}

// Aplica no estado e na tela só o que mudou.
// Mudou só quantidade/foto de produtos que já estão na tela? Troca só
// aqueles itens. Qualquer outra coisa (produto novo, apagado, nome ou local
// alterado, que podem mexer na busca e nos filtros) redesenha a lista toda.
function aplicarMudancasProdutos(mudancas) {
  if (mudancas.length === 0) return;

  const porId = new Map(estado.todosProdutos.map((p, i) => [p.id, i]));
  let redesenharTudo = false;
  const trocar = [];

  for (const m of mudancas) {
    const novo = { id: m.doc.id, ...m.doc.data() };
    const idx  = porId.get(novo.id);

    if (m.type === "added") {
      if (idx === undefined) {
        estado.todosProdutos.push(novo);
        porId.set(novo.id, estado.todosProdutos.length - 1);
      } else {
        estado.todosProdutos[idx] = novo;
      }
      redesenharTudo = true;
    } else if (m.type === "removed") {
      if (idx !== undefined) estado.todosProdutos.splice(idx, 1);
      porId.clear();
      estado.todosProdutos.forEach((p, i) => porId.set(p.id, i));
      delete estado.cacheImagens[novo.id];
      redesenharTudo = true;
    } else { // modified
      const antigo = idx !== undefined ? estado.todosProdutos[idx] : null;
      if (idx === undefined) {
        estado.todosProdutos.push(novo);
        redesenharTudo = true;
      } else {
        estado.todosProdutos[idx] = novo;
        const mesmaBusca = antigo
          && antigo.nome === novo.nome
          && (antigo.codigoBarras || "") === (novo.codigoBarras || "")
          && String(antigo.estoque || "") === String(novo.estoque || "")
          // nestes filtros, mudar a quantidade pode tirar/pôr o produto da lista
          && estado.filtroEstoque !== "baixo"
          && estado.filtroEstoque !== "conferir";
        if (!mesmaBusca) redesenharTudo = true;
        else trocar.push(novo);
      }
    }
  }

  if (redesenharTudo) {
    renderizarLista(produtosFiltrados());
  } else {
    for (const produto of trocar) {
      const atual = lista.querySelector(`li[data-produto-id="${CSS.escape(produto.id)}"]`);
      if (atual) atual.replaceWith(criarItemProduto(produto));
    }
    atualizarTotais(produtosFiltrados());
  }

  // Locais mostram quantos produtos usam cada um
  const modalLocais = document.getElementById("modalLocais");
  if (modalLocais && modalLocais.classList.contains("ativo")) renderizarGerenciarLocais();

  // A lista de reposição aberta mostra o estoque de cada produto
  const modalRepo = document.getElementById("modalReposicao");
  if (modalRepo && modalRepo.classList.contains("ativo")) renderizarModalReposicao();
  atualizarBannerReposicao();
}

function renderizarLista(produtos) {
  lista.innerHTML = "";

  if (produtos.length === 0) {
    lista.innerHTML = `
      <div class="lista-vazia">
        <div class="lista-vazia-icon">📦</div>
        <p>Nenhum produto encontrado.</p>
      </div>`;
  }

  // Monta tudo fora da tela e insere de uma vez (bem mais rápido)
  const frag = document.createDocumentFragment();
  produtos.forEach(produto => frag.appendChild(criarItemProduto(produto)));
  lista.appendChild(frag);

  atualizarTotais(produtos);
}

// Totais do resumo (produtos, itens e itens por loja) dos produtos mostrados
function atualizarTotais(produtos) {
  let totalItens   = 0;
  const totaisLoja = {};
  LOJAS.forEach(l => { totaisLoja[l.id] = 0; });
  produtos.forEach(produto => {
    const qtdLojas = qtdLojasDe(produto);
    LOJAS.forEach(l => { totaisLoja[l.id] += qtdLojas[l.id] || 0; });
    totalItens += qtdTotal(produto);
  });

  document.getElementById("totalProdutos").textContent = produtos.length;
  document.getElementById("totalItens").textContent    = totalItens;
  LOJAS.forEach(l => {
    const el = document.getElementById(`totalItens_${l.id}`);
    if (el) el.textContent = totaisLoja[l.id];
  });
}

// Cria o <li> de um produto na lista principal
function criarItemProduto(produto) {
    const qtdLojas     = qtdLojasDe(produto);
    const total        = qtdTotal(produto);
    // Quantidade da loja selecionada: é nela que os botões +/− mexem
    const quantidade   = qtdLojas[estado.lojaAtiva] || 0;
    // Usa a miniatura; se o produto ainda não foi migrado, cai na foto antiga.
    const imagem       = produto.thumb || produto.imagem || IMG_SEM_FOTO;
    // Uma "pílula" por loja (a selecionada fica destacada) + o total
    const pilulasLojas = LOJAS.map(l => {
      const q      = qtdLojas[l.id] || 0;
      const baixo  = q <= limiteBaixo(produto);
      const classes = ["qtd-loja"];
      if (l.id === estado.lojaAtiva) classes.push("qtd-loja-ativa");
      if (baixo) classes.push("estoque-baixo");
      const dica = l.id === estado.lojaAtiva
        ? `Quantidade na ${l.nome}${baixo ? " (estoque baixo)" : ""}`
        : `Toque para trocar para a ${l.nome}`;
      return `<button type="button" class="${classes.join(" ")}" data-loja="${l.id}" title="${dica}">${l.nome}: <strong>${baixo ? "⚠️ " : ""}${q}</strong></button>`;
    }).join("");
    const ariaQtd = LOJAS.map(l => `${l.nome} ${qtdLojas[l.id] || 0}`).join(", ") + `, total ${total}`;

    // Texto vindo do banco: sempre escapar antes de ir pro HTML
    const nomeHtml   = escapeHtml(produto.nome);
    const barcodeTag = produto.codigoBarras
      ? `<span class="barcode-tag" title="Código de barras">⬛ ${escapeHtml(produto.codigoBarras)}</span>`
      : "";

    const localTag = nomeEstoque(produto.estoque)
      ? `<span class="estoque-tag estoque-tag-${corEstoque(produto.estoque)}" title="Local no estoque">📍 ${escapeHtml(rotuloEstoque(produto.estoque))}</span>`
      : "";

    const marcado     = estado.reposicao[produto.id] !== undefined;
    const zerado      = !temEmAlgumaLoja(produto);
    const checkAtivo  = marcado ? "ativo" : (zerado ? "bloqueado" : "");
    const liMarcado   = marcado ? "produto-marcado" : "";

    const li = document.createElement("li");
    li.className = `produto-item ${liMarcado}`;
    li.dataset.produtoId = produto.id;
    li.innerHTML = `
      <button class="reposicao-check ${checkAtivo}" title="${zerado && !marcado ? "Zerado nas 3 lojas — não dá pra pôr na lista" : "Adicionar à lista de reposição"}"
              aria-label="Marcar ${nomeHtml} para reposição">
        <span class="reposicao-check-icone">✓</span>
      </button>
      <img src="${escapeHtml(imagem)}" class="img-produto"
           alt="Foto de ${nomeHtml}"
           title="Clique para ampliar"
           loading="lazy" decoding="async"
           onerror="${ONERROR_SEM_FOTO}">
      <div class="produto-info">
        <span class="nome-produto">${nomeHtml}</span>
        <span class="quantidade-produto quantidade-lojas" aria-label="Quantidade: ${ariaQtd}">
          ${pilulasLojas}
          <span class="qtd-total${total < 0 ? " estoque-baixo" : ""}">Total: <strong>${total}</strong></span>
        </span>
        <span class="produto-tags">${barcodeTag}${localTag}</span>
      </div>
      <div class="acoes">
        <button class="btn-acao btn-mais"      title="Adicionar 1 na ${nomeLoja(estado.lojaAtiva)}"        aria-label="Adicionar 1 unidade de ${nomeHtml} na ${nomeLoja(estado.lojaAtiva)}">+</button>
        <button class="btn-acao btn-menos"     title="Remover 1 da ${nomeLoja(estado.lojaAtiva)}"          aria-label="Remover 1 unidade de ${nomeHtml} da ${nomeLoja(estado.lojaAtiva)}">−</button>
        <button class="btn-acao btn-minus-qtd" title="Ajustar quantidade na ${nomeLoja(estado.lojaAtiva)}" aria-label="Ajustar quantidade de ${nomeHtml} na ${nomeLoja(estado.lojaAtiva)}">−/+</button>
        <button class="btn-acao btn-editar"    title="Editar produto"     aria-label="Editar ${nomeHtml}">✏️</button>
        <button class="btn-acao btn-remover"   title="Excluir produto"    aria-label="Excluir ${nomeHtml}">🗑</button>
      </div>
    `;

    li.querySelector(".reposicao-check").addEventListener("click", (e) => {
      e.stopPropagation();
      toggleReposicao(produto.id);
    });
    li.querySelector(".img-produto").addEventListener("click", () => abrirModalFoto(produto.id, imagem));
    // Tocar no nome/quantidade de uma loja troca a loja selecionada
    li.querySelectorAll(".qtd-loja").forEach(pill => {
      pill.addEventListener("click", (e) => {
        e.stopPropagation();
        trocarLoja(pill.dataset.loja);
      });
    });
    li.querySelector(".btn-mais").addEventListener("click", () => aumentar(produto));
    li.querySelector(".btn-menos").addEventListener("click", () => diminuir(produto));
    li.querySelector(".btn-minus-qtd").addEventListener("click", () =>
      abrirModalRemoverQtd(produto)
    );
    li.querySelector(".btn-editar").addEventListener("click", () =>
      abrirModalEditar(produto)
    );
    li.querySelector(".btn-remover").addEventListener("click", () =>
      confirmarRemover(produto.id, produto.nome)
    );

    return li;
}

window.mostrarProdutos = mostrarProdutos;





// Aplica os dois filtros (busca + local de estoque) sobre a lista completa.
// Com busca: os que batem exatamente vêm primeiro, os com errinho depois.
function produtosFiltrados() {
  const termo  = estado.termoBusca;
  const filtro = estado.filtroEstoque;
  // Código lido: vale o código, não a busca tolerante
  const lido   = estado.codigoLido;
  const palavrasBusca = termo && !lido ? termo.split(" ").filter(Boolean) : [];
  const pontos = new Map();

  const base = lido ? produtosDoCodigo(estado.todosProdutos, lido) : estado.todosProdutos;
  const resultado = base.filter(p => {
    // Filtro por local de estoque
    if (filtro === "sem") {
      if (nomeEstoque(p.estoque)) return false;
    } else if (filtro === "baixo") {
      // Acabando na loja selecionada: ainda tem, mas está no limite ou abaixo.
      // (Zerados ficam de fora — senão uma loja quase vazia mostraria tudo.)
      const q = qtdNaLoja(p, estado.lojaAtiva);
      if (q <= 0 || q > limiteBaixo(p)) return false;
    } else if (filtro === "conferir") {
      // Negativo em qualquer loja, não só na selecionada
      if (!precisaConferir(p)) return false;
    } else if (filtro) {
      if (String(p.estoque || "") !== filtro) return false;
    }

    // Filtro por termo de busca (nome ou código de barras)
    if (palavrasBusca.length) {
      const pt = pontuarBusca(p, palavrasBusca);
      if (!pt) return false;
      pontos.set(p, pt);
    }

    return true;
  });

  if (palavrasBusca.length) {
    resultado.sort((a, b) => pontos.get(b) - pontos.get(a)); // sort estável
  }
  return resultado;
}

window.filtrarProdutos = function () {
  const campo = document.getElementById("campoBusca");
  estado.termoBusca = normalizarBusca(campo.value);
  if (campo.value.trim() !== estado.codigoLido) estado.codigoLido = ""; // a pessoa digitou outra coisa
  atualizarBotaoLimparBusca();
  renderizarLista(produtosFiltrados());
};

// Mostra o produto de um código lido e diz se achou algum
function buscarCodigoLido(codigo) {
  estado.codigoLido = codigo;
  document.getElementById("campoBusca").value = codigo;
  window.filtrarProdutos();
  return produtosDoCodigo(estado.todosProdutos, codigo).length > 0;
}

// Mostra o ✕ só quando há algo escrito
function atualizarBotaoLimparBusca() {
  const campo = document.getElementById("campoBusca");
  const btn   = document.getElementById("btnLimparBusca");
  if (btn) btn.style.display = campo.value ? "flex" : "none";
}

// Esvazia a caixa de busca (sem redesenhar a lista)
function esvaziarCampoBusca() {
  document.getElementById("campoBusca").value = "";
  estado.termoBusca = "";
  estado.codigoLido = "";
  atualizarBotaoLimparBusca();
}

// ✕ da caixa de busca: limpa e volta a lista completa
function limparBusca() {
  esvaziarCampoBusca();
  renderizarLista(produtosFiltrados());
  document.getElementById("campoBusca").focus();
}


// Troca o filtro de local ativo e re-renderiza
function aplicarFiltroEstoque(valor) {
  estado.filtroEstoque = valor;

  document.querySelectorAll(".chip-estoque").forEach(chip => {
    chip.classList.toggle("ativo", chip.dataset.estoque === valor);
  });

  renderizarLista(produtosFiltrados());
}

// ── Renderização dinâmica dos locais ─────────────────────────────

// Botões de filtro por local (Todos + cada local + Sem local)
function renderizarFiltrosEstoque() {
  const cont = document.getElementById("filtrosEstoque");
  if (!cont) return;

  const codigos = codigosEstoqueOrdenados();

  // Se o filtro ativo apontava para um local que não existe mais, volta pra "Todos"
  if (estado.filtroEstoque && estado.filtroEstoque !== "sem" && estado.filtroEstoque !== "baixo"
      && estado.filtroEstoque !== "conferir" && !codigos.includes(estado.filtroEstoque)) {
    estado.filtroEstoque = "";
  }

  let html = `<button class="chip-estoque${estado.filtroEstoque === "" ? " ativo" : ""}" data-estoque="">Todos</button>`;

  codigos.forEach(cod => {
    const ativo = estado.filtroEstoque === cod ? " ativo" : "";
    html += `<button class="chip-estoque${ativo}" data-estoque="${escapeHtml(cod)}">${escapeHtml(cod)} · ${escapeHtml(ESTOQUES[cod])}</button>`;
  });

  html += `<button class="chip-estoque${estado.filtroEstoque === "sem" ? " ativo" : ""}" data-estoque="sem">Sem local</button>`;
  html += `<button class="chip-estoque chip-baixo${estado.filtroEstoque === "baixo" ? " ativo" : ""}" data-estoque="baixo" title="Ainda tem na loja selecionada, mas está acabando (zerados ficam de fora)">⚠️ Acabando</button>`;
  html += `<button class="chip-estoque chip-baixo${estado.filtroEstoque === "conferir" ? " ativo" : ""}" data-estoque="conferir" title="Quantidade negativa em alguma loja: conte na prateleira e corrija na edição">🔴 Conferir</button>`;
  html += `<button class="chip-estoque chip-gerenciar" id="btnGerenciarLocais" title="Adicionar ou editar locais">⚙️ Locais</button>`;

  cont.innerHTML = html;

  // Religa os eventos (o innerHTML apagou os antigos)
  cont.querySelectorAll(".chip-estoque:not(.chip-gerenciar)").forEach(chip => {
    chip.addEventListener("click", () => aplicarFiltroEstoque(chip.dataset.estoque));
  });
  const btnGer = document.getElementById("btnGerenciarLocais");
  if (btnGer) btnGer.addEventListener("click", abrirModalLocais);
}

// Opções dos <select> de local (formulário de novo produto e modal de editar)
function renderizarSelectsEstoque() {
  const codigos = codigosEstoqueOrdenados();

  const configs = [
    { id: "estoqueProduto",    placeholder: "📍 Local no estoque (opcional)" },
    { id: "inputEditarEstoque", placeholder: "📍 Sem local definido" }
  ];

  configs.forEach(({ id, placeholder }) => {
    const sel = document.getElementById(id);
    if (!sel) return;

    const valorAtual = sel.value; // preserva a seleção durante o redesenho

    let html = `<option value="">${placeholder}</option>`;
    codigos.forEach(cod => {
      html += `<option value="${escapeHtml(cod)}">${escapeHtml(cod)} · ${escapeHtml(ESTOQUES[cod])}</option>`;
    });
    sel.innerHTML = html;

    // Restaura a seleção se o local ainda existir
    sel.value = codigos.includes(valorAtual) ? valorAtual : "";
  });
}

// ── Modal: Gerenciar locais ──────────────────────────────────────
function abrirModalLocais() {
  renderizarGerenciarLocais();
  const input = document.getElementById("inputNovoLocal");
  if (input) input.value = "";
  abrirModal("modalLocais");
}

function renderizarGerenciarLocais() {
  const cont = document.getElementById("listaLocais");
  if (!cont) return;

  const codigos = codigosEstoqueOrdenados();
  cont.innerHTML = "";

  if (codigos.length === 0) {
    cont.innerHTML = `<p class="locais-vazio">Nenhum local cadastrado ainda. Crie o primeiro abaixo. 👇</p>`;
  }

  codigos.forEach(cod => {
    const usados = contarProdutosNoLocal(cod);
    const linha = document.createElement("div");
    linha.className = "item-local";
    linha.innerHTML = `
      <span class="item-local-num estoque-tag estoque-tag-${corEstoque(cod)}">${cod}</span>
      <input type="text" class="item-local-nome" value="${escapeHtml(ESTOQUES[cod])}"
             aria-label="Nome do local ${cod}">
      <span class="item-local-uso" title="Produtos guardados aqui">${usados}</span>
      <button class="item-local-btn item-local-salvar" title="Salvar nome">✓</button>
      <button class="item-local-btn item-local-excluir" title="Excluir local">🗑</button>
    `;

    const input = linha.querySelector(".item-local-nome");

    linha.querySelector(".item-local-salvar").addEventListener("click", async () => {
      await renomearLocalEstoque(cod, input.value);
    });

    input.addEventListener("keydown", async (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        await renomearLocalEstoque(cod, input.value);
        input.blur();
      }
    });

    linha.querySelector(".item-local-excluir").addEventListener("click", async () => {
      await excluirLocalEstoque(cod);
    });

    cont.appendChild(linha);
  });

  // Dica do próximo número
  const dica = document.getElementById("proximoNumeroLocal");
  if (dica) dica.textContent = proximoNumeroEstoque();
}

async function criarLocalPeloModal() {
  const input = document.getElementById("inputNovoLocal");
  if (!input) return;

  const btn = document.getElementById("btnCriarLocal");
  btn.disabled = true;

  const ok = await adicionarLocalEstoque(input.value);
  if (ok) input.value = "";

  btn.disabled = false;
  input.focus();
}

window.adicionarProduto = async function () {
  const nome         = document.getElementById("nomeProduto").value.trim();
  // Quantidade inicial de cada loja (campo vazio = 0)
  const qtdInicial = {};
  let qtdInvalida  = false;
  document.querySelectorAll(".input-qtd-nova").forEach(inp => {
    const v = inp.value.trim() === "" ? 0 : parseInt(inp.value, 10);
    if (isNaN(v) || v < 0) qtdInvalida = true;
    qtdInicial[inp.dataset.loja] = isNaN(v) ? 0 : v;
  });
  const quantidade = Object.values(qtdInicial).reduce((a, b) => a + b, 0);
  const codigoBarras = document.getElementById("codigoBarrasProduto").value.trim();
  const estoqueLocal = document.getElementById("estoqueProduto").value;
  const btn          = document.getElementById("btnAdicionar");
  const spinner      = document.getElementById("btnSpinner");
  const btnText      = document.getElementById("btnText");

  if (!nome || qtdInvalida || quantidade < 1) {
    showToast("Preencha o nome e a quantidade de pelo menos uma loja", "⚠️");
    return;
  }

  if (estado.imagemCarregando) {
    showToast("Aguarde a imagem terminar de carregar", "⏳");
    return;
  }

  const duplicado = estado.todosProdutos.find(
    p => p.nome.toLowerCase() === nome.toLowerCase()
  );
  if (duplicado) {
    showToast(`"${nome}" já existe no estoque`, "⚠️");
    return;
  }

  // O mesmo código de barras pode ser usado em mais de um produto.
  // Só guardamos o nome do outro produto para avisar depois de salvar.
  const dupCodigo = codigoBarras
    ? estado.todosProdutos.find(p => p.codigoBarras && p.codigoBarras === codigoBarras)
    : null;

  btn.disabled = true;
  spinner.classList.add("ativo");
  btnText.textContent = "Adicionando...";

  try {
    // O documento do produto guarda só a miniatura (leve, usada na lista).
    const ref = doc(collection(window.db, "produtos"));
    const batchNovo = writeBatch(window.db);
    batchNovo.set(ref, {
      nome,
      ...camposQuantidade(qtdInicial),
      thumb: estado.imagemThumb || "",
      codigoBarras: codigoBarras || "",
      estoque: estoqueLocal || ""
    });
    registrarMovimento(batchNovo, "criacao", itensDeQtds(ref.id, nome, qtdInicial));
    let situacao = await esperarGravacao(batchNovo.commit(),
      { aoRecusar: avisarRecusa(`o cadastro de "${nome}"`) });

    // A foto em tamanho grande vai pra coleção separada, com o mesmo id.
    // Se falhar, o produto continua cadastrado — só fica sem a foto ampliada.
    if (estado.imagemFull) {
      try {
        const foto = await esperarGravacao(setDoc(doc(window.db, IMAGENS_COLLECTION, ref.id), {
          imagem: estado.imagemFull,
          atualizadoEm: serverTimestamp()
        }), {
          // o produto já ficou pendente: não espera outra vez
          ms: situacao === "pendente" ? 0 : 4000,
          aoRecusar: avisarRecusa(`a foto grande de "${nome}"`)
        });
        if (foto === "pendente") situacao = "pendente";
      } catch (e) {
        console.error("Erro ao salvar a foto ampliada:", e);
        showToast("Produto salvo, mas a foto grande falhou", "⚠️");
      }
    }

    document.getElementById("nomeProduto").value         = "";
    document.querySelectorAll(".input-qtd-nova").forEach(inp => { inp.value = ""; });
    document.getElementById("codigoBarrasProduto").value = "";
    document.getElementById("estoqueProduto").value      = "";
    pararScannerGenerico(estado.scannerAdd, "scannerAreaAdd", "btnScanAdd");
    resetUpload();
    if (situacao === "pendente") {
      showToast(AVISO_PENDENTE, "📴");
    } else if (dupCodigo) {
      showToast(`"${nome}" adicionado (mesmo código de "${dupCodigo.nome}")`, "ℹ️");
    } else {
      showToast(`"${nome}" adicionado ao estoque!`);
    }
  } catch (err) {
    showToast("Erro ao adicionar produto", "❌");
    console.error(err);
  } finally {
    btn.disabled = false;
    spinner.classList.remove("ativo");
    btnText.textContent = "Adicionar Produto";
  }
};

// ── Quantidade (sempre na loja selecionada) ──────────────────────
// Monta a gravação e devolve a promessa do servidor (quem chama decide esperar)
function alterarQtdLoja(produto, lojaId, delta, tipo = "ajuste") {
  const batch = writeBatch(window.db);
  batch.update(doc(window.db, "produtos", produto.id), camposDeltaQtd(produto, lojaId, delta));
  registrarMovimento(batch, tipo, [{ produtoId: produto.id, nome: produto.nome, loja: lojaId, delta }]);
  return batch.commit();
}

// +/− não esperam o servidor: o listener mostra a mudança na hora
// e o Firestore envia a gravação em segundo plano (inclusive offline).
async function aumentar(produto) {
  const loja = estado.lojaAtiva;
  try {
    await alterarQtdLoja(produto, loja, +1, "mais");
  } catch (err) {
    showToast("Erro ao atualizar", "❌");
    console.error(err);
  }
}

async function diminuir(produto) {
  const loja = estado.lojaAtiva;
  const atual = qtdNaLoja(produto, loja);
  if (atual <= 0) { showToast(`Quantidade na ${nomeLoja(loja)} ${atual < 0 ? `está negativa (${atual}): conte e corrija` : "já é zero"}`, "⚠️"); return; }
  try {
    await alterarQtdLoja(produto, loja, -1, "menos");
  } catch (err) {
    showToast("Erro ao atualizar", "❌");
    console.error(err);
  }
}

function abrirModalRemoverQtd(produto) {
  const loja = estado.lojaAtiva;
  const qtd  = qtdNaLoja(produto, loja);
  estado.produtoAtual = { id: produto.id, nome: produto.nome, qtd, loja, produto };
  document.getElementById("modalRemoverAtual").textContent = qtd;
  atualizarBotoesLoja(); // atualiza o nome da loja no texto do modal
  document.getElementById("inputRemoverQtd").value = "";

  // Lojas de destino da transferência (todas menos a atual), com o estoque de cada uma
  const qtds = qtdLojasDe(produto);
  document.getElementById("selectTransferirPara").innerHTML = LOJAS
    .filter(l => l.id !== loja)
    .map(l => `<option value="${escapeHtml(l.id)}">Para ${escapeHtml(l.nome)} (tem ${qtds[l.id] || 0})</option>`)
    .join("");
  abrirModal("modalRemoverQtd");
}

window.fecharModalRemoverQtd = function () {
  fecharModal("modalRemoverQtd");
};

async function confirmarAjusteQtd(tipo) {
  // Já tem um ajuste esperando o servidor: Enter ou o outro botão não repetem
  if (document.getElementById("btnAjusteAdd").disabled || document.getElementById("btnAjusteRem").disabled) return;

  const qtd = parseInt(document.getElementById("inputRemoverQtd").value);

  if (isNaN(qtd) || qtd < 1) {
    showToast("Digite uma quantidade válida", "⚠️");
    return;
  }

  if (tipo === "rem" && qtd > estado.produtoAtual.qtd) {
    showToast(`Estoque na ${nomeLoja(estado.produtoAtual.loja)} é só ${estado.produtoAtual.qtd}`, "⚠️");
    return;
  }

  const isAdd   = tipo === "add";
  const btnEl   = document.getElementById(isAdd ? "btnAjusteAdd" : "btnAjusteRem");
  const spinner = document.getElementById(isAdd ? "spinnerAjusteAdd" : "spinnerAjusteRem");
  const texto   = document.getElementById(isAdd ? "textoAjusteAdd" : "textoAjusteRem");

  btnEl.disabled = true;
  spinner.classList.add("ativo");
  texto.textContent = isAdd ? "Adicionando..." : "Removendo...";

  const { produto, nome, loja } = estado.produtoAtual;
  try {
    const situacao = await esperarGravacao(
      alterarQtdLoja(produto, loja, isAdd ? qtd : -qtd, "ajuste"),
      { aoRecusar: avisarRecusa(`o ajuste de ${isAdd ? "+" : "−"}${qtd} em "${nome}" (${nomeLoja(loja)})`) }
    );
    fecharModal("modalRemoverQtd");
    if (situacao === "pendente") showToast(AVISO_PENDENTE, "📴");
    else showToast(
      isAdd
        ? `+${qtd} em "${nome}" (${nomeLoja(loja)})`
        : `−${qtd} de "${nome}" (${nomeLoja(loja)})`
    );
  } catch (err) {
    showToast("Erro ao atualizar", "❌");
    console.error(err);
  } finally {
    btnEl.disabled = false;
    spinner.classList.remove("ativo");
    texto.textContent = isAdd ? "➕ Adicionar" : "➖ Remover";
  }
}

// ── Transferir entre lojas ───────────────────────────────────────
// Tira N da loja atual e põe na loja escolhida, numa gravação só:
// ou as duas lojas mudam, ou nenhuma. O total do produto não muda.
async function transferirEntreLojas() {
  const qtd    = parseInt(document.getElementById("inputRemoverQtd").value, 10);
  const de     = estado.produtoAtual.loja;
  const para   = document.getElementById("selectTransferirPara").value;
  const prod   = estado.produtoAtual.produto;

  if (isNaN(qtd) || qtd < 1) { showToast("Digite a quantidade a transferir", "⚠️"); return; }
  if (!para || para === de)   { showToast("Escolha a loja de destino", "⚠️"); return; }
  if (qtd > estado.produtoAtual.qtd) {
    showToast(`A ${nomeLoja(de)} só tem ${estado.produtoAtual.qtd}`, "⚠️");
    return;
  }

  const btn     = document.getElementById("btnTransferir");
  if (btn.disabled) return;
  const spinner = document.getElementById("spinnerTransferir");
  const texto   = document.getElementById("textoTransferir");
  btn.disabled = true;
  spinner.classList.add("ativo");
  texto.textContent = "Transferindo...";

  try {
    const batch = writeBatch(window.db);
    let campos;
    if (prod.qtdLojas && typeof prod.qtdLojas === "object") {
      campos = {
        [`qtdLojas.${de}`]:   increment(-qtd),
        [`qtdLojas.${para}`]: increment(qtd)
      };
    } else {
      // Produto do formato antigo: grava tudo de uma vez (e já converte)
      const novo = qtdLojasDe(prod);
      novo[de]   = (novo[de] || 0) - qtd;
      novo[para] = (novo[para] || 0) + qtd;
      campos = camposQuantidade(novo);
    }
    batch.update(doc(window.db, "produtos", prod.id), campos);
    registrarMovimento(batch, "transferencia", [
      { produtoId: prod.id, nome: prod.nome, loja: de,   delta: -qtd },
      { produtoId: prod.id, nome: prod.nome, loja: para, delta:  qtd }
    ], { de, para });
    const situacao = await esperarGravacao(batch.commit(), {
      aoRecusar: avisarRecusa(`a transferência de ${qtd} "${prod.nome}" de ${nomeLoja(de)} para ${nomeLoja(para)}`)
    });

    fecharModal("modalRemoverQtd");
    if (situacao === "pendente") showToast(AVISO_PENDENTE, "📴");
    else showToast(`${qtd} de "${prod.nome}": ${nomeLoja(de)} → ${nomeLoja(para)}`, "🔁");
  } catch (err) {
    showToast("Erro ao transferir", "❌");
    console.error(err);
  } finally {
    btn.disabled = false;
    spinner.classList.remove("ativo");
    texto.textContent = "Transferir";
  }
}

// ── Editar produto ────────────────────────────────────────────────
function abrirModalEditar(produto) {
  estado.editarId = produto.id;
  document.getElementById("inputEditarNome").value    = produto.nome;
  document.getElementById("inputEditarBarcode").value = produto.codigoBarras || "";
  document.getElementById("inputEditarEstoque").value = produto.estoque || "";
  document.getElementById("inputAlertaMinimo").value  =
    Number.isFinite(produto.alertaMinimo) ? produto.alertaMinimo : "";

  // Quantidade de cada loja
  const qtdLojas = qtdLojasDe(produto);
  estado.editarQtdOriginal = qtdLojas; // pra saber se o usuário mexeu nelas
  document.querySelectorAll(".input-qtd-editar").forEach(inp => {
    inp.value = qtdLojas[inp.dataset.loja] ?? 0;
  });

  // Foto atual (miniatura) — pode ser trocada ou removida
  estado.editarFoto = { thumb: "", full: "", alterada: false, remover: false, carregando: false };
  document.getElementById("inputEditarFoto").value = "";
  mostrarFotoEditar(produto.thumb || produto.imagem || "", "");

  pararScannerGenerico(estado.scannerEditar, "scannerAreaEditar", "btnScanEditar");
  abrirModal("modalEditar");
  setTimeout(() => document.getElementById("inputEditarNome").focus(), 100);
}

// Mostra a foto no quadrado do modal de editar ("" = sem foto)
function mostrarFotoEditar(src, status) {
  const box    = document.getElementById("editarFotoThumb");
  const input  = document.getElementById("inputEditarFoto");
  const btnRem = document.getElementById("btnRemoverFoto");

  // Remove a imagem/placeholder anterior, mantendo o <input type=file>
  box.querySelectorAll("img, .editar-foto-vazia").forEach(el => el.remove());

  if (src) {
    const img = document.createElement("img");
    img.src = src;
    img.alt = "Foto do produto";
    box.insertBefore(img, input);
  } else {
    const vazio = document.createElement("span");
    vazio.className = "editar-foto-vazia";
    vazio.innerHTML = "🖼️<br>Sem foto";
    box.insertBefore(vazio, input);
  }

  btnRem.style.display = src ? "" : "none";
  document.getElementById("editarFotoStatus").textContent = status || "";
}

async function escolherFotoEditar(e) {
  const file = e.target.files[0];
  if (!file) return;

  estado.editarFoto.carregando = true;
  document.getElementById("editarFotoStatus").textContent = "Processando...";
  try {
    const { thumb, full } = await comprimirImagem(file);
    estado.editarFoto = { thumb, full, alterada: true, remover: false, carregando: false };
    mostrarFotoEditar(thumb, "Nova foto — clique em Salvar");
  } catch (err) {
    estado.editarFoto.carregando = false;
    document.getElementById("editarFotoStatus").textContent = "";
    showToast("Erro ao processar imagem", "❌");
    console.error(err);
  }
}

function removerFotoEditar() {
  estado.editarFoto = { thumb: "", full: "", alterada: false, remover: true, carregando: false };
  document.getElementById("inputEditarFoto").value = "";
  mostrarFotoEditar("", "Foto será removida ao salvar");
}

window.fecharModalEditar = function () {
  pararScannerGenerico(estado.scannerEditar, "scannerAreaEditar", "btnScanEditar");
  fecharModal("modalEditar");
};

window.salvarEdicao = async function () {
  const novoNome    = document.getElementById("inputEditarNome").value.trim();
  const novoBarcode = document.getElementById("inputEditarBarcode").value.trim();
  const novoEstoque = document.getElementById("inputEditarEstoque").value;

  if (!novoNome) { showToast("Digite um nome válido", "⚠️"); return; }

  // Igual ao cadastro: não deixa dois produtos com o mesmo nome.
  // (Só olha se o nome mudou: repetido antigo continua podendo ser editado.)
  const outros  = estado.todosProdutos.filter(p => p.id !== estado.editarId);
  const editado = estado.todosProdutos.find(p => p.id === estado.editarId);
  const mudouNome = !editado || editado.nome.toLowerCase() !== novoNome.toLowerCase();
  if (mudouNome && outros.some(p => p.nome.toLowerCase() === novoNome.toLowerCase())) {
    showToast(`"${novoNome}" já existe no estoque`, "⚠️");
    return;
  }
  // Código repetido pode: só avisa depois de salvar
  const dupCodigo = novoBarcode ? outros.find(p => p.codigoBarras === novoBarcode) : null;

  if (estado.editarFoto.carregando) {
    showToast("Aguarde a imagem terminar de carregar", "⏳");
    return;
  }

  const novasQtds = {};
  let qtdInvalida = false;
  document.querySelectorAll(".input-qtd-editar").forEach(inp => {
    const v = inp.value.trim() === "" ? 0 : parseInt(inp.value, 10);
    if (isNaN(v) || !qtdEditadaValida(v, (estado.editarQtdOriginal || {})[inp.dataset.loja])) qtdInvalida = true;
    novasQtds[inp.dataset.loja] = isNaN(v) ? 0 : v;
  });
  if (qtdInvalida) { showToast("Quantidade inválida", "⚠️"); return; }

  const alertaTxt = document.getElementById("inputAlertaMinimo").value.trim();
  const alerta    = alertaTxt === "" ? null : parseInt(alertaTxt, 10);
  if (alerta !== null && (isNaN(alerta) || alerta < 0 || alerta > 999)) {
    showToast("Aviso de estoque baixo: use um número de 0 a 999", "⚠️");
    return;
  }

  const btn     = document.querySelector("#modalEditar .btn-modal-confirm");
  if (btn.disabled) return; // Enter de novo não grava a diferença duas vezes
  const spinner = document.getElementById("spinnerEditar");
  const texto   = document.getElementById("textoSalvar");

  btn.disabled = true;
  spinner.classList.add("ativo");
  texto.textContent = "Salvando...";

  pararScannerGenerico(estado.scannerEditar, "scannerAreaEditar", "btnScanEditar");

  const id   = estado.editarId;
  const foto = estado.editarFoto;

  try {
    const dados = {
      nome: novoNome,
      codigoBarras: novoBarcode,
      estoque: novoEstoque || "",
      // vazio = usa o padrão do app
      alertaMinimo: alerta === null ? deleteField() : alerta
    };
    // Só mexe nas quantidades que o usuário mudou no modal, e pela diferença.
    // Assim, editar não desfaz +/− feitos em outro aparelho.
    const original = estado.editarQtdOriginal || {};
    const mudouQtd = LOJAS.some(l => (novasQtds[l.id] || 0) !== (original[l.id] || 0));
    if (mudouQtd) {
      const produto = estado.todosProdutos.find(p => p.id === id);
      Object.assign(dados, camposEdicaoQtd(produto, original, novasQtds));
    }
    const itensMov = mudouQtd
      ? LOJAS.map(l => ({ produtoId: id, nome: novoNome, loja: l.id,
                          delta: (novasQtds[l.id] || 0) - (original[l.id] || 0) }))
      : [];
    if (foto.alterada || foto.remover) {
      dados.thumb  = foto.alterada ? foto.thumb : "";
      dados.imagem = deleteField(); // apaga a foto do formato antigo, se ainda existir
    }
    const batchEdit = writeBatch(window.db);
    batchEdit.update(doc(window.db, "produtos", id), dados);
    registrarMovimento(batchEdit, "edicao", itensMov);
    let situacao = await esperarGravacao(batchEdit.commit(),
      { aoRecusar: avisarRecusa(`a edição de "${novoNome}"`) });
    // se o produto já ficou pendente, a foto não espera outra vez
    const prazoFoto = situacao === "pendente" ? 0 : 4000;

    // Foto grande na coleção separada (mesmo id do produto)
    if (foto.alterada) {
      try {
        estado.cacheImagens[id] = foto.full;
        const envio = await esperarGravacao(setDoc(doc(window.db, IMAGENS_COLLECTION, id), {
          imagem: foto.full,
          atualizadoEm: serverTimestamp()
        }), {
          ms: prazoFoto,
          aoRecusar: (err) => {
            delete estado.cacheImagens[id];
            avisarRecusa(`a foto grande de "${novoNome}"`)(err);
          }
        });
        if (envio === "pendente") situacao = "pendente";
      } catch (e) {
        delete estado.cacheImagens[id];
        console.error("Erro ao salvar a foto ampliada:", e);
        showToast("Produto salvo, mas a foto grande falhou", "⚠️");
      }
    } else if (foto.remover) {
      try {
        const envio = await esperarGravacao(deleteDoc(doc(window.db, IMAGENS_COLLECTION, id)),
          { ms: prazoFoto, aoRecusar: avisarRecusa(`a remoção da foto grande de "${novoNome}"`) });
        if (envio === "pendente") situacao = "pendente";
      } catch (e) {
        console.error("Erro ao apagar a foto ampliada:", e);
      }
      delete estado.cacheImagens[id];
    }

    fecharModal("modalEditar");
    if (situacao === "pendente") showToast(AVISO_PENDENTE, "📴");
    else if (dupCodigo) showToast(`"${novoNome}" atualizado (mesmo código de "${dupCodigo.nome}")`, "ℹ️");
    else showToast(`"${novoNome}" atualizado!`);
  } catch (err) {
    showToast("Erro ao salvar", "❌");
    console.error(err);
  } finally {
    btn.disabled = false;
    spinner.classList.remove("ativo");
    texto.textContent = "Salvar";
  }
};

document.getElementById("inputEditarNome").addEventListener("keydown", (e) => {
  if (e.key === "Enter") window.salvarEdicao();
});
document.getElementById("inputEditarBarcode").addEventListener("keydown", (e) => {
  if (e.key === "Enter") window.salvarEdicao();
});

// ── Modal Foto ────────────────────────────────────────────────────
// Mostra a miniatura na hora (resposta instantânea) e, em paralelo, busca a
// foto em tamanho grande na coleção separada, trocando quando ela chegar.
async function abrirModalFoto(produtoId, thumbSrc) {
  if (!thumbSrc || thumbSrc === IMG_SEM_FOTO) return;

  const img = document.getElementById("modalFotoImg");
  img.src = thumbSrc;          // aparece imediatamente, mesmo que borrada
  abrirModal("modalFoto");

  if (!produtoId) return;

  // Já baixamos essa foto antes nesta sessão?
  if (estado.cacheImagens[produtoId]) {
    img.src = estado.cacheImagens[produtoId];
    return;
  }

  try {
    const snap = await getDoc(doc(window.db, IMAGENS_COLLECTION, produtoId));
    if (snap.exists() && snap.data().imagem) {
      const grande = snap.data().imagem;
      estado.cacheImagens[produtoId] = grande;

      // Só troca se o modal ainda estiver mostrando esta mesma foto
      // (o usuário pode ter fechado e aberto outra enquanto carregava).
      const modal = document.getElementById("modalFoto");
      if (modal && modal.classList.contains("ativo")) {
        img.src = grande;
      }
    }
  } catch (err) {
    // Sem foto grande disponível — a miniatura continua na tela.
    console.error("Erro ao carregar foto ampliada:", err);
  }
}

window.fecharModalFoto = function () {
  fecharModal("modalFoto");
};

// ── Remover produto ───────────────────────────────────────────────
function confirmarRemover(id, nome) {
  const produto = estado.todosProdutos.find(p => p.id === id);
  if (confirm(perguntaExcluir(produto, nome))) remover(id, nome);
}

async function remover(id, nome) {
  showLoading("Removendo produto...");
  try {
    const produto = estado.todosProdutos.find(p => p.id === id);
    const batchDel = writeBatch(window.db);
    batchDel.delete(doc(window.db, "produtos", id));
    if (produto) registrarMovimento(batchDel, "exclusao", itensDeQtds(id, nome, qtdLojasDe(produto), -1));
    const situacao = await esperarGravacao(batchDel.commit(),
      { aoRecusar: avisarRecusa(`a exclusão de "${nome}"`) });

    // Sem await: sem internet estas gravações também ficam pendentes
    limparRestosDoProduto(id);

    // Atualiza o estado local da loja ativa
    if (estado.reposicao[id] !== undefined) {
      delete estado.reposicao[id];
      estado.ordemReposicao = estado.ordemReposicao.filter(x => x !== id);
    }

    if (situacao === "pendente") showToast(AVISO_PENDENTE, "📴");
    else showToast(`"${nome}" removido`, "🗑️");
    hideLoading();
  } catch (err) {
    showToast("Erro ao remover", "❌");
    hideLoading();
  }
}

// Depois de excluir um produto: apaga a foto grande (senão fica lixo no banco)
// e tira o produto de TODAS as listas abertas, de todas as lojas
// (senão ficaria um item fantasma em outra lista)
async function limparRestosDoProduto(id) {
  delete estado.cacheImagens[id];
  deleteDoc(doc(window.db, IMAGENS_COLLECTION, id))
    .catch(e => console.error("Erro ao apagar a foto ampliada:", e));
  try {
    const listasSnap = await getDocs(collection(window.db, LISTAS_COLLECTION));
    for (const d of listasSnap.docs) {
      const prods = d.data().produtos || {};
      if (prods[id] === undefined) continue;
      removerItemReposicao(id, d.id)
        .catch(e => console.error(`Erro ao limpar produto da lista ${d.id}:`, e));
    }
  } catch (e) { console.error("Erro ao buscar listas de reposição:", e); }
}

// ── Modal de Reposição ────────────────────────────────────────────
function abrirModalReposicao() {
  if (!listaAtiva()) {
    showToast("Nenhuma lista aberta nesta loja", "⚠️");
    return;
  }
  // Toda vez que abre, a loja de onde descontar volta para a padrão (Orion TH)
  estado.lojaBaixa = LOJA_BAIXA_PADRAO;
  renderizarSeletorDescontarDe();
  renderizarModalReposicao();
  abrirModal("modalReposicao");
}

// Loja de onde sai o estoque ao finalizar a lista (vale para a lista toda)
function lojaDaBaixa() {
  return LOJAS.some(l => l.id === estado.lojaBaixa) ? estado.lojaBaixa : LOJA_BAIXA_PADRAO;
}

function renderizarSeletorDescontarDe() {
  const sel = document.getElementById("selectDescontarDe");
  if (!sel) return;
  sel.innerHTML = LOJAS.map(l =>
    `<option value="${escapeHtml(l.id)}"${l.id === lojaDaBaixa() ? " selected" : ""}>${escapeHtml(l.nome)}${l.id === LOJA_BAIXA_PADRAO ? " (padrão)" : ""}</option>`
  ).join("");
}

function renderizarModalReposicao() {
  const container = document.getElementById("listaReposicao");
  const info      = document.getElementById("reposicaoInfo");
  const total     = totalProdutosReposicao();

  const totalTxt = total === 1
    ? "1 produto para buscar no depósito"
    : `${total} produtos para buscar no depósito`;
  info.innerHTML = `<span class="reposicao-loja-badge">🏬 ${nomeLoja(estado.lojaAtiva)}</span> ${totalTxt}`;
  document.getElementById("tituloListaModal").textContent = nomeListaAtiva();

  container.innerHTML = "";

  if (total === 0) {
    container.innerHTML = `
      <div class="lista-vazia">
        <div class="lista-vazia-icon">📝</div>
        <p>Lista vazia. Marque produtos na lista do estoque para adicioná-los aqui.</p>
      </div>`;
    return;
  }

  // Segue a ordem em que os produtos foram selecionados
  const itens = idsReposicaoOrdenados()
    .map(id => estado.todosProdutos.find(p => p.id === id))
    .filter(p => p);

  itens.forEach((produto, index) => {
    const aLevar     = estado.reposicao[produto.id];
    const imagem     = produto.thumb || produto.imagem || IMG_SEM_FOTO;
    const nomeHtml   = escapeHtml(produto.nome);
    const barcode    = produto.codigoBarras ? `⬛ ${escapeHtml(produto.codigoBarras)}` : "(sem código)";
    // Estoque de cada loja (a loja da lista fica destacada)
    const qtdLojas   = qtdLojasDe(produto);
    const pilulas    = LOJAS.map(l => {
      const q = qtdLojas[l.id] || 0;
      const classes = ["qtd-loja-lista"];
      if (l.id === lojaDaBaixa()) classes.push("qtd-loja-ativa");
      if (q <= limiteBaixo(produto)) classes.push("estoque-baixo");
      return `<span class="${classes.join(" ")}">${l.nome}: <strong>${q}</strong></span>`;
    }).join("");
    // A loja escolhida para descontar não tem o bastante: avisa
    const naBaixa    = qtdNaLoja(produto, lojaDaBaixa());
    let avisoOutra   = "";
    if (naBaixa < aLevar) {
      const outras = outrasLojasComEstoque(produto, lojaDaBaixa());
      avisoOutra = `<span class="tem-em-outra">⚠️ A ${escapeHtml(nomeLoja(lojaDaBaixa()))} só tem ${Math.max(0, naBaixa)}` +
        (outras.length ? ` · tem na ${outras.map(escapeHtml).join(" e na ")}` : "") + `</span>`;
    }

    const localTag = nomeEstoque(produto.estoque)
      ? `<span class="estoque-tag estoque-tag-${corEstoque(produto.estoque)}">📍 ${escapeHtml(rotuloEstoque(produto.estoque))}</span>`
      : `<span class="estoque-tag estoque-tag-sem">📍 sem local</span>`;

    const div = document.createElement("div");
    div.className = "item-reposicao";
    div.innerHTML = `
      <div class="item-reposicao-topo">
        <span class="item-reposicao-num">${index + 1}.</span>
        <img src="${escapeHtml(imagem)}" class="item-reposicao-img"
             onerror="${ONERROR_SEM_FOTO}"
             alt="${nomeHtml}">
        <div class="item-reposicao-info">
          <div class="item-reposicao-nome">${nomeHtml}</div>
          <div class="item-reposicao-codigo">${barcode}</div>
          <div class="item-reposicao-local">${localTag}</div>
        </div>
        <button class="item-reposicao-remover" title="Remover da lista"
                aria-label="Remover ${nomeHtml} da lista">✕</button>
      </div>
      <div class="item-reposicao-controles">
        <div class="item-reposicao-estoque">
          ${pilulas}${avisoOutra}
        </div>
        <div class="item-reposicao-levar">
          <span class="levar-label">Levar:</span>
          <button class="btn-qtd btn-qtd-menos" aria-label="Diminuir">−</button>
          <span class="qtd-valor">${aLevar}</span>
          <button class="btn-qtd btn-qtd-mais" aria-label="Aumentar">+</button>
        </div>
      </div>
    `;

    div.querySelector(".item-reposicao-remover").addEventListener("click", async () => {
      // Atualização otimista
      const qtdAnterior   = estado.reposicao[produto.id];
      const ordemAnterior = [...estado.ordemReposicao];
      delete estado.reposicao[produto.id];
      estado.ordemReposicao = estado.ordemReposicao.filter(x => x !== produto.id);
      atualizarBannerReposicao();
      atualizarCheckboxesVisuais();

      renderizarModalReposicao();

      try {
        await removerItemReposicao(produto.id);
      } catch (err) {
        // Reverte em caso de erro
        estado.reposicao[produto.id] = qtdAnterior;
        estado.ordemReposicao = ordemAnterior;
        atualizarBannerReposicao();
        atualizarCheckboxesVisuais();
        showToast("Erro ao remover item", "❌");
        console.error(err);
      }
    });

    div.querySelector(".btn-qtd-menos").addEventListener("click", async () => {
      if (estado.reposicao[produto.id] > 1) {
        const novaQtd = estado.reposicao[produto.id] - 1;
        estado.reposicao[produto.id] = novaQtd;
        renderizarModalReposicao();
        try {
          await setItemReposicao(produto.id, novaQtd);
        } catch (err) {
          estado.reposicao[produto.id] = novaQtd + 1; // reverte
          renderizarModalReposicao();
          showToast("Erro ao atualizar", "❌");
          console.error(err);
        }
      }
    });

    div.querySelector(".btn-qtd-mais").addEventListener("click", async () => {
      // Sem limite pelo estoque: a lista pode pedir mais do que a loja tem
      {
        const novaQtd = estado.reposicao[produto.id] + 1;
        estado.reposicao[produto.id] = novaQtd;
        renderizarModalReposicao();
        try {
          await setItemReposicao(produto.id, novaQtd);
        } catch (err) {
          estado.reposicao[produto.id] = novaQtd - 1; // reverte
          renderizarModalReposicao();
          showToast("Erro ao atualizar", "❌");
          console.error(err);
        }
      }
    });

    container.appendChild(div);
  });
}

// ── Imprimir lista ────────────────────────────────────────────────
function imprimirLista() {
  if (totalProdutosReposicao() === 0) { showToast("Lista vazia", "⚠️"); return; }
  const corpo  = document.getElementById("corpoImpressao");
  const dataEl = document.getElementById("impressaoData");
  const tituloEl = document.getElementById("impressaoTitulo");

  if (tituloEl) tituloEl.textContent = `🛒 ${nomeListaAtiva()} · ${nomeLoja(estado.lojaAtiva)}`;

  // Formata data atual em pt-BR
  const agora = new Date();
  const dataFmt = agora.toLocaleDateString("pt-BR", {
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit"
  });
  dataEl.textContent = `Loja ${nomeLoja(estado.lojaAtiva)} · Gerada em ${dataFmt}`;

  // Monta a tabela (na ordem em que foram selecionados)
  corpo.innerHTML = "";
  const itens = idsReposicaoOrdenados()
    .map(id => estado.todosProdutos.find(p => p.id === id))
    .filter(p => p);

  itens.forEach((produto, index) => {
    const estoque = qtdNaLoja(produto, estado.lojaAtiva);
    const aLevar  = estado.reposicao[produto.id];
    const barcode = escapeHtml(produto.codigoBarras || "—");
    const local   = escapeHtml(rotuloEstoque(produto.estoque) || "—");

    // A miniatura é base64 guardada no próprio produto, então imprime mesmo offline.
    // Sem foto, mostra um quadradinho vazio para a coluna não desalinhar.
    const fotoImpressao = produto.thumb || produto.imagem;
    const celulaFoto = fotoImpressao
      ? `<img src="${escapeHtml(fotoImpressao)}" class="img-impressao" alt="">`
      : `<span class="img-impressao-vazia">—</span>`;

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${index + 1}</td>
      <td>${celulaFoto}</td>
      <td>${escapeHtml(produto.nome)}</td>
      <td>${local}</td>
      <td>${barcode}</td>
      <td class="td-estoque-lojas">${LOJAS.map(l => `${l.nome}: <strong>${qtdNaLoja(produto, l.id)}</strong>`).join("<br>")}</td>
      <td><strong>${aLevar}</strong></td>
    `;
    corpo.appendChild(tr);
  });

  // Aciona impressão do navegador
  window.print();
}

// ── Compartilhar lista ────────────────────────────────────────────
async function compartilharLista() {
  if (totalProdutosReposicao() === 0) { showToast("Lista vazia", "⚠️"); return; }
  const itens = idsReposicaoOrdenados()
    .map(id => estado.todosProdutos.find(p => p.id === id))
    .filter(p => p);

  const agora = new Date();
  const dataFmt = agora.toLocaleDateString("pt-BR", {
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit"
  });

  let texto = `🛒 *${nomeListaAtiva()} · ${nomeLoja(estado.lojaAtiva)}*\n_Gerada em ${dataFmt}_\n\n`;
  itens.forEach((produto, index) => {
    const estoque = qtdNaLoja(produto, estado.lojaAtiva);
    const aLevar  = estado.reposicao[produto.id];
    const barcode = produto.codigoBarras ? ` (${produto.codigoBarras})` : "";
    const local   = rotuloEstoque(produto.estoque);
    const linhaLocal = local ? `   📍 ${local}\n` : "";
    const estoqueLojas = LOJAS.map(l => `${l.nome} ${qtdNaLoja(produto, l.id)}`).join(" · ");
    texto += `${index + 1}. *${produto.nome}*${barcode}\n${linhaLocal}   Estoque: ${estoqueLojas} · *Levar: ${aLevar} un*\n\n`;
  });
  texto += "_Estoque da Papelaria_";

  // Tenta Web Share API (mobile) → fallback pra clipboard
  if (navigator.share) {
    try {
      await navigator.share({ title: "Lista de Reposição", text: texto });
    } catch (err) {
      // Usuário cancelou — sem ação
      if (err.name !== "AbortError") {
        copiarParaClipboard(texto);
      }
    }
  } else {
    copiarParaClipboard(texto);
  }
}

async function copiarParaClipboard(texto) {
  try {
    await navigator.clipboard.writeText(texto);
    showToast("Lista copiada! Cole no WhatsApp", "📋");
  } catch (err) {
    showToast("Não foi possível copiar", "❌");
    console.error(err);
  }
}

// ── Finalizar reposição (descontar do estoque) ────────────────────
// Explica por que o servidor recusou a baixa. É alert (e não toast) porque
// a recusa pode chegar bem depois, quando a internet volta.
async function avisarBaixaRecusada(listaId, nome) {
  const snap = await getDocFromServer(doc(window.db, LISTAS_COLLECTION, listaId));
  alert(mensagemBaixaRecusada(nome, snap.exists()));
}

// Baixas feitas antes de a página ser recarregada: quando tudo o que estava
// guardado chegar ao servidor, confere se cada uma foi aceita. O registro no
// histórico é gravado junto com o desconto; se ele não existe, nada foi descontado.
async function conferirBaixasPendentes() {
  const pendentes = lerBaixasPendentes(localStorage);
  if (pendentes.length === 0) return;
  try {
    await waitForPendingWrites(window.db);
    for (const { movId, listaId, nome } of pendentes) {
      const mov = await getDocFromServer(doc(window.db, MOV_COLLECTION, movId));
      if (!mov.exists()) await avisarBaixaRecusada(listaId, nome);
      esquecerBaixaPendente(localStorage, movId);
    }
  } catch (err) {
    // Fica anotado: confere de novo na próxima abertura do app
    console.error("Erro ao conferir as baixas pendentes:", err);
  }
}

// Baixa recusada, na hora ou depois (quando a internet volta)
async function tratarBaixaRecusada(err, movId, listaId, nome, tarde) {
  console.error(err);
  if (movId) esquecerBaixaPendente(localStorage, movId);
  try {
    // "not-found": a lista (ou um produto dela) não existe mais no servidor
    if (err.code !== "not-found") throw err;
    await avisarBaixaRecusada(listaId, nome);
  } catch {
    if (tarde) alert(mensagemGravacaoRecusada(`a baixa da lista "${nome}"`));
    else showToast("Erro ao descontar do estoque", "❌");
  }
}

async function finalizarReposicao() {
  const marcados = Object.keys(estado.reposicao)
    .map(id => ({
      id,
      qtdLevar: estado.reposicao[id],
      produto: estado.todosProdutos.find(p => p.id === id)
    }))
    .filter(item => item.produto);

  if (marcados.length === 0) {
    showToast("Lista vazia", "⚠️");
    return;
  }

  const listaId   = estado.listaAtivaId;
  const nomeLista = nomeListaAtiva();

  // A lista toda sai da loja escolhida em "Descontar de"
  const lojaBaixa = lojaDaBaixa();
  // Nunca desconta mais do que tem na loja (o que aparece na tela)
  const { itens, faltas, temOQueDescontar } = contaDaBaixa(marcados.map(item => ({
    ...item,
    produtoId: item.id,
    nome:      item.produto.nome,
    temNaLoja: qtdNaLoja(item.produto, lojaBaixa)
  })));

  if (!temOQueDescontar) {
    alert(
      `Nada desta lista tem estoque na ${nomeLoja(lojaBaixa)}.\n\n` +
      `Troque a loja em "Descontar de" ou exclua a lista.`
    );
    return;
  }

  // Monta mensagem de confirmação
  const resumo = itens.map(({ produto, qtdLevar, desconto }) => {
    const falta = desconto < qtdLevar ? ` ⚠️ só tem ${desconto}, sai ${desconto}` : "";
    return `• ${qtdLevar} ${produto.nome}${falta}`;
  }).join("\n");

  const confirma = confirm(
    `Confirmar saída?\n\nVai ser descontado do estoque da ${nomeLoja(lojaBaixa)}:\n${resumo}\n\nEssa ação não pode ser desfeita.`
  );

  if (!confirma) return;

  const btn     = document.getElementById("btnFinalizarReposicao");
  const spinner = document.getElementById("spinnerFinalizar");
  const texto   = document.getElementById("textoFinalizar");

  btn.disabled = true;
  spinner.classList.add("ativo");
  texto.textContent = "Descontando...";

  let movId = null;
  const itensMov = [];
  try {
    // Marca como ação local pra o listener não disparar o toast de "finalizada em outro dispositivo"
    estado.finalizandoLocal = true;

    // Faz tudo numa única operação atômica (batch): desconta estoque + limpa lista
    const batch = writeBatch(window.db);
    // Desconta da loja escolhida em "Descontar de"
    itens.forEach(({ id, produto, desconto }) => {
      if (desconto <= 0) return;
      batch.update(doc(window.db, "produtos", id), camposDeltaQtd(produto, lojaBaixa, -desconto));
      itensMov.push({ produtoId: id, nome: produto.nome, loja: lojaBaixa, delta: -desconto });
    });
    // Um registro só para a lista inteira
    movId = registrarMovimento(batch, "reposicao", itensMov,
      faltas.length ? { lista: nomeLista, faltas } : { lista: nomeLista });
    // Apaga a lista no mesmo batch (atomicidade total).
    // O listener percebe que ela sumiu e passa para a próxima lista aberta.
    // Se outro aparelho já finalizou esta lista, o servidor recusa tudo.
    fecharListaNoBatch(batch, doc(window.db, LISTAS_COLLECTION, listaId), { atualizadoEm: serverTimestamp() });
    if (movId) anotarBaixaPendente(localStorage, { movId, listaId, nome: nomeLista });
    const envio = batch.commit();
    // A anotação só sai quando o servidor responder de verdade (não no "pendente")
    if (movId) envio.then(() => esquecerBaixaPendente(localStorage, movId), () => {});
    const situacao = await esperarGravacao(envio, {
      aoRecusar: (err) => tratarBaixaRecusada(err, movId, listaId, nomeLista, true)
    });

    fecharModal("modalReposicao");
    if (situacao === "pendente") {
      estado.finalizandoLocal = false; // a lista já sumiu daqui
      showToast(AVISO_PENDENTE, "📴");
    } else {
      showToast(`${itensMov.length} produto(s) descontado(s) da ${nomeLoja(lojaBaixa)}!`, "✅");
    }
  } catch (err) {
    estado.finalizandoLocal = false; // reseta a flag em caso de erro
    await tratarBaixaRecusada(err, movId, listaId, nomeLista, false);
  } finally {
    btn.disabled = false;
    spinner.classList.remove("ativo");
    texto.textContent = "✅ Finalizar e descontar do estoque";
  }
}

// ── Excluir lista de reposição (sem descontar do estoque) ─────────
async function excluirListaAtiva() {
  const l = listaAtiva();
  if (!l) return;

  const total = totalProdutosReposicao();
  const msg = total > 0
    ? `Excluir "${l.nome}" com ${total} produto(s)?\n\nNada será descontado do estoque.`
    : `Excluir "${l.nome}"?`;
  if (!confirm(msg)) return;

  // Marca como ação local pra o listener não disparar o toast de outro dispositivo
  estado.finalizandoLocal = true;
  fecharModal("modalReposicao");

  try {
    await deleteDoc(doc(window.db, LISTAS_COLLECTION, l.id));
    showToast(`"${l.nome}" excluída`, "🗑️");
  } catch (err) {
    estado.finalizandoLocal = false;
    showToast("Erro ao excluir lista", "❌");
    console.error(err);
  }
}

// ── Scanner de câmera (genérico) ─────────────────────────────────
// Usa BarcodeDetector nativo quando ele lê os formatos de que precisamos
// (Chrome Android/Mac) e cai pra ZXing nos outros casos (iPhone, Windows,
// Firefox e Androids sem o leitor nativo).








// ── Leitor físico (USB/Bluetooth) ─────────────────────────────────
// Esses leitores "digitam" o código bem rápido e apertam Enter. Se isso
// acontecer sem nenhum campo selecionado, o código vai direto pra busca.
// (Com a busca selecionada, o próprio campo já recebe o código.)
const leitorFisico = { buffer: "", ultimo: 0 };
document.addEventListener("keydown", (e) => {
  const alvo = e.target;
  const digitando = alvo && (alvo.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(alvo.tagName));
  if (digitando || e.ctrlKey || e.altKey || e.metaKey) return;
  if (document.querySelector(".modal-overlay.ativo")) return;

  const agora = Date.now();
  if (agora - leitorFisico.ultimo > 80) leitorFisico.buffer = ""; // pausa longa = pessoa digitando
  leitorFisico.ultimo = agora;

  if (e.key === "Enter") {
    const codigo = leitorFisico.buffer;
    leitorFisico.buffer = "";
    if (/^\d{6,}$/.test(codigo)) {
      e.preventDefault();
      const achou = buscarCodigoLido(codigo);
      showToast(achou ? "Código lido!" : `Código ${codigo} não cadastrado`, achou ? "✅" : "⚠️");
    }
    return;
  }
  if (/^[0-9]$/.test(e.key)) leitorFisico.buffer += e.key;
});

// ── Scanner integrado na busca principal ─────────────────────────
window.alternarScannerBusca = async function () {
  if (estado.scannerBusca.ativo) {
    pararScannerGenerico(estado.scannerBusca, "scannerAreaBusca", "btnBuscaCam");
    return;
  }
  await iniciarScannerGenerico(estado.scannerBusca, {
    areaId:  "scannerAreaBusca",
    videoId: "scannerVideoBusca",
    btnId:   "btnBuscaCam",
    onDetect: (codigo) => {
      // Limpa o filtro de local pra não esconder o produto escaneado
      estado.filtroEstoque = "";
      document.querySelectorAll(".chip-estoque").forEach(chip => {
        chip.classList.toggle("ativo", chip.dataset.estoque === "");
      });

      if (!buscarCodigoLido(codigo)) {
        showToast(`Código ${codigo} não cadastrado`, "⚠️");
      } else {
        showToast("Código escaneado!", "✅");
      }
    }
  });
};

window.alternarScannerEditar = async function () {
  if (estado.scannerEditar.ativo) {
    pararScannerGenerico(estado.scannerEditar, "scannerAreaEditar", "btnScanEditar");
    return;
  }
  await iniciarScannerGenerico(estado.scannerEditar, {
    areaId:  "scannerAreaEditar",
    videoId: "scannerVideoEditar",
    btnId:   "btnScanEditar",
    onDetect: (codigo) => {
      document.getElementById("inputEditarBarcode").value = codigo;

      // Verifica se o código está em uso por OUTRO produto (ignora o que está sendo editado)
      const existente = estado.todosProdutos.find(
        p => p.codigoBarras && p.codigoBarras === codigo && p.id !== estado.editarId
      );
      if (existente) {
        showToast(`Código capturado (também está em "${existente.nome}")`, "ℹ️");
      } else {
        showToast("Código capturado!", "✅");
      }
    }
  });
};

window.alternarScannerAdd = async function () {
  if (estado.scannerAdd.ativo) {
    pararScannerGenerico(estado.scannerAdd, "scannerAreaAdd", "btnScanAdd");
    return;
  }
  await iniciarScannerGenerico(estado.scannerAdd, {
    areaId:  "scannerAreaAdd",
    videoId: "scannerVideoAdd",
    btnId:   "btnScanAdd",
    onDetect: (codigo) => {
      document.getElementById("codigoBarrasProduto").value = codigo;

      const existente = estado.todosProdutos.find(
        p => p.codigoBarras && p.codigoBarras === codigo
      );
      if (existente) {
        showToast(`Código capturado (também está em "${existente.nome}")`, "ℹ️");
      } else {
        showToast("Código capturado!", "✅");
      }
    }
  });
};

// Baixa um arquivo JSON com os dados do app: produtos, listas de reposição,
// locais e histórico. As fotos grandes ficam de fora (são pesadas); as
// miniaturas vão junto, dentro de cada produto.
// Usado pelo botão "💾 Backup" do topo (também dá pra rodar pelo console).
window.baixarBackup = async function () {
  let semInternet = false; // sem conexão, vem só o que este aparelho já tinha
  const lerColecao = async (nome) => {
    const snap = await getDocs(collection(window.db, nome));
    if (snap.metadata.fromCache) semInternet = true;
    return snap.docs.map(d => ({ id: d.id, ...d.data({ serverTimestamps: "estimate" }) }));
  };

  const [produtos, listas, config, movimentacoes] = await Promise.all([
    lerColecao("produtos"),
    lerColecao(LISTAS_COLLECTION),
    lerColecao(REPOS_COLLECTION),
    lerColecao(MOV_COLLECTION)
  ]);

  const dados = {
    geradoEm: new Date().toISOString(),
    produtos,
    listasReposicao: listas,
    config,
    movimentacoes
  };
  const json = JSON.stringify(dados);

  // Data local (toISOString usaria UTC e, à noite, já seria o dia seguinte)
  const agora = new Date();
  const data  = `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, "0")}-${String(agora.getDate()).padStart(2, "0")}`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  a.download = `backup-estoque-${data}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);

  // Backup sem internet pode estar incompleto: não conta como o último
  if (!semInternet) {
    try { localStorage.setItem(STORAGE_BACKUP, String(Date.now())); } catch { /* sem armazenamento */ }
  }

  return { semInternet, produtos: produtos.length, listas: listas.length, movimentacoes: movimentacoes.length,
           tamanhoMB: Number((json.length / 1024 / 1024).toFixed(1)) };
};

function atualizarBotaoBackup() {
  let ultimo = 0;
  try { ultimo = Number(localStorage.getItem(STORAGE_BACKUP)) || 0; } catch { /* sem armazenamento */ }
  document.getElementById("btnBackup").textContent = rotuloBackup(ultimo);
}

async function fazerBackupPeloBotao() {
  const btn = document.getElementById("btnBackup");
  btn.disabled = true;
  btn.textContent = "💾 Gerando...";
  try {
    const r = await window.baixarBackup();
    if (r.semInternet) alert("Backup baixado SEM internet: pode estar incompleto.\n\nFaça outro quando a conexão voltar.");
    else showToast(`Backup baixado: ${r.produtos} produtos (${r.tamanhoMB} MB)`, "💾");
  } catch (err) {
    console.error("Erro ao gerar backup:", err);
    showToast("Erro ao gerar o backup", "❌");
  } finally {
    btn.disabled = false;
    atualizarBotaoBackup();
  }
}



// ── Migrações antigas (só pelo console) ──────────────────────────
// O código fica em js/migracoes.js e só é baixado se alguém chamar.
window.migrarFotos    = async (...args) => (await import("./js/migracoes.js")).migrarFotos(...args);
window.statusMigracao = async (...args) => (await import("./js/migracoes.js")).statusMigracao(...args);

// ── Tela do histórico ────────────────────────────────────────────
const TIPOS_MOV = {
  mais:      "➕ Adicionou 1",
  menos:     "➖ Tirou 1",
  ajuste:    "🔢 Ajuste de quantidade",
  edicao:    "✏️ Quantidade corrigida na edição",
  reposicao: "🛒 Lista de reposição finalizada",
  criacao:   "🆕 Produto cadastrado",
  transferencia: "🔁 Transferência entre lojas",
  exclusao:  "🗑 Produto excluído"
};


// Lê um documento de movimentação já com a data em milissegundos
function lerMovimento(d) {
  const m = d.data({ serverTimestamps: "estimate" });
  const ms = m.data && typeof m.data.toMillis === "function" ? m.data.toMillis() : (m.dataLocal || 0);
  return { id: d.id, ...m, ms };
}

function renderizarHistorico(movs, produtoId = null) {
  const cont = document.getElementById("listaHistorico");
  if (movs.length === 0) {
    cont.innerHTML = `<p class="historico-vazio">Nenhuma movimentação registrada ainda.</p>`;
    return;
  }
  cont.innerHTML = movs.map(m => {
    // No histórico de um produto, mostra só as linhas dele
    const itens = (m.itens || []).filter(i => !produtoId || i.produtoId === produtoId);
    const linhas = itens.map(i => {
      const sinal  = i.delta > 0 ? "+" : "";
      const classe = i.delta > 0 ? "positivo" : i.delta < 0 ? "negativo" : "";
      const loja   = i.loja ? nomeLoja(i.loja) : "";
      return `<div class="mov-linha">
          <span>${escapeHtml(i.nome)}${loja ? ` · ${escapeHtml(loja)}` : ""}</span>
          <span class="mov-delta ${classe}">${i.delta ? sinal + i.delta : ""}</span>
        </div>`;
    }).join("");
    // O que a lista pediu e não tinha na loja
    const faltas = (m.faltas || []).filter(f => !produtoId || f.produtoId === produtoId).map(f =>
      `<div class="mov-linha"><span>Faltou: ${escapeHtml(f.qtd)} de ${escapeHtml(f.nome)}</span></div>`
    ).join("");
    const lista = m.lista ? ` · ${escapeHtml(m.lista)}` : "";
    return `<div class="mov-item">
        <div class="mov-topo">
          <span class="mov-tipo">${escapeHtml(TIPOS_MOV[m.tipo] || m.tipo)}${lista}</span>
          <span>${escapeHtml(formatarDataHora(m.ms))}</span>
        </div>
        ${linhas}${faltas}
        <div class="mov-topo"><span>📱 ${escapeHtml(m.aparelho || "")}</span></div>
      </div>`;
  }).join("");
}

// produto = null → últimas movimentações de todo o estoque
async function abrirHistorico(produto = null) {
  document.getElementById("tituloHistorico").textContent =
    produto ? `Histórico · ${produto.nome}` : "Últimas movimentações";
  document.getElementById("inputNomeAparelho").value = nomeAparelho();
  document.getElementById("listaHistorico").innerHTML =
    `<p class="historico-vazio">Carregando...</p>`;
  abrirModal("modalHistorico");

  try {
    let movs;
    if (produto) {
      // array-contains não precisa de índice extra; ordena aqui mesmo
      const snap = await getDocs(query(collection(window.db, MOV_COLLECTION),
        where("produtoIds", "array-contains", produto.id)));
      movs = snap.docs.map(lerMovimento).sort((a, b) => b.ms - a.ms).slice(0, 100);
    } else {
      const snap = await getDocs(query(collection(window.db, MOV_COLLECTION),
        orderBy("data", "desc"), limit(HISTORICO_LIMITE)));
      movs = snap.docs.map(lerMovimento);
    }
    renderizarHistorico(movs, produto ? produto.id : null);
  } catch (err) {
    console.error("Erro ao carregar o histórico:", err);
    document.getElementById("listaHistorico").innerHTML =
      `<p class="historico-vazio">Não foi possível carregar o histórico.</p>`;
  }
}

function salvarNomeAparelho() {
  const inp  = document.getElementById("inputNomeAparelho");
  const nome = inp.value.trim().slice(0, 40);
  if (!nome) { inp.value = nomeAparelho(); return; }
  try { localStorage.setItem(STORAGE_APARELHO, nome); } catch {}
}

// ── Relatório do mês ─────────────────────────────────────────────
// Soma o histórico de movimentações do mês: o que mais saiu e entrou.
// Transferência só muda de loja (não é venda), e cadastro/exclusão/correção
// na edição não são movimento de verdade — por isso ficam de fora.
const TIPOS_RELATORIO = new Set(["mais", "menos", "ajuste", "reposicao"]);

function abrirRelatorio() {
  const selMes  = document.getElementById("selectRelatorioMes");
  const selLoja = document.getElementById("selectRelatorioLoja");

  // Mês atual e os 11 anteriores
  const hoje = new Date();
  selMes.innerHTML = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(hoje.getFullYear(), hoje.getMonth() - i, 1);
    const rotulo = d.toLocaleDateString("pt-BR", { month: "long", year: "numeric" });
    return `<option value="${d.getFullYear()}-${d.getMonth()}">${escapeHtml(rotulo)}</option>`;
  }).join("");
  selLoja.innerHTML = `<option value="">Todas as lojas</option>` +
    LOJAS.map(l => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.nome)}</option>`).join("");

  abrirModal("modalRelatorio");
  carregarRelatorio();
}

async function carregarRelatorio() {
  const [ano, mes] = document.getElementById("selectRelatorioMes").value.split("-").map(Number);
  const loja   = document.getElementById("selectRelatorioLoja").value;
  const resumo = document.getElementById("relatorioResumo");
  const cont   = document.getElementById("relatorioLista");
  const inicio = new Date(ano, mes, 1);
  const fim    = new Date(ano, mes + 1, 1);

  resumo.innerHTML = "";
  cont.innerHTML = `<p class="historico-vazio">Carregando...</p>`;

  try {
    const snap = await getDocs(query(collection(window.db, MOV_COLLECTION),
      where("data", ">=", inicio), where("data", "<", fim)));

    // produtoId → { nome, saidas, entradas }
    const porProduto = new Map();
    let saidas = 0, entradas = 0;
    snap.docs.forEach(d => {
      const m = d.data();
      if (!TIPOS_RELATORIO.has(m.tipo)) return;
      (m.itens || []).forEach(i => {
        if (loja && i.loja !== loja) return;
        const delta = Number(i.delta) || 0;
        if (!delta) return;
        const atual = estado.todosProdutos.find(p => p.id === i.produtoId);
        const reg = porProduto.get(i.produtoId) ||
          { nome: atual ? atual.nome : i.nome, saidas: 0, entradas: 0 };
        if (delta < 0) { reg.saidas += -delta; saidas += -delta; }
        else           { reg.entradas += delta; entradas += delta; }
        porProduto.set(i.produtoId, reg);
      });
    });

    resumo.innerHTML = `
      <div class="relatorio-card"><span>Saíram</span><strong class="negativo">${saidas}</strong></div>
      <div class="relatorio-card"><span>Entraram</span><strong class="positivo">${entradas}</strong></div>
      <div class="relatorio-card"><span>Produtos</span><strong>${porProduto.size}</strong></div>`;

    const ranking = [...porProduto.values()]
      .filter(r => r.saidas > 0)
      .sort((a, b) => b.saidas - a.saidas || a.nome.localeCompare(b.nome))
      .slice(0, 30);

    if (ranking.length === 0) {
      cont.innerHTML = `<p class="historico-vazio">Nenhuma saída registrada neste mês.</p>`;
      return;
    }
    cont.innerHTML = ranking.map((r, i) => `
      <div class="mov-item">
        <div class="mov-linha">
          <span>${i + 1}. ${escapeHtml(r.nome)}</span>
          <span class="mov-delta negativo">−${r.saidas}</span>
        </div>
        ${r.entradas ? `<div class="mov-topo"><span>Entraram ${r.entradas}</span></div>` : ""}
      </div>`).join("");
  } catch (err) {
    console.error("Erro ao carregar o relatório:", err);
    cont.innerHTML = `<p class="historico-vazio">Não foi possível carregar o relatório.</p>`;
  }
}

// ── Event Listeners ───────────────────────────────────────────────

const filtrarProdutosDebounced = debounce(() => window.filtrarProdutos(), 180);

document.getElementById("btnAdicionar").addEventListener("click", window.adicionarProduto);
document.getElementById("campoBusca").addEventListener("input", filtrarProdutosDebounced);
document.getElementById("campoBusca").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.target.blur(); // esconde o teclado no celular

    // Só dígitos (8+) e Enter: é um código de barras (o leitor físico faz assim
    // quando o cursor está na busca). Se nada foi encontrado, avisa.
    const termo = e.target.value.trim();
    if (!/^\d{8,}$/.test(termo)) {
      window.filtrarProdutos();
    } else if (!buscarCodigoLido(termo)) {
      showToast(`Código ${termo} não cadastrado`, "⚠️");
    }
  }
});
document.getElementById("btnBuscaCam").addEventListener("click", window.alternarScannerBusca);
document.getElementById("btnLimparBusca").addEventListener("click", limparBusca);
document.getElementById("campoBusca").addEventListener("input", atualizarBotaoLimparBusca);
atualizarBotaoLimparBusca();

// Os chips de filtro por local são criados dinamicamente em
// renderizarFiltrosEstoque() — os eventos são ligados lá.

// Modal de gerenciar locais
document.getElementById("btnFecharLocais").addEventListener("click", () => fecharModal("modalLocais"));

// Histórico e backup
document.getElementById("btnHistorico").addEventListener("click", () => abrirHistorico());
document.getElementById("btnFecharHistorico").addEventListener("click", () => fecharModal("modalHistorico"));
document.getElementById("inputNomeAparelho").addEventListener("change", salvarNomeAparelho);
document.getElementById("btnHistoricoProduto").addEventListener("click", () => {
  const produto = estado.todosProdutos.find(p => p.id === estado.editarId);
  if (produto) abrirHistorico(produto);
});
document.getElementById("btnBackup").addEventListener("click", fazerBackupPeloBotao);
atualizarBotaoBackup();
document.getElementById("btnRelatorio").addEventListener("click", abrirRelatorio);
document.getElementById("btnFecharRelatorio").addEventListener("click", () => fecharModal("modalRelatorio"));
document.getElementById("selectRelatorioMes").addEventListener("change", carregarRelatorio);
document.getElementById("selectRelatorioLoja").addEventListener("change", carregarRelatorio);
document.getElementById("btnCriarLocal").addEventListener("click", criarLocalPeloModal);
document.getElementById("inputNovoLocal").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    criarLocalPeloModal();
  }
});

// Monta na tela tudo que depende da lista de lojas:
// botões do seletor, campos de quantidade (novo produto / editar) e o resumo
function montarLojasNaTela() {
  const botoes = document.getElementById("botoesLoja");
  if (botoes) {
    botoes.innerHTML = LOJAS.map(l =>
      `<button class="chip-loja" data-loja="${l.id}">${escapeHtml(l.nome)}</button>`
    ).join("");
  }

  const campos = (classe, placeholder) => LOJAS.map(l => `
    <label class="qtd-loja-campo">
      <span>Qtd. ${escapeHtml(l.nome)}</span>
      <input type="number" class="${classe}" data-loja="${l.id}"${placeholder ? ' placeholder="0"' : ""} min="0" inputmode="numeric">
    </label>`).join("");
  const nova   = document.getElementById("novaQtdLojas");
  const editar = document.getElementById("editarQtdLojas");
  if (nova)   nova.innerHTML   = campos("input-qtd-nova", true);
  if (editar) editar.innerHTML = campos("input-qtd-editar", false);

  const resumo = document.getElementById("resumoGrid");
  if (resumo) {
    resumo.insertAdjacentHTML("beforeend", LOJAS.map(l => `
      <div class="resumo-item">
        <div class="resumo-label">${escapeHtml(l.nome)}</div>
        <div class="resumo-valor" id="totalItens_${l.id}">—</div>
      </div>`).join(""));
  }
}
montarLojasNaTela();

// Botões de troca de loja
document.querySelectorAll(".chip-loja").forEach(btn => {
  btn.addEventListener("click", () => trocarLoja(btn.dataset.loja));
});
atualizarBotoesLoja();
renderizarSeletorListas();

// Desenha os locais com os valores padrão enquanto o Firestore não responde
// (o listener substitui assim que os dados reais chegam)
renderizarFiltrosEstoque();
renderizarSelectsEstoque();

document.getElementById("modalFoto").addEventListener("click", () => fecharModal("modalFoto"));
document.querySelector("#modalFoto .modal-foto-box").addEventListener("click", (e) => e.stopPropagation());
document.getElementById("btnFecharFoto").addEventListener("click", () => fecharModal("modalFoto"));

document.getElementById("btnCancelarEditar").addEventListener("click", () => {
  pararScannerGenerico(estado.scannerEditar, "scannerAreaEditar", "btnScanEditar");
  fecharModal("modalEditar");
});
document.getElementById("btnSalvarEditar").addEventListener("click", window.salvarEdicao);
document.getElementById("btnScanEditar").addEventListener("click", window.alternarScannerEditar);
document.getElementById("btnScanAdd").addEventListener("click", window.alternarScannerAdd);
document.getElementById("inputEditarFoto").addEventListener("change", escolherFotoEditar);
document.getElementById("btnRemoverFoto").addEventListener("click", removerFotoEditar);

document.getElementById("btnCancelarAjuste").addEventListener("click", () => fecharModal("modalRemoverQtd"));
document.getElementById("btnAjusteAdd").addEventListener("click", () => confirmarAjusteQtd("add"));
document.getElementById("btnAjusteRem").addEventListener("click", () => confirmarAjusteQtd("rem"));
document.getElementById("btnTransferir").addEventListener("click", transferirEntreLojas);
document.getElementById("selectDescontarDe")?.addEventListener("change", (e) => {
  estado.lojaBaixa = e.target.value;
  renderizarModalReposicao();
});
document.getElementById("inputRemoverQtd").addEventListener("keydown", (e) => {
  if (e.key === "Enter") confirmarAjusteQtd("add");
});

// ── Listeners da Lista de Reposição ───────────────────────────────
document.getElementById("bannerReposicao").addEventListener("click", abrirModalReposicao);
document.getElementById("btnFecharReposicao").addEventListener("click", () => fecharModal("modalReposicao"));
document.getElementById("btnImprimirLista").addEventListener("click", imprimirLista);
document.getElementById("btnCompartilharLista").addEventListener("click", compartilharLista);
document.getElementById("btnFinalizarReposicao").addEventListener("click", finalizarReposicao);
document.getElementById("btnLimparReposicao").addEventListener("click", excluirListaAtiva);
document.getElementById("btnRenomearLista").addEventListener("click", renomearListaAtiva);

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    fecharModal("modalFoto");
    pararScannerGenerico(estado.scannerEditar, "scannerAreaEditar", "btnScanEditar");
    fecharModal("modalEditar");
    fecharModal("modalRemoverQtd");
    fecharModal("modalReposicao");
    fecharModal("modalLocais");
    fecharModal("modalHistorico");
    fecharModal("modalRelatorio");
    pararScannerGenerico(estado.scannerBusca, "scannerAreaBusca", "btnBuscaCam");
    pararScannerGenerico(estado.scannerAdd, "scannerAreaAdd", "btnScanAdd");
  }
});

// (O banner é atualizado automaticamente pelo listener da lista de reposição
//  assim que o snapshot inicial do Firestore chega.)