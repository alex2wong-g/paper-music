import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RATE as MODEL_RATE, renderKey, hallImpulse } from '../src/piano-model.js';
import {
  LiveScoreFollower,
  createScoreFollower,
  ScoreTracker,
  parseMusicXMLScore,
} from '../src/score-follower/index.js';

const WINDY_XML_PATH = 'public/scores/windy-hill.musicxml';
const windyXml = readFileSync(WINDY_XML_PATH, 'utf8');
const windyScore = parseMusicXMLScore(windyXml, 'windy-hill.musicxml');

function createRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// Linearly resample Float32Array from srcRate to dstRate
function resampleLinear(input, srcRate, dstRate) {
  if (srcRate === dstRate) return input;
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] || 0;
    const b = idx + 1 < input.length ? input[idx + 1] : 0;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

// Cache resampled physical piano key waveforms per sampleRate
const keyCache = new Map();
function getSyntheticKey(midi, sampleRate) {
  const key = `${sampleRate}:${midi}`;
  let buf = keyCache.get(key);
  if (!buf) {
    const raw = renderKey(midi);
    buf = resampleLinear(raw, MODEL_RATE, sampleRate);
    keyCache.set(key, buf);
  }
  return buf;
}

// Optional real grand piano FLAC decoder via macOS afconvert
let afconvertAvailable = false;
try {
  execFileSync('which', ['afconvert'], { stdio: 'ignore' });
  afconvertAvailable = true;
} catch {
  afconvertAvailable = false;
}

const flacCache = new Map();
let flacTmpDir = null;

function readWavFloat32(wavPath) {
  const buf = readFileSync(wavPath);
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') {
      const start = offset + 8;
      const samples = new Float32Array(Math.floor(size / 4));
      for (let i = 0; i < samples.length; i++) {
        samples[i] = buf.readFloatLE(start + i * 4);
      }
      return samples;
    }
    offset += 8 + size + (size & 1);
  }
  throw new Error(`No data chunk in ${wavPath}`);
}

function getRealFlacKey(midi, sampleRate) {
  const cacheKey = `${sampleRate}:${midi}`;
  if (flacCache.has(cacheKey)) return flacCache.get(cacheKey);
  const flacPath = `public/grand/${midi}.flac`;
  if (!existsSync(flacPath)) return getSyntheticKey(midi, sampleRate);
  if (!flacTmpDir) flacTmpDir = mkdtempSync(join(tmpdir(), 'pianola-qa-'));
  const wavPath = join(flacTmpDir, `${midi}_${sampleRate}.wav`);
  execFileSync('afconvert', ['-f', 'WAVE', '-d', `LEF32@${sampleRate}`, '-c', '1', flacPath, wavPath], {
    stdio: 'ignore',
  });
  const pcm = readWavFloat32(wavPath);
  flacCache.set(cacheKey, pcm);
  return pcm;
}

// Apply subtle early-reflection room coloration (fast sparse tap convolution)
function applyEarlyReflections(pcm, sampleRate, wet = 0.18) {
  if (wet <= 0) return pcm;
  const taps = [
    { ms: 17, g: 0.36 * wet },
    { ms: 29, g: -0.28 * wet },
    { ms: 43, g: 0.22 * wet },
    { ms: 61, g: -0.16 * wet },
    { ms: 83, g: 0.12 * wet },
  ];
  const out = new Float32Array(pcm.length);
  out.set(pcm);
  for (const tap of taps) {
    const d = Math.round((tap.ms / 1000) * sampleRate);
    const g = tap.g;
    for (let i = d; i < pcm.length; i++) {
      out[i] += pcm[i - d] * g;
    }
  }
  return out;
}

/**
 * Render a segment of a parsed score to mono Float32Array PCM with realistic piano acoustics.
 * Supports:
 * - Constant tempo ratio or custom time-warping function `scoreToAudioTime(scoreSec)`
 * - Sustain pedal overlap (`sustainSec`)
 * - Micro-timing humanization (`jitterSec`)
 * - Missed notes (`dropRate`) and wrong notes (`wrongRate`)
 * - Ambient room noise (`noiseRms`)
 * - Early room reflections (`roomWet`)
 * - Mid-piece silence pauses (`pauses: [{ atScoreTime, durationSec }]`)
 * - Either physical piano synthesis (`source: 'synth'`) or real FLAC grand samples (`source: 'flac'`)
 */
