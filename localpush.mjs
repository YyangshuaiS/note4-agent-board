// ZECTRIX LAN v1 本地推送客户端（纯 Node 实现，无需 Rust SDK）
import dgram from "node:dgram";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Encoder } from "@evan/opus";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DIR = path.dirname(fileURLToPath(import.meta.url));
let packSeq = 0;

function resolvePython(explicit) {
  if (explicit) return explicit;
  try {
    const py = JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8")).python;
    if (py) return py;
  } catch {}
  return "python";
}

function broadcastAddresses() {
  const hosts = new Set(["255.255.255.255"]);
  const ifaces = os.networkInterfaces();
  for (const addrs of Object.values(ifaces)) {
    for (const a of addrs || []) {
      if (a.internal || (a.family !== "IPv4" && a.family !== 4)) continue;
      if (!a.address || !a.netmask) continue;
      const ip = a.address.split(".").map(Number);
      const mask = a.netmask.split(".").map(Number);
      if (ip.length !== 4 || mask.length !== 4) continue;
      if (ip.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) continue;
      if (mask.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) continue;
      const bcast = ip.map((n, i) => (n | (~mask[i] & 0xff)) & 0xff).join(".");
      hosts.add(bcast);
    }
  }
  return [...hosts];
}

export const KIND = {
  INFO: 1, CONNECT: 2, PING: 3, CLOSE: 4,
  IMAGE_BEGIN: 5, IMAGE_DATA: 6, IMAGE_STATUS: 7,
  AUDIO_BEGIN: 8, AUDIO_DATA: 9, AUDIO_END: 10, AUDIO_STOP: 11,
  STATE: 12, RESULT: 13, KEY: 14, STATUS: 15, PALETTE: 16,
};

const FORMAT_CODE = { mono: 1, gray4: 2, gray16: 4 };

function encode(kind, connection, seq, body) {
  const buf = Buffer.alloc(16 + body.length);
  buf[0] = 0x5a; buf[1] = 0x4c; buf[2] = 1; buf[3] = kind;
  buf.writeBigUInt64BE(typeof connection === "bigint" ? connection : BigInt(connection), 4);
  buf.writeUInt32BE(seq >>> 0, 12);
  body.copy(buf, 16);
  return buf;
}

function decode(buf) {
  if (buf.length < 16 || buf.length > 1200) return null;
  if (buf[0] !== 0x5a || buf[1] !== 0x4c || buf[2] !== 1) return null;
  return {
    kind: buf[3],
    connection: buf.readBigUInt64BE(4), // 64 位连接号必须用 BigInt，否则精度丢失
    sequence: buf.readUInt32BE(12),
    body: buf.subarray(16),
  };
}

function codeOf(body) {
  const c = body[0];
  return c === 0 ? null : c;
}

const CODE_MSG = { 1: "设备忙", 2: "参数或格式被拒绝", 3: "连接已断开", 4: "设备失败", 5: "结果未知" };

export class LocalClient {
  constructor(ip, port = 32342, handlers = {}, options = {}) {
    this.ip = ip;
    this.port = port;
    this.socket = dgram.createSocket("udp4");
    this.pending = new Map();
    this.conn = 0n;
    this.closed = false;
    this.log = [];
    this.handlers = handlers;      // { onKey, onAudioStart, onAudioData, onAudioEnd, onClose }
    this.python = options.python || "";
    this.heartbeat = null;
    this.lastAck = Date.now();
    this.recording = null;
  }

  _note(msg) { this.log.push(msg); }

