// Public entry point for the real-time live piano score-following engine.

import { AudioFeatureExtractor, Radix2FFT, MIDI_MIN, MIDI_MAX, NUM_KEYS, midiToFreq } from './audio-features.js';
import { ScoreTracker, buildScoreModel } from './hmm-tracker.js';
import { MicListener, classifyMicError } from './mic-listener.js';
import { parseMusicXMLScore } from './xml-parser.js';

export {
  AudioFeatureExtractor,
  Radix2FFT,
  MIDI_MIN,
  MIDI_MAX,
  NUM_KEYS,
  midiToFreq,
  ScoreTracker,
  buildScoreModel,
  MicListener,
  classifyMicError,
  parseMusicXMLScore,
};

export class LiveScoreFollower {
  constructor(options = {}) {
    this.options = options;
    this.fftSize = options.fftSize || 4096;
    this.hopSize = options.hopSize || 1024;
    this.minEmitIntervalMs = options.minEmitIntervalMs ?? 33; // ~30 Hz UI updates

    this._updateListeners = new Set();
    this._errorListeners = new Set();
    if (typeof options.onUpdate === 'function') this._updateListeners.add(options.onUpdate);
    if (typeof options.onError === 'function') this._errorListeners.add(options.onError);

    this.tracker = new ScoreTracker(options.score || null, {
      fftSize: this.fftSize,
      sampleRate: options.sampleRate || 44100,
      silenceThresholdDb: options.silenceThresholdDb,
      resumeThresholdDb: options.resumeThresholdDb,
      beatFocusSpan: options.beatFocusSpan,
      chordWindowSec: options.chordWindowSec,
    });

    this.mic = new MicListener({
      fftSize: this.fftSize,
      hopSize: this.hopSize,
      onFrame: (frame, sr, ts) => this._handleFrame(frame, sr, ts),
      onError: (err) => this._handleError(err),
    });

    this.isListening = false;
    this.lastError = null;
    this._lastEmitMs = 0;
    this._lastEmittedMeasure = -1;
    this._lastEmittedBeatStart = -1;
    this._lastEmittedEvent = -2;
    this._lastEmittedState = 'idle';
  }

  onUpdate(callback) {
    if (typeof callback === 'function') this._updateListeners.add(callback);
    return () => this._updateListeners.delete(callback);
  }

  offUpdate(callback) {
    this._updateListeners.delete(callback);
  }

  onError(callback) {
    if (typeof callback === 'function') this._errorListeners.add(callback);
    return () => this._errorListeners.delete(callback);
  }

  setScore(score) {
    this.tracker.setScore(score);
    this.lastError = null;
    this._emit(true);
  }

  async start(sourceOptions = {}) {
    if (this.isListening) return this.getState();
    this.lastError = null;
    try {
      await this.mic.start(sourceOptions);
      this.isListening = true;
      this._emit(true);
      return this.getState();
    } catch (err) {
      this.isListening = false;
      this.lastError = err?.code ? { code: err.code, message: err.message } : classifyMicError(err);
      this._emit(true);
      throw err;
    }
  }

  stop() {
    this.mic.stop();
    this.isListening = false;
    this._emit(true);
  }

  reset() {
    this.tracker.reset();
    this.lastError = null;
    this._emit(true);
  }

  seekToMeasure(measureNumberOrIndex, options = {}) {
    this.tracker.seekToMeasure(measureNumberOrIndex, options);
    this._emit(true);
    return this.getState();
  }

  seekToSourceMeasure(sourceIndex) {
    this.tracker.seekToSourceMeasure(sourceIndex);
    this._emit(true);
    return this.getState();
  }

  /**
   * Feed a PCM frame directly (useful for offline/headless tests without a live mic).
   */
  feedPCM(samples, sampleRate = 44100, timestampSec = null) {
    this.tracker.processFrame(samples, sampleRate, timestampSec);
    this._emit(true);
    return this.getState();
  }

  getState() {
    const tState = this.tracker.getState();
    let state;
    if (this.lastError) {
      state = 'error';
    } else if (!this.isListening) {
      state = 'idle';
    } else {
      state = tState.state === 'idle' ? 'listening' : tState.state;
    }

    return {
      ...tState,
      isListening: this.isListening,
      state,
      error: this.lastError,
    };
  }

  _handleFrame(frame, sampleRate, timestampSec) {
    this.tracker.processFrame(frame, sampleRate, timestampSec);
    this._emit(false);
  }

  _handleError(err) {
    this.isListening = false;
    this.lastError = err;
    for (const cb of this._errorListeners) {
      try {
        cb(err);
      } catch {
        // isolate listener errors
      }
    }
    this._emit(true);
  }

  _emit(force) {
    const snap = this.getState();
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const importantChange =
      force ||
      snap.measureIndex !== this._lastEmittedMeasure ||
      snap.activeBeatStart !== this._lastEmittedBeatStart ||
      snap.eventIndex !== this._lastEmittedEvent ||
      snap.state !== this._lastEmittedState;

    if (!importantChange && now - this._lastEmitMs < this.minEmitIntervalMs) {
      return;
    }

    this._lastEmitMs = now;
    this._lastEmittedMeasure = snap.measureIndex;
    this._lastEmittedBeatStart = snap.activeBeatStart;
    this._lastEmittedEvent = snap.eventIndex;
    this._lastEmittedState = snap.state;

    for (const cb of this._updateListeners) {
      try {
        cb(snap);
      } catch {
        // isolate listener errors
      }
    }
  }

  destroy() {
    this.stop();
    this._updateListeners.clear();
    this._errorListeners.clear();
  }
}

export function createScoreFollower(options = {}) {
  return new LiveScoreFollower(options);
}