function renderPerformance(score, opts = {}) {
  const {
    sampleRate = 44100,
    startMeasure = 1, // 1-based measureNumber
    endMeasure = score.measures.length,
    tempoRatio = 1.0,
    tempoFn = null, // optional (scoreSec) => localSpeedRatio
    sustainSec = 0.45,
    jitterSec = 0.015,
    dropRate = 0,
    wrongRate = 0,
    noiseRms = 0.0015,
    roomWet = 0.16,
    pauses = [], // [{ atMeasure, durationSec }]
    source = 'synth',
    seed = 42,
    leadInSec = 0.25,
    tailSec = 0.6,
  } = opts;

  const rng = createRng(seed);
  const mStart = score.measures[startMeasure - 1];
  const mEnd = score.measures[endMeasure - 1];
  assert.ok(mStart && mEnd, `Invalid measure range ${startMeasure}..${endMeasure}`);

  const scoreStart = mStart.startTime;
  const scoreEnd = mEnd.endTime;

  // Build piecewise-linear scoreTime -> audioTime map (10ms grid)
  const sortedPauses = pauses
    .map((p) => ({
      atScoreTime:
        p.atScoreTime ??
        score.measures[(p.atMeasure ?? startMeasure) - 1].startTime,
      durationSec: p.durationSec,
    }))
    .sort((a, b) => a.atScoreTime - b.atScoreTime);

  const gridDt = 0.01;
  const numGrid = Math.ceil((scoreEnd - scoreStart) / gridDt) + 2;
  const gridScore = new Float64Array(numGrid);
  const gridAudioNoPause = new Float64Array(numGrid);

  let curAudio = leadInSec;
  for (let i = 0; i < numGrid; i++) {
    const sTime = scoreStart + i * gridDt;
    gridScore[i] = sTime;
    gridAudioNoPause[i] = curAudio;
    const speed = tempoFn ? tempoFn(sTime) : tempoRatio;
    curAudio += gridDt / Math.max(0.25, speed);
  }

  const baseScoreToAudio = (sTime) => {
    const idxF = (sTime - scoreStart) / gridDt;
    if (idxF <= 0) return gridAudioNoPause[0];
    const i0 = Math.min(numGrid - 2, Math.floor(idxF));
    const frac = idxF - i0;
    return gridAudioNoPause[i0] + (gridAudioNoPause[i0 + 1] - gridAudioNoPause[i0]) * frac;
  };

  // Compute exact pause intervals in audio time (step discontinuities, never interpolated!)
  const pauseIntervals = [];
  let cumPause = 0;
  for (const p of sortedPauses) {
    const aStart = baseScoreToAudio(p.atScoreTime) + cumPause;
    const aEnd = aStart + p.durationSec;
    pauseIntervals.push({
      atScoreTime: p.atScoreTime,
      audioStart: aStart,
      audioEnd: aEnd,
      durationSec: p.durationSec,
      frozenScoreTime: p.atScoreTime,
    });
    cumPause += p.durationSec;
  }

  const scoreToAudio = (sTime) => {
    let offset = 0;
    for (const p of pauseIntervals) {
      if (sTime >= p.atScoreTime - 1e-6) offset += p.durationSec;
    }
    return baseScoreToAudio(sTime) + offset;
  };

  // Inverse mapping audioTime -> { scoreTime, inPause }
  const audioToScore = (aTime) => {
    let subPause = 0;
    for (const p of pauseIntervals) {
      if (aTime >= p.audioStart && aTime < p.audioEnd) {
        return { scoreTime: p.frozenScoreTime, inPause: true };
      }
      if (aTime >= p.audioEnd) subPause += p.durationSec;
    }
    const baseA = aTime - subPause;
    if (baseA <= gridAudioNoPause[0]) return { scoreTime: gridScore[0], inPause: false };
    if (baseA >= gridAudioNoPause[numGrid - 1]) return { scoreTime: gridScore[numGrid - 1], inPause: false };
    let lo = 0;
    let hi = numGrid - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (gridAudioNoPause[mid] <= baseA) lo = mid;
      else hi = mid;
    }
    const span = Math.max(1e-9, gridAudioNoPause[hi] - gridAudioNoPause[lo]);
    const frac = (baseA - gridAudioNoPause[lo]) / span;
    return {
      scoreTime: gridScore[lo] + (gridScore[hi] - gridScore[lo]) * frac,
      inPause: false,
    };
  };

  const totalAudioSec = gridAudioNoPause[numGrid - 1] + cumPause + tailSec;
  const totalSamples = Math.ceil(totalAudioSec * sampleRate);
  const pcm = new Float32Array(totalSamples);

  const segNotes = score.notes.filter(
    (n) => n.time >= scoreStart - 1e-4 && n.time < scoreEnd - 1e-4
  );

  let firstNoteAudioTime = Infinity;
  let lastNoteAudioTime = 0;

  for (const n of segNotes) {
    if (dropRate > 0 && rng() < dropRate) continue;
    let midi = n.midi;
    if (wrongRate > 0 && rng() < wrongRate) {
      const shifts = [-3, -2, -1, 1, 2, 3];
      midi = Math.max(21, Math.min(108, midi + shifts[Math.floor(rng() * shifts.length)]));
    }

    const baseOnset = scoreToAudio(n.time);
    const jitter = jitterSec > 0 ? (rng() * 2 - 1) * jitterSec : 0;
    const onsetSec = Math.max(0, baseOnset + jitter);
    if (onsetSec < firstNoteAudioTime) firstNoteAudioTime = onsetSec;

    // Don't let notes bleed into a mid-piece pause (damper lifts when pianist pauses)
    let noteEndScore = n.time + n.duration;
    let noteEndAudio = scoreToAudio(noteEndScore) + sustainSec;
    for (const p of pauseIntervals) {
      if (onsetSec < p.audioStart && noteEndAudio > p.audioStart + 0.08) {
        noteEndAudio = p.audioStart + 0.08;
      }
    }
    if (noteEndAudio > lastNoteAudioTime) lastNoteAudioTime = noteEndAudio;

    const keyWave =
      source === 'flac' ? getRealFlacKey(midi, sampleRate) : getSyntheticKey(midi, sampleRate);
    const startIdx = Math.floor(onsetSec * sampleRate);
    const playSamples = Math.min(
      keyWave.length,
      Math.max(Math.floor(0.06 * sampleRate), Math.floor((noteEndAudio - onsetSec) * sampleRate))
    );
    const releaseSamples = Math.min(playSamples, Math.floor(0.16 * sampleRate));
    const velScale = (0.35 + 0.65 * (n.velocity ?? 0.7)) * (0.9 + 0.2 * rng()) * 0.22;

    for (let i = 0; i < playSamples; i++) {
      const dst = startIdx + i;
      if (dst >= totalSamples) break;
      let env = 1.0;
      const rem = playSamples - i;
      if (rem < releaseSamples) {
        env = rem / releaseSamples;
      }
      pcm[dst] += keyWave[i] * velScale * env;
    }
  }

  // Soft peak normalize so we stay in realistic mic headroom (-12 to -3 dBFS peaks)
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i]);
    if (a > peak) peak = a;
  }
  if (peak > 1e-6) {
    const targetPeak = 0.55;
    const gain = targetPeak / peak;
    for (let i = 0; i < pcm.length; i++) pcm[i] *= gain;
  }

  let out = applyEarlyReflections(pcm, sampleRate, roomWet);

  // Add realistic lightly colored ambient room noise (1-pole low-pass filtered noise)
  if (noiseRms > 0) {
    let lp = 0;
    const rawNoise = new Float32Array(out.length);
    let sq = 0;
    for (let i = 0; i < out.length; i++) {
      const w = rng() * 2 - 1;
      lp = 0.72 * lp + 0.28 * w;
      rawNoise[i] = lp;
      sq += lp * lp;
    }
    const curRms = Math.sqrt(sq / out.length) || 1;
    const scale = noiseRms / curRms;
    for (let i = 0; i < out.length; i++) {
      out[i] += rawNoise[i] * scale;
    }
  }

  return {
    pcm: out,
    sampleRate,
    scoreStart,
    scoreEnd,
    firstNoteAudioTime,
    lastNoteAudioTime,
    pauseIntervals,
    scoreToAudio,
    audioToScore,
  };
}

function measureIndexAtScoreTime(score, scoreTime) {
  const measures = score.measures;
  let lo = 0;
  let hi = measures.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measures[mid].startTime <= scoreTime + 1e-6) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function percentile(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.min(sortedArr.length - 1, Math.floor((sortedArr.length - 1) * p));
  return sortedArr[idx];
}

function measureAndBeatAtScoreTime(score, scoreTime) {
  const idx = measureIndexAtScoreTime(score, scoreTime);
  const m = score.measures[idx];
  const mDur = Math.max(1e-6, m.endTime - m.startTime);
  const mBeats = Math.max(1, (m.endBeat - m.startBeat) * ((m.beatType || 4) / 4));
  const frac = Math.max(0, Math.min(0.9999, (scoreTime - m.startTime) / mDur));
  const beat = 1 + frac * mBeats;
  const globalBeat = m.startBeat + frac * (m.endBeat - m.startBeat);
  return { measureIndex: idx, measureNumber: Number(m.number), beat, globalBeat };
}

/**
 * Check strict forward-only monotonicity AND sequential bar coverage (zero skipped bars).
 */
function checkStrictMonotonicity(frames) {
  let backwardMeasure = 0;
  let backwardState = 0;
  let backwardEvent = 0;
  let backwardTime = 0;
  let backwardBeatInBar = 0;
  let backwardFocusStart = 0;
  let skippedMeasures = 0;
  const visitedMeasures = [];
  const examples = [];

  for (let i = 0; i < frames.length; i++) {
    const cur = frames[i];
    if (visitedMeasures.length === 0 || visitedMeasures[visitedMeasures.length - 1] !== cur.measureNumber) {
      if (visitedMeasures.length > 0) {
        const prevBar = visitedMeasures[visitedMeasures.length - 1];
        if (cur.measureNumber > prevBar + 1) {
          skippedMeasures += cur.measureNumber - prevBar - 1;
          if (examples.length < 5) examples.push({ kind: 'skipBar', t: cur.audioTimeSec, from: prevBar, to: cur.measureNumber });
        }
      }
      visitedMeasures.push(cur.measureNumber);
    }
    if (i === 0) continue;
    const prev = frames[i - 1];
    if (cur.measureIndex < prev.measureIndex) {
      backwardMeasure++;
      if (examples.length < 5) examples.push({ kind: 'measure', t: cur.audioTimeSec, prev: prev.measureIndex, cur: cur.measureIndex });
    }
    if (Number.isFinite(cur.stateIndex) && Number.isFinite(prev.stateIndex) && cur.stateIndex < prev.stateIndex) {
      backwardState++;
      if (examples.length < 5) examples.push({ kind: 'state', t: cur.audioTimeSec, prev: prev.stateIndex, cur: cur.stateIndex });
    }
    if (Number.isFinite(cur.eventIndex) && Number.isFinite(prev.eventIndex) && cur.eventIndex < prev.eventIndex) {
      backwardEvent++;
      if (examples.length < 5) examples.push({ kind: 'event', t: cur.audioTimeSec, prev: prev.eventIndex, cur: cur.eventIndex });
    }
    if (cur.timeSec + 1e-6 < prev.timeSec) {
      backwardTime++;
      if (examples.length < 5) examples.push({ kind: 'time', t: cur.audioTimeSec, prev: prev.timeSec, cur: cur.timeSec });
    }
    if (cur.measureIndex === prev.measureIndex) {
      if (cur.beat + 1e-6 < prev.beat) {
        backwardBeatInBar++;
        if (examples.length < 5) examples.push({ kind: 'beat', t: cur.audioTimeSec, bar: cur.measureNumber, prev: prev.beat, cur: cur.beat });
      }
      if (Number.isFinite(cur.activeBeatStart) && Number.isFinite(prev.activeBeatStart) && cur.activeBeatStart + 1e-6 < prev.activeBeatStart) {
        backwardFocusStart++;
        if (examples.length < 5) examples.push({ kind: 'focusStart', t: cur.audioTimeSec, bar: cur.measureNumber, prev: prev.activeBeatStart, cur: cur.activeBeatStart });
      }
    }
  }

  return {
    totalBackward: backwardMeasure + backwardState + backwardEvent + backwardTime + backwardBeatInBar + backwardFocusStart,
    backwardMeasure,
    backwardState,
    backwardEvent,
    backwardTime,
    backwardBeatInBar,
    backwardFocusStart,
    skippedMeasures,
    visitedMeasures,
    examples,
  };
}

