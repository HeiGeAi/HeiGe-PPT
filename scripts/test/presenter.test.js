/**
 * 演讲者层注入器的回归测试。
 * 只测注入器与产物的结构，不启动浏览器（浏览器实测看 references/presenter-mode.md 的清单）。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, writeFileSync, copyFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const vm = require('node:vm');

const ROOT = resolve(__dirname, '..');
const INJECT = resolve(ROOT, 'inject-presenter.mjs');
const FIXTURE = resolve(ROOT, '../examples/darktech-keynote.html');

function freshCopy() {
  const dir = mkdtempSync(join(tmpdir(), 'heige-presenter-'));
  const target = join(dir, 'deck.html');
  copyFileSync(FIXTURE, target);
  return target;
}

function runInject(file, extra = []) {
  return execFileSync('node', [INJECT, file, ...extra], { encoding: 'utf8' });
}

function count(html, needle) {
  return html.split(needle).length - 1;
}

test('样品 deck 已经装好演讲者层，且页面身份齐全', () => {
  const html = readFileSync(FIXTURE, 'utf8');
  const slides = count(html, '<section class="slide');
  assert.ok(slides > 0, '样例里应该有 slide');
  assert.equal(count(html, 'data-slide-id="'), slides, '每页都该有 data-slide-id');
  assert.equal(count(html, 'id="he-presenter-style"'), 1, '运行时片段只该有一份');
  assert.ok(html.includes('window.__HE_SPEAKER_NOTES__'), '备注应该挂到 window');
  assert.ok(html.includes('window.__heDeck'), '样例应该暴露 __heDeck 钩子');
});

test('注入器幂等：跑两次不叠加片段、不重复编号', () => {
  const file = freshCopy();
  runInject(file);
  const once = readFileSync(file, 'utf8');
  runInject(file);
  const twice = readFileSync(file, 'utf8');

  assert.equal(count(twice, 'id="he-presenter-style"'), 1, '重复注入后片段仍只有一份');
  assert.equal(count(twice, '<!-- ===== HeiGe 演讲者层'), 1, '片段起始注释不该叠加');
  assert.equal(count(once, 'data-slide-id="'), count(twice, 'data-slide-id="'), '页面身份数量不该变');
  assert.equal(count(twice, 'const SPEAKER_NOTES'), 1, '备注块不该叠加');
});

test('注入后：页面身份与备注一一对齐，且 id 不重复', () => {
  const file = freshCopy();
  // 先把已有的 data-slide-id 去掉，模拟一份裸 deck
  const stripped = readFileSync(file, 'utf8')
    .replace(/ data-slide-id="[^"]*"/g, '')
    .replace(/ data-title="[^"]*"/g, '')
    .replace(/const SPEAKER_NOTES = \[[\s\S]*?\n  \];\n  window\.__HE_SPEAKER_NOTES__ = SPEAKER_NOTES;\n?/, '')
    .replace(/window\.__HE_SPEAKER_NOTES__ = SPEAKER_NOTES;/, '');
  writeFileSync(file, stripped, 'utf8');

  runInject(file);
  const html = readFileSync(file, 'utf8');

  const ids = [...html.matchAll(/data-slide-id="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length > 0, '应该补出页面身份');
  assert.equal(new Set(ids).size, ids.length, 'id 不能重复');

  const notesBlock = html.match(/const SPEAKER_NOTES = (\[[\s\S]*?\n  \]);/);
  assert.ok(notesBlock, '应该插入备注骨架');
  const notes = vm.runInNewContext(`(${notesBlock[1]})`, Object.create(null), { timeout: 1000 });
  assert.equal(notes.length, ids.length, '备注条数应与页数一致');
  notes.forEach((n, i) => assert.equal(n.id, ids[i], `第 ${i + 1} 条备注 id 应与页面一致`));
});

test('没装演讲者层的 deck 也能被注入器救回来', () => {
  const file = freshCopy();
  const bare = readFileSync(file, 'utf8')
    .replace(/<!-- ===== HeiGe 演讲者层[\s\S]*?<!-- ===== \/HeiGe 演讲者层 ===== -->\n?/, '');
  writeFileSync(file, bare, 'utf8');
  assert.ok(!readFileSync(file, 'utf8').includes('__hePresenter'), '前置条件：片段已经拿掉');

  runInject(file);
  const html = readFileSync(file, 'utf8');
  assert.ok(html.includes('__hePresenter'), '片段应该被贴回去');
  assert.ok(/<\/body>\s*$/.test(html) || html.trimEnd().endsWith('</html>'), '文档结尾结构不该被破坏');
});

test('非 deck 的 HTML 会被拒绝，退出码 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'heige-presenter-bad-'));
  const file = join(dir, 'not-a-deck.html');
  writeFileSync(file, '<html><body><p>hello</p></body></html>', 'utf8');
  let code = 0;
  try {
    execFileSync('node', [INJECT, file], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    code = error.status;
  }
  assert.equal(code, 1, '应该以退出码 1 拒绝');
});

test('注入和校验只统计真实页面，保留已有的不同引号和属性顺序', () => {
  const file = freshCopy();
  const decoys = [
    '<!-- <section class="slide"><h1>注释页</h1></section> -->',
    '<section class="slide-nav">导航</section>',
    '<section data-class="slide">其他属性</section>',
    '<div title=\'<section class="slide">\'>说明</div>',
    '<script>const sample = \'<section class="slide">模板</section>\';</script>',
    '<template><section class="slide">备用</section></template>',
    '<style>div::after {content: \'<section class="slide">\';}</style>',
  ];
  const first = "<SECTION data-x='a > b' CLASS = 'lead slide' data-slide-id='intro' data-title='保留标题'>";
  const source = ['<html><body>', ...decoys, first, '<h1>第一页</h1></SECTION>',
    '<section class=slide><!-- <h1>旧标题</h1> --><h2>第二页</h2></section>',
    '<section class="slide active"><h1>第三页</h1></section>', '</body></html>'].join('\n');
  writeFileSync(file, source);
  assert.match(runInject(file, ['--dry-run']), /页数：3/);
  assert.equal(readFileSync(file, 'utf8'), source);
  runInject(file);
  const once = readFileSync(file, 'utf8');
  for (const item of [...decoys, first]) assert.ok(once.includes(item), item);
  const notes = once.match(/const SPEAKER_NOTES = (\[[\s\S]*?\n  \]);/);
  assert.ok(notes);
  const rows = vm.runInNewContext(`(${notes[1]})`, Object.create(null), { timeout: 1000 });
  assert.deepEqual(Array.from(rows, row => [row.id, row.title]),
    [['intro', '保留标题'], ['slide-02', '第二页'], ['slide-03', '第三页']]);
  runInject(file);
  assert.equal(readFileSync(file, 'utf8'), once);
  const checked = spawnSync(process.execPath, [join(ROOT, 'validate-presenter-mode.mjs'), file, '--strict'],
    { encoding: 'utf8' });
  assert.match(checked.stdout, /3 页 \/ 3 条备注/);
  assert.doesNotMatch(checked.stdout + checked.stderr, /缺 data-slide-id|条数对不上/);
});

test('注释里的结束标签和旧备注不改变注入位置', () => {
  const file = freshCopy();
  const comment = '<!-- const SPEAKER_NOTES = []; </body> -->';
  writeFileSync(file, '<html><body>' + comment + "<section class='slide'><h2>标题</h2></section></body></html>");
  assert.match(runInject(file), /页数：1/);
  const html = readFileSync(file, 'utf8');
  assert.ok(html.includes(comment));
  assert.ok(html.lastIndexOf('const SPEAKER_NOTES') > html.indexOf('</section>'));
  assert.ok(html.indexOf('id="he-presenter-style"') > html.indexOf('</section>'));
});

test('没有真实页面时拒绝改写源文件', () => {
  const file = freshCopy();
  const source = '<body><!-- <section class="slide"></section> --><section class="slide-nav"></section></body>';
  writeFileSync(file, source);
  const result = spawnSync(process.execPath, [INJECT, file]);
  assert.equal(result.status, 1);
  assert.equal(readFileSync(file, 'utf8'), source);
});

test('页内模板里的标题和备注不参与当前页面的提取', () => {
  const file = freshCopy();
  const inert = '<template><h1>备用</h1><script>const SPEAKER_NOTES = [];</script></template>';
  writeFileSync(file, '<body><section class="slide">' + inert + '<h1>现场</h1></section></body>');
  runInject(file);
  const html = readFileSync(file, 'utf8');
  assert.ok(html.includes(inert));
  assert.ok(html.includes('data-title="现场"'));
  const checked = spawnSync(process.execPath, [join(ROOT, 'validate-presenter-mode.mjs'), file],
    { encoding: 'utf8' });
  assert.match(checked.stdout, /1 页 \/ 1 条备注/);
});
