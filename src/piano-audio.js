import { RATE, clamp, renderKey, hallImpulse } from './piano-model.js';

export class PianoAudio {
  sampled = false;
  samples = new Map();

  async loadGrand() {
    // Converted from https://paper-music.netlify.app/piano/manifest.json
    const base = import.meta.env.BASE_URL + 'grand/';
    const read = async name => {
      const response = await fetch(base + name, {signal:AbortSignal.timeout(30000)});
      if (!response.ok) throw Error(name);
      return response;
    };
    const tuning = await (await read('tune.json')).json();
    const pending = Array.from({length:88}, (_,i)=>21+i).filter(m=>!this.samples.has(m));
    const worker = async () => {
      while (pending.length) {
        const midi = pending.shift();
        if (!Number.isFinite(tuning[midi])) throw Error('Missing tuning');
        const bytes = await (await read(midi + '.flac')).arrayBuffer();
        const buffer = await this.ctx.decodeAudioData(bytes);
        this.samples.set(midi, {buffer, cents:100*(midi-tuning[midi])});
      }
    };
    const results = await Promise.allSettled(Array.from({length:5}, worker));
    const failure = results.find(r=>r.status==='rejected');
    if (failure) throw failure.reason;
  }

  voices = new Map();
  keys = new Map();

  // Prepare chords off the UI thread in playback order. A key requested
  // before the worker is ready can still play immediately on demand.
  prepare(notes) {
    this.worker?.terminate();
    const pending = [...new Set(notes.map(n => n.midi))].filter(m => !this.keys.has(m));
    if (!pending.length || typeof Worker === 'undefined') return;
    let worker;
    try {
      worker = this.worker = new Worker(new URL('./key-worker.js', import.meta.url), {type:'module'});
    } catch {
      return; // Worker blocked by the host. Render on demand.
    }
    worker.onmessage = ({data}) => {
      if (!this.keys.has(data.midi)) this.keys.set(data.midi, data.pcm);
      if (data.done) worker.terminate();
    };
    worker.postMessage(pending);
  }

  async init() {
    if (!this.ctx) {
      const ctx = this.ctx = new AudioContext();
      this.master = ctx.createGain();
      this.master.gain.value = .65;
      this.master.connect(ctx.destination);
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -12;
      compressor.knee.value = 9;
      compressor.ratio.value = 5;
      compressor.attack.value = .004;
      compressor.release.value = .25;
      compressor.connect(this.master);
      this.input = ctx.createGain();
      this.input.connect(compressor);
      const ir = ctx.createBuffer(2, Math.ceil(ctx.sampleRate * 2.85), ctx.sampleRate);
      for (let ch = 0; ch < 2; ch++) ir.copyToChannel(hallImpulse(ctx.sampleRate, ch), ch);
      const bass = ctx.createBiquadFilter();
      bass.type = 'highpass';
      bass.frequency.value = 155;
      const air = ctx.createBiquadFilter();
      air.frequency.value = 4700;
      this.input.connect(bass).connect(air);
      this.compressor = compressor;
      this.send = air;
      this.impulse = ir;
    }
    await this.ctx.resume();
  }

  setVolume(v) {
    if (this.master) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, .015);
  }

  note(midi, duration, velocity = .65, delay = 0) {
    const ctx = this.ctx;
    if (!ctx || velocity <= 0) return;
    if (!this.room) {
      this.room = ctx.createConvolver();
      this.room.normalize = false;
      this.room.buffer = this.impulse;
      this.wet = ctx.createGain();
      this.wet.gain.value = .43;
      this.send.connect(this.room).connect(this.wet).connect(this.compressor);
    }
    const sample = this.sampled && this.samples.get(midi);
    const pcm = sample ? sample.buffer : this.keys.get(midi) ?? renderKey(midi);
    if (pcm instanceof Float32Array) {
      const buffer = ctx.createBuffer(1, pcm.length, RATE);
      buffer.copyToChannel(pcm, 0);
      this.keys.set(midi, buffer);
    }
    const source = ctx.createBufferSource();
    source.buffer = sample ? sample.buffer : this.keys.get(midi);
    if (sample) source.detune.value = sample.cents;
    const at = ctx.currentTime + delay;
    const tone = ctx.createBiquadFilter();
    tone.Q.value = -3;
    const brightness = clamp((midi - 60) / 24, 0, 1);
    tone.frequency.setValueAtTime(Math.min(10500, 1500 + velocity ** 2 * 9100 + brightness * 3400), at);
    tone.frequency.setTargetAtTime(1100 + midi ** 2 * .48, at + .025, .14);
    const pan = ctx.createStereoPanner();
    pan.pan.value = clamp((midi - 62) / 95, -.37, .37);
    const amp = ctx.createGain();
    const lift = at + Math.max(.065, duration);
    const release = midi >= 89 ? .38 : .105 + (89 - midi) * .0016;
    amp.gain.value = velocity ** 1.35 * (sample ? .52 : .98);
    amp.gain.setTargetAtTime(0, lift, release);
    if (sample) source.connect(amp);
    else source.connect(tone).connect(amp);
    amp.connect(pan).connect(this.input);
    this.voices.set(source, {gain:amp.gain, at});
    source.onended = () => {
      pan.disconnect();
      this.voices.delete(source);
    };
    source.start(at);
    source.stop(lift + release * 7);
  }

  stop() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const fade = gain => {
      const current = gain.value;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(current, now);
      gain.setTargetAtTime(0, now, .003);
    };
    for (const [source, {gain, at}] of this.voices) {
      if (at > now) { source.stop(); continue; }
      fade(gain);
      source.stop(now + .025);
    }
    this.voices.clear();
    // Fade the old hall independently so a seek can start in a clean room.
    if (this.room) {
      const {room, wet} = this;
      this.send.disconnect(room);
      fade(wet.gain);
      setTimeout(() => { room.disconnect(); wet.disconnect(); }, 50);
      this.room = null;
    }
  }
}
