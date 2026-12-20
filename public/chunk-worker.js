// File reads happen here so slicing never blocks the page. The main thread
// grants credits, which keeps only a small number of chunks buffered in memory.
const HEADER_BYTES = 14;

let files = [];
let cursor = 0;
let chunkSize = 64 * 1024;
let credits = 0;
let activeReads = 0;
let finished = false;
let doneSent = false;

self.onmessage = ({ data }) => {
  if (data.type === 'files') {
    files = data.files || [];
    chunkSize = data.chunkSize || chunkSize;
    cursor = 0;
    credits = 0;
    activeReads = 0;
    finished = false;
    doneSent = false;
    return;
  }

  if (data.type === 'next') {
    credits += Math.max(1, data.count || 1);
    schedule();
  }
};

function schedule() {
  if (finished) return;

  while (credits > 0) {
    while (cursor < files.length && files[cursor].offset >= files[cursor].file.size) cursor++;

    if (cursor >= files.length) {
      finished = true;
      credits = 0;
      maybeDone();
      return;
    }

    const item = files[cursor];
    const offset = item.offset;
    const length = Math.min(chunkSize, item.file.size - offset);
    item.offset += length;
    credits--;
    activeReads++;
    readChunk(item, offset, length);
  }
}

async function readChunk(item, offset, length) {
  try {
    const payload = await item.file.slice(offset, offset + length).arrayBuffer();
    const out = new ArrayBuffer(HEADER_BYTES + length);
    const view = new DataView(out);
    view.setUint16(0, item.id);
    view.setBigUint64(2, BigInt(offset));
    view.setUint32(10, length);
    new Uint8Array(out, HEADER_BYTES).set(new Uint8Array(payload));
    postMessage({ type: 'chunk', buffer: out, bytes: length }, [out]);
  } catch (error) {
    finished = true;
    credits = 0;
    postMessage({ type: 'error', message: error?.message || 'Could not read a file.' });
  } finally {
    activeReads--;
    maybeDone();
  }
}

function maybeDone() {
  if (finished && activeReads === 0 && !doneSent) {
    doneSent = true;
    postMessage({ type: 'done' });
  }
}
