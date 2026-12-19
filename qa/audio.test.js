import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RATE, renderKey, hallImpulse } from '../src/piano-model.js';
import { DEFAULT_SCORE_ID } from '../src/score-catalog.js';

const energy = data => data.reduce((sum, x) => sum + x*x, 0);

test('Windy Hill boot score matches shelf', () => {
  assert.equal(DEFAULT_SCORE_ID, 'windy-hill');
  const path = DEFAULT_SCORE_ID + '.musicxml';
  assert.deepEqual(readFileSync('src/assets/' + path), readFileSync('public/scores/' + path));
});

test('all 88 keys have headroom and decay', () => {
  for (let m = 21; m <= 108; m++) {
    const x = renderKey(m);
    assert.ok(x.every(v => Math.abs(v) < 1), 'peak ' + m);
    const attack = energy(x.subarray(0, RATE / 10));
    assert.ok(attack > 1 && energy(x.subarray(-RATE / 10)) < attack * .01, 'decay ' + m);
  }
});

test('stereo reflections preserve attack and a diffuse tail', () => {
  for (const rate of [44100, 48000]) {
    const l = hallImpulse(rate, 0), r = hallImpulse(rate, 1);
    assert.equal(energy(l.slice(0, .018 * rate)), 0);
    assert.ok(energy(l.slice(rate)) > .001);
    assert.ok(Math.abs(l.reduce((sum, x, i) => sum + x*r[i], 0)) < .1);
    for (const x of [l,r]) assert.ok(energy(x) > 1 && energy(x) < 1.5);
  }
});