  _cleanup(reason = "连接已关闭", notifyClose = false) {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; }
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      try { waiter.reject(new Error(reason)); } catch {}
    }
    this.pending.clear();
    try { this.socket.close(); } catch {}
    if (notifyClose && this.handlers?.onClose) {
      try { this.handlers.onClose(reason); } catch {}
    }
  }

  openSocket() {
    return new Promise((resolve, reject) => {
      let opened = false;
      this.socket.on("error", (e) => {
        if (!opened) {
          this.closed = true;
          try { this.socket.close(); } catch {}
          reject(e);
        } else {
          this._cleanup("socket_error: " + (e.message || e), true);
        }
      });
      this.socket.on("message", (buf) => {
        const p = decode(buf);
        if (!p) return;
        this.lastAck = Date.now();
        // 0) 原始包观察（调试用，在任何过滤之前）
        if (this.handlers && this.handlers.onRaw) { try { this.handlers.onRaw(p); } catch {} }
        // 1) 响应包：交给等待者
        if (p.kind & 0x80) {
          const key = p.kind + "|" + p.sequence;
          const waiter = this.pending.get(key);
          if (waiter && (waiter.connection === 0n || waiter.connection === p.connection)) {
            this.pending.delete(key);
            clearTimeout(waiter.timer);
            waiter.resolve(p);
          }
          return;
        }
        // 2) 设备主动事件：先 ACK，再分发
        this._ack(p);
        if (this.conn !== 0n && p.connection !== this.conn) {
          if (this.handlers && this.handlers.onMismatch) this.handlers.onMismatch(p.connection, this.conn);
          return;
        }
        this._dispatch(p);
      });
      this.socket.connect(this.port, this.ip, () => { opened = true; resolve(); });
    });
  }

  _wait(kind, seq, connection, timeoutMs) {
    const key = (kind | 0x80) + "|" + seq;
    const prev = this.pending.get(key);
    if (prev) {
      clearTimeout(prev.timer);
      this.pending.delete(key);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(key); reject(new Error("超时 " + kind)); }, timeoutMs);
      this.pending.set(key, { resolve, reject, timer, connection });
    });
  }

  _cancelWait(kind, seq) {
    const key = (kind | 0x80) + "|" + seq;
    const waiter = this.pending.get(key);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.pending.delete(key);
    }
  }

  async _send(buf) {
    if (this.closed) throw new Error("连接已关闭");
    await new Promise((res, rej) => this.socket.send(buf, (e) => (e ? rej(e) : res())));
  }

  async request(kind, seq, body, { timeoutMs = 4000, retries = 2, connection } = {}) {
    if (this.closed) throw new Error("连接已关闭");
    if (connection === undefined && this.conn === 0n) throw new Error("尚未取得连接号");
    const connOut = connection === undefined ? this.conn : connection;
    const packet = encode(kind, connOut, seq, body);
    const deadline = Date.now() + timeoutMs;
    let delay = 900;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (this.closed) throw new Error("连接已关闭");
      const wait = this._wait(kind, seq, connOut, Math.max(400, Math.min(delay * 2, deadline - Date.now())));
      // 提前挂载静默 catch，避免 _send 抛错或提前退出时触发 UnhandledPromiseRejection
      wait.catch(() => {});
      try {
        await this._send(packet);
        const p = await wait;
        const err = codeOf(p.body);
        if (err) throw new Error(CODE_MSG[err] || ("错误码 " + err));
        return p;
      } catch (e) {
        this._cancelWait(kind, seq);
        if (this.closed || attempt === retries || Date.now() >= deadline) throw e;
      }
      delay = Math.min(delay * 2, 4000);
    }
    throw new Error("请求失败 kind=" + kind);
  }

  _ack(p) {
    const ack = encode(p.kind | 0x80, p.connection, p.sequence, Buffer.alloc(1));
    try { this.socket.send(ack); } catch {}
  }

  _dispatch(p) {
    const h = this.handlers || {};
    if (p.kind === KIND.KEY) {
      if (p.body.length < 2) return;
      const key = p.body[0] === 1 ? "up" : p.body[0] === 2 ? "down" : "confirm";
      const action = p.body[1] === 1 ? "short" : "long";
      if (h.onKey) h.onKey({ key, action, at: Date.now() });
      return;
    }
    if (p.kind === KIND.AUDIO_BEGIN) {
      this.recording = { id: p.sequence, frames: new Map(), total: 0, started: Date.now() };
      if (h.onRecordStart) h.onRecordStart({ id: p.sequence });
      return;
    }
    if (p.kind === KIND.AUDIO_DATA) {
      if (!this.recording || p.body.length < 5) return;
      this.recording.frames.set(p.sequence, Buffer.from(p.body.subarray(4)));
      if (h.onRecordData) h.onRecordData(p.sequence, p.body.length - 4);
      return;
    }
    if (p.kind === KIND.AUDIO_END) {
      const r = this.recording;
      this.recording = null;
      if (!r || p.body.length < 11) return;
      const total = p.body.readUInt32BE(4);
      const tail = p.body.readUInt16BE(8);
      const reason = p.body[10];
      if (h.onRecordEnd) h.onRecordEnd({ id: r.id, frames: r.frames, total, tail, reason, ms: Date.now() - r.started });
      return;
    }
    if (p.kind === KIND.RESULT && p.body.length === 6) {
      const res = { id: p.body.readUInt32BE(0), object: p.body[4], reason: p.body[5] };
      if (h.onResult) h.onResult(res);
      return;
    }
    if (p.kind === KIND.CLOSE && h.onClose) h.onClose(p.body[0]);
  }

  startHeartbeat() {
    if (this.heartbeat) return;
    this._fail = 0;
    this.heartbeat = setInterval(async () => {
      if (this.closed) return;
      try {
        await this.request(KIND.PING, this._pingSeq(), Buffer.alloc(0), { timeoutMs: 4000, retries: 0 });
        this._fail = 0;
      } catch {
        this._fail = (this._fail || 0) + 1;
        // 连续 3 次失败才判定断线，避免单次网络抖动就重连
        if (this._fail >= 3 && this.handlers && this.handlers.onTimeout) {
          this._fail = 0;
          this.handlers.onTimeout();
        }
      }
    }, 5000);
    this.heartbeat.unref?.();
  }

  _pingSeq() {
    this._pseq = ((this._pseq || 0) + 1) >>> 0;
    return this._pseq;
  }

  async info() {
    const p = await this.request(KIND.INFO, 1, Buffer.alloc(0), { timeoutMs: 2500, retries: 1, connection: 0n });
    const b = p.body;
    if (p.connection === 0n || b.length < 3) throw new Error("设备信息无效");
    const idLen = b[2];
    if (b.length < 4 + idLen + 1) throw new Error("设备信息截断");
    const id = b.subarray(3, 3 + idLen).toString("utf8");
    const nameLen = b[3 + idLen];
    const name = b.subarray(4 + idLen, 4 + idLen + nameLen).toString("utf8");
    const dims = [...b.subarray(4 + idLen + nameLen)];
    const fullCanvas = dims.join(",") === "1,144,1,44,0,0,0,0,0,0,0,0";
    return { id, name, busy: b[1] !== 0, fullCanvas, dims, connection: p.connection };
  }

  async connect(name = "Claude Code Board") {
    await this.openSocket();
    const info = await this.info();
    if (!info.fullCanvas) throw new Error("固件不支持 400x300 完整画布，需要刷本地推送内测固件");
    if (info.busy) throw new Error("设备忙（可能被其他程序占用）");
    this.conn = info.connection;
    const nb = Buffer.from(name, "utf8");
    const body = Buffer.concat([Buffer.from([nb.length]), nb]);
    await this.request(KIND.CONNECT, 1, body, { timeoutMs: 15000 });
    this._note("已连接 " + info.id + " (" + info.name + ")");
    return info;
  }

  async palette() {
    const p = await this.request(KIND.PALETTE, 1, Buffer.alloc(0), { timeoutMs: 5000 });
    const b = p.body;
    if (b.length !== 21) throw new Error("色板响应长度异常: " + b.length);
    return { gray4: [...b.subarray(1, 5)], gray16: [...b.subarray(5, 21)] };
  }

  async pushImage(pngBuffer, format = "gray16", palette = null) {
    const code = FORMAT_CODE[format];
    if (!code) throw new Error("未知格式 " + format);
    const cacheDir = path.join(DIR, "cache");
    fs.mkdirSync(cacheDir, { recursive: true });
    const seq = ++packSeq;
    const tmpPng = path.join(cacheDir, `pack-${process.pid}-${seq}.png`);
    const binPath = path.join(cacheDir, `pack-${process.pid}-${seq}.bin`);
    const errPath = path.join(cacheDir, `pack-${process.pid}-${seq}.err.log`);
    const py = resolvePython(this.python);
    const palJson = palette ? JSON.stringify({ gray16: palette.gray16, gray4: palette.gray4 }) : "";
    let data;
    let fd = null;
    try {
      fs.writeFileSync(tmpPng, pngBuffer);
      try { fd = fs.openSync(errPath, "w"); } catch {}
      await new Promise((resolve, reject) => {
        let settled = false;
        const closeFd = () => {
          if (fd !== null) {
            try { fs.closeSync(fd); } catch {}
            fd = null;
          }
        };
        const finish = (fn, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          closeFd();
          fn(val);
        };
        let p;
        try {
          p = spawn(py, [path.join(DIR, "pack.py"), tmpPng, binPath, format, palJson], {
            windowsHide: true,
            stdio: ["ignore", "ignore", fd === null ? "ignore" : fd],
          });
        } catch (e) {
          closeFd();
          return reject(e);
        }
        const timer = setTimeout(() => {
          try { p.kill(); } catch {}
          finish(reject, new Error("打包超时"));
        }, 30000);
        p.on("error", (e) => finish(reject, e));
        p.on("close", (c) => {
          if (settled) return;
          closeFd();
          if (c === 0) return finish(resolve);
          let err = "";
          try { err = fs.readFileSync(errPath, "utf8").slice(0, 300); } catch {}
          finish(reject, new Error("打包失败: " + (err || ("exit " + c))));
        });
      });
      data = fs.readFileSync(binPath);
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
        fd = null;
      }
      for (const f of [tmpPng, binPath, errPath]) {
        try { fs.unlinkSync(f); } catch {}
      }
    }
    if (data.length > 65535) throw new Error("压缩后超出容量: " + data.length);

    const begin = Buffer.alloc(3);
    begin[0] = code;
    begin.writeUInt16BE(data.length, 1);
    const resp = await this.request(KIND.IMAGE_BEGIN, this._nextControl(), begin, { timeoutMs: 15000 });
    const imageId = resp.sequence;

    const chunks = [];
    for (let i = 0; i < data.length; i += 1024) chunks.push(data.subarray(i, i + 1024));
    for (let i = 0; i < chunks.length; i++) {
      const body = Buffer.alloc(4 + chunks[i].length);
      body.writeUInt32BE(imageId >>> 0, 0);
      chunks[i].copy(body, 4);
      await this._send(encode(KIND.IMAGE_DATA, this.conn, i, body));
      await new Promise((r) => setTimeout(r, 2));
    }

    const total = chunks.length;
    const all = total >= 64 ? (1n << 64n) - 1n : ((1n << BigInt(total)) - 1n);
    let received = 0n;
    let refreshing = false;
    const deadline = Date.now() + 30000;
    let refreshDeadline = deadline;
    while (true) {
      if (this.closed) throw new Error("连接已关闭");
      const body = Buffer.alloc(4);
      body.writeUInt32BE(imageId >>> 0, 0);
      let p;
      try {
        p = await this.request(KIND.IMAGE_STATUS, this._nextQuery(), body, { timeoutMs: 2500, retries: 1 });
      } catch (e) {
        if (this.closed) throw new Error("连接已关闭");
        p = null;
      }
      if (p && p.body.length === 10) {
        received |= p.body.readBigUInt64BE(2) & all;
        const st = p.body[1];
        if (st === 3) return { ok: true, chunks: total, bytes: data.length };
        if (st === 4) throw new Error("设备显示失败");
        if (st === 2 && !refreshing) { refreshing = true; refreshDeadline = Date.now() + 60000; }
      }
      if (Date.now() >= (refreshing ? refreshDeadline : deadline)) throw new Error("推送超时");
      // 补发缺失分片
      if (!refreshing) {
        for (let i = 0; i < total; i++) {
          if ((received & (1n << BigInt(i))) === 0n) {
            const b2 = Buffer.alloc(4 + chunks[i].length);
            b2.writeUInt32BE(imageId >>> 0, 0);
            chunks[i].copy(b2, 4);
            await this._send(encode(KIND.IMAGE_DATA, this.conn, i, b2));
          }
        }
      }
      await new Promise((r) => setTimeout(r, 350));
    }
  }

  /**
   * 查询设备状态：电量、充电状态、Wi-Fi RSSI。
   * 协议：STATUS(15) 请求无负载，响应 4 字节 [结果码, 电量, 充电, RSSI]。
   * 电量 0~100，255=未知；充电 0=否 1=是 255=未知；RSSI 有符号字节，127=未知。
   * 注意：这是只读查询，不推进控制序号、不延长保活。
   * @returns {Promise<{battery:number|null, charging:boolean|null, rssi:number|null}>}
   */
  async status() {
    const p = await this.request(KIND.STATUS, this._nextQuery(), Buffer.alloc(0), {
      timeoutMs: 5000, retries: 1,
    });
    if (!p || p.body.length < 4) throw new Error("状态响应格式不对");
    const [, bat, chg, rssiRaw] = p.body;
    const battery = bat <= 100 ? bat : null;
    const charging = chg === 0 ? false : chg === 1 ? true : null;
    const rssi = rssiRaw === 127 ? null : (rssiRaw > 127 ? rssiRaw - 256 : rssiRaw);
    return { battery, charging, rssi };
  }

  _nextControl() {
    this._cseq = ((this._cseq || 2) + 1) >>> 0;
    return this._cseq;
  }

  _nextQuery() {
    this._qseq = ((this._qseq || 0) + 1) >>> 0;
    return this._qseq;
  }

  // 播放 16kHz 单声道 PCM（Int16Array），每帧 60ms
  async playPcm(pcm, volume = 70) {
    const enc = new Encoder({ channels: 1, sample_rate: 16000 });
    const frames = [];
    for (let i = 0; i < pcm.length; i += 960) {
      const padded = new Int16Array(960);
      padded.set(pcm.subarray(i, Math.min(i + 960, pcm.length)));
      frames.push(Buffer.from(enc.encode(padded)));
    }
    if (!frames.length) throw new Error("空音频");
    const tail = ((pcm.length - 1) % 960) + 1;
    const vol = Math.max(0, Math.min(100, Number.isFinite(Number(volume)) ? Math.round(Number(volume)) : 70));
    const id = this._nextControl();
    await this.request(KIND.AUDIO_BEGIN, id, Buffer.from([vol]), { timeoutMs: 6000 });

    const start = Date.now();
    for (let i = 0; i < frames.length; i++) {
      const wait = start + i * 60 - Date.now();
      if (wait > 0) await sleep(wait);
      const body = Buffer.alloc(4 + frames[i].length);
      body.writeUInt32BE(id, 0);
      frames[i].copy(body, 4);
      await this._send(encode(KIND.AUDIO_DATA, this.conn, i, body));
    }
    const end = Buffer.alloc(11);
    end.writeUInt32BE(id, 0);
    end.writeUInt32BE(frames.length, 4);
    end.writeUInt16BE(tail, 8);
    end[10] = 0;
    await this.request(KIND.AUDIO_END, this._nextControl(), end, { timeoutMs: 20000 });
    return { id, frames: frames.length, ms: frames.length * 60 };
  }

  async close() {
    if (this.closed) return;
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; }
    try {
      await this.request(KIND.CLOSE, this._nextControl(), Buffer.from([0]), { timeoutMs: 2000, retries: 0 });
    } catch {}
    this._cleanup("连接已关闭", false);
  }
}

