// Pure-JS high-resolution piano DSP feature extractor (works identically in browser & Node.js).
// - Zero-padded 8192-point radix-2 FFT on a 4096-sample Hann window (~5.4 Hz bin spacing)
//   for sharp fundamental pitch separation across MIDI 21–108 with ±45 cents detuning tolerance.
// - Parallel 2048-point short-window FFT on the newest 2048 samples (~23 ms center latency)
//   for crisp per-pitch attack/onset detection on fast 16th-note runs and repeated notes.
// - Harmonic comb scoring with sub-harmonic gating & gentle overtone-shadow discounting.

export const MIDI_MIN = 21; // A0
export const MIDI_MAX = 108; // C8
export const NUM_KEYS = MIDI_MAX - MIDI_MIN + 1; // 88 keys
export const BASS_SPLIT_MIDI = 60; // Middle C (C4): <60 bass/left, >=60 treble/right

export function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

// Pure-JS iterative in-place radix-2 Cooley-Tukey FFT.
export class Radix2FFT {
  constructor(size) {
    if (!Number.isInteger(size) || size < 16 || (size & (size - 1)) !== 0) {
      throw new Error(`FFT size must be a power of 2 >= 16, got ${size}`);
    }
    this.size = size;
    this.half = size >> 1;
    this.cosTable = new Float32Array(this.half);
    this.sinTable = new Float32Array(this.half);
    this.bitRev = new Uint32Array(size);

    const twoPiOverN = (2 * Math.PI) / size;
    for (let i = 0; i < this.half; i++) {
      const angle = -twoPiOverN * i;
      this.cosTable[i] = Math.cos(angle);
      this.sinTable[i] = Math.sin(angle);
    }

    const bits = Math.round(Math.log2(size));
    for (let i = 0; i < size; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = r;
    }

    this.re = new Float32Array(size);
    this.im = new Float32Array(size);
  }

  // Compute magnitude spectrum for real input slice [inOffset .. inOffset + inLen), zero-padded to this.size.
  magnitude(realInput, window, outMag, inOffset = 0, inLen = null) {
    const n = this.size;
    const re = this.re;
    const im = this.im;
    const bitRev = this.bitRev;
    const avail = Math.max(0, realInput.length - inOffset);
    const lenToRead = Math.min(inLen !== null ? inLen : avail, avail, n);

    for (let i = 0; i < n; i++) {
      const j = bitRev[i];
      re[j] = i < lenToRead ? realInput[inOffset + i] * (window ? window[i] : 1) : 0;
      im[j] = 0;
    }

    const cosTable = this.cosTable;
    const sinTable = this.sinTable;

    for (let len = 2; len <= n; len <<= 1) {
      const halfLen = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        let twiddleIdx = 0;
        for (let j = 0; j < halfLen; j++) {
          const wr = cosTable[twiddleIdx];
          const wi = sinTable[twiddleIdx];
          twiddleIdx += step;

          const idx1 = i + j;
          const idx2 = idx1 + halfLen;
          const tr = wr * re[idx2] - wi * im[idx2];
          const ti = wr * im[idx2] + wi * re[idx2];

          re[idx2] = re[idx1] - tr;
          im[idx2] = im[idx1] - ti;
          re[idx1] += tr;
          im[idx1] += ti;
        }
      }
    }

    const bins = (n >> 1) + 1;
    const mag = outMag || new Float32Array(bins);
    for (let k = 0; k < bins; k++) {
      const r = re[k];
      const ii = im[k];
      mag[k] = Math.sqrt(r * r + ii * ii);
    }
    return mag;
  }
}

export function createHannWindow(size) {
  const w = new Float32Array(size);
  const denom = size - 1 || 1;
  for (let i = 0; i < size; i++) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
  }
  return w;
}

function normalizeL2(src, dst) {
  let sumSq = 0;
  for (let i = 0; i < src.length; i++) sumSq += src[i] * src[i];
  const norm = Math.sqrt(sumSq);
  if (norm > 1e-12) {
    const inv = 1 / norm;
    for (let i = 0; i < src.length; i++) dst[i] = src[i] * inv;
  } else {
    dst.fill(0);
  }
  return norm;
}

