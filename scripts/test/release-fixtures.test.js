const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const JSZip = require("jszip");

const SCRIPTS = path.resolve(__dirname, "..");
const REPOSITORY = path.resolve(SCRIPTS, "..");
const CONVERTER = path.join(SCRIPTS, "html2pptx.js");
const FIXTURES = [
  ["product-keynote.html", 12],
  ["campus-talk.html", 11],
];

async function pptxSlideCount(file) {
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  return Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .length;
}

test("tracked release decks convert to nonempty PPTX files with stable page counts", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "heige-ppt-release-"));
  try {
    for (const [name, expectedSlides] of FIXTURES) {
      const input = path.join(REPOSITORY, "examples", name);
      const output = path.join(tmp, name.replace(/\.html$/, ".pptx"));
      assert.ok(fs.statSync(input).size > 0, `${name} is not a tracked nonempty fixture`);

      const converted = spawnSync(process.execPath, [CONVERTER, input, output], {
        cwd: SCRIPTS,
        encoding: "utf8",
        timeout: 60_000,
      });
      assert.equal(converted.status, 0, converted.stdout + converted.stderr);
      assert.ok(fs.existsSync(output), `${name} did not create a PPTX`);
      assert.ok(fs.statSync(output).size > 10_000, `${name} created an empty PPTX`);
      assert.equal(await pptxSlideCount(output), expectedSlides, `${name} page count changed`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("mobile decks fit the visible screen and accept taps on both halves", async (t) => {
  const { chromium } = require("playwright-core");
  const { pathToFileURL } = require("node:url");
  const { findBrowser } = require(CONVERTER);
  const browser = await chromium.launch({ executablePath: findBrowser(chromium), headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    });
    await context.route(/^https?:/, route => route.abort());
    const directory = path.join(REPOSITORY, "examples");
    const decks = fs.readdirSync(directory).filter(name => name.endsWith(".html"));
    assert.ok(decks.length > 0);
    for (const name of decks) {
      await t.test(name, async () => {
        const page = await context.newPage();
        try {
          await page.goto(pathToFileURL(path.join(directory, name)).href);
          for (const [width, height] of [[390, 844], [320, 568], [844, 390], [320, 568]]) {
            await page.setViewportSize({ width, height });
            const stage = await page.evaluate(async () => {
              await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
              const slide = document.querySelector(".slide.is-active").getBoundingClientRect();
              const controls = [...document.querySelectorAll(".he-toolbar button, #he-presenter-btn")];
              const clipped = controls.some(el => {
                const r = el.getBoundingClientRect();
                return r.left < -1 || r.right > document.documentElement.clientWidth + 1;
              });
              return { ...slide.toJSON(), clipped, scroll: document.documentElement.scrollWidth };
            });
            const scale = Math.min(width / 1280, height / 720);
            assert.equal(stage.scroll, width, "deck must not widen the mobile viewport");
            assert.equal(stage.clipped, false, "the toolbar must stay within the viewport");
            assert.ok(Math.abs(stage.width - 1280 * scale) < 1, `slide width ${stage.width} at ${width}×${height}`);
            assert.ok(Math.abs(stage.height - 720 * scale) < 1);
            assert.ok(Math.abs((stage.left + stage.right) / 2 - width / 2) < 1);
            assert.ok(Math.abs((stage.top + stage.bottom) / 2 - height / 2) < 1);
          }
          await page.touchscreen.tap(240, 284);
          assert.equal(await page.locator("#pn").innerText(), "02");
          await page.touchscreen.tap(80, 284);
          assert.equal(await page.locator("#pn").innerText(), "01");
        } finally {
          await page.close();
        }
      });
    }
  } finally {
    await browser.close();
  }
});

test("opening presenter mode with the button keeps the current slide", async (t) => {
  const { chromium } = require("playwright-core");
  const { pathToFileURL } = require("node:url");
  const { findBrowser } = require(CONVERTER);
  const browser = await chromium.launch({ executablePath: findBrowser(chromium), headless: true });
  try {
    for (const name of ["darktech-keynote.html", "campus-talk.html"]) {
      await t.test(name, async () => {
        const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
        try {
          await context.route(/^https?:/, route => route.abort());
          const page = await context.newPage();
          await page.goto(pathToFileURL(path.join(REPOSITORY, "examples", name)).href);
          for (const expected of ["01", "02"]) {
            await page.locator("#he-presenter-btn").click({ timeout: 5000 });
            await page.locator("#he-p-exit").waitFor({ state: "visible", timeout: 5000 });
            assert.equal(await page.locator("#pn").textContent(), expected);
            await page.locator("#he-p-exit").click({ timeout: 5000 });
            assert.equal(await page.locator("#pn").textContent(), expected);
            if (expected === "01") await page.keyboard.press("ArrowRight");
          }
        } finally {
          await context.close();
        }
      });
    }
  } finally {
    await browser.close();
  }
});