// 广播发现：返回 { ip, id, name } 列表
export function discoverDevices(timeoutMs = 3000) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    const out = new Map();
    sock.on("error", () => {});
    sock.on("message", (buf, rinfo) => {
      const p = decode(buf);
      if (!p || p.kind !== (KIND.INFO | 0x80) || p.body.length < 3) return;
      const idLen = p.body[2];
      if (p.body.length < 3 + idLen) return;
      const id = p.body.subarray(3, 3 + idLen).toString("utf8");
      out.set(rinfo.address, { ip: rinfo.address, id, busy: p.body[1] !== 0 });
    });
    sock.bind(() => {
      try {
        sock.setBroadcast(true);
        const pkt = encode(KIND.INFO, 0, 1, Buffer.alloc(0));
        for (const host of broadcastAddresses()) {
          try { sock.send(pkt, 32342, host); } catch {}
        }
      } catch {}
    });
    setTimeout(() => {
      try { sock.close(); } catch {}
      resolve([...out.values()]);
    }, timeoutMs);
  });
}

// CLI 用法：node localpush.mjs <设备IP> <图片PNG> [gray16|mono|gray4]
if (process.argv[1] && process.argv[1].endsWith("localpush.mjs")) {
  const [ip, png, fmt] = process.argv.slice(2);
  if (!ip || !png) { console.error("用法: node localpush.mjs <设备IP> <图片PNG> [gray16|mono|gray4]"); process.exit(2); }
  const c = new LocalClient(ip);
  try {
    const info = await c.connect();
    console.log("设备:", info.id, "|", info.name, "| busy=" + info.busy, "| 全画布=" + info.fullCanvas);
    const pal = await c.palette();
    console.log("色板:", JSON.stringify(pal));
    const t0 = Date.now();
    const r = await c.pushImage(fs.readFileSync(png), fmt || "gray16", pal);
    console.log("推送完成:", JSON.stringify(r), "耗时", Date.now() - t0, "ms");
  } catch (e) {
    console.error("失败:", e.message);
    process.exitCode = 1;
  } finally {
    await c.close();
  }
}
