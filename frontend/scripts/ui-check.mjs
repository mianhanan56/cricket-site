#!/usr/bin/env node
// Headless Chrome over CDP (no deps): screenshots + layout checks per route × width × theme.
// Usage: node scripts/ui-check.mjs /fixtures /matches/14VQ [--base URL] [--widths 360,1280]
//        [--themes light,dark] [--el '[class*="PointsTable_table"]'] [--full] [--out DIR] [--no-shots]
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
const flag = (name) => argv.includes(`--${name}`);
const valued = new Set(['--base', '--widths', '--themes', '--el', '--out']);
const routes = argv.filter((a, i) => !a.startsWith('--') && !valued.has(argv[i - 1]));
if (!routes.length) {
  console.error('Give at least one route, e.g. node scripts/ui-check.mjs /fixtures');
  process.exit(2);
}
const base = opt('base', 'http://localhost:3005').replace(/\/$/, '');
const widths = opt('widths', '360,1280').split(',').map(Number);
const themes = opt('themes', 'light,dark').split(',');
const element = opt('el', null);
const shots = !flag('no-shots');
const full = flag('full');
const out = opt('out', join(tmpdir(), 'ui-check'));
const MAX_SHOT_HEIGHT = 2400;
const SETTLE_MS = 1500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launchChrome() {
  const profile = mkdtempSync(join(tmpdir(), 'ui-check-profile-'));
  const chrome = spawn(
    process.env.CHROME_BIN || 'google-chrome',
    ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
      '--hide-scrollbars', '--disable-gpu', '--disable-extensions', 'about:blank'],
    { stdio: 'ignore' },
  );
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(100);
  if (!existsSync(portFile)) throw new Error('Chrome did not start (set CHROME_BIN?)');
  const port = readFileSync(portFile, 'utf8').split('\n')[0];
  const close = async () => {
    const exited = new Promise((r) => chrome.once('exit', r));
    chrome.kill();
    await Promise.race([exited, sleep(3000)]);
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  return { port, close };
}

async function openPage(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const { webSocketDebuggerUrl, id } = await res.json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0;
  const pending = new Map();
  const listeners = [];
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method) listeners.forEach((fn) => fn(msg));
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++seq;
    pending.set(n, { resolve, reject });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const close = async () => { ws.close(); await fetch(`http://127.0.0.1:${port}/json/close/${id}`); };
  return { send, on: (fn) => listeners.push(fn), close };
}

// Runs in the page. Scroll containers clip on purpose, so overflow inside them is not reported.
const AUDIT = `(() => {
  const vw = innerWidth, mobile = vw < 768;
  const name = (el) => {
    const cls = [...el.classList].map((c) => c.replace(/__[\\w-]+$/, '')).join('.');
    return el.tagName.toLowerCase() + (cls ? '.' + cls : '');
  };
  // Inside a scroller, or an off-canvas fixed layer (drawer, sheet) — not page overflow.
  const clipped = (el) => {
    if (getComputedStyle(el).position === 'fixed') return true;
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.overflowX !== 'visible' || s.position === 'fixed') return true;
    }
    return false;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };
  const all = [...document.body.querySelectorAll('*')];
  const overflow = [], small = new Map(), taps = new Map();
  for (const el of all) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.right > vw + 1 && !clipped(el) && overflow.length < 6) overflow.push(name(el) + ' right=' + Math.round(r.right));
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    const fs = parseFloat(getComputedStyle(el).fontSize);
    const badge = r.width <= 32 && r.height <= 32;
    if (own && fs < 11 && !badge) {
      const k = name(el) + ' ' + fs + 'px';
      if (!small.has(k)) small.set(k, el.textContent.trim().slice(0, 24));
    }
    if (mobile && el.matches('a[href], button, [role="button"], input, select, summary') && (r.height < 32 || r.width < 32)) {
      const k = name(el) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height);
      if (!taps.has(k)) taps.set(k, (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 24));
    }
  }
  return {
    pageWidth: document.documentElement.scrollWidth, vw,
    overflow,
    small: [...small].slice(0, 8).map(([k, t]) => k + ' "' + t + '"'),
    smallCount: small.size,
    taps: [...taps].slice(0, 8).map(([k, t]) => k + ' "' + t + '"'),
    tapCount: taps.size,
    h1: document.querySelectorAll('h1').length,
    dataError: /Live data interrupted|Something went wrong|Couldn.t load/i.test(document.body.innerText),
  };
})()`;

