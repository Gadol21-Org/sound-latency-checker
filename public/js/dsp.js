/**
 * Pure DSP utilities and streaming matched-filter ChirpDetector.
 * Zero DOM/browser globals so it runs identically in Web Workers and Node tests.
 */

export const CHIRP_DEFAULTS = Object.freeze({
  durationSec: 0.12,
  fLow: 500,
  fHigh: 2500,
  sweep: 'linear',
  vadBurstSec: 0.35,
  vadGapSec: 0.1,
  vadAmplitude: 0.18,
});

export function decimateBlock(samples, factor) {
  if (factor <= 1) return Float32Array.from(samples);
  const outLen = Math.floor(samples.length / factor);
  const out = new Float32Array(outLen);
  const inv = 1 / factor;
  for (let i = 0; i < outLen; i++) {
    let sum = 0;
    const base = i * factor;
    for (let j = 0; j < factor; j++) {
      sum += samples[base + j];
    }
    out[i] = sum * inv;
  }
  return out;
}

function zeroMeanAndNormalize(arr) {
  const n = arr.length;
  const out = new Float32Array(n);
  if (n === 0) return { data: out, norm: 0 };

  let mean = 0;
  for (let i = 0; i < n; i++) mean += arr[i];
  mean /= n;

  let energy = 0;
  for (let i = 0; i < n; i++) {
    const v = arr[i] - mean;
    out[i] = v;
    energy += v * v;
  }

  const norm = Math.sqrt(energy);
  if (norm > 0) {
    const inv = 1 / norm;
    for (let i = 0; i < n; i++) out[i] *= inv;
  }
  return { data: out, norm };
}

function createAnalyticChirp({ sampleRate, durationSec, fStart, fEnd, sweep = 'linear' }) {
  const length = Math.max(16, Math.round(sampleRate * durationSec));
  const rawI = new Float32Array(length);
  const rawQ = new Float32Array(length);
  const T = length / sampleRate;
  const denom = Math.max(1, length - 1);
  const useLog = sweep === 'log' && fStart > 0 && fEnd > 0 && fStart !== fEnd;
  const ratio = useLog ? fEnd / fStart : 1;
  const logRatio = useLog ? Math.log(ratio) : 1;

  for (let n = 0; n < length; n++) {
    const t = n / sampleRate;
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * n) / denom));
    let phase;
    if (useLog) {
      phase = 2 * Math.PI * fStart * T * ((Math.pow(ratio, t / T) - 1) / logRatio);
    } else {
      phase = 2 * Math.PI * (fStart * t + ((fEnd - fStart) / (2 * T)) * t * t);
    }
    rawI[n] = w * Math.cos(phase);
    rawQ[n] = w * Math.sin(phase);
  }

  const normI = zeroMeanAndNormalize(rawI);
  const normQ = zeroMeanAndNormalize(rawQ);

  return {
    length,
    rawI,
    rawQ,
    templateI: normI.data,
    templateQ: normQ.data,
  };
}

export function generateChirpPair(options = {}) {
  const sampleRate = options.sampleRate ?? 48000;
  const durationSec = options.durationSec ?? CHIRP_DEFAULTS.durationSec;
  const fLow = options.fLow ?? options.fStart ?? CHIRP_DEFAULTS.fLow;
  const fHigh = options.fHigh ?? options.fEnd ?? CHIRP_DEFAULTS.fHigh;
  const sweep = options.sweep ?? CHIRP_DEFAULTS.sweep;

  const A = createAnalyticChirp({
    sampleRate,
    durationSec,
    fStart: fLow,
    fEnd: fHigh,
    sweep,
  });

  const B = createAnalyticChirp({
    sampleRate,
    durationSec,
    fStart: fHigh,
    fEnd: fLow,
    sweep,
  });

  return {
    sampleRate,
    durationSec,
    fLow,
    fHigh,
    sweep,
    A,
    B,
  };
}

