'use strict';
/* 端到端自测：headless Edge + CDP
 * 模拟手机视口 → 注入定位 → 真实调用 Open-Meteo → 选等级 → 提交 → 截图
 * 用法：先启动静态服务（8123），再 node test/e2e_cdp.js
 */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EDGE = process.env.EDGE_BIN ||
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
// 每次用独立端口：避免连到上一次没退干净的 headless 实例（会跑旧代码）
const PORT = 9300 + Math.floor(Math.random() * 500);
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8123/';
const ROOT = path.join(__dirname, '..');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitJson(url, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch (_) { /* 浏览器还没起来 */ }
    await sleep(250);
  }
  throw new Error('等待 CDP 超时: ' + url);
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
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
  const r = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) {
    throw new Error(
      '页面 JS 异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    );
  }
  return r.result.value;
}

/* 真实鼠标点击（带用户手势），用于剪贴板等只允许手势触发的 API */
async function trustedClick(cdp, selector) {
  const box = await evalJs(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!box) throw new Error('找不到元素: ' + selector);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1,
  });
}

async function shot(cdp, filename) {
  const r = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
  });
  fs.writeFileSync(path.join(ROOT, filename), Buffer.from(r.data, 'base64'));
}

(async () => {
  const profile = path.join(os.tmpdir(), 'edge_e2e_' + Date.now());
  const child = spawn(EDGE, [
    '--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    `--remote-debugging-port=${PORT}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${profile}`,
    'about:blank',
  ], { stdio: 'ignore' });

  const report = {};
  try {
    const targets = await waitJson(`http://127.0.0.1:${PORT}/json/list`);
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('未找到页面 target');

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res);
      ws.addEventListener('error', () => rej(new Error('WS 连接失败')));
    });
    const cdp = new CDP(ws);

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    // 自测时禁用缓存与 Service Worker，确保跑的是磁盘上的最新代码
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    try { await cdp.send('Network.setBypassServiceWorker', { bypass: true }); } catch (_) {}
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });
    await cdp.send('Page.navigate', { url: BASE + (BASE.includes('?') ? '&' : '?') + 't=' + Date.now() });
    await sleep(2500);
    // 线上网络较慢时 app.js 可能还没执行完，等待主脚本就绪再继续，避免误报
    for (let i = 0; i < 60; i++) {
      const ready = await evalJs(cdp,
        'typeof stopGeoWatch === "function" && typeof state !== "undefined"');
      if (ready) break;
      await sleep(250);
    }

    report.viewport = await evalJs(cdp, 'innerWidth + "x" + innerHeight');
    report.leafletLoaded = await evalJs(cdp, 'typeof L !== "undefined"');
    report.levelsCount = await evalJs(cdp, 'document.querySelectorAll(".level-btn").length');
    // 新代码断言：备源与手动风速必须存在
    report.hasWttr = await evalJs(cdp, 'typeof fetchWttr === "function"');
    report.hasManual = await evalJs(cdp, 'typeof applyManualWind === "function"');

    // 品牌与下载入口：应用名为「嗅探精灵」，安卓安装包可从网页下载
    report.branding = JSON.parse(await evalJs(cdp,
      'JSON.stringify({title:document.title, brand:document.querySelector(".brand").innerText,' +
      'href:(document.getElementById("btnDlApk")||{}).href,' +
      'visible:!!document.getElementById("dlRow") &&' +
      '!document.getElementById("dlRow").classList.contains("hidden")})'));
    if (!/嗅探精灵/.test(report.branding.title) ||
        !/嗅探精灵/.test(report.branding.brand)) {
      throw new Error('应用名不是「嗅探精灵」: ' + JSON.stringify(report.branding));
    }
    if (!/download\/xiutan-jingling-1\.0\.apk(\?.*)?$/.test(report.branding.href || '') ||
        !report.branding.visible) {
      throw new Error('下载安卓安装包入口缺失: ' + JSON.stringify(report.branding));
    }

    // 真实定位链路：授权 geolocation 并模拟 GPS，验证 HTTPS 下自动定位可用
    let geoOk = false;
    try {
      await cdp.send('Browser.grantPermissions', {
        origin: new URL(BASE).origin,
        permissions: ['geolocation'],
      });
      await cdp.send('Emulation.setGeolocationOverride', {
        latitude: 39.9042, longitude: 116.4074, accuracy: 15,
      });
      await evalJs(cdp, 'locate(); true');
      for (let i = 0; i < 40; i++) {
        const st = JSON.parse(await evalJs(cdp,
          'JSON.stringify({lat:state.lat, lon:state.lon, manual:state.manualLocation})'));
        if (st.lat != null && st.manual === false &&
            Math.abs(st.lat - 39.9042) < 1e-6 && Math.abs(st.lon - 116.4074) < 1e-6) {
          geoOk = true;
          break;
        }
        await sleep(250);
      }
      report.geoLocate = JSON.parse(await evalJs(cdp,
        'JSON.stringify({lat:state.lat, lon:state.lon, manual:state.manualLocation, secure:window.isSecureContext})'));
    } catch (e) {
      report.geoError = e.message;
    }
    report.geoOk = geoOk;
    // 结束首轮定位采样，避免 20 秒后的收尾覆盖后续用例注入的位置
    await evalJs(cdp, 'stopGeoWatch(); true');
    if (!geoOk) {
      // 环境不支持定位模拟时退回直接注入，保证其余用例可跑
      await evalJs(cdp, 'setLocation(39.9042, 116.4074, 15); true');
    }

    // 等待真实天气返回（Open-Meteo 8s → wttr.in 12s，最长约 20s；给到 32s）
    let weather = null;
    for (let i = 0; i < 80; i++) {
      weather = await evalJs(cdp,
        'state.weather && state.weather.source ? JSON.stringify(state.weather) : null');
      if (weather) break;
      await sleep(400);
    }
    report.weatherOk = !!weather;
    report.weather = weather ? JSON.parse(weather) : null;
    report.weatherSource = weather ? JSON.parse(weather).source : null;
    report.weatherText = await evalJs(cdp, 'document.getElementById("weatherText").innerText');
    await shot(cdp, '_e2e_before.png');

    // 真实天气路径：选等级 4 并提交（两个气象源都挂时跳过，下面用「手动」兜底验证）
    if (weather) {
      report.submitDisabledBefore = await evalJs(cdp, 'document.getElementById("btnSubmit").disabled');
      await evalJs(cdp, 'selectLevel(4); addRecord(); true');
      await sleep(3000);

      report.records = await evalJs(cdp, 'state.records.length');
      report.summary = await evalJs(cdp, 'document.getElementById("summary").innerText');
      report.sectorBounds = await evalJs(cdp,
        'JSON.stringify(state.records[0].sector.getBounds())');
      report.estCircleRadius = await evalJs(cdp, 'state.records[0].estCircle.getRadius()');
      report.mapZoom = await evalJs(cdp, 'map.getZoom()');
      report.mapCenter = await evalJs(cdp, 'JSON.stringify(map.getCenter())');
      report.sheetHeight = await evalJs(cdp, 'document.getElementById("sheet").offsetHeight');
      report.sectorOnMap = await evalJs(cdp, 'map.hasLayer(state.records[0].sector)');
      report.sectorPixelBounds = await evalJs(cdp,
        'JSON.stringify((()=>{const b=state.records[0].sector.getBounds();' +
        'return {sw:map.latLngToContainerPoint(b.getSouthWest()),' +
        'ne:map.latLngToContainerPoint(b.getNorthEast())}})())');
      // 方位约定自检：气象风向 = 污染源方位（上风向）
      report.bearingEqualsWindDir = await evalJs(cdp,
        'state.records[0].bearing === state.weather.wind_direction_10m');
      await shot(cdp, '_e2e_after.png');

      // 清除
      await evalJs(cdp, 'clearAll(); true');
      report.recordsAfterClear = await evalJs(cdp, 'state.records.length');
    }

    // 手动风向 / 风速路径（气象源全部失败时的兜底）
    const manual = await evalJs(cdp, `(() => {
      document.getElementById('mwDir').value = '90';
      document.getElementById('mwSpd').value = '3.2';
      applyManualWind();
      const src = state.weather && state.weather.source;
      const txt = document.getElementById('weatherText').innerText;
      selectLevel(3);
      addRecord();
      const r = state.records[state.records.length - 1];
      return JSON.stringify({
        source: src, text: txt,
        bearing: r && r.bearing, windSpeed: r && r.windSpeed,
        // 天气栏只显示文字风向，不再放箭头；箭头只出现在地图泄漏点上
        hasWeatherArrow: !!document.querySelector('#weatherText .wind-arrow'),
        records: state.records.length,
        manualHidden: document.getElementById('manual').classList.contains('hidden'),
        summary: document.getElementById('summary').innerText,
      });
    })()`);
    report.manual = JSON.parse(manual);
    if (report.manual.hasWeatherArrow ||
        report.manual.bearing !== 90 ||
        !/东风 90°/.test(report.manual.text || '')) {
      throw new Error('天气栏风向文字或箭头状态错误: ' + JSON.stringify(report.manual));
    }
    await shot(cdp, '_e2e_manual.png');
    await evalJs(cdp, 'clearAll(); true');
    report.recordsAfterManualClear = await evalJs(cdp, 'state.records.length');

    // 多条记录综合估计：两条互相垂直的风向 → 热区 + 概率区域 + 可信度
    report.fusion = JSON.parse(await evalJs(cdp, `(() => {
      clearAll();
      const w1 = { source: '手动输入', wind_speed_10m: 2, wind_direction_10m: 0,
        desc: '', temperature_2m: null, relative_humidity_2m: null };
      const w2 = Object.assign({}, w1, { wind_direction_10m: 90 });
      state.weather = w1;
      state.lat = 39.9042; state.lon = 116.4074; state.manualLocation = true;
      selectLevel(4); addRecord();
      state.weather = w2;
      state.lat = 39.9080; state.lon = 116.4074; state.manualLocation = true;
      selectLevel(4); addRecord();
      const f = state.fusion;
      const last = state.records[state.records.length - 1];
      const pRel = last && f ? FUSION.rel(last.lat, last.lon, f.peak.lat, f.peak.lon) : null;
      const peakTip = document.querySelector('.peak-tip');
      const peakArrow = document.querySelector('.peak-wind-arrow');
      return JSON.stringify({
        records: state.records.length,
        visible: !document.getElementById('fusion').classList.contains('hidden'),
        text: document.getElementById('fusionText').innerText,
        conf: document.getElementById('fusionConf').innerText,
        hasHeat: !!state.heatmap && map.hasLayer(state.heatmap),
        hasPeakMarker: !!state.peakMarker && map.hasLayer(state.peakMarker),
        peak: f && f.peak,
        peakUpwindOfLast: !pRel || pRel.d < 1 ||
          FUSION.angDiff(pRel.brg, last.bearing) <= 90,
        peakWind: {
          hasLayer: !!state.peakWind && map.hasLayer(state.peakWind),
          // 地图上不再显示常驻文字标签（避免遮挡高概率热区）
          noTextLabel: !peakTip,
          // 地图泄漏点上保留风向箭头，方向=羽流去向（下风向）
          hasArrow: !!peakArrow,
          arrow: peakArrow ? peakArrow.style.transform : '',
        },
        area50: f && f.region50.area,
        area80: f && f.region80.area,
        notes: f && f.notes,
      });
    })()`));
    if (!report.fusion.peakUpwindOfLast) {
      throw new Error('最可能点不在最近记录的上风向: ' + JSON.stringify(report.fusion));
    }
    if (!report.fusion.peakWind.hasLayer ||
        !report.fusion.peakWind.noTextLabel ||
        !report.fusion.peakWind.hasArrow ||
        !/rotate\(270deg\)/.test(report.fusion.peakWind.arrow || '')) {
      throw new Error('最可能点应保留指向下风的羽流箭头且不显示地图文字标签: ' +
        JSON.stringify(report.fusion.peakWind));
    }
    await sleep(1200);
    await shot(cdp, '_e2e_fusion.png');
    await evalJs(cdp, 'focusFusion(); true');
    await sleep(800);
    report.fusionFocusZoom = await evalJs(cdp, 'map.getZoom()');
    report.heatToggle = JSON.parse(await evalJs(cdp, `(() => {
      toggleHeat();
      const off = { hasHeat: !!state.heatmap,
        btn: document.getElementById('btnFusionToggle').innerText };
      toggleHeat();
      const on = { hasHeat: !!state.heatmap && map.hasLayer(state.heatmap) };
      return JSON.stringify({ off, on });
    })()`));
    await evalJs(cdp, 'clearAll(); true');
    report.fusionAfterClear = JSON.parse(await evalJs(cdp,
      'JSON.stringify({records:state.records.length,' +
      'hidden:document.getElementById("fusion").classList.contains("hidden"),' +
      'hasHeat:!!state.heatmap})'));

    const surveyWeather = `{source:'手动输入', wind_speed_10m:2, wind_direction_10m:0,
      desc:'', temperature_2m:null, relative_humidity_2m:null, history:null}`;
    // 开始巡测即自动开启垂直风向横切引导：风 0°（北风）→ 横切轴 90°（东），
    // 从当前位置出发；下一点建议/气味梯度隐藏；保留泄漏点风向箭头但去掉地图文字；
    // 引导方向上每 15 m 用粉色小点标出落点
    report.autoCrosswind = JSON.parse(await evalJs(cdp, `(() => {
      clearAll();
      const o = { lat: 39.9042, lon: 116.4074 };
      const w1 = ${surveyWeather};
      const w2 = Object.assign({}, w1, { wind_direction_10m: 90 });
      // 先造出融合峰值与泄漏点风向箭头
      state.weather = w1; state.manualLocation = true;
      state.lat = o.lat; state.lon = o.lon;
      selectLevel(4); addRecord();
      state.weather = w2;
      state.lat = 39.9080; state.lon = 116.4074;
      selectLevel(4); addRecord();
      // 回到起点、北风 0° 开始巡测
      state.weather = w1;
      state.weatherAt = Date.now();
      state.manualLocation = true;
      state.lat = o.lat; state.lon = o.lon;
      startSurvey();
      if (state.survey && state.survey.watchId) {
        try { state.survey.watchId.cancel(); } catch (_) { /* 忽略 */ }
        state.survey.watchId = null;
      }
      const cw = state.crosswind;
      const dotLayers = state.cwDots ? state.cwDots.getLayers() : [];
      const dot0 = dotLayers[0] ? dotLayers[0].getLatLng() : null;
      const dotLast = dotLayers.length
        ? dotLayers[dotLayers.length - 1].getLatLng() : null;
      const d15 = GEO.destination(o.lat, o.lon, 90, CONFIG.crosswind.guideDotIntervalM);
      const d15disp = toDisp(d15[0], d15[1]);
      const dLast = GEO.destination(o.lat, o.lon, 90,
        CONFIG.crosswind.guideDotIntervalM * CONFIG.crosswind.guideDotCount);
      const dLastDisp = toDisp(dLast[0], dLast[1]);
      const peakArrow = document.querySelector('.peak-wind-arrow');
      const r = {
        survey: !!state.survey,
        cwOn: !!cw,
        axisBearing: cw && cw.axisBearing,
        side: cw && CROSSWIND.sideBearing(cw.axisBearing, cw.dirSign),
        cardVisible: !document.getElementById('crosswind').classList.contains('hidden'),
        btnText: document.getElementById('btnCrosswind').innerText,
        text: document.getElementById('crosswindText').innerText,
        lineStart: (() => {
          const p = state.cwLine.getLatLngs()[0];
          return { lat: p.lat, lng: p.lng };
        })(),
        curDisp: (() => {
          const p = toDisp(o.lat, o.lon);
          return { lat: p[0], lng: p[1] };
        })(),
        lineEnd: (() => {
          const p = state.cwLine.getLatLngs()[1];
          return { lat: p.lat, lng: p.lng };
        })(),
        arrowRotate: document.querySelector('.cw-arrow-glyph')
          .style.transform,
        recommendHidden: document.getElementById('recommend')
          .classList.contains('hidden'),
        gradientHidden: document.getElementById('surveyGrad')
          .classList.contains('hidden') && !state.gradientLayer,
        peakWindVisible: !!state.peakWind && map.hasLayer(state.peakWind),
        peakArrow: peakArrow ? peakArrow.style.transform : '',
        peakTipAbsent: !document.querySelector('.peak-tip'),
        dotCount: dotLayers.length,
        dot0: dot0 ? { lat: dot0.lat, lng: dot0.lng } : null,
        d15disp: { lat: d15disp[0], lng: d15disp[1] },
        dotLast: dotLast ? { lat: dotLast.lat, lng: dotLast.lng } : null,
        dLastDisp: { lat: dLastDisp[0], lng: dLastDisp[1] },
        toast: document.getElementById('toast').innerText,
      };
      stopSurvey();
      r.cleanedUp = !state.survey && !state.crosswind && !state.cwPending &&
        !state.cwDots;
      return JSON.stringify(r);
    })()`));
    const cwAuto = report.autoCrosswind;
    if (!cwAuto.survey || !cwAuto.cwOn || cwAuto.axisBearing !== 90 ||
        cwAuto.side !== 90 || !cwAuto.cardVisible || cwAuto.btnText !== '退出横切' ||
        !/从当前位置出发：请沿 东（90°）方向横移巡检/.test(cwAuto.text) ||
        !/与风向垂直/.test(cwAuto.text) ||
        Math.abs(cwAuto.lineStart.lat - cwAuto.curDisp.lat) > 1e-9 ||
        Math.abs(cwAuto.lineStart.lng - cwAuto.curDisp.lng) > 1e-9 ||
        !(cwAuto.lineEnd.lng > cwAuto.lineStart.lng) ||
        !/rotate\(90(\.0)?deg\)/.test(cwAuto.arrowRotate) ||
        !cwAuto.recommendHidden || !cwAuto.gradientHidden ||
        !cwAuto.peakWindVisible || !cwAuto.peakTipAbsent ||
        !/rotate\(270(\.0)?deg\)/.test(cwAuto.peakArrow || '') ||
        cwAuto.dotCount !== 8 ||
        !cwAuto.dot0 ||
        Math.abs(cwAuto.dot0.lat - cwAuto.d15disp.lat) > 1e-9 ||
        Math.abs(cwAuto.dot0.lng - cwAuto.d15disp.lng) > 1e-9 ||
        !cwAuto.dotLast ||
        Math.abs(cwAuto.dotLast.lat - cwAuto.dLastDisp.lat) > 1e-9 ||
        Math.abs(cwAuto.dotLast.lng - cwAuto.dLastDisp.lng) > 1e-9 ||
        !cwAuto.cleanedUp) {
      throw new Error('开始巡测后未自动从当前位置沿垂直风向引导: ' +
        JSON.stringify(cwAuto));
    }

    // 巡测：走动记录 3 个点（气味逐渐增强）→ 增强方向箭头 + 轨迹
    // 定位质量门控：巡测中若最近没有 ≤60 m 的 GPS 点，不应写入记录
    report.surveyGate = JSON.parse(await evalJs(cdp, `(() => {
      clearAll();
      startSurvey();
      stopCrosswind(false, true); // 本组验证普通巡测模式：先退出自动开启的横切引导
      state.weather = ${surveyWeather};
      state.manualLocation = false;
      clearFixBuffer();
      state.lat = 39.9042; state.lon = 116.4074;
      selectLevel(3);
      const before = state.records.length;
      addRecord();
      const res = {
        before, after: state.records.length,
        blocked: state.records.length === before,
        toast: document.getElementById('toast').innerText,
        warn: document.getElementById('warnText').innerText,
      };
      // 有稳定 GPS 点时应通过，并用精度加权位置记录（50 m 漂移点应被压低权重）
      pushFix(39.90400, 116.40740, 50);
      pushFix(39.90420, 116.40740, 10);
      pushFix(39.90420, 116.40740, 10);
      selectLevel(3);
      addRecord();
      const rec = state.records[state.records.length - 1];
      res.smoothLat = rec ? rec.lat : null;
      res.smoothAcc = rec ? rec.accuracy : null;
      res.recorded = state.records.length - before;
      stopSurvey();
      clearAll();
      return JSON.stringify(res);
    })()`));

    // 下一点建议：0 条 / 1 条 / 缺风三种状态
    const recStates = JSON.parse(await evalJs(cdp, `(() => {
      clearAll();
      startSurvey();
      stopCrosswind(false, true); // 本组验证普通巡测模式：先退出自动开启的横切引导
      state.weather = ${surveyWeather};
      state.lat = 39.9042; state.lon = 116.4074; state.manualLocation = true;
      const out = {};
      refreshRecommendation(true);
      out.zero = {
        reason: state.recommendation.result.reason,
        visible: !document.getElementById('recommend').classList.contains('hidden'),
        text: document.getElementById('recommendText').innerText,
        gain: document.getElementById('recommendGain').innerText,
        hasLine: !!state.recommendLine,
      };
      selectLevel(3); addRecord();
      refreshRecommendation(true);
      out.one = {
        ok: state.recommendation.result.ok,
        single: state.recommendation.single,
        visible: !document.getElementById('recommend').classList.contains('hidden'),
        gain: document.getElementById('recommendGain').innerText,
        text: document.getElementById('recommendText').innerText,
        hint: document.getElementById('recommendHint').innerText,
        hasLine: !!state.recommendLine && map.hasLayer(state.recommendLine),
        hasMarker: !!state.recommendMarker && map.hasLayer(state.recommendMarker),
      };
      state.weather = null;
      refreshRecommendation(true);
      out.noWind = {
        reason: state.recommendation.result.reason,
        text: document.getElementById('recommendText').innerText,
        hasLine: !!state.recommendLine,
      };
      stopSurvey();
      clearAll();
      return JSON.stringify(out);
    })()`));
    report.recommendStates = recStates;
    if (recStates.zero.reason !== 'no-records' || !recStates.zero.visible) {
      throw new Error('0 记录时建议状态错误: ' + JSON.stringify(recStates.zero));
    }
    if (!recStates.one.ok || !recStates.one.single ||
        !recStates.one.hasLine || !recStates.one.hasMarker) {
      throw new Error('单记录建议未出现: ' + JSON.stringify(recStates.one));
    }
    if (recStates.noWind.reason !== 'no-bearing' || recStates.noWind.hasLine) {
      throw new Error('缺风时建议未隐藏: ' + JSON.stringify(recStates.noWind));
    }

    const surveyActive = JSON.parse(await evalJs(cdp, `(() => {
      clearAll();
      startSurvey();
      stopCrosswind(false, true); // 本组验证普通巡测模式：先退出自动开启的横切引导
      const active = !!state.survey;
      const sid = state.survey && state.survey.id;
      state.weather = ${surveyWeather};
      state.lat = 39.9042; state.lon = 116.4074; state.manualLocation = true;
      selectLevel(2); addRecord();
      state.lat = 39.9062; state.lon = 116.4074;
      selectLevel(4); addRecord();
      state.lat = 39.9082; state.lon = 116.4074;
      selectLevel(5); addRecord();
      const g = state.survey && state.survey.gradient;
      return JSON.stringify({
        active,
        btn: document.getElementById('btnSurvey').innerText,
        records: state.records.length,
        tagged: state.records.every((r) => r.surveyId === sid),
        gradient: g,
        gradText: document.getElementById('surveyGrad').innerText,
        hasArrow: !!state.gradientLayer && map.hasLayer(state.gradientLayer),
        hasArrowHead: !!state.gradientMarker,
        bannerVisible: !document.getElementById('surveyBanner')
          .classList.contains('hidden'),
        bannerText: document.getElementById('surveyBannerText').innerText,
        cardOn: document.getElementById('survey').classList.contains('on'),
        btnOn: document.getElementById('btnSurvey').classList.contains('on'),
        toastText: document.getElementById('toast').innerText,
        toastShown: document.getElementById('toast').classList.contains('show'),
        recommendVisible: !document.getElementById('recommend')
          .classList.contains('hidden'),
        recommendOk: !!(state.recommendation &&
          state.recommendation.result && state.recommendation.result.ok),
        recommendGain: document.getElementById('recommendGain').innerText,
        recommendText: document.getElementById('recommendText').innerText,
        recommendHint: document.getElementById('recommendHint').innerText,
        recommendHasLine: !!state.recommendLine && map.hasLayer(state.recommendLine),
        recommendHasMarker: !!state.recommendMarker &&
          map.hasLayer(state.recommendMarker),
        recommendSampleCells: state.recommendation &&
          state.recommendation.result && state.recommendation.result.sampleCells,
        recommendMs: state.recommendation &&
          state.recommendation.result && state.recommendation.result.ms,
      });
    })()`));
    await sleep(800);
    await shot(cdp, '_e2e_survey.png');
    const surveyStopped = JSON.parse(await evalJs(cdp, `(() => {
      stopSurvey();
      return JSON.stringify({
        stopped: !state.survey,
        stopBtn: document.getElementById('btnSurvey').innerText,
        stopText: document.getElementById('surveyText').innerText,
        lastSurveyPoints: state.lastSurvey && state.lastSurvey.points,
        arrowAfterStop: !!state.gradientLayer && map.hasLayer(state.gradientLayer),
        bannerHidden: document.getElementById('surveyBanner')
          .classList.contains('hidden'),
        cardOff: !document.getElementById('survey').classList.contains('on'),
        stopToast: document.getElementById('toast').innerText,
        recommendHidden: document.getElementById('recommend')
          .classList.contains('hidden'),
        recommendLineGone: !state.recommendLine,
        recommendMarkerGone: !state.recommendMarker,
        recommendCleared: !state.recommendation,
      });
    })()`));
    report.survey = Object.assign(surveyActive, surveyStopped);
    if (!report.survey.recommendOk || !report.survey.recommendVisible ||
        !report.survey.recommendHasLine || !report.survey.recommendHasMarker) {
      throw new Error('巡测中下一点建议未生效');
    }
    if (!/^\+\d+%$/.test(report.survey.recommendGain)) {
      throw new Error('建议增益格式错误: ' + report.survey.recommendGain);
    }
    if (!report.survey.recommendHidden || !report.survey.recommendCleared ||
        !report.survey.recommendLineGone || !report.survey.recommendMarkerGone) {
      throw new Error('结束巡测后建议未清理');
    }

    // 风场历史：用固定响应验证解析与一致性计算
    report.windHistory = JSON.parse(await evalJs(cdp, `(async () => {
      const orig = window.fetch.bind(window);
      const now = Date.now();
      const times = [];
      for (let i = 5; i >= 0; i--) times.push(new Date(now - i * 3600e3).toISOString());
      window.fetch = (u, o) => String(u).includes('hourly=wind_speed_10m')
        ? Promise.resolve(new Response(JSON.stringify({ hourly: {
            time: times,
            wind_direction_10m: [270, 272, 268, 275, 271, 269],
            wind_speed_10m: [3, 3.2, 2.9, 3.1, 3, 3.3],
          } })))
        : orig(u, o);
      let h = null, err = null;
      try { h = await fetchWindHistory(39.9, 116.4); } catch (e) { err = e.message; }
      window.fetch = orig;
      return JSON.stringify({ h, err,
        sigma: h ? SURVEY.sigFromStability(h.R, h.meanSpeed) : null });
    })()`));

    // 稳定性联动：稳定风 → 默认 25°；不稳定风 → 放宽 + 融合提示
    report.stabilityLink = JSON.parse(await evalJs(cdp, `(() => {
      state.weather = { source: 'Open-Meteo', wind_speed_10m: 2.5,
        wind_direction_10m: 0, desc: '', temperature_2m: null,
        relative_humidity_2m: null,
        history: { meanDir: 326, R: 0.98, meanSpeed: 3, count: 6 } };
      state.lat = 39.9042; state.lon = 116.4074;
      selectLevel(4); addRecord();
      const stableSigma = state.records[state.records.length - 1].sigmaAng;
      state.weather.history = { meanDir: 200, R: 0.2, meanSpeed: 2, count: 6 };
      addRecord();
      const unstableSigma = state.records[state.records.length - 1].sigmaAng;
      renderWeather(state.weather);
      const hint = document.getElementById('windHint');
      const f = state.fusion;
      return JSON.stringify({
        stableSigma, unstableSigma,
        hintHidden: hint.classList.contains('hidden'),
        hintText: hint.innerText,
        records: state.records.length,
        conf: f && f.confidence,
        notes: f && f.notes,
      });
    })()`));

    // 对照评估：真值=峰值 → 命中；真值远离 → 不命中；评估可持久化
    report.evaluation = JSON.parse(await evalJs(cdp, `(() => {
      const f = state.fusion;
      const truth = { lat: f.peak.lat, lon: f.peak.lon };
      setEvalTruth(truth.lat, truth.lon);
      const pickOff = !state.evalPick;
      runEvaluation();
      const e1 = state.evals[state.evals.length - 1];
      setEvalTruth(truth.lat - 0.03, truth.lon); // 约 3.3 km 外
      runEvaluation();
      const e2 = state.evals[state.evals.length - 1];
      const stored = JSON.parse(localStorage.getItem('odor_evals_v1') || '[]');
      return JSON.stringify({
        pickOff,
        hit50: e1.hit50, hit80: e1.hit80, pPeak: e1.p,
        farHit80: e2.hit80, farHit50: e2.hit50,
        evalCount: state.evals.length,
        storedCount: stored.length,
        text: document.getElementById('evalText').innerText,
        hasMarker: !!state.evalMarker && map.hasLayer(state.evalMarker),
        hasLine: !!state.evalLine && map.hasLayer(state.evalLine),
        runDisabled: document.getElementById('btnEvalRun').disabled,
      });
    })()`));

    // 评估选点：点地图 → GCJ 反算为 WGS 真值
    report.evalPickClick = JSON.parse(await evalJs(cdp, `(() => {
      startEvalPick();
      const picking = state.evalPick;
      const t = wgs84ToGcj02(39.9070, 116.4130);
      map.fire('click', { latlng: L.latLng(t[0], t[1]) });
      return JSON.stringify({
        picking, pickOff: !state.evalPick,
        lat: state.evalTruth && state.evalTruth.lat,
        lon: state.evalTruth && state.evalTruth.lon,
      });
    })()`));

    // 导出：直接验证纯函数输出
    report.exports = JSON.parse(await evalJs(cdp, `(() => {
      const csv = EXPORTERS.recordsToCsv(state.records);
      const g = state.lastSurvey && state.lastSurvey.gradient;
      const gj = JSON.parse(EXPORTERS.recordsToGeoJson(state.records, state.fusion,
        { gradient: g, lat: state.lastSurvey.lat, lon: state.lastSurvey.lon }));
      const ecsv = EXPORTERS.evalsToCsv(state.evals);
      return JSON.stringify({
        csvLines: csv.trim().split(/\\r?\\n/).length,
        csvHeader: csv.slice(1, 30),
        geojsonFeatures: gj.features.length,
        kinds: gj.features.map((f) => f.properties.kind),
        evalLines: ecsv.trim().split(/\\r?\\n/).length,
        hasButtons: !!document.getElementById('btnExportCsv') &&
          !!document.getElementById('btnExportGeo'),
      });
    })()`));

    // 刷新页面：记录、融合热区、评估历史应从本机恢复
    const beforeReload = await evalJs(cdp, 'state.records.length');
    await cdp.send('Page.navigate', {
      url: BASE + (BASE.includes('?') ? '&' : '?') + 't=' + Date.now(),
    });
    let loaded = -1;
    for (let i = 0; i < 30; i++) {
      try {
        loaded = await evalJs(cdp,
          'typeof state !== "undefined" && state.records ? state.records.length : -1');
        if (loaded >= 0 && loaded === beforeReload) break;
      } catch (_) { /* 页面还在重载 */ }
      await sleep(500);
    }
    await sleep(1500);
    report.persistence = JSON.parse(await evalJs(cdp, `JSON.stringify({
      beforeReload: ${beforeReload},
      records: state.records.length,
      fusionVisible: !document.getElementById('fusion').classList.contains('hidden'),
      hasHeat: !!state.heatmap && map.hasLayer(state.heatmap),
      hasPeak: !!state.peakMarker && map.hasLayer(state.peakMarker),
      evals: state.evals.length,
      evalText: document.getElementById('evalText').innerText,
      sessionRecords: (JSON.parse(localStorage.getItem('odor_session_v1') || '{}')
        .records || []).length,
    })`));
    await shot(cdp, '_e2e_restore.png');

    // 滚动到底部：检查导出/评估卡片与记录删除按钮
    await evalJs(cdp, 'document.getElementById("sheet").scrollTop = 1e6; true');
    await sleep(400);
    await shot(cdp, '_e2e_tools.png');

    // 真实点击导出按钮：必须出现面板内结果 + 顶部浮层，并真的产出文件
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge_dl_'));
    let downloadCdpOk = true;
    try {
      await cdp.send('Page.setDownloadBehavior', {
        behavior: 'allow', downloadPath: dlDir,
      });
    } catch (_) {
      try {
        await cdp.send('Browser.setDownloadBehavior', {
          behavior: 'allow', downloadPath: dlDir,
        });
      } catch (_) {
        downloadCdpOk = false;
      }
    }

    async function readDownloaded(ext, exclude = new Set()) {
      for (let i = 0; i < 40; i++) {
        const files = fs.readdirSync(dlDir)
          .filter((f) => f.endsWith(ext) && !f.endsWith('.crdownload') &&
            !exclude.has(f));
        if (files.length) {
          const p = path.join(dlDir, files[0]);
          return { name: files[0], text: fs.readFileSync(p, 'utf8') };
        }
        await sleep(250);
      }
      return null;
    }

    const exportClick = { cdpOk: downloadCdpOk };
    await evalJs(cdp, 'document.getElementById("btnExportCsv").click(); true');
    await sleep(400);
    exportClick.noteVisible = await evalJs(cdp,
      '!document.getElementById("exportNote").classList.contains("hidden")');
    exportClick.noteText = await evalJs(cdp,
      'document.getElementById("exportNoteText").innerText');
    exportClick.toastText = await evalJs(cdp,
      'document.getElementById("toast").innerText');
    exportClick.toastShown = await evalJs(cdp,
      'document.getElementById("toast").classList.contains("show")');
    const csvFile = await readDownloaded('.csv');
    exportClick.csv = csvFile && {
      name: csvFile.name,
      bom: csvFile.text.charCodeAt(0) === 0xFEFF,
      header: csvFile.text.replace(/^﻿/, '').split(/\r?\n/)[0],
      lines: csvFile.text.trim().split(/\r?\n/).length,
    };

    await evalJs(cdp, 'document.getElementById("btnExportGeo").click(); true');
    const geoFile = await readDownloaded('.geojson');
    let geoFeatures = null;
    try {
      geoFeatures = geoFile ? JSON.parse(geoFile.text).features.length : null;
    } catch (_) { geoFeatures = -1; }
    exportClick.geojson = geoFile && {
      name: geoFile.name,
      features: geoFeatures,
    };

    await evalJs(cdp, 'toggleEvalPanel(); document.getElementById("btnEvalExport").click(); true');
    const evalFile = await readDownloaded('.csv',
      new Set([csvFile && csvFile.name].filter(Boolean)));
    exportClick.evalCsv = evalFile && {
      name: evalFile.name,
      lines: evalFile.text.trim().split(/\r?\n/).length,
      changed: evalFile.name !== (csvFile && csvFile.name),
    };
    report.exportClick = exportClick;
    await evalJs(cdp,
      'document.getElementById("exportNote").scrollIntoView({block:"center"}); true');
    await sleep(400);
    await shot(cdp, '_e2e_export.png');

    // 复制兜底：真实手势点击 + 剪贴板权限，验证能复制成功
    try {
      await cdp.send('Page.bringToFront');
      await cdp.send('Browser.grantPermissions', {
        origin: new URL(BASE).origin,
        permissions: ['geolocation', 'clipboardReadWrite', 'clipboardSanitizedWrite'],
      });
    } catch (_) { /* 权限 API 不可用则走 execCommand 兜底 */ }
    await trustedClick(cdp, '#btnExportCopy');
    await sleep(900);
    exportClick.copyNote = await evalJs(cdp,
      'document.getElementById("exportNoteText").innerText');
    exportClick.copyToast = await evalJs(cdp,
      'document.getElementById("toast").innerText');

    // 恢复后删除单条记录 → 融合与本机会话同步更新
    report.deleteRecord = JSON.parse(await evalJs(cdp, `(() => {
      const before = state.records.length;
      removeRecord(state.records[0].id);
      const stored = JSON.parse(localStorage.getItem('odor_session_v1') || '{}');
      return JSON.stringify({
        before, after: state.records.length,
        stored: (stored.records || []).length,
        fusionVisible: !document.getElementById('fusion').classList.contains('hidden'),
      });
    })()`));
    await evalJs(cdp, 'clearAll(); true');
    report.afterNewTestsClear = await evalJs(cdp, 'state.records.length');

    // 没有记录时点导出：必须给出可见的错误提示，而不是“没动静”
    await evalJs(cdp, 'document.getElementById("btnExportCsv").click(); true');
    report.emptyExport = JSON.parse(await evalJs(cdp, `JSON.stringify({
      noteVisible: !document.getElementById('exportNote').classList.contains('hidden'),
      isErr: document.getElementById('exportNote').classList.contains('err'),
      noteText: document.getElementById('exportNoteText').innerText,
      toastText: document.getElementById('toast').innerText,
      toastShown: document.getElementById('toast').classList.contains('show'),
    })`));

    // 备源链路模拟：让 Open-Meteo 失败，应自动落到 wttr.in
    report.fallback = JSON.parse(await evalJs(cdp, `(async () => {
      const orig = window.fetch.bind(window);
      window.fetch = (u, o) => String(u).includes('api.open-meteo.com')
        ? Promise.reject(new Error('模拟主源故障')) : orig(u, o);
      state.weather = null; state.weatherAt = 0;
      await refreshWeather(true);
      const res = {
        source: state.weather && state.weather.source,
        text: document.getElementById('weatherText').innerText,
      };
      window.fetch = orig;
      return JSON.stringify(res);
    })()`));

    // 全部失败：应提示并展开手动输入
    report.allFail = JSON.parse(await evalJs(cdp, `(async () => {
      const orig = window.fetch.bind(window);
      window.fetch = () => Promise.reject(new Error('模拟断网'));
      state.weather = null; state.weatherAt = 0;
      await refreshWeather(true);
      const res = {
        weather: state.weather,
        text: document.getElementById('weatherText').innerText,
        manualVisible: !document.getElementById('manual').classList.contains('hidden'),
        warn: document.getElementById('warnText').innerText,
      };
      window.fetch = orig;
      return JSON.stringify(res);
    })()`));

    // 低精度定位：应明确提示「精度较低」并引导手动校正
    // （前面的剪贴板授权会重置 origin 权限，这里重新授予定位权限）
    try {
      await cdp.send('Browser.grantPermissions', {
        origin: new URL(BASE).origin,
        permissions: ['geolocation'],
      });
    } catch (_) { /* 旧 Edge 忽略 */ }
    await cdp.send('Emulation.setGeolocationOverride', {
      latitude: 39.9042, longitude: 116.4074, accuracy: 500,
    });
    await evalJs(cdp, 'locate(); true');
    await sleep(2500);
    report.poorAccuracy = JSON.parse(await evalJs(cdp, `JSON.stringify({
      text: document.getElementById('locText').innerText,
      poor: document.getElementById('locText').classList.contains('poor'),
      acc: state.accuracy, err: state.lastGeoError, dbg: state.geoDebug,
      fix: fixBuf.length, gs: geoSession,
      warn: document.getElementById('warnText').innerText,
      warnHidden: document.getElementById('warnText').classList.contains('hidden'),
    })`));
    await evalJs(cdp, 'stopGeoWatch(); true');

    // 位置校准：点地图真实位置 → 保存本机偏移 → 新 GPS 自动套用 → 可清除
    report.calibration = JSON.parse(await evalJs(cdp, `(() => {
      toggleCalibration();
      const started = state.calibrating;
      const raw = state.lastRawFix;
      const g = wgs84ToGcj02(raw.lat + 0.0027, raw.lon); // 真实位置在 GPS 以北约 300 m
      map.fire('click', { latlng: L.latLng(g[0], g[1]) });
      const saved = localStorage.getItem('odor_calib_v1');
      const d = state.calib;
      applyFix(raw.lat, raw.lon, 20); // 下一次 GPS 应自动套用偏移
      const text = document.getElementById('locText').innerText;
      toggleCalibration(); // 清除
      return JSON.stringify({
        started,
        saved: saved ? JSON.parse(saved) : null,
        dLat: d && d.dLat, dLon: d && d.dLon,
        text,
        cleared: state.calib,
        lsAfter: localStorage.getItem('odor_calib_v1'),
        btn: document.getElementById('btnCalib').textContent,
      });
    })()`));

    // 地图点击 → GCJ-02 反算为 WGS-84
    const { gcj02ToWgs84, wgs84ToGcj02 } = require('../js/coords.js');
    await evalJs(cdp, 'map.fire("click", {latlng: L.latLng(39.9070, 116.4130)}); true');
    await sleep(400);
    const got = JSON.parse(await evalJs(cdp, 'JSON.stringify({lat:state.lat, lon:state.lon})'));
    const exp = gcj02ToWgs84(39.9070, 116.4130);
    report.clickInverseOk =
      Math.abs(got.lat - exp[0]) < 1e-6 && Math.abs(got.lon - exp[1]) < 1e-6;
    report.clickInverse = { got, expected: { lat: exp[0], lon: exp[1] } };

    // 「重新定位」应把地图移到新位置（回归：曾只移动蓝点、地图不动）
    await cdp.send('Emulation.setGeolocationOverride', {
      latitude: 31.2304, longitude: 121.4737, accuracy: 12, // 上海
    });
    // 先把地图缩放到别处再定位：曾因缩放动画进行中 setView 被 Leaflet 吞掉而不跟随。
    // 这里还要验证蓝点真的落在「底部面板上方」的可见地图区域（不能只查地图中心）。
    await evalJs(cdp, 'map.setView([39.9042, 116.4074], 13); locate(); true');
    let recOk = false;
    let recDot = null;
    for (let i = 0; i < 30; i++) {
      await sleep(400);
      recDot = JSON.parse(await evalJs(cdp, `(() => {
        if (state.lat == null) return JSON.stringify(null);
        const d = toDisp(state.lat, state.lon);
        const p = map.latLngToContainerPoint(L.latLng(d[0], d[1]));
        return JSON.stringify({
          lat: state.lat, lon: state.lon, x: p.x, y: p.y,
          w: map.getSize().x, h: map.getSize().y,
          zoom: map.getZoom(),
          sheet: document.getElementById('sheet').offsetHeight,
          top: document.getElementById('topbar').offsetHeight,
          center: map.getCenter(),
        });
      })()`));
      if (!recDot) continue;
      const inLat = Math.abs(recDot.lat - 31.2304) < 0.001 &&
        Math.abs(recDot.lon - 121.4737) < 0.001;
      const dotVisible = recDot.x >= 0 && recDot.x <= recDot.w &&
        recDot.y >= recDot.top && recDot.y <= recDot.h - recDot.sheet - 10;
      if (inLat && dotVisible && recDot.zoom >= 14) {
        recOk = true;
        break;
      }
    }
    const recZoom = recDot ? recDot.zoom : null;
    await evalJs(cdp, 'stopGeoWatch(); true');
    await cdp.send('Emulation.setGeolocationOverride', {
      latitude: 39.9042, longitude: 116.4074, accuracy: 15,
    });
    await evalJs(cdp, 'setLocation(39.9042, 116.4074, 15); true');
    report.recenter = { ok: recOk, dot: recDot };
    if (!recOk || recZoom < 14) {
      throw new Error('重新定位后地图未把蓝点移到面板上方的可见区域: ' +
        JSON.stringify(report.recenter));
    }

    // 坐标基准自检：天安门 WGS-84 转换后应落在高德图上的天安门
    const tam = wgs84ToGcj02(39.908692, 116.397477);
    await evalJs(cdp,
      `map.setView([${tam[0] - 0.0015}, ${tam[1]}], 17); ` +
      `L.circleMarker([${tam[0]}, ${tam[1]}], {radius:8,color:'#ffdd00',weight:3,` +
      `fillColor:'#ffdd00',fillOpacity:1}).addTo(map); true`);
    await sleep(3000);
    await shot(cdp, '_e2e_landmark.png');
    report.landmarkGcj = { lat: tam[0], lon: tam[1] };

    // 横切引导：风 270°（西风）→ 横切轴 0°（向北）；等级剖面 1/3/5/4/2 + 50 m 没闻到
    const cwWeather = `{source:'手动输入', wind_speed_10m:2.5, wind_direction_10m:270,
      desc:'', temperature_2m:null, relative_humidity_2m:null, history:null}`;
    report.crosswind = JSON.parse(await evalJs(cdp, `(() => {
      clearAll();
      const o = { lat: 39.9042, lon: 116.4074 };
      // 故意先不给风：验证未巡测时点「横切引导」会自动开始巡测并等待风向
      state.weather = null;
      state.weatherAt = Date.now(); // 阻止测试期间真实天气请求覆盖手动风
      state.manualLocation = true;
      state.lat = o.lat; state.lon = o.lon;
      const btnDisabledBefore = document.getElementById('btnCrosswind').disabled;
      startCrosswind();
      const surveyAutoStarted = !!state.survey;
      const pendingNoWind = state.cwPending && !state.crosswind;
      const pendingUi = {
        btnText: document.getElementById('btnCrosswind').innerText,
        manualVisible: !document.getElementById('manual').classList.contains('hidden'),
        warn: document.getElementById('warnText').innerText,
        surveyText: document.getElementById('surveyText').innerText,
      };
      // 冻结测试定位：后面手工设置 record 位置，别让 GPS watch 把它们拉回起点
      if (state.survey && state.survey.watchId) {
        try { state.survey.watchId.cancel(); } catch (_) { /* 忽略 */ }
        state.survey.watchId = null;
      }
      // 手输风（西风 270°）后应自动开启横切
      document.getElementById('mwDir').value = '270';
      document.getElementById('mwSpd').value = '2.5';
      applyManualWind();
      const cw = state.crosswind;
      const started = {
        surveyAutoStarted, btnDisabledBefore, pendingNoWind, pendingUi,
        cwOn: !!cw,
        axisBearing: cw && cw.axisBearing,
        cardVisible: !document.getElementById('crosswind').classList.contains('hidden'),
        btnText: document.getElementById('btnCrosswind').innerText,
        btnOn: document.getElementById('btnCrosswind').classList.contains('on'),
        hasLine: !!state.cwLine && map.hasLayer(state.cwLine),
        hasOrigin: !!state.cwOrigin && map.hasLayer(state.cwOrigin),
        hasArrow: !!state.cwArrow && map.hasLayer(state.cwArrow),
        recommendHidden: document.getElementById('recommend')
          .classList.contains('hidden'),
        recommendationCleared: !state.recommendation,
        text: document.getElementById('crosswindText').innerText,
        hasDirArrow: !!document.querySelector('#crosswindText .cw-dir-arrow svg'),
        dirArrowRotate: document.querySelector('#crosswindText .cw-dir-arrow')
          .style.transform,
        mapArrowSvg: !!document.querySelector('.cw-arrow-glyph svg'),
        lineStart: (() => {
          const p = state.cwLine.getLatLngs()[0];
          return { lat: p.lat, lng: p.lng };
        })(),
        curDisp: (() => {
          const p = toDisp(o.lat, o.lon);
          return { lat: p[0], lng: p[1] };
        })(),
        lineEnd: (() => {
          const p = state.cwLine.getLatLngs()[1];
          return { lat: p.lat, lng: p.lng };
        })(),
        arrowAhead: (() => {
          const a = GEO.destination(o.lat, o.lon, 0, CONFIG.crosswind.arrowAheadM);
          const d = toDisp(a[0], a[1]);
          return { lat: d[0], lng: d[1] };
        })(),
        arrowLatLng: (() => {
          const p = state.cwArrow.getLatLng();
          return { lat: p.lat, lng: p.lng };
        })(),
      };
      // —— 实时导航：引导线/箭头从当前位置出发；顺风漂移只作信息提示 ——
      const down = GEO.destination(o.lat, o.lon, 90, 40); // 西风 270° 的下风侧（东）40 m
      state.lat = down[0]; state.lon = down[1];
      refreshCrosswind();
      const devText = document.getElementById('crosswindText').innerText;
      const devWarnOn = document.querySelectorAll('#crosswindText .crosswind-warn').length;
      const devLineStart = (() => {
        const p = state.cwLine.getLatLngs()[0];
        return { lat: p.lat, lng: p.lng };
      })();
      const devCurDisp = (() => {
        const p = toDisp(down[0], down[1]);
        return { lat: p[0], lng: p[1] };
      })();
      const devLineEnd = (() => {
        const p = state.cwLine.getLatLngs()[1];
        return { lat: p.lat, lng: p.lng };
      })();
      const devArrow = (() => {
        const p = state.cwArrow.getLatLng();
        return { lat: p.lat, lng: p.lng };
      })();
      const devArrowAhead = (() => {
        const a = GEO.destination(down[0], down[1], 0, CONFIG.crosswind.arrowAheadM);
        const d = toDisp(a[0], a[1]);
        return { lat: d[0], lng: d[1] };
      })();
      const west30 = GEO.destination(down[0], down[1], 270, 30);
      state.survey.trail = [[west30[0], west30[1], Date.now()]];
      refreshCrosswind();
      const walkText = document.getElementById('crosswindText').innerText;
      state.lat = o.lat; state.lon = o.lon;
      state.survey.trail = [];
      refreshCrosswind();
      const resetText = document.getElementById('crosswindText').innerText;
      // 风向变化超过 15°：旧横切方向不再垂直于当前风向 → 必须停用方向引导、只提示重新开始
      state.weather.wind_direction_10m = 290;
      refreshCrosswind();
      const staleText = document.getElementById('crosswindText').innerText;
      const staleLineOpacity = state.cwLine.options.opacity;
      const staleArrowOpacity = state.cwArrow.options.opacity;
      const staleDots = state.cwDots ? state.cwDots.getLayers().length : 0;
      state.weather.wind_direction_10m = 270;
      refreshCrosswind();
      const restoredLineOpacity = state.cwLine.options.opacity;
      const restoredArrowOpacity = state.cwArrow.options.opacity;
      const restoredDots = state.cwDots ? state.cwDots.getLayers().length : 0;
      const nav = {
        devText, devWarnOn, devLineStart, devCurDisp, devLineEnd, devArrow,
        devArrowAhead, walkText, resetText, staleText, staleLineOpacity,
        staleArrowOpacity, staleDots, restoredLineOpacity, restoredArrowOpacity,
        restoredDots,
      };
      const push = (dist, level) => {
        const p = GEO.destination(o.lat, o.lon, 0, dist);
        state.lat = p[0]; state.lon = p[1];
        selectLevel(level);
        addRecord();
      };
      push(0, 1); push(10, 3); push(20, 5); push(30, 4); push(40, 2);
      const p50 = GEO.destination(o.lat, o.lon, 0, 50);
      state.lat = p50[0]; state.lon = p50[1];
      addNoSmell();
      refreshCrosswind();
      const a = state.crosswind.analysis;
      const prof = document.getElementById('crosswindProfile');
      const analyzed = {
        status: a.status,
        maxLevel: a.maxLevel,
        peakLevel: a.peak && a.peak.level,
        peakCross: a.peak && a.peak.cross,
        samples: a.samples.length,
        odorBars: prof.querySelectorAll('.cw-bar').length,
        peakBars: prof.querySelectorAll('.cw-bar.peak').length,
        ticks: prof.querySelectorAll('.cw-tick').length,
        peakLine: prof.querySelectorAll('.cw-peak-line').length,
        text: document.getElementById('crosswindText').innerText,
        badge: document.getElementById('crosswindBadge').innerText,
        hasPeakMarker: !!state.cwPeak && map.hasLayer(state.cwPeak),
        // 横切中保留泄漏点风向箭头，但地图上不显示常驻文字标签
        peakWindVisible: !!state.peakWind && map.hasLayer(state.peakWind),
        peakTipAbsent: !document.querySelector('.peak-tip'),
        dotCount: state.cwDots ? state.cwDots.getLayers().length : 0,
        hasFusion: !!state.fusion && !state.fusion.error,
        recommendStillHidden: document.getElementById('recommend')
          .classList.contains('hidden'),
        gradientHidden: document.getElementById('surveyGrad')
          .classList.contains('hidden') && !state.gradientLayer,
        // 走完剖面后：引导线起点仍应贴着用户当前位置（p50 在正北 50 m）
        lineStart: (() => {
          const p = state.cwLine.getLatLngs()[0];
          return { lat: p.lat, lng: p.lng };
        })(),
        curDisp: (() => {
          const p = toDisp(state.lat, state.lon);
          return { lat: p[0], lng: p[1] };
        })(),
      };
      return JSON.stringify({ started, nav, analyzed });
    })()`));

    const cwStarted = report.crosswind.started;
    const cwNav = report.crosswind.nav;
    const cwAnalyzed = report.crosswind.analyzed;
    if (!cwStarted.surveyAutoStarted || cwStarted.btnDisabledBefore ||
        !cwStarted.pendingNoWind || cwStarted.pendingUi.btnText !== '取消横切' ||
        !cwStarted.pendingUi.manualVisible ||
        !/风向/.test(cwStarted.pendingUi.warn) ||
        !/横切准备中/.test(cwStarted.pendingUi.surveyText) ||
        cwStarted.btnText !== '退出横切' || !cwStarted.cwOn ||
        cwStarted.axisBearing !== 0) {
      throw new Error('横切引导自动开启/待风流程错误: ' + JSON.stringify(cwStarted));
    }
    if (!cwStarted.cardVisible || !cwStarted.hasLine || !cwStarted.hasOrigin ||
        !cwStarted.hasArrow) {
      throw new Error('横切引导 UI/图层缺失: ' + JSON.stringify(cwStarted));
    }
    // 实时导航横幅：从当前位置出发「请沿 北（0°）方向横移巡检」+ 旋转方向箭头 + 垂直风向说明
    if (!/从当前位置出发：请沿 北（0°）方向横移巡检/.test(cwStarted.text) ||
        !/与风向垂直/.test(cwStarted.text) ||
        !/西风 270°/.test(cwStarted.text) ||
        !/粉色虚线\/箭头每次从你当前位置的蓝点画出/.test(cwStarted.text) ||
        !cwStarted.hasDirArrow ||
        !/rotate\(0(\.0)?deg\)/.test(cwStarted.dirArrowRotate) ||
        !cwStarted.mapArrowSvg) {
      throw new Error('横切实时导航方向横幅错误: ' + JSON.stringify(cwStarted));
    }
    // 开启瞬间：粉色引导线起点=当前位置（蓝点），终点在正北，箭头在当前位置正北 60 m
    if (Math.abs(cwStarted.lineStart.lat - cwStarted.curDisp.lat) > 1e-9 ||
        Math.abs(cwStarted.lineStart.lng - cwStarted.curDisp.lng) > 1e-9 ||
        !(cwStarted.lineEnd.lat > cwStarted.lineStart.lat) ||
        Math.abs(cwStarted.arrowLatLng.lat - cwStarted.arrowAhead.lat) > 1e-9 ||
        Math.abs(cwStarted.arrowLatLng.lng - cwStarted.arrowAhead.lng) > 1e-9) {
      throw new Error('横切引导线未从当前位置出发: ' + JSON.stringify(cwStarted));
    }
    // 漂移 40 m 到东侧（下风）后：引导线/箭头应改从新当前位置出发，仍然朝北，
    // 不再出现旧的「偏离横切线 → 挪回虚线」指令
    if (!/相对初始横切面/.test(cwNav.devText) || !/下风侧 40 米/.test(cwNav.devText) ||
        !/引导起点仍为\s*当前位置/.test(cwNav.devText) ||
        /偏离横切线/.test(cwNav.devText) || /挪回/.test(cwNav.devText) ||
        /请向/.test(cwNav.devText) ||
        cwNav.devWarnOn < 1) {
      throw new Error('横切当前位置引导/漂移提示错误: ' + JSON.stringify(cwNav));
    }
    if (Math.abs(cwNav.devLineStart.lat - cwNav.devCurDisp.lat) > 1e-9 ||
        Math.abs(cwNav.devLineStart.lng - cwNav.devCurDisp.lng) > 1e-9 ||
        !(cwNav.devLineEnd.lat > cwNav.devLineStart.lat) ||
        Math.abs(cwNav.devArrow.lat - cwNav.devArrowAhead.lat) > 1e-9 ||
        Math.abs(cwNav.devArrow.lng - cwNav.devArrowAhead.lng) > 1e-9) {
      throw new Error('移动后横切引导线未重新锚定到当前位置: ' + JSON.stringify(cwNav));
    }
    if (!/顺着风向走/.test(cwNav.walkText) ||
        !/当前行进方向（东 90°）/.test(cwNav.walkText) ||
        !/请从当前位置转向 北（0°）/.test(cwNav.walkText)) {
      throw new Error('横切顺风行进提醒错误: ' + JSON.stringify(cwNav));
    }
    if (/偏离横切线/.test(cwNav.resetText) || /挪回/.test(cwNav.resetText) ||
        /顺着风向走/.test(cwNav.resetText) ||
        !/从当前位置出发：请沿 北（0°）方向横移巡检/.test(cwNav.resetText) ||
        !/引导起点：\s*当前位置/.test(cwNav.resetText)) {
      throw new Error('横切导航复位错误: ' + JSON.stringify(cwNav));
    }
    // 风向变化 20° 后：不得再给出旧方向（北 0°）的行走引导，箭头停用
    if (!/风向已变化/.test(cwNav.staleText) || !/重新开始/.test(cwNav.staleText) ||
        /请沿/.test(cwNav.staleText) || /转向/.test(cwNav.staleText) ||
        cwNav.staleLineOpacity !== 0 || cwNav.staleArrowOpacity !== 0 ||
        cwNav.staleDots !== 0) {
      throw new Error('风向变化后仍在沿旧方向引导: ' + JSON.stringify(cwNav));
    }
    if (!(cwNav.restoredLineOpacity > 0) || !(cwNav.restoredArrowOpacity > 0) ||
        cwNav.restoredDots !== 8) {
      throw new Error('风向恢复后横切箭头/落点未恢复: ' + JSON.stringify(cwNav));
    }
    if (!cwStarted.recommendHidden || !cwStarted.recommendationCleared) {
      throw new Error('横切期间「下一点建议」未隐藏: ' + JSON.stringify(cwStarted));
    }
    if (cwAnalyzed.status !== 'crossed' || cwAnalyzed.peakLevel !== 5 ||
        Math.abs(cwAnalyzed.peakCross - 20) > 1.5) {
      throw new Error('横切峰值/穿羽流判定错误: ' + JSON.stringify(cwAnalyzed));
    }
    if (cwAnalyzed.odorBars !== 5 || cwAnalyzed.peakBars !== 1 ||
        cwAnalyzed.ticks !== 1 || cwAnalyzed.peakLine !== 1) {
      throw new Error('横切剖面渲染错误: ' + JSON.stringify(cwAnalyzed));
    }
    if (!cwAnalyzed.hasPeakMarker || !/已穿过/.test(cwAnalyzed.text) ||
        !/已穿过/.test(cwAnalyzed.badge)) {
      throw new Error('横切峰值点/文案错误: ' + JSON.stringify(cwAnalyzed));
    }
    if (!/与风向垂直/.test(cwAnalyzed.text)) {
      throw new Error('横切指引未强调垂直风向: ' + cwAnalyzed.text);
    }
    if (/沿上风方向|追源|挪回|偏离横切线|请向/.test(cwAnalyzed.text)) {
      throw new Error('横切文案出现非垂直风向的行走引导: ' + cwAnalyzed.text);
    }
    if (!/可点「掉头」沿垂直风向原路复测/.test(cwAnalyzed.text)) {
      throw new Error('穿过羽流后的文案应只保留垂直风向引导: ' + cwAnalyzed.text);
    }
    if (!cwAnalyzed.hasFusion || !cwAnalyzed.peakWindVisible ||
        !cwAnalyzed.peakTipAbsent || cwAnalyzed.dotCount !== 8) {
      throw new Error('横切中应保留风向箭头、去掉地图文字并标出引导落点: ' + JSON.stringify({
        hasFusion: cwAnalyzed.hasFusion, peakWindVisible: cwAnalyzed.peakWindVisible,
        peakTipAbsent: cwAnalyzed.peakTipAbsent, dotCount: cwAnalyzed.dotCount,
      }));
    }
    if (!cwAnalyzed.recommendStillHidden) {
      throw new Error('横切记录后「下一点建议」又出现了');
    }
    if (!cwAnalyzed.gradientHidden) {
      throw new Error('横切期间气味梯度箭头未隐藏');
    }
    if (Math.abs(cwAnalyzed.lineStart.lat - cwAnalyzed.curDisp.lat) > 1e-9 ||
        Math.abs(cwAnalyzed.lineStart.lng - cwAnalyzed.curDisp.lng) > 1e-9) {
      throw new Error('剖面记录后横切引导线未跟随当前位置: ' + JSON.stringify({
        lineStart: cwAnalyzed.lineStart, curDisp: cwAnalyzed.curDisp,
      }));
    }

    await evalJs(cdp,
      'document.getElementById("crosswind").scrollIntoView({block:"center"}); true');
    await sleep(800);
    await shot(cdp, '_e2e_crosswind.png');

    report.crosswindLifecycle = JSON.parse(await evalJs(cdp, `(() => {
      const curDispLife = (() => {
        const p = toDisp(state.lat, state.lon);
        return { lat: p[0], lng: p[1] };
      })();
      const before = {
        dirSign: state.crosswind.dirSign,
        linePt: state.cwLine.getLatLngs()[1],
        lineStart: state.cwLine.getLatLngs()[0],
        dot0: state.cwDots.getLayers()[0].getLatLng(),
      };
      flipCrosswind();
      const after = {
        dirSign: state.crosswind.dirSign,
        linePt: state.cwLine.getLatLngs()[1],
        lineStart: state.cwLine.getLatLngs()[0],
        dot0: state.cwDots.getLayers()[0].getLatLng(),
        arrowLatLng: state.cwArrow.getLatLng(),
        arrow: !!state.cwArrow && map.hasLayer(state.cwArrow),
        text: document.getElementById('crosswindText').innerText,
        dirArrow: document.querySelector('#crosswindText .cw-dir-arrow')
          .style.transform,
        mapArrow: document.querySelector('.cw-arrow-glyph').style.transform,
        toast: document.getElementById('toast').innerText,
      };
      before.lineStart = { lat: before.lineStart.lat, lng: before.lineStart.lng };
      after.lineStart = { lat: after.lineStart.lat, lng: after.lineStart.lng };
      before.dot0 = { lat: before.dot0.lat, lng: before.dot0.lng };
      after.dot0 = { lat: after.dot0.lat, lng: after.dot0.lng };
      after.arrowLatLng = { lat: after.arrowLatLng.lat, lng: after.arrowLatLng.lng };
      stopSurvey();
      return JSON.stringify({
        before, after, curDispLife,
        stopped: !state.survey && !state.crosswind,
        cardHidden: document.getElementById('crosswind')
          .classList.contains('hidden'),
        lineGone: !state.cwLine,
        dotsGone: !state.cwDots,
        peakGone: !state.cwPeak,
        peakWindRestored: !!state.peakWind && map.hasLayer(state.peakWind),
        btnDisabled: document.getElementById('btnCrosswind').disabled,
        btnNeedSurvey: document.getElementById('btnCrosswind')
          .classList.contains('need-survey'),
        btnText: document.getElementById('btnCrosswind').innerText,
      });
    })()`));

    const cwf = report.crosswindLifecycle;
    if (cwf.before.dirSign !== 1 || cwf.after.dirSign !== -1) {
      throw new Error('掉头未反转行走方向: ' + JSON.stringify(cwf));
    }
    // 掉头前后：引导线起点都贴在当前位置，终点从当前位置以北翻到以南；
    // 经度几乎不变（子午线方向），只比较纬度
    if (Math.abs(cwf.before.lineStart.lat - cwf.curDispLife.lat) > 1e-9 ||
        Math.abs(cwf.before.lineStart.lng - cwf.curDispLife.lng) > 1e-9 ||
        Math.abs(cwf.after.lineStart.lat - cwf.curDispLife.lat) > 1e-9 ||
        Math.abs(cwf.after.lineStart.lng - cwf.curDispLife.lng) > 1e-9) {
      throw new Error('掉头前后横切引导线未锚定当前位置: ' + JSON.stringify(cwf));
    }
    if (Math.abs(cwf.before.linePt.lat - cwf.after.linePt.lat) < 1e-4 ||
        !(cwf.before.linePt.lat > cwf.curDispLife.lat) ||
        !(cwf.after.linePt.lat < cwf.curDispLife.lat)) {
      throw new Error('掉头后横切射线未更新: ' + JSON.stringify(cwf));
    }
    if (!cwf.after.arrow || !/已越过峰值/.test(cwf.after.text) ||
        !/从当前位置出发：请沿 南（180°）方向横移巡检/.test(cwf.after.text) ||
        !/rotate\(180(\.0)?deg\)/.test(cwf.after.dirArrow) ||
        !/rotate\(180(\.0)?deg\)/.test(cwf.after.mapArrow) ||
        !/从当前位置改沿南（180°）方向/.test(cwf.after.toast)) {
      throw new Error('掉头后箭头/状态文案错误: ' + JSON.stringify(cwf));
    }
    // 掉头后落点标记也翻到当前位置以南
    if (!(cwf.before.dot0.lat > cwf.curDispLife.lat) ||
        !(cwf.after.dot0.lat < cwf.curDispLife.lat)) {
      throw new Error('掉头后引导落点未随方向翻转: ' + JSON.stringify(cwf));
    }
    if (!cwf.stopped || !cwf.cardHidden || !cwf.lineGone || !cwf.dotsGone ||
        !cwf.peakGone ||
        cwf.btnDisabled || !cwf.btnNeedSurvey || cwf.btnText !== '横切引导') {
      throw new Error('结束巡测后横切未清理: ' + JSON.stringify(cwf));
    }
    if (!cwf.peakWindRestored) {
      throw new Error('退出横切后风向箭头未保留/恢复: ' + JSON.stringify(cwf));
    }

    // 风向已就绪时：未巡测点「横切引导」应立即自动开始巡测并开启横切（无等待态）
    report.crosswindFast = JSON.parse(await evalJs(cdp, `(() => {
      clearAll();
      const o = { lat: 39.9042, lon: 116.4074 };
      state.weather = ${cwWeather};
      state.weatherAt = Date.now();
      state.manualLocation = true;
      state.lat = o.lat; state.lon = o.lon;
      startCrosswind();
      const r = {
        surveyAutoStarted: !!state.survey,
        cwStartedImmediately: !!state.crosswind,
        pendingCleared: !state.cwPending,
        cardVisible: !document.getElementById('crosswind').classList.contains('hidden'),
        hasLine: !!state.cwLine && map.hasLayer(state.cwLine),
        lineStartAtCurrent: (() => {
          const p = state.cwLine.getLatLngs()[0];
          const d = toDisp(o.lat, o.lon);
          return Math.abs(p.lat - d[0]) < 1e-9 && Math.abs(p.lng - d[1]) < 1e-9;
        })(),
        text: document.getElementById('crosswindText').innerText,
        btnText: document.getElementById('btnCrosswind').innerText,
      };
      stopSurvey();
      r.cleanedUp = !state.crosswind && !state.survey;
      return JSON.stringify(r);
    })()`));

    const cwFast = report.crosswindFast;
    if (!cwFast.surveyAutoStarted || !cwFast.cwStartedImmediately ||
        !cwFast.pendingCleared || !cwFast.cardVisible || !cwFast.hasLine ||
        !cwFast.lineStartAtCurrent ||
        !/从当前位置出发：请沿 北（0°）方向横移巡检/.test(cwFast.text) ||
        cwFast.btnText !== '退出横切' || !cwFast.cleanedUp) {
      throw new Error('风向就绪时横切未立即自动开启: ' + JSON.stringify(cwFast));
    }

    ws.close();
  } finally {
    // Edge 会派生子进程，child.kill()/taskkill 都可能杀不干净；
    // 按测试专用 profile 前缀精确清理，否则残留实例会占端口、下次跑到旧代码
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      spawnSync('powershell', ['-NoProfile', '-Command',
        'Get-CimInstance Win32_Process -Filter "Name=\'msedge.exe\'" | ' +
        'Where-Object { $_.CommandLine -match \'edge_e2e_\' } | ' +
        'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
      ], { stdio: 'ignore', timeout: 15000 });
    } catch (_) { /* 忽略 */ }
    await sleep(500);
  }

  console.log(JSON.stringify(report, null, 2));
})().catch((e) => {
  console.error('E2E FAILED:', e.message);
  process.exit(1);
});
