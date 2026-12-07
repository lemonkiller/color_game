// 生成管线不变量测试。零依赖，node tests/generate.test.js
//
// 做法：从 index.html 抽取内联脚本，切掉依赖 DOM 的第 4 段（游戏状态与交互），
// 保留色彩数学与关卡生成，再包成可 require 的模块来跑断言。
// 这样测的是页面真实使用的代码，不是复制品。

"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const vm = require("vm");

const HTML_PATH = path.join(__dirname, "..", "index.html");
const SECTION4 = "4. 游戏状态、积分飘字、计时器与交互控制";
const FALLBACK_MARK =
  `return { n, tiles, anomaly: { r: ar, c: ac }, hint: "沿横向推进，呈明暗变化" };`;

function loadPureModule() {
  const html = fs.readFileSync(HTML_PATH, "utf8");
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, "index.html 内未找到内联脚本");

  const body = match[1];
  const idx = body.indexOf(SECTION4);
  assert.ok(idx > 0, "未找到第 4 段分界注释");

  // 取第 4 段注释之前的全部代码，即色彩数学与关卡生成
  const cut = body.lastIndexOf("/* ====", idx);
  assert.ok(cut > 0, "分界注释定位失败");

  let pure = body.slice(0, cut);
  assert.ok(pure.includes(FALLBACK_MARK), "未找到兜底分支标记，测试注入失败");

  // 在兜底 return 前打点，用于统计主路径失败率
  pure = pure.replace(
    FALLBACK_MARK,
    "globalThis.__FALLBACK = (globalThis.__FALLBACK || 0) + 1;\n        " + FALLBACK_MARK
  );

  const tail =
    "\nglobalThis.T = { generateInfinitePuzzle, getGridSize, getUnlockedCount, " +
    "getAllowedChannels, buildProceduralRule, createField, UNLOCK_ORDER, " +
    "getTargetDeltaRange, evaluateOklch, oklabDist, srgbDist, wrapHue, GAMUT, LIMITS };\n})();\n";

  const sandbox = { Math, console, globalThis: null };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(pure + tail, sandbox, { filename: "index-inline-script.js" });
  assert.ok(sandbox.T, "模块导出失败");
  return sandbox;
}

const sandbox = loadPureModule();
const T = sandbox.T;

