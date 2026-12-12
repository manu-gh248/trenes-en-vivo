// Service worker: recibe los avisos aunque la app esté cerrada y el iPhone bloqueado.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "Trenes en vivo", body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "Trenes en vivo";
  const options = {
    body: data.body || "",
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    data: { url: "/" },
    silent: false,
    // Los avisos importantes se quedan en pantalla hasta que los toques (donde se admita).
    requireInteraction: !!data.important,
  };
  if (data.tag) {
    options.tag = data.tag;
    // Si sustituye a otro aviso con la misma etiqueta, que vuelva a sonar.
    options.renotify = true;
  }
  event.waitUntil(Promise.all([
    // Siempre mostramos el aviso del sistema (iOS lo exige para cada push).
    self.registration.showNotification(title, options),
    // Y si la app está abierta, se lo contamos: con la app delante, iOS
    // puede no hacer sonar el aviso, así que la app lo hace sonar ella misma.
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      for (const w of wins) w.postMessage({ type: "push", title, body: data.body || "", tag: data.tag || "", important: !!data.important });
    }),
  ]));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      for (const w of wins) if ("focus" in w) return w.focus();
      return self.clients.openWindow(event.notification.data?.url || "/");
    }),
  );
});