/**
 * Evaluate tracker output frames against ground truth score time, measure & beat focus.
 */
function evaluateRun(score, perf, frames, { evalStartAudioTime = null, evalEndAudioTime = null } = {}) {
  const startT = evalStartAudioTime ?? (perf.firstNoteAudioTime + 0.15);
  const endT = evalEndAudioTime ?? Math.min(perf.lastNoteAudioTime - 0.15, perf.scoreToAudio(perf.scoreEnd) - 0.1);

  let total = 0;
  let exact = 0;
  let within1 = 0;
  let beatWindowHits = 0;
  const absLagsSec = [];
  const signedLagsSec = [];
  const absBeatErrs = [];
  let prevMeasure = null;
  let maxJump = 0;
  let wildJumps = 0; // jumps > 2 measures between consecutive frames
  const wildJumpDetails = [];
  const worstMisses = [];

  // Note stability (flicker) counters
  let expectedChanges = 0;
  let detectedChanges = 0;
  let prevExpKey = null;
  let prevDetKey = null;
  let firstEvalT = null;
  let lastEvalT = null;

  for (const f of frames) {
    const t = f.audioTimeSec;
    if (t < startT || t > endT) continue;
    const { scoreTime, inPause } = perf.audioToScore(t);
    if (inPause) continue;

    if (firstEvalT === null) firstEvalT = t;
    lastEvalT = t;

    const gt = measureAndBeatAtScoreTime(score, scoreTime);
    const gtBar = gt.measureNumber;
    const predBar = f.measureNumber;
    const diff = Math.abs(predBar - gtBar);

    total++;
    if (diff === 0) exact++;
    if (diff <= 1) within1++;
    if (diff >= 2 && worstMisses.length < 10) {
      worstMisses.push({
        audioT: Number(t.toFixed(2)),
        gtBar,
        predBar,
        conf: Number(f.confidence.toFixed(2)),
      });
    }

    // Beat-level accuracy
    const predM = score.measures[f.measureIndex] || score.measures[0];
    const predGlobalBeat = predM.startBeat + Math.max(0, f.relativeBeat ?? (f.beat - 1));
    const beatErr = Math.abs(gt.globalBeat - predGlobalBeat);
    absBeatErrs.push(beatErr);

    const relWin = Array.isArray(f.relativeBeatWindow) ? f.relativeBeatWindow : [Math.max(0, (f.activeBeatStart ?? f.beat) - 1), Math.max(1, (f.activeBeatEnd ?? (f.beat + 1.5)) - 1)];
    const winStartGlobal = predM.startBeat + relWin[0];
    const winEndGlobal = predM.startBeat + relWin[1];
    // Count hit if ground truth beat lies within focus window ±0.6 beat tolerance
    if (gt.globalBeat >= winStartGlobal - 0.6 && gt.globalBeat <= winEndGlobal + 0.6) {
      beatWindowHits++;
    }

    // Note stability / anti-flicker measurement
    const expKey = Array.isArray(f.expectedNotes) ? f.expectedNotes.join(',') : '';
    const detKey = Array.isArray(f.detectedNotes) ? f.detectedNotes.join(',') : '';
    if (prevExpKey !== null && expKey !== prevExpKey) expectedChanges++;
    if (prevDetKey !== null && detKey !== prevDetKey) detectedChanges++;
    prevExpKey = expKey;
    prevDetKey = detKey;

    const lag = scoreTime - f.timeSec; // positive means tracker is slightly behind
    signedLagsSec.push(lag);
    absLagsSec.push(Math.abs(lag));

    if (prevMeasure !== null) {
      const jump = Math.abs(predBar - prevMeasure);
      if (jump > maxJump) maxJump = jump;
      if (jump > 2) {
        wildJumps++;
        if (wildJumpDetails.length < 8) {
          wildJumpDetails.push({
            audioT: Number(t.toFixed(2)),
            from: prevMeasure,
            to: predBar,
            gtBar,
          });
        }
      }
    }
    prevMeasure = predBar;
  }

  absLagsSec.sort((a, b) => a - b);
  signedLagsSec.sort((a, b) => a - b);
  absBeatErrs.sort((a, b) => a - b);
  const avgBarSec =
    (score.measures[score.measures.length - 1].endTime - score.measures[0].startTime) /
    score.measures.length;
  const spanSec = Math.max(0.1, (lastEvalT ?? 0) - (firstEvalT ?? 0));

  const exactPct = total ? (100 * exact) / total : 0;
  const within1Pct = total ? (100 * within1) / total : 0;
  const beatWindowHitPct = total ? (100 * beatWindowHits) / total : 0;
  const medianAbsLagSec = percentile(absLagsSec, 0.5);
  const p95AbsLagSec = percentile(absLagsSec, 0.95);
  const medianSignedLagSec = percentile(signedLagsSec, 0.5);
  const medianBeatErr = percentile(absBeatErrs, 0.5);
  const p95BeatErr = percentile(absBeatErrs, 0.95);
  const mono = checkStrictMonotonicity(frames);

  return {
    framesEvaluated: total,
    exactPct: Number(exactPct.toFixed(2)),
    within1Pct: Number(within1Pct.toFixed(2)),
    beatWindowHitPct: Number(beatWindowHitPct.toFixed(2)),
    medianBeatErr: Number(medianBeatErr.toFixed(3)),
    p95BeatErr: Number(p95BeatErr.toFixed(3)),
    medianAbsLagSec: Number(medianAbsLagSec.toFixed(3)),
    p95AbsLagSec: Number(p95AbsLagSec.toFixed(3)),
    medianSignedLagSec: Number(medianSignedLagSec.toFixed(3)),
    medianLagBars: Number((medianAbsLagSec / avgBarSec).toFixed(3)),
    p95LagBars: Number((p95AbsLagSec / avgBarSec).toFixed(3)),
    expectedChangesPerSec: Number((expectedChanges / spanSec).toFixed(2)),
    detectedChangesPerSec: Number((detectedChanges / spanSec).toFixed(2)),
    mono,
    maxJump,
    wildJumps,
    wildJumpDetails,
    worstMisses,
  };
}

// ---------- Tests ----------

test('Windy Hill MusicXML parses identically to app score model', () => {
  assert.equal(windyScore.measures.length, 94);
  assert.equal(windyScore.notes.length, 1379);
  assert.ok(Math.abs(windyScore.bpm - 74) < 0.01, `Expected ~74 BPM, got ${windyScore.bpm}`);
  assert.ok(
    Math.abs(windyScore.duration - 306.47537) < 0.05,
    `Expected ~306.48s duration, got ${windyScore.duration}`
  );
  assert.equal(windyScore.measures[0].number, '1');
  assert.equal(windyScore.measures[93].number, '94');
  assert.equal(windyScore.notes[0].midi, 79); // Pickup G5 in bar 1 beat 4
});