function srgbDist(a, b) {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

let checks = 0;
function check(name, fn) {
  fn();
  checks++;
  console.log("通过 · " + name);
}

// ---------------------------------------------------------------------------
// 不变量一：网格尺寸随关卡单调不减，且不超过 10
// ---------------------------------------------------------------------------
check("网格尺寸 3 起、上限 10、随关卡不减", () => {
  let prev = 0;
  for (let level = 1; level <= 400; level++) {
    const n = T.getGridSize(level);
    assert.ok(n >= 3 && n <= 10, `第 ${level} 关网格 ${n} 越界`);
    assert.ok(n >= prev, `第 ${level} 关网格回退`);
    prev = n;
  }
  assert.strictEqual(T.getGridSize(1), 3);
  assert.strictEqual(T.getGridSize(400), 10);
});

// ---------------------------------------------------------------------------
// 不变量二：解锁条数按每 3 关一条推进，103 关封顶
// ---------------------------------------------------------------------------
check("解锁条数单调不减、按每 3 关一条推进、103 关全开", () => {
  let prev = 0;
  for (let level = 1; level <= 400; level++) {
    const k = T.getUnlockedCount(level);
    assert.ok(k >= prev, `第 ${level} 关解锁条数回退`);
    assert.ok(k >= 1 && k <= 35, `第 ${level} 关解锁条数 ${k} 越界`);
    prev = k;
  }
  assert.strictEqual(T.getUnlockedCount(1), 1);
  assert.strictEqual(T.getUnlockedCount(3), 1);
  assert.strictEqual(T.getUnlockedCount(4), 2);
  assert.strictEqual(T.getUnlockedCount(100), 34);
  assert.strictEqual(T.getUnlockedCount(103), 35);
  assert.strictEqual(T.getUnlockedCount(1000), 35);
  assert.strictEqual(T.UNLOCK_ORDER.length, 35);
});

// ---------------------------------------------------------------------------
// 不变量三：目标色差随关卡递减，收敛后保持正数且不低于下限
// ---------------------------------------------------------------------------
check("目标色差逐关严格递减并收敛", () => {
  for (let level = 1; level <= 40; level++) {
    const [low, high] = T.getTargetDeltaRange(level);
    assert.ok(low > 0 && high > low, `第 ${level} 关色差区间非法`);
    assert.ok(low >= T.LIMITS.ABS_MIN_OKLAB, `第 ${level} 关色差低于绝对下限`);
  }
  let prevHigh = Infinity;
  for (let level = 1; level <= 300; level++) {
    const high = T.getTargetDeltaRange(level)[1];
    assert.ok(high <= prevHigh + 1e-9, `第 ${level} 关色差未递减`);
    prevHigh = high;
  }
  const lateHigh = T.getTargetDeltaRange(300)[1];
  assert.ok(lateHigh > 0.03 && lateHigh < 0.05, `收敛值 ${lateHigh} 超出预期区间`);
});

// ---------------------------------------------------------------------------
// 不变量四：每关恰好一个异常块，形状完整，无越界色块，四邻距离达标
// ---------------------------------------------------------------------------
check("6000 次生成：形状完整、无越界、异常块四邻距离不低于 6", () => {
  let fallbackMax = 0;
  for (let level = 1; level <= 300; level++) {
    let fallbackThisLevel = 0;
    for (let run = 0; run < 20; run++) {
      sandbox.__FALLBACK = 0;
      const p = T.generateInfinitePuzzle(level);
      fallbackThisLevel += sandbox.__FALLBACK;

      const n = T.getGridSize(level);
      assert.strictEqual(p.n, n, `第 ${level} 关返回网格与预期不符`);
      assert.strictEqual(p.tiles.length, n, `第 ${level} 关行数不符`);
      for (const row of p.tiles) {
        assert.strictEqual(row.length, n, `第 ${level} 关列数不符`);
        for (const cell of row) {
          assert.ok(!cell.clipped, `第 ${level} 关存在越界色块`);
          for (const key of ["r", "g", "b"]) {
            const v = cell.rgb[key];
            assert.ok(Number.isInteger(v) && v >= 0 && v <= 255, `第 ${level} 关通道值 ${v} 非法`);
          }
        }
      }

      const { r: ar, c: ac } = p.anomaly;
      assert.ok(ar >= 0 && ar < n && ac >= 0 && ac < n, `第 ${level} 关异常点越界`);
      assert.ok(typeof p.hint === "string" && p.hint.length > 0, `第 ${level} 关暗示为空`);

      const anom = p.tiles[ar][ac];
      for (const [dr, dc] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const nr = ar + dr;
        const nc = ac + dc;
        if (nr < 0 || nr >= n || nc < 0 || nc >= n) continue;
        const d = srgbDist(anom.rgb, p.tiles[nr][nc].rgb);
        assert.ok(d >= T.LIMITS.MIN_SRGB_DIST, `第 ${level} 关异常块与邻居距离 ${d} 过小`);
      }
    }
    fallbackMax = Math.max(fallbackMax, fallbackThisLevel);
  }
  assert.strictEqual(fallbackMax, 0, "主路径出现失败，触发确定性兜底");
});

// ---------------------------------------------------------------------------
// 不变量五：圆柱内采样的越界率处于可控范围
// ---------------------------------------------------------------------------
check("圆柱内随机采样越界率低于 20%", () => {
  const G = T.GAMUT;
  let clipped = 0;
  const total = 20000;
  for (let i = 0; i < total; i++) {
    const L = G.L_MIN + Math.random() * (G.L_MAX - G.L_MIN);
    const C = G.C_MIN + Math.random() * (G.C_MAX - G.C_MIN);
    const H = Math.random() * 360;
    if (T.evaluateOklch(L, C, H).clipped) clipped++;
  }
  const rate = clipped / total;
  assert.ok(rate < 0.2, `越界率 ${(rate * 100).toFixed(2)}% 过高`);
});

// ---------------------------------------------------------------------------
// 不变量六：OKLCH 到 sRGB 的已知参考值
// ---------------------------------------------------------------------------
check("OKLCH 转换命中已知参考值", () => {
  // 纯白与纯黑落在圆柱之外，转换仍应给出正确端点通道值
  const white = T.evaluateOklch(1, 0, 0);
  assert.ok(white.clipped, "L=1 应被标记为越界");
  assert.strictEqual(white.rgb.r, 255);
  assert.strictEqual(white.rgb.g, 255);
  assert.strictEqual(white.rgb.b, 255);

  const black = T.evaluateOklch(0, 0, 0);
  assert.ok(black.clipped, "L=0 应被标记为越界");
  assert.strictEqual(black.rgb.r, 0);
  assert.strictEqual(black.rgb.g, 0);
  assert.strictEqual(black.rgb.b, 0);

  // 中性灰的色度为零，三通道必须相等
  const gray = T.evaluateOklch(0.6, 0, 0);
  assert.strictEqual(gray.rgb.r, gray.rgb.g);
  assert.strictEqual(gray.rgb.g, gray.rgb.b);

  // 圆柱内的合法取值不应被判为越界
  const inner = T.evaluateOklch(0.6, 0.1, 120);
  assert.ok(!inner.clipped, "圆柱内合法取值被判为越界");

  assert.strictEqual(T.wrapHue(-30), 330);
  assert.strictEqual(T.wrapHue(390), 30);
});

// ---------------------------------------------------------------------------
// 不变量七：抽取的规律始终落在已解锁前缀内，且不触发兜底
// ---------------------------------------------------------------------------
check("抽取范围限于已解锁前缀且不触发兜底", () => {
  for (const level of [1, 4, 12, 13, 24, 25, 30, 64, 103, 200]) {
    sandbox.__FALLBACK = 0;
    const unlocked = new Set(T.UNLOCK_ORDER.slice(0, T.getUnlockedCount(level)));
    for (let run = 0; run < 200; run++) {
      const p = T.generateInfinitePuzzle(level);
      assert.ok(unlocked.has(p.key), `第 ${level} 关抽到未解锁规律 ${p.key}`);
    }
    assert.strictEqual(sandbox.__FALLBACK, 0, `第 ${level} 关触发兜底`);
  }
});

// ---------------------------------------------------------------------------
// 不变量八：前 12 关构建的规律仅含明度通道
// ---------------------------------------------------------------------------
check("前 12 关构建的规律仅含明度通道", () => {
  for (let level = 1; level <= 12; level++) {
    for (let run = 0; run < 100; run++) {
      const spec = T.buildProceduralRule(level);
      assert.ok(spec.channels.length === 1 && spec.channels[0] === "L", `第 ${level} 关通道 ${spec.channels} 越界`);
    }
  }
});

// ---------------------------------------------------------------------------
// 不变量九：第 103 关全池等概率，35 条全部出现且次数达标
// ---------------------------------------------------------------------------
check("第 103 关 3500 次抽取覆盖全部 35 条规律", () => {
  const counts = new Map();
  for (let run = 0; run < 3500; run++) {
    const spec = T.buildProceduralRule(103);
    counts.set(spec.key, (counts.get(spec.key) || 0) + 1);
  }
  assert.strictEqual(counts.size, 35, `仅出现 ${counts.size} 条规律`);
  for (const key of T.UNLOCK_ORDER) {
    const seen = counts.get(key) || 0;
    assert.ok(seen >= 40, `规律 ${key} 仅出现 ${seen} 次`);
  }
});

// ---------------------------------------------------------------------------
// 不变量十：离散场每个取值至少占两格，孤格仅允许出现在网格中心
// ---------------------------------------------------------------------------
check("离散场取值格数下限达标", () => {
  const types = ["xorQuad", "fan4", "ringCheb", "ringManh", "block2", "stripeH", "stripeV", "stripeDiag", "stripeAntiDiag"];
  for (const n of [4, 7, 10]) {
    for (const type of types) {
      const f = T.createField(type);
      const counts = new Map();
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          const t = f.fn(r, c, n).toFixed(6);
          counts.set(t, (counts.get(t) || 0) + 1);
        }
      }
      const mid = (n - 1) / 2;
      for (const [t, seen] of counts) {
        if (seen >= 2) continue;
        const hits = [];
        for (let r = 0; r < n; r++) {
          for (let c = 0; c < n; c++) {
            if (f.fn(r, c, n).toFixed(6) === t) hits.push([r, c]);
          }
        }
        const atCenter = hits.length === 1 && hits[0][0] === mid && hits[0][1] === mid;
        assert.ok(atCenter, `${type} 在 n=${n} 下取值 ${t} 仅占 ${seen} 格且不在中心`);
      }
    }
  }
});
console.log("\n全部 " + checks + " 组不变量通过");