async function check(port, route, width, theme) {
  const page = await openPage(port);
  const errors = [];
  page.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description?.split('\n')[0] ?? m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 160));
  });
  await page.send('Runtime.enable');
  await page.send('Network.enable');
  page.on((m) => {
    const { type, response } = m.params ?? {};
    if (m.method === 'Network.responseReceived' && type === 'Document' && response.status >= 400) errors.push(`HTTP ${response.status} for ${response.url}`);
  });
  await page.send('Page.enable');
  await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 768 });
  if (width < 768) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `try{localStorage.setItem('theme','${theme}')}catch(e){}` });
  const loaded = new Promise((r) => page.on((m) => m.method === 'Page.loadEventFired' && r()));
  const nav = await page.send('Page.navigate', { url: base + route });
  if (nav.errorText) throw new Error(`${route}: ${nav.errorText} — is the dev server up at ${base}?`);
  await Promise.race([loaded, sleep(20000)]);
  await sleep(SETTLE_MS);
  const { result } = await page.send('Runtime.evaluate', { expression: AUDIT, returnByValue: true });
  const audit = result.value;

  let file = null;
  if (shots) {
    let clip;
    if (element) {
      const { result: box } = await page.send('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => { const el = document.querySelector(${JSON.stringify(element)}); if (!el) return null;
          const r = el.getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height }; })()`,
      });
      if (!box.value) errors.push(`--el ${element} not found on the page (wrong selector, or not rendered in this state/tab)`);
      else clip = { ...box.value, height: Math.min(box.value.height, MAX_SHOT_HEIGHT), scale: 1 };
    }
    if (!clip) {
      const { cssContentSize } = await page.send('Page.getLayoutMetrics');
      const height = full ? Math.min(cssContentSize.height, MAX_SHOT_HEIGHT) : 900;
      clip = { x: 0, y: 0, width, height, scale: 1 };
    }
    const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: true });
    const slug = route.replace(/[^\w]+/g, '_').replace(/^_|_$/g, '') || 'home';
    file = join(out, `${slug}-${width}-${theme}.png`);
    writeFileSync(file, Buffer.from(data, 'base64'));
  }
  await page.close();
  return { route, width, theme, audit, errors, file };
}

mkdirSync(out, { recursive: true });
const chrome = await launchChrome();
let failed = false;
try {
  for (const route of routes) {
    for (const width of widths) {
      for (const theme of themes) {
        const { audit, errors, file } = await check(chrome.port, route, width, theme);
        const bad = audit.overflow.length > 0 || audit.pageWidth > audit.vw || errors.length > 0;
        failed ||= bad;
        console.log(`\n${bad ? 'FAIL' : 'ok  '} ${route} @${width} ${theme}${file ? `  → ${file}` : ''}`);
        if (audit.pageWidth > audit.vw) console.log(`  page scrolls sideways: ${audit.pageWidth}px > ${audit.vw}px`);
        audit.overflow.forEach((o) => console.log(`  overflow: ${o}`));
        errors.forEach((e) => console.log(`  error: ${e}`));
        if (audit.dataError) console.log('  warn: page shows a data error — screenshots are not representative (blocked network? see HANDOFF gotchas)');
        if (audit.h1 !== 1) console.log(`  warn: ${audit.h1} h1 elements`);
        if (audit.smallCount) console.log(`  warn: text < 11px (${audit.smallCount}): ${audit.small.join('; ')}`);
        if (audit.tapCount) console.log(`  warn: tap targets < 32px (${audit.tapCount}): ${audit.taps.join('; ')}`);
      }
    }
  }
} finally {
  await chrome.close();
}
process.exit(failed ? 1 : 0);
