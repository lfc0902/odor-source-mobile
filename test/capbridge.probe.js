'use strict';
/* APK 内“Capacitor 原生桥”接线探针：
 * 在页面加载前注入与 Android JSExport/native-bridge 同形的 window.Capacitor
 * （PluginHeaders + nativePromise/nativeCallback + androidBridge），
 * 验证 vendor/cap 脚本注册出 Geolocation 插件、NATIVEGEO 走原生分支并能收到位置。
 * 用法：先起静态服务（8123），再 node test/capbridge.probe.js
 */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EDGE = process.env.EDGE_BIN || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9800 + Math.floor(Math.random() * 100);
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8123/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitJson(url, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch (_) {}
    await sleep(250);
  }
  throw new Error('等待 CDP 超时');
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

async function evalJs(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('页面异常: ' + JSON.stringify(r.exceptionDetails));
  return r.result.value;
}

const MOCK = `(() => {
  window.__errs = [];
  window.addEventListener('error', (e) => window.__errs.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__errs.push('rej:' + e.reason));
  window.androidBridge = { postMessage: function () {} };
  window.__calls = [];
  window.Capacitor = {
    DEBUG: false,
    isLoggingEnabled: false,
    Plugins: {},
    PluginHeaders: [{ name: 'Geolocation', methods: [
      { name: 'getCurrentPosition', rtype: 'promise' },
      { name: 'watchPosition', rtype: 'callback' },
      { name: 'clearWatch', rtype: 'promise' },
      { name: 'checkPermissions', rtype: 'promise' },
      { name: 'requestPermissions', rtype: 'promise' }
    ]}],
    nativePromise: function (plugin, method) {
      window.__calls.push(method);
      if (method === 'requestPermissions' || method === 'checkPermissions') {
        return Promise.resolve({ location: 'granted', coarseLocation: 'granted' });
      }
      return Promise.resolve(null);
    },
    nativeCallback: function (plugin, method, options, cb) {
      window.__calls.push(method);
      if (method === 'watchPosition') {
        setTimeout(function () {
          window.__calls.push('fire');
          try {
            cb({ coords: { latitude: 39.9042, longitude: 116.4074, accuracy: 9,
              altitude: null, heading: null, speed: null }, timestamp: Date.now() }, null);
          } catch (e) {
            window.__calls.push('cbthrow:' + e);
          }
        }, 40);
        return 'watch-1';
      }
      return 'cb-1';
    }
  };
})();`;

(async () => {
  const profile = path.join(os.tmpdir(), 'edge_cap_' + Date.now());
  const child = spawn(EDGE, ['--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    `--remote-debugging-port=${PORT}`, '--remote-allow-origins=*', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  try {
    const targets = await waitJson(`http://127.0.0.1:${PORT}/json/list`);
    const page = targets.find((t) => t.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    const cdp = new CDP(ws);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: MOCK });
    await cdp.send('Page.navigate', { url: BASE + '?cap=' + Date.now() });
    await sleep(2500);

    const out = await evalJs(cdp, `(async () => {
      const r = {};
      r.errs = window.__errs.slice();
      r.webPluginRegistered = !!(window.Capacitor && window.Capacitor.Plugins &&
        window.Capacitor.Plugins.Geolocation);
      r.isNative = !!(window.Capacitor && Capacitor.isNativePlatform &&
        Capacitor.isNativePlatform());
      r.adapterNative = window.NATIVEGEO ? NATIVEGEO.createAdapter(window.Capacitor, navigator).native : null;
      r.appGeoReady = !!(window.L && document.querySelector('#btnLocate'));
      const got = await new Promise((resolve) => {
        const w = NATIVEGEO.createAdapter(window.Capacitor, navigator);
        let done = false;
        let h = null;
        const finish = (o) => { if (done) return; done = true; setTimeout(() => resolve(o), 150); };
        h = w.watch(
          (pos) => { try { h.cancel(); } catch (_) {} finish({ lat: pos.coords.latitude, lon: pos.coords.longitude, acc: pos.coords.accuracy }); },
          (err) => { try { h.cancel(); } catch (_) {} finish({ err }); },
          { enableHighAccuracy: true }
        );
        setTimeout(() => finish({ timeout: true }), 5000);
      });
      r.watch = got;
      await new Promise((s) => setTimeout(s, 300));
      r.calls = window.__calls.slice();
      r.errs2 = window.__errs.slice();
      return r;
    })()`);
    console.log(JSON.stringify(out, null, 2));
    const ok = out.errs.length === 0 && out.webPluginRegistered && out.isNative &&
      out.adapterNative === true && out.watch && out.watch.lat === 39.9042 &&
      out.calls.includes('requestPermissions') && out.calls.includes('watchPosition') &&
      out.calls.includes('clearWatch');
    if (!ok) console.error('CAPBRIDGE FAILED');
    else console.log('capbridge probe passed');
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    process.exit(ok ? 0 : 1);
  } finally {
    // Windows 下只杀主进程会留下渲染进程，用 /T 结束整棵进程树
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  }
})().catch((e) => { console.error('CAPBRIDGE FAILED:', e.message); process.exit(1); });
