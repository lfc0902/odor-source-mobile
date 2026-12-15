'use strict';
/* 横切引导纯函数自测：node test/crosswind.test.js */
const assert = require('assert');
const CW = require('../js/crosswind.js');
const { destination } = require('../js/geo.js');

const ORIGIN = { lat: 39.9042, lon: 116.4074 };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('  ok - ' + name);
}

console.log('crosswind tests');

check('project：轴向/垂直分量与正负号', () => {
  const e100 = destination(ORIGIN.lat, ORIGIN.lon, 90, 100);
  const p1 = CW.project({ lat: e100[0], lon: e100[1] }, ORIGIN, 90);
  assert(near(p1.cross, 100, 0.5));
  assert(near(p1.along, 0, 0.5));

  const w100 = destination(ORIGIN.lat, ORIGIN.lon, 270, 100);
  const p2 = CW.project({ lat: w100[0], lon: w100[1] }, ORIGIN, 90);
  assert(near(p2.cross, -100, 0.5));
  assert(near(p2.along, 0, 0.5));
});

check('project：沿风漂移分量（axis=0 时向东为正）', () => {
  const e80 = destination(ORIGIN.lat, ORIGIN.lon, 90, 80);
  const p = CW.project({ lat: e80[0], lon: e80[1] }, ORIGIN, 0);
  assert(near(p.cross, 0, 0.5));
  assert(near(p.along, 80, 0.5));
});

check('project：非法输入返回 null', () => {
  assert.strictEqual(CW.project(null, ORIGIN, 90), null);
  assert.strictEqual(CW.project({ lat: NaN, lon: 1 }, ORIGIN, 90), null);
  assert.strictEqual(CW.project({ lat: 1, lon: 1 }, null, 90), null);
});

check('unproject 与 project 往返一致', () => {
  const p = CW.unproject(ORIGIN, 90, 40, -25);
  assert(p);
  const back = CW.project({ lat: p[0], lon: p[1] }, ORIGIN, 90);
  assert(near(back.cross, 40, 0.6));
  assert(near(back.along, -25, 0.6));
});

check('sideBearing：掉头方向', () => {
  assert.strictEqual(CW.sideBearing(90, 1), 90);
  assert.strictEqual(CW.sideBearing(90, -1), 270);
  assert.strictEqual(CW.sideBearing(350, -1), 170);
});

check('analyze：空样本', () => {
  const a = CW.analyze({ samples: [], dirSign: 1, origin: ORIGIN, axisBearing: 90 });
  assert.strictEqual(a.status, 'no-samples');
  assert.strictEqual(a.peak, null);
  assert.deepStrictEqual(a.samples, []);
});

check('analyze：全是「没闻到」', () => {
  const a = CW.analyze({
    samples: [
      { id: 1, level: 0, cross: 15, kind: 'none' },
      { id: 2, level: 0, cross: -10, kind: 'none' },
    ],
    dirSign: 1, origin: ORIGIN, axisBearing: 90,
  });
  assert.strictEqual(a.status, 'no-odor');
  assert.strictEqual(a.maxLevel, 0);
  assert.strictEqual(a.peak, null);
});

check('analyze：气味上升，峰值在行走末端', () => {
  const a = CW.analyze({
    samples: [
      { id: 1, level: 3, cross: 20 },
      { id: 2, level: 1, cross: 0 },
      { id: 3, level: 2, cross: 10 },
    ],
    dirSign: 1, origin: ORIGIN, axisBearing: 90,
  });
  assert.strictEqual(a.status, 'rising');
  assert.strictEqual(a.maxLevel, 3);
  assert(near(a.peak.cross, 20, 1e-9));
  assert.strictEqual(a.peak.level, 3);
  assert.strictEqual(a.peakAtEnd, true);
  assert.deepStrictEqual(a.samples.map((s) => s.progress), [0, 10, 20]);
});

check('analyze：峰值连续段取均值，峰值后回落 → past-peak', () => {
  const a = CW.analyze({
    samples: [
      { id: 1, level: 2, cross: -20 },
      { id: 2, level: 4, cross: -10 },
      { id: 3, level: 4, cross: 0 },
      { id: 4, level: 4, cross: 10 },
      { id: 5, level: 2, cross: 20 },
    ],
    dirSign: 1, origin: ORIGIN, axisBearing: 90,
  });
  assert.strictEqual(a.status, 'past-peak');
  assert.strictEqual(a.maxLevel, 4);
  assert.strictEqual(a.peak.runLength, 3);
  assert(near(a.peak.cross, 0, 1e-9));
  assert.strictEqual(a.peakAtEnd, false);
  assert.strictEqual(a.samples.filter((s) => s.isPeak).length, 3);
});