test('Scenario 1: Full 94-bar playthrough of Windy Hill at 1.0x tempo (44.1kHz + sustain + reflections + noise)', () => {
  const perf = renderPerformance(windyScore, {
    sampleRate: 44100,
    startMeasure: 1,
    endMeasure: 94,
    tempoRatio: 1.0,
    sustainSec: 0.5,
    jitterSec: 0.018,
    noiseRms: 0.002,
    roomWet: 0.18,
    seed: 101,
  });

  const tracker = new ScoreTracker(windyScore, { sampleRate: 44100 });
  const t0 = performance.now();
  const frames = tracker.processBuffer(perf.pcm, 44100, { hopSize: 1024, fftSize: 4096 });
  const elapsedMs = performance.now() - t0;
  const msPerFrame = elapsedMs / Math.max(1, frames.length);

  const m = evaluateRun(windyScore, perf, frames);
  console.log(
    `[S1 Full 94 bars @ 1.0x] exact=${m.exactPct}% ±1=${m.within1Pct}% beatHit=${m.beatWindowHitPct}% medBeatErr=${m.medianBeatErr} p95BeatErr=${m.p95BeatErr} medLag=${m.medianAbsLagSec}s p95Lag=${m.p95AbsLagSec}s backSteps=${m.mono.totalBackward} expFlips=${m.expectedChangesPerSec}/s detFlips=${m.detectedChangesPerSec}/s perf=${msPerFrame.toFixed(2)}ms/frame`
  );
  if (m.worstMisses.length) console.log('  sample misses:', m.worstMisses.slice(0, 5));

  assert.equal(m.mono.totalBackward, 0, `Backward steps detected: ${JSON.stringify(m.mono)}`);
  assert.equal(m.mono.skippedMeasures, 0, `Skipped measures detected: ${JSON.stringify(m.mono.examples)}`);
  assert.equal(m.mono.visitedMeasures.length, 94, `Expected all 94 bars visited sequentially, got ${m.mono.visitedMeasures.length}`);
  assert.ok(m.exactPct >= 88, `Exact measure accuracy too low: ${m.exactPct}%`);
  assert.ok(m.within1Pct >= 98, `±1 measure accuracy too low: ${m.within1Pct}%`);
  assert.ok(m.beatWindowHitPct >= 95, `Beat focus window hit too low: ${m.beatWindowHitPct}%`);
  assert.ok(m.medianBeatErr <= 0.5, `Median beat error too high: ${m.medianBeatErr} beats`);
  assert.ok(m.expectedChangesPerSec <= 6, `expectedNotes changing too fast (flicker): ${m.expectedChangesPerSec}/s`);
  assert.ok(m.medianAbsLagSec <= 0.45, `Median lag too high: ${m.medianAbsLagSec}s`);
  assert.ok(m.p95AbsLagSec <= 1.0, `p95 lag too high: ${m.p95AbsLagSec}s`);
  assert.equal(m.wildJumps, 0, `Wild jumps detected: ${JSON.stringify(m.wildJumpDetails)}`);
  assert.ok(msPerFrame < 8, `Frame processing too slow for real-time: ${msPerFrame.toFixed(2)}ms/frame`);
});

test('Scenario 2: Tempo variations (0.75x slow, 1.2x fast) and expressive rubato', () => {
  // 2a: 0.75x slow practice (bars 1..40)
  {
    const perf = renderPerformance(windyScore, {
      sampleRate: 44100,
      startMeasure: 1,
      endMeasure: 40,
      tempoRatio: 0.75,
      sustainSec: 0.5,
      jitterSec: 0.02,
      noiseRms: 0.002,
      seed: 201,
    });
    const tracker = new ScoreTracker(windyScore, { sampleRate: 44100 });
    const frames = tracker.processBuffer(perf.pcm, 44100, { hopSize: 1024, fftSize: 4096 });
    const m = evaluateRun(windyScore, perf, frames);
    console.log(
      `[S2a 0.75x slow bars 1-40] exact=${m.exactPct}% ±1=${m.within1Pct}% medLag=${m.medianAbsLagSec}s p95Lag=${m.p95AbsLagSec}s maxJump=${m.maxJump}`
    );
    assert.equal(m.mono.totalBackward, 0, `0.75x backward steps: ${JSON.stringify(m.mono)}`);
    assert.ok(m.exactPct >= 85, `0.75x exact too low: ${m.exactPct}%`);
    assert.ok(m.within1Pct >= 97, `0.75x ±1 too low: ${m.within1Pct}%`);
    assert.ok(m.beatWindowHitPct >= 92, `0.75x beat hit too low: ${m.beatWindowHitPct}%`);
    assert.equal(m.wildJumps, 0, `0.75x wild jumps: ${JSON.stringify(m.wildJumpDetails)}`);
  }

  // 2b: 1.2x faster playing (bars 1..40)
  {
    const perf = renderPerformance(windyScore, {
      sampleRate: 44100,
      startMeasure: 1,
      endMeasure: 40,
      tempoRatio: 1.2,
      sustainSec: 0.4,
      jitterSec: 0.015,
      noiseRms: 0.002,
      seed: 202,
    });
    const tracker = new ScoreTracker(windyScore, { sampleRate: 44100 });
    const frames = tracker.processBuffer(perf.pcm, 44100, { hopSize: 1024, fftSize: 4096 });
    const m = evaluateRun(windyScore, perf, frames);
    console.log(
      `[S2b 1.20x fast bars 1-40] exact=${m.exactPct}% ±1=${m.within1Pct}% medLag=${m.medianAbsLagSec}s p95Lag=${m.p95AbsLagSec}s maxJump=${m.maxJump}`
    );
    assert.equal(m.mono.totalBackward, 0, `1.2x backward steps: ${JSON.stringify(m.mono)}`);
    assert.ok(m.exactPct >= 85, `1.2x exact too low: ${m.exactPct}%`);
    assert.ok(m.within1Pct >= 97, `1.2x ±1 too low: ${m.within1Pct}%`);
    assert.ok(m.beatWindowHitPct >= 92, `1.2x beat hit too low: ${m.beatWindowHitPct}%`);
    assert.equal(m.wildJumps, 0, `1.2x wild jumps: ${JSON.stringify(m.wildJumpDetails)}`);
  }

  // 2c: Gradual rubato (0.80x -> 1.18x -> 0.85x across bars 1..48)
  {
    const m48End = windyScore.measures[47].endTime;
    const perf = renderPerformance(windyScore, {
      sampleRate: 44100,
      startMeasure: 1,
      endMeasure: 48,
      tempoFn: (sTime) => {
        const u = Math.max(0, Math.min(1, sTime / m48End));
        return 0.99 - 0.19 * Math.cos(2 * Math.PI * u); // 0.80 -> 1.18 -> 0.80
      },
      sustainSec: 0.45,
      jitterSec: 0.02,
      noiseRms: 0.002,
      seed: 203,
    });
    const tracker = new ScoreTracker(windyScore, { sampleRate: 44100 });
    const frames = tracker.processBuffer(perf.pcm, 44100, { hopSize: 1024, fftSize: 4096 });
    const m = evaluateRun(windyScore, perf, frames);
    console.log(
      `[S2c Rubato 0.80-1.18-0.80x bars 1-48] exact=${m.exactPct}% ±1=${m.within1Pct}% medLag=${m.medianAbsLagSec}s p95Lag=${m.p95AbsLagSec}s maxJump=${m.maxJump}`
    );
    assert.equal(m.mono.totalBackward, 0, `Rubato backward steps: ${JSON.stringify(m.mono)}`);
    assert.ok(m.exactPct >= 85, `Rubato exact too low: ${m.exactPct}%`);
    assert.ok(m.within1Pct >= 97, `Rubato ±1 too low: ${m.within1Pct}%`);
    assert.ok(m.beatWindowHitPct >= 92, `Rubato beat hit too low: ${m.beatWindowHitPct}%`);
    assert.equal(m.wildJumps, 0, `Rubato wild jumps: ${JSON.stringify(m.wildJumpDetails)}`);
  }
});

