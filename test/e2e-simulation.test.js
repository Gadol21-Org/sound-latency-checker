import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createServer } from '../server.js';
import { buildTransmitBuffer, ChirpDetector } from '../public/js/dsp.js';
import { ClockSyncClient } from '../public/js/clock-sync.js';
import {
  computeCalibrationStats,
  computePingPongTrial,
  summarizeRun,
} from '../public/js/stats.js';

function startServer() {
  const server = createServer({ heartbeatMs: 60000 });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, wsUrl: `ws://127.0.0.1:${port}/ws` });
    });
  });
}

function connectClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

/**
 * Deterministic PRNG (Mulberry32) for repeatable noise + codec/jitter simulation.
 */
function makeRng(seed = 42) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Simulates passing audio played at fsSrc through an acoustic/VoIP channel
 * with delay, optional polarity inversion, echo, and noise, captured at fsDst.
 */
function renderAcousticChannel({
  txSamples,
  fsSrc,
  fsDst,
  delaySec,
  gain = 0.7,
  polarity = 1,
  echoDelaySec = 0.14,
  echoGain = 0.25,
  noiseStd = 0.015,
  tailSec = 0.15,
  rng,
}) {
  const txDurSec = txSamples.length / fsSrc;
  const totalOutLen = Math.ceil((delaySec + txDurSec + echoDelaySec + tailSec) * fsDst);
  const out = new Float32Array(totalOutLen);

  for (let i = 0; i < totalOutLen; i++) {
    const tDst = i / fsDst;

    // Direct path
    const tDirect = tDst - delaySec;
    if (tDirect >= 0 && tDirect < txDurSec) {
      const idx = tDirect * fsSrc;
      const lo = Math.floor(idx);
      const frac = idx - lo;
      const s0 = txSamples[lo] ?? 0;
      const s1 = txSamples[lo + 1] ?? s0;
      out[i] += polarity * gain * (s0 * (1 - frac) + s1 * frac);
    }

    // Room echo
    const tEcho = tDst - delaySec - echoDelaySec;
    if (tEcho >= 0 && tEcho < txDurSec) {
      const idx = tEcho * fsSrc;
      const lo = Math.floor(idx);
      const frac = idx - lo;
      const s0 = txSamples[lo] ?? 0;
      const s1 = txSamples[lo + 1] ?? s0;
      out[i] += echoGain * (s0 * (1 - frac) + s1 * frac);
    }

    // Additive Gaussian-ish mic noise (Box-Muller approximation via sum of uniforms)
    if (noiseStd > 0) {
      const n = (rng() + rng() + rng() - 1.5) * 2 * noiseStd;
      out[i] += n;
    }
  }

  return out;
}

function feedDetectorInChunks(detector, buffer, startSampleIndex, chunkSize = 512) {
  const detections = [];
  for (let off = 0; off < buffer.length; off += chunkSize) {
    const end = Math.min(buffer.length, off + chunkSize);
    const res = detector.processChunk(buffer.subarray(off, end), startSampleIndex + off);
    detections.push(...res.detections);
  }
  return detections;
}