function buildKeyFilterbank(fftSize, sampleRate, tuningHz, centsTol = 35) {
  const binHz = sampleRate / fftSize;
  const maxBin = fftSize >> 1;
  const filters = new Array(NUM_KEYS);
  const ratio = Math.pow(2, centsTol / 1200);

  for (let k = 0; k < NUM_KEYS; k++) {
    const midi = MIDI_MIN + k;
    const centerHz = tuningHz * Math.pow(2, (midi - 69) / 12);
    if (centerHz >= sampleRate * 0.48) {
      filters[k] = { startBin: 0, endBin: -1, weights: new Float32Array(0) };
      continue;
    }

    const lowHz = centerHz / ratio;
    const highHz = centerHz * ratio;
    const centerBin = centerHz / binHz;
    // Tight semitone-selective bandwidth (tolerates ±30 cents detuning while rejecting ±100c adjacent semitones)
    const halfWidthBins = Math.max(0.85, ((highHz - lowHz) * 0.5) / binHz);

    const startBin = Math.max(1, Math.floor(centerBin - halfWidthBins * 1.25));
    const endBin = Math.min(maxBin, Math.ceil(centerBin + halfWidthBins * 1.25));
    const len = Math.max(0, endBin - startBin + 1);
    const weights = new Float32Array(len);
    const sigma = Math.max(0.55, halfWidthBins * 0.60);

    let maxW = 0;
    for (let b = startBin; b <= endBin; b++) {
      const d = (b - centerBin) / sigma;
      const w = Math.exp(-0.5 * d * d);
      weights[b - startBin] = w;
      if (w > maxW) maxW = w;
    }
    if (maxW > 0) {
      // Peak-normalized Gaussian kernel so peak energy is consistent across octaves
      const invMax = 1 / maxW;
      for (let i = 0; i < len; i++) weights[i] *= invMax;
    }
    filters[k] = { startBin, endBin, weights };
  }
  return filters;
}

// Extract peak-weighted magnitude per MIDI key (tolerates ±44 cents detuning cleanly)
function mapSpectrumToKeys(mag, filters, outArr) {
  let sum = 0;
  for (let k = 0; k < NUM_KEYS; k++) {
    const f = filters[k];
    const w = f.weights;
    const len = w.length;
    if (len === 0) {
      outArr[k] = 0;
      continue;
    }
    const start = f.startBin;
    // Blend peak-in-band (65%) with RMS-in-band (35%): sharp peak for detuned partials + smooth noise rejection
    let peak = 0;
    let accSq = 0;
    let wSum = 0;
    for (let i = 0; i < len; i++) {
      const wi = w[i];
      const v = mag[start + i] * wi;
      if (v > peak) peak = v;
      accSq += v * v;
      wSum += wi * wi;
    }
    const rmsBand = wSum > 1e-9 ? Math.sqrt(accSq / wSum) : 0;
    const val = 0.65 * peak + 0.35 * rmsBand;
    outArr[k] = val;
    sum += val;
  }
  return sum;
}

