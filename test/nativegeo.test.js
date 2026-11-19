'use strict';
/* 定位适配层：Web 回退 + Capacitor 原生插件（权限、回调、错误归一化） */
const assert = require('assert');
const NG = require('../js/nativegeo.js');

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log('  ok - ' + name);
}

const tick = () => new Promise((r) => setTimeout(r, 0));

(async () => {
  console.log('nativegeo tests');

  await check('Web 模式：透传给 navigator.geolocation，并可取消', () => {
    let gotOpts = null;
    let cleared = null;
    const nav = {
      geolocation: {
        watchPosition(onPos, onErr, opts) { gotOpts = opts; return 7; },
        clearWatch(id) { cleared = id; },
      },
    };
    const a = NG.createAdapter(null, nav);
    assert.strictEqual(a.native, false);
    const h = a.watch(() => {}, () => {}, { timeout: 1234 });
    assert.strictEqual(gotOpts.enableHighAccuracy, true);
    assert.strictEqual(gotOpts.timeout, 1234);
    h.cancel();
    assert.strictEqual(cleared, 7);
  });

  await check('原生模式：请求权限后 watch，位置回调格式保持浏览器风格', async () => {
    let cb = null;
    let cleared = null;
    const plugin = {
      requestPermissions: async () => ({ location: 'granted' }),
      watchPosition(opts, callback) { cb = callback; return Promise.resolve('w1'); },
      clearWatch: async ({ id }) => { cleared = id; },
    };
    const a = NG.createAdapter({
      isNativePlatform: () => true,
      Plugins: { Geolocation: plugin },
    }, {});
    assert.strictEqual(a.native, true);
    let pos = null;
    const h = a.watch((p) => { pos = p; }, () => {});
    await tick();
    cb({ coords: { latitude: 39.9, longitude: 116.4, accuracy: 8 } });
    assert.strictEqual(pos.coords.accuracy, 8);
    h.cancel();
    await tick();
    assert.strictEqual(cleared, 'w1');
  });

  await check('原生模式：拒绝权限 → code 1', async () => {
    const a = NG.createAdapter({
      isNativePlatform: () => true,
      Plugins: {
        Geolocation: {
          requestPermissions: async () => ({ location: 'denied' }),
          watchPosition: async () => 'w',
          clearWatch: async () => {},
        },
      },
    }, {});
    let err = null;
    a.watch(() => {}, (e) => { err = e; });
    await tick();
    assert(err);
    assert.strictEqual(err.code, 1);
  });

  await check('原生模式：插件错误字符串归一化', async () => {
    assert.strictEqual(NG.normalizeError('User denied Geolocation').code, 1);
    assert.strictEqual(NG.normalizeError('location timeout').code, 3);
    assert.strictEqual(NG.normalizeError('no provider').code, 2);
    assert.strictEqual(NG.normalizeError({ code: 2, message: 'x' }).code, 2);
  });

  await check('原生模式：watch 尚未返回 id 就取消，拿到 id 后补清理', async () => {
    let resolveWatch;
    let cleared = null;
    const a = NG.createAdapter({
      isNativePlatform: () => true,
      Plugins: {
        Geolocation: {
          requestPermissions: async () => ({ location: 'granted' }),
          watchPosition: () => new Promise((r) => { resolveWatch = r; }),
          clearWatch: async ({ id }) => { cleared = id; },
        },
      },
    }, {});
    const h = a.watch(() => {}, () => {});
    await tick(); // 让 requestPermissions 完成、watchPosition 被调用
    h.cancel();
    resolveWatch('late-id');
    await tick();
    assert.strictEqual(cleared, 'late-id');
  });

  console.log(`nativegeo tests passed: ${passed} groups`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
