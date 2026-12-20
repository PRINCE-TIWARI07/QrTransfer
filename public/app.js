const $ = (selector, root = document) => root.querySelector(selector);

const HEADER_BYTES = 14;
const MOBILE = /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const CHANNELS = MOBILE ? 3 : 4;
const CHUNK_SIZE = 64 * 1024;
// Keep a small read-ahead so file reads are already done by the time a data
// channel has room, while still bounding the amount of memory in flight.
const PREFETCH_CHUNKS = 16;
const BUFFER_HIGH = 2 * 1024 * 1024;
const BUFFER_LOW = 512 * 1024;

const state = {
  role: null,
  id: null,
  signalingOrigin: location.origin,
  joinOrigin: location.origin,
  ws: null,
  pc: null,
  control: null,
  bulk: [],
  files: [],
  total: 0,
  totalFiles: 0,
  sent: 0,
  received: 0,
  start: 0,
  worker: null,
  queue: [],
  requestedChunks: 0,
  sourceDone: false,
  sendFinished: false,
  transferReady: false,
  receiving: new Map(),
  expectedChannels: 0,
  pendingCandidates: [],
  signalChain: Promise.resolve(),
  ui: null,
  progressBytes: 0,
  lastStatsAt: 0,
  pickerShown: false,
  receiverReadyShown: false,
  completed: false,
  failed: false,
};

const app = $('#app');
let configReady = Promise.resolve();
let joinOriginReady = Promise.resolve();
let raf = 0;

