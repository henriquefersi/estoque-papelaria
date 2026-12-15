// Leitor de código de barras pela câmera.
import { showToast } from "./util.js";
import { BARCODE_FORMATS, SCANNER_INTERVALO_MS } from "./config.js";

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

// Scanners abertos agora (pra garantir que só um usa a câmera por vez):
// estadoDoScanner → [areaId, btnId]
const scannersAbertos = new Map();

export async function iniciarScannerGenerico(scannerState, config) {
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
  for (const [st, [a, b]] of [...scannersAbertos]) {
    if (st !== scannerState) pararScannerGenerico(st, a, b);
  }
  scannersAbertos.set(scannerState, [areaId, btnId]);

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

export function pararScannerGenerico(scannerState, areaId, btnId) {
  scannersAbertos.delete(scannerState);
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
