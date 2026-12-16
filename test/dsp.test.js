import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTransmitBuffer,
  ChirpDetector,
  generateChirpPair,
  generateVadWarmup,
  parabolicInterpolate,
} from '../public/js/dsp.js';

function streamAudio(detector, buffer, chunkSize = 512) {
  const detections = [];
  for (let offset = 0; offset < buffer.length; offset += chunkSize) {
    const end = Math.min(buffer.length, offset + chunkSize);
    const chunk = buffer.subarray(offset, end);
    const res = detector.processChunk(chunk, offset);
    detections.push(...res.detections);
  }
  return detections;
}

function fractionalDelayBuffer(signal, delaySamples, totalLength) {
  const out = new Float32Array(totalLength);
  for (let i = 0; i < totalLength; i++) {
    const src = i - delaySamples;
    const idx = Math.floor(src);
    const frac = src - idx;
    if (idx >= 0 && idx + 1 < signal.length) {
      out[i] = signal[idx] * (1 - frac) + signal[idx + 1] * frac;
    } else if (idx >= 0 && idx < signal.length && frac === 0) {
      out[i] = signal[idx];
    }
  }
  return out;
}

test('generateChirpPair builds Hann-tapered zero-mean analytic A/B templates', () => {
  const pair = generateChirpPair({ sampleRate: 48000, durationSec: 0.12 });
  assert.equal(pair.A.length, 5760);
  assert.equal(pair.B.length, 5760);
  assert.ok(Math.abs(pair.A.rawI[0]) < 1e-6);
  assert.ok(Math.abs(pair.A.rawI[pair.A.length - 1]) < 1e-6);

  let mean = 0;
  let energy = 0;
  for (let i = 0; i < pair.A.templateI.length; i++) {
    mean += pair.A.templateI[i];
    energy += pair.A.templateI[i] * pair.A.templateI[i];
  }
  assert.ok(Math.abs(mean) < 1e-4);
  assert.ok(Math.abs(energy - 1) < 1e-4);

  const logPair = generateChirpPair({ sampleRate: 44100, durationSec: 0.12, sweep: 'log' });
  assert.equal(logPair.A.length, Math.round(44100 * 0.12));
});

test('parabolicInterpolate finds sub-sample quadratic peak', () => {
  // Parabola y = -(x - 0.3)^2 + 1 -> y(-1)=-0.69, y(0)=0.91, y(1)=0.51
  const delta = parabolicInterpolate(-0.69, 0.91, 0.51);
  assert.ok(Math.abs(delta - 0.3) < 1e-9);
});

test('ChirpDetector recovers integer and fractional delays at 48 kHz and 44.1 kHz', () => {
  for (const [sampleRate, delaySamples] of [
    [48000, 1003.4],
    [48000, 2400],
    [44100, 1850.25],
  ]) {
    const tx = buildTransmitBuffer({ sampleRate, chirpType: 'A', gain: 0.7 });
    const totalLen = Math.ceil(delaySamples) + tx.samples.length + Math.round(0.1 * sampleRate);
    const rx = fractionalDelayBuffer(tx.samples, delaySamples, totalLen);

    const detector = new ChirpDetector({ sampleRate, target: 'A', minThreshold: 0.38 });
    const dets = streamAudio(detector, rx, 512);

    assert.equal(dets.length, 1, `Expected 1 detection at ${sampleRate} Hz`);
    const errMs = (Math.abs(dets[0].sampleIndex - delaySamples) / sampleRate) * 1000;
    assert.ok(errMs < 0.08, `Expected sub-0.08 ms error, got ${errMs.toFixed(4)} ms`);
    assert.ok(dets[0].correlation > 0.95);
  }
});

