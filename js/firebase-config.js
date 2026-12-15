// Configuração do Firebase, usada pelo login.html e pelo index.html.
// Estes dados são públicos por natureza (vão pro navegador de qualquer jeito);
// quem protege os dados são as regras em firestore.rules.
export const firebaseConfig = {
  apiKey: "AIzaSyBnFxoOAIn_k1_kWiW0rv7uD2SWsgQytxM",
  authDomain: "estoque-papelaria.firebaseapp.com",
  projectId: "estoque-papelaria",
  storageBucket: "estoque-papelaria.firebasestorage.app",
  messagingSenderId: "406503306850",
  appId: "1:406503306850:web:f6c86c32c328fd896f033b"
};

// Conta única da equipe: no login a pessoa só digita a senha.
// (O mesmo e-mail está nas regras do Firestore.)
export const EMAIL_EQUIPE = "equipe@papelaria.com";

export const FIREBASE_VERSAO = "12.10.0";
