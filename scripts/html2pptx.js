#!/usr/bin/env node
/**
 * html2pptx.js — HeiGe-PPT 双格式交付转换器
 *
 * 把一份 HeiGe-PPT 单文件 HTML deck 转成可编辑的 .pptx。
 * 同一份 HTML 设计源，浏览器里读真实渲染几何（位置/字号/颜色/对齐），
 * 等比映射到 PowerPoint 文本框、色块、线条。客户拿 PPT 就能改字改价。
 *
 * 设计原则：
 *   - 通用，不认版式 class。读的是渲染后的几何，对任意 HeiGe-PPT deck 都成立。
 *   - 文字一律转成原生可编辑文本框（不截图）。
 *   - 纯色块、边框、细线还原成 PPT 形状。
 *   - 复杂图形（CSS 渐变、纹理背景层和 SVG 框架图等）无法无损转 → 转成同位置的图片占位，并在控制台明确提示人工补。
 *     宁可诚实降级，不硬转出一个崩的图。
 *
 * 用法：
 *   node html2pptx.js <deck.html> [out.pptx] [--offline]
 *
 *   --offline  离线模式：拦截并 abort 一切非 file:// 网络请求。
 *              转换来源不明的第三方 deck 时务必开启，防页面脚本外联。
 *
 * 依赖：pptxgenjs、playwright-core（用系统已装的 Chromium / Chrome）。
 */
const fs = require("fs");
const path = require("path");
const os = require("os");
const pptxgen = require("pptxgenjs");

// ---------- 舞台逻辑尺寸（与 deck-production-spec 一致：1280×720）→ PPT 13.33×7.5 英寸 ----------
const STAGE_W = 1280, STAGE_H = 720;
const IN_W = 13.333, IN_H = 7.5;
const PX2IN = IN_W / STAGE_W;            // px → inch
const NAVIGATION_TIMEOUT_MS = 10_000;
const px = (v) => +(v * PX2IN).toFixed(3);
// CSS px 字号 → pt。PPT 一个逻辑像素 = IN_W/STAGE_W 英寸，1 英寸 = 72pt。
const PT = (cssPx) => +(cssPx * PX2IN * 72).toFixed(1);

// ---------- 浏览器自动探测：Playwright 官方路径优先，缓存和系统 Chrome / Edge 兜底（跨平台） ----------
function findBrowser(chromium) {
  const cands = [];
  try {
    if (chromium && typeof chromium.executablePath === "function") {
      cands.push(chromium.executablePath());
    }
  } catch (e) { /* Playwright browser is not installed */ }
  const home = os.homedir();
  const plat = process.platform;
  const pwRoot = process.env.PLAYWRIGHT_BROWSERS_PATH ||
    (plat === "win32" ? path.join(home, "AppData/Local/ms-playwright")
     : plat === "linux" ? path.join(home, ".cache/ms-playwright")
     : path.join(home, "Library/Caches/ms-playwright"));
  try {
    for (const dir of fs.readdirSync(pwRoot)) {
      if (!dir.startsWith("chromium")) continue;
      for (const sub of ["chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
                          "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
                          "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
                          "chrome-linux/chrome", "chrome-linux64/chrome", "chrome-win/chrome.exe", "chrome-win64/chrome.exe",
                          "chrome-headless-shell-mac-arm64/chrome-headless-shell",
                          "chrome-headless-shell-mac-x64/chrome-headless-shell",
                          "chrome-headless-shell-linux64/chrome-headless-shell",
                          "chrome-headless-shell-win64/chrome-headless-shell.exe",
                          "chrome-mac/headless_shell", "chrome-linux/headless_shell", "chrome-win/headless_shell.exe"]) {
        cands.push(path.join(pwRoot, dir, sub));
      }
    }
  } catch (e) { /* no playwright cache */ }
  cands.push(
    // mac
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    // linux
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium",
    "/opt/google/chrome/chrome", "/usr/bin/microsoft-edge",
    // windows
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    path.join(home, "AppData/Local/Google/Chrome/Application/chrome.exe"),
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
  );
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
  return null;
}

