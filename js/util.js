// Utilidades de tela: carregando, avisos (toast), modais, datas e texto.

// ── UI Utilities ─────────────────────────────────────────────────
export function showLoading(msg = "Carregando...") {
  document.getElementById("loadingMsg").textContent = msg;
  document.getElementById("loadingOverlay").classList.add("ativo");
}

export function hideLoading() {
  document.getElementById("loadingOverlay").classList.remove("ativo");
}

export function showToast(msg, emoji = "✅") {
  const toast = document.getElementById("toast");
  toast.textContent = `${emoji} ${msg}`;
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), 2800);
}

export function abrirModal(id) {
  document.getElementById(id).classList.add("ativo");
}

export function fecharModal(id) {
  document.getElementById(id).classList.remove("ativo");
}

// "03/10 14:30"
export function formatarDataCurta(d = new Date()) {
  return d.toLocaleString("pt-BR", {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"
  }).replace(",", "");
}

// Texto do botão de backup, com há quantos dias foi o último neste aparelho
export function rotuloBackup(ultimoMs, agora = Date.now()) {
  if (!ultimoMs) return "💾 Backup";
  const meiaNoite = (ms) => new Date(ms).setHours(0, 0, 0, 0);
  const dias = Math.max(0, Math.round((meiaNoite(agora) - meiaNoite(ultimoMs)) / 86400000));
  const quando = dias === 0 ? "hoje" : dias === 1 ? "ontem" : `há ${dias} dias`;
  return `💾 Backup (${quando})`;
}

// Escapa texto digitado pelo usuário antes de colocar no HTML
export function escapeHtml(txt) {
  return String(txt ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function formatarDataHora(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "2-digit" }) +
         " " + d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

// Pequeno atraso antes de filtrar: evita reconstruir a lista inteira
// a cada tecla digitada (importante com muitas fotos na lista).
export function debounce(fn, atrasoMs) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), atrasoMs);
  };
}
