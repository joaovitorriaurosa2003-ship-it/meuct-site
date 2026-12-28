// MeuCT: entrar com a digital (ou o rosto) do aparelho.
//
// O aparelho guarda uma chave que só abre com a digital. Aqui fica só a parte pública dela.
// Na entrada, o aparelho assina um desafio; se a assinatura confere, o servidor libera a sessão da pessoa.
// A digital em si nunca sai do aparelho e nunca chega aqui.
//
// Coleções usadas (só o servidor acessa: as regras do Firestore negam tudo que não está listado nelas):
//   ct_digitais/{id da chave}, ct_digital_cfg/segredo, ct_digital_usados/{desafio}
const crypto = require("crypto");
const functions = require("firebase-functions/v1");
const admin = require("firebase-admin");
const { FieldValue, Timestamp } = require("firebase-admin/firestore");

const EMULADOR = process.env.FUNCTIONS_EMULATOR === "true";
const RP_ID = EMULADOR ? "localhost" : "meuct.meianoitesaf.com";
const ORIGEM = EMULADOR ? "http://localhost:8770" : "https://meuct.meianoitesaf.com";
const DESAFIO_MS = 5 * 60 * 1000;
const SENHA_RECENTE_S = 5 * 60;
const MAX_APARELHOS = 10;

const erro = (codigo, texto) => new functions.https.HttpsError(codigo, texto);
const b64u = (b) => Buffer.from(b).toString("base64url");
const texto = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max) : "");

/* Desafio assinado: não grava nada no banco a cada pedido (senão qualquer um encheria a coleção pela internet). */
let segredoLido = null;
async function segredo(db) {
  if (segredoLido) return segredoLido;
  const ref = db.doc("ct_digital_cfg/segredo");
  let s = await ref.get();
  if (!s.exists) {
    try { await ref.create({ valor: crypto.randomBytes(32).toString("base64"), criado_em: FieldValue.serverTimestamp() }); } catch (e) { /* outra instância criou antes */ }
    s = await ref.get();
  }
  segredoLido = Buffer.from(s.data().valor, "base64");
  return segredoLido;
}
function assinar(chave, tipo, uid, corpo) { return crypto.createHmac("sha256", chave).update(tipo + "|" + uid + "|").update(corpo).digest(); }
function criarDesafio(chave, tipo, uid, agora = Date.now()) {
  const corpo = Buffer.alloc(24);
  corpo.writeUIntBE(agora + DESAFIO_MS, 0, 6);
  crypto.randomBytes(18).copy(corpo, 6);
  return b64u(Buffer.concat([corpo, assinar(chave, tipo, uid, corpo)]));
}
function desafioVale(chave, tipo, uid, desafio, agora = Date.now()) {
  const b = Buffer.from(String(desafio || ""), "base64url");
  if (b.length !== 56) return false;
  const corpo = b.subarray(0, 24);
  return crypto.timingSafeEqual(b.subarray(24), assinar(chave, tipo, uid, corpo)) && corpo.readUIntBE(0, 6) > agora;
}
/** Cada desafio vale uma vez só: a segunda tentativa com o mesmo é recusada. */
async function gastarDesafio(db, desafio) {
  const id = crypto.createHash("sha256").update(desafio).digest("hex");
  try { await db.collection("ct_digital_usados").doc(id).create({ expira: Timestamp.fromMillis(Date.now() + DESAFIO_MS) }); }
  catch (e) { throw erro("permission-denied", "Tentativa repetida. Tente de novo."); }
  const velhos = await db.collection("ct_digital_usados").where("expira", "<", Timestamp.now()).limit(20).get().catch(() => null);
  if (velhos) await Promise.all(velhos.docs.map((d) => d.ref.delete().catch(() => null)));
}

async function pessoaPodeEntrar(db, uid) {
  const [conta, perm] = await Promise.all([admin.auth().getUser(uid).catch(() => null), db.collection("ct_usuarios").doc(uid).get()]);
  return !!conta && !conta.disabled && perm.exists;
}