export function generateVadWarmup(options = {}) {
  const sampleRate = options.sampleRate ?? 48000;
  const burstSec = options.burstSec ?? CHIRP_DEFAULTS.vadBurstSec;
  const gapSec = options.gapSec ?? CHIRP_DEFAULTS.vadGapSec;
  const amplitude = options.amplitude ?? CHIRP_DEFAULTS.vadAmplitude;

  const burstSamples = Math.max(0, Math.round(sampleRate * burstSec));
  const gapSamples = Math.max(0, Math.round(sampleRate * gapSec));
  const totalSamples = burstSamples + gapSamples;
  const samples = new Float32Array(totalSamples);

  const fadeSamples = Math.min(Math.floor(burstSamples / 3), Math.round(sampleRate * 0.03));
  const harmonics = [
    [150, 0.35],
    [300, 0.25],
    [450, 0.18],
    [600, 0.12],
    [900, 0.06],
    [1200, 0.04],
  ];

  for (let n = 0; n < burstSamples; n++) {
    const t = n / sampleRate;
    let env = 1;
    if (fadeSamples > 0) {
      if (n < fadeSamples) {
        env = 0.5 * (1 - Math.cos((Math.PI * n) / fadeSamples));
      } else if (n >= burstSamples - fadeSamples) {
        const rem = burstSamples - 1 - n;
        env = 0.5 * (1 - Math.cos((Math.PI * rem) / fadeSamples));
      }
    }
    const syllabic = 0.72 + 0.28 * Math.sin(2 * Math.PI * 8 * t);
    let val = 0;
    for (let h = 0; h < harmonics.length; h++) {
      const [freq, weight] = harmonics[h];
      val += weight * Math.sin(2 * Math.PI * freq * t);
    }
    samples[n] = val * env * syllabic * amplitude;
  }

  return {
    samples,
    burstSamples,
    gapSamples,
    totalSamples,
  };
}

export function buildTransmitBuffer({
  sampleRate = 48000,
  chirpType = 'A',
  gain = 0.7,
  vadWarmup = false,
  durationSec = CHIRP_DEFAULTS.durationSec,
  fLow = CHIRP_DEFAULTS.fLow,
  fHigh = CHIRP_DEFAULTS.fHigh,
  sweep = CHIRP_DEFAULTS.sweep,
} = {}) {
  const pair = generateChirpPair({ sampleRate, durationSec, fLow, fHigh, sweep });
  const chirp = chirpType === 'B' ? pair.B : pair.A;

  let prefix = null;
  let chirpOffsetSamples = 0;
  if (vadWarmup) {
    prefix = generateVadWarmup({ sampleRate });
    chirpOffsetSamples = prefix.totalSamples;
  }

  const totalLen = chirpOffsetSamples + chirp.length;
  const samples = new Float32Array(totalLen);
  if (prefix) {
    samples.set(prefix.samples, 0);
  }

  const clampedGain = Math.max(0, Math.min(1, gain));
  for (let i = 0; i < chirp.length; i++) {
    samples[chirpOffsetSamples + i] = chirp.rawI[i] * clampedGain;
  }

  return {
    samples,
    chirpOffsetSamples,
    chirpLengthSamples: chirp.length,
    sampleRate,
    chirpType,
  };
}

export function parabolicInterpolate(yPrev, yCenter, yNext) {
  const denom = yPrev - 2 * yCenter + yNext;
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-12) return 0;
  const delta = (0.5 * (yPrev - yNext)) / denom;
  if (!Number.isFinite(delta)) return 0;
  return Math.max(-0.5, Math.min(0.5, delta));
}

function correlateWindow(buf, offset, tplI, tplQ) {
  const len = tplI.length;
  let sumX = 0;
  let sumX2 = 0;
  let dotI = 0;
  let dotQ = 0;

  for (let i = 0; i < len; i++) {
    const x = buf[offset + i];
    sumX += x;
    sumX2 += x * x;
    dotI += x * tplI[i];
    dotQ += x * tplQ[i];
  }

  const energy = sumX2 - (sumX * sumX) / len;
  if (energy <= len * 1e-9) return 0;

  const mag = Math.sqrt(dotI * dotI + dotQ * dotQ);
  return Math.min(1, mag / Math.sqrt(energy));
}

export class ChirpDetector {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate ?? 48000;
    this.durationSec = options.durationSec ?? CHIRP_DEFAULTS.durationSec;
    this.fLow = options.fLow ?? CHIRP_DEFAULTS.fLow;
    this.fHigh = options.fHigh ?? CHIRP_DEFAULTS.fHigh;
    this.sweep = options.sweep ?? CHIRP_DEFAULTS.sweep;

