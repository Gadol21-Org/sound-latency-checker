/**
 * Web Worker running ChirpDetector off the main UI thread.
 */

import { ChirpDetector } from './dsp.js';

let detector = null;

function buildWaveformPreview(samples, points = 32) {
  const len = samples.length;
  const out = new Float32Array(points);
  if (len === 0) return out;
  const step = Math.max(1, Math.floor(len / points));
  for (let i = 0; i < points; i++) {
    const start = Math.min(len - 1, i * step);
    const end = Math.min(len, start + step);
    let peakVal = 0;
    let maxAbs = -1;
    for (let j = start; j < end; j++) {
      const v = samples[j];
      const abs = v < 0 ? -v : v;
      if (abs > maxAbs) {
        maxAbs = abs;
        peakVal = v;
      }
    }
    out[i] = peakVal;
  }
  return out;
}

self.onmessage = (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'init') {
    detector = new ChirpDetector(msg.config || {});
    self.postMessage({
      type: 'ready',
      sampleRate: detector.sampleRate,
    });
  } else if (msg.type === 'set_config') {
    detector?.setConfig(msg.config || {});
  } else if (msg.type === 'set_lockout') {
    detector?.setLockoutUntil(msg.sampleIndex);
  } else if (msg.type === 'clear_lockout') {
    detector?.clearLockout();
  } else if (msg.type === 'reset') {
    detector?.reset();
  } else if (msg.type === 'audio_chunk') {
    if (!detector) return;
    const samples =
      msg.samples instanceof Float32Array ? msg.samples : Float32Array.from(msg.samples || []);
    const res = detector.processChunk(samples, msg.startSampleIndex);

    for (let i = 0; i < res.detections.length; i++) {
      self.postMessage({
        type: 'detection',
        ...res.detections[i],
      });
    }

    const preview = buildWaveformPreview(samples, 32);
    self.postMessage(
      {
        type: 'telemetry',
        startSampleIndex: msg.startSampleIndex,
        sampleCount: samples.length,
        rms: res.rms,
        peakAbs: res.peakAbs,
        maxCorr: res.maxCorr,
        noiseFloor: res.noiseFloor,
        threshold: res.threshold,
        waveformPreview: preview,
      },
      [preview.buffer]
    );
  }
};
