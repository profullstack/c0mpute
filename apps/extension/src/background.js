// Sign-in runs here: the popup closes as soon as a sign-in window takes focus,
// so it asks the service worker, which keeps going and stores the key.
import { pollDeviceLogin, signInOAuth, startDeviceLogin } from "./c0mpute.js";

// The app lives in the side panel: the toolbar button opens it.
chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

let device = null; // the code sign-in in progress: {user_code, verification_uri_complete, expires_at, error?}

async function runDevice() {
  const d = await startDeviceLogin();
  device = { user_code: d.user_code, verification_uri_complete: d.verification_uri_complete, expires_at: Date.now() + (d.expires_in ?? 600) * 1000 };
  chrome.tabs.create({ url: d.verification_uri_complete });
  pollDeviceLogin(d.device_code, { intervalMs: (d.interval ?? 3) * 1000, timeoutMs: (d.expires_in ?? 600) * 1000 })
    .then(() => {
      device = null;
      chrome.runtime.sendMessage({ type: "signed-in" }).catch(() => {});
    })
    .catch((e) => {
      device = { ...device, error: e.message };
    });
  return device;
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    try {
      if (msg?.type === "signin-oauth") {
        await signInOAuth(msg.via === "coinpay" ? "coinpay" : "c0mpute");
        chrome.runtime.sendMessage({ type: "signed-in" }).catch(() => {});
        return reply({ ok: true });
      }
      if (msg?.type === "signin-device") return reply({ ok: true, device: await runDevice() });
      if (msg?.type === "device-status") return reply({ ok: true, device });
      reply({ ok: false, error: "unknown message" });
    } catch (e) {
      reply({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  })();
  return true; // reply asynchronously
});