    this.target = options.target === undefined ? 'A' : options.target;
    this.minThreshold = options.minThreshold ?? 0.38;
    this.snrMultiplier = options.snrMultiplier ?? 5.0;
    this.lockoutSec = options.lockoutSec ?? 0.6;
    this.peakWindowSec = options.peakWindowSec ?? 0.008;

    this.decimFactor = Math.max(1, Math.floor(this.sampleRate / 12000));
    this.coarseStride = 2;
    this.refineRadius = Math.max(16, this.decimFactor * 4);

    const pair = generateChirpPair({
      sampleRate: this.sampleRate,
      durationSec: this.durationSec,
      fLow: this.fLow,
      fHigh: this.fHigh,
      sweep: this.sweep,
    });

    this.templates = {
      A: this.#prepareTemplate(pair.A),
      B: this.#prepareTemplate(pair.B),
    };

    this.fullTemplateLen = pair.A.length;
    this.decimTemplateLen = this.templates.A.decimI.length;

    const historySec = 2.5;
    this.fullCap = Math.max(
      this.fullTemplateLen + this.refineRadius * 4 + 4096,
      Math.round(this.sampleRate * historySec)
    );
    this.decimCap = Math.ceil(this.fullCap / this.decimFactor) + 32;

    this.fullBuf = new Float32Array(this.fullCap);
    this.decimBuf = new Float32Array(this.decimCap);

