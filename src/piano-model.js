// Render once per key. A fixed rate keeps the cache below 65 MiB for 88 keys.
export const RATE = 24000;
export const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function noise(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2147483648 - 1;
  };
}

export function renderKey(midi) {
  const hz = 440 * 2 ** ((midi - 69) / 12);
  const decay = clamp(1.32 * (260 / hz) ** .52, .22, 2.5);
  const data = new Float32Array(Math.ceil(RATE * Math.min(8, 7 * decay)));
  const stiffness = .00012 + .000035 * (hz / 440) ** 1.65 + .00014 * (65 / hz) ** 2;
  const random = noise(midi);
  // Stiff strings stretch upper partials. Split unisons beat slowly after the attack.
  // The treble sustains a clear fundamental after a short, bright attack.
  const treble = clamp((midi - 62) / 17, 0, 1);
  const bass = clamp((60 - midi) / 12, 0, 1);
  const spread = hz * (.00061 - .00019 * treble) + .13;
  const strings = midi < 31 ? [0] : midi < 44 ? [-.5, .5] : [0, -.82, 1];
  for (let k = 1; k <= 22; k++) {
    const f = hz * k * Math.sqrt(1 + stiffness * (k*k - 1));
    if (f > 10000) break;
    const strike = Math.sin(Math.PI * k / 8.3);
    const body = Math.min(1, (f / 135) ** .85);
    // Emphasize soundboard harmonics below middle C without boosting sub-bass.
    const resonance = k === 2 ? 1.22 - .46 * bass :
      k === 3 ? .8 + .49 * bass : k === 4 ? 1 + .82 * bass : 1;
    const weight = k === 1 ? 1.12 + .68 * treble :
      resonance * (1 - .83 * treble) * (1 + .06 * random());
    const level = .46 * strike * body * weight / (k ** 1.42 * strings.length);
    const tau = decay / (1 + .22 * (k - 1) + .00017 * (f - hz));
    // A brief hammer transient dies away before the sustained unisons dominate.
    if (k > 1 && treble > 0) {
      const life = RATE * .013;
      const angle = 2 * Math.PI * f / RATE;
      const peak = .12 * treble * strike / Math.sqrt(k);
      for (let i = 0; i < 6 * life; i++)
        data[i] += peak * Math.sin(angle * i) * Math.exp(-i / life);
    }
    for (const offset of strings) {
      // Damped sinusoid recurrence, with a faster initial decay on the center string.
      const life = offset === 0 && strings.length > 1 ? tau * .52 : tau;
      const radius = Math.exp(-1 / (RATE * life));
      const angle = 2 * Math.PI * (f + offset * spread * k) / RATE;
      const a = 2 * radius * Math.cos(angle), b = radius * radius;
      let prev = 0, y = level * Math.sin(angle);
      const end = Math.min(data.length, Math.ceil(7 * life * RATE));
      for (let i = 0; i < end; i++) {
        data[i] += y;
        const next = a * y - b * prev;
        prev = y;
        y = next;
      }
    }
  }
  let felt = 0;
  for (let i = 0; i < data.length; i++) {
    if (i < RATE * .07) {
      felt += .26 * (random() - felt);
      data[i] += .054 * felt * Math.exp(-i / (RATE * .011));
    }
    data[i] *= Math.min(1, i / (65 - 34 * treble), (data.length - i) / 2400);
  }
  return data;
}

export function hallImpulse(rate, channel) {
  const ir = new Float32Array(Math.ceil(rate * 2.85));
  const random = noise(789 + channel);
  // Leave the hammer transient clear, then scatter reflections across the room.
  const taps = channel ? [23, 34, 42, 59, 71] : [19, 29, 47, 53, 78];
  taps.forEach((ms, i) => { ir[Math.round(rate * ms / 1000)] = .37 * (-.83) ** i; });
  let energy = 0;
  const start = Math.ceil(rate * .085);
  for (let i = start; i < ir.length; i++) {
    const t = (i - start) / rate;
    ir[i] = random() * Math.exp(-6.91 * t / 2.65);
    energy += ir[i] ** 2;
  }
  for (let i = start; i < ir.length; i++) ir[i] /= Math.sqrt(energy);
  return ir;
}
