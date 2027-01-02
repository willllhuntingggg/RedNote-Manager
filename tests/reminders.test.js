'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const fs = require('node:fs');
const path = require('node:path');

const day = 86400000;
const mine = '/user/profile/' + 'f'.repeat(24);
const ids = Array.from({ length: 16 }, (_, i) => i.toString(16).repeat(24));

async function profile(t, { collect = false, other = false, dev = false, route, pending, seed = {}, total = 511 } = {}) {
  const { window: w } = new JSDOM(`
    <nav><a href="${mine}">我</a></nav>
    <div id="userPageContainer" class="user-page">
      <div class="tab-bar"><div class="reds-tab-item ${collect ? '' : 'active'}">笔记</div>
      <div class="reds-tab-item ${collect ? 'active' : ''}">收藏</div></div>
      <div class="tab-content-item"><div class="sub-tab-list">
        <div class="reds-tab-item">笔记・${total}</div><div class="reds-tab-item">专辑・10</div>
      </div></div>
    </div>`, { url: 'https://www.xiaohongshu.com' + (route || (other ? mine.replace(/f{24}/, ids[2]) : mine)),
      runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => w.close());
  let now = Date.now(), tick, show, changes;
  w.Date.now = () => now;
  const store = { 'rn:installedAt': now - 20 * day, ...seed };
  const messages = [];
  w.focus = () => {};
  w.MutationObserver = class { observe() {} disconnect() {} };
  w.setInterval = (fn, delay) => { if (delay === 1200) tick = fn; };
  const timeout = w.setTimeout.bind(w);
  w.setTimeout = (fn, delay) => {
    if (delay === 3500 || delay === 9000) { show = fn; return 999999; }
    return timeout(fn, delay);
  };
  w.chrome = {
    runtime: { getManifest: () => dev ? { version: '1', version_name: '1-dev' } : require('../manifest.json'), onConnect: { addListener() {} }, onMessage: { addListener() {} },
      getURL: file => 'chrome-extension://test/' + file,
      sendMessage: async m => { messages.push(m.type); if (m.type === "RN_TAKE_COLLECTION_READ") return pending; } },
    storage: { local: { get: async () => store, set: async patch => Object.assign(store, patch) },
      onChanged: { addListener(fn) { changes = fn; } } },
  };
  w.postMessage = ({ id, kind }) => {
    assert.notEqual(kind, 'call');
    w.dispatchEvent(new w.MessageEvent('message', {
      source: w, data: { source: 'RN_BRIDGE', id, ok: true, me: 'f'.repeat(24) }
    }));
  };
  for (const file of require('../manifest.json').content_scripts[0].js) {
    w.eval(fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8'));
  }
  await new Promise(resolve => setImmediate(resolve));
  const { state, stack } = w.__rnManager;
  if (collect) state.candidates = state.modeCache.uncollect = ids.slice(0, 15).map(id => ({ id, title: id }));
  function prompt(elapsed = 0) {
    now += elapsed;
    tick();
    show?.();
    show = null;
    return (state.els?.root || w.document.querySelector('#rn-feed-reminder')?.shadowRoot)?.getElementById('rn-reminder') || null;
  }
  return { w, state, stack, prompt, store, messages, changes };
}

test('本人主页使用收藏子标签总数，点击后才打开侧栏、切换收藏并开始读取', async t => {
  const { prompt, w, messages, state } = await profile(t);
  const [posts, saved] = w.document.querySelectorAll('.tab-bar > div');
  saved.onclick = () => { posts.classList.remove('active'); saved.classList.add('active'); };
  const node = prompt();
  assert.match(node.textContent, /511/);
  assert.ok(node.querySelector('svg'));
  assert.equal(state.scanning, false);
  node.querySelector('button').click();
  assert.ok(messages.includes('RN_OPEN_SIDE_PANEL'));
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(state.scanning, true);
  assert.equal(state.settings.mode, 'uncollect');
});

test('回访提醒支持推迟、七天冷却和关闭设置', async t => {
  const { prompt, changes } = await profile(t, { seed: { 'rn:lastUse': Date.now() - 15 * day } });
  const node = prompt();
  assert.match(node.textContent, /重新读取收藏/);
  node.querySelectorAll('button')[1].click();
  assert.equal(prompt(6 * day), null);
  assert.ok(prompt(day));
  changes({ 'rn:reminders': { newValue: false } }, 'local');
  assert.equal(prompt(8 * day), null);
});

test('随机十篇只取已加载且未处理的收藏，七天后恢复同一张卡和原顺序', async t => {
  const { state, stack, prompt } = await profile(t, { collect: true });
  state.processed.uncollect = [ids[0]];
  const node = prompt();
  assert.match(node.textContent, /随机翻 10 篇/);
  node.querySelector('button').click();
  const list = stack.state.list.map(n => n.id);
  assert.equal(new Set(list).size, 10);
  assert.ok(!list.includes(ids[0]));
  stack.next();
  stack.close();
  assert.equal(prompt(6 * day), null);
  const resume = prompt(day);
  assert.match(resume.textContent, /继续回顾/);
  resume.querySelector('button').click();
  assert.deepEqual(stack.state.list.map(n => n.id), list);
  assert.equal(stack.state.index, 1);
  assert.equal(stack.state.roundSeen.size, 2);
});

test('新安装、近期使用、空收藏、他人主页、已关闭或忙碌时不提醒', async t => {
  for (const opts of [{ seed: { 'rn:installedAt': Date.now() } }, { seed: { 'rn:lastUse': Date.now() } },
    { total: 0 }, { other: true }, { seed: { 'rn:reminders': false } }]) {
    assert.equal((await profile(t, opts)).prompt(), null);
  }
  const { state, prompt } = await profile(t);
  state.running = true;
  assert.equal(prompt(), null);
  state.running = false;
  state.sidepanelConnected = true;
  assert.equal(prompt(), null);
});

test('手动退出叠卡后等待半小时，数据失效时不再展示续看', async t => {
  const { stack, state, prompt } = await profile(t, { collect: true });
  stack.open({ ids: ids.slice(0, 10) });
  stack.next();
  stack.close();
  assert.equal(prompt(29 * 60000), null);
  state.candidates = state.modeCache.uncollect = [];
  assert.equal(prompt(60000), null);
  assert.match(prompt(14 * day).textContent, /重新读取收藏/);
});

test('手动回顾时无需等满十四天即可继续', async t => {
  const { stack, prompt } = await profile(t, { collect: true });
  stack.open({ ids: ids.slice(0, 10) });
  stack.next();
  stack.close();
  assert.equal(prompt(29 * 60000), null);
  assert.match(prompt(60000).textContent, /继续回顾/);
});

test('安装时记录起点，旧版有回顾记录时按回访计时，后续更新不重置', async () => {
  const vm = require('node:vm');
  for (const used of [false, true]) {
    const store = { 'rn:settings': {}, 'rn:review_total': used ? 10 : 0 };
    let installed;
    const chrome = {
      runtime: { onInstalled: { addListener(fn) { installed = fn; } }, onMessage: { addListener() {} } },
      storage: { local: { get: async () => store, set: async patch => Object.assign(store, patch) } },
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../src/background.js'), 'utf8'), {
      chrome, importScripts() {}, console,
    });
    await installed();
    assert.ok(store['rn:installedAt']);
    assert.equal(Boolean(store['rn:lastUse']), used);
    store['rn:installedAt'] = 123;
    await installed();
    assert.equal(store['rn:installedAt'], 123);
  }
});

test('开发版在侧栏打开、提醒关闭时可切换四种预览，不读列表、不写冷却', async t => {
  const { w, state, store, messages, prompt } = await profile(t, { dev: true, seed: { 'rn:reminders': false } });
  state.sidepanelConnected = true;
  for (const [kind, text] of [['first', '去读取收藏'], ['return', '重新读取收藏'], ['ten', '随机翻 10 篇'], ['resume', '继续回顾']]) {
    assert.equal(w.previewOolo('reminder-' + kind).ok, true);
    const node = prompt();
    assert.equal(node.querySelector('button').textContent, text);
    assert.equal(state.els.root.querySelectorAll('#rn-reminder').length, 1);
    node.querySelectorAll('button')[1].click();
    assert.equal(prompt(), null);
  }
  assert.equal(store['rn:lastReminder'], undefined);
  assert.equal(store['rn:lastUse'], undefined);
  assert.ok(!messages.includes('RN_OPEN_SIDE_PANEL'));
  assert.equal(state.scanning, false);
});

test('切换版本后修复脱离页面的宿主，预览未显示时返回失败', async t => {
  const { w, state } = await profile(t, { dev: true });
  state.els.host.remove();
  assert.equal(w.previewOolo('reminder-first').ok, true);
  assert.equal(state.els.root.querySelector('#rn-reminder').isConnected, true);
  w.HTMLElement.prototype.checkVisibility = () => false;
  assert.equal(w.previewOolo('reminder-return').ok, false);
  assert.equal(state.els.root.querySelector('#rn-reminder'), null);
});

test('开发版两种读取按钮都启动真实扫描，展示预览本身不写冷却', async t => {
  for (const kind of ['first', 'return']) {
    const { w, state, messages, store } = await profile(t, { dev: true, collect: true });
    state.sidepanelConnected = true;
    w.previewOolo('reminder-' + kind);
    state.els.root.querySelector('#rn-reminder button').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(messages.includes('RN_OPEN_SIDE_PANEL'));
    assert.equal(state.scanning, true);
    assert.ok(store['rn:lastUse']);
    assert.equal(store['rn:lastReminder'], undefined);
  }
});

test('开发版主按钮打开十篇并恢复进度，数据不满足时提示原因', async t => {
  const { w, state, stack, store } = await profile(t, { dev: true, collect: true });
  state.sidepanelConnected = true;
  const start = kind => {
    assert.equal(w.previewOolo('reminder-' + kind).ok, true);
    state.els.root.querySelector('#rn-reminder button').click();
  };
  start('resume');
  assert.match(state.els.toast.textContent, /暂无可继续/);
  start('ten');
  assert.equal(stack.state.list.length, 10);
  assert.equal(w.__rnManager.fullPublicState().reminderDeck, true);
  stack.next();
  const current = stack.state.list[1].id;
  stack.close();
  start('resume');
  assert.equal(stack.state.open, true);
  assert.equal(stack.state.list[stack.state.index].id, current);
  stack.close();
  state.candidates.length = 3;
  start('ten');
  assert.match(state.els.toast.textContent, /不足 10 篇/);
  assert.equal(stack.state.open, false);
  assert.equal(store['rn:lastReminder'], undefined);
});

test('首页和搜索在未挂载个人面板时显示品牌提醒，点击后才请求导航', async t => {
  for (const route of ['/', '/explore', '/search_result?keyword=tea']) {
    const { prompt, state, messages } = await profile(t, { route });
    const node = prompt();
    assert.equal(state.mounted, false);
    assert.equal(node.querySelector('strong').textContent, 'RedNote Manager');
    assert.ok(node.querySelector('.art svg'));
    assert.doesNotMatch(node.textContent, /乌龙|511/);
    assert.match(node.textContent, /遗忘的宝藏/);
    assert.equal(messages.includes('RN_REQUEST_COLLECTION_READ'), false);
    node.querySelector('button').click();
    assert.ok(messages.includes('RN_OPEN_SIDE_PANEL'));
    assert.ok(messages.includes('RN_REQUEST_COLLECTION_READ'));
    assert.equal(state.scanning, false);
  }
});

test('首页只引用同账号一天内的快照，账号切换立即收起提醒', async t => {
  const { store } = await profile(t);
  const snap = store['rn:savedTotal'];
  assert.equal(snap.total, 511);
  for (const snapshot of [snap, { ...snap, owner: 'other' }, { ...snap, at: snap.at - day }]) {
    const { w, prompt } = await profile(t, { route: '/explore', seed: { 'rn:savedTotal': snapshot } });
    assert.equal(prompt().textContent.includes('上次看到你收藏了 511'), snapshot === snap);
    w.document.querySelector('nav a').href = '/user/profile/' + ids[2];
    assert.equal(prompt(), null);
  }
});

test('详情页、视频、直播、他人主页、输入状态和未登录时保持安静', async t => {
  for (const route of ['/explore/' + ids[1], '/red_video', '/livelist', '/user/profile/' + ids[0], '/notification']) {
    assert.equal((await profile(t, { route })).prompt(), null);
  }
  for (const kind of ['input', 'video', 'dialog', 'logged-out']) {
    const { w, prompt } = await profile(t, { route: '/search_result' });
    const el = w.document.createElement(kind === 'logged-out' ? 'div' : kind);
    w.document.body.append(el);
    if (kind === 'input') el.focus();
    if (kind === 'video') Object.defineProperty(el, 'paused', { value: false });
    if (kind === 'dialog') el.className = 'note-detail-mask';
    if (kind === 'logged-out') w.document.querySelector('nav').remove();
    assert.equal(prompt(), null);
  }
});

test('仅带有效跳转请求且确认本人收藏标签后启动读取', async t => {
  const route = mine + '?tab=fav&subTab=note';
  for (const pending of [undefined, { owner: '/user/profile/' + ids[3] }, { owner: mine }]) {
    const { state } = await profile(t, { route, collect: true, pending });
    assert.equal(state.scanning, pending?.owner === mine);
  }
});

test('导航授权绑定标签页、账号、站点及有效时间，消费后不能复用', async () => {
  const vm = require('node:vm');
  const listeners = [], data = {};
  const chrome = {
    runtime: { onInstalled: { addListener() {} }, onMessage: { addListener(fn) { listeners.push(fn); } } },
    storage: { session: { get: async k => ({ [k]: data[k] }), set: async p => Object.assign(data,p), remove: async k => delete data[k] } },
  };
  let now = Date.now();
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/background.js'), 'utf8'), {
    chrome, importScripts() {}, console, URL, Date: {now: () => now},
  });
  const send = (type, path, id = 1, origin = 'https://www.xiaohongshu.com') => new Promise(resolve => {
    listeners[0]({ type, owner: mine }, { url: origin + path, frameId: 0, tab: { id } }, resolve);
  });
  const request = () => send('RN_REQUEST_COLLECTION_READ', '/explore');
  const take = (id, owner = mine, origin) => send('RN_TAKE_COLLECTION_READ', owner + '?tab=fav', id, origin);
  await request();
  assert.ok(!(await take(2)).owner);
  assert.equal((await take(1)).owner, mine);
  assert.ok(!(await take(1)).owner);
  await request();
  assert.ok(!(await take(1, mine, 'https://www.rednote.com')).owner);
  await request();
  assert.ok(!(await take(1, '/user/profile/' + ids[3])).owner);
  await request();
  now += 31000;
  assert.ok(!(await take(1)).owner);
});
