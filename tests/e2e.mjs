#!/usr/bin/env node
/*
 * Node 20 / CDP direct smoke test.
 * Usage:
 *   node --experimental-websocket tests/e2e.mjs <URL> <写真の出力先> [CDPポート]
 * Chrome/Chromium は別途 --remote-debugging-port で起動しておく。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const [, , url, outputDir = './screenshots', port = '9222'] = process.argv;
if (!url) {
  console.error('使い方: node --experimental-websocket tests/e2e.mjs <URL> <写真の出力先> [CDPポート]');
  process.exit(2);
}

const base = `http://127.0.0.1:${port}`;
const json = async (endpoint, options = {}) => {
  const response = await fetch(`${base}${endpoint}`, options);
  if (!response.ok) throw new Error(`CDP endpoint ${endpoint}: ${response.status}`);
  return response.json();
};
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? '合格' : '不合格'}：${name}${detail ? `（${detail}）` : ''}`); };
const fail = (message) => { throw new Error(message); };

class CDP {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.events = [];
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        message.error ? pending.reject(new Error(message.error.message)) : pending.resolve(message.result);
      } else if (message.method) this.events.push(message);
    });
  }
  command(method, params = {}) { return new Promise((resolve, reject) => { const id = ++this.nextId; this.pending.set(id, { resolve, reject }); this.socket.send(JSON.stringify({ id, method, params })); }); }
  async evaluate(expression, awaitPromise = false) { const result = await this.command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }); if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'Runtime error'); return result.result?.value; }
  async click(selector) { await this.evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`); }
  async screenshot(file) { const result = await this.command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); await fs.writeFile(file, Buffer.from(result.data, 'base64')); }
}

const dimensions = {
  ipad: [1180, 820, 'ipad-landscape'],
  phone: [390, 844, 'phone-portrait'],
  ipadPortrait: [820, 1180, 'ipad-portrait'],
  phoneLandscape: [844, 390, 'phone-landscape']
};

let client;
try {
  const targets = await json('/json/new?' + encodeURIComponent(url), { method: 'PUT' });
  const target = Array.isArray(targets) ? targets[0] : targets;
  if (!target?.webSocketDebuggerUrl) fail('CDPのページを取得できません');
  client = new CDP(new WebSocket(target.webSocketDebuggerUrl));
  await new Promise(resolve => client.socket.addEventListener('open', resolve, { once: true }));
  await client.command('Page.enable');
  await client.command('Runtime.enable');
  await client.command('Log.enable');
  await fs.mkdir(outputDir, { recursive: true });
  await client.command('Page.navigate', { url });
  await sleep(600);
  await client.evaluate('localStorage.clear()');
  await client.command('Page.reload', { ignoreCache: true });
  await sleep(600);

  const setViewport = async ([width, height]) => { await client.command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 }); await sleep(180); };
  const layoutSnapshot = () => client.evaluate(`(() => {
    const visible = [...document.querySelectorAll('body *')].filter(el => { const style = getComputedStyle(el); const r = el.getBoundingClientRect(); return style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0; });
    const rail = document.querySelector('.quick-rail')?.getBoundingClientRect();
    const buttons = [...document.querySelectorAll('.quick-button')].map(el => el.getBoundingClientRect());
    const tabRects = [...document.querySelectorAll('.tab')].map(tab => { const label = tab.querySelector('span'); const tr = tab.getBoundingClientRect(); const lr = label.getBoundingClientRect(); return { tab: tr, label: lr }; });
    const buttonRects = [...document.querySelectorAll('.view-panel:not([hidden]) button, .view-panel:not([hidden]) input')].map(el => el.getBoundingClientRect()).filter(r => r.width && r.height && r.bottom > 0 && r.top < innerHeight);
    const railOverlap = rail ? buttonRects.some(r => r.left < rail.right && r.right > rail.left && r.top < rail.top && r.bottom > rail.top) : false;
    return { overflow: document.documentElement.scrollWidth > innerWidth + 1 || document.body.scrollWidth > innerWidth + 1, railOverlap, buttons, tabRects, width: innerWidth, height: innerHeight };
  })()`);
  // iPad は開いた時点で帯と重ならないこと。スマホは1画面に収まらないので、いちばん下までスクロールしたとき、最後のボタンが帯より上に出ること（2026-12-19 変更）
  const scrollEndClear = () => client.evaluate(`(async () => { window.scrollTo(0, document.documentElement.scrollHeight); await new Promise(r => setTimeout(r, 200)); const rail = document.querySelector('.quick-rail')?.getBoundingClientRect(); const els = [...document.querySelectorAll('.view-panel:not([hidden]) button, .view-panel:not([hidden]) input')].map(el => el.getBoundingClientRect()).filter(r => r.width && r.height); const lastBottom = Math.max(...els.map(r => r.bottom)); window.scrollTo(0, 0); return !rail || lastBottom <= rail.top + 1; })()`, true);
  const checkLayout = async (label, size) => { await setViewport(size); const layout = await layoutSnapshot(); check(`${label}：横はみ出しなし`, !layout.overflow); if (size[0] < 760 || size[1] < 500) { const clear = await scrollEndClear(); check(`${label}：下までスクロールすると最後のボタンが帯より上に出る`, clear, clear ? '' : '最後のボタンが帯に隠れたままです'); } else check(`${label}：下端帯の重なりなし`, !layout.railOverlap, layout.railOverlap ? '本文と帯が重なっています' : ''); return layout; };

  for (const [key, size] of Object.entries({ ipad: dimensions.ipad, ipadPortrait: dimensions.ipadPortrait, phoneLandscape: dimensions.phoneLandscape, phone: dimensions.phone })) {
    await checkLayout(key, size);
    await client.screenshot(path.join(outputDir, `レイアウト-${dimensions[key][2]}.png`));
  }

  const visibleEnglish = await client.evaluate(`(() => /[A-Za-z]/.test(document.body.innerText))()`);
  check('画面に英語の文字がない', !visibleEnglish);
  const tabsFit = await client.evaluate(`(() => [...document.querySelectorAll('.tab')].every(tab => { const label = tab.querySelector('span'); const tr = tab.getBoundingClientRect(); const lr = label.getBoundingClientRect(); return lr.height <= tr.height && lr.width <= tr.width - 4 && label.getClientRects().length === 1; }))()`);
  check('タブの言葉が途中で改行されない', tabsFit);
  const audioBefore = await client.evaluate(`(() => { window.__audioConstructed = 0; const Native = window.AudioContext || window.webkitAudioContext; if (Native) { const Wrapped = function(...args) { window.__audioConstructed += 1; return new Native(...args); }; Wrapped.prototype = Native.prototype; window.AudioContext = Wrapped; } const NativeAudio = window.Audio; if (NativeAudio) { const WrappedAudio = function(...args) { window.__audioConstructed += 1; return new NativeAudio(...args); }; WrappedAudio.prototype = NativeAudio.prototype; window.Audio = WrappedAudio; } return document.querySelector('#sound-toggle')?.getAttribute('aria-pressed'); })()`);
  check('音は初期オフ', audioBefore === 'false');

  const screenshotPair = async (name, prepare) => {
    await prepare();
    for (const [label, size] of [['ipad-landscape', dimensions.ipad], ['phone-portrait', dimensions.phone]]) {
      await setViewport(size);
      await client.screenshot(path.join(outputDir, `${name}-${label}.png`));
    }
  };

  await client.click('[data-add-flow="greeting"]');
  await client.click('[data-add-flow="play"]');
  check('流れを作る', await client.evaluate(`document.querySelectorAll('#flow-list .flow-item').length === 2`));
  await client.click('[data-flow-index="0"]');
  check('カードをおわったにする', await client.evaluate(`document.querySelector('[data-flow-index="0"]')?.classList.contains('is-done')`));
  await screenshotPair('ながれ', async () => { await client.click('#tab-flow'); await client.click('[data-flow-index="0"]'); });
  await setViewport(dimensions.ipad);
  const ipadCardSize = await client.evaluate(`(() => { const card = document.querySelector('.flow-card'); const art = document.querySelector('.card-illustration'); const now = document.querySelector('.now-illustration'); return { card: card?.getBoundingClientRect().width || 0, art: art?.getBoundingClientRect().width || 0, now: now?.getBoundingClientRect().width || 0 }; })()`);
  check('iPad横の絵カードが140px以上', ipadCardSize.card >= 140 && ipadCardSize.art >= 140, `${Math.round(ipadCardSize.card)}px / 絵${Math.round(ipadCardSize.art)}px`);
  check('iPad横の今の絵が240px以上', ipadCardSize.now >= 240, `${Math.round(ipadCardSize.now)}px`);

  await client.click('#tab-timer');
  await client.click('[data-minutes="1"]');
  await client.click('#timer-start');
  check('タイマー開始', await client.evaluate(`document.querySelector('#timer-status')?.textContent.includes('うごいて')`));
  await screenshotPair('タイマー動作中', async () => { await client.click('#tab-timer'); });
  await client.click('#timer-advance');
  await client.click('#timer-advance');
  check('タイマー終了', await client.evaluate(`document.querySelector('#timer-status')?.textContent === 'おわりました'`));
  check('音を勝手に生成しない', await client.evaluate('window.__audioConstructed === 0'));
  await client.click('#timer-reset');

  await screenshotPair('さいしょにそのあと', async () => { await client.click('#tab-first'); await client.click('[data-first-card="greeting"]'); await client.click('[data-first-card="play"]'); });
  check('さいしょに、そのあと', await client.evaluate(`document.querySelector('#first-label')?.textContent === 'あいさつ' && document.querySelector('#then-label')?.textContent === 'あそび'`));
  await screenshotPair('えらぶ', async () => { await client.click('#tab-choose'); await client.click('[data-choice="ball"]'); });
  check('えらぶ', await client.evaluate(`document.querySelector('[data-choice="ball"]')?.getAttribute('aria-pressed') === 'true'`));
  await screenshotPair('おんどけいで段階を選んだ後', async () => { await client.click('#tab-feelings'); await client.click('[data-mood="tough"]'); });
  check('おんどけいで段階を選ぶ', await client.evaluate(`document.querySelector('[data-mood="tough"]')?.getAttribute('aria-pressed') === 'true' && document.querySelectorAll('#calm-list [data-calm]').length > 0`));
  await screenshotPair('やすみたい', async () => { await client.click('[data-quick="やすみたい"]'); });
  check('やすみたいカード', await client.evaluate(`document.querySelector('#toast')?.textContent.includes('やすみたい')`));

  await setViewport(dimensions.ipad);
  const quickSizes = await client.evaluate(`(() => [...document.querySelectorAll('.quick-button')].map(button => { const r = button.getBoundingClientRect(); return Math.min(r.width, r.height); }))()`);
  check('いつでもカードは72px以上', quickSizes.every(size => size >= 72), quickSizes.map(size => Math.round(size)).join('px / ') + 'px');
  const finalSnapshot = await client.evaluate(`(() => { const sounds = performance.getEntriesByType('resource').map(x => x.name).filter(x => !x.startsWith(location.origin)); return { externalResources: sounds, bodyScrollWidth: document.body.scrollWidth, viewportWidth: innerWidth, audioOff: document.querySelector('#sound-toggle')?.getAttribute('aria-pressed') === 'false' }; })()`);
  check('外部リソースなし', finalSnapshot.externalResources.length === 0, finalSnapshot.externalResources.join(', '));
  check('最終レイアウト', finalSnapshot.bodyScrollWidth <= finalSnapshot.viewportWidth + 1);
  check('音を勝手に鳴らさない', finalSnapshot.audioOff);
  const errors = client.events.filter(event => event.method === 'Runtime.exceptionThrown' || (event.method === 'Log.entryAdded' && event.params.entry.level === 'error'));
  check('コンソールのエラーなし', errors.length === 0, `${errors.length}件`);
} catch (error) {
  console.error(`テスト実行エラー：${error.message}`);
  results.push({ name: 'テスト実行', ok: false, detail: error.message });
} finally {
  try { await client?.command('Browser.close'); } catch (_) {}
  const failed = results.filter(result => !result.ok);
  console.log(`\n合否：${results.length - failed.length}/${results.length} 合格`);
  if (failed.length) { console.error('不合格：'); failed.forEach(result => console.error(`- ${result.name}：${result.detail}`)); process.exitCode = 1; }
}
