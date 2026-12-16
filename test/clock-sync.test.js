import test from 'node:test';
import assert from 'node:assert/strict';
import { ClockSyncClient, computeClockSync } from '../public/js/clock-sync.js';

test('computeClockSync recovers true offset despite asymmetric jitter and outlier spikes', () => {
  const trueOffset = 2500.0; // T2 - T1
  const exchanges = [];

  // 24 normal exchanges with small symmetric RTT (4..8 ms)
  for (let i = 0; i < 24; i++) {
    const t1 = 1000 + i * 20;
    const netFwd = 2.0 + (i % 3) * 0.4;
    const netRev = 2.0 + ((i + 1) % 3) * 0.4;
    const t2 = t1 + trueOffset + netFwd;
    const t3 = t2 + 0.1;
    const t4 = t1 + netFwd + 0.1 + netRev;
    exchanges.push({ t1, t2, t3, t4 });
  }

  // 6 large asymmetric outlier spikes
  for (let i = 0; i < 6; i++) {
    const t1 = 2000 + i * 20;
    const t2 = t1 + trueOffset + 85.0; // huge forward queue spike
    const t3 = t2 + 0.2;
    const t4 = t1 + 85.0 + 0.2 + 2.0;
    exchanges.push({ t1, t2, t3, t4 });
  }

  const res = computeClockSync(exchanges);
  assert.equal(res.sampleCount, 30);
  assert.equal(res.selectedCount, 6);
  assert.ok(Math.abs(res.offsetMs - trueOffset) < 0.5, `Offset error too high: ${res.offsetMs}`);
  assert.ok(res.minRttMs < 5.0);
  assert.ok(res.uncertaintyMs < 3.0);
});

test('computeClockSync handles invalid entries and empty input safely', () => {
  assert.equal(computeClockSync([]).offsetMs, null);
  assert.equal(
    computeClockSync([{ t1: 100, t2: 50, t3: 50, t4: 90 }]).sampleCount, // negative RTT
    0
  );
});

test('ClockSyncClient executes 30 exchanges and reports progress', async () => {
  const trueOffset = -742.5;
  let progressCalls = 0;

  let nowMs = 5000;
  const client = new ClockSyncClient({
    wallNow: () => nowMs,
    sendPing: (ping) => {
      queueMicrotask(() => {
        nowMs = ping.t1 + 6.0;
        client.handlePong({
          seq: ping.seq,
          t1: ping.t1,
          t2: ping.t1 + trueOffset + 3.0,
          t3: ping.t1 + trueOffset + 3.0,
        });
      });
    },
  });

  const res = await client.run({
    count: 30,
    spacingMs: 0,
    onProgress: () => {
      progressCalls++;
    },
  });

  assert.equal(progressCalls, 30);
  assert.equal(res.sampleCount, 30);
  assert.ok(Math.abs(res.offsetMs - trueOffset) < 1e-6);
});
