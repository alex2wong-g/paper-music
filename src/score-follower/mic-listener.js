// Web Audio microphone / stream capture for live piano score following.
// Explicitly disables echoCancellation, noiseSuppression, and autoGainControl
// so acoustic piano harmonics and sustain are preserved cleanly.

const WORKLET_CODE = `
class PianoPcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.hopSize = (options.processorOptions && options.processorOptions.hopSize) || 1024;
    this.buffer = new Float32Array(this.hopSize);
    this.offset = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length) return true;
    const ch0 = input[0];
    if (!ch0) return true;
    const ch1 = input.length > 1 ? input[1] : null;
    for (let i = 0; i < ch0.length; i++) {
      this.buffer[this.offset++] = ch1 ? 0.5 * (ch0[i] + ch1[i]) : ch0[i];
      if (this.offset >= this.hopSize) {
        const out = this.buffer;
        this.port.postMessage(out, [out.buffer]);
        this.buffer = new Float32Array(this.hopSize);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('piano-pcm-processor', PianoPcmProcessor);
`;

export function classifyMicError(err) {
  const name = err?.name || '';
  const msg = err?.message || String(err || 'Microphone error');
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return { code: 'mic-denied', message: msg };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return { code: 'mic-not-found', message: msg };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return { code: 'mic-busy', message: msg };
  }
  if (err?.code === 'mic-unsupported') {
    return { code: 'mic-unsupported', message: msg };
  }
  return { code: 'mic-error', message: msg };
}

export class MicListener {
  constructor(options = {}) {
    this.fftSize = options.fftSize || 4096;
    this.hopSize = options.hopSize || 1024;
    this.onFrame = options.onFrame || null;
    this.onError = options.onError || null;

    this.audioContext = null;
    this._ownsContext = false;
    this.stream = null;
    this._ownsStream = false;
    this.sourceNode = null;
    this._ownsSource = false;
    this.processorNode = null;
    this.muteGain = null;
    this.isListening = false;
    this.sampleRate = 44100;

    // Ring buffer holding the most recent fftSize samples
    this._ring = new Float32Array(this.fftSize);
    this._frameOut = new Float32Array(this.fftSize);
    this._ringPos = 0;
    this._samplesSeen = 0;
  }

  _pushChunk(chunk) {
    if (!this.isListening) return;
    const len = chunk.length;
    const fftSize = this.fftSize;
    const ring = this._ring;

    if (len >= fftSize) {
      ring.set(chunk.subarray(len - fftSize), 0);
      this._ringPos = 0;
    } else {
      const firstPart = Math.min(len, fftSize - this._ringPos);
      ring.set(chunk.subarray(0, firstPart), this._ringPos);
      if (firstPart < len) {
        ring.set(chunk.subarray(firstPart), 0);
      }
      this._ringPos = (this._ringPos + len) % fftSize;
    }

    this._samplesSeen += len;

    // Linearize ring buffer into chronological _frameOut
    const tailLen = fftSize - this._ringPos;
    this._frameOut.set(ring.subarray(this._ringPos), 0);
    if (this._ringPos > 0) {
      this._frameOut.set(ring.subarray(0, this._ringPos), tailLen);
    }

    const timestampSec = this.audioContext
      ? this.audioContext.currentTime
      : this._samplesSeen / this.sampleRate;

    if (this.onFrame) {
      this.onFrame(this._frameOut, this.sampleRate, timestampSec);
    }
  }

