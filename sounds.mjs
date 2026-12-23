// 提示音：优先读取 sounds/<事件>.wav，找不到则用内置合成音
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
export const SOUND_DIR = path.join(DIR, "sounds");
const RATE = 16000;

function envelope(i, n, attack = 0.02, release = 0.08) {
  const a = Math.floor(n * attack), r = Math.floor(n * release);
  if (i < a) return i / a;
  if (i > n - r) return (n - i) / r;
  return 1;
}

function toneSeg(freq, ms, amp) {
  const n = Math.round((RATE * ms) / 1000);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const v = Math.sin((2 * Math.PI * freq * i) / RATE) * amp * envelope(i, n);
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  }
  return out;
}
const silence = (ms) => new Int16Array(Math.round((RATE * ms) / 1000));

function concat(parts) {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Int16Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export const SOUNDS = {
  needsYou: () => concat([toneSeg(880, 110, 0.5), silence(60), toneSeg(660, 150, 0.5), silence(80), toneSeg(495, 220, 0.45)]),
  question: () => concat([toneSeg(523, 90, 0.45), silence(40), toneSeg(659, 90, 0.45), silence(40), toneSeg(784, 160, 0.5)]),
  done: () => concat([toneSeg(523, 90, 0.42), silence(30), toneSeg(659, 90, 0.42), silence(30), toneSeg(784, 90, 0.42), silence(30), toneSeg(1047, 200, 0.45)]),
  ok: () => concat([toneSeg(1047, 80, 0.4), silence(30), toneSeg(1319, 140, 0.4)]),
  deny: () => concat([toneSeg(392, 140, 0.45), silence(40), toneSeg(311, 220, 0.45)]),
  listen: () => concat([toneSeg(784, 70, 0.35), silence(30), toneSeg(988, 110, 0.35)]),
  // 倒计时剩 2 分钟
  timerWarning: () => concat([toneSeg(659, 100, 0.4), silence(70), toneSeg(659, 100, 0.4), silence(70), toneSeg(523, 180, 0.4)]),
  // 倒计时结束
  timerDone: () => concat([toneSeg(784, 110, 0.42), silence(40), toneSeg(988, 110, 0.42), silence(40), toneSeg(1175, 240, 0.45)]),
};

// 事件名 -> 文件名
export const SOUND_FILES = {
  needsYou: "needs-you",
  question: "question",
  done: "done",
  ok: "ok",
  deny: "deny",
  listen: "listen",
  timerWarning: "timer-warning",
  timerDone: "timer-done",
};

function parseWav(buf) {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("不是 WAV 文件");
  }
  let off = 12, fmt = null, data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = buf.subarray(off + 8, Math.min(off + 8 + size, buf.length));
    if (id === "fmt ") {
      if (body.length < 16) throw new Error("WAV fmt 块过短");
      fmt = { format: body.readUInt16LE(0), channels: body.readUInt16LE(2), rate: body.readUInt32LE(4), bits: body.readUInt16LE(14) };
    } else if (id === "data") {
      data = body;
    }
    off += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error("WAV 缺少 fmt 或 data 块");
  if (fmt.format !== 1) throw new Error("仅支持 PCM WAV");
  return { fmt, data };
}

function toMono16k(fmt, data) {
  const { channels, rate, bits } = fmt;
  let samples;
  if (bits === 16) {
    samples = new Int16Array(data.buffer, data.byteOffset, Math.floor(data.length / 2));
  } else if (bits === 8) {
    const n = data.length;
    samples = new Int16Array(n);
    for (let i = 0; i < n; i++) samples[i] = (data[i] - 128) << 8;
  } else if (bits === 24) {
    const n = Math.floor(data.length / 3);
    samples = new Int16Array(n);
    for (let i = 0; i < n; i++) samples[i] = (data[i * 3 + 1] | (data[i * 3 + 2] << 8));
  } else if (bits === 32) {
    const n = Math.floor(data.length / 4);
    samples = new Int16Array(n);
    for (let i = 0; i < n; i++) samples[i] = data.readInt32LE(i * 4) >> 16;
  } else {
    throw new Error("不支持的位深 " + bits);
  }
  let mono;
  if (channels === 1) mono = samples;
  else {
    const n = Math.floor(samples.length / channels);
    mono = new Int16Array(n);
    for (let i = 0; i < n; i++) mono[i] = samples[i * channels];
  }
  if (rate === RATE) return mono;
  // 线性插值重采样到 16k
  const outLen = Math.max(1, Math.round((mono.length * RATE) / rate));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = (i * rate) / RATE;
    const i0 = Math.floor(pos), i1 = Math.min(mono.length - 1, i0 + 1);
    const f = pos - i0;
    out[i] = Math.round(mono[i0] * (1 - f) + mono[i1] * f);
  }
  return out;
}

export function loadSound(name) {
  const file = path.join(SOUND_DIR, (SOUND_FILES[name] || name) + ".wav");
  if (fs.existsSync(file)) {
    try {
      const { fmt, data } = parseWav(fs.readFileSync(file));
      return toMono16k(fmt, data);
    } catch (e) {
      console.error("[sound] " + file + " 无法使用，改用内置音：" + e.message);
    }
  }
  const gen = SOUNDS[name] || SOUNDS.ok;
  return gen();
}
