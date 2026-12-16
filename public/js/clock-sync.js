/**
 * NTP-style WebSocket clock offset estimator.
 * Convention: offsetMs = T_user2 - T_user1 (so T_in_1 = T_in_2 - offsetMs).
 */

import { summarizeMetric } from './stats.js';

export function computeClockSync(exchanges) {
  const valid = [];

  for (const ex of exchanges) {
    if (!ex) continue;
    const { t1, t2, t3, t4 } = ex;
    if (
      !Number.isFinite(t1) ||
      !Number.isFinite(t2) ||
      !Number.isFinite(t3) ||
      !Number.isFinite(t4)
    ) {
      continue;
    }

    const rttMs = (t4 - t1) - (t3 - t2);
    if (!Number.isFinite(rttMs) || rttMs < 0) continue;

    const offsetMs = (t2 - t1 + (t3 - t4)) / 2;
    valid.push({ rttMs, offsetMs });
  }

  if (valid.length === 0) {
    return {
      offsetMs: null,
      minRttMs: null,
      medianRttMs: null,
      uncertaintyMs: null,
      spreadMs: null,
      sampleCount: 0,
      selectedCount: 0,
    };
  }

  valid.sort((a, b) => a.rttMs - b.rttMs);
  const selectedCount = Math.max(1, Math.min(8, Math.ceil(valid.length * 0.2)));
  const best = valid.slice(0, selectedCount);
  const bestOffsets = best.map((s) => s.offsetMs);
  const bestOffsetSummary = summarizeMetric(bestOffsets);
  const allRttSummary = summarizeMetric(valid.map((s) => s.rttMs));

  return {
    offsetMs: bestOffsetSummary.median,
    minRttMs: valid[0].rttMs,
    medianRttMs: allRttSummary.median,
    uncertaintyMs: valid[0].rttMs / 2,
    spreadMs: bestOffsetSummary.max - bestOffsetSummary.min,
    sampleCount: valid.length,
    selectedCount,
  };
}

export class ClockSyncClient {
  constructor({ sendPing, wallNow = () => performance.timeOrigin + performance.now() }) {
    this.sendPing = sendPing;
    this.wallNow = wallNow;
    this.pending = new Map();
    this.seq = 0;
  }

  handlePong(msg) {
    if (!msg || msg.seq === undefined) return;
    const entry = this.pending.get(msg.seq);
    if (!entry) return;
    this.pending.delete(msg.seq);
    clearTimeout(entry.timer);
    const t4 = this.wallNow();
    entry.resolve({
      seq: msg.seq,
      t1: entry.t1,
      t2: msg.t2,
      t3: msg.t3,
      t4,
    });
  }

  cancelAll() {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Clock sync cancelled'));
    }
    this.pending.clear();
  }

  async run({ count = 30, spacingMs = 15, timeoutMs = 1500, onProgress = null } = {}) {
    const exchanges = [];
    for (let i = 0; i < count; i++) {
      const seq = ++this.seq;
      const t1 = this.wallNow();
      try {
        const result = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pending.delete(seq);
            reject(new Error('Clock ping timeout'));
          }, timeoutMs);
          this.pending.set(seq, { t1, resolve, reject, timer });
          this.sendPing({ type: 'clock_ping', seq, t1 });
        });
        exchanges.push(result);
      } catch {
        // Ignore single timed-out packet; computeClockSync uses all successful exchanges
      }
      if (onProgress) onProgress(i + 1, count);
      if (i < count - 1 && spacingMs > 0) {
        await new Promise((r) => setTimeout(r, spacingMs));
      }
    }
    return computeClockSync(exchanges);
  }
}