    this.reset();
  }

  #prepareTemplate(chirp) {
    const decimI = zeroMeanAndNormalize(decimateBlock(chirp.rawI, this.decimFactor)).data;
    const decimQ = zeroMeanAndNormalize(decimateBlock(chirp.rawQ, this.decimFactor)).data;
    return {
      fullI: chirp.templateI,
      fullQ: chirp.templateQ,
      decimI,
      decimQ,
    };
  }

  setConfig(cfg = {}) {
    if (cfg.target !== undefined) {
      if (this.target !== cfg.target) {
        this.pendingPeak = null;
      }
      this.target = cfg.target;
    }
    if (typeof cfg.minThreshold === 'number' && Number.isFinite(cfg.minThreshold)) {
      this.minThreshold = Math.max(0.1, Math.min(0.95, cfg.minThreshold));
    }
    if (typeof cfg.snrMultiplier === 'number' && Number.isFinite(cfg.snrMultiplier)) {
      this.snrMultiplier = Math.max(1, cfg.snrMultiplier);
    }
    if (typeof cfg.lockoutSec === 'number' && Number.isFinite(cfg.lockoutSec)) {
      this.lockoutSec = Math.max(0.05, cfg.lockoutSec);
    }
  }

  setLockoutUntil(sampleIndex) {
    if (Number.isFinite(sampleIndex)) {
      this.lockoutUntilSample = Math.max(this.lockoutUntilSample, Math.round(sampleIndex));
      this.pendingPeak = null;
    }
  }

  clearLockout() {
    this.lockoutUntilSample = -Infinity;
    this.pendingPeak = null;
  }

  reset() {
    this.fullStartSample = 0;
    this.fullWritePos = 0;
    this.decimStartSample = 0;
    this.decimWritePos = 0;
    this.nextDecimSourceSample = 0;
    this.nextCoarseDecimIdx = 0;
    this.expectedNextSample = null;

    this.noiseFloor = 0.055;
    this.lockoutUntilSample = -Infinity;
    this.pendingPeak = null;
  }

  #compactIfNeeded(incomingLen) {
    if (this.fullWritePos + incomingLen <= this.fullCap && this.decimWritePos + Math.ceil(incomingLen / this.decimFactor) + 4 <= this.decimCap) {
      return;
    }

    const minRetainSamples =
      this.fullTemplateLen +
      this.refineRadius * 2 +
      Math.round(this.sampleRate * (this.peakWindowSec + 0.25));

    let keepFromSample = Math.max(
      this.fullStartSample,
      this.fullStartSample + this.fullWritePos - minRetainSamples
    );

    if (this.pendingPeak) {
      const peakNeedStart = this.pendingPeak.bestSample - this.refineRadius - this.decimFactor * 4;
      keepFromSample = Math.min(keepFromSample, peakNeedStart);
    }

    const coarseSample = this.decimStartSample + this.nextCoarseDecimIdx * this.decimFactor;
    keepFromSample = Math.min(keepFromSample, coarseSample - this.refineRadius - this.decimFactor * 4);
    keepFromSample = Math.max(this.fullStartSample, keepFromSample);

    const dropDecim = Math.floor((keepFromSample - this.decimStartSample) / this.decimFactor);
    if (dropDecim <= 0) return;

    const dropFull = dropDecim * this.decimFactor;
    if (dropFull <= 0 || dropFull >= this.fullWritePos || dropDecim >= this.decimWritePos) {
      return;
    }

    this.fullBuf.copyWithin(0, dropFull, this.fullWritePos);
    this.fullWritePos -= dropFull;
    this.fullStartSample += dropFull;

    this.decimBuf.copyWithin(0, dropDecim, this.decimWritePos);
    this.decimWritePos -= dropDecim;
    this.decimStartSample += dropFull;
    this.nextCoarseDecimIdx = Math.max(0, this.nextCoarseDecimIdx - dropDecim);
  }

  #tryFinalizePendingPeak(tpl, detections) {
    if (!this.pendingPeak) return false;
    const peak = this.pendingPeak;
    const fullEndAvailable = this.fullStartSample + this.fullWritePos;
    const searchStart = peak.bestSample - this.refineRadius;
    const searchEnd = peak.bestSample + this.refineRadius;
    const neededEnd = searchEnd + 1 + this.fullTemplateLen;

    if (fullEndAvailable < Math.max(peak.windowEndSample + this.fullTemplateLen, neededEnd)) {
      return false;
    }

    const minOffset = Math.max(0, searchStart - this.fullStartSample);
    const maxOffset = Math.min(
      this.fullWritePos - this.fullTemplateLen,
      searchEnd - this.fullStartSample
    );

    if (maxOffset >= minOffset) {
      let bestOffset = minOffset;
      let bestCorr = -1;
      for (let off = minOffset; off <= maxOffset; off++) {
        const c = correlateWindow(this.fullBuf, off, tpl.fullI, tpl.fullQ);
        if (c > bestCorr) {
          bestCorr = c;
          bestOffset = off;
        }
      }

      let frac = 0;
      if (bestOffset > 0 && bestOffset + 1 + this.fullTemplateLen <= this.fullWritePos) {
        const cPrev = correlateWindow(this.fullBuf, bestOffset - 1, tpl.fullI, tpl.fullQ);
        const cNext = correlateWindow(this.fullBuf, bestOffset + 1, tpl.fullI, tpl.fullQ);
        frac = parabolicInterpolate(cPrev, bestCorr, cNext);
      }
      const refinedSample = this.fullStartSample + bestOffset + frac;

      if (bestCorr >= peak.threshold) {
        const lockoutSamples = Math.round(this.lockoutSec * this.sampleRate);
        this.lockoutUntilSample = Math.round(refinedSample) + lockoutSamples;
        detections.push({
          target: this.target,
          sampleIndex: refinedSample,
          correlation: bestCorr,
          noiseFloor: this.noiseFloor,
          snr: bestCorr / Math.max(this.noiseFloor, 1e-6),
          threshold: peak.threshold,
        });
      }
    }

    this.pendingPeak = null;
    return true;
  }

  processChunk(samples, startSampleIndex) {
    const chunk = samples instanceof Float32Array ? samples : Float32Array.from(samples);
    const len = chunk.length;

    let sumSq = 0;
    let peakAbs = 0;
    for (let i = 0; i < len; i++) {
      const v = chunk[i];
      const abs = v < 0 ? -v : v;
      if (abs > peakAbs) peakAbs = abs;
      sumSq += v * v;
    }
    const rms = len > 0 ? Math.sqrt(sumSq / len) : 0;

    if (this.expectedNextSample === null) {
      this.fullStartSample = startSampleIndex;
      this.decimStartSample = startSampleIndex;
      this.nextDecimSourceSample = startSampleIndex;
    } else if (Math.abs(startSampleIndex - this.expectedNextSample) > 1) {
      this.reset();
      this.fullStartSample = startSampleIndex;
      this.decimStartSample = startSampleIndex;
      this.nextDecimSourceSample = startSampleIndex;
    }
    this.expectedNextSample = startSampleIndex + len;

    this.#compactIfNeeded(len);

    if (this.fullWritePos + len > this.fullCap) {
      const overflow = this.fullWritePos + len - this.fullCap;
      this.reset();
      const sliceStart = Math.max(0, overflow);
      const kept = chunk.subarray(sliceStart);
      this.fullStartSample = startSampleIndex + sliceStart;
      this.decimStartSample = this.fullStartSample;
      this.nextDecimSourceSample = this.fullStartSample;
      this.fullBuf.set(kept, 0);
      this.fullWritePos = kept.length;
    } else {
      this.fullBuf.set(chunk, this.fullWritePos);
      this.fullWritePos += len;
    }

    const invFactor = 1 / this.decimFactor;
    let srcOff = this.nextDecimSourceSample - this.fullStartSample;
    while (srcOff + this.decimFactor <= this.fullWritePos && this.decimWritePos < this.decimCap) {
      let acc = 0;
      for (let j = 0; j < this.decimFactor; j++) {
        acc += this.fullBuf[srcOff + j];
      }
      this.decimBuf[this.decimWritePos++] = acc * invFactor;
      srcOff += this.decimFactor;
      this.nextDecimSourceSample += this.decimFactor;
    }

    const detections = [];
    let maxCorr = 0;
    const tpl = this.target ? this.templates[this.target] : null;
    const peakWindowSamples = Math.round(this.peakWindowSec * this.sampleRate);

    if (!tpl) {
      if (this.decimWritePos > this.decimTemplateLen) {
        this.nextCoarseDecimIdx = Math.max(
          this.nextCoarseDecimIdx,
          this.decimWritePos - this.decimTemplateLen
        );
      }
      return {
        detections,
        maxCorr: 0,
        noiseFloor: this.noiseFloor,
        threshold: Math.max(this.minThreshold, this.noiseFloor * this.snrMultiplier),
        rms,
        peakAbs,
      };
    }

    while (this.nextCoarseDecimIdx + this.decimTemplateLen <= this.decimWritePos) {
      const d = this.nextCoarseDecimIdx;
      const samplePos = this.decimStartSample + d * this.decimFactor;

      if (this.pendingPeak && samplePos >= this.pendingPeak.windowEndSample) {
        const finalized = this.#tryFinalizePendingPeak(tpl, detections);
        if (!finalized) break;
      }

      const corr = correlateWindow(this.decimBuf, d, tpl.decimI, tpl.decimQ);
      if (corr > maxCorr) maxCorr = corr;

      const effectiveThreshold = Math.max(this.minThreshold, this.noiseFloor * this.snrMultiplier);

      if (samplePos >= this.lockoutUntilSample) {
        if (corr >= effectiveThreshold) {
          if (!this.pendingPeak) {
            this.pendingPeak = {
              firstTriggerSample: samplePos,
              windowEndSample: samplePos + peakWindowSamples,
              bestSample: samplePos,
              bestCorr: corr,
              threshold: effectiveThreshold,
            };
          } else if (corr > this.pendingPeak.bestCorr) {
            this.pendingPeak.bestCorr = corr;
            this.pendingPeak.bestSample = samplePos;
            this.pendingPeak.threshold = Math.min(this.pendingPeak.threshold, effectiveThreshold);
          }
        } else if (!this.pendingPeak && corr > 0) {
          const capped = Math.min(corr, 0.14);
          this.noiseFloor = Math.max(
            0.03,
            Math.min(0.11, this.noiseFloor * 0.9995 + capped * 0.0005)
          );
        }
      }

      this.nextCoarseDecimIdx += this.coarseStride;
    }

    if (this.pendingPeak) {
      this.#tryFinalizePendingPeak(tpl, detections);
    }

    return {
      detections,
      maxCorr,
      noiseFloor: this.noiseFloor,
      threshold: Math.max(this.minThreshold, this.noiseFloor * this.snrMultiplier),
      rms,
      peakAbs,
    };
  }
}
