'use strict';
/* 下一点采样建议：EIG 数值、候选环、排除规则、边界与性能 */
const assert = require('assert');
const F = require('../js/fusion.js');
const GEO = require('../js/geo.js');
const R = require('../js/recommend.js');

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('  ok - ' + name);
}

const BANDS = {
  1: { near: 1500, far: 6000 },
  2: { near: 800,  far: 3000 },
  3: { near: 300,  far: 1200 },
  4: { near: 80,   far: 400  },
  5: { near: 0,    far: 150  },
};

function mk(lat, lon, bearing, level) {
  const b = BANDS[level];
  return {
    lat, lon, bearing, near: b.near, far: b.far,
    level, sigmaAng: 25, windSpeed: 2,
  };
}

const POS = { lat: 39.9042, lon: 116.4074 };
const A = mk(39.9042, 116.4074, 0, 4);
const B = mk(39.9080, 116.4074, 90, 4);
const AB = F.compute([A, B], { cells: 128, sigmaAng: 25, halfAngle: 25 });

function run(extra) {
  return R.compute(Object.assign({
    fusion: AB,
    position: POS,
    bearing: 0,
    sigmaAng: 25,
    bands: BANDS,
    records: [{ lat: A.lat, lon: A.lon }, { lat: B.lat, lon: B.lon }],
  }, extra || {}));
}

console.log('recommend tests');

check('两条垂直记录后给出有效 EIG 建议', () => {
  assert(AB && !AB.error, '融合结果有效');
  const r = run();
  assert(r.ok === true, 'ok');
  assert(r.best && Number.isFinite(r.best.lat) && Number.isFinite(r.best.lon));
  assert(r.h0 > 0, '先验熵 > 0');
  assert(r.best.eig >= 0 && r.best.eig <= r.h0 + 1e-9, 'EIG 在 [0, h0]');
  assert(r.best.gainPct >= 0 && r.best.gainPct <= 100, '增益在 [0,100]');
  assert(r.sampleCells > 0 && r.sampleCells < AB.nLat * AB.nLon, '候选评分用了降采样');
  const sum = r.best.pLevels.reduce((s, v) => s + v, 0);
  assert(Math.abs(sum - 1) < 1e-9, 'p(L|s) 归一化');
});

check('候选环：16 方位 × 4 距离档，位置与请求一致', () => {
  const r = run({ records: [] });
  assert.strictEqual(r.candidates.length, 16 * 4, '64 个候选');
  for (const c of r.candidates) {
    const rel = F.rel(POS.lat, POS.lon, c.lat, c.lon);
    assert(Math.abs(rel.d - c.distance) < 1, '距离一致');
    assert(Math.abs(rel.brg - c.bearing) < 0.5 || Math.abs(rel.brg - c.bearing) > 359.5,
      '方位一致');
  }
});

check('距已有记录 50 m 内的候选被剔除', () => {
  const spot = GEO.destination(POS.lat, POS.lon, 0, 100);
  const r = run({ records: [{ lat: spot[0], lon: spot[1] }] });
  assert(r.ok, '仍能给出建议');
  assert(r.candidates.length < 16 * 4, '至少剔除了一个候选');
  for (const c of r.candidates) {
    const d = F.rel(spot[0], spot[1], c.lat, c.lon).d;
    assert(d >= 50, '候选距记录 ≥ 50 m');
  }
  const excluded = r.candidates.some(
    (c) => Math.abs(c.bearing) < 1e-9 && c.distance === 100
  );
  assert(!excluded, '正北 100 m 候选被剔除');
});

check('候选全部被记录覆盖时返回 no-candidate', () => {
  const records = [];
  for (let k = 0; k < 16; k++) {
    for (const dist of [100, 200, 400, 800]) {
      const p = GEO.destination(POS.lat, POS.lon, (k * 360) / 16, dist);
      records.push({ lat: p[0], lon: p[1] });
    }
  }
  const r = run({ records });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'no-candidate');
});

check('距离惩罚生效：成本很大时选最近的 100 m 档', () => {
  const r = run({ opts: { travelPenaltyNatsPerM: 1e6 } });
  assert(r.ok && r.best);
  assert.strictEqual(r.best.distance, 100);
});

