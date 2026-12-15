// Compressão das fotos dos produtos (foto grande + miniatura), no navegador.
import { QUALIDADE_IMAGEM, TAMANHO_MAX_IMAGEM, TAMANHO_MAX_THUMB, QUALIDADE_THUMB } from "./config.js";

// Gera duas versões da foto a partir do arquivo escolhido:
//  - thumb: miniatura leve, guardada no documento do produto (usada na lista)
//  - full:  versão maior, guardada na coleção separada (usada ao ampliar)
export function comprimirImagem(file) {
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
export function gerarThumbDeBase64(base64) {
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
