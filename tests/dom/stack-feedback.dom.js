'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');
const manifest = require('../../manifest.json');

const devManifest = { ...manifest, version_name: manifest.version + '-dev' };

async function openStack(t, mode, count = 2, build = devManifest) {
  const messages = [];
  const { window } = new JSDOM('', {
    url: 'https://www.xiaohongshu.com/user/profile/' + 'f'.repeat(24),
    runScripts: 'outside-only',
  });
  t.after(() => window.close());
  window.focus = () => {};
  // 此场景直接提供候选列表，不需要监听页面的无限滚动。
  window.MutationObserver = class { observe() {} };
  let onMessage;
  window.chrome = {
    storage: { local: { get: async () => ({}), set: async () => {} } },
    runtime: {
      getManifest: () => build,
      onMessage: { addListener: (fn) => { onMessage = fn; } },
      sendMessage: async (msg) => { messages.push(msg); },
      getURL: (file) => 'chrome-extension://test/' + file,
    },
  };
  let writes = 0;
  window.postMessage = ({ id, kind }) => {
    if (kind === 'call') writes++;
    window.dispatchEvent(new window.MessageEvent('message', {
      source: window,
      data: { source: 'RN_BRIDGE', id, ok: true, status: 200, payload: { code: 0, success: true } },
    }));
  };
  for (const file of manifest.content_scripts[0].js) {
    window.eval(fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8'));
  }
  await new Promise((resolve) => setImmediate(resolve));
  const { state, stack } = window.__rnManager;
  state.settings.mode = mode;
  const ids = Array.from({ length: count }, (_, i) => (10 + i).toString(16).repeat(24).slice(0, 24));
  state.candidates = state.modeCache[mode] = ids.map((id) => ({ id, title: id }));
  const send = (msg) => new Promise(resolve => onMessage(msg, {}, resolve));
  const filter = (ids) => send({ type: 'RN_SYNC_STACK_FILTER', ids });
  assert.ok(stack.open({ ids }).ok);
  return { window, state, stack, ids, filter, send, messages, writes: () => writes };
}

for (const mode of ['uncollect', 'unlike']) {
  test(mode + ' 叠卡清理完成后可在卡内展开和收起微信赞赏码', async (t) => {
    const { window, state, stack, ids, filter, writes } = await openStack(t, mode);
    const root = state.els.root;
    const button = root.getElementById('rn-stack-sponsor');
    const code = root.getElementById('rn-stack-sponsor-code');
    assert.ok(button.hidden && code.hidden);
    filter([]);
    assert.ok(button.hidden, '未清理时空筛选不展示赞赏入口');
    filter([ids[0]]);
    await stack.execute();
    assert.ok(!button.hidden && code.hidden);
    assert.equal(button.textContent, '请作者喝杯乌龙茶');
    const enter = new window.KeyboardEvent('keydown', {
      key: 'Enter', bubbles: true, composed: true, cancelable: true,
    });
    assert.ok(button.dispatchEvent(enter), '叠卡快捷键不拦截赞赏按钮的回车操作');
    button.click();
    assert.equal(code.hidden, false);
    assert.equal(button.getAttribute('aria-expanded'), 'true');
    assert.equal(code.src, window.chrome.runtime.getURL('assets/sponsor.jpg'));
    assert.ok(manifest.web_accessible_resources.some((entry) =>
      entry.resources.includes('assets/sponsor.jpg') &&
      manifest.content_scripts[0].matches.every((match) => entry.matches.includes(match))));
    button.click();
    assert.ok(code.hidden);
    assert.equal(button.getAttribute('aria-expanded'), 'false');
    button.click();
    filter(ids);
    assert.ok(button.hidden && code.hidden, '回到普通笔记后隐藏入口和赞赏码');
    assert.equal(writes(), 1);
  });
}

async function openPanel(t, tags = {}, tabs = {}, build = devManifest) {
  const read = (file) => fs.readFileSync(path.resolve(__dirname, '../../src', file), 'utf8');
  const { window: panel } = new JSDOM(read('sidepanel/sidepanel.html'), { runScripts: 'outside-only' });
  t.after(() => panel.close());
  let receive, activate;
  panel.chrome = {
    runtime: { getManifest: () => build, onMessage: { addListener: (fn) => { receive = fn; } } },
    tabs: {
      query: async () => [],
      onActivated: { addListener(fn) { activate = fn; } },
      onUpdated: { addListener() {} },
      ...tabs,
    },
  };
  panel.RNAI = { loadSavedTags: async () => tags };
  panel.eval(read('core.js'));
  panel.eval(read('oolo.js'));
  panel.eval(read('sidepanel/sidepanel.js'));
  await new Promise((resolve) => setImmediate(resolve));
  return { panel, receive, activate };
}

test('拼音输入和状态轮询不清空叠卡，选字只同步一次并保留相同封面', async (t) => {
  const app = await openStack(t, 'uncollect');
  const { panel, receive } = await openPanel(t);
  const { state, ids, stack, window } = app;
  state.candidates[0].title = '杭州游记';
  state.candidates[0].cover = 'https://example.com/cover.jpg';
  state.candidates[1].title = '上海游记';
  app.filter(ids);
  const sent = [];
  panel.chrome.tabs.query = async () => [{ id: 7, url: window.location.href }];
  panel.chrome.tabs.sendMessage = async (_, msg) => {
    if (msg.type !== 'RN_GET_STATE') sent.push(msg.type);
    return app.send(msg);
  };
  const refresh = () => receive({ type: 'RN_STATE_UPDATED', state: window.__rnManager.fullPublicState() });
  const settle = () => new Promise(resolve => setTimeout(resolve, 190));
  refresh();
  await settle();
  sent.length = 0;
  const q = panel.document.getElementById('rn-q');
  const list = panel.document.getElementById('rn-list');
  const originalRow = list.firstElementChild;
  const cover = stack.state.els.img;
  let changes = 0;
  new panel.MutationObserver(records => { changes += records.length; })
    .observe(cover, { attributes: true, attributeFilter: ['src'] });
  q.focus();
  q.dispatchEvent(new panel.CompositionEvent('compositionstart'));
  q.value = 'hang';
  q.dispatchEvent(new panel.InputEvent('input', { isComposing: true }));
  refresh();
  await settle();
  assert.equal(stack.state.list.length, 2);
  assert.ok(list.firstElementChild === originalRow);
  assert.deepEqual(sent, []);
  q.value = '杭州';
  q.dispatchEvent(new panel.CompositionEvent('compositionend'));
  q.dispatchEvent(new panel.InputEvent('input'));
  await settle();
  const matchedRow = list.firstElementChild;
  refresh();
  await settle();
  assert.equal(state.settings.keyword, '杭州');
  assert.equal(stack.state.list.length, 1);
  assert.equal(stack.state.list[0].id, ids[0]);
  assert.ok(list.firstElementChild === matchedRow);
  assert.equal(changes, 0);
  assert.deepEqual(sent, ['RN_SYNC_STACK_FILTER']);
  panel.document.getElementById('rn-search-clear').click();
  await settle();
  assert.equal(stack.state.list.length, 2);
  assert.equal(state.settings.keyword, '');
  stack.close();
  refresh();
  for (const text of ['上', '上海']) {
    q.value = text;
    q.dispatchEvent(new panel.InputEvent('input'));
  }
  await settle();
  assert.equal(state.settings.keyword, '上海');
  assert.equal(list.querySelector('.rn-nm').textContent, '上海游记');
  assert.equal(sent.length, 3, '选字、清空、连续输入各同步一次');
});

test('侧栏先读取和分类，再按标签、搜索、批量选择排列，隐藏滚动条后可用滚轮浏览标签', async (t) => {
  const { panel } = await openPanel(t);
  const doc = panel.document;
  const css = doc.createElement('style');
  css.textContent = fs.readFileSync(path.resolve(__dirname, '../../src/sidepanel/sidepanel.css'), 'utf8');
  doc.head.appendChild(css);
  assert.ok(doc.querySelector('header #rn-scan + #rn-btn-ai'));
  const frame = doc.querySelector('#rn-find-row + .rn-search + .rn-list-frame');
  assert.ok(frame.querySelector(':scope > .rn-tools #rn-sel-all'));
  assert.ok(frame.querySelector(':scope > .rn-tools + #rn-list'));
  assert.equal(panel.getComputedStyle(doc.getElementById('rn-list')).overflowY, 'auto');
  const bar = doc.getElementById('rn-tag-filter-bar');
  assert.ok(doc.querySelector('#rn-find-row > #rn-tag-filter-bar + #rn-search-toggle'));
  assert.equal(panel.getComputedStyle(bar).scrollbarWidth, 'none');
  assert.equal(panel.getComputedStyle(bar).overflowX, 'auto');
  Object.defineProperties(bar, { scrollWidth: { value: 500 }, clientWidth: { value: 300 } });
  const wheel = (options) => bar.dispatchEvent(new panel.WheelEvent('wheel', { cancelable: true, ...options }));
  assert.equal(wheel({ deltaY: 60 }), false);
  assert.equal(bar.scrollLeft, 60);
  assert.ok(wheel({ deltaX: 5, deltaY: 10 }), '保留触控板横滑');
  assert.ok(wheel({ ctrlKey: true, deltaY: 10 }), '保留缩放');
  bar.scrollLeft = 200;
  assert.ok(wheel({ deltaY: 60 }), '到达末尾后不拦截页面滚动');
  const viewContainer = doc.getElementById('rn-settings').parentElement;
  assert.equal(doc.querySelector('.rn-body'), viewContainer, '乌龙茶图标不占用侧栏容器类名');
  doc.getElementById('rn-gear').click();
  assert.ok(viewContainer.classList.contains('rn-settings-open'), '设置在实际视图容器内展开');
  for (const id of ['rn-btn-ai', 'rn-scan']) {
    assert.equal(panel.getComputedStyle(doc.getElementById(id)).display, 'none');
  }
  doc.getElementById('rn-btn-close').click();
  assert.ok(!viewContainer.classList.contains('rn-settings-open'));
  assert.ok(!doc.getElementById('rn-btn-ai').hidden);
});

test('第 10 篇触发里程碑，侧边栏同步后保留一条成就日志，预览失败有提示', async (t) => {
  const { state, stack, messages, window } = await openStack(t, 'uncollect');
  state.lifetimeCleaned = 9;
  await stack.execute();
  const event = messages.find((msg) => msg.type === 'RN_MILESTONE_UNLOCKED');
  assert.equal(event.lifetime, 10);
  assert.ok(state.els.mOverlay.classList.contains('rn-open'));

  const { panel, receive } = await openPanel(t);
  const log = panel.document.getElementById('rn-log');
  receive(event);
  assert.match(log.textContent, /初次见面.*10 篇笔记/);
  receive({ type: 'RN_STATE_UPDATED', state: window.__rnManager.fullPublicState() });
  assert.equal(log.textContent.match(/初次见面/g)?.length, 1);

  assert.equal(await panel.previewMilestone(), false);
  assert.match(panel.document.getElementById('rn-toast').textContent, /打开小红书页面/);
});

test('里程碑预览支持设置页快捷键和控制台指定篇数，不改变清理进度', async (t) => {
  const app = await openStack(t, 'uncollect');
  const { panel } = await openPanel(t);
  const doc = panel.document;
  const { state } = app;
  const overlay = state.els.mOverlay;
  const count = () => overlay.querySelector('#rn-page-m-count').textContent;
  const sent = [];
  panel.chrome.tabs.query = async () => [{ id: 7, url: app.window.location.href }];
  panel.chrome.tabs.sendMessage = async (_, msg) => {
    if (msg.type === 'RN_PREVIEW_MILESTONE') sent.push(msg.lifetime);
    return app.send(msg);
  };
  const shortcut = async (extra = {}) => {
    panel.dispatchEvent(new panel.KeyboardEvent('keydown', {
      code: 'KeyM', altKey: true, shiftKey: true, ...extra,
    }));
    await new Promise(resolve => setImmediate(resolve));
  };
  assert.equal(doc.getElementById('rn-btn-preview-milestone'), null);
  await shortcut();
  doc.getElementById('rn-gear').click();
  await shortcut({ repeat: true });
  await shortcut({ isComposing: true });
  doc.getElementById('rn-ai-key').focus();
  await shortcut();
  doc.getElementById('rn-ai-key').blur();
  assert.equal(sent.length, 0);
  for (const n of [10, 30, 100, 300, 500, 1000, 10]) {
    await shortcut();
    assert.ok(overlay.classList.contains('rn-open'));
    assert.equal(count(), String(n));
    assert.equal(overlay.dataset.tier, n < 100 ? 'peek' : n < 500 ? 'stage' : 'card');
    assert.ok(overlay.querySelector('#rn-story-art svg'));
  }
  assert.equal(await panel.previewMilestone(100), true);
  assert.equal(count(), '100');
  assert.equal(await panel.previewMilestone(123), false);
  assert.deepEqual(sent, [10, 30, 100, 300, 500, 1000, 10, 100]);
  assert.equal(app.writes(), 0);
  assert.equal(state.lifetimeCleaned, 0);
  assert.equal(state.unlockedMilestones.length, 0);
  assert.ok(!app.messages.some(msg => msg.type === 'RN_MILESTONE_UNLOCKED'));
});

test('查找区按当前分类自适应，清空标题搜索保留标签、勾选和叠卡范围', async (t) => {
  const app = await openStack(t, 'uncollect');
  const { state, stack, ids } = app;
  const tags = { unrelated: { label: '其他页面的标签' } };
  const { panel, receive } = await openPanel(t, tags);
  panel.chrome.tabs.query = async () => [{ id: 7, url: app.window.location.href }];
  panel.chrome.tabs.sendMessage = async (_, msg) => app.send(msg);
  const get = id => panel.document.getElementById(id);
  const refresh = () => receive({ type: 'RN_STATE_UPDATED', state: app.window.__rnManager.fullPublicState() });
  const settle = () => new Promise(resolve => setTimeout(resolve, 200));
  const q = get('rn-q');
  const search = get('rn-search');
  const row = get('rn-find-row');
  const toggle = get('rn-search-toggle');
  const escape = () => q.dispatchEvent(new panel.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  const type = value => {
    q.value = value;
    q.dispatchEvent(new panel.InputEvent('input'));
  };
  state.candidates[0].title = '成都旅行';
  state.candidates[1].title = '杭州旅行';
  const third = { id: 'c'.repeat(24), title: '成都美食' };
  state.candidates.push(third);
  state.selected.set(ids[1], state.candidates[1]);
  refresh();
  assert.ok(row.hidden && !search.hidden, '其他页面的标签不影响当前页');
  assert.equal(get('rn-tag-chips').children.length, 0);
  state.aiTags = tags;
  tags[ids[0]] = tags[ids[1]] = { label: '旅行攻略' };
  refresh();
  assert.ok(!row.hidden && search.hidden);
  assert.ok(row.textContent.includes('待分类'));
  row.querySelector('.rn-chip-cat').click();
  toggle.click();
  assert.ok(!search.hidden && panel.document.activeElement === q);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  escape();
  assert.ok(search.hidden && panel.document.activeElement === toggle);
  toggle.click();
  type('成都');
  q.blur();
  await settle();
  refresh();
  assert.ok(!search.hidden);
  assert.equal(get('rn-hit').textContent, '1/2');
  assert.equal(stack.state.list.length, 1);
  assert.equal(stack.state.list[0].id, ids[0]);
  get('rn-search-clear').click();
  assert.equal(get('rn-hit').textContent, '2/2');
  assert.ok(row.querySelector('.rn-chip-cat.rn-chip-active'));
  q.blur();
  assert.ok(search.hidden);
  toggle.click();
  type('成都');
  await settle();
  state.els.filterPillClear.click();
  receive({ type: 'RN_FILTER_CLEARED' });
  await settle();
  assert.equal(q.value, '');
  assert.equal(stack.state.filter.tag, 'label:旅行攻略');
  assert.equal(stack.state.list.length, 2);
  assert.ok(state.selected.has(ids[1]));
  assert.equal(get('rn-hit').textContent, '2/2');
  delete tags[ids[0]];
  delete tags[ids[1]];
  refresh();
  assert.ok(row.hidden && !search.hidden);
  assert.equal(get('rn-hit').textContent, '3/3');
  assert.equal(get('rn-sel-all').textContent, '全选');
});

test('首页模式、全选状态与日志联动，折叠时撤销和快捷键仍可用', async (t) => {
  const { panel, receive } = await openPanel(t);
  const doc = panel.document;
  const get = id => doc.getElementById(id);
  const sent = [];
  const state = {
    mode: 'uncollect', onProfile: true, settings: {}, logs: [], stats: {},
    candidates: [{ id: 'a', title: '成都' }, { id: 'b', title: '杭州' }], selected: [],
  };
  const refresh = patch => {
    Object.assign(state, patch);
    receive({ type: 'RN_STATE_UPDATED', state });
  };
  panel.chrome.tabs.query = async () => [{ id: 42, url: 'https://www.xiaohongshu.com/user/profile/test' }];
  panel.chrome.tabs.sendMessage = async (_, msg) => {
    if (msg.type === 'RN_ACTION') sent.push(msg.action);
    return { ok: true, state };
  };
  const log = get('rn-log-collapse');
  const toggle = get('rn-log-toggle');
  const undo = get('rn-log-undo');
  const key = () => panel.dispatchEvent(new panel.KeyboardEvent('keydown', { key: 'z', ctrlKey: true }));
  const flush = () => new Promise(resolve => setImmediate(resolve));
  refresh();
  assert.equal(get('rn-mode-title').textContent, '我的收藏');
  assert.equal(get('rn-s-cand').textContent, '2');
  assert.equal(get('rn-sel-all').dataset.selection, 'none');
  assert.ok(log.hidden && undo.hidden && undo.disabled);
  assert.equal(get('rn-start').nextElementSibling, undo);
  assert.ok(toggle.contains(get('rn-s-fail')));
  key();
  refresh({ mode: 'unlike', selected: ['a'], running: true });
  assert.equal(get('rn-mode-title').textContent, '我赞过的');
  assert.equal(get('rn-sel-all').dataset.selection, 'some');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  toggle.click();
  refresh({ selected: ['a', 'b'] });
  assert.equal(get('rn-sel-all').dataset.selection, 'all');
  assert.ok(log.hidden, '轮询不强制重开手动收起的日志');
  refresh({ running: false, logs: [{ kind: 'err', t: '11:00', msg: '网络异常' }],
    lastUndo: { canUndo: true, type: 'batch', count: 2, mode: 'unlike' } });
  assert.ok(!log.hidden && !undo.hidden);
  toggle.click();
  refresh();
  assert.ok(log.hidden && !undo.hidden && !undo.disabled);
  assert.match(undo.title, /撤销上次取消点赞（2 篇）/);
  get('rn-gear').click();
  assert.equal(get('rn-autoScroll'), null);
  assert.equal(get('rn-undo'), null);
  key();
  await flush();
  assert.deepEqual(sent, [], '设置页不触发笔记撤销');
  get('rn-btn-close').click();
  undo.click();
  await flush();
  get('rn-q').focus();
  key();
  get('rn-q').blur();
  key();
  await flush();
  assert.deepEqual(sent, ['undo', 'undo']);
  refresh({ lastUndo: null });
  assert.ok(undo.hidden && undo.disabled);
});

test('AI 分类进度固定在副标题，轮询期间保留，完成时恢复读取数量', async (t) => {
  const { panel, receive } = await openPanel(t);
  const get = id => panel.document.getElementById(id);
  const state = { mode: 'uncollect', onProfile: true, logs: [], candidates: [{ id: 'a', title: '杭州' }] };
  const refresh = () => receive({ type: 'RN_STATE_UPDATED', state });
  refresh();
  let finish;
  Object.assign(panel.RNAI, {
    loadConfig: async () => ({ apiKey: 'test' }),
    loadLabels: async () => [],
    prepareLabels: async () => ['旅游'],
    analyzeNotes: async (_, notes, onProgress) => {
      onProgress(1234, 5678);
      return new Promise(resolve => { finish = resolve; });
    },
    saveTags: async tags => tags,
  });
  get('rn-btn-ai').click();
  await new Promise(resolve => setImmediate(resolve));
  refresh();
  assert.equal(get('rn-btn-ai').textContent.trim(), '分类中');
  assert.equal(get('rn-ai-status').textContent, '1,234 / 5,678');
  assert.ok(get('rn-read-count').hidden && !get('rn-ai-progress').hidden);
  assert.equal(get('rn-ai-progress').value, 1234);
  finish({ a: { label: '旅游' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!get('rn-read-count').hidden && get('rn-ai-progress').hidden);
  assert.equal(get('rn-s-cand').textContent, '1');
});

test('预览弹窗的广播与窗口焦点变化不能重置主页筛选、列表位置和勾选', async (t) => {
  const home = { id: 11, windowId: 1, url: 'https://www.xiaohongshu.com/user/profile/' + 'f'.repeat(24) };
  const popup = { id: 22, windowId: 2, url: 'about:blank' };
  const other = { ...home, id: 33 };
  const notes = ['成都旅行', '杭州旅行', '成都美食'].map((title, i) => ({ title, id: String(i + 1).repeat(24) }));
  const tags = Object.fromEntries(notes.map((note, i) => [note.id, { label: i < 2 ? '旅行' : '美食' }]));
  const state = { onProfile: true, settings: { keyword: '成都' }, mode: 'uncollect', candidates: notes, selected: [notes[0].id] };
  const empty = { ...state, onProfile: false, candidates: [], selected: [], settings: { keyword: '' } };
  let active = home, focused = home;
  const calls = [];
  const { panel, receive, activate } = await openPanel(t, tags, {
    query: async options => [options.lastFocusedWindow ? focused : active],
    get: async id => [home, popup, other].find(tab => tab.id === id),
    sendMessage: async (id, msg) => {
      calls.push([id, msg.type]);
      return { ok: true, state: id === home.id ? state : id === other.id ? { ...state, mode: 'unlike' } : empty };
    },
  });
  const doc = panel.document;
  const list = doc.getElementById('rn-list');
  const bar = doc.getElementById('rn-tag-filter-bar');
  const chip = bar.querySelector('.rn-chip-cat');
  chip.click();
  const selected = list.querySelector('.rn-item.rn-sel');
  assert.ok(selected);
  list.scrollTop = 95;
  bar.scrollLeft = 37;
  panel.open = (url, name) => {
    assert.match(url, /explore/);
    assert.equal(name, 'rn_preview_popup');
    focused = popup;
  };
  selected.querySelector('.rn-item-link').click();
  assert.equal(focused, popup);
  await activate({ tabId: popup.id, windowId: popup.windowId });
  popup.url = 'https://www.xiaohongshu.com/explore/' + notes[0].id;
  receive({ type: 'RN_STATE_UPDATED', state: empty }, { tab: popup });
  receive({ type: 'RN_FILTER_CLEARED' }, { tab: popup });
  receive({ type: 'RN_MILESTONE_UNLOCKED', state: empty }, { tab: other });
  const assertStable = () => {
    assert.equal(bar.querySelector('.rn-chip-active')?.dataset.tag, 'label:旅行');
    assert.equal(doc.getElementById('rn-q').value, '成都');
    assert.equal(list.querySelector('.rn-item'), selected);
    assert.equal(list.scrollTop, 95);
    assert.equal(bar.scrollLeft, 37);
  };
  assertStable();
  await new Promise(resolve => setTimeout(resolve, 1100));
  assertStable();
  assert.ok(calls.every(([id]) => id === home.id));
  assert.ok(calls.some(([, type]) => type === 'RN_SYNC_STACK_FILTER'));
  focused = active = other;
  await activate({ tabId: other.id, windowId: other.windowId });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(doc.getElementById('rn-mode-title').textContent, '我赞过的');
  receive({ type: 'RN_STATE_UPDATED', state }, { tab: home });
  assert.equal(doc.getElementById('rn-mode-title').textContent, '我赞过的');
});

test('设置按秒展示、按毫秒保存，恢复默认保留外观，二级页逐级返回', async t => {
  const { panel } = await openPanel(t);
  const doc = panel.document;
  const get = id => doc.getElementById(id);
  let settings = { ...panel.RNCore.DEFAULTS, appearance: 'dark', keyword: '成都' };
  panel.chrome.tabs.query = async () => [{ id: 7 }];
  panel.chrome.tabs.sendMessage = async (_, msg) => {
    settings = { ...settings, ...msg.settings };
    return { ok: true, state: { settings } };
  };
  get('rn-gear').click();
  assert.equal(get('rn-minDelay').value, '1.5');
  get('rn-minDelay').value = '2.3';
  get('rn-minDelay').dispatchEvent(new panel.Event('change'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settings.minDelay, 2300);
  panel.confirm = () => true;
  get('reset').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settings.minDelay, 1500);
  assert.equal(settings.appearance, 'dark');
  assert.equal(settings.keyword, '成都');
  doc.querySelector('[data-go="tools"]').click();
  assert.equal(get('tools').hidden, false);
  get('rn-btn-close').click();
  assert.equal(get('settings').hidden, false);
  assert.equal(get('rn-mode-banner').hidden, true);
  get('rn-btn-close').click();
  assert.equal(get('rn-mode-banner').hidden, false);
});

test('叠卡撤销恢复最后一篇，移除本轮计数并保留普通浏览快捷键', async t => {
  const { stack, ids, filter, writes, state } = await openStack(t, 'uncollect');
  const { btnUndo, actions, cardMain, id, btnSponsor } = stack.state.els;
  assert.equal(id.textContent, '');
  assert.ok(btnUndo.disabled);
  await filter([ids[0]]);
  await stack.execute();
  assert.ok(actions.hidden && !btnUndo.disabled);
  assert.match(cardMain.textContent, /已取消收藏 1 篇/);
  btnUndo.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes(), 2);
  assert.equal(state.lifetimeCleaned, 0);
  assert.equal(stack.state.list[0].id, ids[0]);
  assert.ok(!actions.hidden && btnUndo.disabled);
  await filter([]);
  assert.ok(btnSponsor.hidden);
  state.history.push({ id: ids[1], type: 'batch', batchId: 'test', mode: 'uncollect' });
  await filter(ids);
  assert.ok(btnUndo.disabled, '叠卡不得撤销批量操作');
});

test('从侧栏打开叠卡，首次空格只取消一次，搜索和关闭后不转发', async t => {
  const app = await openStack(t, 'uncollect');
  app.stack.close();
  const sent = [];
  const { panel } = await openPanel(t, {}, {
    query: async () => [{ id: 7, url: app.window.location.href }],
    sendMessage: async (_, msg) => {
      sent.push(msg.type);
      return app.send(msg);
    },
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const doc = panel.document;
  const open = doc.getElementById('rn-btn-stack');
  const press = (key, repeat = false) => doc.activeElement.dispatchEvent(
    new panel.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, repeat })
  );
  open.focus();
  open.click();
  await settle();
  assert.ok(app.stack.state.open);
  assert.equal(doc.activeElement, doc.body);
  assert.equal(press(' '), false);
  await settle();
  assert.equal(app.writes(), 1);
  assert.equal(app.stack.state.list.length, 1);
  press(' ', true);
  doc.getElementById('rn-q').focus();
  press('Enter');
  press(' ');
  await settle();
  assert.equal(app.writes(), 1);
  assert.equal(sent.filter(type => type === 'RN_OPEN_STACK_VIEW').length, 1);
  assert.equal(sent.filter(type => type === 'RN_STACK_SHORTCUT').length, 1);
  app.stack.close();
  await app.send({ type: 'RN_STACK_SHORTCUT', key: 'ArrowDown' });
  assert.equal(app.writes(), 1);
});

for (const mode of ['uncollect', 'unlike']) {
  test(mode + ' 回顾卡暂停、去重计数，重复同步和长按不会跳过下一轮', async t => {
    const { stack, ids, state, filter, send, writes } = await openStack(t, mode);
    const { els } = stack.state;
    const key = (key, repeat = false) => send({ type: 'RN_STACK_SHORTCUT', key, repeat });
    if (mode === 'unlike') state.els.root.getElementById('rn-order-random').click();
    await stack.execute();
    const remaining = stack.state.list[0].id;
    els.btnNext.click();
    assert.ok(!els.summary.hidden && els.actions.hidden && els.deck.hidden);
    const mark = els.summary.querySelector('.rn-round-mark');
    assert.ok(mark.querySelector('.rn-paper path'));
    for (const shape of ['circle', '.scope', '.beam', '.rn-paper path']) {
      mark.click();
      assert.ok(mark.querySelector(shape));
      assert.doesNotMatch(mark.innerHTML, /NaN|undefined|Infinity/);
    }
    assert.equal(els.roundCount.textContent, '浏览了 2 篇笔记');
    assert.match(els.roundStats.textContent, /保留 1 篇 · 取消(收藏|点赞) 1 篇/);
    const quote = els.roundMessage.textContent;
    assert.ok(quote);
    await filter(ids);
    await key('ArrowRight', true);
    await key(' ');
    await stack.execute();
    assert.equal(writes(), 1);
    assert.ok(!els.summary.hidden);
    assert.equal(els.roundMessage.textContent, quote);
    await key('ArrowRight');
    assert.ok(els.summary.hidden && !els.deck.hidden);
    assert.equal(stack.state.list[0].id, remaining);
    els.btnNext.click();
    assert.equal(els.roundCount.textContent, '浏览了 1 篇笔记');
    assert.match(els.roundStats.textContent, /保留 1 篇 · 取消(收藏|点赞) 0 篇/);
    state.els.root.getElementById('rn-round-exit').click();
    assert.equal(stack.state.open, false);
  });
}

test('最后一篇取消后显示回顾，撤销后重新统计，结束浏览可用 Esc', async t => {
  const { stack, window } = await openStack(t, 'uncollect');
  const { els } = stack.state;
  stack.next();
  await new Promise(resolve => setTimeout(resolve, 300));
  await stack.execute();
  assert.ok(!els.summary.hidden);
  els.btnUndo.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(els.summary.hidden);
  els.btnNext.click();
  assert.equal(els.roundStats.textContent, '保留 2 篇 · 取消收藏 0 篇');
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(stack.state.open, false);
});

test('批量进度与结果卡独立于日志，关闭后轮询不会重新弹出', async t => {
  const { panel, receive } = await openPanel(t);
  const get = id => panel.document.getElementById(id);
  const state = { mode: 'unlike', onProfile: true, candidates: [], running: true,
    stats: { batch: true, total: 10, ok: 3, fail: 1, resting: true } };
  const refresh = () => receive({ type: 'RN_STATE_UPDATED', state });
  refresh();
  assert.ok(get('rn-working-cup').querySelector('svg'));
  assert.equal(get('rn-batch-progress').value, 4);
  assert.equal(get('rn-batch-phase').textContent, '批次休息中');
  state.running = false;
  state.batchResult = { mode: 'unlike', id: 'run1', status: '已手动停止', ok: 3, fail: 1, remaining: 6, quote: '' };
  refresh();
  assert.ok(get('rn-companion-banner').hidden && !get('rn-batch-result').hidden);
  assert.match(get('rn-batch-summary').textContent, /取消点赞 3 篇.*失败 1 篇.*未处理 6 篇/);
  assert.ok(get('rn-batch-tea').hidden);
  get('rn-batch-dismiss').click();
  refresh();
  assert.ok(get('rn-batch-result').hidden);
  state.batchResult = { mode: 'unlike', id: 'run2', status: '本次清理完成', ok: 10, fail: 0, remaining: 0, quote: '完成 10 篇' };
  refresh();
  assert.ok(!get('rn-batch-result').hidden && !get('rn-batch-tea').hidden);
  assert.ok(get('rn-result-cup').querySelector('svg'));
  get('rn-batch-tea').click();
  assert.ok(get('rn-refill').querySelector('svg'));
  assert.ok(!get('rn-sponsor-modal').hidden);
});

test('乌龙在读取、清理、风控之间切换，风控不播放完成动画', async t => {
  const { panel, receive } = await openPanel(t);
  const get = id => panel.document.getElementById(id);
  const send = patch => receive({ type: 'RN_STATE_UPDATED', state: {
    mode: 'uncollect', onProfile: true, candidates: [], ...patch
  } });
  send({ scanning: true, running: true });
  assert.ok(get('rn-activity').querySelector('svg'));
  send({ running: true, stats: { batch: true, total: 10, ok: 2, fail: 0 } });
  assert.equal(get('rn-activity').childElementCount, 0);
  assert.ok(get('rn-working-cup').querySelector('svg'));
  send({ risk: true });
  assert.ok(get('rn-risk-cup').querySelector('svg'));
  assert.ok(get('rn-batch-result').hidden);
  assert.match(get('rn-alert').textContent, /风控/);
});

test('叠卡取消收藏彩蛋不阻塞下一篇，关闭时清理动画层', async t => {
  const { window, state, stack, ids } = await openStack(t, 'uncollect');
  window.Element.prototype.animate = () => ({});
  window.Math.random = () => .01;
  await stack.execute();
  const layer = state.els.root.querySelector('.rn-farewell');
  assert.equal(layer.dataset.effect, 'plane');
  assert.equal(layer.getAttribute('aria-hidden'), 'true');
  assert.equal(stack.state.list[stack.state.index].id, ids[1]);
  assert.equal(stack.state.working, false);
  stack.close();
  assert.equal(layer.isConnected, false);
});

test('减少动态效果时，叠卡取消收藏不创建离场层', async t => {
  const { window, state, stack } = await openStack(t, 'uncollect');
  window.matchMedia = query => ({ matches: query.includes('prefers-reduced-motion') });
  await stack.execute();
  assert.equal(state.els.root.querySelector('.rn-farewell,.rn-card-ghost'), null);
  assert.equal(stack.state.list.length, 1);
});

test('开发者预览指定的离场动效，不写入、不翻页、不改撤销记录', async t => {
  const { window, state, stack, send, writes } = await openStack(t, 'uncollect');
  window.Element.prototype.animate = () => ({ cancel() {} });
  const before = JSON.stringify([stack.state.list, stack.state.index, state.history]);
  for (const effect of ['plane', 'leaves', 'lights', 'photo']) {
    const res = await send({ type: 'RN_PREVIEW_FAREWELL', effect });
    assert.ok(res.ok);
    assert.equal(state.els.root.querySelector('.rn-farewell').dataset.effect, effect);
  }
  assert.equal(writes(), 0);
  assert.equal(JSON.stringify([stack.state.list, stack.state.index, state.history]), before);
  stack.close();
  assert.equal((await send({ type: 'RN_PREVIEW_FAREWELL', effect: 'plane' })).ok, false);
});

test('本地构建双击叠卡计数预览，不依赖控制台上下文', async t => {
  const { window, state, stack, writes } = await openStack(t, 'uncollect');
  window.Element.prototype.animate = () => ({ cancel() {} });
  stack.state.els.counter.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
  assert.equal(state.els.root.querySelector('.rn-farewell').dataset.effect, 'plane');
  assert.equal(window.previewFarewell('lights').ok, true);
  assert.equal(state.els.root.querySelector('.rn-farewell').dataset.effect, 'lights');
  assert.equal(writes(), 0);
  stack.close();
});

test('叠卡取消收藏前 3 次和后续第 6 次保底，预览不消耗次数', async t => {
  const { window, state, stack } = await openStack(t, 'uncollect', 10);
  window.Element.prototype.animate = () => ({ cancel() {} });
  window.Math.random = () => .99;
  const effects = [];
  for (let i = 0; i < 9; i++) {
    if (i === 2) window.previewFarewell('plane');
    state.els.root.querySelector('.rn-farewell')?.remove();
    await stack.execute();
    effects.push(state.els.root.querySelector('.rn-farewell')?.dataset.effect || null);
  }
  assert.deepEqual(effects, [null, null, 'photo', null, null, null, null, null, 'lights']);
});

test('叠卡 25% 边界与里程碑顺延，下一次播放原本抽中的彩蛋', async t => {
  const { window, state, stack } = await openStack(t, 'uncollect', 5);
  window.Element.prototype.animate = () => ({ cancel() {} });
  const layer = () => state.els.root.querySelector('.rn-farewell');
  state.lifetimeCleaned = 8;
  window.Math.random = () => .25;
  await stack.execute();
  assert.equal(layer(), null);
  window.Math.random = () => .249;
  await stack.execute();
  assert.ok(state.els.mOverlay.classList.contains('rn-open'));
  assert.equal(layer(), null);
  state.els.root.getElementById('rn-page-m-close').click();
  window.Math.random = () => .99;
  await stack.execute();
  assert.equal(layer()?.dataset.effect, 'plane');
  layer().remove();
  window.Math.random = () => 0;
  await stack.execute();
  assert.equal(layer()?.dataset.effect, 'leaves');
});

test('轻量里程碑不抢焦点，撤销后重做不重复解锁', async t => {
  const { state, stack, messages, window } = await openStack(t, 'uncollect');
  state.lifetimeCleaned = 9;
  await stack.execute();
  assert.equal(state.els.mOverlay.getAttribute('role'), 'status');
  assert.notEqual(state.els.root.activeElement?.id, 'rn-page-m-ok');
  stack.state.els.btnUndo.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.lifetimeCleaned, 9);
  assert.ok(state.unlockedMilestones.includes(10));
  await stack.execute();
  assert.equal(state.lifetimeCleaned, 10);
  assert.equal(messages.filter(m => m.type === 'RN_MILESTONE_UNLOCKED').length, 1);
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(stack.state.open, false);
});

test('本地动画选择器覆盖回顾、整理、偶遇和离场，不执行清理', async t => {
  const { window, stack, state, writes } = await openStack(t, 'uncollect');
  const { counter, overlay } = stack.state.els;
  counter.dispatchEvent(new window.MouseEvent('click', { altKey: true }));
  const menu = overlay.querySelector('.rn-motion-picker');
  assert.equal(menu.options.length, 25);
  for (const key of ['review-1', 'review-20', 'review-100', 'review-500', 'review-1000', 'clean-300', 'keep', 'fast', 'linger', 'back', 'night', 'undo', 'random', 'all']) {
    menu.value = key;
    menu.dispatchEvent(new window.Event('change'));
    const stage = state.els.mOverlay;
    assert.ok(stage.querySelector('#rn-story-art svg'), key);
    assert.doesNotMatch(stage.innerHTML, /undefined|NaN/);
    if (key.startsWith('review-')) assert.equal(stage.dataset.kind, 'review');
    if (!key.includes('-')) assert.equal(stage.dataset.chapter, key);
  }
  assert.equal(writes(), 0);
  assert.equal(state.lifetimeCleaned, 0);
  assert.equal(stack.state.index, 0);
  stack.close();
  assert.ok(!overlay.querySelector('.rn-motion-picker'));
});

test('仅浏览也能触发回顾节点，下一轮重复浏览不触发', async t => {
  const { window, stack, state, writes } = await openStack(t, 'uncollect');
  const seen = new Set();
  window.chrome.runtime.sendMessage = async msg => {
    if (msg.type !== 'RN_RECORD_REVIEW') return;
    const fresh = !seen.has(msg.id);
    seen.add(msg.id);
    return { fresh, total: 19 + seen.size };
  };
  stack.next();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.reviewTotal, 20);
  assert.equal(state.els.mOverlay.dataset.chapter, '20');
  assert.equal(state.els.mOverlay.dataset.kind, 'review');
  assert.equal(state.els.mOverlay.getAttribute('role'), 'status');
  await new Promise(resolve => setTimeout(resolve, 330));
  stack.next();
  assert.match(stack.state.els.summary.textContent, /每一篇，都还喜欢/);
  stack.state.els.btnNext.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.lifetimeCleaned, 0);
  assert.equal(writes(), 0);
});

test('普通解压版和商店版保留提醒设置，隐藏所有开发预览入口', async t => {
  for (const build of [manifest, { ...devManifest, update_url: 'https://example.com/update' }]) {
    const { panel } = await openPanel(t, {}, {}, build);
    const { window, state } = await openStack(t, 'uncollect', 2, build);
    assert.ok(panel.document.getElementById('rn-reminders'));
    assert.doesNotMatch(panel.document.body.textContent, /预览收藏提醒/);
    for (const name of ['previewMilestone', 'previewFarewell', 'previewOolo']) {
      assert.equal(panel[name], undefined);
      assert.equal(window[name], undefined);
    }
    assert.doesNotMatch(state.els.root.getElementById('rn-stack-counter').title, /预览离场动画/);
  }
  const { panel } = await openPanel(t);
  assert.match(panel.document.body.textContent, /预览收藏提醒/);
});
