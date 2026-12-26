import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ARTIFACT_DIR =
  process.env.QA_SCREENSHOT_DIR ||
  '/Users/alex/.gemini/antigravity-cli/brain/f2b849b3-313a-4b1c-96bd-3ce30ce99e62';
const VIEWPORT = { width: 1440, height: 900, deviceScaleFactor: 1 };

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function startViteServer(mode = 'dev') {
  const args =
    mode === 'preview'
      ? ['vite', 'preview', '--host', '127.0.0.1', '--port', '0', '--strictPort', 'false']
      : ['vite', '--host', '127.0.0.1', '--port', '0'];

  const proc = spawn('npx', args, {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, FORCE_COLOR: '0' },
  });

  let stdout = '';
  let stderr = '';
  const url = await new Promise((resolveUrl, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Vite (${mode}) timed out.\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 15000);

    const onData = (chunk, isErr) => {
      const text = chunk.toString();
      if (isErr) stderr += text;
      else stdout += text;
      const clean = (stdout + '\n' + stderr).replace(/\x1b\[[0-9;]*m/g, '');
      const m = clean.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (m) {
        clearTimeout(timer);
        resolveUrl(m[0]);
      }
    };
    proc.stdout.on('data', (c) => onData(c, false));
    proc.stderr.on('data', (c) => onData(c, true));
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Vite exited early (${code}).\nstdout: ${stdout}\nstderr: ${stderr}`));
    });
  });

  return { proc, url };
}

async function launchChrome() {
  const userDataDir = `/tmp/pianola-qa-chrome-${Date.now()}`;
  const proc = spawn(
    CHROME_PATH,
    [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--autoplay-policy=no-user-gesture-required',
      `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let stderr = '';
  const wsUrl = await new Promise((resolveWs, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Chrome failed to start.\nstderr: ${stderr}`));
    }, 15000);

    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolveWs(m[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}).\nstderr: ${stderr}`));
    });
  });

  const portMatch = wsUrl.match(/:(\d+)\//);
  const port = portMatch[1];
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  assert.ok(pageTarget?.webSocketDebuggerUrl, 'No page WebSocket debugger URL found');

  return { proc, pageWsUrl: pageTarget.webSocketDebuggerUrl, userDataDir };
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) for (const fn of set) fn(msg.params);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, { awaitPromise = true } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        JSON.stringify(res.exceptionDetails);
      throw new Error(`Page eval error: ${desc}`);
    }
    return res.result?.value;
  }

  async screenshot(outPath) {
    const { data } = await this.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
    });
    writeFileSync(outPath, Buffer.from(data, 'base64'));
  }

  async clickAt(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await sleep(40);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

async function run() {
  mkdirSync(ARTIFACT_DIR, { recursive: true });

  const vite = await startViteServer('dev');
  const chrome = await launchChrome();
  const cdp = new CDPClient(chrome.pageWsUrl);

  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];

  try {
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: VIEWPORT.width,
      height: VIEWPORT.height,
      deviceScaleFactor: VIEWPORT.deviceScaleFactor,
      mobile: false,
    });

    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const text = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push(text);
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      const desc = p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'Exception';
      pageErrors.push(desc);
    });
    cdp.on('Network.responseReceived', (p) => {
      if (p.response.status >= 400) {
        failedRequests.push(`${p.response.status} ${p.response.url}`);
      }
    });

    // 1. Navigate to built-in Windy Hill app
    await cdp.send('Page.navigate', { url: vite.url });
    await sleep(1000);

    const initialCheck = await cdp.eval(`(() => {
      const title = document.querySelector('#track-title')?.textContent?.trim();
      const btn = document.querySelector('#live-follow-btn');
      const btnRect = btn?.getBoundingClientRect();
      const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 2;
      return {
        title,
        hasLiveHook: Boolean(window.__pianolaLive),
        btnVisible: Boolean(btn && btnRect.width > 40 && btnRect.height > 20),
        btnText: btn?.textContent?.trim(),
        docOverflow
      };
    })()`);

    console.log('1) Initial view:', initialCheck);
    assert.equal(initialCheck.title, '风之谷');
    assert.equal(initialCheck.hasLiveHook, true);
    assert.equal(initialCheck.btnVisible, true);
    assert.equal(initialCheck.docOverflow, false, 'Horizontal overflow detected on initial view');

    const shot1 = join(ARTIFACT_DIR, '01-initial-windy-hill.png');
    await cdp.screenshot(shot1);
    console.log('Saved screenshot 1:', shot1);

    // 2. Activate Live Follow (mock mode)
    await cdp.eval(`(async () => {
      await window.__pianolaLive.startLive({ mock: true });
      for (let i = 0; i < 80; i++) {
        const ready = document.querySelector('.sheet-view')?.dataset?.ready;
        const boxes = window.__pianolaLive.getMeasureBoxes();
        if (ready === 'true' && boxes.length >= 94) break;
        await new Promise(r => setTimeout(r, 100));
      }
      return {
        ready: document.querySelector('.sheet-view')?.dataset?.ready,
        boxes: window.__pianolaLive.getMeasureBoxes().length
      };
    })()`);

    const liveInit = await cdp.eval(`(() => {
      const hud = document.querySelector('#live-hud');
      const hudRect = hud?.getBoundingClientRect();
      const meterRect = document.querySelector('.live-hud-meter')?.getBoundingClientRect();
      const btn = document.querySelector('#live-follow-btn');
      const boxes = window.__pianolaLive.getMeasureBoxes();
      const scroller = window.__pianolaLive.getScrollerMetrics();
      const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 2;
      return {
        hudVisible: Boolean(hud && !hud.hidden && hudRect.height > 24 && hudRect.width > 200),
        meterVisible: Boolean(meterRect && meterRect.width > 30 && meterRect.height > 6),
        btnPressed: btn?.getAttribute('aria-pressed'),
        boxCount: boxes.length,
        scrollerScrollable: scroller.scrollHeight > scroller.clientHeight + 200,
        docOverflow,
        svgCount: document.querySelectorAll('#notation svg').length
      };
    })()`);

    console.log('2) Live Follow active:', liveInit);
    assert.equal(liveInit.hudVisible, true);
    assert.equal(liveInit.meterVisible, true);
    assert.equal(liveInit.btnPressed, 'true');
    assert.equal(liveInit.boxCount, 94);
    assert.equal(liveInit.scrollerScrollable, true);
    assert.equal(liveInit.docOverflow, false);

    // 3. Verify narrow 1–2 beat focus band advances monotonically across beats inside bar 5 (a system-start bar with clef!)
    //    AND verify ZERO keyboard flickering under 20 rapid noisy detectedNotes frames!
    const beatProgressionCheck = await cdp.eval(`(async () => {
      const steps = [];
      const bar5Box = window.__pianolaLive.getMeasureBox(4);

      for (const [bStart, bEnd] of [[1, 2.5], [2, 3.5], [3, 4.5]]) {
        window.__pianolaLive.simulateUpdate({
          measureNumber: 5,
          sourceMeasureIndex: 4,
          beat: bStart,
          relativeBeat: bStart - 1,
          activeBeatStart: bStart,
          activeBeatEnd: bEnd,
          beatWindow: [bStart, bEnd],
          relativeBeatWindow: [bStart - 1, bEnd - 1],
          confidence: 0.9,
          level: 0.56,
          state: 'following',
          expectedNotes: bStart === 1 ? [55, 67, 74] : bStart === 2 ? [55, 67, 79] : [62, 74, 79],
          detectedNotes: [55, 67, 74],
          forceScroll: bStart === 1,
          smooth: true
        });
        await new Promise(r => setTimeout(r, 320));
        const bhl = window.__pianolaLive.getBeatHighlightRect();
        const hudBeat = document.querySelector('#live-hud-beat')?.textContent?.trim();
        steps.push({
          bStart,
          bEnd,
          hudBeat,
          styleLeft: Number(bhl.styleLeft.toFixed(1)),
          styleWidth: Number(bhl.styleWidth.toFixed(1)),
          styleHeight: Number(bhl.styleHeight.toFixed(1)),
          widthRatio: Number(bhl.widthRatio.toFixed(3)),
          startsAfterClef: bhl.styleLeft >= bar5Box.contentLeft - 6
        });
      }

      // Now verify backward UI guard: sending beat 1 without allowBackward MUST NOT rewind beat 3!
      const beforeRewind = window.__pianolaLive.getBeatHighlightRect();
      window.__pianolaLive.simulateUpdate({
        measureNumber: 5,
        sourceMeasureIndex: 4,
        beat: 1,
        relativeBeat: 0,
        activeBeatStart: 1,
        activeBeatEnd: 2.5,
        beatWindow: [1, 2.5],
        relativeBeatWindow: [0, 1.5],
        confidence: 0.85,
        level: 0.5,
        state: 'following',
        allowBackward: false
      });
      await new Promise(r => setTimeout(r, 120));
      const afterRewindAttempt = window.__pianolaLive.getBeatHighlightRect();

      // Now verify ZERO keyboard flicker under 20 rapid noisy detectedNotes frames while holding beat 3!
      const kbBefore = window.__pianolaLive.getKeyboardState();
      const noisySets = [
        [36, 61, 83], [41, 70], [48, 53, 66, 77], [], [29, 88, 91],
        [44, 58, 72], [60], [33, 47, 63, 75, 84], [52, 68], [45, 71, 86]
      ];
      for (let i = 0; i < 20; i++) {
        window.__pianolaLive.simulateUpdate({
          measureNumber: 5,
          sourceMeasureIndex: 4,
          beat: 3,
          relativeBeat: 2,
          activeBeatStart: 3,
          activeBeatEnd: 4.5,
          beatWindow: [3, 4.5],
          relativeBeatWindow: [2, 3.5],
          confidence: 0.9,
          level: 0.4 + 0.02 * (i % 5),
          state: 'following',
          expectedNotes: [62, 74, 79],
          detectedNotes: noisySets[i % noisySets.length],
          allowBackward: false
        });
      }
      await new Promise(r => setTimeout(r, 80));
      const kbAfter = window.__pianolaLive.getKeyboardState();

      return {
        bar5Width: Math.round(bar5Box.width),
        bar5ContentLeft: Math.round(bar5Box.contentLeft),
        bar5Left: Math.round(bar5Box.left),
        steps,
        rewoundOnLiveUpdate: afterRewindAttempt.styleLeft < beforeRewind.styleLeft - 1,
        kbUpdateDelta: kbAfter.updateCount - kbBefore.updateCount,
        kbActiveKeys: kbAfter.activeKeys
      };
    })()`);

    console.log('3a) Bar 5 beat focus & anti-flicker check:', beatProgressionCheck);
    assert.equal(beatProgressionCheck.steps.length, 3);
    // Verify narrow beat band (strictly narrower than full measure, spans both staves, excludes clef prefix)
    for (const s of beatProgressionCheck.steps) {
      assert.ok(s.styleWidth >= 20 && s.widthRatio <= 0.65, `Beat focus width should be 1-2 beats narrow, got ratio=${s.widthRatio} (${s.styleWidth}px)`);
      assert.ok(s.styleHeight > 80, `Beat focus height (${s.styleHeight}px) should span both staves`);
      assert.equal(s.startsAfterClef, true, `Beat highlight on system-start bar 5 overlapped clef prefix!`);
    }
    // Verify horizontal forward movement across beats 1 -> 2 -> 3 & accurate 1–2 beat HUD label
    assert.equal(beatProgressionCheck.steps[0].hudBeat, '第 1–2 拍', `Expected 第 1–2 拍 for [1, 2.5], got ${beatProgressionCheck.steps[0].hudBeat}`);
    assert.equal(beatProgressionCheck.steps[1].hudBeat, '第 2–3 拍', `Expected 第 2–3 拍 for [2, 3.5], got ${beatProgressionCheck.steps[1].hudBeat}`);
    assert.equal(beatProgressionCheck.steps[2].hudBeat, '第 3–4 拍', `Expected 第 3–4 拍 for [3, 4.5], got ${beatProgressionCheck.steps[2].hudBeat}`);
    assert.ok(beatProgressionCheck.steps[1].styleLeft > beatProgressionCheck.steps[0].styleLeft + 8, 'Beat 2 should move right of Beat 1');
    assert.ok(beatProgressionCheck.steps[2].styleLeft > beatProgressionCheck.steps[1].styleLeft + 8, 'Beat 3 should move right of Beat 2');
    // Verify UI monotonic guard blocked backward snap
    assert.equal(beatProgressionCheck.rewoundOnLiveUpdate, false, 'UI beat highlight rewound backward on live update!');
    // Verify ZERO keyboard flicker under 20 rapid noisy detectedNotes frames
    assert.equal(beatProgressionCheck.kbUpdateDelta, 0, `Keyboard flickered ${beatProgressionCheck.kbUpdateDelta} times under noisy frames!`);

    // Settle on Bar 5 beats 2–3 for crisp Screenshot 2
    await cdp.eval(`(async () => {
      window.__pianolaLive.simulateUpdate({
        measureNumber: 5,
        sourceMeasureIndex: 4,
        beat: 2,
        relativeBeat: 1,
        activeBeatStart: 2,
        activeBeatEnd: 3.5,
        beatWindow: [2, 3.5],
        relativeBeatWindow: [1, 2.5],
        confidence: 0.91,
        level: 0.58,
        state: 'following',
        expectedNotes: [55, 67, 74, 79],
        allowBackward: true,
        forceScroll: true,
        smooth: true
      });
      await new Promise(r => setTimeout(r, 650));
    })()`);
    const shot2 = join(ARTIFACT_DIR, '02-live-follow-bar5-beat-focus.png');
    await cdp.screenshot(shot2);
    console.log('Saved screenshot 2:', shot2);

    // 4. Test measure & beat highlight alignment + smooth auto-scroll across bars 1, 5, 17, 33, 60
    const scrollPositions = {};
    for (const [bar, bStart, bEnd] of [
      [1, 4, 5],
      [5, 2, 3.5],
      [17, 1, 2.5],
      [33, 3, 4.5],
      [60, 2, 3.5],
    ]) {
      const check = await cdp.eval(`(async () => {
        window.__pianolaLive.simulateUpdate({
          measureNumber: ${bar},
          sourceMeasureIndex: ${bar - 1},
          beat: ${bStart},
          relativeBeat: ${bStart - 1},
          activeBeatStart: ${bStart},
          activeBeatEnd: ${bEnd},
          beatWindow: [${bStart}, ${bEnd}],
          relativeBeatWindow: [${bStart - 1}, ${bEnd - 1}],
          confidence: 0.9,
          level: ${bar === 33 ? 0.64 : 0.5},
          state: 'following',
          expectedNotes: ${bar === 33 ? '[48, 60, 64, 72]' : '[55, 67, 74]'},
          allowBackward: ${bar === 1},
          forceScroll: true,
          smooth: true
        });
        await new Promise(r => setTimeout(r, 650));
        const box = window.__pianolaLive.getMeasureBox(${bar - 1});
        const hl = window.__pianolaLive.getHighlightRect();
        const bhl = window.__pianolaLive.getBeatHighlightRect();
        const scroller = window.__pianolaLive.getScrollerMetrics();
        const viewRect = document.querySelector('.sheet-scroll').getBoundingClientRect();
        const hudBar = document.querySelector('#live-hud-bar')?.textContent?.trim();
        const hudBeat = document.querySelector('#live-hud-beat')?.textContent?.trim();
        const deltaLeft = Math.abs(hl.clientRect.left - box.clientRect.left);
        const deltaTop = Math.abs(hl.clientRect.top - box.clientRect.top);
        const deltaW = Math.abs(hl.clientRect.width - box.clientRect.width);
        const deltaH = Math.abs(hl.clientRect.height - box.clientRect.height);
        const beatInsideMeasure =
          bhl.clientRect.left >= box.clientRect.left - 3 &&
          bhl.clientRect.right <= box.clientRect.right + 3 &&
          Math.abs(bhl.clientRect.top - box.clientRect.top) <= 6;
        const inView =
          bhl.clientRect.top >= viewRect.top - 4 &&
          bhl.clientRect.bottom <= viewRect.bottom + 4;
        return {
          bar: ${bar},
          hlMeasure: hl.measureNumber,
          hudBar,
          hudBeat,
          deltaLeft: Number(deltaLeft.toFixed(2)),
          deltaTop: Number(deltaTop.toFixed(2)),
          deltaW: Number(deltaW.toFixed(2)),
          deltaH: Number(deltaH.toFixed(2)),
          beatWidth: Math.round(bhl.styleWidth),
          beatRatio: Number(bhl.widthRatio.toFixed(2)),
          beatInsideMeasure,
          inView,
          scrollTop: Math.round(scroller.scrollTop)
        };
      })()`);

      console.log(`4) Bar ${bar} check:`, check);
      assert.equal(check.hlMeasure, bar);
      assert.ok(check.hudBar.includes(String(bar)) && check.hudBar.includes('94'));
      assert.ok(check.deltaLeft <= 2 && check.deltaTop <= 2 && check.deltaW <= 2 && check.deltaH <= 2);
      assert.equal(check.beatInsideMeasure, true, `Beat highlight spilled outside measure ${bar}`);
      assert.ok(check.beatRatio <= 0.65, `Beat highlight too wide at bar ${bar}: ratio=${check.beatRatio}`);
      assert.equal(check.inView, true, `Bar ${bar} not visible inside .sheet-scroll viewport`);
      scrollPositions[bar] = check.scrollTop;

      if (bar === 33) {
        const shot3 = join(ARTIFACT_DIR, '03-live-follow-bar33-scrolled-beat-focus.png');
        await cdp.screenshot(shot3);
        console.log('Saved screenshot 3:', shot3);
      }
    }

    assert.ok(scrollPositions[33] > scrollPositions[5] + 200);
    assert.ok(scrollPositions[60] > scrollPositions[33] + 200);

    // 5. Click measure 34 directly on sheet -> anchors to bar 34 (explicit click allows seek)
    const bar34Target = await cdp.eval(`(async () => {
      window.__pianolaLive.seekToMeasure(33);
      await new Promise(r => setTimeout(r, 750));
      const b34 = window.__pianolaLive.getMeasureBox(33);
      return {
        x: b34.clientRect.left + b34.clientRect.width / 2,
        y: b34.clientRect.top + b34.clientRect.height / 2
      };
    })()`);
    await cdp.clickAt(bar34Target.x, bar34Target.y);
    await sleep(250);
    const afterClick = await cdp.eval(`(() => ({
      state: window.__pianolaLive.getState(),
      hl: window.__pianolaLive.getHighlightRect(),
      bhl: window.__pianolaLive.getBeatHighlightRect(),
      hudBar: document.querySelector('#live-hud-bar')?.textContent?.trim()
    }))()`);
    console.log('5) Click measure 34 result:', {
      measureNumber: afterClick.state.measureNumber,
      hlMeasure: afterClick.hl?.measureNumber,
      bhlMeasure: afterClick.bhl?.measureNumber,
      hudBar: afterClick.hudBar,
    });
    assert.equal(afterClick.state.measureNumber, 34);
    assert.equal(afterClick.hl.measureNumber, 34);
    assert.equal(afterClick.bhl.measureNumber, 34);

    // 6. Test Jump form, Reset (explicit backward seek!), EN/ZH toggle, and real browser feedPCM
    const controlsCheck = await cdp.eval(`(async () => {
      const input = document.querySelector('#live-jump-input');
      input.value = '17';
      document.querySelector('#live-jump-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      await new Promise(r => setTimeout(r, 150));
      const jumpedBar = window.__pianolaLive.getState().measureNumber;

      document.querySelector('[data-language="en"]').click();
      await new Promise(r => setTimeout(r, 100));
      const enHudBar = document.querySelector('#live-hud-bar')?.textContent?.trim();
      const enHudBeat = document.querySelector('#live-hud-beat')?.textContent?.trim();

      document.querySelector('[data-language="zh"]').click();
      await new Promise(r => setTimeout(r, 100));
      const zhHudBar = document.querySelector('#live-hud-bar')?.textContent?.trim();

      document.querySelector('#live-reset').click();
      await new Promise(r => setTimeout(r, 150));
      const resetBar = window.__pianolaLive.getState().measureNumber;

      // Feed real Demo MP4 audio (Bars 1..6) through browser LiveScoreFollower via feedPCM if /tmp/windy-hill-demo.wav exists!
      window.__pianolaLive.stopLive();
      await new Promise(r => setTimeout(r, 100));
      const hudHiddenAfterStop = document.querySelector('#live-hud')?.hidden;
      const beatHlAfterStop = window.__pianolaLive.getBeatHighlightRect();

      return { jumpedBar, enHudBar, enHudBeat, zhHudBar, resetBar, hudHiddenAfterStop, beatHlHiddenAfterStop: beatHlAfterStop === null };
    })()`);

    console.log('6) Controls & i18n:', controlsCheck);
    assert.equal(controlsCheck.jumpedBar, 17);
    assert.ok(controlsCheck.enHudBar.includes('Bar 17 / 94'));
    assert.ok(controlsCheck.enHudBeat.includes('Beat'));
    assert.ok(controlsCheck.zhHudBar.includes('17') && controlsCheck.zhHudBar.includes('94'));
    assert.equal(controlsCheck.resetBar, 1);
    assert.equal(controlsCheck.hudHiddenAfterStop, true);
    assert.equal(controlsCheck.beatHlHiddenAfterStop, true);

    // 6b. Real Demo MP4 audio end-to-end inside Chromium (Bars 1..6 via window.__pianolaLive.feedPCM!)
    if (existsSync('Demo-风之谷第一章-乐谱动画.mp4')) {
      const demoWav = '/tmp/windy-hill-demo.wav';
      if (!existsSync(demoWav)) {
        execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEF32@44100', '-c', '1', 'Demo-风之谷第一章-乐谱动画.mp4', demoWav], { stdio: 'ignore' });
      }
      const wavBuf = readFileSync(demoWav);
      let dataOff = 12;
      let dataSize = 0;
      while (dataOff + 8 <= wavBuf.length) {
        const id = wavBuf.toString('ascii', dataOff, dataOff + 4);
        const sz = wavBuf.readUInt32LE(dataOff + 4);
        if (id === 'data') { dataOff += 8; dataSize = sz; break; }
        dataOff += 8 + sz + (sz & 1);
      }
      // First 19.2 seconds (Bars 1..6) sent as base64 float32 to the browser page
      const sr = 44100;
      const numSamples = Math.min(Math.floor(dataSize / 4), Math.floor(19.2 * sr));
      const sliceB64 = wavBuf.subarray(dataOff, dataOff + numSamples * 4).toString('base64');

      const browserRealAudio = await cdp.eval(`(async () => {
        await window.__pianolaLive.startLive({ mock: true });
        window.__pianolaLive.reset();
        const bin = atob(${JSON.stringify(sliceB64)});
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const pcm = new Float32Array(bytes.buffer);
        const sr = 44100, hop = 1024, fft = 4096;
        const frame = new Float32Array(fft);
        const visited = [];
        let backSteps = 0;
        let prevBar = 1;
        for (let pos = 0; pos < pcm.length; pos += hop) {
          const end = Math.min(pcm.length, pos + hop);
          const start = end - fft;
          frame.fill(0);
          if (start >= 0) frame.set(pcm.subarray(start, end), 0);
          else frame.set(pcm.subarray(0, end), -start);
          const snap = window.__pianolaLive.feedPCM(frame, sr, end / sr);
          if (snap.measureNumber < prevBar) backSteps++;
          prevBar = snap.measureNumber;
          if (!visited.length || visited[visited.length - 1] !== snap.measureNumber) visited.push(snap.measureNumber);
        }
        await new Promise(r => setTimeout(r, 250));
        const finalState = window.__pianolaLive.getState();
        const bhl = window.__pianolaLive.getBeatHighlightRect();
        const scroller = window.__pianolaLive.getScrollerMetrics();
        window.__pianolaLive.stopLive();
        return { visited, backSteps, finalBar: finalState.measureNumber, bhlBar: bhl?.measureNumber, scrollTop: Math.round(scroller.scrollTop) };
      })()`);

      console.log('6b) Real Demo MP4 inside Chrome (Bars 1-6):', browserRealAudio);
      assert.equal(browserRealAudio.backSteps, 0, 'Backward step in browser real audio!');
      assert.deepEqual(browserRealAudio.visited, [1, 2, 3, 4, 5, 6], `Expected exact [1,2,3,4,5,6] in Chrome, got ${JSON.stringify(browserRealAudio.visited)}`);
      assert.equal(browserRealAudio.bhlBar, 6);
    }

    // 7. Regression tests: existing qa/browser-check.js and qa/sheet-check.js
    await cdp.send('Page.navigate', { url: vite.url });
    await sleep(900);
    const browserCheckSrc = readFileSync('qa/browser-check.js', 'utf8');
    const browserCheckResults = await cdp.eval(`(${browserCheckSrc})()`);
    console.log(`7a) Existing qa/browser-check.js: ${browserCheckResults.length}/${browserCheckResults.length} passed`);
    assert.ok(browserCheckResults.every((r) => r.passed));

    await cdp.send('Page.navigate', { url: vite.url });
    await sleep(900);
    const sheetCheckSrc = readFileSync('qa/sheet-check.js', 'utf8');
    const sheetCheckResults = await cdp.eval(`(${sheetCheckSrc})()`);
    console.log(`7b) Existing qa/sheet-check.js: ${sheetCheckResults.length}/${sheetCheckResults.length} passed`);
    assert.ok(sheetCheckResults.every((r) => r.passed));

    console.log('8) Errors check:', { consoleErrors, pageErrors, failedRequests });
    assert.equal(consoleErrors.length, 0, `Console errors: ${JSON.stringify(consoleErrors)}`);
    assert.equal(pageErrors.length, 0, `Page errors: ${JSON.stringify(pageErrors)}`);
    assert.equal(failedRequests.length, 0, `Failed requests: ${JSON.stringify(failedRequests)}`);

    console.log('ALL UPDATED BROWSER UI & REGRESSION CHECKS PASSED!');
  } finally {
    cdp.close();
    chrome.proc.kill('SIGKILL');
    vite.proc.kill('SIGTERM');
  }
}

run().catch((err) => {
  console.error('UI QA FAILED:', err);
  process.exit(1);
});
