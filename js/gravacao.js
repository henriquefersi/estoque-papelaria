// Espera de gravação que não prende a tela sem internet.
// commit(), setDoc(), updateDoc() e deleteDoc() só terminam quando o servidor
// confirma. Sem internet ficam pendentes, mas a gravação local já vale na hora.

export const AVISO_PENDENTE = "Salvo neste aparelho. Vai para o banco quando a internet voltar";

// Devolve "confirmada" se o servidor confirmar no prazo, ou "pendente" se o
// prazo passar. Recusa dentro do prazo: lança o erro. Recusa depois do prazo:
// chama aoRecusar(err).
export function esperarGravacao(promessa, { ms = 4000, aoRecusar } = {}) {
  return new Promise((resolve, reject) => {
    let venceu = false;
    const timer = setTimeout(() => { venceu = true; resolve("pendente"); }, ms);
    promessa.then(
      () => { clearTimeout(timer); resolve("confirmada"); },
      async (err) => {
        clearTimeout(timer);
        if (!venceu) { reject(err); return; }
        try {
          if (aoRecusar) await aoRecusar(err);
          else console.error(err);
        } catch (e) { console.error(e); }
      }
    );
  });
}

// Texto para quando o servidor recusa uma gravação que já parecia salva
export function mensagemGravacaoRecusada(oQue) {
  return `Não foi gravado no banco: ${oQue}.\n\n` +
    `O servidor recusou a gravação. Confira e faça de novo.`;
}
