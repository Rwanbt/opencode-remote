// Pairing QR scanner for the mobile web shell. Frames stay on the device: this module only
// calls getUserMedia, never the network, and never renders the pairing code.
// `qr.css` is appended to `index.html` next to `mobile.css` at build time.
import {parsePairingInput} from './boot-pairing.js';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const PAIR_CODE = /^[A-Za-z0-9_-]+$/;
const KEY_EVENTS = ['keydown', 'keyup', 'keypress'];
const SCAN_INTERVAL_MS = 160;
const SCAN_MAX_WIDTH = 640;

// HTTPS only, plus plain HTTP on loopback. Credentials, query and fragment are refused so the
// normalized base can be stored and replayed as-is.
function normalizedBase(raw) {
  if (typeof raw !== 'string') return null;
  let url;
  try { url = new URL(raw.trim()); } catch { return null; }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) return null;
  return url.origin + url.pathname.replace(/\/+$/, '');
}

function usablePairing(parsed) {
  if (!parsed || typeof parsed.code !== 'string' || !PAIR_CODE.test(parsed.code)) return null;
  const urls = [];
  for (const raw of Array.isArray(parsed.urls) ? parsed.urls : []) {
    const base = normalizedBase(raw);
    if (base && !urls.includes(base)) urls.push(base);
  }
  return urls.length ? {urls, code: parsed.code} : null;
}

async function qrDetector() {
  if (typeof BarcodeDetector !== 'function') return null;
  try {
    const formats = await BarcodeDetector.getSupportedFormats();
    return formats.includes('qr_code') ? new BarcodeDetector({formats: ['qr_code']}) : null;
  } catch { return null; }
}

function cameraError(error) {
  const name = error && error.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Accès caméra refusé. Autorisez la caméra dans les paramètres Android de opencode rune remote.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'Aucune caméra utilisable sur cet appareil.';
  if (name === 'NotReadableError' || name === 'AbortError') return 'La caméra est occupée par une autre application.';
  return 'Caméra indisponible.';
}

// Resolves with a validated pairing link (URL or JSON string), or null when the user cancels
// or the camera/decoder is unavailable.
export async function scanPairing() {
  const dialog = document.createElement('dialog');
  dialog.id = 'qr-pairing';
  dialog.innerHTML = `
    <h2>Scanner le QR code</h2>
    <div class="qr-scan">
      <video playsinline muted autoplay aria-label="Aperçu caméra"></video>
      <p class="qr-status" role="status">Placez le QR code d’appairage dans le cadre.</p>
    </div>
    <div class="qr-confirm" hidden>
      <p>Confirmez le serveur d’appairage :</p>
      <ul class="qr-hosts"></ul>
      <div class="actions">
        <button type="button" class="quiet qr-cancel">Annuler</button>
        <button type="button" data-use>Utiliser</button>
      </div>
    </div>
    <div class="actions qr-actions">
      <button type="button" class="quiet qr-cancel">Annuler</button>
    </div>
  `;
  document.body.append(dialog);

  const video = dialog.querySelector('video');
  const status = dialog.querySelector('.qr-status');
  const scanStep = dialog.querySelector('.qr-scan');
  const confirmStep = dialog.querySelector('.qr-confirm');
  const hosts = dialog.querySelector('.qr-hosts');
  const useButton = dialog.querySelector('[data-use]');
  const footer = dialog.querySelector('.qr-actions');

  let settle;
  const result = new Promise(resolve => { settle = resolve; });
  let stream = null;
  let frame = 0;
  let stopped = false;
  let busy = false;
  let lastScan = 0;
  let link = null;
  let finished = false;

  const say = (text, isError = false) => {
    status.textContent = text;
    status.classList.toggle('error', isError);
  };

  const stopCamera = () => {
    stopped = true;
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    for (const track of stream ? stream.getTracks() : []) track.stop();
    stream = null;
    video.srcObject = null;
  };

  function blockKeys(event) {
    if (event.target === dialog || dialog.contains(event.target)) {
      event.stopPropagation();
      event.stopImmediatePropagation();
    }
  }

  const onHidden = () => { if (document.hidden) finish(null); };
  document.addEventListener('visibilitychange', onHidden);
  const finish = value => {
    document.removeEventListener('visibilitychange', onHidden);
    if (finished) return;
    finished = true;
    stopCamera();
    for (const type of KEY_EVENTS) window.removeEventListener(type, blockKeys, true);
    if (dialog.open) dialog.close();
    dialog.remove();
    settle(value);
  };

  for (const type of KEY_EVENTS) window.addEventListener(type, blockKeys, true);
  dialog.addEventListener('cancel', event => { event.preventDefault(); finish(null); });
  dialog.addEventListener('close', () => finish(null));
  dialog.addEventListener('click', event => { if (event.target === dialog) finish(null); });
  for (const button of dialog.querySelectorAll('.qr-cancel')) button.addEventListener('click', () => finish(null));
  useButton.addEventListener('click', () => { if (link) finish(link); });

  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');

  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    video.hidden = true;
    say('Le scan nécessite HTTPS et l’accès à la caméra.', true);
    return result;
  }

  let detector = await qrDetector();
  if (finished) return result;
  if (!detector && typeof globalThis.jsQR !== 'function') {
    video.hidden = true;
    say('Lecteur QR indisponible sur cet appareil.', true);
    return result;
  }

  try {
    stream = await navigator.mediaDevices.getUserMedia({audio: false, video: {facingMode: {ideal: 'environment'}}});
  } catch (error) {
    video.hidden = true;
    say(cameraError(error), true);
    return result;
  }
  if (finished) { stopCamera(); return result; }
  video.srcObject = stream;
  try { await video.play(); } catch {
    stopCamera();
    video.hidden = true;
    say("Impossible de démarrer la caméra.", true);
    return result;
  }

  const accept = raw => {
    const pairing = usablePairing(parsePairingInput(raw));
    if (!pairing) {
      say('QR code non reconnu. Scannez le QR d’appairage affiché par OpenCode.', true);
      return;
    }
    stopCamera();
    link = raw.trim().startsWith('{')
      ? JSON.stringify({urls: pairing.urls, code: pairing.code})
      : pairing.urls[0] + '/auth/connect/' + pairing.code;
    scanStep.hidden = true;
    footer.hidden = true;
    hosts.replaceChildren(...pairing.urls.map(url => {
      const item = document.createElement('li');
      item.textContent = url;
      return item;
    }));
    confirmStep.hidden = false;
    say('');
  };

  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', {willReadFrequently: true});
  const tick = async now => {
    if (stopped) return;
    frame = requestAnimationFrame(tick);
    if (busy || now - lastScan < SCAN_INTERVAL_MS || !video.videoWidth || video.readyState < 2) return;
    lastScan = now;
    busy = true;
    let value = null;
    try {
      if (detector) value = (await detector.detect(video))[0]?.rawValue || null;
      else if (context) {
        const scale = Math.min(1, SCAN_MAX_WIDTH / video.videoWidth);
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const image = context.getImageData(0, 0, canvas.width, canvas.height);
        value = globalThis.jsQR(image.data, image.width, image.height)?.data || null;
      }
    } catch {
      if (typeof globalThis.jsQR === 'function') detector = null;
      value = null;
    } finally {
      busy = false;
    }
    if (value && !stopped) accept(value);
  };
  frame = requestAnimationFrame(tick);

  return result;
}