test('Scenario 3: Mid-piece 4s silence pause freezes position and resumes accurately', () => {
  const perf = renderPerformance(windyScore, {
    sampleRate: 44100,
    startMeasure: 1,
    endMeasure: 36,
    tempoRatio: 1.0,
    sustainSec: 0.45,
    noiseRms: 0.0018,
    pauses: [{ atMeasure: 21, durationSec: 4.2 }],
    seed: 301,
  });

  const tracker = new ScoreTracker(windyScore, { sampleRate: 44100 });
  const frames = tracker.processBuffer(perf.pcm, 44100, { hopSize: 1024, fftSize: 4096 });

  const pause = perf.pauseIntervals[0];
  // Inspect frames strictly inside the pause (after hangover settles)
  const pauseFrames = frames.filter(
    (f) => f.audioTimeSec >= pause.audioStart + 1.1 && f.audioTimeSec <= pause.audioEnd - 0.15
  );
  assert.ok(pauseFrames.length > 50, `Expected >50 frames inside pause, got ${pauseFrames.length}`);

  const pausedMeasures = new Set(pauseFrames.map((f) => f.measureNumber));
  const pausedStates = new Set(pauseFrames.map((f) => f.state));
  const anyPlayingDuringPause = pauseFrames.some((f) => f.isPlaying);

  const preMetrics = evaluateRun(windyScore, perf, frames, {
    evalEndAudioTime: pause.audioStart - 0.1,
  });
  const postMetrics = evaluateRun(windyScore, perf, frames, {
    evalStartAudioTime: pause.audioEnd + 0.3,
  });

  console.log(
    `[S3 4.2s Pause @ bar 21] pre=${preMetrics.exactPct}% pausedMeasures=${[...pausedMeasures]} pausedStates=${[...pausedStates]} post=${postMetrics.exactPct}% (±1=${postMetrics.within1Pct}%, medLag=${postMetrics.medianAbsLagSec}s)`
  );

  assert.equal(postMetrics.mono.totalBackward, 0, `Pause scenario backward steps: ${JSON.stringify(postMetrics.mono)}`);
  assert.equal(anyPlayingDuringPause, false, 'Expected isPlaying=false during 4.2s silence');
  assert.ok(pausedStates.has('paused'), `Expected state 'paused' during silence, got ${[...pausedStates]}`);
  assert.equal(pausedMeasures.size, 1, `Position drifted during silence: ${[...pausedMeasures]}`);
  assert.ok(postMetrics.exactPct >= 85, `Post-resume exact too low: ${postMetrics.exactPct}%`);
  assert.ok(postMetrics.within1Pct >= 97, `Post-resume ±1 too low: ${postMetrics.within1Pct}%`);
  assert.equal(postMetrics.wildJumps, 0, `Post-resume wild jumps: ${JSON.stringify(postMetrics.wildJumpDetails)}`);
});

test('Scenario 4: Mid-piece anchoring (bar 17 & bar 33) tracks cleanly forward', () => {
  for (const [startBar, endBar, useSourceSeek] of [
    [17, 32, false],
    [33, 52, true],
  ]) {
    const perf = renderPerformance(windyScore, {
      sampleRate: 44100,
      startMeasure: startBar,
      endMeasure: endBar,
      tempoRatio: 1.0,
      sustainSec: 0.45,
      noiseRms: 0.002,
      seed: 400 + startBar,
    });

    const tracker = new ScoreTracker(windyScore, { sampleRate: 44100 });
    const anchored = useSourceSeek
      ? tracker.seekToSourceMeasure(startBar - 1)
      : tracker.seekToMeasure(startBar);
    assert.equal(anchored.measureNumber, startBar);
    assert.equal(anchored.measureIndex, startBar - 1);

    const frames = tracker.processBuffer(perf.pcm, 44100, { hopSize: 1024, fftSize: 4096 });
    const m = evaluateRun(windyScore, perf, frames);
    console.log(
      `[S4 Anchor bar ${startBar}..${endBar}] exact=${m.exactPct}% ±1=${m.within1Pct}% medLag=${m.medianAbsLagSec}s p95Lag=${m.p95AbsLagSec}s maxJump=${m.maxJump}`
    );
    assert.equal(m.mono.totalBackward, 0, `Anchor ${startBar} backward steps: ${JSON.stringify(m.mono)}`);
    assert.ok(m.exactPct >= 85, `Anchor ${startBar} exact too low: ${m.exactPct}%`);
    assert.ok(m.within1Pct >= 97, `Anchor ${startBar} ±1 too low: ${m.within1Pct}%`);
    assert.equal(m.wildJumps, 0, `Anchor ${startBar} wild jumps: ${JSON.stringify(m.wildJumpDetails)}`);
  }
});

test('Scenario 5: Robustness to ~10% missed/wrong notes + ambient room noise', () => {
  const perf = renderPerformance(windyScore, {
    sampleRate: 44100,
    startMeasure: 1,
    endMeasure: 48,
    tempoRatio: 1.0,
    sustainSec: 0.5,
    jitterSec: 0.025,
    dropRate: 0.055,
    wrongRate: 0.055,
    noiseRms: 0.009, // noticeable ambient room noise (~ -41 dBFS floor)
    roomWet: 0.22,
    seed: 505,
  });

  const tracker = new ScoreTracker(windyScore, { sampleRate: 44100 });
  const frames = tracker.processBuffer(perf.pcm, 44100, { hopSize: 1024, fftSize: 4096 });
  const m = evaluateRun(windyScore, perf, frames);
  console.log(
    `[S5 ~11% mistakes + ambient noise bars 1-48] exact=${m.exactPct}% ±1=${m.within1Pct}% medLag=${m.medianAbsLagSec}s p95Lag=${m.p95AbsLagSec}s maxJump=${m.maxJump}`
  );
  if (m.worstMisses.length) console.log('  sample misses:', m.worstMisses.slice(0, 5));

  assert.equal(m.mono.totalBackward, 0, `Mistake+noise backward steps: ${JSON.stringify(m.mono)}`);
  assert.ok(m.exactPct >= 82, `Mistake+noise exact too low: ${m.exactPct}%`);
  assert.ok(m.within1Pct >= 96, `Mistake+noise ±1 too low: ${m.within1Pct}%`);
  assert.equal(m.wildJumps, 0, `Mistake+noise wild jumps: ${JSON.stringify(m.wildJumpDetails)}`);
});

test('Scenario 6: Repeated motifs in Windy Hill never trigger teleportation/wild jumps', () => {
  // Find harmonically identical/near-identical bar pairs separated by >= 8 bars in Windy Hill
  const barPitchSets = windyScore.measures.map((m) => {
    const pcs = new Set();
    for (const n of windyScore.notes) {
      if (n.time >= m.startTime - 1e-4 && n.time < m.endTime - 1e-4) pcs.add(n.midi);
    }
    return [...pcs].sort((a, b) => a - b).join(',');
  });

  const repeatedPairs = [];
  for (let i = 0; i < barPitchSets.length; i++) {
    if (!barPitchSets[i]) continue;
    for (let j = i + 8; j < barPitchSets.length; j++) {
      if (barPitchSets[i] === barPitchSets[j]) {
        repeatedPairs.push([i + 1, j + 1]);
      }
    }
  }
  assert.ok(
    repeatedPairs.length > 0,
    'Expected Windy Hill to contain repeated motifs across distant measures'
  );

  // Run full playthrough with slightly sloppy tempo (0.94x) and check every repeated measure
  const perf = renderPerformance(windyScore, {
    sampleRate: 44100,
    startMeasure: 1,
    endMeasure: 94,
    tempoRatio: 0.94,
    sustainSec: 0.55,
    jitterSec: 0.02,
    noiseRms: 0.0025,
    seed: 606,
  });

  const tracker = new ScoreTracker(windyScore, { sampleRate: 44100 });
  const frames = tracker.processBuffer(perf.pcm, 44100, { hopSize: 1024, fftSize: 4096 });
  const m = evaluateRun(windyScore, perf, frames);

  // Specifically check error inside every bar participating in a repeated motif
  const repeatBars = new Set(repeatedPairs.flat());
  let repFrames = 0;
  let repWithin1 = 0;
  for (const f of frames) {
    if (f.audioTimeSec < perf.firstNoteAudioTime + 0.15) continue;
    const { scoreTime } = perf.audioToScore(f.audioTimeSec);
    const gtBar = measureIndexAtScoreTime(windyScore, scoreTime) + 1;
    if (!repeatBars.has(gtBar)) continue;
    repFrames++;
    if (Math.abs(f.measureNumber - gtBar) <= 1) repWithin1++;
  }
  const repAcc = repFrames ? Number(((100 * repWithin1) / repFrames).toFixed(2)) : 0;

  console.log(
    `[S6 Repeated motifs (${repeatedPairs.length} exact pairs, ${repeatBars.size} bars)] overall=${m.exactPct}% repeatBars±1=${repAcc}% maxJump=${m.maxJump} wildJumps=${m.wildJumps}`
  );
  assert.equal(m.mono.totalBackward, 0, `Repeated motifs backward steps: ${JSON.stringify(m.mono)}`);
  assert.equal(m.wildJumps, 0, `Repeated motifs caused wild jumps: ${JSON.stringify(m.wildJumpDetails)}`);
  assert.ok(repAcc >= 97, `Repeated motif bar accuracy too low: ${repAcc}%`);
});

