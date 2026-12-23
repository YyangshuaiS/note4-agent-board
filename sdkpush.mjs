// ZECTRIX 官方 Rust SDK 0.2.0 桥接客户端（通过 note4-sdk-bridge.exe NDJSON stdio 通信）
// 对外暴露与 localpush.mjs LocalClient 兼容的接口，并额外支持 3.7.5 UDP 32343 设备主动连入。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveBridgeBinary(explicitPath) {
  const binName = process.platform === "win32" ? "note4-sdk-bridge.exe" : "note4-sdk-bridge";
  const candidates = [
    explicitPath,
    process.env.NOTE4_SDK_BRIDGE,
    path.join(DIR, "bin", binName),
    path.join(DIR, binName),
    path.join(DIR, "sdk-bridge", "target", "release", binName),
    path.join(DIR, "sdk-bridge", "target", "debug", binName),
    path.resolve(DIR, "..", "note4-sdk-bridge", "target", "release", binName),
    path.resolve(DIR, "..", "note4-sdk-bridge", "target", "debug", binName),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("未找到 " + binName + "，请先在 sdk-bridge/ 目录执行 cargo build --release，或在 config.json 中配置 sdkBridgePath");
}

class BridgeDaemon {
  constructor(binPath) {
    this.binPath = binPath;
    this.proc = null;
    this.rl = null;
    this.seq = 1;
    this.pending = new Map();
    this.activeHandlers = null;
    this.onAccepted = null;
    this.readyPromise = null;
    this._onReady = null;
    this._onStartErr = null;
    this._stderrTail = "";
  }

  ensureStarted() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.readyPromise;
    }
    const p = spawn(this.binPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = p;
    this._stderrTail = "";

    p.stderr?.on("data", (chunk) => {
      this._stderrTail = (this._stderrTail + chunk.toString("utf8")).slice(-1024);
    });

    p.stdin?.on("error", (err) => {
      if (this.proc !== p) return;
      this._failAll(new Error("SDK bridge stdin 错误: " + err.message));
    });

    this.readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const cur = this.proc;
        this._onReady = null;
        this._onStartErr = null;
        if (this.proc === p) {
          this.proc = null;
          try { this.rl?.close(); } catch {}
          this.rl = null;
          this.readyPromise = null;
        }
        try { (cur || p)?.kill(); } catch {}
        reject(new Error("SDK bridge 启动超时"));
      }, 10000);
      this._onReady = () => { clearTimeout(timer); resolve(); };
      this._onStartErr = (e) => { clearTimeout(timer); reject(e); };
    });

    p.on("error", (err) => {
      if (this.proc !== p) return;
      this.proc = null;
      this.rl = null;
      this.readyPromise = null;
      if (this._onStartErr) {
        const fn = this._onStartErr;
        this._onStartErr = null;
        this._onReady = null;
        fn(err);
      }
      this._failAll(new Error("SDK bridge 进程错误: " + err.message));
    });

    p.on("exit", (code, sig) => {
      if (this.proc !== p) return;
      const tail = this._stderrTail.trim();
      const msg = "SDK bridge 退出 code=" + code + " sig=" + sig + (tail ? " stderr=" + tail : "");
      this.proc = null;
      this.rl = null;
      this.readyPromise = null;
      if (this._onStartErr) {
        const fn = this._onStartErr;
        this._onStartErr = null;
        this._onReady = null;
        fn(new Error(msg));
      }
      this._failAll(new Error(msg));
      if (this.activeHandlers?.onClose) {
        try { this.activeHandlers.onClose("bridge_exit"); } catch {}
      }
    });

    const rl = readline.createInterface({ input: p.stdout });
    this.rl = rl;
    rl.on("line", (line) => {
      if (this.proc !== p) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try { msg = JSON.parse(trimmed); } catch { return; }

      if (msg.id !== undefined) {
        const w = this.pending.get(msg.id);
        if (w) {
          this.pending.delete(msg.id);
          clearTimeout(w.timer);
          if (msg.ok) w.resolve(msg.data);
          else w.reject(new Error(msg.error || "SDK 请求失败"));
        }
        return;
      }

      if (msg.event === "ready") {
        if (this._onReady) { const fn = this._onReady; this._onReady = null; this._onStartErr = null; fn(); }
        return;
      }

      if (msg.event === "accepted" && this.onAccepted) {
        try { this.onAccepted(msg); } catch {}
        return;
      }

      const h = this.activeHandlers;
      if (!h) return;
      if (
        (msg.event === "key" || msg.event === "record_start" || msg.event === "record_end" || msg.event === "disconnected") &&
        msg.session_gen !== undefined &&
        msg.session_gen !== null &&
        h.sessionGen != null &&
        msg.session_gen !== h.sessionGen
      ) {
        return;
      }
      if (msg.event === "key" && h.onKey) {
        try { h.onKey({ key: msg.key, action: msg.action, at: Date.now() }); } catch {}
      } else if (msg.event === "record_start" && h.onRecordStart) {
        try { h.onRecordStart({ id: Date.now() }); } catch {}
      } else if (msg.event === "record_end" && h.onRecordEnd) {
        const pcmBuf = msg.pcm_base64 ? Buffer.from(msg.pcm_base64, "base64") : Buffer.alloc(0);
        try { h.onRecordEnd({ pcmBuf, samples: msg.samples || 0, reason: msg.reason || "completed" }); } catch {}
      } else if (msg.event === "disconnected") {
        if (msg.reason === "timeout" && h.onTimeout) {
          try { h.onTimeout(); } catch {}
        } else if (h.onClose) {
          try { h.onClose(msg.reason || "disconnected"); } catch {}
        }
      }
    });

    return this.readyPromise;
  }

  shutdown() {
    const p = this.proc;
    const rl = this.rl;
    const startErr = this._onStartErr;
    this.proc = null;
    this.rl = null;
    this.readyPromise = null;
    this._onReady = null;
    this._onStartErr = null;
    this.activeHandlers = null;
    this.onAccepted = null;
    try { rl?.close(); } catch {}
    const err = new Error("SDK bridge 已关闭");
    if (startErr) {
      try { startErr(err); } catch {}
    }
    this._failAll(err);
    try { p?.kill(); } catch {}
  }

  _failAll(err) {
    for (const [, w] of this.pending) {
      clearTimeout(w.timer);
      try { w.reject(err); } catch {}
    }
    this.pending.clear();
  }

  async call(cmd, params = {}, timeoutMs = 45000) {
    await this.ensureStarted();
    const id = this.seq++;
    const payload = JSON.stringify({ id, cmd, ...params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("SDK 命令超时: " + cmd));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(payload, "utf8");
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }
}

