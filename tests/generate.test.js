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
    "\nglobalThis.T = { generateInfinitePuzzle, getGridSize, getStage, " +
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
// 不变量二：阶段编号随关卡不减，覆盖 1 到 6
// ---------------------------------------------------------------------------
check("阶段编号随关卡不减且覆盖 1 至 6", () => {
  let prev = 0;
  const seen = new Set();
  for (let level = 1; level <= 400; level++) {
    const s = T.getStage(level);
    assert.ok(s >= prev, `第 ${level} 关阶段回退`);
    assert.ok(s >= 1 && s <= 6, `第 ${level} 关阶段 ${s} 越界`);
    prev = s;
    seen.add(s);
  }
  for (let s = 1; s <= 6; s++) assert.ok(seen.has(s), `阶段 ${s} 未出现`);
});

// ---------------------------------------------------------------------------
// 不变量三：目标色差随关卡递减，收敛后保持正数且不低于下限
// ---------------------------------------------------------------------------
check("目标色差整体递减，阶段首关容许教学缓冲", () => {
  for (let level = 1; level <= 40; level++) {
    const [low, high] = T.getTargetDeltaRange(level);
    assert.ok(low > 0 && high > low, `第 ${level} 关色差区间非法`);
    assert.ok(low >= T.LIMITS.ABS_MIN_OKLAB, `第 ${level} 关色差低于绝对下限`);
  }
  // 新阶段首关设计上给 +0.02 教学缓冲，故该处允许回升
  const isStageFirst = (l) => l === 5 || l === 9 || l === 13 || l === 17 || l === 23;
  let prevHigh = Infinity;
  for (let level = 1; level <= 24; level++) {
    const high = T.getTargetDeltaRange(level)[1];
    if (isStageFirst(level)) {
      assert.ok(high - prevHigh <= 0.03, `第 ${level} 关缓冲回升 ${(high - prevHigh).toFixed(4)} 过大`);
    } else {
      assert.ok(high <= prevHigh + 1e-9, `第 ${level} 关色差未递减`);
    }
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

console.log("\n全部 " + checks + " 组不变量通过");