test('Scenario 7: Real recorded grand piano samples (public/grand/*.flac @ 48kHz)', { skip: !afconvertAvailable }, () => {
  try {
    const perf = renderPerformance(windyScore, {
      sampleRate: 48000,
      startMeasure: 1,
      endMeasure: 36,
      tempoRatio: 1.0,
      sustainSec: 0.5,
      jitterSec: 0.015,
      noiseRms: 0.002,
      roomWet: 0.12,
      source: 'flac',
      seed: 707,
    });

    const tracker = new ScoreTracker(windyScore, { sampleRate: 48000 });
    const frames = tracker.processBuffer(perf.pcm, 48000, { hopSize: 1024, fftSize: 4096 });
    const m = evaluateRun(windyScore, perf, frames);
    console.log(
      `[S7 Real Grand Piano FLAC @ 48kHz bars 1-36] exact=${m.exactPct}% ±1=${m.within1Pct}% beatHit=${m.beatWindowHitPct}% medBeatErr=${m.medianBeatErr} medLag=${m.medianAbsLagSec}s p95Lag=${m.p95AbsLagSec}s backSteps=${m.mono.totalBackward}`
    );
    if (m.worstMisses.length) console.log('  sample misses:', m.worstMisses.slice(0, 5));

    assert.equal(m.mono.totalBackward, 0, `Real FLAC backward steps: ${JSON.stringify(m.mono)}`);
    assert.equal(m.mono.skippedMeasures, 0, `Real FLAC skipped measures: ${JSON.stringify(m.mono.examples)}`);
    assert.equal(m.mono.visitedMeasures.length, 36, `Expected 36 FLAC bars visited, got ${m.mono.visitedMeasures.length}`);
    assert.ok(m.exactPct >= 85, `Real FLAC exact too low: ${m.exactPct}%`);
    assert.ok(m.within1Pct >= 97, `Real FLAC ±1 too low: ${m.within1Pct}%`);
    assert.ok(m.beatWindowHitPct >= 92, `Real FLAC beat hit too low: ${m.beatWindowHitPct}%`);
    assert.equal(m.wildJumps, 0, `Real FLAC wild jumps: ${JSON.stringify(m.wildJumpDetails)}`);
  } finally {
    if (flacTmpDir) {
      rmSync(flacTmpDir, { recursive: true, force: true });
      flacTmpDir = null;
    }
  }
});

test('Scenario 8: LiveScoreFollower controller API & state contract', () => {
  const updates = [];
  const follower = createScoreFollower({
    score: windyScore,
    sampleRate: 44100,
    onUpdate: (snap) => updates.push(snap),
  });
  assert.ok(follower instanceof LiveScoreFollower);

  const initial = follower.getState();
  for (const field of [
    'measureIndex',
    'sourceMeasureIndex',
    'measureNumber',
    'measureLabel',
    'totalMeasures',
    'eventIndex',
    'totalEvents',
    'stateIndex',
    'measureBeats',
    'beat',
    'relativeBeat',
    'activeBeatStart',
    'activeBeatEnd',
    'beatWindow',
    'relativeBeatWindow',
    'timeSec',
    'confidence',
    'isListening',
    'isPlaying',
    'level',
    'levelDb',
    'expectedNotes',
    'detectedNotes',
    'tempoRatio',
    'state',
    'error',
  ]) {
    assert.ok(field in initial, `Missing state field: ${field}`);
  }
  assert.equal(initial.totalMeasures, 94);
  assert.equal(initial.measureNumber, 1);
  assert.equal(initial.state, 'idle');
  assert.ok(
    initial.activeBeatEnd - initial.activeBeatStart >= 1.0 &&
    initial.activeBeatEnd - initial.activeBeatStart <= 2.01,
    `Focus window width out of 1..2 beat range: ${initial.activeBeatStart}..${initial.activeBeatEnd}`
  );

  // Explicit backward seek & reset must still work cleanly
  const sought = follower.seekToMeasure(33);
  assert.equal(sought.measureNumber, 33);
  assert.equal(sought.measureIndex, 32);
  assert.equal(sought.sourceMeasureIndex, 32);

  const soughtBack = follower.seekToMeasure(5);
  assert.equal(soughtBack.measureNumber, 5);
  assert.equal(soughtBack.measureIndex, 4);

  const soughtSrc = follower.seekToSourceMeasure(16);
  assert.equal(soughtSrc.measureNumber, 17);
  assert.equal(soughtSrc.sourceMeasureIndex, 16);

  follower.reset();
  assert.equal(follower.getState().measureNumber, 1);

  // Feed a few real PCM frames via feedPCM and verify strict forward monotonicity + calm notes
  const perf = renderPerformance(windyScore, {
    sampleRate: 44100,
    startMeasure: 1,
    endMeasure: 6,
    seed: 808,
  });
  const pcmSnaps = [];
  for (let i = 0; i + 4096 <= perf.pcm.length; i += 1024) {
    const snap = follower.feedPCM(perf.pcm.subarray(i, i + 4096), 44100, (i + 4096) / 44100);
    pcmSnaps.push({ audioTimeSec: (i + 4096) / 44100, ...snap });
  }
  const monoCheck = checkStrictMonotonicity(pcmSnaps);
  assert.equal(monoCheck.totalBackward, 0, `feedPCM backward steps: ${JSON.stringify(monoCheck)}`);
  const after = follower.getState();
  assert.ok(after.measureNumber >= 5 && after.measureNumber <= 6, `Expected bar 5..6, got ${after.measureNumber}`);
  assert.ok(Array.isArray(after.expectedNotes), 'expectedNotes must be an array');
  assert.ok(updates.length > 5, 'Expected onUpdate callbacks');

  follower.destroy();
});