check('analyze：同长最高段按跨度、再按先后选择', () => {
  const a = CW.analyze({
    samples: [
      { id: 1, level: 5, cross: 0 },
      { id: 2, level: 5, cross: 10 },
      { id: 3, level: 2, cross: 20 },
      { id: 4, level: 5, cross: 30 },
      { id: 5, level: 5, cross: 50 },
    ],
    dirSign: 1, origin: ORIGIN, axisBearing: 90,
  });
  assert(near(a.peak.cross, 40, 1e-9)); // 第二段跨度 20 > 10
  assert.strictEqual(a.peak.runLength, 2);
});

check('analyze：峰值后出现「没闻到」→ crossed；峰值前不算', () => {
  const base = [
    { id: 1, level: 2, cross: -20 },
    { id: 2, level: 4, cross: -10 },
    { id: 3, level: 4, cross: 0 },
    { id: 4, level: 4, cross: 10 },
    { id: 5, level: 2, cross: 20 },
  ];
  const after = CW.analyze({
    samples: base.concat([{ id: 6, level: 0, cross: 30, kind: 'none' }]),
    dirSign: 1, origin: ORIGIN, axisBearing: 90,
  });
  assert.strictEqual(after.status, 'crossed');
  assert.strictEqual(after.hasNoOdorAfterPeak, true);

  const before = CW.analyze({
    samples: base.concat([{ id: 6, level: 0, cross: -30, kind: 'none' }]),
    dirSign: 1, origin: ORIGIN, axisBearing: 90,
  });
  assert.strictEqual(before.status, 'past-peak');
  assert.strictEqual(before.hasNoOdorAfterPeak, false);
});

check('analyze：level 0 不参与峰值等级', () => {
  const a = CW.analyze({
    samples: [
      { id: 1, level: 0, cross: -20, kind: 'none' },
      { id: 2, level: 3, cross: 0 },
      { id: 3, level: 0, cross: 20, kind: 'none' },
    ],
    dirSign: 1, origin: ORIGIN, axisBearing: 90,
  });
  assert.strictEqual(a.maxLevel, 3);
  assert.strictEqual(a.peak.level, 3);
  assert(near(a.peak.cross, 0, 1e-9));
});

check('analyze：掉头后行走顺序与状态相应反转', () => {
  const a = CW.analyze({
    samples: [
      { id: 1, level: 2, cross: -20 },
      { id: 2, level: 4, cross: -10 },
      { id: 3, level: 4, cross: 0 },
      { id: 4, level: 4, cross: 10 },
      { id: 5, level: 2, cross: 20 },
      { id: 6, level: 0, cross: 30, kind: 'none' },
    ],
    dirSign: -1, origin: ORIGIN, axisBearing: 90,
  });
  // 掉头后 0 级点位于起点之前，不算穿过；行走顺序从 + 到 -
  assert.notStrictEqual(a.status, 'crossed');
  assert.strictEqual(a.status, 'past-peak');
  assert.deepStrictEqual(a.samples.map((s) => Math.round(s.cross)), [30, 20, 10, 0, -10, -20]);
  assert(near(a.peak.cross, 0, 1e-9));
});

check('analyze：结果确定（两次一致）且峰值坐标可取回', () => {
  const samples = [
    { id: 1, level: 2, cross: -10, lat: 39.9040, lon: 116.4074 },
    { id: 2, level: 4, cross: 0, lat: 39.9042, lon: 116.4075 },
    { id: 3, level: 4, cross: 10, lat: 39.9042, lon: 116.4076 },
  ];
  const a = CW.analyze({ samples, dirSign: 1, origin: ORIGIN, axisBearing: 90 });
  const b = CW.analyze({ samples, dirSign: 1, origin: ORIGIN, axisBearing: 90 });
  assert.deepStrictEqual(a, b);
  assert(near(a.peak.lat, 39.9042, 1e-9));
  assert(near(a.peak.lon, 116.40755, 1e-9));

  const c = CW.analyze({
    samples: [
      { id: 1, level: 4, cross: 50 },
      { id: 2, level: 4, cross: 70 },
    ],
    dirSign: 1, origin: ORIGIN, axisBearing: 90,
  });
  assert(Number.isFinite(c.peak.lat) && Number.isFinite(c.peak.lon));
  const back = CW.project({ lat: c.peak.lat, lon: c.peak.lon }, ORIGIN, 90);
  assert(near(back.cross, 60, 1));
});