// Compute harmonic-comb fundamental salience with sub-harmonic gating and gentle overtone discounting
function computeHarmonicSalience(logMag, rawSalOut, cleanSalOut) {
  // Pass 1: Fundamental + harmonic comb with sub-harmonic (octave-below) gate
  for (let k = 0; k < NUM_KEYS; k++) {
    const midi = MIDI_MIN + k;
    const e1 = logMag[k];
    const e2 = k + 12 < NUM_KEYS ? logMag[k + 12] : 0;
    const e3 = k + 19 < NUM_KEYS ? logMag[k + 19] : 0;
    const e4 = k + 24 < NUM_KEYS ? logMag[k + 24] : 0;

    if (midi < 44) {
      // Deep bass (A0..G#2): piano fundamentals can be weaker than 2nd+3rd harmonics,
      // but require either fundamental OR strong (2nd AND 3rd) pair so octave-above doesn't ghost down.
      const pair23 = Math.sqrt(Math.max(0, e2 * e3));
      let sal = 0.56 * e1 + 0.34 * pair23 + 0.18 * Math.min(e2, e4) + 0.10 * e3;
      if (e1 < 0.10 * e2 && e3 < 0.22 * e2) {
        sal *= 0.14;
      }
      rawSalOut[k] = sal;
    } else if (midi < 60) {
      // Bass/tenor (A2..B3): gate harmonics by fundamental so C4 never ghosts onto C3
      const h2 = Math.min(e1 * 1.75 + 0.04, e2);
      const h3 = Math.min(e1 * 1.45 + 0.03, e3);
      const h4 = Math.min(e1 * 1.15, e4);
      let sal = 0.68 * e1 + 0.26 * h2 + 0.16 * h3 + 0.08 * h4;
      if (e1 < 0.14 * e2 && e3 < 0.20 * e2) {
        sal *= 0.18;
      }
      rawSalOut[k] = sal;
    } else if (midi < 84) {
      // Mid/treble (C4..B5)
      const h2 = Math.min(e1 * 1.35, e2);
      const h3 = Math.min(e1 * 1.10, e3);
      rawSalOut[k] = 0.80 * e1 + 0.22 * h2 + 0.10 * h3;
    } else {
      // High treble (C6..C8)
      const h2 = Math.min(e1 * 1.10, e2);
      rawSalOut[k] = 0.90 * e1 + 0.14 * h2;
    }
  }

  // Pass 2: Overtone-shadow discounting (suppresses phantom 2nd/3rd harmonics of strong lower notes
  // without wiping out genuinely struck upper octaves/fifths)
  for (let k = 0; k < NUM_KEYS; k++) {
    let s = rawSalOut[k];
    if (k >= 12) {
      const belowOct = rawSalOut[k - 12];
      if (belowOct > 0.25) {
        s = Math.max(0, s - 0.36 * belowOct);
      }
    }
    if (k >= 19) {
      const below12th = rawSalOut[k - 19];
      if (below12th > 0.30) {
        s = Math.max(0, s - 0.22 * below12th);
      }
    }
    cleanSalOut[k] = s;
  }
}

export class AudioFeatureExtractor {
  constructor(options = {}) {
    this.fftSize = options.fftSize || 4096;
    // Zero-pad main FFT to 8192 for ~5.4Hz/5.8Hz pitch resolution while preserving 4096-sample Hann time sharpness
    this.hiResFftSize = Math.max(8192, this.fftSize);
    // Short 2048-sample Hann window zero-padded to 4096 FFT for fast treble attacks with sharp semitone spacing
    this.fastWinSize = Math.min(2048, this.fftSize);
    this.fastFftSize = Math.max(4096, this.fastWinSize);
    this.sampleRate = options.sampleRate || 44100;
    this.silenceThresholdDb = options.silenceThresholdDb ?? -50;
    this.resumeThresholdDb = options.resumeThresholdDb ?? -45;
    this.hangoverFrames = options.hangoverFrames ?? 8;
    this.tuningHz = options.tuningHz || 440;

    this.hiResFft = new Radix2FFT(this.hiResFftSize);
    this.fastFft = new Radix2FFT(this.fastFftSize);
    this.mainWindow = createHannWindow(this.fftSize);
    this.fastWindow = createHannWindow(this.fastWinSize);

    this.hiResMag = new Float32Array((this.hiResFftSize >> 1) + 1);
    this.fastMag = new Float32Array((this.fastFftSize >> 1) + 1);

    this._bankSampleRate = 0;
    this._hiResFilters = null;
    this._fastFilters = null;
    this._buildFilterbanks(this.sampleRate);

    // Rolling DSP states for noise floor, per-pitch onset, and silence gate
    this.noiseFloorPitch = new Float32Array(NUM_KEYS);
    this.prevLogPitch = new Float32Array(NUM_KEYS);
    this.fastBaseline = new Float32Array(NUM_KEYS);
    this.prevFastSal = new Float32Array(NUM_KEYS);
    this.prev2FastSal = new Float32Array(NUM_KEYS);
    this.fluxHistory = new Float32Array(16);
    this.fluxHistIdx = 0;
    this.frameCount = 0;
    this.silentFrames = 0;
    this.isPlaying = false;
    this.smoothedLevel = 0;
    this.noiseFloorDb = -65;

    // Reusable work/output buffers (zero per-frame GC churn)
    this._rawPitch = new Float32Array(NUM_KEYS);
    this._fastRawPitch = new Float32Array(NUM_KEYS);
    this._logPitch = new Float32Array(NUM_KEYS);
    this._fastLogPitch = new Float32Array(NUM_KEYS);
    this._pitchProfile = new Float32Array(NUM_KEYS);
    this._onsetPitch = new Float32Array(NUM_KEYS);
    this._onsetPitchNorm = new Float32Array(NUM_KEYS);
    this._rawSalience = new Float32Array(NUM_KEYS);
    this._salience = new Float32Array(NUM_KEYS);
    this._salRel = new Float32Array(NUM_KEYS);
    this._fastRawSal = new Float32Array(NUM_KEYS);
    this._fastSalience = new Float32Array(NUM_KEYS);
    this._pitchOnset = new Float32Array(NUM_KEYS);
    this._pitchOnsetRel = new Float32Array(NUM_KEYS);
    this._fullChroma = new Float32Array(12);
    this._bassChroma = new Float32Array(12);
    this._trebleChroma = new Float32Array(12);
    this._onsetChroma = new Float32Array(12);
  }