test(
  'Scenario 9: Real performance recording (Demo-风之谷第一章-乐谱动画.mp4, Bars 1-16)',
  { skip: !afconvertAvailable || !existsSync('Demo-风之谷第一章-乐谱动画.mp4') },
  () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'pianola-demo-qa-'));
    try {
      const wavPath = join(tmpDir, 'demo.wav');
      execFileSync(
        'afconvert',
        ['-f', 'WAVE', '-d', 'LEF32@44100', '-c', '1', 'Demo-风之谷第一章-乐谱动画.mp4', wavPath],
        { stdio: 'ignore' }
      );
      const pcm = readWavFloat32(wavPath);
      const sr = 44100;

      const tracker = new ScoreTracker(windyScore, { sampleRate: sr });
      const t0 = performance.now();
      const frames = tracker.processBuffer(pcm, sr, { hopSize: 1024, fftSize: 4096 });
      const msPerFrame = (performance.now() - t0) / Math.max(1, frames.length);

      const mono = checkStrictMonotonicity(frames);
      const firstEntryByBar = new Map();
      for (const f of frames) {
        if (!firstEntryByBar.has(f.measureNumber)) firstEntryByBar.set(f.measureNumber, f.audioTimeSec);
      }

      // Ground-truth audio offset is -0.012s (74 BPM, Bars 1-16 active from 2.421s to 51.89s)
      const offset = -0.012;
      let total = 0;
      let exact = 0;
      let within1 = 0;
      const absLags = [];
      let maxDownbeatErr = 0;

      for (let b = 2; b <= 16; b++) {
        const gtStart = windyScore.measures[b - 1].startTime + offset;
        const actual = firstEntryByBar.get(b);
        assert.ok(Number.isFinite(actual), `Bar ${b} was never visited in real demo audio`);
        const err = Math.abs(actual - gtStart);
        if (err > maxDownbeatErr) maxDownbeatErr = err;
      }

      for (const f of frames) {
        if (f.audioTimeSec < 2.55 || f.audioTimeSec > 51.75) continue;
        const scoreT = f.audioTimeSec - offset;
        const gtBar = measureIndexAtScoreTime(windyScore, scoreT) + 1;
        total++;
        const diff = Math.abs(f.measureNumber - gtBar);
        if (diff === 0) exact++;
        if (diff <= 1) within1++;
        absLags.push(Math.abs(scoreT - f.timeSec));
      }
      absLags.sort((a, b) => a - b);
      const exactPct = Number(((100 * exact) / total).toFixed(2));
      const within1Pct = Number(((100 * within1) / total).toFixed(2));
      const medLag = Number(percentile(absLags, 0.5).toFixed(3));
      const p95Lag = Number(percentile(absLags, 0.95).toFixed(3));
      const finalBar = frames[frames.length - 1].measureNumber;

      console.log(
        `[S9 Real Demo MP4 Bars 1-16] visited=${mono.visitedMeasures.length}/16 skips=${mono.skippedMeasures} back=${mono.totalBackward} finalBar=${finalBar} exact=${exactPct}% ±1=${within1Pct}% medLag=${medLag}s p95Lag=${p95Lag}s maxBarStartErr=${maxDownbeatErr.toFixed(3)}s perf=${msPerFrame.toFixed(2)}ms/frame`
      );

      assert.equal(mono.totalBackward, 0, `Demo MP4 backward steps: ${JSON.stringify(mono)}`);
      assert.equal(mono.skippedMeasures, 0, `Demo MP4 skipped bars: ${JSON.stringify(mono.examples)}`);
      assert.deepEqual(
        mono.visitedMeasures,
        Array.from({ length: 16 }, (_, i) => i + 1),
        `Expected exact bars 1..16, got ${JSON.stringify(mono.visitedMeasures)}`
      );
      assert.equal(finalBar, 16, `Expected clean stop at bar 16 (no bar 17 drift), got bar ${finalBar}`);
      assert.ok(maxDownbeatErr <= 0.25, `Bar downbeat error too large: ${maxDownbeatErr.toFixed(3)}s`);
      assert.ok(exactPct >= 95, `Demo MP4 exact accuracy too low: ${exactPct}%`);
      assert.equal(within1Pct, 100, `Demo MP4 ±1 accuracy must be 100%, got ${within1Pct}%`);
      assert.ok(medLag <= 0.20, `Demo MP4 median lag too high: ${medLag}s`);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

test('Scenario 10: Wrong notes hold cursor (no false advancement), then resume cleanly', () => {
  const sr = 44100;
  // Render bars 1..4 cleanly
  const part1 = renderPerformance(windyScore, {
    sampleRate: sr,
    startMeasure: 1,
    endMeasure: 4,
    tempoRatio: 1.0,
    sustainSec: 0.3,
    noiseRms: 0.001,
    tailSec: 0.35,
    seed: 1001,
  });

  // Render 8 unrelated wrong-note/chord attacks (black-key clusters outside C major Windy Hill!)
  const wrongSec = 4.0;
  const wrongPcm = new Float32Array(Math.floor(wrongSec * sr));
  const wrongChords = [
    [37, 54, 66], [42, 58, 73], [39, 51, 63], [44, 61, 70],
    [37, 49, 68], [42, 54, 75], [39, 56, 66], [44, 58, 73],
  ];
  for (let c = 0; c < wrongChords.length; c++) {
    const startIdx = Math.floor((0.2 + c * 0.45) * sr);
    for (const midi of wrongChords[c]) {
      const wave = getSyntheticKey(midi, sr);
      const len = Math.min(wave.length, Math.floor(0.35 * sr));
      for (let i = 0; i < len && startIdx + i < wrongPcm.length; i++) {
        wrongPcm[startIdx + i] += wave[i] * 0.16;
      }
    }
  }

  // Render bars 5..8 cleanly to verify resumption
  const part2 = renderPerformance(windyScore, {
    sampleRate: sr,
    startMeasure: 5,
    endMeasure: 8,
    tempoRatio: 1.0,
    sustainSec: 0.35,
    noiseRms: 0.001,
    leadInSec: 0.15,
    seed: 1002,
  });

  const tracker = new ScoreTracker(windyScore, { sampleRate: sr });
  const f1 = tracker.processBuffer(part1.pcm, sr, { hopSize: 1024, fftSize: 4096, startTimeSec: 0 });
  const afterBar4 = tracker.getState();
  const t1End = part1.pcm.length / sr;

  const fWrong = tracker.processBuffer(wrongPcm, sr, { hopSize: 1024, fftSize: 4096, startTimeSec: t1End });
  const afterWrong = tracker.getState();
  const tWrongEnd = t1End + wrongPcm.length / sr;

  const f2 = tracker.processBuffer(part2.pcm, sr, { hopSize: 1024, fftSize: 4096, startTimeSec: tWrongEnd });
  const afterBar8 = tracker.getState();

  const mono = checkStrictMonotonicity([...f1, ...fWrong, ...f2]);
  console.log(
    `[S10 Wrong-note hold] afterBar4=bar ${afterBar4.measureNumber}(ev ${afterBar4.eventIndex}) afterWrong=bar ${afterWrong.measureNumber}(ev ${afterWrong.eventIndex}) afterResume=bar ${afterBar8.measureNumber} skips=${mono.skippedMeasures} back=${mono.totalBackward}`
  );

  assert.equal(afterBar4.measureNumber, 4);
  assert.equal(afterWrong.measureNumber, 4, `Wrong notes falsely advanced bar to ${afterWrong.measureNumber}`);
  assert.equal(afterWrong.eventIndex, afterBar4.eventIndex, `Wrong notes falsely advanced eventIndex from ${afterBar4.eventIndex} to ${afterWrong.eventIndex}`);
  assert.equal(afterBar8.measureNumber, 8, `Failed to resume through bar 8 after wrong notes (at bar ${afterBar8.measureNumber})`);
  assert.equal(mono.totalBackward, 0);
  assert.equal(mono.skippedMeasures, 0);
});

test('Scenario 11: Held note/chord for 4.5s does NOT cascade or drift forward', () => {
  const sr = 44100;
  // Hold the first note G5 (bar 1 beat 4) for 4.5s
  const holdLen = Math.floor(4.8 * sr);
  const pcm = new Float32Array(holdLen);
  const g5 = getSyntheticKey(79, sr);
  const startIdx = Math.floor(0.2 * sr);
  for (let i = 0; i < g5.length && startIdx + i < holdLen; i++) {
    pcm[startIdx + i] = g5[i] * 0.35;
  }

  const tracker = new ScoreTracker(windyScore, { sampleRate: sr });
  const frames = tracker.processBuffer(pcm, sr, { hopSize: 1024, fftSize: 4096 });
  const endState = tracker.getState();

  // Also test holding a chord at Bar 2 downbeat (F2+A2+A5 = 41,45,81) for 4.5s
  const pcm2 = new Float32Array(holdLen);
  for (const midi of [41, 45, 81]) {
    const w = getSyntheticKey(midi, sr);
    for (let i = 0; i < w.length && startIdx + i < holdLen; i++) {
      pcm2[startIdx + i] += w[i] * 0.2;
    }
  }
  const tracker2 = new ScoreTracker(windyScore, { sampleRate: sr });
  tracker2.seekToMeasure(2);
  const initEv2 = tracker2.getState().eventIndex;
  const f2 = tracker2.processBuffer(pcm2, sr, { hopSize: 1024, fftSize: 4096 });
  const end2 = tracker2.getState();

  console.log(
    `[S11 Held note 4.5s] G5 hold -> bar ${endState.measureNumber} ev ${endState.eventIndex}; Bar 2 chord hold -> bar ${end2.measureNumber} ev ${initEv2}->${end2.eventIndex}`
  );
  assert.equal(endState.measureNumber, 1, `Holding G5 cascaded to bar ${endState.measureNumber}`);
  assert.ok(endState.eventIndex <= 0, `Holding G5 cascaded eventIndex to ${endState.eventIndex}`);
  assert.equal(end2.measureNumber, 2, `Holding Bar 2 chord cascaded to bar ${end2.measureNumber}`);
  assert.ok(end2.eventIndex <= initEv2 + 1, `Holding Bar 2 chord cascaded events (${initEv2} -> ${end2.eventIndex})`);
  assert.equal(checkStrictMonotonicity(frames).totalBackward, 0);
  assert.equal(checkStrictMonotonicity(f2).totalBackward, 0);
});

test('Scenario 12: Detuned piano (±25 cents), 0.5x slow, 1.35x fast, and 1-note slip recovery', () => {
  const sr = 44100;

  // 12a: ±25 cents detuned acoustic piano (bars 1..16)
  for (const cents of [25, -25]) {
    const ratio = Math.pow(2, cents / 1200);
    // Render cleanly then pitch-shift each rendered key by resampling at sr / ratio
    const perf = renderPerformance(windyScore, {
      sampleRate: Math.round(sr / ratio),
      startMeasure: 1,
      endMeasure: 16,
      tempoRatio: 1.0,
      sustainSec: 0.45,
      noiseRms: 0.0015,
      seed: 1200 + (cents > 0 ? 1 : 2),
    });
    // Re-interpret or time-preserve pitch shift? Better: pitch-shift by resynthesizing keys detuned via sampleRate mismatch per key!
    // Simple exact detuned key synthesis for bars 1..16:
    const segNotes = windyScore.notes.filter((n) => n.time < windyScore.measures[15].endTime - 1e-4);
    const totalSec = windyScore.measures[15].endTime + 0.8;
    const detunedPcm = new Float32Array(Math.ceil(totalSec * sr));
    for (const n of segNotes) {
      const raw = renderKey(n.midi);
      // Playback faster by ratio => pitch up by cents!
      const detunedKey = resampleLinear(raw, MODEL_RATE * ratio, sr);
      const startIdx = Math.floor((0.2 + n.time) * sr);
      const durSamples = Math.min(detunedKey.length, Math.floor((n.duration + 0.4) * sr));
      const rel = Math.min(durSamples, Math.floor(0.14 * sr));
      const gain = (0.35 + 0.65 * (n.velocity ?? 0.7)) * 0.2;
      for (let i = 0; i < durSamples && startIdx + i < detunedPcm.length; i++) {
        const env = durSamples - i < rel ? (durSamples - i) / rel : 1;
        detunedPcm[startIdx + i] += detunedKey[i] * gain * env;
      }
    }
    const tracker = new ScoreTracker(windyScore, { sampleRate: sr });
    const frames = tracker.processBuffer(detunedPcm, sr, { hopSize: 1024, fftSize: 4096 });
    const mono = checkStrictMonotonicity(frames);
    console.log(
      `[S12a Detuned ${cents > 0 ? '+' : ''}${cents}c bars 1-16] visited=${mono.visitedMeasures.length}/16 skips=${mono.skippedMeasures} back=${mono.totalBackward} finalBar=${frames[frames.length - 1].measureNumber}`
    );
    assert.equal(mono.totalBackward, 0);
    assert.equal(mono.skippedMeasures, 0);
    assert.equal(mono.visitedMeasures.length, 16);
    assert.equal(frames[frames.length - 1].measureNumber, 16);
  }

  // 12b: Ultra-slow 0.5x and brisk 1.35x (bars 1..16)
  for (const speed of [0.5, 1.35]) {
    const perf = renderPerformance(windyScore, {
      sampleRate: sr,
      startMeasure: 1,
      endMeasure: 16,
      tempoRatio: speed,
      sustainSec: 0.4,
      noiseRms: 0.0015,
      seed: 1210 + Math.round(speed * 100),
    });
    const tracker = new ScoreTracker(windyScore, { sampleRate: sr });
    const frames = tracker.processBuffer(perf.pcm, sr, { hopSize: 1024, fftSize: 4096 });
    const m = evaluateRun(windyScore, perf, frames);
    console.log(
      `[S12b Speed ${speed}x bars 1-16] visited=${m.mono.visitedMeasures.length}/16 skips=${m.mono.skippedMeasures} back=${m.mono.totalBackward} exact=${m.exactPct}% ±1=${m.within1Pct}%`
    );
    assert.equal(m.mono.totalBackward, 0);
    assert.equal(m.mono.skippedMeasures, 0);
    assert.equal(m.mono.visitedMeasures.length, 16);
    assert.ok(m.exactPct >= 90, `Speed ${speed}x exact too low: ${m.exactPct}%`);
  }

  // 12c: Deliberate 1-note human slip recovery (drop 1 single event in bars 3, 7, 11, 14)
  {
    const segNotes = windyScore.notes.filter((n) => n.time < windyScore.measures[15].endTime - 1e-4);
    const dropTimes = [3, 7, 11, 14].map((bar) => {
      const m = windyScore.measures[bar - 1];
      const barNotes = segNotes.filter((n) => n.time >= m.startTime + 0.5 && n.time < m.endTime - 0.5);
      return barNotes[0]?.time ?? -1;
    });
    const slipNotes = segNotes.filter((n) => !dropTimes.some((dt) => Math.abs(n.time - dt) < 0.035));
    const totalSec = windyScore.measures[15].endTime + 0.8;
    const slipPcm = new Float32Array(Math.ceil(totalSec * sr));
    for (const n of slipNotes) {
      const wave = getSyntheticKey(n.midi, sr);
      const startIdx = Math.floor((0.2 + n.time) * sr);
      const durSamples = Math.min(wave.length, Math.floor((n.duration + 0.35) * sr));
      const rel = Math.min(durSamples, Math.floor(0.12 * sr));
      const gain = (0.35 + 0.65 * (n.velocity ?? 0.7)) * 0.2;
      for (let i = 0; i < durSamples && startIdx + i < slipPcm.length; i++) {
        const env = durSamples - i < rel ? (durSamples - i) / rel : 1;
        slipPcm[startIdx + i] += wave[i] * gain * env;
      }
    }
    const tracker = new ScoreTracker(windyScore, { sampleRate: sr });
    const frames = tracker.processBuffer(slipPcm, sr, { hopSize: 1024, fftSize: 4096 });
    const mono = checkStrictMonotonicity(frames);
    console.log(
      `[S12c 1-note slip recovery (4 dropped events in bars 1-16)] visited=${mono.visitedMeasures.length}/16 skips=${mono.skippedMeasures} back=${mono.totalBackward} finalBar=${frames[frames.length - 1].measureNumber}`
    );
    assert.equal(mono.totalBackward, 0);
    assert.equal(mono.skippedMeasures, 0);
    assert.equal(mono.visitedMeasures.length, 16);
    assert.equal(frames[frames.length - 1].measureNumber, 16);
  }
});