// ---------- 颜色工具 ----------
// 解析 rgb()/rgba() 颜色，兼容传统逗号语法与 CSS Color 4 空格语法（rgb(255 0 0 / 50%)）。
// 返回 { hex, alpha }；alpha < 0.05 视为无色返回 null。
function parseColor(c) {
  if (!c) return null;
  const m = String(c).match(/rgba?\(([^)]+)\)/i);
  if (!m) return null;
  const body = m[1].trim();
  let rgbParts, a = 1;
  if (body.includes(",")) {                          // 传统逗号语法 rgb(r, g, b[, a])
    const parts = body.split(",").map(s => parseFloat(s.trim()));
    rgbParts = parts.slice(0, 3);
    if (parts.length > 3 && !Number.isNaN(parts[3])) a = parts[3];
  } else {                                           // CSS Color 4 空格语法 rgb(r g b / a)
    const [rgbStr, aStr] = body.split("/");
    rgbParts = rgbStr.trim().split(/\s+/).map(s => parseFloat(s));
    if (aStr !== undefined) {
      const t = aStr.trim();
      a = t.endsWith("%") ? parseFloat(t) / 100 : parseFloat(t);
    }
  }
  if (rgbParts.length < 3 || rgbParts.some(Number.isNaN) || Number.isNaN(a)) return null;
  a = Math.max(0, Math.min(1, a));
  if (a < 0.05) return null;                         // 近全透明 → 当作无色
  const hex = rgbParts.map(n => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0")).join("").toUpperCase();
  return { hex, alpha: a };
}
function rgbToHex(c) {
  const p = parseColor(c);
  return p ? p.hex : null;
}
// pptxgenjs 的 transparency 语义：0 = 不透明，100 = 全透明。
function transparencyOf(c) {
  const p = parseColor(c);
  return p && p.alpha < 1 ? Math.round(100 * (1 - p.alpha)) : 0;
}
const isLightish = (hex) => {
  if (!hex) return true;
  const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) > 140;
};

