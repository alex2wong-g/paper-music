// Pure-JS MusicXML parser (zero DOM dependency) producing the exact score shape
// used by src/music.js, so offline Node.js benchmarks and browser code share parity.

const STEPS = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

function decodeEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function getAttr(tagStr, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const m = re.exec(tagStr);
  return m ? decodeEntities(m[1] ?? m[2] ?? '') : null;
}

function getTagText(xml, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`);
  const m = re.exec(xml);
  return m ? decodeEntities(m[1].trim()) : null;
}

function getNum(xml, tagName, def = 0) {
  const txt = getTagText(xml, tagName);
  if (txt === null || txt === '') return def;
  const n = Number(txt);
  return Number.isFinite(n) ? n : def;
}

function noteVelocityFromAttrs(openTag) {
  const dynStr = getAttr(openTag, 'dynamics');
  const dynamics = dynStr !== null ? Number(dynStr) : NaN;
  return Number.isFinite(dynamics) ? Math.max(0, Math.min(1, (dynamics * 0.9) / 127)) : 0.7;
}

function extractTopLevelElements(body, tagNames) {
  const set = new Set(tagNames);
  const results = [];
  const re = /<(\/?)([A-Za-z0-9_:-]+)([^>]*?)(\/?)>/g;
  let depth = 0;
  let active = null;
  let m;
  while ((m = re.exec(body)) !== null) {
    const isClose = m[1] === '/';
    const name = m[2];
    const attrs = m[3];
    const isSelfClosing = m[4] === '/';

    if (depth === 0 && !isClose && set.has(name)) {
      if (isSelfClosing) {
        results.push({ tag: name, openTag: m[0], attrs, inner: '' });
      } else {
        active = { tag: name, openTag: m[0], attrs, contentStart: re.lastIndex };
        depth = 1;
      }
      continue;
    }

    if (active) {
      if (isSelfClosing) continue;
      if (isClose) {
        depth--;
        if (depth === 0) {
          results.push({
            tag: active.tag,
            openTag: active.openTag,
            attrs: active.attrs,
            inner: body.slice(active.contentStart, m.index),
          });
          active = null;
        }
      } else {
        depth++;
      }
    }
  }
  return results;
}

function expandMeasureList(rawMeasures) {
  const endingAt = [];
  const stateAttrs = new Map();
  const prepared = [];
  let ending = [];

  for (let sourceIndex = 0; sourceIndex < rawMeasures.length; sourceIndex++) {
    const m = rawMeasures[sourceIndex];
    if (/<repeat\b[^>]*direction\s*=\s*["']forward["']/.test(m.inner)) {
      ending = [];
    }
    const endingStart = /<ending\b[^>]*type\s*=\s*["']start["'][^>]*>/.exec(m.inner);
    if (endingStart) {
      const numAttr = getAttr(endingStart[0], 'number') || '';
      ending = numAttr.split(/[, ]+/).map(Number).filter(Number.isFinite);
    }
    endingAt.push([...ending]);

    const attrElems = extractTopLevelElements(m.inner, ['attributes']);
    for (const a of attrElems) {
      const children = extractTopLevelElements(a.inner, [
        'divisions',
        'key',
        'time',
        'staves',
        'clef',
        'transpose',
      ]);
      for (const c of children) {
        const key = c.tag === 'clef' ? `clef:${getAttr(c.openTag, 'number') || '1'}` : c.tag;
        stateAttrs.set(key, `${c.openTag}${c.inner}</${c.tag}>`);
      }
    }

    const withoutAttrs = m.inner.replace(/<attributes\b[^>]*>[\s\S]*?<\/attributes>/g, '');
    const mergedAttrs = `<attributes>${[...stateAttrs.values()].join('')}</attributes>`;
    prepared.push({
      sourceIndex,
      number: getAttr(m.openTag, 'number') || String(sourceIndex + 1),
      implicit: getAttr(m.openTag, 'implicit') === 'yes',
      inner: mergedAttrs + withoutAttrs,
      rawInner: m.inner,
    });

    if (/<ending\b[^>]*type\s*=\s*["'](?:stop|discontinue)["']/.test(m.inner)) {
      ending = [];
    }
  }

  let i = 0;
  let repeatStart = 0;
  let pass = 1;
  let steps = 0;
  const passes = new Map();
  const expanded = [];

  while (i < rawMeasures.length && steps++ < 10000) {
    const raw = rawMeasures[i].inner;
    if (/<repeat\b[^>]*direction\s*=\s*["']forward["']/.test(raw)) {
      if (repeatStart !== i) pass = 1;
      repeatStart = i;
    }
    if (!endingAt[i].length || endingAt[i].includes(pass)) {
      expanded.push(prepared[i]);
    }
    const backward = /<repeat\b[^>]*direction\s*=\s*["']backward["'][^>]*>/.exec(raw);
    if (backward) {
      const count = passes.get(i) || 1;
      const timesAttr = Number(getAttr(backward[0], 'times'));
      const total = Math.min(8, Math.max(2, Number.isFinite(timesAttr) && timesAttr > 0 ? timesAttr : 2));
      if (count < total) {
        passes.set(i, count + 1);
        pass = count + 1;
        i = repeatStart;
        continue;
      }
      passes.delete(i);
      pass = count;
      repeatStart = i + 1;
    }
    i++;
  }

  return expanded;
}

export function parseMusicXMLScore(xml, name = 'Untitled') {
  if (typeof xml !== 'string' || !xml.includes('<score-partwise')) {
    throw new Error('Expected score-partwise MusicXML string.');
  }

  const parts = extractTopLevelElements(
    xml.replace(/^[\s\S]*?<score-partwise\b[^>]*>/, '').replace(/<\/score-partwise>[\s\S]*$/, ''),
    ['part']
  );

  const occurrences = [];
  const notes = [];
  const tempos = [{ beat: 0, bpm: 120 }];

  for (let partIndex = 0; partIndex < parts.length; partIndex++) {
    const rawMeasures = extractTopLevelElements(parts[partIndex].inner, ['measure']);
    const measures = expandMeasureList(rawMeasures);

    let cursor = 0;
    let div = 1;
    let beats = 4;
    let beatType = 4;
    let transpose = 0;
    const clefs = new Map([
      [1, 'G'],
      [2, 'F'],
    ]);
    const ties = new Map();

    for (const measure of measures) {
      const start = cursor;
      let end = start;
      let lastStart = start;

      const elements = extractTopLevelElements(measure.inner, [
        'attributes',
        'direction',
        'backup',
        'forward',
        'note',
      ]);

      for (const el of elements) {
        if (el.tag === 'attributes') {
          div = getNum(el.inner, 'divisions', div) || div;
          const timeBlock = getTagText(el.inner, 'time');
          if (timeBlock) {
            beats = getNum(timeBlock, 'beats', beats);
            beatType = getNum(timeBlock, 'beat-type', beatType);
          }
          const clefElems = extractTopLevelElements(el.inner, ['clef']);
          for (const clef of clefElems) {
            const num = Number(getAttr(clef.openTag, 'number') || 1);
            const sign = getTagText(clef.inner, 'sign');
            if (sign) clefs.set(num, sign);
          }
          const transposeBlock = getTagText(el.inner, 'transpose');
          if (transposeBlock) {
            transpose =
              getNum(transposeBlock, 'chromatic', 0) + 12 * getNum(transposeBlock, 'octave-change', 0);
          }
        } else if (el.tag === 'direction') {
          let bpm = 0;
          const soundMatch = /<sound\b[^>]*tempo\s*=\s*["']([^"']+)["']/.exec(el.inner);
          if (soundMatch) bpm = Number(soundMatch[1]) || 0;
          if (!bpm) {
            const metro = getTagText(el.inner, 'metronome');
            if (metro) {
              const unitMap = { whole: 4, half: 2, quarter: 1, eighth: 0.5, '16th': 0.25 };
              const unit = unitMap[getTagText(metro, 'beat-unit')] || 1;
              const dot = /<beat-unit-dot\b/.test(metro) ? 1.5 : 1;
              bpm = getNum(metro, 'per-minute', 120) * unit * dot;
            }
          }
          if (bpm > 0) {
            tempos.push({ beat: cursor + getNum(el.inner, 'offset', 0) / div, bpm });
          }
        } else if (el.tag === 'backup') {
          cursor -= getNum(el.inner, 'duration', 0) / div;
        } else if (el.tag === 'forward') {
          cursor += getNum(el.inner, 'duration', 0) / div;
          end = Math.max(end, cursor);
        } else if (el.tag === 'note') {
          const duration = getNum(el.inner, 'duration', 0) / div;
          const isChord = /<chord\b/.test(el.inner);
          const onset = isChord ? lastStart : cursor;
          if (!isChord) lastStart = cursor;

          const pitchBlock = getTagText(el.inner, 'pitch');
          if (pitchBlock && duration > 0) {
            const step = getTagText(pitchBlock, 'step');
            const octave = getNum(pitchBlock, 'octave', 4);
            const alter = getNum(pitchBlock, 'alter', 0);
            if (step && STEPS[step] !== undefined) {
              const midi = (octave + 1) * 12 + STEPS[step] + alter + transpose;
              const voice = getNum(el.inner, 'voice', 1);
              const staff = getNum(el.inner, 'staff', 1);
              const key = `${voice}:${midi}`;
              const tieTypes = [...el.inner.matchAll(/<tie\b[^>]*type\s*=\s*["']([^"']+)["']/g)].map(
                (t) => t[1]
              );
              if (tieTypes.includes('stop') && ties.has(key)) {
                const n = ties.get(key);
                n.duration = Math.max(n.duration, onset + duration - n.time);
                if (!tieTypes.includes('start')) ties.delete(key);
              } else {
                const fingerings = [
                  ...el.inner.matchAll(/<fingering\b[^>]*>([\s\S]*?)<\/fingering>/g),
                ].map((f) => decodeEntities(f[1].trim()));
                const n = {
                  midi,
                  time: onset,
                  duration,
                  velocity: noteVelocityFromAttrs(el.openTag),
                  hand: staff > 1 || clefs.get(staff) === 'F' ? 'left' : 'right',
                  fingering: fingerings.join('–'),
                };
                notes.push(n);
                if (tieTypes.includes('start')) ties.set(key, n);
              }
            }
          }
          if (!isChord) cursor += duration;
          end = Math.max(end, cursor);
        }
      }

      cursor =
        end > start
          ? end
          : start + (measure.implicit ? 0 : (beats * 4) / beatType);

      if (partIndex === 0) {
        occurrences.push({
          sourceIndex: measure.sourceIndex,
          number: measure.number || String(occurrences.length + 1),
          startBeat: start,
          endBeat: cursor,
          beatType,
        });
      }
    }
  }

  tempos.sort((a, b) => a.beat - b.beat);
  const unique = [];
  for (const t of tempos) {
    if (unique.length && unique[unique.length - 1].beat === t.beat) {
      unique[unique.length - 1] = t;
    } else {
      unique.push(t);
    }
  }

  const seconds = (b) => {
    let t = 0;
    for (let i = 0; i < unique.length; i++) {
      const p = unique[i];
      const next = unique[i + 1]?.beat ?? Infinity;
      if (b <= p.beat) break;
      t += ((Math.min(b, next) - p.beat) * 60) / p.bpm;
      if (b <= next) break;
    }
    return t;
  };

  const finalNotes = notes
    .map((n) => ({
      ...n,
      time: seconds(n.time),
      duration: seconds(n.time + n.duration) - seconds(n.time),
    }))
    .filter((n) => Number.isFinite(n.time) && n.midi >= 21 && n.midi <= 108 && n.duration > 0)
    .sort((a, b) => a.time - b.time);

  const duration = finalNotes.reduce((acc, n) => Math.max(acc, n.time + n.duration), 0) + 0.8;
  const title =
    getTagText(xml, 'work-title') ||
    getTagText(xml, 'movement-title') ||
    name.replace(/\.[^.]+$/, '');
  const composerMatch = /<creator\b[^>]*type\s*=\s*["']composer["'][^>]*>([\s\S]*?)<\/creator>/.exec(
    xml
  );
  const composer = composerMatch ? decodeEntities(composerMatch[1].trim()) : 'MusicXML Score';

  return {
    kind: 'musicxml',
    notationXML: xml,
    hasFingerings: /<fingering\b/.test(xml),
    tempoMap: unique.map((t) => ({ ...t, time: seconds(t.beat) })),
    measures: occurrences.map((m) => ({
      ...m,
      startTime: seconds(m.startBeat),
      endTime: seconds(m.endBeat),
    })),
    title,
    composer,
    bpm: unique[0]?.bpm || 120,
    notes: finalNotes,
    duration,
  };
}
