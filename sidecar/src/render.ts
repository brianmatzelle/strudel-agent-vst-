/**
 * Phase 0 headless Strudel renderer.
 *
 * Usage: npx tsx src/render.ts '<pattern code>' <out.wav> [bars] [bpm]
 *
 * Renders a Strudel pattern to a 16-bit PCM stereo WAV at 44.1kHz using
 * node-web-audio-api's OfflineAudioContext + superdough.
 */

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as wa from 'node-web-audio-api';
import { OfflineAudioContext, AudioContext, AudioBuffer } from 'node-web-audio-api';

// Strudel/superdough reference these classes via globalThis (e.g. `instanceof AudioNode`).
// Mirror every export onto globalThis before importing strudel/superdough.
const g = globalThis as any;
for (const [name, value] of Object.entries(wa)) {
  if (value && (typeof value === 'function' || typeof value === 'object')) {
    g[name] = value;
  }
}

// Superdough's release path does `try { node.stop() } catch { node.start(t+5); node.stop(); }`
// which assumes browser leniency. node-web-audio-api strictly throws on double-start,
// surfacing as an unhandled exception from an onended callback after the render completes.
// Make start/stop idempotent on AudioScheduledSourceNode.
const SchedSrc = (wa as any).AudioScheduledSourceNode;
if (SchedSrc?.prototype) {
  for (const method of ['start', 'stop']) {
    const orig = SchedSrc.prototype[method];
    SchedSrc.prototype[method] = function (...args: unknown[]) {
      try {
        return orig.apply(this, args);
      } catch (err) {
        const msg = String((err as Error)?.message ?? err);
        if (/cannot (call|stop|start)|InvalidState|already started|already stopped/i.test(msg)) return;
        throw err;
      }
    };
  }
}

import * as core from '@strudel/core';
import * as mini from '@strudel/mini';
import * as tonal from '@strudel/tonal';
import * as webaudio from '@strudel/webaudio';
import {
  setAudioContext,
  setSuperdoughAudioController,
  initAudio,
  superdough,
  registerSynthSounds,
  registerZZFXSounds,
} from 'superdough';
import { SuperdoughAudioController } from 'superdough/superdoughoutput.mjs';

// Strudel's npm dist bundles can ship duplicate Pattern classes across modules,
// which silently breaks mini-notation parsing of double-quoted strings.
// Re-register defensively after imports.
core.setStringParser(mini.mini);

const code = process.argv[2] ?? 'note("c3 e3 g3 c4").s("sawtooth").gain(0.5)';
const outPathArg = process.argv[3] ?? 'out.wav';
const bars = Number(process.argv[4] ?? 4);
const bpm = Number(process.argv[5] ?? 120);

// In Strudel one cycle == one bar by convention. cps = cycles per second.
// 4 beats per bar, so cps = bpm / (60 * 4).
const cps = bpm / (60 * 4);
const sampleRate = 44100;
const begin = 0;
const end = bars; // cycles
const renderSeconds = (end - begin) / cps;
const frameCount = Math.ceil(renderSeconds * sampleRate);

const ctx = new OfflineAudioContext({
  numberOfChannels: 2,
  length: frameCount,
  sampleRate,
});

setAudioContext(ctx as unknown as AudioContext);
setSuperdoughAudioController(new SuperdoughAudioController(ctx));
await initAudio({});
// Built-in synths and ZZFX sounds aren't registered automatically — must opt in.
registerSynthSounds();
registerZZFXSounds();

// Make all strudel/webaudio exports available to evaluate()
await core.evalScope(core, mini, tonal, webaudio);

const evaluated = await core.evaluate(code);
const pattern = evaluated.pattern;
if (!pattern || typeof pattern.queryArc !== 'function') {
  throw new Error(`Evaluated value is not a Strudel pattern: ${typeof pattern}`);
}

console.log(`[render] code: ${code}`);
console.log(`[render] ${bars} bars @ ${bpm} BPM (cps=${cps.toFixed(4)}, ${renderSeconds.toFixed(2)}s, ${frameCount} frames)`);

const haps = pattern
  .queryArc(begin, end, { _cps: cps })
  .sort((a: any, b: any) => a.whole.begin.valueOf() - b.whole.begin.valueOf());

console.log(`[render] ${haps.length} haps queued`);

let triggered = 0;
for (const hap of haps) {
  if (!hap.hasOnset()) continue;
  hap.ensureObjectValue();
  const t = (hap.whole.begin.valueOf() - begin) / cps;
  const duration = hap.duration / cps;
  try {
    await superdough(hap.value, t, duration, cps, t);
    triggered++;
  } catch (err) {
    console.warn('[render] hap error', err);
  }
}
console.log(`[render] ${triggered} haps triggered, rendering...`);

const t0 = Date.now();
const buffer = await ctx.startRendering();
const t1 = Date.now();
console.log(`[render] rendered ${(t1 - t0) / 1000}s of wall time for ${renderSeconds.toFixed(2)}s of audio`);

const outPath = resolve(outPathArg);
writeFileSync(outPath, audioBufferToPcm16Wav(buffer));
console.log(`[render] wrote ${outPath}`);

// AudioBuffer → 16-bit PCM stereo WAV (Buffer)
function audioBufferToPcm16Wav(buf: AudioBuffer): Buffer {
  const numChannels = buf.numberOfChannels;
  const sr = buf.sampleRate;
  const length = buf.length;

  const channels: Float32Array[] = [];
  for (let i = 0; i < numChannels; i++) {
    channels.push(buf.getChannelData(i));
  }

  // Interleave
  const interleaved = new Float32Array(length * numChannels);
  for (let i = 0; i < length; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      interleaved[i * numChannels + ch] = channels[ch][i];
    }
  }

  const bytesPerSample = 2;
  const dataSize = interleaved.length * bytesPerSample;
  const out = Buffer.alloc(44 + dataSize);

  // RIFF header
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataSize, 4);
  out.write('WAVE', 8, 'ascii');
  // fmt chunk
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16); // PCM chunk size
  out.writeUInt16LE(1, 20); // PCM format
  out.writeUInt16LE(numChannels, 22);
  out.writeUInt32LE(sr, 24);
  out.writeUInt32LE(sr * numChannels * bytesPerSample, 28); // byte rate
  out.writeUInt16LE(numChannels * bytesPerSample, 32); // block align
  out.writeUInt16LE(16, 34); // bits per sample
  // data chunk
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < interleaved.length; i++) {
    let s = Math.max(-1, Math.min(1, interleaved[i]));
    s = s < 0 ? s * 0x8000 : s * 0x7fff;
    out.writeInt16LE(s | 0, offset);
    offset += 2;
  }

  return out;
}
