#!/usr/bin/env node
// Writes a short synthetic WAV for Chromium's fake microphone (--use-file-for-fake-audio-capture), so browser tests
// record something with a level and pauses without anyone's voice: a few hummed "words" (a low tone with harmonics,
// rising and falling in loudness) with short silences between. No recorded or synthesised speech.
//
//   node scripts/make-test-audio.mjs <out.wav> [--seconds 6]
//
// Mono, 48 kHz, 16-bit PCM. The same input always gives the same bytes.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The WAV file's bytes. Words of 0.45–0.8 s, each followed by 0.25 s of silence, peaking near −6 dBFS. */
export function makeTestWav({ seconds = 6, sampleRate = 48_000 } = {}) {
  const n = Math.round(seconds * sampleRate);
  const pcm = new Int16Array(n);
  const words = [0.45, 0.7, 0.55, 0.8, 0.5, 0.65];
  const pitches = [196, 220, 175, 247, 208, 185];
  let t = 0.2; // a moment of silence first
  for (let w = 0; t < seconds; w++) {
    const len = words[w % words.length];
    const f0 = pitches[w % pitches.length];
    const start = Math.round(t * sampleRate);
    const end = Math.min(n, Math.round((t + len) * sampleRate));
    for (let i = start; i < end; i++) {
      const x = (i - start) / sampleRate;
      const env = Math.sin((Math.PI * x) / len) ** 2; // swells and fades: no clicks
      const glide = f0 * (1 + 0.06 * Math.sin(2 * Math.PI * 3 * x));
      const ph = 2 * Math.PI * glide * x;
      const v = 0.55 * Math.sin(ph) + 0.25 * Math.sin(2 * ph) + 0.12 * Math.sin(3 * ph);
      pcm[i] = Math.round(Math.max(-1, Math.min(1, 0.5 * env * v)) * 32767);
    }
    t += len + 0.25;
  }
  const data = Buffer.from(pcm.buffer);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii');
  head.writeUInt32LE(16, 16);            // fmt chunk size
  head.writeUInt16LE(1, 20);             // PCM
  head.writeUInt16LE(1, 22);             // mono
  head.writeUInt32LE(sampleRate, 24);
  head.writeUInt32LE(sampleRate * 2, 28); // bytes a second
  head.writeUInt16LE(2, 32);             // bytes a frame
  head.writeUInt16LE(16, 34);            // bits a sample
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** Writes the WAV to `out` (folders made as needed) and returns its absolute path. */
export function writeTestWav(out, options) {
  const file = resolve(out);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, makeTestWav(options));
  return file;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--seconds');
  const seconds = i >= 0 ? Number(args[i + 1]) : 6;
  const out = args.find((a, j) => !a.startsWith('--') && !(i >= 0 && j === i + 1));
  if (!out || !(seconds > 0 && seconds <= 60)) {
    console.error('usage: node scripts/make-test-audio.mjs <out.wav> [--seconds 1-60]');
    process.exit(2);
  }
  console.log(writeTestWav(out, { seconds }));
}
