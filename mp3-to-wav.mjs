// MP3/音频 -> 16kHz 单声道 16bit WAV
import fs from "node:fs";
import { MPEGDecoder } from "mpg123-decoder";

function resampleTo16k(samples, srcRate) {
  if (srcRate === 16000) return samples;
  const outLen = Math.round((samples.length * 16000) / srcRate);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = (i * srcRate) / 16000;
    const i0 = Math.floor(pos), i1 = Math.min(samples.length - 1, i0 + 1);
    const f = pos - i0;
    out[i] = Math.round(samples[i0] * (1 - f) + samples[i1] * f);
  }
  return out;
}

function writeWav(file, pcm) {
  const n = pcm.length * 2;
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + n, 4); h.write("WAVE", 8);
  h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(n, 40);
  fs.writeFileSync(file, Buffer.concat([h, Buffer.from(pcm.buffer, pcm.byteOffset, n)]));
}

const [src, dst] = process.argv.slice(2);
if (!src || !dst) { console.error("用法: node mp3-to-wav.mjs <in.mp3> <out.wav>"); process.exit(2); }
const dec = new MPEGDecoder();
await dec.ready;
const { channelData, samplesDecoded, sampleRate } = dec.decode(new Uint8Array(fs.readFileSync(src)));
const ch = channelData[0];
const pcm = new Int16Array(ch.length);
for (let i = 0; i < ch.length; i++) {
  const v = Math.max(-1, Math.min(1, ch[i]));
  pcm[i] = Math.round(v * 32767);
}
const out = resampleTo16k(pcm, sampleRate);
writeWav(dst, out);
dec.free?.();
console.log(JSON.stringify({ src, dst, srcRate: sampleRate, sec: +(out.length / 16000).toFixed(2), kb: +(fs.statSync(dst).size / 1024).toFixed(0) }));