check('缺输入返回 reason 而不抛异常', () => {
  let r = R.compute({ position: null, bearing: 0, fusion: AB });
  assert.strictEqual(r.reason, 'no-position');
  r = R.compute({ position: POS, bearing: null, fusion: AB });
  assert.strictEqual(r.reason, 'no-bearing');
  r = R.compute({ position: POS, bearing: 0, fusion: null });
  assert.strictEqual(r.reason, 'no-prior');
  r = R.compute({ position: POS, bearing: 0, fusion: { error: 'x' } });
  assert.strictEqual(r.reason, 'no-prior');
  r = R.compute({ position: POS, bearing: 0, fusion: AB, bands: {} });
  assert.strictEqual(r.reason, 'no-prior');
});

check('单条记录先验（重复记录构造）也能给出建议', () => {
  const f1 = F.compute([A, A], { cells: 96, sigmaAng: 25, halfAngle: 25 });
  assert(f1 && !f1.error);
  const r = run({ fusion: f1, records: [{ lat: A.lat, lon: A.lon }] });
  assert(r.ok === true);
  assert(r.best && Number.isFinite(r.best.eig));
});

check('点质量后验：无 NaN、增益为 0', () => {
  const f = {
    nLat: 8, nLon: 8,
    minLat: 39.9, maxLat: 39.92, minLon: 116.4, maxLon: 116.42,
    dLat: 0.02 / 8, dLon: 0.02 / 8,
    weights: new Float64Array(64),
  };
  f.weights[27] = 1;
  const r = R.compute({
    fusion: f,
    position: { lat: 39.91, lon: 116.41 },
    bearing: 0,
    sigmaAng: 25,
    bands: BANDS,
    records: [],
  });
  assert(r.ok === true);
  assert(Math.abs(r.h0) < 1e-9, '点质量熵≈0');
  assert.strictEqual(r.best.gainPct, 0);
  assert(Number.isFinite(r.best.eig) && Number.isFinite(r.best.score));
  assert(Number.isFinite(r.best.lat) && Number.isFinite(r.best.lon));
});

check('降采样步长与结果确定性', () => {
  // 用大范围等级让网格明显大于采样目标
  const C = mk(39.90, 116.40, 0, 1);
  const D = mk(39.95, 116.45, 90, 1);
  const big = F.compute([C, D], { cells: 128, sigmaAng: 25, halfAngle: 25 });
  const input = {
    fusion: big,
    position: { lat: 39.92, lon: 116.42 },
    bearing: 0,
    sigmaAng: 25,
    bands: BANDS,
    records: [{ lat: C.lat, lon: C.lon }, { lat: D.lat, lon: D.lon }],
    opts: { targetSampleCells: 500 },
  };
  const r1 = R.compute(Object.assign({}, input));
  const r2 = R.compute(Object.assign({}, input));
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.stride, 4, '大网格触发最大步长');
  assert(r1.sampleCells < big.nLat * big.nLon, '确实降采样');
  assert.strictEqual(r1.best.lat, r2.best.lat);
  assert.strictEqual(r1.best.lon, r2.best.lon);
  assert.strictEqual(r1.best.bearing, r2.best.bearing);
});

check('不同 sigma 均返回有限结果', () => {
  const r25 = run({ sigmaAng: 25 });
  const r50 = run({ sigmaAng: 50 });
  assert(r25.ok && r50.ok);
  assert(Number.isFinite(r25.best.eig) && Number.isFinite(r50.best.eig));
  // 超出范围时被钳制而不是报错
  const r0 = run({ sigmaAng: 0 });
  assert(r0.ok && Number.isFinite(r0.best.eig));
});

check('性能冒烟：单次计算 < 3 秒', () => {
  const r = run();
  assert(r.ms < 3000, 'ms=' + r.ms);
  console.log('    ms=' + r.ms.toFixed(1) + ', sampleCells=' + r.sampleCells +
    ', stride=' + r.stride);
});

console.log(`recommend tests passed: ${passed} groups`);
