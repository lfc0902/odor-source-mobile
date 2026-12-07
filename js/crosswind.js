/* 横切引导：垂直风向的坐标投影与「气味等级—横移距离」剖面分析
 *
 * 约定：
 *   - 气象风向 = 风的来向 = 源方位；横切轴 = 风向 + 90°。
 *   - cross 为沿横切轴的带符号距离（正值朝 axisBearing），
 *     along 为沿风向的带符号偏移（正值朝 axisBearing + 90°，即下风向）。
 *   - 行走进度 progress = dirSign · cross；dirSign=+1 朝 axis 走，-1 掉头。
 *   - 纯函数、无 DOM/state/时间依赖，可 Node 单测。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./fusion.js'), require('./geo.js'));
  } else {
    root.CROSSWIND = factory(root.FUSION, root.GEO);
  }
})(typeof self !== 'undefined' ? self : this, function (FUSION, GEO) {
  'use strict';

  const RAD = Math.PI / 180;

  function norm(deg) {
    return ((deg % 360) + 360) % 360;
  }

  /** 掉头方向：朝 dirSign 侧的方位角 */
  function sideBearing(axisBearing, dirSign) {
    return norm(Number(axisBearing) + (dirSign < 0 ? 180 : 0));
  }

  /** 把点投影到以 origin 为原点、axisBearing 为正方向的坐标帧 */
  function project(point, origin, axisBearing) {
    if (!point || !origin) return null;
    const lat = Number(point.lat);
    const lon = Number(point.lon);
    const oLat = Number(origin.lat);
    const oLon = Number(origin.lon);
    const axis = Number(axisBearing);
    if (![lat, lon, oLat, oLon, axis].every(Number.isFinite)) return null;
    const r = FUSION.rel(oLat, oLon, lat, lon);
    // 夹角归一到 (-180, 180]
    let theta = ((r.brg - axis) % 360 + 540) % 360 - 180;
    const cos = Math.cos(theta * RAD);
    const sin = Math.sin(theta * RAD);
    let cross = r.d * cos;
    let along = r.d * sin;
    if (Math.abs(cross) < 1e-6) cross = 0;
    if (Math.abs(along) < 1e-6) along = 0;
    if (Math.abs(cos) < 1e-12) cross = 0;
    if (Math.abs(sin) < 1e-12) along = 0;
    return { d: r.d, brg: r.brg, cross, along };
  }

  /** project 的逆运算（用于峰值点没有坐标时的回退） */
  function unproject(origin, axisBearing, cross, along) {
    if (!origin || !GEO) return null;
    const oLat = Number(origin.lat);
    const oLon = Number(origin.lon);
    const axis = Number(axisBearing);
    const x = Number(cross) || 0;
    const y = Number(along) || 0;
    if (![oLat, oLon, axis].every(Number.isFinite)) return null;
    let p = GEO.destination(oLat, oLon, axis, x);
    if (!p) return null;
    p = GEO.destination(p[0], p[1], norm(axis + 90), y);
    return p || null;
  }

  /**
   * 分析横切剖面。
   * samples: [{ id, level(0..), cross, along, lat, lon, kind, time }]
   * 返回 { status, maxLevel, dirSign, samples(带 progress/isPeak), peak, peakAtEnd,
   *        hasNoOdorAfterPeak, dropAfterPeak }
   * status: no-samples | no-odor | rising | past-peak | crossed
   */
  function analyze(input) {
    const opts = input || {};
    const dirSign = opts.dirSign < 0 ? -1 : 1;
    const origin = opts.origin || null;
    const axisBearing = Number(opts.axisBearing);
    const src = Array.isArray(opts.samples) ? opts.samples : [];

    const out = {
      status: 'no-samples',
      maxLevel: null,
      dirSign,
      samples: [],
      peak: null,
      peakAtEnd: false,
      hasNoOdorAfterPeak: false,
      dropAfterPeak: false,
    };

    const list = [];
    src.forEach((s, i) => {
      if (!s) return;
      const level = Number(s.level);
      const cross = Number(s.cross);
      if (!Number.isFinite(level) || level < 0 || !Number.isFinite(cross)) return;
      const along = Number(s.along);
      list.push({
        id: s.id,
        kind: s.kind || 'odor',
        level,
        cross,
        along: Number.isFinite(along) ? along : 0,
        lat: s.lat,
        lon: s.lon,
        time: s.time,
        progress: dirSign * cross,
        _i: i,
      });
    });
    if (!list.length) return out;

    // 按行走方向排序；同一进度按输入顺序，保证确定性
    list.sort((a, b) => (a.progress - b.progress) || (a._i - b._i));

    const maxLevel = Math.max.apply(null, list.map((s) => s.level));
    out.maxLevel = maxLevel;
    out.samples = list;
    if (!(maxLevel > 0)) {
      out.status = 'no-odor';
      return out;
    }

    // 找 level==maxLevel 的连续段（level 0 会打断）
    const runs = [];
    let cur = null;
    list.forEach((s, idx) => {
      if (s.level === maxLevel) {
        if (!cur) cur = { start: idx, end: idx };
        else cur.end = idx;
      } else if (cur) {
        runs.push(cur);
        cur = null;
      }
    });
    if (cur) runs.push(cur);

    const span = (r) => list[r.end].progress - list[r.start].progress;
    let run = runs[0];
    for (let k = 1; k < runs.length; k++) {
      const r = runs[k];
      const len = r.end - r.start + 1;
      const curLen = run.end - run.start + 1;
      if (len > curLen || (len === curLen && span(r) > span(run) + 1e-9)) {
        run = r;
      }
    }

    const members = list.slice(run.start, run.end + 1);
    const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
    const peakCross = mean(members.map((m) => m.cross));
    const peakAlong = mean(members.map((m) => m.along));

    let lat = null;
    let lon = null;
    const hasCoords = members.every((m) =>
      Number.isFinite(Number(m.lat)) && Number.isFinite(Number(m.lon)));
    if (hasCoords) {
      lat = mean(members.map((m) => Number(m.lat)));
      lon = mean(members.map((m) => Number(m.lon)));
    } else {
      const p = unproject(origin, axisBearing, peakCross, peakAlong);
      if (p) { lat = p[0]; lon = p[1]; }
    }

    const endProgress = members[members.length - 1].progress;
    const after = list.slice(run.end + 1);
    const hasNoOdorAfterPeak = after.some(
      (s) => s.level === 0 && s.progress > endProgress + 1e-6);
    const dropAfterPeak = after.some((s) => s.level > 0 && s.level < maxLevel);

    list.forEach((s, idx) => {
      s.isPeak = idx >= run.start && idx <= run.end;
    });

    out.status = hasNoOdorAfterPeak ? 'crossed'
      : (dropAfterPeak ? 'past-peak' : 'rising');
    out.peakAtEnd = run.end === list.length - 1;
    out.hasNoOdorAfterPeak = hasNoOdorAfterPeak;
    out.dropAfterPeak = dropAfterPeak;
    out.peak = {
      level: maxLevel,
      cross: peakCross,
      along: peakAlong,
      lat,
      lon,
      progress: dirSign * peakCross,
      runLength: members.length,
      startProgress: members[0].progress,
      endProgress,
      ids: members.map((m) => m.id),
    };
    return out;
  }

  return { sideBearing, project, unproject, analyze };
});
