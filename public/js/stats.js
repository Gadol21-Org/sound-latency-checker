/**
 * Pure latency arithmetic, statistical summaries, drift evaluation, and CSV/JSON export.
 */

export function quantile(sorted, p) {
  const n = sorted.length;
  if (n === 0) return null;
  if (n === 1) return sorted[0];
  const idx = (n - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

export function summarizeMetric(values) {
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  const count = clean.length;
  if (count === 0) {
    return {
      count: 0,
      min: null,
      p25: null,
      median: null,
      p75: null,
      p95: null,
      max: null,
      mean: null,
      stdDev: null,
      iqr: null,
    };
  }

  const sorted = [...clean].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mean = sum / count;

  let varSum = 0;
  for (let i = 0; i < count; i++) {
    const d = sorted[i] - mean;
    varSum += d * d;
  }
  const stdDev = count > 1 ? Math.sqrt(varSum / (count - 1)) : 0;

  const p25 = quantile(sorted, 0.25);
  const median = quantile(sorted, 0.5);
  const p75 = quantile(sorted, 0.75);
  const p95 = quantile(sorted, 0.95);

  return {
    count,
    min: sorted[0],
    p25,
    median,
    p75,
    p95,
    max: sorted[count - 1],
    mean,
    stdDev,
    iqr: p75 - p25,
  };
}

export function computeCalibrationStats(samplesMs) {
  const clean = samplesMs.filter((v) => typeof v === 'number' && Number.isFinite(v));
  const summary = summarizeMetric(clean);
  if (summary.count === 0) {
    return {
      count: 0,
      medianMs: null,
      minMs: null,
      maxMs: null,
      spreadMs: null,
      iqrMs: null,
      stable: false,
      samplesMs: [],
    };
  }

  let maxDev = 0;
  for (let i = 0; i < clean.length; i++) {
    const dev = Math.abs(clean[i] - summary.median);
    if (dev > maxDev) maxDev = dev;
  }

  return {
    count: summary.count,
    medianMs: summary.median,
    minMs: summary.min,
    maxMs: summary.max,
    spreadMs: maxDev,
    iqrMs: summary.iqr,
    stable: summary.count >= 3 && maxDev <= 2.0,
    samplesMs: [...clean],
  };
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function computePingPongTrial({
  s1Sample,
  r1Sample,
  fs1,
  c1Ms,
  c2Ms,
  d2Ms,
  s1WallMs = null,
  r1WallMs = null,
  r2WallMs = null,
  s2WallMs = null,
  clockOffsetMs = null,
  useRefinedIoSplit = false,
  outLat1Ms = null,
  outLat2Ms = null,
}) {
  if (
    !Number.isFinite(s1Sample) ||
    !Number.isFinite(r1Sample) ||
    !Number.isFinite(fs1) ||
    fs1 <= 0 ||
    !Number.isFinite(c1Ms) ||
    !Number.isFinite(c2Ms) ||
    !Number.isFinite(d2Ms)
  ) {
    throw new Error('Invalid ping-pong timing inputs');
  }

  const totalMs = ((r1Sample - s1Sample) / fs1) * 1000;
  const rttMs = totalMs - c1Ms - c2Ms - d2Ms;
  const halfRttMs = rttMs / 2;

  let est1to2Ms = null;
  let est2to1Ms = null;
  let raw1to2Ms = null;
  let raw2to1Ms = null;
  let ioSplitMethod = null;

  const hasWall =
    Number.isFinite(s1WallMs) &&
    Number.isFinite(r1WallMs) &&
    Number.isFinite(r2WallMs) &&
    Number.isFinite(s2WallMs) &&
    Number.isFinite(clockOffsetMs);

  if (hasWall) {
    const r2InClock1 = r2WallMs - clockOffsetMs;
    const s2InClock1 = s2WallMs - clockOffsetMs;
    const delta1to2 = r2InClock1 - s1WallMs;
    const delta2to1 = r1WallMs - s2InClock1;

    let io1to2;
    let io2to1;
    if (
      useRefinedIoSplit &&
      ((Number.isFinite(outLat1Ms) && outLat1Ms > 0) ||
        (Number.isFinite(outLat2Ms) && outLat2Ms > 0))
    ) {
      const o1 = Number.isFinite(outLat1Ms) && outLat1Ms > 0 ? clamp(outLat1Ms, 0, c1Ms) : c1Ms / 2;
      const i1 = c1Ms - o1;
      const o2 = Number.isFinite(outLat2Ms) && outLat2Ms > 0 ? clamp(outLat2Ms, 0, c2Ms) : c2Ms / 2;
      const i2 = c2Ms - o2;
      io1to2 = o1 + i2;
      io2to1 = o2 + i1;
      ioSplitMethod = 'refined_output_latency';
    } else {
      io1to2 = (c1Ms + c2Ms) / 2;
      io2to1 = (c1Ms + c2Ms) / 2;
      ioSplitMethod = 'symmetric_half_sum';
    }

    raw1to2Ms = delta1to2 - io1to2;
    raw2to1Ms = delta2to1 - io2to1;
    const residual = rttMs - (raw1to2Ms + raw2to1Ms);
    est1to2Ms = raw1to2Ms + residual / 2;
    est2to1Ms = raw2to1Ms + residual / 2;
  }

  return {
    totalMs,
    rttMs,
    halfRttMs,
    d2Ms,
    c1Ms,
    c2Ms,
    raw1to2Ms,
    raw2to1Ms,
    est1to2Ms,
    est2to1Ms,
    ioSplitMethod,
    anomaly: rttMs < -2,
  };
}

export function summarizeRun(trials) {
  const totalTrials = trials.length;
  const okTrials = trials.filter((t) => t.status === 'ok' && Number.isFinite(t.rttMs));
  const missedTrials = trials.filter((t) => t.status !== 'ok');

  let missed1to2Count = 0;
  let missed2to1Count = 0;
  for (const t of missedTrials) {
    if (t.status === 'missed_1to2' || t.status === 'timeout_user2') {
      missed1to2Count++;
    } else if (t.status === 'missed_2to1' || t.status === 'timeout_user1') {
      missed2to1Count++;
    }
  }

  return {
    totalTrials,
    validCount: okTrials.length,
    missedCount: missedTrials.length,
    missed1to2Count,
    missed2to1Count,
    rtt: summarizeMetric(okTrials.map((t) => t.rttMs)),
    halfRtt: summarizeMetric(okTrials.map((t) => t.halfRttMs)),
    est1to2: summarizeMetric(okTrials.map((t) => t.est1to2Ms)),
    est2to1: summarizeMetric(okTrials.map((t) => t.est2to1Ms)),
    d2: summarizeMetric(okTrials.map((t) => t.d2Ms)),
  };
}

export function computeDriftCheck(preMedianMs, postMedianMs) {
  if (!Number.isFinite(preMedianMs) || !Number.isFinite(postMedianMs)) {
    return { driftMs: null, absDriftMs: null, status: 'unknown' };
  }
  const driftMs = postMedianMs - preMedianMs;
  const absDriftMs = Math.abs(driftMs);
  let status = 'ok';
  if (absDriftMs > 2.5) status = 'fail';
  else if (absDriftMs > 1.5) status = 'warn';
  return { driftMs, absDriftMs, status };
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function fmtNum(v, decimals = 3) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(decimals) : '';
}

export function exportRunToJson(run) {
  return JSON.stringify(run, null, 2);
}

export function exportRunsToCsv(runsInput) {
  const runs = Array.isArray(runsInput) ? runsInput : [runsInput];
  const headers = [
    'run_id',
    'label',
    'room',
    'started_at',
    'c1_ms',
    'c2_ms',
    'clock_offset_ms',
    'clock_uncertainty_ms',
    'vad_warmup',
    'refined_io_split',
    'run_rtt_median_ms',
    'run_rtt_p95_ms',
    'run_rtt_iqr_ms',
    'drift_ms',
    'trial_id',
    'status',
    'rtt_ms',
    'half_rtt_ms',
    'est_1to2_ms',
    'est_2to1_ms',
    'd2_ms',
    'corr_user2',
    'corr_user1',
  ];

  const rows = [headers.join(',')];

  for (const run of runs) {
    const summary = run.summary || summarizeRun(run.trials || []);
    const trials = run.trials || [];
    for (const trial of trials) {
      const row = [
        run.id ?? '',
        run.label ?? '',
        run.room ?? '',
        run.startedAt ?? '',
        fmtNum(run.c1Ms),
        fmtNum(run.c2Ms),
        fmtNum(run.clockSync?.offsetMs),
        fmtNum(run.clockSync?.uncertaintyMs),
        run.config?.vadWarmup ? 'true' : 'false',
        run.config?.useRefinedIoSplit ? 'true' : 'false',
        fmtNum(summary.rtt?.median),
        fmtNum(summary.rtt?.p95),
        fmtNum(summary.rtt?.iqr),
        fmtNum(run.driftCheck?.driftMs),
        trial.trialId ?? '',
        trial.status ?? '',
        fmtNum(trial.rttMs),
        fmtNum(trial.halfRttMs),
        fmtNum(trial.est1to2Ms),
        fmtNum(trial.est2to1Ms),
        fmtNum(trial.d2Ms),
        fmtNum(trial.corr2, 4),
        fmtNum(trial.corr1, 4),
      ];
      rows.push(row.map(csvEscape).join(','));
    }
  }

  return rows.join('\r\n');
}
