import { scanPairing } from "./qr.js";

// The Rune Add Server dialog calls this from its WASM button handler.
let busy = false;
globalThis.__runeScanPairing = async () => {
  if (busy) return null;
  busy = true;
  try {
    return await scanPairing();
  } finally {
    busy = false;
  }
};

const button = document.querySelector("#scan-server");
button?.addEventListener("click", async () => {
  const form = button.form;
  if (!form?.onsubmit || form.querySelector('[type="submit"]').disabled) return;
  const link = await globalThis.__runeScanPairing();
  if (!link || !form.isConnected || !form.getClientRects().length) return;
  const url = form.querySelector("#server");
  const previous = url.value;
  try {
    url.value = link;
    form.requestSubmit();
  } finally {
    if (url.value === link) url.value = previous;
  }
});