const fmt = n => n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`;
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

/* -------------------------------------------------------------------------- */
/* Screens                                                                    */
/* -------------------------------------------------------------------------- */

function renderHome() {
  app.innerHTML = `
    <p class="eyebrow">Step 1 · Start</p>
    <h1>Send files directly.</h1>
    <p class="lede">Move files between devices over an encrypted peer-to-peer connection. Nothing is stored in the cloud.</p>
    <div class="steps">
      <span><b>1</b> Create</span>
      <span><b>2</b> Scan</span>
      <span><b>3</b> Send</span>
    </div>
    <button class="button" id="create">Create transfer</button>
    <p class="hint">Already have a link or QR code? It will connect automatically.</p>`;
  $('#create').onclick = createSession;
}

function renderSenderWaiting() {
  const joinUrl = `${state.joinOrigin}/?join=${encodeURIComponent(state.id)}`;
  app.innerHTML = `
    <div class="connect-layout">
      <div class="qr" id="qr"></div>
      <div class="connect-info">
        <p class="eyebrow">Step 2 · Connect</p>
        <h1>Scan to connect</h1>
        <p class="lede">Scan this code with the other device, or open the link below on the same Wi-Fi.</p>
        <p class="status"><span class="dot"></span> Waiting for receiver…</p>
        <div class="link-box">
          <code id="join-link">${escapeHtml(joinUrl)}</code>
          <button class="copy-button" id="copy-link" type="button">Copy</button>
        </div>
        <p class="hint">This session expires in 10 minutes.</p>
      </div>
    </div>
    <div class="actions">
      <button class="button ghost" id="cancel">Cancel</button>
    </div>`;
  $('#cancel').onclick = () => { location.href = '/'; };
  $('#copy-link').onclick = async () => {
    const button = $('#copy-link');
    const copied = await copyText(joinUrl);
    if (!button) return;
    button.textContent = copied ? 'Copied' : 'Copy';
    if (copied) setTimeout(() => { const current = $('#copy-link'); if (current) current.textContent = 'Copy'; }, 1600);
  };

  loadQrCode()
    .then(QRCode => {
      const target = $('#qr');
      if (!target) return;
      new QRCode(target, { text: joinUrl, width: 220, height: 220, correctLevel: QRCode.CorrectLevel.M });
    })
    .catch(() => {
      const target = $('#qr');
      if (target) target.innerHTML = `<p class="hint">QR code unavailable. Use the link below.</p>`;
    });
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}

  try {
    const input = document.createElement('textarea');
    input.value = text;
    input.setAttribute('readonly', '');
    input.style.position = 'fixed';
    input.style.opacity = '0';
    document.body.appendChild(input);
    input.select();
    const copied = document.execCommand('copy');
    input.remove();
    return copied;
  } catch {
    return false;
  }
}

function renderReceiverWaiting() {
  app.innerHTML = `
    <p class="eyebrow">Step 2 · Connect</p>
    <h1>Joining session…</h1>
    <p class="lede">Connecting to the sender. Keep this page open.</p>
    <p class="status"><span class="dot"></span> Waiting for the sender</p>`;
}

function renderReceiverReady() {
  app.innerHTML = `
    <p class="eyebrow">Connected</p>
    <h1>Ready to receive</h1>
    <p class="lede">Waiting for the sender to choose files.</p>
    <p class="status"><span class="dot"></span> Peer connection ready</p>`;
}

function renderPicker() {
  app.innerHTML = `
    <p class="eyebrow">Step 3 · Send</p>
    <h1>Choose files</h1>
    <p class="lede">Select the files you want to send.</p>
    <label class="drop" id="drop">
      <input id="files" type="file" multiple>
      <span class="drop-title">Click to browse</span>
      <span class="hint">or drop files here</span>
    </label>
    <div id="selection" class="selection" hidden></div>
    <button class="button" id="send" disabled>Send files</button>`;

  const drop = $('#drop');
  const input = $('#files');
  input.addEventListener('change', () => {
    selectFiles(input.files);
    input.value = '';
  });

  for (const type of ['dragenter', 'dragover']) {
    drop.addEventListener(type, event => {
      event.preventDefault();
      drop.classList.add('drag');
    });
  }
  for (const type of ['dragleave', 'drop']) {
    drop.addEventListener(type, event => {
      event.preventDefault();
      drop.classList.remove('drag');
    });
  }
  drop.addEventListener('drop', event => selectFiles(event.dataTransfer.files));
}

function renderProgress(title, fileName) {
  cancelProgressFrame();
  app.innerHTML = `
    <p class="eyebrow">Transferring</p>
    <h1 id="title">${escapeHtml(title)}</h1>
    <p class="lede" id="active">${escapeHtml(fileName || '')}</p>
    <div class="progress"><i id="bar"></i></div>
    <p class="progress-text"><span id="percent">0%</span><span id="count">0 B of ${fmt(state.total)}</span></p>
    <div class="metrics"><span id="speed">Starting…</span><span id="eta"></span></div>`;
  state.ui = {
    title: $('#title'),
    active: $('#active'),
    bar: $('#bar'),
    percent: $('#percent'),
    count: $('#count'),
    speed: $('#speed'),
    eta: $('#eta'),
  };
  state.progressBytes = 0;
  state.lastStatsAt = 0;
  updateProgress(0);
}

function renderComplete(title, text) {
  if (state.completed) return;
  state.completed = true;
  cancelProgressFrame();
  state.ui = null;
  state.worker?.terminate();
  state.worker = null;
  app.innerHTML = `
    <p class="eyebrow">Done</p>
    <div class="check">✓</div>
    <h1>${escapeHtml(title)}</h1>
    <p class="lede">${escapeHtml(text)}</p>
    <button class="button" id="restart">Start another transfer</button>`;
  $('#restart').onclick = () => { location.href = '/'; };
}

function fail(message) {
  if (state.failed || state.completed) return;
  state.failed = true;
  cancelProgressFrame();
  state.ui = null;
  state.worker?.terminate();
  state.worker = null;
  state.queue = [];
  try { state.ws?.close(); } catch {}
  try { state.pc?.close(); } catch {}
  state.pc = null;
  app.innerHTML = `
    <h1>Something went wrong</h1>
    <p class="error">${escapeHtml(message)}</p>
    <button class="button" id="retry">Try again</button>`;
  $('#retry').onclick = () => { location.href = '/'; };
}

/* -------------------------------------------------------------------------- */
/* Session + signaling                                                        */
/* -------------------------------------------------------------------------- */

async function loadConfig() {
  try {
    const response = await fetch('/api/config', { cache: 'no-store' });
    if (!response.ok) return;
    const { signalingOrigin } = await response.json();
    if (signalingOrigin) state.signalingOrigin = String(signalingOrigin).replace(/\/$/, '');
  } catch {
    // Local Express development serves the frontend and signaling from one origin.
  }
}

async function loadJoinOrigin() {
  const host = location.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]' && host !== '::1') return;
  try {
    const response = await fetch('/network', { cache: 'no-store' });
    if (!response.ok) return;
    const { origin } = await response.json();
    if (origin) state.joinOrigin = String(origin).replace(/\/$/, '');
  } catch {
    // Fall back to the current origin if LAN detection is unavailable.
  }
}

async function createSession() {
  const button = $('#create');
  if (button) {
    button.disabled = true;
    button.textContent = 'Creating…';
  }

  try {
    await Promise.all([configReady, joinOriginReady]);
    const response = await fetch(`${state.signalingOrigin}/session`, { method: 'POST' });
    if (!response.ok) throw new Error(`The signaling service returned HTTP ${response.status}.`);
    const { id } = await response.json();
    if (!id) throw new Error('The signaling service returned an invalid session.');
    state.id = id;
    state.role = 'sender';
    history.replaceState({}, '', `/?session=${encodeURIComponent(id)}`);
    renderSenderWaiting();
    connectSignal();
  } catch (error) {
    fail(`Could not create a transfer. ${error.message}`);
  }
}

function connectSignal() {
  const endpoint = new URL('/signal', state.signalingOrigin);
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
  endpoint.searchParams.set('session', state.id);
  endpoint.searchParams.set('role', state.role);

  const ws = new WebSocket(endpoint);
  state.ws = ws;

  ws.onmessage = event => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }

    // Run signaling steps in order. This prevents an ICE candidate from being
    // applied before the description that it belongs to.
    state.signalChain = state.signalChain
      .then(() => handleSignal(message))
      .catch(error => {
        console.error(error);
        fail('The peer connection could not be established.');
      });
  };

  ws.onclose = () => {
    if (state.failed || state.completed) return;
    // Signaling is only needed until the peer connection is established.
    if (!state.pc || state.pc.connectionState !== 'connected') fail('The signaling connection closed.');
  };
}

function signal(message) {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(message));
}

async function handleSignal(message) {
  if (state.failed) return;

  if (message.type === 'error') return fail(message.message || 'This transfer session has expired.');
  if (message.type === 'peer-joined') return setupPeer();

  if (message.type === 'offer') {
    await setupPeer();
    await state.pc.setRemoteDescription(message);
    await flushCandidates();
    const answer = await state.pc.createAnswer();
    await state.pc.setLocalDescription(answer);
    signal(answer);
    return;
  }

  if (message.type === 'answer') {
    if (!state.pc) return;
    await state.pc.setRemoteDescription(message);
    await flushCandidates();
    return;
  }

  if (message.type === 'candidate') {
    if (!state.pc || !state.pc.remoteDescription) {
      state.pendingCandidates.push(message.candidate);
      return;
    }
    try { await state.pc.addIceCandidate(message.candidate); } catch {}
    return;
  }

  if (message.type === 'peer-left') {
    fail('The other device disconnected. Create a new transfer to try again.');
  }
}

async function flushCandidates() {
  if (!state.pc || !state.pc.remoteDescription) return;
  const candidates = state.pendingCandidates;
  state.pendingCandidates = [];
  for (const candidate of candidates) {
    try { await state.pc.addIceCandidate(candidate); } catch {}
  }
}

async function setupPeer() {
  if (state.pc) return;

  const pc = new RTCPeerConnection({
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    bundlePolicy: 'max-bundle',
  });
  state.pc = pc;

  pc.onicecandidate = event => {
    if (event.candidate) signal({ type: 'candidate', candidate: event.candidate });
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') {
      fail('The direct connection failed. A TURN relay may be required on this network.');
    }
  };

  pc.ondatachannel = event => bindChannel(event.channel);

  if (state.role === 'sender') {
    bindChannel(pc.createDataChannel('control', { ordered: true }));
    for (let i = 0; i < CHANNELS; i++) bindChannel(pc.createDataChannel(`bulk-${i}`, { ordered: true }));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    signal(offer);
  }
}

/* -------------------------------------------------------------------------- */
/* Data channels                                                              */
/* -------------------------------------------------------------------------- */

function bindChannel(channel) {
  channel.binaryType = 'arraybuffer';

  if (channel.label === 'control') {
    state.control = channel;
    channel.onmessage = event => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      controlMessage(message);
    };
  } else {
    channel.bufferedAmountLowThreshold = BUFFER_LOW;
    channel.onmessage = event => receiveChunk(event.data);
    channel.onbufferedamountlow = pump;
    state.bulk.push(channel);
  }

  channel.onopen = checkReady;
  // A remote channel can already be open by the time it is bound.
  if (channel.readyState === 'open') checkReady();
}

function checkReady() {
  if (!state.control || state.control.readyState !== 'open') return;

  if (state.role === 'sender') {
    if (state.pickerShown) return;
    if (state.bulk.length < CHANNELS || !state.bulk.every(channel => channel.readyState === 'open')) return;
    state.pickerShown = true;
    sendControl({ type: 'CHANNELS', count: state.bulk.length });
    renderPicker();
    return;
  }

  if (state.receiverReadyShown || !state.expectedChannels) return;
  if (state.bulk.length < state.expectedChannels || !state.bulk.every(channel => channel.readyState === 'open')) return;
  state.receiverReadyShown = true;
  renderReceiverReady();
}

function sendControl(message) {
  if (state.control?.readyState !== 'open') return false;
  try {
    state.control.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

function controlMessage(message) {
  if (state.failed) return;

  if (message.type === 'CHANNELS') {
    state.expectedChannels = message.count;
    checkReady();
    return;
  }

  if (message.type === 'TRANSFER_START') {
    state.total = message.totalBytes || 0;
    state.totalFiles = message.totalFiles || 0;
    state.received = 0;
    state.start = performance.now();
    state.completed = false;
    state.receiving.clear();
    renderProgress('Receiving files', message.files?.[0]?.name || 'Preparing files');

    for (const file of message.files || []) {
      state.receiving.set(file.id, { ...file, chunks: new Map(), received: 0, complete: false });
      if (file.size === 0) finishFile(file.id);
    }

    sendControl({ type: 'RECEIVER_READY' });
    return;
  }

  if (message.type === 'RECEIVER_READY' && state.role === 'sender') {
    state.transferReady = true;
    state.start = performance.now();
    pump();
  }
}

/* -------------------------------------------------------------------------- */
/* Sending                                                                    */
/* -------------------------------------------------------------------------- */

function selectFiles(fileList) {
  state.files = [...fileList];
  state.total = state.files.reduce((sum, file) => sum + file.size, 0);

  const selection = $('#selection');
  const send = $('#send');
  if (!selection || !send) return;

  if (!state.files.length) {
    selection.hidden = true;
    selection.innerHTML = '';
    send.disabled = true;
    return;
  }

  selection.hidden = false;
  selection.innerHTML = `
    <div class="files">${state.files.map(file => `
      <div class="file"><span class="file-name">${escapeHtml(file.name)}</span><span class="file-size">${fmt(file.size)}</span></div>`).join('')}
    </div>
    <p class="summary">${state.files.length} file${state.files.length === 1 ? '' : 's'} · ${fmt(state.total)}</p>`;
  send.disabled = false;
  send.onclick = startTransfer;
}

function startTransfer() {
  if (!state.files.length || state.control?.readyState !== 'open') return;

  state.sent = 0;
  state.start = performance.now();
  state.queue = [];
  state.requestedChunks = 0;
  state.sourceDone = false;
  state.sendFinished = false;
  state.transferReady = false;
  state.completed = false;
  state.totalFiles = state.files.length;
  renderProgress('Sending files', state.files[0].name);

  const metadata = state.files.map((file, id) => ({
    id,
    name: file.name,
    size: file.size,
    type: file.type,
    lastModified: file.lastModified,
  }));

  if (!sendControl({ type: 'TRANSFER_START', totalFiles: metadata.length, totalBytes: state.total, files: metadata })) {
    fail('The receiver disconnected before the transfer could start.');
    return;
  }

  // Start reading immediately. The receiver normally signals readiness within
  // one round trip, so the first chunks are already waiting by then.
  beginTransfer();
}

function beginTransfer() {
  if (state.worker) return;

  const worker = new Worker('/chunk-worker.js');
  state.worker = worker;

  worker.onerror = () => fail('Could not read the selected files.');
  worker.onmessage = event => {
    const data = event.data;

    if (data.type === 'error') {
      fail(data.message || 'Could not read a file.');
      return;
    }

    if (data.type === 'chunk') {
      state.requestedChunks = Math.max(0, state.requestedChunks - 1);
      state.queue.push(data);
      pump();
      return;
    }

    if (data.type === 'done') {
      state.sourceDone = true;
      state.requestedChunks = 0;
      pump();
    }
  };

  worker.postMessage({
    type: 'files',
    files: state.files.map((file, id) => ({ file, id, offset: 0 })),
    chunkSize: CHUNK_SIZE,
  });
  pump();
}

function bestChannel() {
  let best = null;
  let lowest = BUFFER_HIGH;
  for (const channel of state.bulk) {
    if (channel.readyState !== 'open') continue;
    const buffered = channel.bufferedAmount;
    if (buffered < lowest) {
      lowest = buffered;
      best = channel;
    }
  }
  return best;
}

function pump() {
  if (!state.worker) return;

  if (state.transferReady) {
    while (state.queue.length) {
      const channel = bestChannel();
      if (!channel) break;
      const chunk = state.queue.shift();
      try {
        channel.send(chunk.buffer);
        state.sent += chunk.bytes;
        updateProgress(state.sent);
      } catch {
        state.queue.unshift(chunk);
        break;
      }
    }
  }

  if (!state.sourceDone) {
    const room = PREFETCH_CHUNKS - state.queue.length - state.requestedChunks;
    if (room > 0) {
      state.requestedChunks += room;
      state.worker.postMessage({ type: 'next', count: room });
    }
  } else if (state.transferReady && !state.queue.length) {
    finishSend();
  }
}

function finishSend() {
  if (state.sendFinished) return;
  state.sendFinished = true;
  state.worker?.terminate();
  state.worker = null;
  state.queue = [];
  sendControl({ type: 'TRANSFER_COMPLETE' });
  renderComplete('Files sent', 'The receiver is saving them now.');
}

/* -------------------------------------------------------------------------- */
/* Receiving                                                                  */
/* -------------------------------------------------------------------------- */

function receiveChunk(buffer) {
  if (state.failed || state.completed) return;
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength <= HEADER_BYTES) return;

  const view = new DataView(buffer);
  const id = view.getUint16(0);
  const offset = Number(view.getBigUint64(2));
  const length = view.getUint32(10);
  if (!Number.isSafeInteger(offset) || length === 0 || length !== buffer.byteLength - HEADER_BYTES) return;

  const item = state.receiving.get(id);
  if (!item || offset + length > item.size || item.chunks.has(offset)) return;

  // Keep a view over the received buffer instead of copying every chunk.
  item.chunks.set(offset, new Uint8Array(buffer, HEADER_BYTES, length));
  item.received += length;
  state.received += length;
  updateProgress(state.received);

  if (item.received === item.size) finishFile(id);
}

function finishFile(id) {
  const item = state.receiving.get(id);
  if (!item || item.complete) return;
  item.complete = true;

  const chunks = [...item.chunks.entries()].sort((a, b) => a[0] - b[0]);
  const parts = [];
  let position = 0;

  for (const [offset, data] of chunks) {
    if (offset !== position) {
      item.complete = false;
      return;
    }
    position += data.byteLength;
    parts.push(data);
  }

  if (position !== item.size) {
    item.complete = false;
    return;
  }

  const blob = new Blob(parts, { type: item.type || 'application/octet-stream' });
  item.chunks.clear();

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = (item.name || 'download').replace(/[\\/:*?"<>|]/g, '_');
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);

  if (state.received >= state.total) {
    const count = state.totalFiles || state.receiving.size;
    const text = count === 1 ? 'The file was received. Check your downloads.' : `All ${count} files were received. Check your downloads.`;
    renderComplete('Transfer complete', text);
  }
}

/* -------------------------------------------------------------------------- */
/* Progress                                                                   */
/* -------------------------------------------------------------------------- */

function cancelProgressFrame() {
  if (raf) {
    cancelAnimationFrame(raf);
    raf = 0;
  }
}

function updateProgress(bytes) {
  state.progressBytes = bytes;
  if (raf) return;

  raf = requestAnimationFrame(() => {
    raf = 0;
    const ui = state.ui;
    if (!ui) return;

    const total = state.total || 0;
    const ratio = total > 0 ? Math.min(1, state.progressBytes / total) : 0;
    ui.bar.style.transform = `scaleX(${ratio})`;

    const now = performance.now();
    if (now - state.lastStatsAt < 200) return;
    state.lastStatsAt = now;

    ui.percent.textContent = `${Math.round(ratio * 100)}%`;
    ui.count.textContent = `${fmt(state.progressBytes)} of ${fmt(total)}`;

    const elapsed = Math.max((now - state.start) / 1000, 0.01);
    const rate = state.progressBytes / elapsed;
    const remaining = total > 0 ? Math.max(total - state.progressBytes, 0) / Math.max(rate, 1) : 0;

    ui.speed.textContent = state.progressBytes > 0 ? `${fmt(rate)}/s` : 'Starting…';
    ui.eta.textContent = state.progressBytes > 0 && total > 0
      ? (remaining < 1 ? 'Almost done' : `~${Math.ceil(remaining)}s left`)
      : '';
  });
}

/* -------------------------------------------------------------------------- */
/* QR code (loaded only when a sender needs it)                               */
/* -------------------------------------------------------------------------- */

let qrPromise;

function loadQrCode() {
  if (window.QRCode) return Promise.resolve(window.QRCode);
  if (qrPromise) return qrPromise;

  qrPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/vendor/qrcode.min.js';
    script.async = true;
    script.onload = () => window.QRCode ? resolve(window.QRCode) : reject(new Error('QR library unavailable.'));
    script.onerror = () => reject(new Error('QR library unavailable.'));
    document.head.appendChild(script);
  });

  return qrPromise;
}

/* -------------------------------------------------------------------------- */
/* Boot                                                                       */
/* -------------------------------------------------------------------------- */

function bootstrap() {
  // Fetch runtime configuration and the local LAN address in parallel with the
  // first paint.
  configReady = loadConfig();
  joinOriginReady = loadJoinOrigin();

  const params = new URLSearchParams(location.search);
  if (params.has('join')) {
    state.id = params.get('join');
    state.role = 'receiver';
    renderReceiverWaiting();
    configReady.then(connectSignal);
  } else {
    renderHome();
  }
}

bootstrap();
