'use strict';
/*
 * 搜索 + 勾选/区间选择 的端到端测试
 * ---------------------------------------------------------------
 * 覆盖用户要求的两件事：
 *   1. 对「已读取（缓存）的候选」做搜索，并对搜索结果批量处理
 *   2. 手动勾选 + Shift 区间选择，且执行范围严格等于勾选集合
 */
const fs = require('fs');
const path = require('path');

let JSDOM, VirtualConsole;
try {
  ({ JSDOM, VirtualConsole } = require('jsdom'));
} catch (e) {
  console.error('这个测试需要 jsdom：npm i -D jsdom');
  process.exit(1);
}

const ROOT = process.argv[2] || path.resolve(__dirname, '../..');
const UID = '5f1e2d3c4b5a69788796a5b4';

const NOTES = [
  { id: 'a1b2c3d4e5f60718293a4b01', title: '杭州这家咖啡馆很好喝' },
  { id: 'a1b2c3d4e5f60718293a4b02', title: '成都火锅探店' },
  { id: 'a1b2c3d4e5f60718293a4b03', title: '上海看展记录' },
  { id: 'a1b2c3d4e5f60718293a4b04', title: '北京书店清单' },
  { id: 'a1b2c3d4e5f60718293a4b05', title: '广州糖水铺' },
];

const cardsHtml = NOTES.map(
  (n, i) =>
    `<section class="note-item"><a class="cover" href="/explore/${n.id}?xsec_token=x"><img alt="备${i}"></a>` +
    `<div class="footer"><div class="title"><span>${n.title}</span></div></div></section>`
).join('');