// ---------- 中文字体兜底：webfont 名 → PPT 安全字体 ----------
function mapFont(family) {
  const families = String(family || "").split(",").map(f => f.trim().replace(/^['"]|['"]$/g, "").toLowerCase());
  for (const f of families) {
    if (/^(monospace|ui-monospace|consolas|courier(?: new)?|(?:jetbrains|roboto|noto sans) mono)$/.test(f)) return "Consolas";
    if (/^(noto serif(?: sc| tc| cjk sc| cjk tc)?|source han serif.*|songti.*|simsun|宋体|宋)$/.test(f)) return "宋体";
    if (/^(serif|ui-serif|georgia|times(?: new roman)?|playfair display)$/.test(f)) return "Georgia";
    if (/^(sans-serif|system-ui|ui-sans-serif|arial|helvetica(?: neue)?|inter|noto sans.*|source han sans.*|pingfang.*|microsoft yahei|微软雅黑)$/.test(f)) return "微软雅黑";
  }
  return "微软雅黑";
}

async function extract(htmlPath, { offline = false } = {}) {
  const { chromium } = require("playwright-core");
  const { pathToFileURL } = require("url");
  const exe = findBrowser(chromium);
  if (!exe) throw new Error("找不到可用的 Chromium / Chrome。请装 Chrome，或在 scripts 目录运行 npx --no-install playwright-core install chromium。");
  const browser = await chromium.launch({ executablePath: exe, headless: true });
  try {
  const page = await browser.newPage({ viewport: { width: STAGE_W, height: STAGE_H }, deviceScaleFactor: 2 });
  if (offline) {
    // 离线模式：只放行 file:/data:/blob:，其余请求一律 abort。
    // 不可信 deck 的内嵌脚本可能在转换窗口期发起网络请求，批量转换第三方 deck 时必须开。
    await page.route("**/*", (route) => {
      const u = route.request().url();
      if (/^(file|data|blob):/.test(u)) return route.continue();
      return route.abort();
    });
  }
  // DOM 可用就进入转换，远程 stylesheet / webfont 不得阻塞整份 deck。
  // 导航本身也显式封顶，避免浏览器默认 30s 超时重新引入长时间挂起。
  await page.goto(pathToFileURL(htmlPath).href, {
    waitUntil: "domcontentloaded",
    timeout: NAVIGATION_TIMEOUT_MS,
  }).catch((e) => { throw new Error("无法加载 HTML: " + e.message); });
  await Promise.race([
    page.evaluate(() => document.fonts && document.fonts.ready),
    page.waitForTimeout(3000),
  ]).catch(() => {});                                   // webfont 就绪或 3s 兜底，谁先到算谁
  await page.waitForTimeout(250);                       // 字体替换后再稳一帧
  // 关掉切页动画。注意：不强制所有页叠在 inset:0 同时可见——那会让一页的元素几何/截图
  // 串进相邻页。改为逐页「只显示当前页」隔离量取。
  await page.addStyleTag({ content: `*{transition:none!important;animation:none!important}
    .slide{transform:none!important}
    .slide.he-solo{opacity:1!important;visibility:visible!important;position:absolute!important;inset:0!important;z-index:9999!important}
    .slide.he-need-display{display:block!important}
    .slide.he-hide{opacity:0!important;visibility:hidden!important}
    body>.he-toolbar,body>.he-showbar,body>.lb,body>.hud,body>.bar,body>.hint,
    body>.brandmark,body>.prog,body>.pgfoot,body>.toolbar{display:none!important}` });

  const slideCount = await page.evaluate(() => document.querySelectorAll(".slide").length);
  if (!slideCount) throw new Error("这份 HTML 里没有 .slide 页面，不是 HeiGe-PPT deck？");

  // 单页几何提取函数（在浏览器里对「当前隔离可见」的那一页跑）
  const extractOne = (idx) => page.evaluate((idx) => {
    const stage = document.querySelector(".stage") || document.body;
    const slides = [...document.querySelectorAll(".slide")];
    const slide = slides[idx];
    const sr = stage.getBoundingClientRect();
    const sx = 1280 / sr.width, sy = 720 / sr.height;

    const cs = (el) => getComputedStyle(el);
    // 四边取最宽的一条边框及其颜色：分割线常用单边 border-bottom/border-top，
    // 只读 borderTop 会把颜色回退成 currentColor、或整条漏检。
    const maxBorder = (s) => {
      let best = { w: 0, color: null };
      for (const side of ["Top", "Right", "Bottom", "Left"]) {
        const w = parseFloat(s["border" + side + "Width"]) || 0;
        if (w > best.w) best = { w, color: s["border" + side + "Color"] };
      }
      return best;
    };
    const visible = (el, r) => {
      const s = cs(el);
      return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none" && +s.opacity > 0.05;
    };
    // 祖先链可见性：opacity 不继承（父级 opacity:0 时子元素 computed 仍是 1），
    // 沿父链逐层判定，动画 deck 入场前的 opacity:0 子树不得进 PPT。
    const visibleDeep = (el, r) => {
      if (!visible(el, r)) return false;
      for (let a = el.parentElement; a && a !== slide; a = a.parentElement) {
        const s = cs(a);
        if (s.display === "none" || s.visibility === "hidden" || +s.opacity <= 0.05) return false;
      }
      return true;
    };
    const hasDirectText = (el) => {
      for (const n of el.childNodes) if (n.nodeType === 3 && n.textContent.trim() !== "") return true;
      return false;
    };
    // 相对舞台的逻辑坐标
    const rectOf = (el) => {
      const r = el.getBoundingClientRect();
      return { x: (r.left - sr.left) * sx, y: (r.top - sr.top) * sy, w: r.width * sx, h: r.height * sy, raw: r };
    };

    const out = { texts: [], shapes: [], svgs: [], imgs: [], bg: null, dedupSkipped: 0, imgSkipped: 0 };
    // Rasterize the graphical layer when CSS images/gradients (including pseudo-elements)
    // cannot be represented as native shapes. Text remains independently editable.
    const imagePaint = (el) => [null, "::before", "::after"].some(pseudo => {
      const style = getComputedStyle(el, pseudo);
      return style.backgroundImage && style.backgroundImage !== "none" &&
        (!pseudo || (style.content !== "none" && style.content !== "normal"));
    });
    out.needsRaster = [document.body, stage, slide, ...slide.querySelectorAll("*")]
      .some(el => visibleDeep(el, el.getBoundingClientRect()) && imagePaint(el));
    out.rasterClip = { x: sr.left, y: sr.top, width: sr.width, height: sr.height };
    // 背景色：.slide 自身透明时回退取 .stage / body。深色 deck 常把底色画在舞台或 body 上，
    // 只读 .slide 会拿到透明 → PPT 落默认白底 → 浅色正文整页看不见。
    const transp = (c) => !c || /rgba?\(0,\s*0,\s*0,\s*0\)|transparent/.test(c);
    out.bg = cs(slide).backgroundColor;
    if (transp(out.bg)) out.bg = cs(stage).backgroundColor;
    if (transp(out.bg)) out.bg = cs(document.body).backgroundColor;
    if (transp(out.bg)) {
      // 渐变或背景图画在 background-image 里，backgroundColor 拿到的是透明。
      // 不退一步的话 PPT 会落白底，深色渐变页上的浅色正文整页看不见。
      // 这里取 gradient 里第一个颜色兜底，并在 main 里提示底色是估算的。
      for (const el of [slide, stage, document.body]) {
        const gi = cs(el).backgroundImage;
        if (gi && gi !== "none") {
          const m = gi.match(/(?:rgba?|hsla?)\([^)]+\)|#[0-9a-fA-F]{3,8}/);
          if (m) { out.bg = m[0]; out.bgFromImage = true; break; }
        }
      }
    }

      // 背景色块 / 边框 / 细线：非文字、有可见背景或边框的块
      const blockSel = "div,section,span,header,aside,figure,hr";
      slide.querySelectorAll(blockSel).forEach((el) => {
        if (hasDirectText(el)) return;                  // 文字块走文字通道
        // 只有当元素基本就是这个 svg（svg 占了 ≥80% 面积）才整块跳过；否则容器自己的底色/
        // 边框照常出（svg 作为图片叠在上层），避免带小图标的卡片整张丢底色。
        const _svg = el.querySelector("svg");
        if (_svg) {
          const er = el.getBoundingClientRect(), gr = _svg.getBoundingClientRect();
          if (er.width && er.height && (gr.width * gr.height) / (er.width * er.height) > 0.8) return;
        }
        const r = rectOf(el);
        if (!visibleDeep(el, r.raw)) return;
        const s = cs(el);
        const bg = s.backgroundColor;
        const hasBg = bg && !/rgba?\(0, 0, 0, 0\)|transparent/.test(bg);
        const bd = maxBorder(s);
        const hasBorder = bd.w > 0 && bd.color && !/rgba?\(0, 0, 0, 0\)/.test(bd.color);
        const thinLine = (r.h <= 4 && r.w > 6) || (r.w <= 4 && r.h > 6);  // 细分割线
        if (!hasBg && !hasBorder && !thinLine) return;
        out.shapes.push({
          x: r.x, y: r.y, w: r.w, h: r.h,
          fill: hasBg ? bg : null,
          border: hasBorder ? { color: bd.color, w: bd.w } : null,
          line: (!hasBg && !hasBorder && thinLine) ? (r.h <= 4 ? "h" : "v") : null,
          lineColor: bg && !/rgba?\(0, 0, 0, 0\)/.test(bg) ? bg : (bd.color || s.borderTopColor),
        });
      });

      // SVG：记录位置 → 转图占位。给入选 svg 打标记，保证后续截图与几何数组下标一一对应。
      slide.querySelectorAll("svg").forEach((el) => {
        const r = rectOf(el);
        if (r.w <= 8 || r.h <= 8) return;
        // 隐藏的 svg（入场动画未触发、display:none 容器里的）不该入选，否则会截到空白，
        // 或者截图失败后在 PPT 里平白多一个「图形转换失败」的红框。
        if (!visibleDeep(el, r.raw)) return;
        el.setAttribute("data-he-svg", "1");
        out.svgs.push({ x: r.x, y: r.y, w: r.w, h: r.h });
      });

      // <img> 和 <canvas>：走同一条截图通道，不读原文件。
      // 这样 data URI / 相对路径 / 跨域 URL 一视同仁，也不担心图片没加载完拿到空数据。
      //
      // 关键：每个元素打一个唯一序号，截图阶段按序号取，不能靠下标对齐。
      // img 和 canvas 是两次 querySelectorAll 收集的，顺序和文档顺序不一致；
      // 截图用 [data-he-shot] 拿到的是文档顺序，混排时会张冠李戴。
      let shotSeq = 0;
      const collectShot = (el) => {
        const r = rectOf(el);
        if (r.w <= 8 || r.h <= 8) return;
        if (!visibleDeep(el, r.raw)) return;
        const seq = shotSeq++;
        el.setAttribute("data-he-shot", String(seq));
        out.imgs.push({ x: r.x, y: r.y, w: r.w, h: r.h, seq });
      };

      slide.querySelectorAll("img").forEach((el) => {
        // 没加载成功的图不截，否则会得到一张空白图冒充正常内容
        if (!el.complete || !el.naturalWidth) { out.imgSkipped++; return; }
        collectShot(el);
      });
      slide.querySelectorAll("canvas").forEach(collectShot);

      // 文字：取「自身带直接文字」的块。含 block 级子元素的容器不整段取，
      // 而是用 Range 精确量取「该块自身直接文字」的几何，各成一框，
      // 避免 line-height / display:block 子元素折行导致的几何错位与重叠，也不丢失直接文字。
      // section/header/aside/figure 必须进来：它们在 blockSel 里，带直接文字时会被形状通道
      // 排除掉（hasDirectText 直接 return），文字通道又不含它们，那段文字就两头落空。
      const textSel = "h1,h2,h3,h4,h5,h6,p,li,span,div,a,b,strong,em,i,blockquote,figcaption,cite,td,th,section,header,aside,figure";
      const seen = new Set();
      const hasBlockChild = (el) => {
        for (const c of el.children) {
          const d = cs(c).display;
          if (d === "block" || d === "flex" || d === "grid" || d === "list-item" || d === "table") return true;
        }
        return false;
      };
      // 量取一组「直接子节点」（文本节点 + 内联元素）的合并包围盒
      const directRect = (el) => {
        const rng = document.createRange();
        let lo = Infinity, to = Infinity, ro = -Infinity, bo = -Infinity, got = false;
        el.childNodes.forEach((n) => {
          const isInlineEl = n.nodeType === 1 && /^(inline|inline-block|inline-flex)$/.test(cs(n).display);
          if (n.nodeType === 3 ? n.textContent.trim() !== "" : isInlineEl) {
            try {
              rng.selectNodeContents(n.nodeType === 3 ? n : n);
              const rr = (n.nodeType === 3 ? rng.getBoundingClientRect() : n.getBoundingClientRect());
              if (rr.width || rr.height) { lo = Math.min(lo, rr.left); to = Math.min(to, rr.top); ro = Math.max(ro, rr.right); bo = Math.max(bo, rr.bottom); got = true; }
            } catch (e) {}
          }
        });
        if (!got) return null;
        return { x: (lo - sr.left) * sx, y: (to - sr.top) * sy, w: (ro - lo) * sx, h: (bo - to) * sy,
                 raw: { left: lo, top: to, width: ro - lo, height: bo - to } };
      };
      const pushText = (el, r) => {
        const s = cs(el);
        const runs = [];
        el.childNodes.forEach((n) => {
          if (n.nodeType === 3) {
            const t = n.textContent.replace(/\s+/g, " ");
            if (t.trim()) runs.push({ text: t, color: s.color, bold: +s.fontWeight >= 600, italic: s.fontStyle === "italic" });
          } else if (n.nodeType === 1 && n.tagName === "BR") {
            runs.push({ br: true });                    // 保留 <br> 强制换行结构
          } else if (n.nodeType === 1 && /^(inline|inline-block|inline-flex)$/.test(cs(n).display)) {
            const ss = getComputedStyle(n);
            const t = n.textContent.replace(/\s+/g, " ");
            // 记录内联 run 自身字号：大数字+小单位混排时，build 按 run 各自设 fontSize，
            // 否则整框压平成父级字号，视觉锤变形。
            if (t.trim()) { runs.push({ text: t, color: ss.color, bold: +ss.fontWeight >= 600, italic: ss.fontStyle === "italic", size: parseFloat(ss.fontSize) });
              n.setAttribute("data-he-consumed", "1"); }   // 标记：已并入父块，勿再单独成框
          }
        });
        if (!runs.some(x => x.text)) return;
        // 去重 key 用完整文本（不用前 24 字截断）：同位置且全文相同才判重，
        // 截断版会把「前缀相同、后半不同」的两个框误杀一个。
        const key = Math.round(r.x) + ":" + Math.round(r.y) + ":" + runs.map(x => x.text || "↵").join("").trim();
        if (seen.has(key)) { out.dedupSkipped++; return; } seen.add(key);
        el.setAttribute("data-he-text", "1");
        const lines = runs.filter(x => x.br).length + 1;  // <br> 行数
        out.texts.push({
          x: r.x, y: r.y, w: r.w, h: r.h, runs, lines,
          font: s.fontFamily, size: parseFloat(s.fontSize),
          align: s.textAlign === "center" ? "center" : s.textAlign === "right" || s.textAlign === "end" ? "right" : "left",
          letter: parseFloat(s.letterSpacing) || 0,
          lh: parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.2,
        });
      };
      slide.querySelectorAll(textSel).forEach((el) => {
        if (el.hasAttribute("data-he-consumed")) return;  // 已被父块并入，勿重复成框
        if (!hasDirectText(el)) return;
        if (hasBlockChild(el)) {
          // 混合块：只把它自己的直接文字 + 内联段量成一框，block 子元素留给后续遍历各自成框
          const dr = directRect(el);
          if (dr && dr.w > 1 && dr.h > 1 && visibleDeep(el, dr.raw)) pushText(el, dr);
          return;
        }
        const r = rectOf(el);
        if (!visibleDeep(el, r.raw)) return;
        // 自带底色/边框的文字元素（CTA 按钮、徽章、数据 chip）：先在同位置铺色块再叠文字，
        // 否则转出的 PPT 只剩一行悬空文字，彩色圆角块消失。
        const es = cs(el);
        const eHasBg = es.backgroundColor && !/rgba?\(0, 0, 0, 0\)|transparent/.test(es.backgroundColor);
        const ebd = maxBorder(es);
        const eHasBorder = ebd.w > 0 && ebd.color && !/rgba?\(0, 0, 0, 0\)/.test(ebd.color);
        if (eHasBg || eHasBorder) out.shapes.push({ x: r.x, y: r.y, w: r.w, h: r.h,
          fill: eHasBg ? es.backgroundColor : null,
          border: eHasBorder ? { color: ebd.color, w: ebd.w } : null, line: null, lineColor: null });
        pushText(el, r);
      });
    return out;
  }, idx);

  // 逐页隔离量取：只显示第 idx 页，量完几何 + 截该页 SVG，再切下一页。
  const slidesData = [];
  for (let i = 0; i < slideCount; i++) {
    await page.evaluate((i) => {
      const slides = [...document.querySelectorAll(".slide")];
      slides.forEach((s, k) => {
        s.classList.remove("he-solo", "he-hide", "he-need-display");
        if (k === i) {
          // 有的 deck 用 display:none 切页（而不是 opacity/visibility）。这类页
          // getBoundingClientRect 全是 0，量不到任何东西，整页会变成空白 PPT。
          // 只对确认是 none 的那页补 display，不碰 flex/grid 布局的页面。
          if (getComputedStyle(s).display === "none") s.classList.add("he-need-display");
          s.classList.add("he-solo");
        } else {
          s.classList.add("he-hide");
        }
      });
    }, i);
    await page.waitForTimeout(60);
    const sd = await extractOne(i);
    if (sd.needsRaster) {
      // Hide only text nodes represented in native PPT text runs. A CSS rule on
      // their parent would also hide unrelated block children (buttons, labels, SVG).
      // display:contents preserves layout, including anonymous flex text items.
      await page.evaluate(() => {
        const slide = document.querySelector(".slide.he-solo");
        const nodes = new Set();
        slide.querySelectorAll("[data-he-text]").forEach(el => {
          el.childNodes.forEach(n => { if (n.nodeType === Node.TEXT_NODE) nodes.add(n); });
        });
        slide.querySelectorAll("[data-he-consumed]").forEach(el => {
          const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          while (walk.nextNode()) nodes.add(walk.currentNode);
        });
        nodes.forEach(node => {
          const wrapper = document.createElement("span");
          wrapper.setAttribute("data-he-hidden-glyph", "1");
          wrapper.style.cssText = "display:contents!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important";
          node.replaceWith(wrapper);
          wrapper.appendChild(node);
        });
      });
      try {
        const buffer = await page.screenshot({ type: "png", clip: sd.rasterClip, animations: "disabled" });
        sd.backgroundRaster = "data:image/png;base64," + buffer.toString("base64");
        sd.shapes = [];
        sd.svgs = [];
        sd.imgs = [];
        sd.imgSkipped = 0;
      } catch (error) {
        throw new Error("CSS gradient/texture screenshot failed on slide " + (i + 1) + ": " + error.message);
      } finally {
        await page.evaluate(() => {
          document.querySelectorAll("[data-he-hidden-glyph]").forEach(el => el.replaceWith(...el.childNodes));
        });
      }
    }
    // 截本页 SVG（此刻只有本页可见，截图不会串入相邻页背景）。
    // 用 data-he-svg 标记选取，与 out.svgs 的入选口径一致，避免小图标导致下标错位。
    if (sd.svgs.length) {
      const svgEls = await page.$$(".slide.he-solo svg[data-he-svg]");
      for (let j = 0; j < sd.svgs.length && j < svgEls.length; j++) {
        try {
          const buf = await svgEls[j].screenshot({ type: "png", omitBackground: true });
          sd.svgs[j].data = "data:image/png;base64," + buf.toString("base64");
        } catch (e) { sd.svgs[j].data = null; }
      }
    }
    // 截本页 <img>/<canvas>：按渲染结果截图，不读原文件。
    // 用 JPEG 而不用 PNG：照片类内容 PNG 无损压不动，一张全屏照片就能让 PPTX 涨到几 MB。
    // 这里截的是「渲染后的画面」，本来就带着页面底色，不需要 alpha，JPEG 88 在视觉上看不出差别。
    if (sd.imgs.length) {
      for (const im of sd.imgs) {
        try {
          const handle = await page.$(`.slide.he-solo [data-he-shot="${im.seq}"]`);
          if (!handle) { im.data = null; continue; }
          const buf = await handle.screenshot({ type: "jpeg", quality: 88 });
          im.data = "data:image/jpeg;base64," + buf.toString("base64");
        } catch (e) { im.data = null; }
      }
    }
    slidesData.push(sd);
  }

  // 文本去重可观测：静默丢弃会让叠层标题/图例无声消失，至少给人工确认留线索。
  const dedupSkipped = slidesData.reduce((n, sd) => n + (sd.dedupSkipped || 0), 0);
  if (dedupSkipped > 0) {
    console.warn(`⚠ 提示：有 ${dedupSkipped} 个文本框因「同位置同文本」被去重跳过，请人工确认是否有叠层内容被丢弃。`);
  }
  const imgSkipped = slidesData.reduce((n, sd) => n + (sd.imgSkipped || 0), 0);
  if (imgSkipped > 0) {
    console.warn(`⚠ 注意：有 ${imgSkipped} 张图片没能加载成功（相对路径 404、离线模式拦截、或懒加载未触发），已跳过，不会出现在 PPT 里。`);
  }
  const bgFromImage = slidesData.filter((sd) => sd.bgFromImage).length;
  if (bgFromImage > 0) {
    console.warn(`⚠ 提示：有 ${bgFromImage} 页的底色是渐变或背景图，PPT 里只能取第一个颜色近似，不是原样渐变。`);
  }

  return slidesData;
  } finally {
    await browser.close().catch(() => {});               // 异常路径也关闭浏览器，杜绝进程泄漏
  }
}

function build(slidesData, outPath) {
  const pres = new pptxgen();
  pres.defineLayout({ name: "HE16x9", width: IN_W, height: IN_H });
  pres.layout = "HE16x9";
  pres.author = "HeiGe-PPT";
  pres.title = path.basename(outPath, ".pptx");

  let svgWarnings = 0, svgFailed = 0, imgEmbedded = 0, imgFailed = 0;
  slidesData.forEach((sd) => {
    const s = pres.addSlide();
    const bgHex = rgbToHex(sd.bg);
    if (bgHex) s.background = { color: bgHex };

    if (sd.backgroundRaster) {
      s.addImage({ data: sd.backgroundRaster, x: 0, y: 0, w: IN_W, h: IN_H });
      svgWarnings++;
    }

    // 1) 背景块 / 边框 / 线 先铺底
    sd.shapes.forEach((sp) => {
      if (sp.line) {
        const col = rgbToHex(sp.lineColor) || "B6AB95";
        const lt = transparencyOf(sp.lineColor);
        if (sp.line === "h") s.addShape(pres.shapes.LINE, { x: px(sp.x), y: px(sp.y + sp.h / 2), w: px(sp.w), h: 0, line: { color: col, width: Math.max(0.5, sp.h * 0.75), transparency: lt } });
        else s.addShape(pres.shapes.LINE, { x: px(sp.x + sp.w / 2), y: px(sp.y), w: 0, h: px(sp.h), line: { color: col, width: Math.max(0.5, sp.w * 0.75), transparency: lt } });
        return;
      }
      const fill = rgbToHex(sp.fill);
      const opt = { x: px(sp.x), y: px(sp.y), w: px(sp.w), h: px(sp.h) };
      opt.fill = fill ? { color: fill, transparency: transparencyOf(sp.fill) } : { type: "none" };
      opt.line = sp.border ? { color: rgbToHex(sp.border.color) || "999999", width: Math.max(0.5, sp.border.w * 0.75), transparency: transparencyOf(sp.border.color) } : { type: "none" };
      s.addShape(pres.shapes.RECTANGLE, opt);
    });

    // 2) SVG 占位图（同位置）
    sd.svgs.forEach((sv) => {
      if (sv.data) {
        s.addImage({ data: sv.data, x: px(sv.x), y: px(sv.y), w: px(sv.w), h: px(sv.h) });
        svgWarnings++;
      } else {
        // 截图失败：留一个红色虚线占位框 + 提示文字，别让图无声消失、控制台还显示已生成
        s.addShape(pres.shapes.RECTANGLE, { x: px(sv.x), y: px(sv.y), w: px(sv.w), h: px(sv.h),
          fill: { type: "none" }, line: { color: "C0392B", width: 1, dashType: "dash" } });
        s.addText("图形转换失败，请人工补", { x: px(sv.x), y: px(sv.y), w: px(sv.w), h: px(sv.h),
          align: "center", valign: "middle", fontSize: 9, color: "C0392B" });
        svgFailed++;
      }
    });

    // 2.5) <img>/<canvas>：按渲染结果嵌入，位置与尺寸对齐原样
    sd.imgs.forEach((im) => {
      if (im.data) {
        s.addImage({ data: im.data, x: px(im.x), y: px(im.y), w: px(im.w), h: px(im.h) });
        imgEmbedded++;
      } else {
        s.addShape(pres.shapes.RECTANGLE, { x: px(im.x), y: px(im.y), w: px(im.w), h: px(im.h),
          fill: { type: "none" }, line: { color: "C0392B", width: 1, dashType: "dash" } });
        s.addText("图片转换失败，请人工补", { x: px(im.x), y: px(im.y), w: px(im.w), h: px(im.h),
          align: "center", valign: "middle", fontSize: 9, color: "C0392B" });
        imgFailed++;
      }
    });

    // 3) 文字（最上层，原生可编辑）
    sd.texts.forEach((t) => {
      // run 序列：把 <br> 标记转成「在前一段挂 breakLine」。
      const runs = [];
      t.runs.forEach((r) => {
        if (r.br) { if (runs.length) runs[runs.length - 1].options.breakLine = true; return; }
        runs.push({
          text: r.text,
          options: {
            color: rgbToHex(r.color) || (isLightish(bgHex) ? "222B28" : "F4EFE6"),
            transparency: transparencyOf(r.color),
            bold: r.bold, italic: r.italic, breakLine: false,
            // run 级字号（内联 <span> 等自带字号时）覆盖框级字号
            ...(r.size ? { fontSize: Math.max(7, +(PT(r.size) * 0.92).toFixed(1)) } : {}),
          },
        });
      });
      if (!runs.length) return;
      const lines = t.lines || 1;
      // 字号：HTML px → pt，PPT 中文字面略大，乘 0.92 收一档，避免行间咬合。
      const sizePt = Math.max(7, +(PT(t.size) * 0.92).toFixed(1));
      // 文本框高度：区分三种情况。
      const lineIn = PT(t.size) / 72 * 1.18;             // 单行高度（英寸）
      const realH = px(t.h);                             // HTML 实测块高
      const autoMulti = lines === 1 && realH > lineIn * 1.6;  // 自动换行的多行段落（无 <br>，但实测占多行）
      let boxH, valign, ytop;
      if (autoMulti) {
        // 多行段落：用实测高，从顶部往下排（居中会让首行上飘、末行骑到卡片下边）。
        boxH = realH + lineIn * 0.35;
        valign = "top";
        ytop = px(t.y) - 0.02;
      } else {
        // 单行 / <br> 控制的多行：按行数算高，居中对齐到原始几何中线，避免 PPT 默认上内边距让字下沉。
        boxH = lines > 1 ? lineIn * lines : Math.max(realH, lineIn);
        valign = "middle";
        ytop = px(t.y) + realH / 2 - boxH / 2;
      }
      // 宽度：用 HTML 真实宽 + 小余量，让 PPT 在原始宽度内换行，不强行拉宽（拉宽会溢出窄卡、串到隔壁）。
      const boxW = px(t.w) + (lines > 1 ? 0.08 : 0.22);
      const boxX = t.align === "right" ? px(t.x) - 0.06 : px(t.x) - 0.04;
      // 边界 clamp：贴右缘/下缘的框加上余量后会超出页宽/页高，内容挂到幻灯片外。
      const cx0 = Math.max(0, boxX);
      const cy0 = Math.max(0, ytop);
      const cw = Math.max(0.1, Math.min(boxW, IN_W - cx0));
      const ch = Math.max(0.1, Math.min(boxH, IN_H - cy0));
      s.addText(runs, {
        x: cx0, y: cy0, w: cw, h: ch,
        fontFace: mapFont(t.font),
        fontSize: sizePt,
        align: t.align,
        valign,
        margin: 0,
        charSpacing: t.letter ? +(t.letter * PX2IN * 72).toFixed(1) : 0,
        lineSpacingMultiple: 1.0,
      });
    });
  });

  return pres.writeFile({ fileName: outPath }).then(() => ({ ok: svgWarnings, failed: svgFailed, imgEmbedded, imgFailed }));
}

async function main(argv = process.argv.slice(2)) {
  const offline = argv.includes("--offline");
  const [inArg, outArg] = argv.filter((a) => a !== "--offline");
  if (!inArg) { console.error("用法: node html2pptx.js <deck.html> [out.pptx] [--offline]"); return 1; }
  const htmlPath = path.resolve(inArg);
  if (!fs.existsSync(htmlPath)) { console.error("找不到文件:", htmlPath); return 1; }
  const outPath = path.resolve(outArg || htmlPath.replace(/\.html?$/i, "") + ".pptx");

  console.log("→ 读取 deck 渲染几何 …");
  const data = await extract(htmlPath, { offline });
  if (offline) console.log("→ 离线模式：已拦截全部非 file:// 网络请求");
  console.log(`→ 解析到 ${data.length} 页，开始生成可编辑 PPTX …`);
  const { ok: svgN, failed: svgF, imgEmbedded, imgFailed } = await build(data, outPath);
  console.log("✓ 已生成:", outPath);
  if (svgN > 0) {
    console.log(`\n⚠ 提示：本 deck 有 ${svgN} 处复杂图形（CSS 渐变、纹理背景层和 SVG 框架图等）以图片形式嵌入 PPT，无法在 PPT 里编辑。`);
    console.log("  如需在 PPT 中编辑这些图，请用 PowerPoint 的形状重画，或保留 HTML 版作为该图的可编辑源。");
  }
  if (imgEmbedded > 0) {
    console.log(`\n→ 已嵌入 ${imgEmbedded} 张图片 / 画布（按渲染结果截图，位置与尺寸对齐原页面）。`);
  }
  if (svgF > 0 || imgFailed > 0) {
    const parts = [];
    if (svgF > 0) parts.push(`${svgF} 处图形`);
    if (imgFailed > 0) parts.push(`${imgFailed} 张图片`);
    console.log(`\n⚠ 注意：有 ${parts.join("、")}截图失败，已在对应位置留红色虚线占位框，请人工补图。`);
  }
  return 0;
}

if (require.main === module) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((e) => { console.error("转换失败:", e.message); process.exitCode = 1; });
}

module.exports = { findBrowser, mapFont, extract, build };
