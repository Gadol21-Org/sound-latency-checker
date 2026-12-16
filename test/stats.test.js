import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCalibrationStats,
  computeDriftCheck,
  computePingPongTrial,
  exportRunsToCsv,
  exportRunToJson,
  summarizeMetric,
  summarizeRun,
} from '../public/js/stats.js';

test('computeCalibrationStats computes median, worst-case spread, and stability flag', () => {
  const stable = computeCalibrationStats([64.1, 64.5, 64.2, 64.0, 64.4]);
  assert.equal(stable.count, 5);
  assert.ok(Math.abs(stable.medianMs - 64.2) < 1e-9);
  assert.ok(Math.abs(stable.spreadMs - 0.3) < 1e-9);
  assert.equal(stable.stable, true);

  const unstable = computeCalibrationStats([64.0, 64.2, 67.5, 64.1, 64.3]);
  assert.equal(unstable.stable, false);
  assert.ok(unstable.spreadMs > 2.0);
});

test('computePingPongTrial cancels asymmetric browser I/O latencies and unsynced clocks exactly', () => {
  // Asymmetric hardware pipelines
  const O1 = 27.4;
  const I1 = 36.8;
  const C1 = O1 + I1; // 64.2 ms

  const O2 = 18.9;
  const I2 = 22.5;
  const C2 = O2 + I2; // 41.4 ms

  // Asymmetric true call latencies
  const L1to2 = 115.3;
  const L2to1 = 68.7;
  const trueRtt = L1to2 + L2to1; // 184.0 ms

  // Unsynced clocks: User 2 is ahead of User 1 by +5432.1 ms
  const clockOffset = 5432.1;

  const fs1 = 48000;
  const s1Sample = 96000;
  const s1Wall = 10000.0;

  const d2Ms = 500.25;
  const totalElapsedMs = O1 + L1to2 + I2 + d2Ms + O2 + L2to1 + I1;
  const r1Sample = s1Sample + (totalElapsedMs / 1000) * fs1;
  const r1Wall = s1Wall + totalElapsedMs;

  const r2Wall = s1Wall + O1 + L1to2 + I2 + clockOffset;
  const s2Wall = r2Wall + d2Ms;

  // Default symmetric half-sum I/O split
  const resSym = computePingPongTrial({
    s1Sample,
    r1Sample,
    fs1,
    c1Ms: C1,
    c2Ms: C2,
    d2Ms,
    s1WallMs: s1Wall,
    r1WallMs: r1Wall,
    r2WallMs: r2Wall,
    s2WallMs: s2Wall,
    clockOffsetMs: clockOffset,
    useRefinedIoSplit: false,
  });

  assert.ok(Math.abs(resSym.rttMs - trueRtt) < 1e-9);
  assert.ok(Math.abs(resSym.halfRttMs - trueRtt / 2) < 1e-9);
  assert.ok(Math.abs(resSym.est1to2Ms + resSym.est2to1Ms - resSym.rttMs) < 1e-9);

  // Refined I/O split using exact O1 and O2 recovers true L1to2 and L2to1 directly
  const resRefined = computePingPongTrial({
    s1Sample,
    r1Sample,
    fs1,
    c1Ms: C1,
    c2Ms: C2,
    d2Ms,
    s1WallMs: s1Wall,
    r1WallMs: r1Wall,
    r2WallMs: r2Wall,
    s2WallMs: s2Wall,
    clockOffsetMs: clockOffset,
    useRefinedIoSplit: true,
    outLat1Ms: O1,
    outLat2Ms: O2,
  });

  assert.equal(resRefined.ioSplitMethod, 'refined_output_latency');
  assert.ok(Math.abs(resRefined.rttMs - trueRtt) < 1e-9);
  assert.ok(Math.abs(resRefined.est1to2Ms - L1to2) < 1e-9);
  assert.ok(Math.abs(resRefined.est2to1Ms - L2to1) < 1e-9);
});

test('summarizeMetric, summarizeRun, and computeDriftCheck compute exact statistics', () => {
  const m = summarizeMetric([100, 120, 110, 140, 130]);
  assert.equal(m.count, 5);
  assert.equal(m.min, 100);
  assert.equal(m.p25, 110);
  assert.equal(m.median, 120);
  assert.equal(m.p75, 130);
  assert.equal(m.max, 140);
  assert.equal(m.iqr, 20);
  assert.ok(Math.abs(m.p95 - 138) < 1e-9);
  assert.ok(Math.abs(m.stdDev - Math.sqrt(250)) < 1e-9);

  const runSummary = summarizeRun([
    { status: 'ok', rttMs: 180, halfRttMs: 90, est1to2Ms: 100, est2to1Ms: 80, d2Ms: 500 },
    { status: 'missed_1to2', rttMs: null },
    { status: 'missed_2to1', rttMs: null },
    { status: 'ok', rttMs: 190, halfRttMs: 95, est1to2Ms: 105, est2to1Ms: 85, d2Ms: 501 },
  ]);
  assert.equal(runSummary.totalTrials, 4);
  assert.equal(runSummary.validCount, 2);
  assert.equal(runSummary.missedCount, 2);
  assert.equal(runSummary.missed1to2Count, 1);
  assert.equal(runSummary.missed2to1Count, 1);
  assert.equal(runSummary.rtt.median, 185);

  assert.equal(computeDriftCheck(64.0, 65.1).status, 'ok');
  assert.equal(computeDriftCheck(64.0, 66.0).status, 'warn');
  assert.equal(computeDriftCheck(64.0, 67.2).status, 'fail');
});

test('exportRunToJson and exportRunsToCsv produce valid escaped output', () => {
  const run = {
    id: 'run_1',
    label: 'WhatsApp, "iPhone" Wi-Fi',
    room: 'studio-1',
    startedAt: '2026-12-16T00:00:00.000Z',
    c1Ms: 64.2,
    c2Ms: 41.4,
    clockSync: { offsetMs: 120.5, uncertaintyMs: 1.8 },
    config: { vadWarmup: true, useRefinedIoSplit: false },
    driftCheck: { driftMs: 0.35 },
    trials: [
      {
        trialId: 1,
        status: 'ok',
        rttMs: 182.4,
        halfRttMs: 91.2,
        est1to2Ms: 101.1,
        est2to1Ms: 81.3,
        d2Ms: 500.2,
        corr2: 0.9412,
        corr1: 0.9185,
      },
    ],
  };

  const jsonParsed = JSON.parse(exportRunToJson(run));
  assert.equal(jsonParsed.label, run.label);

  const csv = exportRunsToCsv(run);
  const lines = csv.split('\r\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[1].includes('"WhatsApp, ""iPhone"" Wi-Fi"'));
  assert.ok(lines[1].includes('182.400'));
});
