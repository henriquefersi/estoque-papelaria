import {
  collection,
  addDoc,
  getDocs,
  getDoc,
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

// ZXing: fallback de leitura de código de barras para navegadores
// que não têm a API nativa BarcodeDetector (ex.: Safari no iPhone).
// Importado sob demanda (só quando o scanner é aberto num navegador sem
// BarcodeDetector) pra não pesar no carregamento inicial da página.
let _BrowserMultiFormatReader = null;
async function carregarZXing() {
  if (!_BrowserMultiFormatReader) {
    const mod = await import("https://cdn.jsdelivr.net/npm/@zxing/browser@0.1.5/+esm");
    _BrowserMultiFormatReader = mod.BrowserMultiFormatReader;
  }
  return _BrowserMultiFormatReader;
}

// ── Constantes ───────────────────────────────────────────────────
const LIMITE_ESTOQUE_BAIXO = 2;
const QUALIDADE_IMAGEM     = 0.7;
const TAMANHO_MAX_IMAGEM   = 400;

// Miniatura guardada dentro do documento do produto: é ela que aparece
// na lista (quadradinho de 52px). Pequena de propósito — o objetivo é que
// carregar a lista inteira seja leve.
const TAMANHO_MAX_THUMB    = 96;
const QUALIDADE_THUMB      = 0.55;

// Coleção separada com as fotos em tamanho grande, uma por produto.
// Só é lida quando alguém clica pra ampliar a foto.
const IMAGENS_COLLECTION   = "produtosImagens";

const SCANNER_INTERVALO_MS = 500;
const BARCODE_FORMATS      = ["ean_13","ean_8","code_128","code_39","qr_code","upc_a","upc_e"];

// Coleção de configurações gerais (locais de estoque, etc.)
const REPOS_COLLECTION = "config";

// Listas de reposição: um documento por lista (várias por loja)
const LISTAS_COLLECTION = "listasReposicao";

// Histórico: cada mudança de quantidade grava um registro aqui.
// Os registros nunca são alterados nem apagados (as regras do Firestore
// só permitem criar), então servem de prova do que aconteceu.
const MOV_COLLECTION    = "movimentacoes";
const STORAGE_APARELHO  = "nomeAparelho";
const HISTORICO_LIMITE  = 50;

// Lojas / áreas de estoque. Cada uma tem quantidade e listas de reposição próprias.
// Para criar mais uma área, basta acrescentar uma linha aqui (o id nunca deve mudar
// depois de criado, porque é ele que fica gravado nos produtos e nas listas).
const LOJAS = [
  { id: "orionth", nome: "Orion TH" },
  { id: "orion",   nome: "Orion" },
  { id: "site",    nome: "Site" }
];
const LOJA_PADRAO   = "orionth";
const STORAGE_LOJA  = "lojaAtiva";   // guarda a loja ativa por dispositivo
const STORAGE_LISTA = "listaAtiva_"; // + id da loja: lista ativa por dispositivo

// Produtos cadastrados antes da divisão por loja têm só "quantidade":
// ela é contada inteira nesta loja até o produto ser alterado pela 1ª vez.
const LOJA_MIGRACAO_QTD = "orionth";

// Quantidade de cada loja de um produto: { orionth: 4, orion: 5 }
function qtdLojasDe(produto) {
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

function qtdNaLoja(produto, lojaId) {
  return qtdLojasDe(produto)[lojaId] || 0;
}

function qtdTotal(produto) {
  return Object.values(qtdLojasDe(produto)).reduce((a, b) => a + b, 0);
}

// Lojas (diferentes da informada) que têm o produto: ["Orion"]
function outrasLojasComEstoque(produto, lojaId) {
  const q = qtdLojasDe(produto);
  return LOJAS.filter(l => l.id !== lojaId && q[l.id] > 0).map(l => l.nome);
}

// Campos a gravar no produto. "quantidade" continua guardando o TOTAL.
function camposQuantidade(qtdLojas) {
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
function camposDeltaQtd(produto, lojaId, delta) {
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

// Acrescenta um registro de movimentação no batch (grava junto com a
// mudança do produto: ou as duas coisas acontecem, ou nenhuma).
// itens: [{ produtoId, nome, loja, delta }]
function registrarMovimento(batch, tipo, itens, extra = {}) {
  let limpos = itens.filter(i => i.delta !== 0);
  if (limpos.length === 0) {
    // Excluir um produto zerado também fica registrado
    if (tipo !== "exclusao" || itens.length === 0) return;
    limpos = [{ ...itens[0], loja: null, delta: 0 }];
  }
  batch.set(doc(collection(window.db, MOV_COLLECTION)), {
    tipo,
    itens:      limpos,
    produtoIds: [...new Set(limpos.map(i => i.produtoId))],
    aparelho:   nomeAparelho(),
    data:       serverTimestamp(),
    dataLocal:  Date.now(),
    ...extra
  });
}

// Itens de movimentação a partir de quantidades por loja: { orionth: 2, ... }
function itensDeQtds(produtoId, nome, qtds, sinal = 1) {
  return LOJAS.map(l => ({ produtoId, nome, loja: l.id, delta: sinal * (Number(qtds[l.id]) || 0) }));
}

// ID do documento ANTIGO (uma lista só por loja) — usado só na migração
function docReposicaoLegadoId(lojaId) {
  return `listaReposicao_${lojaId}`;
}

// Nome de exibição da loja
function nomeLoja(lojaId) {
  const l = LOJAS.find(x => x.id === lojaId);
  return l ? l.nome : lojaId;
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
const overlay = document.getElementById("loadingOverlay");
const toast   = document.getElementById("toast");

// ── UI Utilities ─────────────────────────────────────────────────
function showLoading(msg = "Carregando...") {
  document.getElementById("loadingMsg").textContent = msg;
  overlay.classList.add("ativo");
}

function hideLoading() {
  overlay.classList.remove("ativo");
}

function showToast(msg, emoji = "✅") {
  toast.textContent = `${emoji} ${msg}`;
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), 2800);
}

function abrirModal(id) {
  document.getElementById(id).classList.add("ativo");
}

function fecharModal(id) {
  document.getElementById(id).classList.remove("ativo");
}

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

// Referência do documento da lista ativa (null se não houver lista aberta)
function refReposicao() {
  return estado.listaAtivaId
    ? doc(window.db, LISTAS_COLLECTION, estado.listaAtivaId)
    : null;
}

// Copia os produtos da lista ativa para estado.reposicao / estado.ordemReposicao
function aplicarListaAtivaNoEstado() {
  const l = listaAtiva();
  estado.reposicao      = l ? { ...(l.produtos || {}) } : {};
  estado.ordemReposicao = l && Array.isArray(l.ordem) ? [...l.ordem] : [];
}

// "03/10 14:30"
function formatarDataCurta(d = new Date()) {
  return d.toLocaleString("pt-BR", {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"
  }).replace(",", "");
}

// Escapa texto digitado pelo usuário antes de colocar no HTML
function escapeHtml(txt) {
  return String(txt ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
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
    await setDoc(ref, {
      ...dados,
      criadoEm:     serverTimestamp(),
      atualizadoEm: serverTimestamp()
    });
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
async function migrarListasAntigas() {
  if (estado.migracaoListasFeita) return;
  estado.migracaoListasFeita = true;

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
      console.error(`Erro ao migrar a lista antiga da loja ${loja.id}:`, err);
    }
  }
}

// ── Locais de estoque: sincronização com Firestore ───────────────
function refLocais() {
  return doc(window.db, REPOS_COLLECTION, LOCAIS_DOC_ID);
}

// Escuta os locais em tempo real; cria os padrões na primeira vez
function iniciarListenerLocais() {
  if (estado.listenerLocaisAtivo) return;
  estado.listenerLocaisAtivo = true;

  onSnapshot(refLocais(), async (snap) => {
    if (!snap.exists()) {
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
    await setDoc(refLocais(), {
      locais: { [numero]: limpo },
      atualizadoEm: serverTimestamp()
    }, { merge: true });
    showToast(`Local "${numero} · ${limpo}" criado`, "✅");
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
    await setDoc(refLocais(), {
      locais: { [String(codigo)]: limpo },
      atualizadoEm: serverTimestamp()
    }, { merge: true });
    showToast(`Renomeado para "${limpo}"`, "✅");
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
    await setDoc(refLocais(), {
      locais: { [String(codigo)]: deleteField() },
      atualizadoEm: serverTimestamp()
    }, { merge: true });

    // Se o filtro ativo era esse local, volta pra "Todos"
    if (estado.filtroEstoque === String(codigo)) {
      estado.filtroEstoque = "";
    }
    showToast(`Local "${nome}" excluído`, "🗑️");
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
    if (produto && qtdTotal(produto) <= 0) {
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
    const zerado  = !!produto && qtdTotal(produto) <= 0;
    check.classList.toggle("ativo", marcado);
    check.classList.toggle("bloqueado", !marcado && zerado);
    li.classList.toggle("produto-marcado", marcado);
  });
}

// ── Upload de imagem ─────────────────────────────────────────────
const uploadArea = document.getElementById("uploadArea");
const fileInput  = document.getElementById("fileInput");
const preview    = document.getElementById("uploadPreview");

// Gera duas versões da foto a partir do arquivo escolhido:
//  - thumb: miniatura leve, guardada no documento do produto (usada na lista)
//  - full:  versão maior, guardada na coleção separada (usada ao ampliar)
function comprimirImagem(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = (ev) => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        const desenhar = (tamanhoMax, qualidade) => {
          const scale  = Math.min(1, tamanhoMax / img.width);
          const canvas = document.createElement("canvas");
          canvas.width  = Math.round(img.width  * scale);
          canvas.height = Math.round(img.height * scale);
          canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
          return canvas.toDataURL("image/jpeg", qualidade);
        };

        resolve({
          full:  desenhar(TAMANHO_MAX_IMAGEM, QUALIDADE_IMAGEM),
          thumb: desenhar(TAMANHO_MAX_THUMB,  QUALIDADE_THUMB)
        });
      };
      img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
  });
}

// Gera só a miniatura a partir de uma imagem que já está em base64.
// Usada pela migração dos produtos antigos.
function gerarThumbDeBase64(base64) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onerror = reject;
    img.onload = () => {
      const scale  = Math.min(1, TAMANHO_MAX_THUMB / img.width);
      const canvas = document.createElement("canvas");
      canvas.width  = Math.round(img.width  * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", QUALIDADE_THUMB));
    };
    img.src = base64;
  });
}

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
          && String(antigo.estoque || "") === String(novo.estoque || "");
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
    const imagem       = produto.thumb || produto.imagem || "https://placehold.co/52x52/1a1a24/8888aa?text=?";
    // Uma "pílula" por loja (a selecionada fica destacada) + o total
    const pilulasLojas = LOJAS.map(l => {
      const q      = qtdLojas[l.id] || 0;
      const baixo  = q <= LIMITE_ESTOQUE_BAIXO;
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
    const zerado      = total <= 0;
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
           onerror="this.src='https://placehold.co/52x52/1a1a24/8888aa?text=?'">
      <div class="produto-info">
        <span class="nome-produto">${nomeHtml}</span>
        <span class="quantidade-produto quantidade-lojas" aria-label="Quantidade: ${ariaQtd}">
          ${pilulasLojas}
          <span class="qtd-total">Total: <strong>${total}</strong></span>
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

// ── Busca tolerante ──────────────────────────────────────────────
// Ignora acentos, maiúsculas e pontuação: "Lápis Nº 2" → "lapis no 2"
function normalizarBusca(txt) {
  return String(txt || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Distância de edição limitada (para tolerar 1 letra errada/trocada)
function distanciaAte1(a, b) {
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
const cacheBusca = new WeakMap();
function textoBuscaProduto(p) {
  let c = cacheBusca.get(p);
  if (!c) {
    const nome = normalizarBusca(p.nome);
    c = { nome, palavras: nome.split(" ").filter(Boolean) };
    cacheBusca.set(p, c);
  }
  return c;
}

// 2 = todas as palavras batem exatamente | 1 = bate com errinho | 0 = não bate
function pontuarBusca(p, palavrasBusca) {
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

// Aplica os dois filtros (busca + local de estoque) sobre a lista completa.
// Com busca: os que batem exatamente vêm primeiro, os com errinho depois.
function produtosFiltrados() {
  const termo  = estado.termoBusca;
  const filtro = estado.filtroEstoque;
  const palavrasBusca = termo ? termo.split(" ").filter(Boolean) : [];
  const pontos = new Map();

  const resultado = estado.todosProdutos.filter(p => {
    // Filtro por local de estoque
    if (filtro === "sem") {
      if (nomeEstoque(p.estoque)) return false;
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
  atualizarBotaoLimparBusca();
  renderizarLista(produtosFiltrados());
};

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
  if (estado.filtroEstoque && estado.filtroEstoque !== "sem"
      && !codigos.includes(estado.filtroEstoque)) {
    estado.filtroEstoque = "";
  }

  let html = `<button class="chip-estoque${estado.filtroEstoque === "" ? " ativo" : ""}" data-estoque="">Todos</button>`;

  codigos.forEach(cod => {
    const ativo = estado.filtroEstoque === cod ? " ativo" : "";
    html += `<button class="chip-estoque${ativo}" data-estoque="${escapeHtml(cod)}">${escapeHtml(cod)} · ${escapeHtml(ESTOQUES[cod])}</button>`;
  });

  html += `<button class="chip-estoque${estado.filtroEstoque === "sem" ? " ativo" : ""}" data-estoque="sem">Sem local</button>`;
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
    await batchNovo.commit();

    // A foto em tamanho grande vai pra coleção separada, com o mesmo id.
    // Se falhar, o produto continua cadastrado — só fica sem a foto ampliada.
    if (estado.imagemFull) {
      try {
        await setDoc(doc(window.db, IMAGENS_COLLECTION, ref.id), {
          imagem: estado.imagemFull,
          atualizadoEm: serverTimestamp()
        });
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
    if (dupCodigo) {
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
async function alterarQtdLoja(produto, lojaId, delta, tipo = "ajuste") {
  const batch = writeBatch(window.db);
  batch.update(doc(window.db, "produtos", produto.id), camposDeltaQtd(produto, lojaId, delta));
  registrarMovimento(batch, tipo, [{ produtoId: produto.id, nome: produto.nome, loja: lojaId, delta }]);
  await batch.commit();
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
  if (atual <= 0) { showToast(`Quantidade na ${nomeLoja(loja)} já é zero`, "⚠️"); return; }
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
  abrirModal("modalRemoverQtd");
}

window.fecharModalRemoverQtd = function () {
  fecharModal("modalRemoverQtd");
};

async function confirmarAjusteQtd(tipo) {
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

  try {
    await alterarQtdLoja(estado.produtoAtual.produto, estado.produtoAtual.loja, isAdd ? qtd : -qtd, "ajuste");
    fecharModal("modalRemoverQtd");
    showToast(
      isAdd
        ? `+${qtd} em "${estado.produtoAtual.nome}" (${nomeLoja(estado.produtoAtual.loja)})`
        : `−${qtd} de "${estado.produtoAtual.nome}" (${nomeLoja(estado.produtoAtual.loja)})`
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

// ── Editar produto ────────────────────────────────────────────────
function abrirModalEditar(produto) {
  estado.editarId = produto.id;
  document.getElementById("inputEditarNome").value    = produto.nome;
  document.getElementById("inputEditarBarcode").value = produto.codigoBarras || "";
  document.getElementById("inputEditarEstoque").value = produto.estoque || "";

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

  if (estado.editarFoto.carregando) {
    showToast("Aguarde a imagem terminar de carregar", "⏳");
    return;
  }

  const novasQtds = {};
  let qtdInvalida = false;
  document.querySelectorAll(".input-qtd-editar").forEach(inp => {
    const v = inp.value.trim() === "" ? 0 : parseInt(inp.value, 10);
    if (isNaN(v) || v < 0) qtdInvalida = true;
    novasQtds[inp.dataset.loja] = isNaN(v) ? 0 : v;
  });
  if (qtdInvalida) { showToast("Quantidade inválida", "⚠️"); return; }

  const btn     = document.querySelector("#modalEditar .btn-modal-confirm");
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
      estoque: novoEstoque || ""
    };
    // Só regrava as quantidades se o usuário mudou alguma no modal.
    // Assim, editar nome/foto não desfaz +/− feitos em outro aparelho.
    const original = estado.editarQtdOriginal || {};
    const mudouQtd = LOJAS.some(l => (novasQtds[l.id] || 0) !== (original[l.id] || 0));
    if (mudouQtd) Object.assign(dados, camposQuantidade(novasQtds));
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
    await batchEdit.commit();

    // Foto grande na coleção separada (mesmo id do produto)
    if (foto.alterada) {
      try {
        await setDoc(doc(window.db, IMAGENS_COLLECTION, id), {
          imagem: foto.full,
          atualizadoEm: serverTimestamp()
        });
        estado.cacheImagens[id] = foto.full;
      } catch (e) {
        delete estado.cacheImagens[id];
        console.error("Erro ao salvar a foto ampliada:", e);
        showToast("Produto salvo, mas a foto grande falhou", "⚠️");
      }
    } else if (foto.remover) {
      try {
        await deleteDoc(doc(window.db, IMAGENS_COLLECTION, id));
      } catch (e) {
        console.error("Erro ao apagar a foto ampliada:", e);
      }
      delete estado.cacheImagens[id];
    }

    fecharModal("modalEditar");
    showToast(`"${novoNome}" atualizado!`);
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
  if (!thumbSrc || thumbSrc.includes("placehold.co")) return;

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
  if (confirm(`Excluir "${nome}" do estoque?`)) remover(id, nome);
}

async function remover(id, nome) {
  showLoading("Removendo produto...");
  try {
    const produto = estado.todosProdutos.find(p => p.id === id);
    const batchDel = writeBatch(window.db);
    batchDel.delete(doc(window.db, "produtos", id));
    if (produto) registrarMovimento(batchDel, "exclusao", itensDeQtds(id, nome, qtdLojasDe(produto), -1));
    await batchDel.commit();

    // Apaga também a foto grande da coleção separada (senão fica lixo no banco)
    try {
      await deleteDoc(doc(window.db, IMAGENS_COLLECTION, id));
    } catch (e) {
      console.error("Erro ao apagar a foto ampliada:", e);
    }
    delete estado.cacheImagens[id];

    // Remove o produto de TODAS as listas abertas, de todas as lojas
    // (senão ficaria um item fantasma em outra lista)
    try {
      const listasSnap = await getDocs(collection(window.db, LISTAS_COLLECTION));
      for (const d of listasSnap.docs) {
        const prods = d.data().produtos || {};
        if (prods[id] === undefined) continue;
        try {
          await removerItemReposicao(id, d.id);
        } catch (e) { console.error(`Erro ao limpar produto da lista ${d.id}:`, e); }
      }
    } catch (e) { console.error("Erro ao buscar listas de reposição:", e); }

    // Atualiza o estado local da loja ativa
    if (estado.reposicao[id] !== undefined) {
      delete estado.reposicao[id];
      estado.ordemReposicao = estado.ordemReposicao.filter(x => x !== id);
    }

    showToast(`"${nome}" removido`, "🗑️");
    hideLoading();
  } catch (err) {
    showToast("Erro ao remover", "❌");
    hideLoading();
  }
}

// ── Modal de Reposição ────────────────────────────────────────────
function abrirModalReposicao() {
  if (!listaAtiva()) {
    showToast("Nenhuma lista aberta nesta loja", "⚠️");
    return;
  }
  renderizarModalReposicao();
  abrirModal("modalReposicao");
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
    const estoque    = qtdNaLoja(produto, estado.lojaAtiva);
    const aLevar     = estado.reposicao[produto.id];
    const imagem     = produto.thumb || produto.imagem || "https://placehold.co/40x40/1a1a24/8888aa?text=?";
    const nomeHtml   = escapeHtml(produto.nome);
    const barcode    = produto.codigoBarras ? `⬛ ${escapeHtml(produto.codigoBarras)}` : "(sem código)";
    // Estoque de cada loja (a loja da lista fica destacada)
    const qtdLojas   = qtdLojasDe(produto);
    const pilulas    = LOJAS.map(l => {
      const q = qtdLojas[l.id] || 0;
      const classes = ["qtd-loja-lista"];
      if (l.id === estado.lojaAtiva) classes.push("qtd-loja-ativa");
      if (q <= LIMITE_ESTOQUE_BAIXO) classes.push("estoque-baixo");
      return `<span class="${classes.join(" ")}">${l.nome}: <strong>${q <= 0 ? "0" : q}</strong></span>`;
    }).join("");
    // Loja da lista sem estoque, mas a outra tem: avisa onde buscar
    const outras     = estoque <= 0 ? outrasLojasComEstoque(produto, estado.lojaAtiva) : [];
    const avisoOutra = outras.length
      ? `<span class="tem-em-outra">📦 Tem na ${outras.join(" e na ")}</span>`
      : "";

    const localTag = nomeEstoque(produto.estoque)
      ? `<span class="estoque-tag estoque-tag-${corEstoque(produto.estoque)}">📍 ${escapeHtml(rotuloEstoque(produto.estoque))}</span>`
      : `<span class="estoque-tag estoque-tag-sem">📍 sem local</span>`;

    const div = document.createElement("div");
    div.className = "item-reposicao";
    div.innerHTML = `
      <div class="item-reposicao-topo">
        <span class="item-reposicao-num">${index + 1}.</span>
        <img src="${escapeHtml(imagem)}" class="item-reposicao-img"
             onerror="this.src='https://placehold.co/40x40/1a1a24/8888aa?text=?'"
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
async function finalizarReposicao() {
  const itens = Object.keys(estado.reposicao)
    .map(id => ({
      id,
      qtdLevar: estado.reposicao[id],
      produto: estado.todosProdutos.find(p => p.id === id)
    }))
    .filter(item => item.produto);

  if (itens.length === 0) {
    showToast("Lista vazia", "⚠️");
    return;
  }

  // Monta mensagem de confirmação
  const resumo = itens
    .map(({ produto, qtdLevar }) => `• ${qtdLevar} ${produto.nome}`)
    .join("\n");

  const confirma = confirm(
    `Confirmar saída?\n\nVai ser descontado do estoque da ${nomeLoja(estado.lojaAtiva)}:\n${resumo}\n\nEssa ação não pode ser desfeita.`
  );

  if (!confirma) return;

  const btn     = document.getElementById("btnFinalizarReposicao");
  const spinner = document.getElementById("spinnerFinalizar");
  const texto   = document.getElementById("textoFinalizar");

  btn.disabled = true;
  spinner.classList.add("ativo");
  texto.textContent = "Descontando...";

  try {
    // Marca como ação local pra o listener não disparar o toast de "finalizada em outro dispositivo"
    estado.finalizandoLocal = true;

    // Faz tudo numa única operação atômica (batch): desconta estoque + limpa lista
    const batch = writeBatch(window.db);
    // Desconta da quantidade da loja desta lista
    const lojaLista = estado.lojaAtiva;
    const itensMov = [];
    itens.forEach(({ id, qtdLevar, produto }) => {
      // Nunca desconta mais do que tem na loja (o que aparece na tela)
      const desconto = Math.min(qtdLevar, qtdNaLoja(produto, lojaLista));
      if (desconto <= 0) return;
      batch.update(doc(window.db, "produtos", id), camposDeltaQtd(produto, lojaLista, -desconto));
      itensMov.push({ produtoId: id, nome: produto.nome, loja: lojaLista, delta: -desconto });
    });
    // Um registro só para a lista inteira
    registrarMovimento(batch, "reposicao", itensMov, { lista: nomeListaAtiva() });
    // Apaga a lista no mesmo batch (atomicidade total).
    // O listener percebe que ela sumiu e passa para a próxima lista aberta.
    batch.delete(refReposicao());
    await batch.commit();

    fecharModal("modalReposicao");
    showToast(`${itens.length} produto(s) descontado(s) do estoque!`, "✅");
  } catch (err) {
    estado.finalizandoLocal = false; // reseta a flag em caso de erro
    showToast("Erro ao descontar do estoque", "❌");
    console.error(err);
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

// ZXing: DecodeHintType.POSSIBLE_FORMATS = 2, TRY_HARDER = 3
// (o pacote @zxing/browser não exporta os nomes, só os números)
const ZXING_HINT_FORMATOS = 2;
const ZXING_HINT_CAPRICHAR = 3;

// Formatos que o leitor nativo deste aparelho realmente suporta.
// Alguns Androids têm BarcodeDetector mas não leem nada (lista vazia).
let _formatosNativos = null;
async function formatosNativosSuportados() {
  if (_formatosNativos) return _formatosNativos;
  if (!("BarcodeDetector" in window)) return (_formatosNativos = []);
  try {
    const suportados = await BarcodeDetector.getSupportedFormats();
    _formatosNativos = BARCODE_FORMATS.filter(f => suportados.includes(f));
  } catch {
    _formatosNativos = [];
  }
  return _formatosNativos;
}

// Mensagem clara pra cada motivo de a câmera não abrir
function mensagemErroCamera(err) {
  const nome = err && err.name;
  if (nome === "NotAllowedError" || nome === "SecurityError")
    return "Câmera bloqueada — libere a permissão da câmera nas configurações do navegador";
  if (nome === "NotReadableError" || nome === "TrackStartError" || nome === "AbortError")
    return "A câmera está sendo usada por outro app — feche-o e tente de novo";
  if (nome === "NotFoundError" || nome === "OverconstrainedError")
    return "Nenhuma câmera encontrada neste aparelho";
  return `Não foi possível abrir a câmera (${nome || "erro"})`;
}

async function abrirCamera() {
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
  } catch (err) {
    // Algumas câmeras recusam a resolução pedida: tenta de novo sem exigências
    if (err && (err.name === "OverconstrainedError" || err.name === "NotFoundError")) {
      return await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    }
    throw err;
  }
}

// Todos os scanners da tela, pra garantir que só um usa a câmera por vez
function todosScanners() {
  return [
    [estado.scannerBusca,  "scannerAreaBusca",  "btnBuscaCam"],
    [estado.scannerEditar, "scannerAreaEditar", "btnScanEditar"],
    [estado.scannerAdd,    "scannerAreaAdd",    "btnScanAdd"]
  ];
}

async function iniciarScannerGenerico(scannerState, config) {
  const { areaId, videoId, btnId, onDetect } = config;
  const area  = document.getElementById(areaId);
  const video = document.getElementById(videoId);
  const btn   = document.getElementById(btnId);

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast("Este navegador não libera a câmera — use o Chrome ou o Safari atualizados", "❌");
    return;
  }

  // Fecha qualquer outro scanner aberto (duas câmeras ao mesmo tempo
  // falham em vários celulares)
  for (const [st, a, b] of todosScanners()) {
    if (st !== scannerState && (st.ativo || st.stream)) pararScannerGenerico(st, a, b);
  }

  // Cada abertura ganha um número: se o usuário fechar enquanto a câmera
  // ou o ZXing ainda estão carregando, a abertura antiga não continua.
  const sessao = (scannerState.sessao || 0) + 1;
  scannerState.sessao = sessao;
  const cancelada = () => scannerState.sessao !== sessao;

  btn.classList.add("ativo");
  scannerState.ativo = true;

  let stream;
  try {
    stream = await abrirCamera();
  } catch (err) {
    console.error("Erro ao abrir a câmera:", err);
    if (!cancelada()) {
      pararScannerGenerico(scannerState, areaId, btnId);
      showToast(mensagemErroCamera(err), "❌");
    }
    return;
  }
  if (cancelada()) { stream.getTracks().forEach(t => t.stop()); return; }

  scannerState.stream = stream;
  area.style.display = "block";

  // Uma detecção por abertura: depois de ler, fecha a câmera
  scannerState.detectado = false;
  const callback = (codigo) => {
    if (cancelada() || scannerState.detectado) return;
    scannerState.detectado = true;
    pararScannerGenerico(scannerState, areaId, btnId);
    if (navigator.vibrate) { try { navigator.vibrate(80); } catch {} }
    onDetect(String(codigo).trim());
  };

  try {
    const formatos = await formatosNativosSuportados();
    if (cancelada()) return;

    if (formatos.length > 0) {
      // ── Caminho rápido: API nativa
      video.srcObject = stream;
      video.setAttribute("playsinline", "true"); // garante inline no iOS
      video.muted = true;
      try { await video.play(); } catch (_) {}
      const detector = new BarcodeDetector({ formats: formatos });
      scannerState.interval = setInterval(async () => {
        if (video.readyState < video.HAVE_CURRENT_DATA) return;
        try {
          const barcodes = await detector.detect(video);
          if (barcodes.length > 0) callback(barcodes[0].rawValue);
        } catch (_) {}
      }, SCANNER_INTERVALO_MS);
    } else {
      // ── ZXing — carregado sob demanda
      const ReaderClass = await carregarZXing();
      if (cancelada()) return;
      const dicas = new Map([[ZXING_HINT_CAPRICHAR, true]]);
      const reader = new ReaderClass(dicas, { delayBetweenScanAttempts: 150 });
      const controles = await reader.decodeFromStream(stream, video, (result) => {
        if (result) callback(result.getText());
        // erros de "não encontrou nada nesse frame" são normais — ignoramos
      });
      // Guarda os controles pra conseguir parar a leitura de verdade
      if (cancelada() || scannerState.detectado) { try { controles.stop(); } catch (_) {} return; }
      scannerState.zxingControls = controles;
    }

    const hint = area.querySelector(".scan-hint");
    if (hint) hint.textContent = "Aponte a câmera para o código de barras";
  } catch (err) {
    console.error("Erro no leitor de código de barras:", err);
    if (!cancelada()) {
      pararScannerGenerico(scannerState, areaId, btnId);
      showToast("O leitor de código de barras não carregou — confira a internet e tente de novo", "❌");
    }
  }
}

function pararScannerGenerico(scannerState, areaId, btnId) {
  // Invalida uma abertura que ainda esteja carregando
  scannerState.sessao = (scannerState.sessao || 0) + 1;

  clearInterval(scannerState.interval);
  scannerState.interval = null;

  // Para o loop de leitura do ZXing (sem isso ele continua rodando escondido)
  if (scannerState.zxingControls) {
    try { scannerState.zxingControls.stop(); } catch (_) {}
    scannerState.zxingControls = null;
  }

  if (scannerState.stream) {
    scannerState.stream.getTracks().forEach(t => t.stop());
    scannerState.stream = null;
  }

  const area = document.getElementById(areaId);
  if (area) {
    area.style.display = "none";
    const video = area.querySelector("video");
    if (video) video.srcObject = null;
  }
  const btn = document.getElementById(btnId);
  if (btn) btn.classList.remove("ativo");
  scannerState.ativo = false;
}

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
      const campo = document.getElementById("campoBusca");
      campo.value = codigo;
      window.filtrarProdutos();
      const achou = estado.todosProdutos.some(p => p.codigoBarras && p.codigoBarras.includes(codigo));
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
      const campo = document.getElementById("campoBusca");
      campo.value = codigo;
      estado.termoBusca = normalizarBusca(codigo);
      atualizarBotaoLimparBusca();

      // Limpa o filtro de local pra não esconder o produto escaneado
      estado.filtroEstoque = "";
      document.querySelectorAll(".chip-estoque").forEach(chip => {
        chip.classList.toggle("ativo", chip.dataset.estoque === "");
      });

      const encontrados = estado.todosProdutos.filter(p =>
        p.codigoBarras && p.codigoBarras.includes(codigo)
      );
      renderizarLista(encontrados);

      if (encontrados.length === 0) {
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
  const lerColecao = async (nome) => {
    const snap = await getDocs(collection(window.db, nome));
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

  return { produtos: produtos.length, listas: listas.length, movimentacoes: movimentacoes.length,
           tamanhoMB: Number((json.length / 1024 / 1024).toFixed(1)) };
};

async function fazerBackupPeloBotao() {
  const btn = document.getElementById("btnBackup");
  btn.disabled = true;
  btn.textContent = "💾 Gerando...";
  try {
    const r = await window.baixarBackup();
    showToast(`Backup baixado: ${r.produtos} produtos (${r.tamanhoMB} MB)`, "💾");
  } catch (err) {
    console.error("Erro ao gerar backup:", err);
    showToast("Erro ao gerar o backup", "❌");
  } finally {
    btn.disabled = false;
    btn.textContent = "💾 Backup";
  }
}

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
window.migrarFotos = async function (tamanhoLote = 10) {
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
};

// Mostra quantos produtos ainda faltam migrar, sem alterar nada.
window.statusMigracao = async function () {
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
};

// ── Tela do histórico ────────────────────────────────────────────
const TIPOS_MOV = {
  mais:      "➕ Adicionou 1",
  menos:     "➖ Tirou 1",
  ajuste:    "🔢 Ajuste de quantidade",
  edicao:    "✏️ Quantidade corrigida na edição",
  reposicao: "🛒 Lista de reposição finalizada",
  criacao:   "🆕 Produto cadastrado",
  exclusao:  "🗑 Produto excluído"
};

function formatarDataHora(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "2-digit" }) +
         " " + d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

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
    const lista = m.lista ? ` · ${escapeHtml(m.lista)}` : "";
    return `<div class="mov-item">
        <div class="mov-topo">
          <span class="mov-tipo">${escapeHtml(TIPOS_MOV[m.tipo] || m.tipo)}${lista}</span>
          <span>${escapeHtml(formatarDataHora(m.ms))}</span>
        </div>
        ${linhas}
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

// ── Event Listeners ───────────────────────────────────────────────

// Pequeno atraso antes de filtrar: evita reconstruir a lista inteira
// a cada tecla digitada (importante com muitas fotos na lista).
function debounce(fn, atrasoMs) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), atrasoMs);
  };
}
const filtrarProdutosDebounced = debounce(() => window.filtrarProdutos(), 180);

document.getElementById("btnAdicionar").addEventListener("click", window.adicionarProduto);
document.getElementById("campoBusca").addEventListener("input", filtrarProdutosDebounced);
document.getElementById("campoBusca").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    window.filtrarProdutos();
    e.target.blur(); // esconde o teclado no celular

    // Se o termo parece um código de barras (só dígitos, 8+) e nada foi encontrado, avisa
    const termo = e.target.value.trim();
    const pareceCodigo = /^\d{8,}$/.test(termo);
    if (pareceCodigo) {
      const encontrou = estado.todosProdutos.some(p =>
        p.codigoBarras && p.codigoBarras.includes(termo)
      );
      if (!encontrou) {
        showToast(`Código ${termo} não cadastrado`, "⚠️");
      }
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
    pararScannerGenerico(estado.scannerBusca, "scannerAreaBusca", "btnBuscaCam");
    pararScannerGenerico(estado.scannerAdd, "scannerAreaAdd", "btnScanAdd");
  }
});

// (O banner é atualizado automaticamente pelo listener da lista de reposição
//  assim que o snapshot inicial do Firestore chega.)