test('ChirpDetector is invariant to polarity inversion and 90-degree phase shift', () => {
  const sampleRate = 48000;
  const pair = generateChirpPair({ sampleRate });
  const delay = 1500;
  const totalLen = delay + pair.A.length + 4800;

  // Polarity inverted
  const invRx = new Float32Array(totalLen);
  for (let i = 0; i < pair.A.length; i++) invRx[delay + i] = -0.6 * pair.A.rawI[i];
  const detInv = streamAudio(new ChirpDetector({ sampleRate, target: 'A' }), invRx);
  assert.equal(detInv.length, 1);
  assert.ok(Math.abs(detInv[0].sampleIndex - delay) < 0.15);
  assert.ok(detInv[0].correlation > 0.98);

  // 90-degree quadrature phase shifted
  const quadRx = new Float32Array(totalLen);
  for (let i = 0; i < pair.A.length; i++) quadRx[delay + i] = 0.6 * pair.A.rawQ[i];
  const detQuad = streamAudio(new ChirpDetector({ sampleRate, target: 'A' }), quadRx);
  assert.equal(detQuad.length, 1);
  assert.ok(Math.abs(detQuad[0].sampleIndex - delay) < 0.15);
  assert.ok(detQuad[0].correlation > 0.98);
});

test('Chirp A and Chirp B remain isolated (no cross-triggering)', () => {
  const sampleRate = 48000;
  const txA = buildTransmitBuffer({ sampleRate, chirpType: 'A', gain: 0.8 });
  const txB = buildTransmitBuffer({ sampleRate, chirpType: 'B', gain: 0.8 });

  const bufA = new Float32Array(txA.samples.length + 4800);
  bufA.set(txA.samples, 1200);
  const detBOnA = streamAudio(new ChirpDetector({ sampleRate, target: 'B', minThreshold: 0.35 }), bufA);
  assert.equal(detBOnA.length, 0);

  const bufB = new Float32Array(txB.samples.length + 4800);
  bufB.set(txB.samples, 1200);
  const detAOnB = streamAudio(new ChirpDetector({ sampleRate, target: 'A', minThreshold: 0.35 }), bufB);
  assert.equal(detAOnB.length, 0);
});

test('VAD warm-up burst does not false-trigger and chirp is detected at exact offset', () => {
  const sampleRate = 48000;
  const warmup = generateVadWarmup({ sampleRate });
  assert.ok(warmup.totalSamples > 15000);

  const tx = buildTransmitBuffer({ sampleRate, chirpType: 'A', gain: 0.75, vadWarmup: true });
  const channelDelay = 3120; // 65 ms
  const rx = new Float32Array(channelDelay + tx.samples.length + 4800);
  rx.set(tx.samples, channelDelay);

  const detector = new ChirpDetector({ sampleRate, target: 'A', minThreshold: 0.38 });
  const dets = streamAudio(detector, rx, 512);

  assert.equal(dets.length, 1);
  const expectedChirpStart = channelDelay + tx.chirpOffsetSamples;
  const errSamples = Math.abs(dets[0].sampleIndex - expectedChirpStart);
  assert.ok(errSamples < 0.25, `Expected < 0.25 sample error, got ${errSamples}`);
});

test('Refractory lockout suppresses echoes inside 600 ms and permits chirps afterward', () => {
  const sampleRate = 48000;
  const tx = buildTransmitBuffer({ sampleRate, chirpType: 'B', gain: 0.8 });
  const firstAt = 2400;
  const echoAt = firstAt + Math.round(0.18 * sampleRate); // 180 ms later (inside 600 ms lockout)
  const secondAt = firstAt + Math.round(0.9 * sampleRate); // 900 ms later (outside lockout)

  const rx = new Float32Array(secondAt + tx.samples.length + 4800);
  for (let i = 0; i < tx.samples.length; i++) {
    rx[firstAt + i] += tx.samples[i];
    rx[echoAt + i] += 0.65 * tx.samples[i];
    rx[secondAt + i] += tx.samples[i];
  }

  const detector = new ChirpDetector({ sampleRate, target: 'B', lockoutSec: 0.6 });
  const dets = streamAudio(detector, rx, 512);
  assert.equal(dets.length, 2);
  assert.ok(Math.abs(dets[0].sampleIndex - firstAt) < 0.25);
  assert.ok(Math.abs(dets[1].sampleIndex - secondAt) < 0.25);
});