  async start({ stream = null, audioContext = null, sourceNode = null } = {}) {
    if (this.isListening) return;

    this._ring.fill(0);
    this._ringPos = 0;
    this._samplesSeen = 0;

    try {
      const AudioCtx =
        typeof window !== 'undefined'
          ? window.AudioContext || window.webkitAudioContext
          : globalThis.AudioContext;

      if (!audioContext && !AudioCtx) {
        const err = new Error('Web Audio API is not available in this environment.');
        err.code = 'mic-unsupported';
        throw err;
      }

      if (sourceNode) {
        this.audioContext = audioContext || sourceNode.context;
        this._ownsContext = false;
        this.sourceNode = sourceNode;
        this._ownsSource = false;
      } else {
        if (stream) {
          this.stream = stream;
          this._ownsStream = false;
        } else {
          if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
            const err = new Error('Microphone access (getUserMedia) is unavailable.');
            err.code = 'mic-unsupported';
            throw err;
          }
          // Raw audio constraints: critical for preserving piano acoustics & sustain!
          this.stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
              channelCount: { ideal: 1 },
            },
            video: false,
          });
          this._ownsStream = true;
        }

        if (audioContext) {
          this.audioContext = audioContext;
          this._ownsContext = false;
        } else {
          this.audioContext = new AudioCtx({ latencyHint: 'interactive' });
          this._ownsContext = true;
        }

        this.sourceNode = this.audioContext.createMediaStreamSource(this.stream);
        this._ownsSource = true;
      }

      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
      }
      this.sampleRate = this.audioContext.sampleRate || 44100;

      // Silent sink so ScriptProcessor / AudioWorklet runs without ever routing mic to speakers
      this.muteGain = this.audioContext.createGain();
      this.muteGain.gain.value = 0;
      this.muteGain.connect(this.audioContext.destination);

      let workletAttached = false;
      if (
        this.audioContext.audioWorklet &&
        typeof AudioWorkletNode !== 'undefined' &&
        typeof Blob !== 'undefined' &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function'
      ) {
        const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        try {
          await this.audioContext.audioWorklet.addModule(url);
          const node = new AudioWorkletNode(this.audioContext, 'piano-pcm-processor', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1,
            processorOptions: { hopSize: this.hopSize },
          });
          node.port.onmessage = (e) => {
            if (e.data instanceof Float32Array) {
              this._pushChunk(e.data);
            }
          };
          this.sourceNode.connect(node);
          node.connect(this.muteGain);
          this.processorNode = node;
          workletAttached = true;
        } catch {
          workletAttached = false;
        } finally {
          URL.revokeObjectURL(url);
        }
      }

      if (!workletAttached) {
        const bufSize = Math.max(1024, Math.min(4096, this.hopSize));
        const sp = this.audioContext.createScriptProcessor(bufSize, 1, 1);
        sp.onaudioprocess = (event) => {
          const input = event.inputBuffer.getChannelData(0);
          this._pushChunk(input);
        };
        this.sourceNode.connect(sp);
        sp.connect(this.muteGain);
        this.processorNode = sp;
      }

      this.isListening = true;
    } catch (err) {
      this.stop();
      const classified = classifyMicError(err);
      if (this.onError) this.onError(classified);
      const wrapped = new Error(classified.message);
      wrapped.code = classified.code;
      throw wrapped;
    }
  }

  stop() {
    this.isListening = false;
    try {
      if (this.processorNode) {
        if (this.processorNode.port) this.processorNode.port.onmessage = null;
        if ('onaudioprocess' in this.processorNode) this.processorNode.onaudioprocess = null;
        this.processorNode.disconnect();
      }
    } catch {
      // ignore disconnect errors during teardown
    }
    this.processorNode = null;

    try {
      if (this.sourceNode && this._ownsSource) {
        this.sourceNode.disconnect();
      }
    } catch {
      // ignore
    }
    this.sourceNode = null;
    this._ownsSource = false;

    try {
      if (this.muteGain) this.muteGain.disconnect();
    } catch {
      // ignore
    }
    this.muteGain = null;

    if (this.stream && this._ownsStream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
    this.stream = null;
    this._ownsStream = false;

    if (this.audioContext && this._ownsContext) {
      try {
        this.audioContext.close();
      } catch {
        // ignore
      }
    }
    this.audioContext = null;
    this._ownsContext = false;
  }
}