  reset() {
    this.noiseFloorPitch.fill(0);
    this.prevLogPitch.fill(0);
    this.fastBaseline.fill(0);
    this.prevFastSal.fill(0);
    this.prev2FastSal.fill(0);
    this.fluxHistory.fill(0);
    this.fluxHistIdx = 0;
    this.frameCount = 0;
    this.silentFrames = 0;
    this.isPlaying = false;
    this.smoothedLevel = 0;
    this.noiseFloorDb = -65;
  }

  _buildFilterbanks(sampleRate) {
    if (this._bankSampleRate === sampleRate && this._hiResFilters && this._fastFilters) return;
    this._bankSampleRate = sampleRate;
    this._hiResFilters = buildKeyFilterbank(this.hiResFftSize, sampleRate, this.tuningHz, 36);
    this._fastFilters = buildKeyFilterbank(this.fastFftSize, sampleRate, this.tuningHz, 36);
  }

  /**
   * Extract high-resolution piano pitch & per-pitch onset features from one PCM frame.
   * @param {Float32Array} pcmFrame Audio samples (typically length 4096)
   * @param {number} [sampleRate] Sample rate in Hz
   */
  extract(pcmFrame, sampleRate = this.sampleRate) {
    if (sampleRate && sampleRate !== this._bankSampleRate) {
      this._buildFilterbanks(sampleRate);
    }

    // 1. RMS & dB level (measured on newest fastWinSize samples so level & silence gate react crisply)
    const n = pcmFrame.length;
    const fastStart = Math.max(0, n - this.fastWinSize);
    const fastLen = n - fastStart;
    let sumSq = 0;
    for (let i = fastStart; i < n; i++) {
      const s = pcmFrame[i];
      sumSq += s * s;
    }
    const rms = fastLen > 0 ? Math.sqrt(sumSq / fastLen) : 0;
    const levelDb = 20 * Math.log10(rms + 1e-8);

    const rawLevel = Math.max(0, Math.min(1, (levelDb + 65) / 59));
    this.smoothedLevel =
      rawLevel > this.smoothedLevel
        ? 0.65 * rawLevel + 0.35 * this.smoothedLevel
        : 0.25 * rawLevel + 0.75 * this.smoothedLevel;

    // 2. Dual-resolution FFT:
    //    (a) 8192-pt zero-padded FFT on 4096-sample Hann window for razor-sharp pitch separation
    //    (b) 2048-pt short-window FFT on newest 2048 samples for crisp per-pitch attacks
    const mainStart = Math.max(0, n - this.fftSize);
    const mainLen = Math.min(n, this.fftSize);
    this.hiResFft.magnitude(pcmFrame, this.mainWindow, this.hiResMag, mainStart, mainLen);
    this.fastFft.magnitude(pcmFrame, this.fastWindow, this.fastMag, fastStart, fastLen);

    // 3. Map both spectra to 88 piano keys (MIDI 21..108)
    const rawPitch = this._rawPitch;
    const fastRawPitch = this._fastRawPitch;
    const totalPitchEnergy = mapSpectrumToKeys(this.hiResMag, this._hiResFilters, rawPitch);
    const totalFastEnergy = mapSpectrumToKeys(this.fastMag, this._fastFilters, fastRawPitch);

    const meanPitch = totalPitchEnergy / NUM_KEYS;
    let peakPitch = 0;
    for (let k = 0; k < NUM_KEYS; k++) {
      if (rawPitch[k] > peakPitch) peakPitch = rawPitch[k];
    }
    const peakToMean = meanPitch > 1e-9 ? peakPitch / meanPitch : 0;

    // Adaptive silence / playing gate with tonal check & hangover.
    // Colored ambient room noise (-45..-38 dBFS) has peakToMean ~ 2.0-2.6 across 88 keys,
    // whereas genuine piano notes have peakToMean >= 3.2 (and >= 2.6 while sustaining).
    const tonalResume = peakToMean > 3.1;
    const tonalSustain = peakToMean > 2.4;
    const effectiveResumeDb = Math.max(this.resumeThresholdDb, this.noiseFloorDb + 8.5);
    const effectiveSilenceDb = Math.max(this.silenceThresholdDb, this.noiseFloorDb + 4.0);

    // Calibrate noise floor on the first 3 non-tonal frames so a noisy room (-40 dBFS) never triggers on frame 0
    if (this.frameCount < 3 && !tonalResume) {
      const clampedDb = Math.max(-75, Math.min(-32, levelDb));
      this.noiseFloorDb = this.frameCount === 0 ? clampedDb : 0.5 * this.noiseFloorDb + 0.5 * clampedDb;
      this.isPlaying = false;
      this.silentFrames = 0;
    } else if (this.isPlaying) {
      if (levelDb < effectiveSilenceDb || (!tonalSustain && levelDb < effectiveResumeDb + 4)) {
        this.silentFrames++;
        if (this.silentFrames >= this.hangoverFrames) {
          this.isPlaying = false;
        }
      } else {
        this.silentFrames = 0;
      }
    } else {
      if (levelDb >= effectiveResumeDb && tonalResume) {
        this.isPlaying = true;
        this.silentFrames = 0;
      } else {
        const clampedDb = Math.max(-75, Math.min(-32, levelDb));
        this.noiseFloorDb =
          this.frameCount < 5 ? clampedDb : 0.94 * this.noiseFloorDb + 0.06 * clampedDb;
      }
    }

    // 4. Log-compressed 88-key pitch spectra with noise-floor subtraction
    const logPitch = this._logPitch;
    const fastLogPitch = this._fastLogPitch;
    const floor = this.noiseFloorPitch;
    // Scale relative to a gentle mix of frame mean + absolute floor so silence doesn't amplify noise
    const absFloor = 0.015;
    const scaleHi = 1 / (meanPitch + absFloor);
    const meanFast = totalFastEnergy / NUM_KEYS;
    const scaleFast = 1 / (meanFast + absFloor * 0.5);

    for (let k = 0; k < NUM_KEYS; k++) {
      const lp = Math.log1p(3.0 * rawPitch[k] * scaleHi);
      if (!this.isPlaying) {
        floor[k] = this.frameCount < 5 ? lp : 0.92 * floor[k] + 0.08 * lp;
      }
      logPitch[k] = Math.max(0, lp - 0.65 * floor[k]);

      const flp = Math.log1p(3.0 * fastRawPitch[k] * scaleFast);
      fastLogPitch[k] = Math.max(0, flp - 0.60 * floor[k]);
    }

    normalizeL2(logPitch, this._pitchProfile);

    // 5. Harmonic comb salience with sub-harmonic gating & overtone discounting
    computeHarmonicSalience(logPitch, this._rawSalience, this._salience);
    computeHarmonicSalience(fastLogPitch, this._fastRawSal, this._fastSalience);

    // Blend hi-res frequency precision with fast-window responsiveness:
    // - Below MIDI 65 (F4, <350Hz): use hi-res 4096->8192 FFT so adjacent semitones never smear
    // - At/above MIDI 65 (F4+): blend with fast 2048->4096 FFT for crisp 16th-note attack separation
    const sal = this._salience;
    const fastSal = this._fastSalience;
    let maxSal = 0;
    let maxBassSal = 0;
    let maxTrebleSal = 0;

    for (let k = 0; k < NUM_KEYS; k++) {
      const midi = MIDI_MIN + k;
      const blended = midi < 65 ? sal[k] : 0.45 * sal[k] + 0.55 * fastSal[k];
      sal[k] = blended;
      if (blended > maxSal) maxSal = blended;
      if (midi < BASS_SPLIT_MIDI) {
        if (blended > maxBassSal) maxBassSal = blended;
      } else {
        if (blended > maxTrebleSal) maxTrebleSal = blended;
      }
    }

    // Register-balanced relative pitch salience (0..1) so quiet left-hand notes aren't drowned by loud right-hand melody
    const salRel = this._salRel;
    const bassRef = Math.max(maxBassSal, maxSal * 0.42, 0.25);
    const trebleRef = Math.max(maxTrebleSal, maxSal * 0.42, 0.25);
    for (let k = 0; k < NUM_KEYS; k++) {
      const midi = MIDI_MIN + k;
      const ref = midi < BASS_SPLIT_MIDI ? bassRef : trebleRef;
      salRel[k] = this.isPlaying ? Math.min(1, sal[k] / ref) : 0;
    }

    // 6. Per-pitch onset / positive energy jump (distinguishes newly struck notes from sustaining notes!)
    const pitchOnset = this._pitchOnset;
    const pitchOnsetRel = this._pitchOnsetRel;
    const baseline = this.fastBaseline;
    const prev1 = this.prevFastSal;
    const prev2 = this.prev2FastSal;

    let maxPitchOnset = 0;
    let totalOnsetFlux = 0;
    let totalSal = 0;

    for (let k = 0; k < NUM_KEYS; k++) {
      // Use blended salience for onset (gives sharp bass pitch separation + fast attack)
      const cur = sal[k];
      totalSal += cur;

      // Positive jump above slow-adapting baseline AND above 1-2 frames ago.
      // Because cur/baseVal are log-compressed, a multiplicative linear energy jump is an additive log jump
      // (gentle proportional floor rejects tiny reverb ripples without masking loud re-attacks!).
      const baseVal = baseline[k];
      const jumpBase = cur - baseVal;
      const jumpShort = cur - Math.min(prev1[k], prev2[k]);
      const minJump = Math.max(0.06, 0.085 * baseVal);
      const onset = this.isPlaying && jumpBase >= minJump && jumpShort >= 0.045
        ? Math.min(jumpBase, jumpShort * 1.35)
        : 0;

      pitchOnset[k] = onset;
      totalOnsetFlux += onset;
      if (onset > maxPitchOnset) maxPitchOnset = onset;

      // Asymmetric baseline update:
      // - Rises moderately fast when a note holds (~0.24) so a held note stops looking like an onset within ~90ms
      // - Decays smoothly (~0.20) when energy falls so a re-strike of the same key stands out cleanly!
      if (!this.isPlaying) {
        baseline[k] *= 0.65;
      } else if (cur > baseline[k]) {
        baseline[k] = 0.72 * baseline[k] + 0.28 * cur;
      } else {
        baseline[k] = 0.78 * baseline[k] + 0.22 * cur;
      }

      prev2[k] = prev1[k];
      prev1[k] = cur;
    }

    const onsetFloorRef = Math.max(maxPitchOnset, 0.35);
    for (let k = 0; k < NUM_KEYS; k++) {
      pitchOnsetRel[k] = this.isPlaying && pitchOnset[k] > 0.07 ? Math.min(1, pitchOnset[k] / onsetFloorRef) : 0;
    }

    // Also compute log-pitch flux for backward-compatible onsetPitchProfile & overall onsetStrength
    const onsetPitch = this._onsetPitch;
    const prevLog = this.prevLogPitch;
    let rawFlux = 0;
    let totalLog = 0;
    for (let k = 0; k < NUM_KEYS; k++) {
      const diff = logPitch[k] - prevLog[k];
      const pos = diff > 0 ? diff : 0;
      onsetPitch[k] = pos;
      rawFlux += pos;
      totalLog += logPitch[k];
      prevLog[k] = logPitch[k];
    }
    normalizeL2(onsetPitch, this._onsetPitchNorm);

    const normFlux = totalSal > 1e-6 ? (totalOnsetFlux + 0.5 * rawFlux) / (totalSal * 0.45 + 1.0) : 0;
    let histMean = 0;
    for (let i = 0; i < this.fluxHistory.length; i++) histMean += this.fluxHistory[i];
    histMean /= this.fluxHistory.length;
    this.fluxHistory[this.fluxHistIdx] = normFlux;
    this.fluxHistIdx = (this.fluxHistIdx + 1) % this.fluxHistory.length;

    const onsetStrength = this.isPlaying
      ? Math.max(0, Math.min(1, (normFlux - histMean * 1.05) * 2.0 + Math.min(0.6, maxPitchOnset * 0.45)))
      : 0;

    // 7. Full, Bass, Treble, and Onset 12-bin chromas (backward-compatible)
    const fullChroma = this._fullChroma;
    const bassChroma = this._bassChroma;
    const trebleChroma = this._trebleChroma;
    const onsetChroma = this._onsetChroma;
    fullChroma.fill(0);
    bassChroma.fill(0);
    trebleChroma.fill(0);
    onsetChroma.fill(0);

    for (let k = 0; k < NUM_KEYS; k++) {
      const midi = MIDI_MIN + k;
      const pc = midi % 12;
      fullChroma[pc] += sal[k];
      onsetChroma[pc] += pitchOnset[k];
      if (midi < BASS_SPLIT_MIDI) {
        bassChroma[pc] += sal[k];
      } else {
        trebleChroma[pc] += sal[k];
      }
    }
    normalizeL2(fullChroma, fullChroma);
    normalizeL2(bassChroma, bassChroma);
    normalizeL2(trebleChroma, trebleChroma);
    normalizeL2(onsetChroma, onsetChroma);

    // 8. Top detected MIDI pitches (local maxima in harmonic salience)
    const detectedNotes = [];
    if (this.isPlaying && maxSal > 0.25) {
      const thresh = Math.max(0.30, maxSal * 0.42);
      const peaks = [];
      for (let k = 0; k < NUM_KEYS; k++) {
        const s = sal[k];
        if (s < thresh) continue;
        const left = k > 0 ? sal[k - 1] : 0;
        const right = k < NUM_KEYS - 1 ? sal[k + 1] : 0;
        if (s >= left && s >= right) {
          peaks.push({ midi: MIDI_MIN + k, score: s });
        }
      }
      peaks.sort((a, b) => b.score - a.score);
      for (let i = 0; i < peaks.length && detectedNotes.length < 6; i++) {
        detectedNotes.push(peaks[i].midi);
      }
      detectedNotes.sort((a, b) => a - b);
    }

    this.frameCount++;

    return {
      rms,
      level: this.smoothedLevel,
      levelDb: Math.max(-80, Math.min(0, levelDb)),
      isPlaying: this.isPlaying,
      onsetStrength,
      pitchProfile: this._pitchProfile,
      onsetPitchProfile: this._onsetPitchNorm,
      pitchSalience: this._salience,
      pitchSalRel: this._salRel,
      fastPitchSalience: this._fastSalience,
      pitchOnset: this._pitchOnset,
      pitchOnsetRel: this._pitchOnsetRel,
      pitchBaseline: this.fastBaseline,
      maxPitchOnset,
      maxPitchSalience: maxSal,
      fullChroma: this._fullChroma,
      bassChroma: this._bassChroma,
      trebleChroma: this._trebleChroma,
      onsetChroma: this._onsetChroma,
      detectedNotes,
    };
  }
}