let sharedDaemon = null;

export function getBridgeDaemon(explicitPath) {
  const bin = resolveBridgeBinary(explicitPath);
  if (!sharedDaemon || sharedDaemon.binPath !== bin) {
    if (sharedDaemon) {
      sharedDaemon.shutdown();
    }
    sharedDaemon = new BridgeDaemon(bin);
  }
  return sharedDaemon;
}

export async function startConnectionRequestListener(clientName = "Claude Board", onAccepted = null, explicitPath = null) {
  const daemon = getBridgeDaemon(explicitPath);
  daemon.onAccepted = onAccepted;
  return daemon.call("listen_requests", { name: clientName }, 10000);
}

export class SdkLocalClient {
  constructor(ip, port = 32342, handlers = {}, options = {}) {
    this.ip = ip;
    this.port = port;
    this.handlers = handlers;
    this.closed = false;
    this.daemon = getBridgeDaemon(options.bridgePath);
    this._palette = null;
    this.infoCache = null;
    this.sessionGen = null;
  }

  // 从 3.7.5 被动 accept 事件直接包装成已连接客户端
  attachAccepted(deviceInfo) {
    this.closed = false;
    this.infoCache = deviceInfo;
    this._palette = deviceInfo?.palette || null;
    this.sessionGen = deviceInfo?.session_gen ?? null;
    this.daemon.activeHandlers = this._wrapHandlers();
    return {
      id: deviceInfo?.id || "",
      name: deviceInfo?.name || "",
      busy: false,
      fullCanvas: true,
      address: deviceInfo?.address || this.ip,
    };
  }

  _wrapHandlers() {
    const self = this;
    const h = this.handlers || {};
    return {
      get sessionGen() {
        return self.sessionGen;
      },
      onKey: h.onKey,
      onRecordStart: h.onRecordStart,
      onRecordEnd: h.onRecordEnd,
      onTimeout: () => {
        this.closed = true;
        if (h.onTimeout) h.onTimeout();
      },
      onClose: (r) => {
        this.closed = true;
        if (h.onClose) h.onClose(r);
      },
    };
  }

  async connect(name = "Claude Board") {
    this.closed = false;
    this.sessionGen = null;
    const target = this.ip
      ? (this.port && this.port !== 32342 ? `${this.ip}:${this.port}` : this.ip)
      : undefined;
    const res = await this.daemon.call("connect", { target, name }, 20000);
    this.sessionGen = res?.session_gen ?? null;
    this.daemon.activeHandlers = this._wrapHandlers();
    this.infoCache = res;
    this._palette = res.palette || null;
    return {
      id: res.id,
      name: res.name,
      busy: !!res.busy,
      fullCanvas: true,
      address: res.address,
    };
  }

  startHeartbeat() {
    // 官方 SDK 内部自带心跳保活与断连事件通知
  }

  async palette() {
    if (this.closed) throw new Error("连接已关闭");
    if (this._palette) return this._palette;
    const res = await this.daemon.call("palette", {}, 5000);
    this._palette = res;
    return res;
  }

  async pushImage(pngBuffer, format = "gray16", _palette = null) {
    if (this.closed) throw new Error("连接已关闭");
    const b64 = Buffer.isBuffer(pngBuffer)
      ? pngBuffer.toString("base64")
      : Buffer.from(pngBuffer).toString("base64");
    const res = await this.daemon.call("show", { png_base64: b64, format }, 65000);
    return { ok: true, bytes: res.bytes, format: res.format };
  }

  async playPcm(pcm, volume = 70) {
    if (this.closed) throw new Error("连接已关闭");
    const raw = Buffer.isBuffer(pcm)
      ? pcm
      : Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const vol = Math.max(0, Math.min(100, Math.round(volume)));
    const timeoutMs = Math.max(25000, Math.round((raw.length / 32000) * 1000) + 15000);
    const res = await this.daemon.call("play", { pcm_base64: raw.toString("base64"), volume: vol }, timeoutMs);
    return { end: res.end, ms: res.ms };
  }

  async status() {
    if (this.closed) throw new Error("连接已关闭");
    return this.daemon.call("status", {}, 8000);
  }

  async stop() {
    if (this.closed) return;
    return this.daemon.call("stop", {}, 5000);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.daemon.call("close", {}, 5000);
    } catch {}
  }
}