check('navGuide：垂直风向巡检方向与风向命名', () => {
  const g = CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1,
    progress: 50, along: 0, due: false,
    lastPromptProgress: 40, promptStepM: 15, maxAlongM: 30, nearM: 5,
  });
  assert.strictEqual(g.fromCurrent, true);
  assert.strictEqual(g.side, 0);
  assert.strictEqual(g.sideName, '北');
  assert.strictEqual(g.windName, '西');
  assert.deepStrictEqual(g.offset.side, 'line');
  assert.strictEqual(g.offset.onLine, true);
  assert.strictEqual(g.nextPrompt.due, false);
  assert(near(g.nextPrompt.remainM, 5, 1e-9));
  assert.strictEqual(g.walkWarn, null);
  assert.strictEqual(g.windChange, null);

  const back = CW.navGuide({ windBearing: 270, axisBearing: 0, dirSign: -1 });
  assert.strictEqual(back.side, 180);
  assert.strictEqual(back.sideName, '南');
});

check('navGuide：只报告相对初始横切面的顺风漂移，不再要求走回横切线', () => {
  // axis=0（南北向），沿 +cross 方向为正；along>0 在下风侧（风向 270 吹向东）
  const down = CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1,
    progress: 0, along: 40, lastPromptProgress: 0, promptStepM: 15, maxAlongM: 30,
  });
  assert.strictEqual(down.fromCurrent, true);
  assert.strictEqual(down.offset.side, 'downwind');
  assert.strictEqual(down.offset.drift, true);
  assert.strictEqual(down.deviation, undefined); // 旧的「挪回虚线」纠偏已移除
  // 引导方向始终是垂直风向的 side，与偏移无关
  assert.strictEqual(down.side, 0);
  assert.strictEqual(down.sideName, '北');

  const up = CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1,
    progress: 0, along: -12, lastPromptProgress: 0, promptStepM: 15, maxAlongM: 30,
  });
  assert.strictEqual(up.offset.side, 'upwind');
  assert.strictEqual(up.offset.drift, false);
  assert.strictEqual(up.side, 0);

  const edge = CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1,
    progress: 0, along: 4.9, lastPromptProgress: 0, promptStepM: 15, maxAlongM: 30,
  });
  assert.strictEqual(edge.offset.onLine, true);
});

check('guideRay：始终从当前位置出发，沿垂直风向方向延伸', () => {
  const cur = { lat: 39.906, lon: 116.4074 };
  const g = CW.guideRay(cur, ORIGIN, 0, 1, { lengthM: 600, arrowAheadM: 60 });
  assert(g);
  assert.strictEqual(g.fromCurrent, true);
  assert.strictEqual(g.side, 0); // 西风 270° → 横切轴（北）0°
  assert(near(g.anchor.lat, cur.lat, 1e-12));
  assert(near(g.anchor.lon, cur.lon, 1e-12));
  // 终点与箭头都在当前位置正北（垂直于东风/西风风向轴）
  const backEnd = CW.project(g.end, cur, 0);
  assert(near(backEnd.d, 600, 1.5));
  assert(near(Math.abs(backEnd.cross), 600, 1.5));
  const arrowBack = CW.project(g.arrow, cur, 0);
  assert(near(arrowBack.cross, 60, 1));
  assert(near(arrowBack.along, 0, 1));
  assert(near(g.arrowAheadM, 60, 1e-9));
  // 锚点不是原点，证明线从当前位置而非旧起点画出
  const rel = require('../js/fusion.js').rel(cur.lat, cur.lon, g.anchor.lat, g.anchor.lon);
  assert(near(rel.d, 0, 1e-6));

  // 掉头后从同一当前位置反向（南 180°）
  const back = CW.guideRay(cur, ORIGIN, 0, -1, { lengthM: 600, arrowAheadM: 60 });
  assert.strictEqual(back.side, 180);
  const pBack = CW.project(back.arrow, cur, 0);
  assert(near(pBack.cross, -60, 1));
  assert(near(pBack.along, 0, 1));

  // 缺当前位置时回退到横切起点
  const fb = CW.guideRay(null, ORIGIN, 0, 1, { arrowAheadM: 60 });
  assert.strictEqual(fb.fromCurrent, false);
  assert(near(fb.anchor.lat, ORIGIN.lat, 1e-12));
  assert.strictEqual(CW.guideRay(null, null, 0, 1), null);
});

