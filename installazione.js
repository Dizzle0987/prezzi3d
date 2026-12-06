const installButton = document.querySelector("#install-app");
let installPrompt;

window.addEventListener("beforeinstallprompt", event => {
  event.preventDefault();
  installPrompt = event;
  installButton.hidden = false;
});

installButton.addEventListener("click", async () => {
  if (!installPrompt) return;
  const prompt = installPrompt;
  installPrompt = null;
  installButton.hidden = true;
  try { await prompt.prompt(); }
  catch { /* Installation remains available in the browser menu. */ }
});

window.addEventListener("appinstalled", () => {
  installPrompt = null;
  installButton.hidden = true;
});

if (window.isSecureContext && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("./service-worker.js").catch(error => {
    console.warn("Service worker di Prezzi3D non attivo.", error);
  });
}
