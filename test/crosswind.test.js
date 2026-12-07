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

console.log(`crosswind tests passed: ${passed} groups`);