check('navGuide：下一次记录提醒倒计时（due 优先）', () => {
  const waiting = CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1,
    progress: 10, along: 0, due: false, lastPromptProgress: 0, promptStepM: 15,
  });
  assert.strictEqual(waiting.nextPrompt.due, false);
  assert(near(waiting.nextPrompt.remainM, 5, 1e-9));

  const now = CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1,
    progress: 20, along: 0, due: true, lastPromptProgress: 15, promptStepM: 15,
  });
  assert.strictEqual(now.nextPrompt.due, true);
  assert.strictEqual(now.nextPrompt.remainM, 0);

  // 往回走（progress 小于上次提醒位置）：还需走到 last+15 才触发，剩余距离大于步长也如实显示
  const back = CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1,
    progress: 5, along: 0, due: false, lastPromptProgress: 20, promptStepM: 15,
  });
  assert(near(back.nextPrompt.remainM, 30, 1e-9));
});

check('navGuide：顺着风向走时提醒转向；沿横切轴（含反向）不误报', () => {
  // 西风 270° → 横切轴 0°（南北）；行进 90°（正东）= 顺着西风走
  const alongWind = CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1,
    walkBearing: 90, moveDist: 20,
  });
  assert(alongWind.walkWarn);
  assert(near(alongWind.walkWarn.offAxisDeg, 90, 1e-9));
  assert.strictEqual(alongWind.walkWarn.shouldTurn, 0);
  assert.strictEqual(alongWind.walkWarn.shouldTurnName, '北');
  assert.strictEqual(alongWind.walkWarn.walkName, '东');

  // 逆着西风向西走（270°）同样属于沿风向，也要提醒
  const againstWind = CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1,
    walkBearing: 270, moveDist: 20,
  });
  assert(againstWind.walkWarn);

  // 沿横切轴走（北 0° 或掉头后的南 180°）都不应报警
  assert.strictEqual(CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1, walkBearing: 0, moveDist: 20,
  }).walkWarn, null);
  assert.strictEqual(CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1, walkBearing: 180, moveDist: 20,
  }).walkWarn, null);
  // 斜走 45°、位移不足 12 m：不报警
  assert.strictEqual(CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1, walkBearing: 45, moveDist: 20,
  }).walkWarn, null);
  assert.strictEqual(CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1, walkBearing: 90, moveDist: 8,
  }).walkWarn, null);
});

check('navGuide：参考风向变化超阈值 → 给出新的垂直方向与重开提示', () => {
  const changed = CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1,
    windNow: 290, windToleranceDeg: 15, axisOffsetDeg: 90,
  });
  assert.strictEqual(changed.windChange.changed, true);
  assert(near(changed.windChange.diffDeg, 20, 1e-9));
  assert.strictEqual(changed.windChange.currentWindBearing, 290);
  assert.strictEqual(changed.windChange.suggestAxisBearing, 20);

  const same = CW.navGuide({
    windBearing: 270, axisBearing: 0, dirSign: 1,
    windNow: 275, windToleranceDeg: 15, axisOffsetDeg: 90,
  });
  assert.strictEqual(same.windChange.changed, false);

  // 跨 0° 风向变化：350° → 8° 相差 18°
  const wrap = CW.navGuide({
    windBearing: 350, axisBearing: 80, dirSign: 1,
    windNow: 8, windToleranceDeg: 15, axisOffsetDeg: 90,
  });
  assert.strictEqual(wrap.windChange.changed, true);
  assert(near(wrap.windChange.diffDeg, 18, 1e-9));
  assert.strictEqual(wrap.windChange.suggestAxisBearing, 98);
});

console.log(`crosswind tests passed: ${passed} groups`);
