import { connect } from 'node:net';

/**
 * The WebSocket client CDP needs, and nothing else: text messages to a browser
 * on 127.0.0.1. Node's global `WebSocket` (and `fetch`) load all of undici,
 * which costs more CPU than most browsin commands do — and every command is a
 * new process. Same surface as the global for what cdp.mjs uses: `onopen`,
 * `onmessage`, `onerror`, `onclose`, `readyState`, `send`, `close`.
 *
 * Client frames must be masked; the mask is there to protect proxies from
 * hostile pages, so over loopback an all-zero key is enough and saves a copy.
 */
export class WS {
  static OPEN = 1;
  readyState = 0;
  onopen = null; onmessage = null; onerror = null; onclose = null;
  #socket;
  #chunks = [];
  #size = 0;
  #need = 1;
  #fragments = [];

  constructor(url) {
    const u = new URL(url);
    const key = Buffer.from(Array.from({ length: 16 }, () => Math.floor(Math.random() * 256))).toString('base64');
    const s = this.#socket = connect({ host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || 80) });
    s.setNoDelay(true);
    s.on('connect', () => s.write(`GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\n`
      + `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    s.on('data', (d) => this.#feed(d));
    s.on('error', (err) => { if (this.readyState !== 3) this.onerror?.(err); });
    s.on('end', () => s.destroy());
    s.on('close', () => { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.(); });
  }

  #feed(chunk) {
    this.#chunks.push(chunk);
    this.#size += chunk.length;
    // A screenshot arrives as one frame in hundreds of chunks: join them once.
    if (this.#size < this.#need) return;
    let buf = this.#chunks.length === 1 ? chunk : Buffer.concat(this.#chunks);
    if (this.readyState === 0) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) { this.#keep(buf, buf.length + 1); return; }
      if (!/^HTTP\/1\.1 101 /.test(buf.toString('latin1', 0, 16))) {
        this.onerror?.(new Error('WebSocket handshake refused'));
        this.#socket.destroy();
        return;
      }
      buf = buf.subarray(end + 4);
      this.readyState = WS.OPEN;
      this.onopen?.();
    }
    for (;;) {
      if (buf.length < 2) { this.#keep(buf, 2); return; }
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) { this.#keep(buf, 4); return; } len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) { this.#keep(buf, 10); return; } len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (buf.length < off + len) { this.#keep(buf, off + len); return; }
      const fin = buf[0] & 0x80;
      const op = buf[0] & 0x0f;
      const data = buf.subarray(off, off + len);
      buf = buf.subarray(off + len);
      if (op === 8) { this.#socket.destroy(); return; }
      if (op === 9) { this.#frame(10, data); continue; }
      if (op > 2) continue;
      if (fin && !this.#fragments.length) { this.onmessage?.({ data: data.toString('utf8') }); continue; }
      this.#fragments.push(data);
      if (fin) {
        const whole = Buffer.concat(this.#fragments).toString('utf8');
        this.#fragments = [];
        this.onmessage?.({ data: whole });
      }
    }
  }

  #keep(buf, need) {
    this.#chunks = buf.length ? [buf] : [];
    this.#size = buf.length;
    this.#need = need;
  }

  #frame(op, payload) {
    const n = payload.length;
    const ext = n < 126 ? 0 : n < 65536 ? 2 : 8;
    const head = Buffer.alloc(6 + ext); // the last 4 bytes are the zero mask
    head[0] = 0x80 | op;
    head[1] = 0x80 | (ext === 0 ? n : ext === 2 ? 126 : 127);
    if (ext === 2) head.writeUInt16BE(n, 2);
    else if (ext === 8) head.writeBigUInt64BE(BigInt(n), 2);
    this.#socket.write(Buffer.concat([head, payload]));
  }

  send(text) {
    if (this.readyState !== WS.OPEN) throw new Error('WebSocket is not open');
    this.#frame(1, Buffer.from(text));
  }

  close() {
    if (this.readyState === WS.OPEN) this.#frame(8, Buffer.alloc(0));
    this.readyState = this.readyState === 3 ? 3 : 2;
    this.#socket.end();
    setTimeout(() => this.#socket.destroy(), 500).unref();
  }
}
