export function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  const register = () => {
    navigator.serviceWorker.register("./service-worker.js", { updateViaCache: "none" }).catch(() => {
      document.dispatchEvent(new CustomEvent("franklin:pwa-error"));
    });
  };
  // The PWA module loads after the other optional runtime modules.
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}

export function watchOfflineState(callback) {
  const emit = () => callback(!navigator.onLine);
  window.addEventListener("online", emit);
  window.addEventListener("offline", emit);
  emit();
}