function makeApp() {
  const html = `<!doctype html><html><body><div class="user-page">
    <div class="user-info"><button>编辑资料</button></div>
    <div class="tab-bar">
      <div class="reds-tab-item sub-tab-list">笔记 20</div>
      <div class="reds-tab-item sub-tab-list active">收藏 5</div>
    </div>
    <div class="feeds-container">${cardsHtml}</div></div></body></html>`;

  const vc = new VirtualConsole();
  const errors = [];
  vc.on('jsdomError', (e) => { if (!/scroll/.test(e.message)) errors.push(e.message); });

  const dom = new JSDOM(html, {
    url: `https://www.xiaohongshu.com/user/profile/${UID}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: vc,
  });
  const win = dom.window;
  win.HTMLElement.prototype.getBoundingClientRect = () => new win.DOMRect(0, 0, 220, 300);
  const store = {};
  const listeners = [];
  const calls = [];

  win.chrome = {
    storage: {
      local: {
        get: (keys) => {
          const out = {};
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (store[k] !== undefined) out[k] = store[k]; });
          return Promise.resolve(out);
        },
        set: (obj) => { Object.assign(store, obj); return Promise.resolve(); },
      },
    },
    runtime: { onMessage: { addListener: (f) => listeners.push(f) }, sendMessage: () => Promise.resolve() },
  };

  function reply(msg, extra) {
    win.dispatchEvent(new win.MessageEvent('message', {
      data: Object.assign({ source: 'RN_BRIDGE', id: msg.id, ok: true }, extra),
      source: win,
      origin: win.location.origin,
    }));
  }
  win.addEventListener('message', (ev) => {
    const m = ev.data;
    if (!m || m.source !== 'RN_UI') return;
    if (m.kind === 'ping') return reply(m, { signer: true, me: UID });
    if (m.kind === 'me') return reply(m, { me: UID });
    if (m.kind === 'call') { calls.push(m); return reply(m, { status: 200, payload: { code: 0, success: true } }); }
  });

  win.document.querySelectorAll('.reds-tab-item').forEach((t) => {
    t.addEventListener('click', () => {
      win.document.querySelectorAll('.reds-tab-item').forEach((x) => x.classList.remove('active'));
      t.classList.add('active');
    });
  });
  win.confirm = () => true;

  for (const r of ['src/core.js', 'src/content/style.js', 'src/content/content.js']) {
    win.eval(fs.readFileSync(path.join(ROOT, r), 'utf8'));
  }

  // Chrome 原生侧边栏有独立的 document，通过消息与页面交换筛选和勾选状态。
  const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
  const { window: panel } = new JSDOM(read('src/sidepanel/sidepanel.html'), {
    runScripts: 'outside-only', virtualConsole: vc,
  });
  let receive;
  panel.chrome = {
    runtime: { onMessage: { addListener: fn => { receive = fn; } } },
    tabs: {
      onActivated: { addListener() {} },
      onUpdated: { addListener() {} },
      query: async () => [{ id: 1, url: win.location.href }],
      sendMessage: (_, msg) => new Promise(resolve => {
        listeners.forEach(fn => fn(msg, {}, resolve));
      }),
    },
  };
  win.chrome.runtime.sendMessage = async msg => receive?.(msg);
  panel.eval(read('src/core.js'));
  panel.eval(read('src/sidepanel/sidepanel.js'));
  const panelDoc = panel.document;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const state = () => win.__rnManager.state;

  return {
    win,
    store,
    calls,
    errors,
    panel,
    state,
    action: (a) => listeners.forEach((fn) => fn({ type: 'RN_ACTION', action: a }, {}, () => {})),
    rows: () => Array.from(panelDoc.querySelectorAll('.rn-item')),
    text: (sel) => (panelDoc.querySelector(sel) || {}).textContent || '',
    click: (sel) => { panelDoc.querySelector(sel).click(); return flush(); },
    clickRow: (idx) => {
      const row = panelDoc.querySelectorAll('.rn-item')[idx];
      row.dispatchEvent(new panel.MouseEvent('click', { bubbles: true }));
      return flush();
    },
    shiftClickRow: (idx) => {
      const row = panelDoc.querySelectorAll('.rn-item')[idx];
      row.dispatchEvent(new panel.MouseEvent('click', { bubbles: true, shiftKey: true }));
      return flush();
    },
    type: (text) => {
      const q = panelDoc.querySelector('#rn-q');
      q.focus();
      q.value = text;
      q.dispatchEvent(new panel.Event('input', { bubbles: true }));
    },
    selectedIds: () => Array.from(state().selected.keys()),
    logs: () => state().logs.map((l) => l.kind + ' ' + l.msg).join('\n'),
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 20000, step = 100) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await wait(step); }
  return false;
};

/** action('start') 是异步的，先等它真正进入 running，再等它结束 */
async function runToEnd(app, timeout = 30000) {
  app.action('start');
  await wait(500);
  const done = await waitFor(() => app.state().running === false, timeout);
  if (!done) throw new Error('运行超时');
  await wait(300);
}

const failures = [];
function check(cond, name, detail) {
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond || !detail ? '' : ' — ' + detail));
  if (!cond) failures.push(name);
}

(async () => {
  const app = makeApp();
  await wait(300);

  const scanned = await waitFor(() => app.state().candidates.length === NOTES.length, 15000);
  check(scanned, '扫描到 ' + NOTES.length + ' 篇候选（实际 ' + app.state().candidates.length + '）');
  check(app.state().selected.size === 0, '扫描后默认不勾选任何笔记');

  /* ---------- 1. 搜索（只过滤显示，不触发任何请求） ---------- */
  console.log('\n## 搜索');
  check(app.rows().length === 5, '初始列表 5 行（实际 ' + app.rows().length + '）');
  check(app.text('#rn-hit') === '5/5', '命中计数 5/5（实际 ' + app.text('#rn-hit') + '）');

  app.type('咖啡');
  check(app.rows().length === 1, '搜「咖啡」只剩 1 行（实际 ' + app.rows().length + '）');
  check(app.text('#rn-hit') === '1/5', '命中计数 1/5（实际 ' + app.text('#rn-hit') + '）');
  check(app.rows()[0].textContent.indexOf('杭州') !== -1, '筛出的是「杭州咖啡馆」');

  app.type('成都 上海');
  check(app.rows().length === 2, '多关键词取并集：2 行（实际 ' + app.rows().length + '）');

  app.type('火锅 -成都');
  check(app.rows().length === 1, '带连字符的词不排除成都火锅');

  app.type('b04');
  check(app.rows().length === 0, '笔记 ID 不参与搜索');
  check(/未找到匹配/.test(app.panel.document.querySelector('#rn-list').textContent), '空结果有提示');
  app.type('');
  check(app.rows().length === 5, '清空搜索恢复 5 行');

  /* ---------- 2. 手动勾选 / Shift 区间 / 反选 ---------- */
  console.log('\n## 手动勾选与区间选择');
  await app.clickRow(1);
  check(app.state().selected.size === 1, '点击第 2 行勾选 1 篇（实际 ' + app.state().selected.size + '）');
  check(app.rows()[1].classList.contains('rn-sel'), '第 2 行显示选中态');
  check(app.win.__rnManager.state.els.count.textContent === '1', '已勾选计数为 1');
  check(app.text('#rn-start').includes('1 篇'), '操作按钮显示已选 1');
  await app.clickRow(1);
  check(app.state().selected.size === 0, '再点一次取消勾选');

  await app.clickRow(0);
  await app.shiftClickRow(3);
  check(app.state().selected.size === 4, 'Shift 区间选中 0–3 共 4 篇（实际 ' + app.state().selected.size + '）');
  check(
    JSON.stringify(app.selectedIds().slice().sort()) === JSON.stringify(NOTES.slice(0, 4).map((n) => n.id).sort()),
    '区间选中的 id 正确'
  );

  await app.click('#rn-sel-invert');
  check(app.state().selected.size === 1, '反选后剩 1 篇（5 可见 - 4 已选）');
  check(app.selectedIds()[0] === NOTES[4].id, '反选留下的是第 5 行');

  /* ---------- 3. 只执行勾选的子集 ---------- */
  console.log('\n## 只执行勾选的子集');
  await app.click('#rn-sel-clear');
  await app.clickRow(3); // 北京书店
  await app.clickRow(4); // 广州糖水铺
  check(app.state().selected.size === 2, '手动勾选 2 篇');
  check(app.text('#rn-start').indexOf('2 篇') !== -1, '开始按钮显示 2 篇（实际「' + app.text('#rn-start') + '」）');

  app.state().settings.minDelay = 800;
  app.state().settings.maxDelay = 800;
  app.state().settings.maxPerRun = 10;
  app.calls.length = 0;
  await runToEnd(app);

  check(app.calls.length === 2, '只发 2 次请求（实际 ' + app.calls.length + '）');
  const called = app.calls.map((c) => c.body.note_ids).sort();
  check(
    JSON.stringify(called) === JSON.stringify([NOTES[3].id, NOTES[4].id].sort()),
    '只处理了勾选的两条：' + called.join(',')
  );
  check(app.state().selected.size === 0, '处理成功后自动取消勾选');

  /* ---------- 4. 已处理行不可再选 ---------- */
  check(app.rows().length === 3 && !app.rows().some(r => [NOTES[3].id, NOTES[4].id].includes(r.dataset.id)), '已处理的 2 行自动隐藏');
  const before = app.state().selected.size;
  await app.panel.chrome.tabs.sendMessage(1, { type: 'RN_TOGGLE_SELECTION', noteId: NOTES[3].id });
  check(app.state().selected.size === before, '已处理行不能通过消息重新勾选');

  /* ---------- 5. 搜索 → 全选命中 → 批量处理 ---------- */
  console.log('\n## 搜索结果批量处理');
  app.type('上海');
  check(app.rows().length === 1, '搜「上海」剩 1 行');
  await app.click('#rn-sel-all');
  check(app.state().selected.size === 1, '「全选命中」只选中命中的 1 篇（实际 ' + app.state().selected.size + '）');
  check(app.text('#rn-start').indexOf('1 篇') !== -1, '开始按钮显示 1 篇（实际「' + app.text('#rn-start') + '」）');

  app.type('');
  check(app.state().selected.size === 1, '清空搜索后勾选仍然保留');
  check(app.text('#rn-start').includes('1 篇'), '已选计数保持 1（实际 ' + app.text('#rn-start') + '）');

  app.calls.length = 0;
  await runToEnd(app);
  check(app.calls.length === 1, '搜索结果批量处理：只发 1 次请求（实际 ' + app.calls.length + '）');
  check(
    app.calls[0] && app.calls[0].body.note_ids === NOTES[2].id,
    '处理的是搜索命中的那条（' + (app.calls[0] && app.calls[0].body.note_ids) + '）'
  );

  /* ---------- 6. 没有勾选时给明确提示 ---------- */
  console.log('\n## 空勾选保护');
  await app.click('#rn-sel-clear');
  app.calls.length = 0;
  app.action('start');
  await wait(600);
  check(app.calls.length === 0, '未勾选时不发任何请求');
  check(/还没有勾选/.test(app.logs()), '未勾选时日志给出操作提示');

  check(app.errors.length === 0, '无未捕获页面错误' + (app.errors.length ? '：' + app.errors[0] : ''));

  console.log('\n' + (failures.length ? 'FAILED ' + failures.length + ': ' + failures.join(' | ') : 'ALL PASS'));
  app.panel.close();
  app.win.close();
  process.exit(failures.length ? 1 : 0);
})().catch((e) => {
  console.error('HARNESS ERROR', e);
  process.exit(2);
});
