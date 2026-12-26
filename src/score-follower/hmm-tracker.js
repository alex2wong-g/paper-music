// Strictly Sequential, DSP Pitch-Verified Event-by-Event Piano Score Follower.
// - Converts score notes into ordered simultaneous onset events.
// - Advances strictly +1 event at a time when DSP fundamental pitch + per-pitch onset
//   verify the next score event (with anti-wrong-note specificity and held-note rejection).
// - Strictly guarded 1-note slip recovery requires 2 consecutive confirmed events in exact
//   temporal order (never skips beats or bars; never rewinds).
// Pure JS (zero DOM/WebAudio dependency) — runs identically in browser and Node.js.

import {
  AudioFeatureExtractor,
  MIDI_MIN,
  MIDI_MAX,
  NUM_KEYS,
} from './audio-features.js';

function parseMeasureNumber(measure, fallbackIndex) {
  const n = Number(measure?.number);
  return Number.isFinite(n) ? n : fallbackIndex + 1;
}

function ensureMeasures(score) {
  if (Array.isArray(score?.measures) && score.measures.length > 0) {
    return score.measures;
  }
  const bpm = score?.bpm || 120;
  const barSec = (4 * 60) / bpm;
  const totalDur = Math.max(barSec, score?.duration || barSec);
  const count = Math.max(1, Math.ceil(totalDur / barSec));
  const measures = [];
  for (let i = 0; i < count; i++) {
    measures.push({
      sourceIndex: i,
      number: String(i + 1),
      startBeat: i * 4,
      endBeat: (i + 1) * 4,
      beatType: 4,
      startTime: i * barSec,
      endTime: (i + 1) * barSec,
    });
  }
  return measures;
}

