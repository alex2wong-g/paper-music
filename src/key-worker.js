import { renderKey } from './piano-model.js';

self.onmessage = ({data: keys}) => {
  for (const midi of keys) {
    const pcm = renderKey(midi);
    self.postMessage({midi, pcm, done: midi === keys.at(-1)}, [pcm.buffer]);
  }
};