const ACOES = {
  /** Primeiro passo para ativar: exige ter digitado a senha agora há pouco. */
  async ativar_inicio(db, dados, ctx) {
    exigirSenhaRecente(ctx);
    const uid = ctx.auth.uid;
    if (!await pessoaPodeEntrar(db, uid)) throw erro("permission-denied", "Sua conta ainda não tem acesso ao MeuCT.");
    const meus = await db.collection("ct_digitais").where("uid", "==", uid).get();
    if (meus.size >= MAX_APARELHOS) throw erro("resource-exhausted", "Você já tem " + MAX_APARELHOS + " aparelhos com digital. Remova um para ativar outro.");
    return {
      rpId: RP_ID, desafio: criarDesafio(await segredo(db), "ativar", uid), usuario: b64u(Buffer.from(uid)),
      jaTem: meus.docs.map((d) => ({ id: d.id, transportes: d.data().transportes || [] })),
    };
  },
  async ativar_fim(db, dados, ctx) {
    exigirSenhaRecente(ctx);
    const uid = ctx.auth.uid, chave = await segredo(db);
    const { verifyRegistrationResponse } = require("@simplewebauthn/server");
    let r;
    try {
      r = await verifyRegistrationResponse({ response: dados.resposta, expectedChallenge: (d) => desafioVale(chave, "ativar", uid, d), expectedOrigin: ORIGEM, expectedRPID: RP_ID, requireUserVerification: true });
    } catch (e) { functions.logger.warn("Digital: ativação recusada", { uid, motivo: e.message }); }
    if (!r || !r.verified) throw erro("permission-denied", "Não consegui confirmar a digital. Tente de novo.");
    await gastarDesafio(db, desafioDe(dados.resposta));
    const c = r.registrationInfo.credential;
    try {
      await db.collection("ct_digitais").doc(c.id).create({
        uid, chave: Buffer.from(c.publicKey).toString("base64"), contador: c.counter,
        transportes: (Array.isArray(c.transports) ? c.transports : []).filter((t) => typeof t === "string").slice(0, 6),
        aparelho: texto(dados.aparelho, 40) || "Aparelho", criado_em: FieldValue.serverTimestamp(), usado_em: null,
      });
    } catch (e) { throw erro("already-exists", "Este aparelho já estava ativado."); }
    functions.logger.info("Digital ativada", { uid });
    return { id: c.id };
  },
  async entrar_inicio(db) { return { rpId: RP_ID, desafio: criarDesafio(await segredo(db), "entrar", "") }; },
  async entrar_fim(db, dados) {
    const chave = await segredo(db), resp = dados.resposta;
    // A mesma mensagem em todos os casos: não conta para um estranho o que existe e o que não existe.
    const recusar = (motivo) => { functions.logger.warn("Digital: entrada recusada", { motivo }); return erro("permission-denied", "Não consegui entrar com a digital. Use a senha."); };
    if (!resp || typeof resp.id !== "string" || !/^[\w-]{16,1400}$/.test(resp.id)) throw recusar("formato");
    const ref = db.collection("ct_digitais").doc(resp.id);
    const s = await ref.get();
    if (!s.exists) throw erro("not-found", "A digital deste aparelho não está mais ativa. Entre com a senha.");
    const d = s.data();
    const { verifyAuthenticationResponse } = require("@simplewebauthn/server");
    let r;
    try {
      r = await verifyAuthenticationResponse({
        response: resp, expectedChallenge: (x) => desafioVale(chave, "entrar", "", x), expectedOrigin: ORIGEM, expectedRPID: RP_ID, requireUserVerification: true,
        credential: { id: resp.id, publicKey: new Uint8Array(Buffer.from(d.chave, "base64")), counter: d.contador || 0, transports: d.transportes },
      });
    } catch (e) { throw recusar(e.message); }
    if (!r.verified) throw recusar("assinatura");
    const dono = resp.response && resp.response.userHandle;
    if (dono && Buffer.from(dono, "base64url").toString() !== d.uid) throw recusar("dono");
    await gastarDesafio(db, desafioDe(resp));
    if (!await pessoaPodeEntrar(db, d.uid)) throw recusar("conta sem acesso");
    let token;
    try { token = await admin.auth().createCustomToken(d.uid); }
    catch (e) { functions.logger.error("Digital: falta a permissão de criar tokens (Service Account Token Creator)", { erro: e.message }); throw erro("failed-precondition", "A entrada com digital ainda não foi liberada no servidor. Use a senha."); }
    await ref.update({ contador: r.authenticationInfo.newCounter, usado_em: FieldValue.serverTimestamp() });
    functions.logger.info("Entrou com digital", { uid: d.uid });
    return { token };
  },
  async listar(db, dados, ctx) {
    exigirLogin(ctx);
    const q = await db.collection("ct_digitais").where("uid", "==", ctx.auth.uid).get();
    const ms = (t) => (t && t.toMillis ? t.toMillis() : 0);
    return { aparelhos: q.docs.map((x) => ({ id: x.id, aparelho: x.data().aparelho, criado: ms(x.data().criado_em), usado: ms(x.data().usado_em) })).sort((a, b) => b.criado - a.criado) };
  },
  async remover(db, dados, ctx) {
    exigirLogin(ctx);
    if (typeof dados.id !== "string" || !/^[\w-]{16,1400}$/.test(dados.id)) throw erro("invalid-argument", "Aparelho inválido.");
    const ref = db.collection("ct_digitais").doc(dados.id), s = await ref.get();
    if (s.exists) {
      if (s.data().uid !== ctx.auth.uid) throw erro("permission-denied", "Este aparelho não é seu.");
      await ref.delete();
      functions.logger.info("Digital removida", { uid: ctx.auth.uid });
    }
    return { ok: true };
  },
};
function exigirLogin(ctx) { if (!ctx.auth) throw erro("unauthenticated", "Entre no MeuCT primeiro."); }
function exigirSenhaRecente(ctx) {
  exigirLogin(ctx);
  const t = ctx.auth.token;
  if ((t.firebase || {}).sign_in_provider !== "password" || Date.now() / 1000 - (t.auth_time || 0) > SENHA_RECENTE_S) throw erro("failed-precondition", "Digite sua senha de novo para ativar a digital.");
}
function desafioDe(resposta) { return JSON.parse(Buffer.from(resposta.response.clientDataJSON, "base64url").toString()).challenge; }

exports.digital = functions
  .region("southamerica-east1")
  .runWith({ maxInstances: 3, timeoutSeconds: 30, memory: "256MB" })
  .https.onCall(async (dados, ctx) => {
    const acao = dados && typeof dados.acao === "string" && Object.prototype.hasOwnProperty.call(ACOES, dados.acao) ? ACOES[dados.acao] : null;
    if (!acao) throw erro("invalid-argument", "Pedido inválido.");
    try { return await acao(admin.firestore(), dados, ctx); }
    catch (e) {
      if (e instanceof functions.https.HttpsError) throw e;
      functions.logger.error("Digital: erro", { acao: dados.acao, erro: e.message });
      throw erro("internal", "Não consegui agora. Tente de novo ou use a senha.");
    }
  });
exports._teste = { criarDesafio, desafioVale };