test('End-to-end two-party acoustic ping-pong simulation with mismatched sample rates and unsynced clocks', async () => {
  const { server, wsUrl } = await startServer();
  const rng = makeRng(20261216);

  // Device specs: mismatched sample rates and asymmetric hardware I/O pipelines
  const fs1 = 48000;
  const fs2 = 44100;
  const O1 = 28.5;
  const I1 = 35.7;
  const C1_true = O1 + I1; // 64.2 ms

  const O2 = 19.3;
  const I2 = 22.1;
  const C2_true = O2 + I2; // 41.4 ms

  // True unsynced wall clock offset (User 2 is +4321.5 ms ahead of User 1)
  const trueClockOffsetMs = 4321.5;
  let simWall1Ms = 100000;
  const wall1Now = () => simWall1Ms;
  const wall2Now = () => simWall1Ms + trueClockOffsetMs;

  const ws1 = await connectClient(`${wsUrl}?room=e2e&role=1`);
  const ws2 = await connectClient(`${wsUrl}?room=e2e&role=2`);

  try {
    // Wire User 2 WS handler for clock pings + trial metadata
    const syncClient = new ClockSyncClient({
      wallNow: wall1Now,
      sendPing: (msg) => ws1.send(JSON.stringify(msg)),
    });

    const replyWaiters = new Map();
    const armedTrials = new Map();

    ws1.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'clock_pong') syncClient.handlePong(msg);
      if (msg.type === 'chirp_reply_meta') {
        const resolve = replyWaiters.get(msg.trialId);
        if (resolve) {
          replyWaiters.delete(msg.trialId);
          resolve(msg);
        }
      }
    });

    ws2.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'clock_ping') {
        ws2.send(
          JSON.stringify({
            type: 'clock_pong',
            seq: msg.seq,
            t1: msg.t1,
            t2: wall2Now(),
            t3: wall2Now(),
          })
        );
      } else if (msg.type === 'trial_armed') {
        armedTrials.set(msg.trialId, msg);
      }
    });

    // Step 1: 5-chirp acoustic self-calibration on both devices
    const cal1Samples = [];
    const calDet1 = new ChirpDetector({ sampleRate: fs1, target: 'A', lockoutSec: 0.45 });
    for (let i = 0; i < 5; i++) {
      const sCal = 10000 + i * 48000;
      const tx = buildTransmitBuffer({ sampleRate: fs1, chirpType: 'A', gain: 0.7 });
      const rx = renderAcousticChannel({
        txSamples: tx.samples,
        fsSrc: fs1,
        fsDst: fs1,
        delaySec: C1_true / 1000,
        noiseStd: 0.01,
        rng,
      });
      const dets = feedDetectorInChunks(calDet1, rx, sCal);
      assert.equal(dets.length, 1);
      cal1Samples.push(((dets[0].sampleIndex - sCal) / fs1) * 1000);
    }
    const cal1 = computeCalibrationStats(cal1Samples);
    assert.equal(cal1.stable, true);
    assert.ok(Math.abs(cal1.medianMs - C1_true) < 0.08, `C1 error too high: ${cal1.medianMs}`);

    const cal2Samples = [];
    const calDet2 = new ChirpDetector({ sampleRate: fs2, target: 'A', lockoutSec: 0.45 });
    for (let i = 0; i < 5; i++) {
      const sCal = 10000 + i * 44100;
      const tx = buildTransmitBuffer({ sampleRate: fs2, chirpType: 'A', gain: 0.7 });
      const rx = renderAcousticChannel({
        txSamples: tx.samples,
        fsSrc: fs2,
        fsDst: fs2,
        delaySec: C2_true / 1000,
        noiseStd: 0.01,
        rng,
      });
      const dets = feedDetectorInChunks(calDet2, rx, sCal);
      assert.equal(dets.length, 1);
      cal2Samples.push(((dets[0].sampleIndex - sCal) / fs2) * 1000);
    }
    const cal2 = computeCalibrationStats(cal2Samples);
    assert.equal(cal2.stable, true);
    assert.ok(Math.abs(cal2.medianMs - C2_true) < 0.08, `C2 error too high: ${cal2.medianMs}`);

    // Share User 2 calibration over WS
    ws2.send(JSON.stringify({ type: 'calibration_update', ...cal2, sampleRate: fs2 }));

    // Step 2: 30-exchange NTP clock sync over real WS server
    const clockSync = await syncClient.run({ count: 30, spacingMs: 0 });
    assert.equal(clockSync.sampleCount, 30);
    assert.ok(Math.abs(clockSync.offsetMs - trueClockOffsetMs) < 1.0);

    // Step 3: 10 acoustic ping-pong trials with VAD warm-up + polarity inversion + echoes
    const det1 = new ChirpDetector({ sampleRate: fs1, target: 'B', lockoutSec: 0.6 });
    const det2 = new ChirpDetector({ sampleRate: fs2, target: 'A', lockoutSec: 0.6 });

    const trueL1to2Base = 112.4;
    const trueL2to1Base = 67.6;
    const trueRttBase = trueL1to2Base + trueL2to1Base; // 180.0 ms
    const trials = [];

    for (let trialId = 1; trialId <= 10; trialId++) {
      ws1.send(JSON.stringify({ type: 'trial_armed', trialId }));
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(armedTrials.has(trialId));

      // Slight symmetric zero-mean jitter per trial so median matches base
      const jitter12 = (trialId % 2 === 0 ? 1 : -1) * 0.8;
      const jitter21 = (trialId % 2 === 0 ? -1 : 1) * 0.8;
      const L1to2 = trueL1to2Base + jitter12;
      const L2to1 = trueL2to1Base + jitter21;

      const baseSample1 = trialId * 144000; // 3 s spacing on User 1 clock
      const txA = buildTransmitBuffer({ sampleRate: fs1, chirpType: 'A', gain: 0.75, vadWarmup: true });
      const s1Sample = baseSample1 + txA.chirpOffsetSamples;
      const s1WallMs = simWall1Ms;

      // User 1 Speaker (O1) -> Calling App (L1to2) -> User 2 Mic (I2), with VoIP polarity inversion (-1)
      const ch1to2DelaySec = (O1 + L1to2 + I2) / 1000;
      const rx2 = renderAcousticChannel({
        txSamples: txA.samples,
        fsSrc: fs1,
        fsDst: fs2,
        delaySec: ch1to2DelaySec,
        polarity: -1,
        echoGain: 0.3,
        noiseStd: 0.015,
        rng,
      });

      const baseSample2 = trialId * 132300; // independent sample clock origin on User 2
      const rx2StartSample = baseSample2 - Math.round((txA.chirpOffsetSamples / fs1) * fs2);
      const det2List = feedDetectorInChunks(det2, rx2, rx2StartSample);
      assert.equal(det2List.length, 1, `Trial ${trialId}: User 2 should detect exactly 1 Chirp A`);
      const r2Sample = det2List[0].sampleIndex;
      const r2WallMs = s1WallMs + O1 + L1to2 + I2 + trueClockOffsetMs;

      // User 2 waits D2 (~500 ms) and plays Chirp B with VAD warm-up
      const txB = buildTransmitBuffer({ sampleRate: fs2, chirpType: 'B', gain: 0.75, vadWarmup: true });
      const replyWaitSamples = Math.round(0.5 * fs2);
      const s2Sample = Math.round(r2Sample + replyWaitSamples);
      const d2Ms = ((s2Sample - r2Sample) / fs2) * 1000;
      const s2WallMs = r2WallMs + d2Ms;

      // Relay chirp_reply_meta through real WebSocket server
      const metaPromise = new Promise((resolve) => replyWaiters.set(trialId, resolve));
      ws2.send(
        JSON.stringify({
          type: 'chirp_reply_meta',
          trialId,
          d2_ms: d2Ms,
          r2_wall_ms: r2WallMs,
          s2_wall_ms: s2WallMs,
          corr2: det2List[0].correlation,
        })
      );
      const replyMeta = await metaPromise;

      // User 2 Speaker (O2) -> Calling App (L2to1) -> User 1 Mic (I1)
      const ch2to1DelaySec = (O2 + L2to1 + I1) / 1000;
      const rx1 = renderAcousticChannel({
        txSamples: txB.samples,
        fsSrc: fs2,
        fsDst: fs1,
        delaySec: ch2to1DelaySec,
        polarity: 1,
        echoGain: 0.3,
        noiseStd: 0.015,
        rng,
      });

      // Exact sample offset on User 1 when User 2's txB buffer began playing
      const txBStartOnUser1Sample =
        s1Sample + (((O1 + L1to2 + I2 + d2Ms) / 1000) - txB.chirpOffsetSamples / fs2) * fs1;
      const rx1StartSample = Math.round(txBStartOnUser1Sample);
      const subSampleShift = txBStartOnUser1Sample - rx1StartSample;

      // Account for tiny sub-sample start alignment (< 1 sample) in rx1
      const rx1Aligned = renderAcousticChannel({
        txSamples: txB.samples,
        fsSrc: fs2,
        fsDst: fs1,
        delaySec: ch2to1DelaySec + subSampleShift / fs1,
        polarity: 1,
        echoGain: 0.3,
        noiseStd: 0.015,
        rng,
      });
      void rx1;

      const det1List = feedDetectorInChunks(det1, rx1Aligned, rx1StartSample);
      assert.equal(det1List.length, 1, `Trial ${trialId}: User 1 should detect exactly 1 Chirp B`);
      const r1Sample = det1List[0].sampleIndex;
      const r1WallMs = s1WallMs + ((r1Sample - s1Sample) / fs1) * 1000;

      const calc = computePingPongTrial({
        s1Sample,
        r1Sample,
        fs1,
        c1Ms: cal1.medianMs,
        c2Ms: cal2.medianMs,
        d2Ms: replyMeta.d2_ms,
        s1WallMs,
        r1WallMs,
        r2WallMs: replyMeta.r2_wall_ms,
        s2WallMs: replyMeta.s2_wall_ms,
        clockOffsetMs: clockSync.offsetMs,
        useRefinedIoSplit: true,
        outLat1Ms: O1,
        outLat2Ms: O2,
      });

      trials.push({
        trialId,
        status: 'ok',
        ...calc,
        corr2: replyMeta.corr2,
        corr1: det1List[0].correlation,
      });

      simWall1Ms += 2000;
    }

    const summary = summarizeRun(trials);
    assert.equal(summary.validCount, 10);
    assert.equal(summary.missedCount, 0);

    const rttErr = Math.abs(summary.rtt.median - trueRttBase);
    assert.ok(rttErr < 0.25, `Median exact RTT error too large: ${rttErr.toFixed(4)} ms`);
    assert.ok(Math.abs(summary.est1to2.median - trueL1to2Base) < 1.5);
    assert.ok(Math.abs(summary.est2to1.median - trueL2to1Base) < 1.5);
  } finally {
    ws1.close();
    ws2.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
