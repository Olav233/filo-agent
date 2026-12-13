// System notifications and a Dock badge for events that need attention while
// the window is in the background. Cleared when the window regains focus.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { preferences } from "./preferences.js";
import { watch } from "vue";

// Only the original standalone client needs webview notifications.
const hosted = import.meta.env?.MODE === "core-desktop";
let focused = typeof document === "undefined" || document.hasFocus();
let unseen = 0;
let granted = false;
let permissionCheck;
let generation = 0;

function setBadge(count) {
  getCurrentWindow().setBadgeCount(count || undefined).catch(() => {});
}
function clearBadge() {
  generation++;
  if (unseen) { unseen = 0; setBadge(0); }
}
function seen() {
  focused = true;
  clearBadge();
}
if (!hosted) {
  watch(() => preferences.notify, mode => { if (mode === "off") clearBadge(); });
  window.addEventListener("focus", seen);
  window.addEventListener("blur", () => { focused = false; });
  getCurrentWindow().onFocusChanged(({ payload }) => payload ? seen() : (focused = false)).catch(() => {});
}

// Ask again after a refusal: the user may have enabled notifications in System Settings since.
async function allowed() {
  if (granted) return true;
  permissionCheck ??= (async () => {
    granted = (await isPermissionGranted()) || (await requestPermission()) === "granted";
    return granted;
  })().catch(() => false).finally(() => { permissionCheck = null; });
  return permissionCheck;
}

/** Notify only when the user is looking elsewhere. */
export async function notify(title, body = "") {
  if (hosted || preferences.notify === "off" || focused) return;
  const epoch = generation;
  unseen += 1;
  setBadge(unseen);
  if (await allowed() && generation === epoch && !focused && preferences.notify !== "off") {
    try { sendNotification({ title, body: String(body || "").slice(0, 180) }); } catch {}
  }
}
