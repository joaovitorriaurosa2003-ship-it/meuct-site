// Service worker do MeuCT (CT Integrado).
// 1) Permite "Adicionar a tela inicial" (inclusive no iPhone/Safari) e guarda um cache basico do app.
// 2) Recebe as notificacoes dos avisos da equipe (Firebase Cloud Messaging), mesmo com o app fechado.
// Nao faz cache agressivo de dados: o app sempre busca os dados reais no Firebase pela rede.

importScripts("https://www.gstatic.com/firebasejs/9.23.0/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/9.23.0/firebase-messaging-compat.js");

firebase.initializeApp({
  apiKey: "AIzaSyARvBxwWERljcaAaJsqLZdMstSVIi-6j2g",
  authDomain: "meurh-23fad.firebaseapp.com",
  projectId: "meurh-23fad",
  storageBucket: "meurh-23fad.firebasestorage.app",
  messagingSenderId: "241699999089",
  appId: "1:241699999089:web:cc50293405d6c17db73ad0",
});
// O SDK mostra sozinho a notificacao (titulo, texto, icone) e, ao tocar nela,
// abre o MeuCT direto na pagina de Avisos.
firebase.messaging();

// Notificações que o próprio app mostra quando está aberto na tela (não vêm do Firebase):
// ao tocar, abre o MeuCT na página certa.
self.addEventListener("notificationclick", (event) => {
  const d = event.notification && event.notification.data;
  if (!d || !d.link || d.FCM_MSG) return;
  event.notification.close();
  const alvo = new URL(d.link, self.location.href).href;
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((lista) => {
    const aberta = lista.find((c) => c.url.startsWith(self.location.origin));
    if (aberta) return aberta.focus().then((c) => (c && c.navigate ? c.navigate(alvo) : null)).catch(() => self.clients.openWindow(alvo));
    return self.clients.openWindow(alvo);
  }));
});

const CACHE_NAME = "ct-integrado-cache-v7";
const APP_SHELL = [
  "./index.html",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-192-maskable.png",
  "./icon-512-maskable.png",
  "./apple-touch-icon.png",
  "./favicon.ico"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL.map((u) => new Request(u, { cache: "reload" }))))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

// Abertura rapida: o app abre pela copia guardada no aparelho e, por tras, busca a versao
// publicada e guarda para a proxima vez. O app confere o versao.json ao abrir; se houver versao
// nova, recarrega com ?v=..., e ai o service worker busca na internet primeiro.
// Sem internet, continua abrindo pela copia guardada.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const navegacao = req.mode === "navigate";
  // So a pagina do app usa a copia guardada. Outra pagina aberta direto (dinamica.html, versao.json) nao entra no lugar dela.
  if (navegacao && !/\/(index\.html)?$/.test(url.pathname)) return;
  const doShell = APP_SHELL.some((path) => url.pathname.endsWith(path.replace("./", "")));
  if (!navegacao && !doShell) return;
  const chave = navegacao ? "./index.html" : url.pathname;

  const manifesto = url.pathname.endsWith("/manifest.json");

  const daRede = () => fetch(req, { cache: "no-cache" }).then((response) => {
    if (response && response.ok && (navegacao || manifesto || !url.search)) {
      const copia = response.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(chave, copia));
    }
    return response;
  });

  // Pedido de versao nova (?v=) ou primeira vez: rede primeiro, copia guardada se estiver sem internet.
  // O manifest (nome, icone e se o app gira) tambem vem sempre da rede, para a mudanca chegar a quem ja instalou.
  if (manifesto || (navegacao && url.searchParams.has("v"))) {
    event.respondWith(daRede().catch(() => caches.match(chave)));
    return;
  }
  event.respondWith(
    caches.match(chave).then((guardada) => {
      const atualizar = daRede();
      if (guardada) {
        event.waitUntil(atualizar.catch(() => null));
        return guardada;
      }
      return atualizar.catch(() => caches.match(req));
    })
  );
});
