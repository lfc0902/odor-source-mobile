/* 下一点采样建议：在现有融合后验上计算期望信息增益（EIG）
 *
 * 思路（不重跑 FUSION.compute）：
 *   - 当前后验 w(cell) 来自 fusion.weights（已归一化）
 *   - 候选点 s 处若提交一条等级 L 的记录，其似然为
 *       like_L(cell) = exp(-0.5*(angDiff(brg_cell, bearing)/sigma)^2)
 *                      * radialWeight(near_L, far_L, d_cell)
 *   - Z_L = Σ w·like_L，预测观测等级分布 p(L|s) = softmax_L(log Z_L)
 *   - 后验熵 H_L = ln(A_L) - C_L/A_L（A/C 为 log-sum-exp 的一、二阶矩）
 *   - EIG(s) = H0 - Σ_L p(L|s)·H_L，最终按 EIG - 距离惩罚 排序
 *
 * 纯函数、无 DOM/全局依赖；等级距离带由调用方传入，便于单测。
 * 注意：这里的百分比是模型相对评分，不是实测置信度。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./fusion.js'), require('./geo.js'));
  } else {
    root.RECOMMEND = factory(root.FUSION, root.GEO);
  }
})(typeof self !== 'undefined' ? self : this, function (FUSION, GEO) {
  'use strict';

  const DEFAULTS = {
    bearings: 16,               // 候选环方位数
    distances: [100, 200, 400, 800], // 候选环距离档（米）
    travelPenaltyNatsPerM: 0.0005,
    exclusionRadiusM: 50,       // 距已有记录小于此值的候选点剔除
    minCandidateDistanceM: 40,
    targetSampleCells: 6000,    // 候选评分时降采样到约这么多格点
    maxStride: 4,
    minWeight: 1e-12,
    minSigmaDeg: 10,
    maxSigmaDeg: 60,
  };

  const nowMs = () =>
    (typeof performance !== 'undefined' && performance.now)
      ? performance.now()
      : Date.now();

  function fail(reason, extra) {
    return Object.assign({
      ok: false,
      reason,
      mode: 'none',
      h0: null,
      stride: 1,
      sampleCells: 0,
      candidates: [],
      best: null,
      ms: 0,
    }, extra || {});
  }

  /** 候选环：以当前位置为中心，按方位×距离生成，并避开已有记录 */
  function buildCandidates(position, records, opts) {
    const out = [];
    const nB = Math.max(1, Math.round(opts.bearings));
    const dists = (opts.distances || []).filter(
      (d) => Number.isFinite(d) && d >= opts.minCandidateDistanceM
    );
    for (let k = 0; k < nB; k++) {
      const bearing = (k * 360) / nB;
      for (const dist of dists) {
        const dest = GEO.destination(position.lat, position.lon, bearing, dist);
        let excluded = false;
        for (const r of records) {
          if (!r || !Number.isFinite(r.lat) || !Number.isFinite(r.lon)) continue;
          if (FUSION.rel(r.lat, r.lon, dest[0], dest[1]).d < opts.exclusionRadiusM) {
            excluded = true;
            break;
          }
        }
        if (excluded) continue;
        out.push({ lat: dest[0], lon: dest[1], distance: dist, bearing });
      }
    }
    return out;
  }

  /**
   * 单候选 EIG。
   * 对每个等级用 log-sum-exp 累积 logq = logW + logAng + logRad，
   * 同时得到 log 证据与后验熵，避免极小概率下溢。
   */
  function scoreCandidate(cand, cells, bearing, sigmaAng, levels, h0, opts) {
    const nL = levels.length;
    const M = new Array(nL).fill(-Infinity); // 每等级 log 最大值
    const A = new Array(nL).fill(0);         // Σ exp(logq - M)
    const C = new Array(nL).fill(0);         // Σ exp(logq - M) * (logq - M)

    for (let ci = 0; ci < cells.length; ci++) {
      const cell = cells[ci];
      const { d, brg } = FUSION.rel(cand.lat, cand.lon, cell.lat, cell.lon);
      const logAng = -0.5 * Math.pow(FUSION.angDiff(brg, bearing) / sigmaAng, 2);

      for (let L = 0; L < nL; L++) {
        const rad = FUSION.radialWeight(levels[L].near, levels[L].far, d);
        if (!(rad > 0)) continue;

        const logq = cell.logW + logAng + (rad === 1 ? 0 : Math.log(rad));
        if (!Number.isFinite(logq)) continue;

        if (logq > M[L]) {
          if (A[L] > 0) {
            const k = Math.exp(M[L] - logq);
            A[L] *= k;
            C[L] *= k;
          }
          M[L] = logq;
        }
        const t = logq - M[L];
        if (t > -745) {
          const e = Math.exp(t);
          A[L] += e;
          C[L] += e * t;
        }
      }
    }

    const logZ = new Array(nL);
    const H = new Array(nL);
    let any = false;
    for (let L = 0; L < nL; L++) {
      if (!(A[L] > 0)) {
        logZ[L] = -Infinity;
        H[L] = 0;
        continue;
      }
      logZ[L] = M[L] + Math.log(A[L]);
      H[L] = Math.log(A[L]) - C[L] / A[L]; // 对权重公共缩放不变
      any = true;
    }
    if (!any) return null;

    let maxZ = -Infinity;
    for (let L = 0; L < nL; L++) {
      if (logZ[L] > maxZ) maxZ = logZ[L];
    }
    if (!Number.isFinite(maxZ)) return null;

    const p = new Array(nL);
    let sumZ = 0;
    for (let L = 0; L < nL; L++) {
      const v = logZ[L];
      if (!Number.isFinite(v)) {
        p[L] = 0;
        continue;
      }
      const e = Math.exp(v - maxZ);
      p[L] = e;
      sumZ += e;
    }
    if (!(sumZ > 0)) return null;

    let expectedH = 0;
    for (let L = 0; L < nL; L++) {
      if (p[L] > 0) expectedH += (p[L] / sumZ) * H[L];
    }

    let eig = h0 - expectedH;
    if (!Number.isFinite(eig)) eig = 0;
    eig = Math.max(0, Math.min(h0, eig));
    const gainPct = h0 > 1e-6
      ? Math.max(0, Math.min(100, (100 * eig) / h0))
      : 0;
    const score = eig - opts.travelPenaltyNatsPerM * cand.distance;

    return {
      lat: cand.lat,
      lon: cand.lon,
      distance: cand.distance,
      bearing: cand.bearing,
      eig,
      gainPct,
      score,
      pLevels: p.map((v) => v / sumZ),
    };
  }

  /**
   * @param {object} input
   *   fusion   FUSION.compute 的有效输出（含 weights）
   *   position {lat, lon} 当前定位（WGS-84）
   *   bearing  未来记录的风向（指向源），度
   *   sigmaAng 方位标准差，默认 25
   *   bands    {1:{near,far}, ...}
   *   records  [{lat,lon}] 已有点，用于候选避让
   *   opts     覆盖 DEFAULTS
   */
  function compute(input) {
    const t0 = nowMs();
    input = input || {};
    const opts = Object.assign({}, DEFAULTS, input.opts || {});

    const position = input.position;
    if (!position ||
        !Number.isFinite(position.lat) || !Number.isFinite(position.lon)) {
      return fail('no-position');
    }
    if (!Number.isFinite(input.bearing)) return fail('no-bearing');

    const fusion = input.fusion;
    if (!fusion || fusion.error || !fusion.weights ||
        !(fusion.nLat > 0) || !(fusion.nLon > 0) ||
        !Number.isFinite(fusion.dLat) || !Number.isFinite(fusion.dLon)) {
      return fail('no-prior');
    }

    let sigmaAng = Number.isFinite(input.sigmaAng) ? input.sigmaAng : 25;
    sigmaAng = Math.max(opts.minSigmaDeg, Math.min(opts.maxSigmaDeg, sigmaAng));

    // 归一化等级距离带（按等级升序）
    const levels = [];
    const bands = input.bands || {};
    Object.keys(bands).forEach((k) => {
      const level = Number(k);
      const b = bands[k];
      if (!Number.isFinite(level) || !b) return;
      if (!Number.isFinite(b.near) || !Number.isFinite(b.far)) return;
      levels.push({ level, near: b.near, far: b.far });
    });
    levels.sort((a, b) => a.level - b.level);
    if (!levels.length) return fail('no-prior');

    // 先验熵：用完整网格，精确
    const wts = fusion.weights;
    let total = 0;
    for (let i = 0; i < wts.length; i++) total += wts[i];
    if (!(total > 0) || !Number.isFinite(total)) return fail('no-prior');

    let h0 = 0;
    for (let i = 0; i < wts.length; i++) {
      const w = wts[i];
      if (!(w > 0)) continue;
      const p = w / total;
      if (p < 1e-15) continue;
      h0 -= p * Math.log(p);
    }

    const candidates = buildCandidates(position, input.records || [], opts);
    if (!candidates.length) return fail('no-candidate', { h0 });

    // 候选评分用降采样格点，控制计算量
    const nTotal = fusion.nLat * fusion.nLon;
    let stride = Math.ceil(Math.sqrt(nTotal / opts.targetSampleCells));
    if (!Number.isFinite(stride)) stride = 1;
    stride = Math.max(1, Math.min(opts.maxStride, stride));

    const cells = [];
    for (let i = 0; i < fusion.nLat; i += stride) {
      const lat = fusion.minLat + (i + 0.5) * fusion.dLat;
      for (let j = 0; j < fusion.nLon; j += stride) {
        const w = wts[i * fusion.nLon + j];
        if (!(w > opts.minWeight)) continue;
        cells.push({
          lat,
          lon: fusion.minLon + (j + 0.5) * fusion.dLon,
          logW: Math.log(w),
        });
      }
    }
    if (!cells.length) return fail('no-prior', { h0, stride });

    const scored = [];
    for (let ci = 0; ci < candidates.length; ci++) {
      const c = scoreCandidate(candidates[ci], cells, input.bearing, sigmaAng,
        levels, h0, opts);
      if (c) scored.push(c);
    }
    if (!scored.length) {
      return fail('no-candidate', { h0, stride, sampleCells: cells.length });
    }

    // 排序：score 高者优先；同分取更短距离，再取更小方位
    let best = null;
    for (const c of scored) {
      if (!best) { best = c; continue; }
      if (c.score > best.score + 1e-9 ||
          (Math.abs(c.score - best.score) <= 1e-9 &&
            (c.distance < best.distance ||
              (c.distance === best.distance && c.bearing < best.bearing)))) {
        best = c;
      }
    }

    return {
      ok: true,
      reason: null,
      mode: 'eig',
      h0,
      stride,
      sampleCells: cells.length,
      candidates: scored,
      best,
      ms: nowMs() - t0,
    };
  }

  return { compute, DEFAULTS };
});