function measureIndexAtTime(measures, timeSec) {
  let lo = 0;
  let hi = measures.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if ((measures[mid].startTime ?? 0) <= timeSec + 1e-5) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function buildScoreModel(score, options = {}) {
  const chordWindowSec = options.chordWindowSec ?? 0.035;
  const measures = ensureMeasures(score);
  const notes = (score?.notes || [])
    .filter((n) => Number.isFinite(n.time) && n.midi >= MIDI_MIN && n.midi <= MIDI_MAX && n.duration > 0)
    .slice()
    .sort((a, b) => a.time - b.time || a.midi - b.midi);

  const measureBeatsArr = new Float32Array(measures.length);
  const measureBeatTypeArr = new Float32Array(measures.length);
  const measureBeatLenArr = new Float32Array(measures.length);
  for (let i = 0; i < measures.length; i++) {
    const m = measures[i];
    const beatLen = Math.max(0.25, (m.endBeat ?? (i + 1) * 4) - (m.startBeat ?? i * 4));
    const beatType = m.beatType || 4;
    measureBeatLenArr[i] = beatLen;
    measureBeatTypeArr[i] = beatType;
    measureBeatsArr[i] = Math.max(1, Math.round(beatLen * (beatType / 4) * 100) / 100);
  }

  // Group simultaneous notes (within ~35ms) into ordered onset events
  const rawGroups = [];
  for (const n of notes) {
    const last = rawGroups[rawGroups.length - 1];
    if (last && Math.abs(n.time - last.time) <= chordWindowSec) {
      last.notes.push(n);
    } else {
      rawGroups.push({ time: n.time, notes: [n] });
    }
  }

  const events = [];
  for (let i = 0; i < rawGroups.length; i++) {
    const g = rawGroups[i];
    const timeSec = g.time;
    const mIdx = measureIndexAtTime(measures, timeSec);
    const m = measures[mIdx];
    const mStart = Number.isFinite(m.startTime) ? m.startTime : 0;
    const mEnd = Math.max(mStart + 0.15, Number.isFinite(m.endTime) ? m.endTime : mStart + 2.0);
    const mDur = mEnd - mStart;
    const frac = Math.max(0, Math.min(0.999, (timeSec - mStart) / mDur));
    const beatLen = measureBeatLenArr[mIdx];
    const beatType = measureBeatTypeArr[mIdx];
    const measureBeats = measureBeatsArr[mIdx];
    const relativeBeat = frac * beatLen;
    const beat = 1 + relativeBeat * (beatType / 4);

    // Deduplicate MIDI pitches and keep highest velocity per pitch
    const pitchVel = new Map();
    let maxEnd = timeSec + 0.1;
    let minDur = Infinity;
    for (const n of g.notes) {
      const v = Number.isFinite(n.velocity) ? n.velocity : 0.7;
      pitchVel.set(n.midi, Math.max(pitchVel.get(n.midi) || 0, v));
      if (n.time + n.duration > maxEnd) maxEnd = n.time + n.duration;
      if (n.duration < minDur) minDur = n.duration;
    }

    const pitches = [...pitchVel.keys()].sort((a, b) => a - b);
    const pitchSet = new Set(pitches);
    const prevSet = i > 0 ? events[i - 1].pitchSet : null;
    const newPitches = prevSet ? pitches.filter((p) => !prevSet.has(p)) : pitches.slice();
    const repeatedPitches = prevSet ? pitches.filter((p) => prevSet.has(p)) : [];

    // Harmonics (2nd, 3rd, 4th) of target pitches are expected overtones, not wrong notes
    const allowedHarmonics = new Set(pitches);
    for (const p of pitches) {
      if (p + 12 <= MIDI_MAX) allowedHarmonics.add(p + 12);
      if (p + 19 <= MIDI_MAX) allowedHarmonics.add(p + 19);
      if (p + 24 <= MIDI_MAX) allowedHarmonics.add(p + 24);
    }

    const nextTime = i + 1 < rawGroups.length ? rawGroups[i + 1].time : maxEnd;
    const gapToNextSec = Math.max(0.05, nextTime - timeSec);

    events.push({
      index: i,
      pitches,
      pitchSet,
      allowedHarmonics,
      pitchVel,
      melodyPitch: pitches[pitches.length - 1],
      bassPitch: pitches[0],
      newPitches,
      repeatedPitches,
      isPureRepeat: newPitches.length === 0,
      isChord: pitches.length > 1,
      measureIndex: mIdx,
      sourceMeasureIndex: Number.isFinite(m.sourceIndex) ? m.sourceIndex : mIdx,
      measureNumber: parseMeasureNumber(m, mIdx),
      measureLabel: String(m.number ?? mIdx + 1),
      measureBeats,
      beatType,
      beatLen,
      beat,
      relativeBeat,
      timeSec,
      durationSec: Number.isFinite(minDur) ? minDur : gapToNextSec,
      endTimeSec: maxEnd,
      gapToNextSec,
    });
  }

  // Map each measure to its first event (or next available event if measure is a rest)
  const measureFirstEvent = new Int32Array(measures.length);
  measureFirstEvent.fill(-1);
  for (let i = 0; i < events.length; i++) {
    const mIdx = events[i].measureIndex;
    if (measureFirstEvent[mIdx] === -1) measureFirstEvent[mIdx] = i;
  }
  let nextValid = events.length > 0 ? events.length - 1 : -1;
  for (let m = measures.length - 1; m >= 0; m--) {
    if (measureFirstEvent[m] !== -1) nextValid = measureFirstEvent[m];
    else measureFirstEvent[m] = nextValid;
  }

  return {
    measures,
    totalMeasures: measures.length,
    events,
    totalEvents: events.length,
    measureFirstEvent,
    measureBeatsArr,
    measureBeatTypeArr,
    measureBeatLenArr,
  };
}

export class ScoreTracker {
  constructor(score = null, options = {}) {
    this.options = options;
    this.fftSize = options.fftSize || 4096;
    this.sampleRate = options.sampleRate || 44100;
    this.pauseStateDelaySec = options.pauseStateDelaySec ?? 0.85;
    this.beatFocusSpan = Math.max(1.0, Math.min(2.0, options.beatFocusSpan ?? 1.5));

    this.extractor = new AudioFeatureExtractor({
      fftSize: this.fftSize,
      sampleRate: this.sampleRate,
      silenceThresholdDb: options.silenceThresholdDb ?? -50,
      resumeThresholdDb: options.resumeThresholdDb ?? -45,
      hangoverFrames: options.hangoverFrames ?? 8,
    });

    this.model = null;
    this._initRuntimeState();

    if (score) {
      this.setScore(score);
    }
  }

  _initRuntimeState() {
    this.eventIndex = -1; // -1 = waiting for anchorEventIndex
    this.anchorEventIndex = 0;
    this.currentMeasureIndex = 0;
    this.committedTimeSec = 0;
    this.committedBeat = 1;
    this.committedRelativeBeat = 0;

    this.confidence = 0;
    this.tempoRatio = 1.0;
    this.hasStartedPlaying = false;
    this.silenceSec = 0;
    this.activeSec = 0;
    this.audioTimeSec = 0;
    this.lastTimestampSec = null;
    this.lastAdvanceAudioSec = -999;
    this.lastMatchedActiveSec = -999;
    this.trackerState = 'waiting'; // 'waiting' | 'following' | 'paused'

    this.lastFeatures = {
      isPlaying: false,
      level: 0,
      levelDb: -80,
      detectedNotes: [],
    };

    // Per-key 2-frame onset memory (bridges 15-35ms two-hand chord roll without letting held notes cascade)
    this._prevPitchOnset = new Float32Array(NUM_KEYS);
    this._prevPitchOnsetRel = new Float32Array(NUM_KEYS);
    this._recentOnset = new Float32Array(NUM_KEYS);
    this._recentOnsetRel = new Float32Array(NUM_KEYS);

    // Track when each MIDI pitch was last matched/struck by the tracker
    this._lastStruckActiveSec = new Float32Array(NUM_KEYS);
    this._lastStruckActiveSec.fill(-999);

    // Strictly guarded sequential slip-recovery chains (NEVER jump on a single match!):
    // Each entry tracks { skip, stage, nextCheckIdx, armedAt, reqStages } for skip in 1..3
    this._slipChains = [];

    // Calm debounced detectedNotes & score-locked expectedNotes
    this._noteOnCount = new Uint16Array(NUM_KEYS);
    this._noteHoldRemain = new Float32Array(NUM_KEYS);
    this._stableDetectedNotes = [];
    this._stableExpectedNotes = [];
  }

  setScore(score) {
    this.model = buildScoreModel(score, this.options);
    this.reset();
  }

  reset() {
    this.extractor.reset();
    this._initRuntimeState();
    if (this.model) {
      this._anchorAtMeasureIndex(0, false);
    }
  }

  seekToSourceMeasure(sourceIndex) {
    if (!this.model) return this.getState();
    const idx = this.model.measures.findIndex(
      (m, i) => (Number.isFinite(m.sourceIndex) ? m.sourceIndex : i) === Number(sourceIndex)
    );
    const targetIdx =
      idx >= 0
        ? idx
        : Math.max(0, Math.min(this.model.totalMeasures - 1, Number(sourceIndex) || 0));
    this._anchorAtMeasureIndex(targetIdx, true);
    return this.getState();
  }

  seekToMeasure(measureNumberOrIndex, { byIndex = false } = {}) {
    if (!this.model) return this.getState();
    const M = this.model.totalMeasures;
    let targetIdx = 0;

    if (byIndex) {
      targetIdx = Math.max(0, Math.min(M - 1, Math.floor(Number(measureNumberOrIndex) || 0)));
    } else {
      const targetStr = String(measureNumberOrIndex);
      const exact = this.model.measures.findIndex((m) => String(m.number) === targetStr);
      if (exact >= 0) {
        targetIdx = exact;
      } else {
        const num = Number(measureNumberOrIndex);
        targetIdx = Math.max(0, Math.min(M - 1, Math.round((Number.isFinite(num) ? num : 1) - 1)));
      }
    }

    this._anchorAtMeasureIndex(targetIdx, true);
    return this.getState();
  }

  _anchorAtMeasureIndex(mIdx, keepPlayingState) {
    const model = this.model;
    const clampedM = Math.max(0, Math.min(model.totalMeasures - 1, mIdx));
    const firstEv = model.measureFirstEvent[clampedM];
    const measure = model.measures[clampedM];

    this.anchorEventIndex = firstEv >= 0 ? firstEv : 0;
    this.eventIndex = this.anchorEventIndex - 1;
    this.currentMeasureIndex = clampedM;
    this.committedTimeSec = Number.isFinite(measure?.startTime) ? measure.startTime : 0;
    this.committedBeat = 1;
    this.committedRelativeBeat = 0;

    this.tempoRatio = 1.0;
    this.silenceSec = 0;
    this.lastAdvanceAudioSec = -999;
    this.lastMatchedActiveSec = -999;
    this._slipChains = [];
    this._prevPitchOnset.fill(0);
    this._prevPitchOnsetRel.fill(0);
    this._recentOnset.fill(0);
    this._recentOnsetRel.fill(0);
    this._lastStruckActiveSec.fill(-999);
    this._noteOnCount.fill(0);
    this._noteHoldRemain.fill(0);
    this._stableDetectedNotes = [];
    this._stableExpectedNotes = [];

    if (!keepPlayingState) {
      this.hasStartedPlaying = false;
      this.trackerState = 'waiting';
      this.confidence = 0;
    } else {
      this.trackerState = this.lastFeatures.isPlaying ? 'following' : 'waiting';
      this.confidence = 0.5;
    }
  }

  /**
   * Evaluate whether the current DSP pitch + per-pitch onset frame genuinely matches `target` event.
   * Rejects sustaining/held chords without fresh onset and rejects dominant wrong notes.
   */
  _evaluateEventMatch(target, prevEvent, feat, { strict = false } = {}) {
    const sal = feat.pitchSalience;
    const salRel = feat.pitchSalRel;
    const curOnset = feat.pitchOnset;
    const curOnsetRel = feat.pitchOnsetRel;
    const recOnset = this._recentOnset;
    const recOnsetRel = this._recentOnsetRel;

    // Require genuine acoustic pitch presence overall
    if (!feat.isPlaying || feat.maxPitchSalience < 0.20) {
      return { matched: false, score: 0 };
    }

    const pitches = target.pitches;
    const nPitches = pitches.length;

    let totalWeight = 0;
    let presentWeight = 0;
    let freshWeight = 0;
    let scoreSum = 0;
    let freshNoteCount = 0;
    let curFrameFreshCount = 0;
    let presentNoteCount = 0;
    let newNoteCount = 0;
    let newFreshCount = 0;
    let nonOvertoneFreshCount = 0;
    let melodyFresh = false;
    let melodyPresent = false;
    let melodyRinging = false;
    let melodySal = 0;
    let melodySalRel = 0;
    let melodyCurOnsetRel = 0;
    let bassFresh = false;
    let maxBassOnset = 0;
    let maxBassSalRel = 0;
    let maxTargetOnset = 0;
    let maxTargetSal = 0;

    const hasTrebleAndBass = target.melodyPitch >= 60 && target.bassPitch < 60;
    const sinceLastCommit = this.audioTimeSec - this.lastAdvanceAudioSec;

    for (let i = 0; i < nPitches; i++) {
      const m = pitches[i];
      const k = m - MIDI_MIN;
      const isTop = m === target.melodyPitch;
      const isBottom = m === target.bassPitch;
      const w = nPitches === 1 ? 1.0 : isTop ? 1.35 : isBottom ? 1.15 : 0.85;
      totalWeight += w;

      const s = sal[k];
      const sr = salRel[k];
      if (s > maxTargetSal) maxTargetSal = s;

      // Check if this pitch was played in prevEvent OR very recently (< 0.42s) — might still be sustaining!
      const inPrev = prevEvent ? prevEvent.pitchSet.has(m) : false;
      const struckAge = this.activeSec - this._lastStruckActiveSec[k];
      const recentlySounded = inPrev || struckAge < 0.42;

      // Check if this pitch is a 2nd (+12) or 3rd (+19) harmonic of a note in prevEvent or very recently struck!
      // Piano overtones bloom 20-180ms after a bass strike and must not falsely trigger the next event.
      const lowerOctInPrev = prevEvent && k >= 12 && prevEvent.pitchSet.has(m - 12);
      const lower12thInPrev = prevEvent && k >= 19 && prevEvent.pitchSet.has(m - 19);
      const lowerOctRecent = k >= 12 && (lowerOctInPrev || this.activeSec - this._lastStruckActiveSec[k - 12] < 0.45);
      const lower12thRecent = k >= 19 && (lower12thInPrev || this.activeSec - this._lastStruckActiveSec[k - 19] < 0.45);
      const isPrevOvertone =
        (lowerOctRecent && sal[k - 12] > 0.45) ||
        (lower12thRecent && sal[k - 19] > 0.45);

      if (isTop) {
        // Melody is considered genuinely "ringing" ONLY if it was in prevEvent or struck very recently (<0.48s)
        // and is still strongly audible (prevents stale lingering notes from triggering bar downbeats early!)
        melodyRinging = (inPrev || struckAge < 0.48) && sr >= 0.65 && s >= 1.15;
        melodySal = s;
        melodySalRel = sr;
        melodyCurOnsetRel = curOnsetRel[k];
      }

      // Single-note events, recently sounded pitches, and potential overtones MUST use THIS frame's
      // fresh positive attack (never stale 2-frame carry-over!). Only brand-new non-overtone chord notes
      // use the 2-frame bridge for slight two-hand chord roll.
      const useCurOnly = nPitches === 1 || recentlySounded || isPrevOvertone;
      const ons = useCurOnly ? curOnset[k] : recOnset[k];
      const onsR = useCurOnly ? curOnsetRel[k] : recOnsetRel[k];

      if (ons > maxTargetOnset) maxTargetOnset = ons;

      const minSal = isPrevOvertone ? 0.55 : strict ? 0.38 : 0.28;
      const minSalRel = isPrevOvertone ? 0.32 : strict ? 0.28 : 0.20;
      // Adjacent-semitone side-lobe guard: reject if an unexplained neighbor m±1 clearly dominates m
      const leftNeighbor = k > 0 && !target.pitchSet.has(m - 1) ? sal[k - 1] : 0;
      const rightNeighbor = k + 1 < NUM_KEYS && !target.pitchSet.has(m + 1) ? sal[k + 1] : 0;
      const maxNeighborSal = Math.max(leftNeighbor, rightNeighbor);
      const isSideLobe = maxNeighborSal > s * 1.45 && maxNeighborSal > 0.35;

      const isPresent = !isSideLobe && s >= minSal && sr >= minSalRel;

      // Onset thresholds: require clear positive attack so reverb/decay shimmers & overtone blooms never trigger early
      let minOns = recentlySounded
        ? strict ? 0.16 : 0.115
        : strict ? 0.12 : 0.085;
      let minOnsRel = recentlySounded
        ? strict ? 0.32 : 0.22
        : strict ? 0.26 : 0.18;
      if (isPrevOvertone) {
        const recentOvertoneWindow = sinceLastCommit < 0.35;
        minOns = Math.max(minOns, recentOvertoneWindow ? 0.38 : 0.24);
        minOnsRel = Math.max(minOnsRel, recentOvertoneWindow ? 0.55 : 0.38);
      }

      const isFresh = isPresent && ons >= minOns && onsR >= minOnsRel;
      const isCurFresh = isPresent && curOnset[k] >= minOns && curOnsetRel[k] >= minOnsRel;

      if (!recentlySounded) {
        newNoteCount++;
        if (isFresh) newFreshCount++;
      }
      if (isPresent) {
        presentWeight += w;
        presentNoteCount++;
        if (isTop) melodyPresent = true;
      }
      if (isFresh) {
        freshWeight += w;
        freshNoteCount++;
        if (!isPrevOvertone) nonOvertoneFreshCount++;
        if (isTop) melodyFresh = true;
        if (m < 60) {
          bassFresh = true;
          if (ons > maxBassOnset) maxBassOnset = ons;
          if (sr > maxBassSalRel) maxBassSalRel = sr;
        }
      }
      if (isCurFresh) {
        curFrameFreshCount++;
      }

      const noteQ =
        (isPresent ? 0.50 * Math.min(1, sr * 1.35) : 0) +
        (isFresh ? 0.50 * Math.min(1, onsR * 1.35) : 0);
      scoreSum += w * noteQ;
    }

    const presenceRatio = totalWeight > 0 ? presentWeight / totalWeight : 0;
    const freshRatio = totalWeight > 0 ? freshWeight / totalWeight : 0;
    const meanScore = totalWeight > 0 ? scoreSum / totalWeight : 0;

    // 1. Must have genuine fresh attack in THIS frame — NEVER advance on pure sustain or stale carry-over!
    if (freshNoteCount === 0 || curFrameFreshCount === 0) {
      return { matched: false, score: 0 };
    }

    // 2. Single-note vs Chord coverage checks
    if (nPitches === 1) {
      if (presenceRatio < 1.0 || freshRatio < 1.0) {
        return { matched: false, score: 0 };
      }
    } else {
      const minPresence = strict ? 0.58 : 0.50;
      const minFresh = strict ? 0.42 : 0.32;
      if (presenceRatio < minPresence || freshRatio < minFresh) {
        return { matched: false, score: 0 };
      }
      // For 2-note chords (e.g. bass + melody):
      // Require BOTH pitches present, UNLESS the melody is unmistakably dominant (covers dropped bass in messy playing)
      if (nPitches === 2 && presentNoteCount < 2) {
        const dominantSoloMelody =
          melodyFresh && melodySal >= 1.10 && melodySalRel >= 0.70 && melodyCurOnsetRel >= 0.65 && maxTargetOnset >= 0.35;
        if (!dominantSoloMelody) {
          return { matched: false, score: 0 };
        }
      }
      // If the ONLY freshly attacking pitch(es) in a chord are overtones of prevEvent,
      // require either a non-overtone note to also attack OR a massive unmistakable real fundamental attack
      if (nonOvertoneFreshCount === 0 && (maxTargetOnset < 0.75 || melodySalRel < 0.75)) {
        return { matched: false, score: 0 };
      }
      // Two-hand simultaneous chord (treble melody + bass accompaniment):
      // - Normally require melody itself to be freshly attacked (prevents bass resonance firing bar early).
      // - If melody was JUST played in prevEvent (still ringing loudly, masking re-attack),
      //   accept if melody is strongly present AND a brand-new bass note has a crisp strong attack.
      if (hasTrebleAndBass) {
        if (!melodyPresent) return { matched: false, score: 0 };
        const ringingMelodyWithStrongBass =
          melodyRinging && bassFresh && maxBassOnset >= 0.45 && maxBassSalRel >= 0.55;
        if (!melodyFresh && !ringingMelodyWithStrongBass) {
          return { matched: false, score: 0 };
        }
      } else if (nPitches >= 3 && presentNoteCount < 2) {
        return { matched: false, score: 0 };
      }
      // If this chord introduces brand-new pitches (not in prevEvent), at least one brand-new pitch should attack
      if (newNoteCount > 0 && newFreshCount === 0 && !target.isPureRepeat) {
        return { matched: false, score: 0 };
      }
    }

    // 3. Anti-wrong-note specificity check:
    //    Check if a strong unexplained wrong note just attacked OR is loudly dominating the spectrum!
    const recentPrevGrace = sinceLastCommit < 0.085;
    let maxWrongOnset = 0;
    let strongWrongCount = 0;
    let maxForeignSal = 0;

    for (let k = 0; k < NUM_KEYS; k++) {
      const midi = MIDI_MIN + k;
      const inTargetHarm = target.allowedHarmonics.has(midi);
      const inPrevHarm = prevEvent && prevEvent.allowedHarmonics.has(midi);

      // Check for loudly dominating foreign pitch (not in target, not in prevEvent, not struck in score recently)
      if (!inTargetHarm && !inPrevHarm && sal[k] > maxForeignSal && sal[k] >= 1.5) {
        const age = this.activeSec - this._lastStruckActiveSec[k];
        if (age > 1.2) {
          // Also ignore harmonics of recently struck pitches
          const octAge = k >= 12 ? this.activeSec - this._lastStruckActiveSec[k - 12] : 999;
          const twAge = k >= 19 ? this.activeSec - this._lastStruckActiveSec[k - 19] : 999;
          if (octAge > 1.2 && twAge > 1.2) {
            maxForeignSal = sal[k];
          }
        }
      }

      const ons = curOnset[k];
      if (ons < 0.12) continue;
      if (curOnsetRel[k] < 0.36) continue;

      if (inTargetHarm) continue;
      if (recentPrevGrace && inPrevHarm) continue;
      // Ignore octave-below sub-harmonic artifact of a genuinely matched upper target note
      if (target.pitchSet.has(midi + 12) && sal[k] < sal[k + 12] * 0.55) continue;

      if (ons > maxWrongOnset) maxWrongOnset = ons;
      if (curOnsetRel[k] >= 0.55 && ons >= 0.18) strongWrongCount++;
    }

    // Reject if a loud foreign wrong note dominates the acoustic spectrum over our target
    if (maxForeignSal >= 1.8 && maxTargetSal < maxForeignSal * 0.55) {
      return { matched: false, score: 0 };
    }

    // Reject when an unexplained wrong note clearly dominates the attack
    const wrongDominanceRatio = strict ? 0.95 : 1.15;
    if (maxWrongOnset >= 0.14 && maxWrongOnset > maxTargetOnset * wrongDominanceRatio) {
      return { matched: false, score: 0 };
    }
    if (nPitches === 1 && strongWrongCount >= 1 && maxWrongOnset > maxTargetOnset * 0.85) {
      return { matched: false, score: 0 };
    }

    // Also reject if single target note is very weak compared to the frame's dominant newly-attacked pitch
    if (nPitches === 1 && strict && maxTargetSal < feat.maxPitchSalience * 0.25 && maxWrongOnset > 0.10) {
      return { matched: false, score: 0 };
    }

    const specificity =
      maxTargetOnset > 1e-6 ? maxTargetOnset / (maxTargetOnset + maxWrongOnset * 0.85) : 0.5;
    const totalScore = Math.max(0, Math.min(1, 0.70 * meanScore + 0.30 * specificity));

    const minScore = strict ? 0.40 : 0.28;
    return { matched: totalScore >= minScore, score: totalScore };
  }

  _commitEvent(newEventIdx, nowAudioSec, matchScore, { isSequential = true } = {}) {
    const model = this.model;
    const ev = model.events[newEventIdx];
    const prevIdx = this.eventIndex;

    // Update tempo ratio estimate on clean +1 sequential transitions
    if (isSequential && prevIdx >= 0 && newEventIdx === prevIdx + 1 && this.lastMatchedActiveSec >= 0) {
      const prevEv = model.events[prevIdx];
      const dtScore = ev.timeSec - prevEv.timeSec;
      const dtActive = this.activeSec - this.lastMatchedActiveSec;
      if (dtScore >= 0.12 && dtActive >= 0.06 && dtActive <= 3.5) {
        const instRatio = Math.max(0.45, Math.min(1.75, dtScore / dtActive));
        this.tempoRatio = 0.84 * this.tempoRatio + 0.16 * instRatio;
      }
    }

    // Strictly monotonic commit
    this.eventIndex = newEventIdx;
    this.lastAdvanceAudioSec = nowAudioSec;
    this.lastMatchedActiveSec = this.activeSec;

    if (ev.measureIndex > this.currentMeasureIndex) {
      this.currentMeasureIndex = ev.measureIndex;
      this.committedBeat = ev.beat;
      this.committedRelativeBeat = ev.relativeBeat;
    } else if (ev.measureIndex === this.currentMeasureIndex) {
      if (ev.beat > this.committedBeat) this.committedBeat = ev.beat;
      if (ev.relativeBeat > this.committedRelativeBeat) this.committedRelativeBeat = ev.relativeBeat;
    }

    if (ev.timeSec > this.committedTimeSec) {
      this.committedTimeSec = ev.timeSec;
    }

    // Record struck pitches so repeated-note refractory / sustain logic knows what just sounded
    for (let i = 0; i < ev.pitches.length; i++) {
      const k = ev.pitches[i] - MIDI_MIN;
      if (k >= 0 && k < NUM_KEYS) this._lastStruckActiveSec[k] = this.activeSec;
    }

    // Clear onset carry-over across all keys on commit so broadband hammer noise from one strike
    // never carries into the very next event
    this._prevPitchOnset.fill(0);
    this._prevPitchOnsetRel.fill(0);

    // Calmly lock expectedNotes to this committed event
    this._stableExpectedNotes = ev.pitches;

    // Smooth confidence update
    const confTarget = Math.max(0.45, Math.min(1, 0.45 + 0.55 * matchScore));
    this.confidence = this.confidence === 0 ? confTarget : 0.65 * this.confidence + 0.35 * confTarget;

    // Reset pending slip chains after every commit
    this._slipChains = [];
  }

  _stepSequential(feat, dtStep) {
    const model = this.model;
    const events = model.events;
    const totalEvents = model.totalEvents;
    if (totalEvents === 0) return;

    // Update 2-frame causal onset peak (helps rolled two-hand chords align cleanly)
    for (let k = 0; k < NUM_KEYS; k++) {
      this._recentOnset[k] = Math.max(feat.pitchOnset[k], 0.85 * this._prevPitchOnset[k]);
      this._recentOnsetRel[k] = Math.max(feat.pitchOnsetRel[k], 0.85 * this._prevPitchOnsetRel[k]);
    }

    const curIdx = this.eventIndex;
    const nextIdx = curIdx + 1;
    const prevEv = curIdx >= 0 ? events[curIdx] : null;
    const nowSec = this.audioTimeSec;
    const sinceLastAdvance = nowSec - this.lastAdvanceAudioSec;

    if (nextIdx < totalEvents) {
      const nextEv = events[nextIdx];

      // Adaptive tempo-safe minimum refractory prevents one physical attack & its 50-110ms
      // harmonic bloom from double-advancing, while still supporting up to ~3.5x fast tempo
      const sharesMelody = prevEv && prevEv.melodyPitch === nextEv.melodyPitch;
      const tempoAdjGap = prevEv
        ? prevEv.gapToNextSec / Math.max(0.6, Math.min(2.0, this.tempoRatio))
        : 0.15;
      const gapFloor = Math.min(0.16, tempoAdjGap * 0.28);
      const baseRefractory = nextEv.isPureRepeat ? 0.095 : sharesMelody ? 0.085 : 0.055;
      const refractory = Math.max(baseRefractory, gapFloor);

      // 1. PRIMARY: Strictly sequential +1 event match (k -> k + 1)
      if (curIdx < 0 || sinceLastAdvance >= refractory) {
        const res = this._evaluateEventMatch(nextEv, prevEv, feat, { strict: false });
        if (res.matched) {
          this._commitEvent(nextIdx, nowSec, res.score, { isSequential: true });
          this._savePrevOnsets(feat);
          return;
        }
      }

      // 2. STRICTLY GUARDED SEQUENTIAL SLIP RECOVERY (NEVER jumps on a single match!):
      //    - skip=1 (1 dropped note): requires 2 consecutive confirmed events (e_{k+2} at t1, then e_{k+3} at t2 > t1)
      //    - skip=2..4 (short mistake cluster): requires 3 consecutive confirmed events in exact temporal order
      //    - skip=5..12 (mistake cluster recovery): requires 4 consecutive confirmed events in exact temporal order
      //      within <= 2 bars ahead (zero false positives on wrong/held notes; prevents permanent multi-bar stall!)
      const maxSkip =
        curIdx < this.anchorEventIndex
          ? 1
          : sinceLastAdvance >= 1.8
            ? 14
            : 10;
      const activeChains = this._slipChains;

      // 2a. Advance existing armed chains first
      for (let c = activeChains.length - 1; c >= 0; c--) {
        const ch = activeChains[c];
        const age = nowSec - ch.armedAt;
        if (age > 2.6) {
          activeChains.splice(c, 1);
          continue;
        }
        if (age < 0.062) continue;
        if (ch.nextCheckIdx >= totalEvents) {
          activeChains.splice(c, 1);
          continue;
        }
        const checkEv = events[ch.nextCheckIdx];
        const checkPrev = ch.nextCheckIdx > 0 ? events[ch.nextCheckIdx - 1] : prevEv;
        const res = this._evaluateEventMatch(checkEv, checkPrev, feat, { strict: false });
        const minChainScore = ch.reqStages >= 4 ? 0.36 : 0.32;
        if (res.matched && res.score >= minChainScore) {
          ch.stage++;
          ch.armedAt = nowSec;
          if (ch.stage >= ch.reqStages) {
            // Confirmed exact temporal sequence (2 for skip=1, 3 for skip=2..4, 4 for skip>=5)!
            this._commitEvent(ch.nextCheckIdx, nowSec, res.score, { isSequential: false });
            this._savePrevOnsets(feat);
            return;
          }
          ch.nextCheckIdx++;
        }
      }

      // 2b. Arm new candidate chains (if not already armed for that skip offset)
      if (curIdx < 0 || sinceLastAdvance >= 0.075) {
        for (let skip = 1; skip <= maxSkip; skip++) {
          const candIdx = curIdx + 1 + skip;
          const reqStages = skip === 1 ? 2 : skip <= 4 ? 3 : 4;
          if (candIdx + (reqStages - 1) >= totalEvents) continue;
          if (activeChains.some((ch) => ch.skip === skip)) continue;

          const candEv = events[candIdx];
          const maxGap = skip === 1 ? 2.2 : skip <= 4 ? 3.5 : 7.0;
          if (prevEv && candEv.timeSec - prevEv.timeSec > maxGap) continue;
          const maxBarSpan = skip <= 4 ? 1 : 2;
          if (prevEv && candEv.measureIndex - prevEv.measureIndex > maxBarSpan) continue;

          const armRes = this._evaluateEventMatch(candEv, prevEv, feat, { strict: false });
          const minArmScore = skip === 1 ? 0.34 : skip <= 4 ? 0.38 : 0.42;
          if (armRes.matched && armRes.score >= minArmScore) {
            activeChains.push({
              skip,
              stage: 1,
              reqStages,
              nextCheckIdx: candIdx + 1,
              armedAt: nowSec,
            });
          }
        }
      }
    }

    // 4. While holding current event e_k (no advance):
    //    Keep eventIndex & measureIndex 100% FROZEN (zero cascading / zero drifting!).
    //    Allow gentle intra-event timeSec progression strictly capped within e_k's OWN sounding duration
    //    (NEVER reaching e_{k+1} and NEVER crossing into the next beat/measure).
    if (curIdx >= 0 && feat.isPlaying) {
      const ev = events[curIdx];
      const nextEv = curIdx + 1 < totalEvents ? events[curIdx + 1] : null;
      const m = model.measures[ev.measureIndex];
      const mEndT = Number.isFinite(m?.endTime) ? m.endTime : ev.endTimeSec;
      const holdCapSec = Math.min(
        ev.endTimeSec,
        mEndT - 0.02,
        nextEv ? ev.timeSec + (nextEv.timeSec - ev.timeSec) * 0.72 : ev.endTimeSec
      );
      const nextTime = this.committedTimeSec + dtStep * this.tempoRatio * 0.85;
      if (holdCapSec > this.committedTimeSec) {
        this.committedTimeSec = Math.min(holdCapSec, nextTime);
      }
    }

    this._savePrevOnsets(feat);
  }

  _savePrevOnsets(feat) {
    // Do not save carry-over onsets during the immediate post-commit refractory window
    // so hammer click spread from the just-committed strike never leaks into the next event.
    if (this.audioTimeSec - this.lastAdvanceAudioSec < 0.055) {
      this._prevPitchOnset.fill(0);
      this._prevPitchOnsetRel.fill(0);
    } else {
      this._prevPitchOnset.set(feat.pitchOnset);
      this._prevPitchOnsetRel.set(feat.pitchOnsetRel);
    }
  }

  _updateStabilizedNotes(feat, dtStep) {
    if (!feat.isPlaying) {
      this._noteOnCount.fill(0);
      this._noteHoldRemain.fill(0);
      this._stableDetectedNotes = [];
      if (this.trackerState === 'paused' || !this.hasStartedPlaying) {
        this._stableExpectedNotes = [];
      }
      return;
    }

    if (this.eventIndex >= 0 && this.model && this.trackerState === 'following') {
      this._stableExpectedNotes = this.model.events[this.eventIndex].pitches;
    }

    // Heavily debounced detectedNotes (4-frame confirmation + 300ms calm hold, zero flicker)
    const rawSet = new Set(feat.detectedNotes);
    const confirmFrames = 4;
    const holdSec = 0.30;
    const out = [];

    for (let k = 0; k < NUM_KEYS; k++) {
      const midi = MIDI_MIN + k;
      if (rawSet.has(midi)) {
        this._noteOnCount[k] = Math.min(100, this._noteOnCount[k] + 1);
        if (this._noteOnCount[k] >= confirmFrames) {
          this._noteHoldRemain[k] = holdSec;
        }
      } else {
        this._noteOnCount[k] = 0;
        if (this._noteHoldRemain[k] > 0) {
          this._noteHoldRemain[k] = Math.max(0, this._noteHoldRemain[k] - dtStep);
        }
      }
      if (this._noteHoldRemain[k] > 0) {
        out.push(midi);
      }
    }

    this._stableDetectedNotes = out.slice(0, 6);
  }

  /**
   * Process a single audio PCM frame and return the updated state snapshot.
   * @param {Float32Array} pcmFrame
   * @param {number} [sampleRate]
   * @param {number} [timestampSec]
   */
  processFrame(pcmFrame, sampleRate = this.sampleRate, timestampSec = null) {
    if (!this.model) {
      return this.getState();
    }

    const sr = sampleRate || this.sampleRate;
    const feat = this.extractor.extract(pcmFrame, sr);
    this.lastFeatures = feat;

    let dtStep = 0.023;
    if (typeof timestampSec === 'number' && Number.isFinite(timestampSec)) {
      if (this.lastTimestampSec !== null) {
        dtStep = Math.max(0.005, Math.min(0.25, timestampSec - this.lastTimestampSec));
      }
      this.lastTimestampSec = timestampSec;
      this.audioTimeSec = timestampSec;
    } else {
      dtStep = Math.max(0.005, Math.min(0.25, pcmFrame.length / sr));
      this.audioTimeSec += dtStep;
    }

    if (feat.isPlaying) {
      this.silenceSec = 0;
      this.activeSec += dtStep;
      this._stepSequential(feat, dtStep);
      if (this.eventIndex >= this.anchorEventIndex) {
        this.hasStartedPlaying = true;
        this.trackerState = 'following';
      } else {
        this.trackerState = 'waiting';
      }
    } else {
      // Silence: FREEZE position completely (zero drift!)
      this.silenceSec += dtStep;
      this._prevPitchOnset.fill(0);
      this._prevPitchOnsetRel.fill(0);
      if (!this.hasStartedPlaying) {
        this.trackerState = 'waiting';
      } else if (this.silenceSec >= this.pauseStateDelaySec) {
        this.trackerState = 'paused';
      }
    }

    this._updateStabilizedNotes(feat, dtStep);
    return this.getState();
  }

  /**
   * Offline convenience entry point for testing on a full Float32Array PCM recording.
   */
  processBuffer(pcmFloat32, sampleRate = 44100, options = {}) {
    const hopSize = options.hopSize || 1024;
    const fftSize = options.fftSize || this.fftSize;
    const startTimeSec = options.startTimeSec || 0;
    const sr = sampleRate || this.sampleRate;

    const results = [];
    const frame = new Float32Array(fftSize);
    const totalSamples = pcmFloat32.length;

    for (let pos = 0; pos < totalSamples; pos += hopSize) {
      const end = Math.min(totalSamples, pos + hopSize);
      const start = end - fftSize;
      frame.fill(0);
      if (start >= 0) {
        frame.set(pcmFloat32.subarray(start, end), 0);
      } else {
        frame.set(pcmFloat32.subarray(0, end), -start);
      }
      const audioTimeSec = startTimeSec + end / sr;
      const snap = this.processFrame(frame, sr, audioTimeSec);
      results.push({ audioTimeSec, ...snap });
    }
    return results;
  }

  getState() {
    if (!this.model || this.model.totalMeasures === 0) {
      return {
        measureIndex: 0,
        sourceMeasureIndex: 0,
        measureNumber: 1,
        measureLabel: '1',
        totalMeasures: 0,
        eventIndex: -1,
        totalEvents: 0,
        stateIndex: 0,
        measureBeats: 4,
        beat: 1,
        relativeBeat: 0,
        activeBeatStart: 1,
        activeBeatEnd: 2.5,
        beatWindow: [1, 2.5],
        relativeBeatWindow: [0, 1.5],
        timeSec: 0,
        confidence: 0,
        isPlaying: false,
        level: this.lastFeatures.level,
        levelDb: this.lastFeatures.levelDb,
        detectedNotes: [],
        expectedNotes: [],
        tempoRatio: this.tempoRatio,
        state: 'idle',
      };
    }

    const model = this.model;
    const mIdx = this.currentMeasureIndex;
    const measure = model.measures[mIdx];
    const measureBeats = model.measureBeatsArr[mIdx] || 4;
    const beatType = model.measureBeatTypeArr[mIdx] || 4;

    // Tight 1-2 beat focus window framed cleanly on the current committed beat
    const currentWholeBeat = Math.max(
      1,
      Math.min(measureBeats, Math.floor(this.committedBeat + 1e-6))
    );
    const activeBeatStart = currentWholeBeat;
    const activeBeatEnd = Number(
      Math.min(measureBeats + 1, activeBeatStart + this.beatFocusSpan).toFixed(2)
    );
    const quarterScale = 4 / beatType;
    const relStart = Number(((activeBeatStart - 1) * quarterScale).toFixed(3));
    const relEnd = Number(((activeBeatEnd - 1) * quarterScale).toFixed(3));

    return {
      measureIndex: mIdx,
      sourceMeasureIndex: Number.isFinite(measure?.sourceIndex) ? measure.sourceIndex : mIdx,
      measureNumber: parseMeasureNumber(measure, mIdx),
      measureLabel: String(measure?.number ?? mIdx + 1),
      totalMeasures: model.totalMeasures,
      eventIndex: this.eventIndex,
      totalEvents: model.totalEvents,
      stateIndex: Math.max(0, this.eventIndex),
      measureBeats,
      beat: Number(this.committedBeat.toFixed(2)),
      relativeBeat: Number(this.committedRelativeBeat.toFixed(3)),
      activeBeatStart,
      activeBeatEnd,
      beatWindow: [activeBeatStart, activeBeatEnd],
      relativeBeatWindow: [relStart, relEnd],
      timeSec: Number(this.committedTimeSec.toFixed(3)),
      confidence: Number(this.confidence.toFixed(3)),
      isPlaying: this.lastFeatures.isPlaying,
      level: Number(this.lastFeatures.level.toFixed(3)),
      levelDb: Number(this.lastFeatures.levelDb.toFixed(1)),
      detectedNotes: this._stableDetectedNotes,
      expectedNotes: this._stableExpectedNotes,
      tempoRatio: Number(this.tempoRatio.toFixed(3)),
      state: this.trackerState,
    };
  }
}
