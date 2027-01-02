/*
 * RedNote Manager · 内容脚本（隔离世界）
 * ---------------------------------------------------------------
 * 职责：
 *   1. 从「我的主页 → 收藏/赞过」页面读取已渲染的笔记卡片（候选来源）
 *   2. 通过 bridge.js 调用页面签名函数，逐条发取消请求
 *   3. 限速 / 批次冷却 / 连续失败暂停 / 风控熔断 / 记录持久化 / 撤销
 *   4. 页面端卡片勾选 + 底部已选条数浮动实时反馈栏
 *   5. 与 Chrome 原生侧边栏 (Side Panel) 双向通信同步
 *
 * 设计取舍：
 *   - 界面采用 Chrome 原生侧边栏展开/收起，不再有阻塞网页的大悬浮窗。
 *   - 用户在小红书页面直接勾选笔记卡片时，底部浮动栏和侧边栏均实时反馈已选条数。
 *   - 真实模式执行，每次运行二次确认，受单次上限与安全限速严格保护。
 */
(function () {
  'use strict';

  const C = globalThis.RNCore;
  const STYLE = globalThis.RNStyle;
  if (!C || !STYLE) {
    console.warn('[RedNote Manager] core/style 未加载，脚本退出');
    return;
  }
  const localBuild = C.isDevBuild(chrome.runtime.getManifest?.());
  if (window.__RN_CONTENT_READY__) return;
  window.__RN_CONTENT_READY__ = true;

  /* ============================ 常量 ============================ */

  const KEY_SETTINGS = 'rn:settings';
  const KEY_PROCESSED = 'rn:processed';
  const KEY_HISTORY = 'rn:history';
  const KEY_AI_TAGS = 'rn:ai_tags';
  const KEY_COUNTED = 'rn:counted_notes';
  const counted = new Map(); // note ID → active cleanup flags (collection 1, like 2)
  const KEY_LIFETIME = 'rn:lifetime_cleaned';
  const KEY_UNLOCKED_MILESTONES = 'rn:unlocked_milestones';
  const PROFILE_RE = /\/user\/profile(?:\/([0-9a-f]{24}))?/i;
  const MODAL_OVERLAY_RE = /^\/(?:explore|discovery\/item)\/[0-9a-zA-Z_-]+/i;
  const PROCESSED_CAP = 3000;
  const HISTORY_CAP = 800;
  const LOG_CAP = 200;

  function isModalOverlayRoute() {
    return MODAL_OVERLAY_RE.test(location.pathname);
  }

  const TAB_ALIASES = { 收藏: ['收藏'], 点赞: ['点赞', '赞过'], 赞过: ['赞过', '点赞'] };
  const ACTIVE_RE = /(?:^|\s)(?:active|current|selected|on)(?:\s|$)/i;
  const EDIT_TEXT = /编辑资料|编辑主页|发布笔记/;

  /* ============================ 状态 ============================ */

  const state = {
    settings: C.clampSettings(null),
    aiTags: {},
    /** 模式独立候选集缓存：uncollect 存收藏候选，unlike 存点赞候选 */
    modeCache: {
      uncollect: [],
      unlike: [],
    },
    /** 模式独立勾选集缓存 */
    modeSelected: {
      uncollect: new Map(),
      unlike: new Map(),
    },
    /** 当前活跃模式 candidates 的动态引用（保持与各模式缓存同步） */
    candidates: [],
    /** 当前活跃模式 selected 的动态引用 */
    selected: new Map(),
    /** Shift 区间选择的锚点 */
    anchorId: null,
    processed: { uncollect: [], unlike: [] },
    history: [],
    lifetimeCleaned: 0,
    unlockedMilestones: [],
    xsecTokens: {},
    running: false,
    scanning: false,
    stopRequested: false,
    stats: { ok: 0, fail: 0, risk: false, startedAt: 0, total: 0 },
    logs: [],
    batchResult: null,
    mounted: false,
    els: null,
    sidepanelConnected: typeof chrome !== 'undefined' && (!chrome.runtime || !chrome.runtime.onConnect),
  };

  // 扩展重载后，搜索消息可能先于长连接到达。暂用侧栏每秒的状态请求确认它仍然打开。
  const panelPorts = new Set();
  const previewPorts = new Set();
  let panelActivityTimer;
  function notePanelActivity() {
    if (panelPorts.size || !chrome.runtime.onConnect) return false;
    clearTimeout(panelActivityTimer);
    panelActivityTimer = setTimeout(function () {
      state.sidepanelConnected = false;
      refreshPageCards();
    }, 3500);
    const reconnected = !state.sidepanelConnected;
    state.sidepanelConnected = true;
    return reconnected;
  }

  // 长连接建立后由断开事件立即恢复页面。
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onConnect) {
    try {
      chrome.runtime.onConnect.addListener(function (port) {
        if (port.name === 'rn-sidepanel') {
          clearTimeout(panelActivityTimer);
          panelPorts.add(port);
          port.onMessage?.addListener(msg => {
            if (!localBuild || msg.type !== 'RN_PREVIEW_SHORTCUT_ENABLED') return;
            if (msg.enabled) previewPorts.add(port);
            else previewPorts.delete(port);
          });
          state.sidepanelConnected = true;
          refreshPageCards();
          port.onDisconnect.addListener(function () {
            previewPorts.delete(port);
            panelPorts.delete(port);
            if (panelPorts.size) return;
            state.sidepanelConnected = false;
            refreshPageCards();
          });
        }
      });
    } catch (e) {}
  }

  /** 同步 candidates / selected 指针指向当前活跃模式的独立缓存 */
  function syncActiveModePointers() {
    const m = (state.settings && state.settings.mode) || 'uncollect';
    if (!state.modeCache) state.modeCache = { uncollect: [], unlike: [] };
    if (!state.modeSelected) state.modeSelected = { uncollect: new Map(), unlike: new Map() };
    if (!state.modeCache[m]) state.modeCache[m] = [];
    if (!state.modeSelected[m]) state.modeSelected[m] = new Map();
    state.candidates = state.modeCache[m];
    state.selected = state.modeSelected[m];
  }

  /* ============================ 小工具 ============================ */

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));
  const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms || 0)));
  const nowMs = () => Date.now();

  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function appendLog(msg, kind, extra) {
    const entry = Object.assign({ t: stamp(), msg: String(msg), kind: kind || 'info' }, extra || {});
    state.logs.push(entry);
    if (state.logs.length > LOG_CAP) state.logs.shift();
  }

  function log(msg, kind, extra) {
    appendLog(msg, kind, extra);
    broadcastState();
    if (kind === 'err') console.warn('[RedNote Manager]', msg);
  }

  const diagnosticTrail = [];
  function recordDiagEvent(name, detail) {
    const entry = {
      t: stamp(),
      name: name,
      detail: detail || {},
    };
    diagnosticTrail.push(entry);
    if (diagnosticTrail.length > 40) diagnosticTrail.shift();
    try {
      console.log(`[RN-TRACE][${entry.t}][${name}]`, detail);
    } catch (e) {}
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function titleOf(note) {
    const t = (note && note.title) || '未命名笔记';
    return t.length > 34 ? t.slice(0, 34) + '…' : t;
  }

  /** 可被「停止」打断的等待；返回 false 表示等待期间被叫停 */
  async function interruptibleSleep(ms) {
    const end = nowMs() + Math.max(0, ms || 0);
    while (nowMs() < end) {
      if (state.stopRequested) return false;
      await sleep(Math.min(200, end - nowMs()));
    }
    return !state.stopRequested;
  }

  /* ============================ 持久化 ============================ */

  async function loadStorage() {
    try {
      const got = await chrome.storage.local.get([...reminderKeys, 'rn:review_total', KEY_SETTINGS, KEY_PROCESSED, KEY_HISTORY, KEY_AI_TAGS, KEY_COUNTED, KEY_LIFETIME, KEY_UNLOCKED_MILESTONES]);
      updateReminderPrefs(got);
      state.reviewTotal = got['rn:review_total'] || 0;
      state.settings = C.clampSettings(got[KEY_SETTINGS]);
      const p = got[KEY_PROCESSED] || {};
      state.processed.uncollect = Array.isArray(p.uncollect) ? p.uncollect.slice(-PROCESSED_CAP) : [];
      state.processed.unlike = Array.isArray(p.unlike) ? p.unlike.slice(-PROCESSED_CAP) : [];
      state.history = Array.isArray(got[KEY_HISTORY]) ? got[KEY_HISTORY].slice(-HISTORY_CAP) : [];
      state.aiTags = got[KEY_AI_TAGS] || {};
      state.lifetimeCleaned = Number(got[KEY_LIFETIME]) || 0;
      state.unlockedMilestones = Array.isArray(got[KEY_UNLOCKED_MILESTONES]) ? got[KEY_UNLOCKED_MILESTONES] : [];
      const saved = got[KEY_COUNTED];
      if (Array.isArray(saved)) {
        for (const [id, flags] of saved) counted.set(id, flags);
      } else if (state.lifetimeCleaned) {
        // Older releases kept only a total and recent processed IDs.
        for (const id of state.processed.uncollect) counted.set(id, 1);
        for (const id of state.processed.unlike) counted.set(id, (counted.get(id) || 0) | 2);
      }
      const known = state.unlockedMilestones.length;
      recordThresholds();
      if (known !== state.unlockedMilestones.length) {
        quietly(chrome.storage.local.set({ [KEY_UNLOCKED_MILESTONES]: state.unlockedMilestones }));
      }
    } catch (e) {
      console.warn('[RedNote Manager] 读取存储失败', e);
    }
  }

  function quietly(p) {
    if (p && typeof p.catch === 'function') p.catch(function () {});
    return p;
  }

  async function saveSettings() {
    try {
      await chrome.storage.local.set({ [KEY_SETTINGS]: state.settings });
      return true;
    } catch (e) {
      return false;
    }
  }

  function saveProcessed() {
    try {
      quietly(chrome.storage.local.set({
        [KEY_PROCESSED]: {
          uncollect: state.processed.uncollect.slice(-PROCESSED_CAP),
          unlike: state.processed.unlike.slice(-PROCESSED_CAP),
        },
      }));
    } catch (e) { /* 忽略 */ }
  }

  async function saveHistory() {
    try {
      await chrome.storage.local.set({ [KEY_HISTORY]: state.history.slice(-HISTORY_CAP) });
    } catch (e) { /* 忽略 */ }
  }

  function isProcessed(mode, id) {
    return state.processed[mode].indexOf(id) !== -1;
  }

  function recordThresholds() {
    for (const { count } of C.MILESTONES) {
      if (count <= state.lifetimeCleaned && !state.unlockedMilestones.includes(count)) {
        state.unlockedMilestones.push(count);
      }
    }
  }

  function updateCount(mode, id, undo = false) {
    const flag = mode === 'uncollect' ? 1 : 2;
    const before = counted.get(id) || 0;
    const after = undo ? before & ~flag : before | flag;
    if (before === after) return;
    if (after) counted.set(id, after);
    else counted.delete(id);
    if (!before) state.lifetimeCleaned++;
    if (!after) state.lifetimeCleaned = Math.max(0, state.lifetimeCleaned - 1);
    quietly(chrome.storage.local.set({ [KEY_LIFETIME]: state.lifetimeCleaned, [KEY_COUNTED]: [...counted] }));
  }

  function settleMilestones(previous, celebrate = true) {
    const milestone = C.checkMilestone(previous, state.lifetimeCleaned, state.unlockedMilestones);
    if (!milestone) return null;
    recordThresholds();
    quietly(chrome.storage.local.set({ [KEY_UNLOCKED_MILESTONES]: state.unlockedMilestones }));
    if (celebrate) unlockMilestone(milestone);
    return milestone;
  }

  function markProcessed(mode, id) {
    if (Date.now() - reminder.used > 60000) recordUse();
    if (isProcessed(mode, id)) return;
    state.processed[mode].push(id);
    if (state.processed[mode].length > PROCESSED_CAP) {
      state.processed[mode] = state.processed[mode].slice(-PROCESSED_CAP);
    }
    saveProcessed();
  }

  function unmarkProcessed(mode, id) {
    updateCount(mode, id, true);
    const i = state.processed[mode].indexOf(id);
    if (i !== -1) {
      state.processed[mode].splice(i, 1);
      saveProcessed();
    }
  }

  function removeCandidate(mode, id) {
    if (state.modeCache && state.modeCache[mode]) {
      state.modeCache[mode] = state.modeCache[mode].filter(function (n) { return n.id !== id; });
    }
    if (state.candidates) {
      state.candidates = state.candidates.filter(function (n) { return n.id !== id; });
    }
    if (state.modeSelected && state.modeSelected[mode]) {
      state.modeSelected[mode].delete(id);
    }
    if (state.selected) {
      state.selected.delete(id);
    }
  }

  function pushHistory(item) {
    state.history.push(item);
    if (state.history.length > HISTORY_CAP) state.history = state.history.slice(-HISTORY_CAP);
    saveHistory();
  }

  /* ============================ 与页面通信 ============================ */

  const bridgePending = new Map();
  let bridgeSeq = 0;

  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    const msg = ev.data;
    if (!msg || msg.source !== 'RN_BRIDGE' || !msg.id) return;
    const p = bridgePending.get(msg.id);
    if (!p) return;
    bridgePending.delete(msg.id);
    if (msg.ok) p.resolve(msg);
    else p.reject(new Error(msg.error || '页面内调用失败'));
  });

  function bridge(kind, payload, timeoutMs) {
    const id = 'rn-' + (++bridgeSeq) + '-' + nowMs();
    const limit = timeoutMs || 15000;
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        bridgePending.delete(id);
        reject(new Error('页面内调用超时（' + limit + 'ms）'));
      }, limit);
      bridgePending.set(id, {
        resolve: function (v) { clearTimeout(timer); resolve(v); },
        reject: function (e) { clearTimeout(timer); reject(e); },
      });
      const msg = Object.assign({ source: 'RN_UI', id: id, kind: kind }, payload || {});
      try {
        window.postMessage(msg, location.origin);
      } catch (e) {
        clearTimeout(timer);
        bridgePending.delete(id);
        reject(e);
      }
    });
  }

  async function pingBridge() {
    try {
      return await bridge('ping', {}, 4000);
    } catch (e) {
      return null;
    }
  }

  const myProfileInfo = { userId: '', nickname: '' };
  const ownNoteIdSet = new Set();

  function recordOwnNoteIdsFromDom() {
    cardNodes().forEach(function (el) {
      const id = cardIdOf(el);
      if (id) ownNoteIdSet.add(id);
    });
  }

  function updateMyProfileInfo() {
    const m = location.pathname.match(PROFILE_RE);
    if (m && m[1]) {
      myProfileInfo.userId = m[1].toLowerCase();
    }
    try {
      const editBtn = $$('button, a, div').filter(function (el) {
        return EDIT_TEXT.test(el.textContent || '') && el.children.length <= 2;
      })[0];
      if (editBtn) {
        const header = editBtn.closest('.user-info, #userPageContainer, [class*="user-header"]') || editBtn.parentElement;
        if (header) {
          const nameEl = header.querySelector('.user-name, [class*="user-name"], .user-nickname, .info-part .name');
          if (nameEl && !nameEl.closest('.note-item, .feeds-container, .notes-container')) {
            const t = (nameEl.textContent || '').trim();
            if (t && t.length >= 2 && t.length < 50 && !/^(?:笔记|收藏|点赞|赞过)/.test(t)) {
              myProfileInfo.nickname = t;
            }
          }
        }
      }
    } catch (e) {}
  }

  async function detectMyUserInfo() {
    try {
      const r = await bridge('me', {}, 3000);
      if (r) {
        if (r.me) myProfileInfo.userId = r.me.toLowerCase();
        if (r.nickname) myProfileInfo.nickname = r.nickname.trim();
        if (r.tokens && typeof r.tokens === 'object') {
          Object.assign(state.xsecTokens, r.tokens);
        }
        return r;
      }
    } catch (e) {}
    return { me: '', nickname: '' };
  }

  async function syncPageTokens() {
    try {
      const r = await bridge('tokens', {}, 3000);
      if (r && r.tokens && typeof r.tokens === 'object') {
        Object.assign(state.xsecTokens, r.tokens);
      }
    } catch (e) {}
  }

  async function detectMyUserId() {
    const info = await detectMyUserInfo();
    return (info && info.me) || myProfileInfo.userId || '';
  }

  /** 判断是否为当前用户发布的原创笔记（严禁采集与批量操作） */
  function isOwnNote(note) {
    if (!note || !note.id) return false;
    if (ownNoteIdSet.has(note.id)) return true;

    // 1. 若卡片标注的作者 UID 与当前博主 UID 一致，坚决判定为原创笔记！
    if (myProfileInfo.userId && note.authorId) {
      if (note.authorId.toLowerCase() === myProfileInfo.userId.toLowerCase()) return true;
    }

    // 2. 若卡片标注的作者昵称与当前博主昵称一致（至少2字），坚决判定为原创笔记！
    if (myProfileInfo.nickname && myProfileInfo.nickname.length >= 2 && note.author) {
      if (note.author.trim() === myProfileInfo.nickname.trim()) return true;
    }

    return false;
  }

  /** 发一次写请求；返回 {status, payload} */
  async function callWrite(mode, phase, noteId) {
    const req = C.buildWrite(mode, phase, noteId);
    const res = await bridge('call', { path: req.path, method: req.method, body: req.body }, 20000);
    return { status: res.status, payload: res.payload };
  }

  /* ============================ DOM：卡片 / 标签页 ============================ */

  const CARD_SELECTORS = [
    'section.note-item',
    '.note-item',
    '.feeds-container .note-item',
    '.feeds-container section',
    'section[class*="note"]',
    '.note-card',
    '.feed-card'
  ];
  const LINK_SELECTORS = ['a[href*="/explore/"]', 'a.cover[href]', 'a[href*="/discovery/item/"]'];
  const TITLE_SELECTORS = ['.title span', '.footer .title span', '.title', '.footer .title'];

  function isCardVisible(el) {
    if (!el) return false;
    // 1. 标准 checkVisibility API (Chrome 105+)
    if (typeof el.checkVisibility === 'function') {
      try {
        if (!el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) {
          return false;
        }
      } catch (e) {}
    }
    // 2. 传统 display:none 检测 (自身或祖先 display:none 时 offsetParent 为 null)
    if (el.offsetParent === null) {
      try {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return false;
        const st = window.getComputedStyle(el);
        if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
      } catch (e) {}
    }
    // 3. 祖先隐藏属性
    if (el.closest) {
      if (el.closest('[hidden], [aria-hidden="true"], [style*="display: none"], [style*="display:none"], [style*="visibility: hidden"]')) {
        return false;
      }
    }
    return true;
  }

  function isCardInWrongTabContainer(el, tab) {
    if (!el || !el.closest || !tab) return false;

    // 小红书专属多槽位轮播架构：.transform-container -> 3 个并列槽位 (0:笔记, 1:收藏, 2:点赞)
    const transformContainer = el.closest('.transform-container');
    if (transformContainer) {
      const slot = el.closest('.transform-container > *');
      if (slot) {
        const slots = Array.prototype.slice.call(transformContainer.children);
        const slotIdx = slots.indexOf(slot);
        if (slotIdx !== -1 && slots.length >= 3) {
          if (tab === 'collect' && slotIdx !== 1) return true; // 收藏模式坚决排除槽位 0(笔记) 和 2(点赞)
          if (tab === 'like' && slotIdx !== 2) return true;    // 点赞模式坚决排除槽位 0(笔记) 和 1(收藏)
          if (tab === 'notes' && slotIdx !== 0) return true;   // 笔记模式坚决排除槽位 1(收藏) 和 2(点赞)
        }
      }
    }

    if (tab === 'collect') {
      if (el.closest('#userLikeFeeds, #userPostedFeeds, .user-like, .user-posted, [class*="like-feeds"], [class*="likeFeeds"]')) {
        return true;
      }
    } else if (tab === 'like') {
      if (el.closest('#userCollectFeeds, #userPostedFeeds, .user-collect, .user-posted, [class*="collect-feeds"], [class*="collectFeeds"]')) {
        return true;
      }
    } else if (tab === 'notes') {
      if (el.closest('#userCollectFeeds, #userLikeFeeds, .user-collect, .user-like')) {
        return true;
      }
    }
    return false;
  }

  function cardNodes(forTab) {
    const curTab = forTab || getPageActualTabType();
    const out = [];

    // 精准锁定目标 Tab 的 DOM 内容槽位：
    // 小红书原生 transform-container 结构：Slot 0=笔记，Slot 1=收藏，Slot 2=点赞
    let searchRoots = [];
    const transformContainer = document.querySelector('.transform-container');
    if (transformContainer) {
      const slots = Array.prototype.slice.call(transformContainer.children);
      if (slots.length >= 3) {
        if (curTab === 'collect') searchRoots = [slots[1]];
        else if (curTab === 'like') searchRoots = [slots[2]];
        else if (curTab === 'notes') searchRoots = [slots[0]];
      }
      if (!searchRoots.length) {
        const activeSlot = transformContainer.querySelector('.tab-content-item');
        if (activeSlot) searchRoots = [activeSlot];
      }
    }
    if (!searchRoots.length) {
      searchRoots = [document];
    }

    for (let r = 0; r < searchRoots.length; r++) {
      const root = searchRoots[r];
      for (let i = 0; i < CARD_SELECTORS.length; i++) {
        const list = $$(CARD_SELECTORS[i], root);
        for (let j = 0; j < list.length; j++) {
          const node = list[j];
          if (!isCardVisible(node)) continue;
          if (isCardInWrongTabContainer(node, curTab)) continue;
          if (out.indexOf(node) === -1) out.push(node);
        }
      }
    }
    if (out.length > 0) return out;

    // 强力兜底：通过 /explore/ 链接反向向上寻找卡片容器
    for (let r = 0; r < searchRoots.length; r++) {
      const root = searchRoots[r];
      const links = $$('a[href*="/explore/"]', root);
      for (let i = 0; i < links.length; i++) {
        const a = links[i];
        const card = (a.closest && a.closest('section, article, [class*="note"], [class*="item"], [class*="card"]')) || a.parentElement;
        if (card && isCardVisible(card) && !isCardInWrongTabContainer(card, curTab) && out.indexOf(card) === -1) {
          out.push(card);
        }
      }
    }
    return out;
  }

  function noteFromCard(el) {
    if (!el) return null;

    let href = '';
    let id = '';
    let token = '';

    // 收集卡片关联的所有 <a> 候选节点
    const candidates = [];
    if (el.tagName === 'A' && (el.getAttribute('href') || el.href)) {
      candidates.push(el);
    }
    const innerLinks = $$('a[href]', el);
    for (let i = 0; i < innerLinks.length; i++) {
      candidates.push(innerLinks[i]);
    }
    if (el.closest) {
      const up = el.closest('a[href]');
      if (up) candidates.push(up);
    }

    // 优先匹配既有 noteId 且携带 xsec_token 的有效链接
    for (let i = 0; i < candidates.length; i++) {
      const a = candidates[i];
      const rawH = a.getAttribute('href') || a.href || '';
      const nid = C.extractNoteId(rawH);
      if (nid) {
        if (!id) {
          id = nid;
          href = rawH;
        }
        const t = C.extractXsecToken(rawH) || a.getAttribute('data-xsec-token') || a.getAttribute('data-token') || '';
        if (t) {
          id = nid;
          href = rawH;
          token = t;
          break; // 找到完整带 token 凭证的链接，立即采纳
        }
      }
    }

    if (!id) return null;

    // 提取可绕过防爬/扫码拦截的 xsec_token 安全凭证并生成完整原文链接
    if (!token && el.getAttribute) {
      token = el.getAttribute('data-xsec-token') || el.getAttribute('data-token') || '';
    }
    if (!token && state.xsecTokens && state.xsecTokens[id]) {
      token = state.xsecTokens[id];
    }
    if (token && id) {
      state.xsecTokens[id] = token;
    }

    const noteUrl = C.buildNoteUrl(href || id, token);

    let title = '';
    for (let i = 0; i < TITLE_SELECTORS.length; i++) {
      const t = $(TITLE_SELECTORS[i], el);
      if (t && t.textContent && t.textContent.trim()) { title = t.textContent.trim(); break; }
    }
    if (!title) {
      const titleEl = el.querySelector('[class*="title"], a.cover[title]');
      if (titleEl) title = (titleEl.getAttribute('title') || titleEl.textContent || '').trim();
    }
    let cover = '';
    const img = $('img', el);
    if (img) {
      cover = img.getAttribute('src') || img.getAttribute('data-src') || '';
      if (!title && img.closest('.cover')) title = (img.getAttribute('alt') || '').trim();
    }

    // 提取作者：必须限定在作者区域内部，严禁在卡片外层误抓其他链接！
    let author = '';
    let authorId = '';
    const authorContainer = el.querySelector('.author, .author-wrapper, .user, .name-container, .footer .author, [class*="author"]');
    if (authorContainer) {
      const authorNameEl = authorContainer.querySelector('.name, .author-name, .user-name') || authorContainer;
      author = (authorNameEl.textContent || '').trim();
      const authorLink = (authorContainer.tagName === 'A' && authorContainer.getAttribute('href'))
        ? authorContainer
        : authorContainer.querySelector('a[href*="/user/profile/"]');
      if (authorLink) {
        authorId = C.extractUserId(authorLink.getAttribute('href'));
      }
    }

    return {
      id: id,
      title: title.replace(/\s+/g, ' ').slice(0, 80),
      author: author.replace(/\s+/g, ' ').slice(0, 40),
      authorId: authorId,
      cover: cover,
      url: noteUrl,
      xsecToken: token,
    };
  }

  /**
   * 扫描当前页面可见的笔记卡片。
   * 核心安全保护：若明确处于发布笔记页（自己的原创笔记），绝对不读！
   */
  function scanCards(forTab) {
    if (isOwnNotesPage()) return [];

    const out = [];
    cardNodes(forTab).forEach(function (el) {
      const n = noteFromCard(el);
      if (n && !isOwnNote(n)) out.push(n);
    });
    return C.dedupeNotes(out);
  }

  let currentScannedTabType = '';
  let tabTransitionLock = false;
  let tabTransitionTarget = '';
  let tabTransitionStaleIds = new Set();
  let tabTransitionStartTime = 0;
  let activeScanSessionId = 0;
  let tabSwitchGeneration = 0; // 每次 Tab 切换递增，用于废弃所有旧异步链

  /**
   * 即刻熔断所有正在执行的后台读取/扫描循环，并递增会话标识
   */
  function abortActiveScan(reason) {
    activeScanSessionId++;
    if (state.scanning || state.running) {
      state.stopRequested = true;
      state.scanning = false;
      log('已中止先前执行中的读取扫描（' + (reason || 'Tab 切换') + '）以彻底杜绝串仓', 'warn');
      broadcastState();
    }
  }

  /**
   * 启动严格的 Tab 切换过渡保护：
   * 1. 立即熔断后台扫描任务；
   * 2. 拍摄当前 DOM 中所有卡片 ID 以及前一模式已缓存的卡片 ID 作为陈旧卡片黑名单；
   * 3. 开启 tabTransitionLock，直至页面换批渲染新卡片且旧卡片彻底卸载。
   */
  function beginTabTransition(targetTab) {
    if (!targetTab || (targetTab !== 'collect' && targetTab !== 'like' && targetTab !== 'notes')) return;
    // 如果已经在目标 Tab 且无未决过渡，直接保持就绪状态
    if (currentScannedTabType === targetTab && !tabTransitionLock) return;

    recordDiagEvent('BEGIN_TAB_TRANSITION', { targetTab: targetTab, prevScanned: currentScannedTabType, lock: tabTransitionLock, currentMode: state.settings.mode });
    abortActiveScan('切换标签至「' + (targetTab === 'like' ? '点赞' : (targetTab === 'collect' ? '收藏' : '发布笔记')) + '」');

    const targetMode = targetTab === 'like' ? 'unlike' : (targetTab === 'collect' ? 'uncollect' : '');
    const prevMode = currentScannedTabType === 'like' ? 'unlike' : (currentScannedTabType === 'collect' ? 'uncollect' : '');
    const oppositeMode = targetTab === 'collect' ? 'unlike' : (targetTab === 'like' ? 'uncollect' : '');

    // 目标模式的已有卡片集合（防止频繁切换时将目标模式已有的正常卡片误加入黑名单）
    const targetKnownIds = new Set(
      ((targetMode && state.modeCache && state.modeCache[targetMode]) || []).map(function (n) { return n.id; })
    );

    // 黑名单初始化：全量捕获切换前的一切旧卡片（旧DOM卡片 + 当前候选池卡片 + 各模式已有缓存卡片）
    tabTransitionStaleIds = new Set();

    // 1. 抓取当前 DOM 中所有卡片 ID（统一使用 noteFromCard 与 cardIdOf 双重解析）
    scanCards().forEach(function (c) {
      if (c && c.id && !targetKnownIds.has(c.id)) tabTransitionStaleIds.add(c.id);
    });
    pageCardIds().forEach(function (id) {
      if (id && !targetKnownIds.has(id)) tabTransitionStaleIds.add(id);
    });

    // 2. 抓取当前工作区候选池（state.candidates）中的全部卡片 ID，物理阻断跨仓泄漏
    if (state.candidates && state.candidates.length) {
      state.candidates.forEach(function (c) {
        if (c && c.id && !targetKnownIds.has(c.id)) tabTransitionStaleIds.add(c.id);
      });
    }

    // 3. 抓取前一模式与对立模式已有的全部卡片
    if (prevMode && state.modeCache && state.modeCache[prevMode]) {
      state.modeCache[prevMode].forEach(function (n) {
        if (n && n.id && !targetKnownIds.has(n.id)) tabTransitionStaleIds.add(n.id);
      });
    }

    // 4. 严密加入对立模式已有的全部卡片，彻底物理阻断对立模式渗透
    if (oppositeMode && state.modeCache && state.modeCache[oppositeMode]) {
      state.modeCache[oppositeMode].forEach(function (n) {
        if (n && n.id && !targetKnownIds.has(n.id)) tabTransitionStaleIds.add(n.id);
      });
    }

    tabTransitionLock = true;
    tabTransitionTarget = targetTab;
    tabTransitionStartTime = Date.now();
    currentScannedTabType = targetTab;
    tabSwitchGeneration++;
    reminder.paused = null;

    // 【方案 1 核心】：单工作区物理独占！换仓时彻底重置所有模式的候选池与勾选集！
    // 【方案 A 核心】：换仓时彻底重置当前工作区！
    // 销毁旧工作区候选池，物理归零，彻底消灭任何前序 Tab 的残留！
    state.candidates = [];
    state.selected.clear();
    state.modeCache = { uncollect: [], unlike: [] };
    state.modeSelected = { uncollect: new Map(), unlike: new Map() };
    if (targetMode) {
      state.settings.mode = targetMode;
      saveSettings();
    }
    state.anchorId = null;

    clearPageCards();
    broadcastState();
  }

  /**
   * 自动感知用户在页面上已加载/滚动的笔记，无感合入对应模式的独立 candidates 缓存。
   * 即使未点击「读取列表」，只要用户浏览到了卡片，右侧面板即展示数据（默认未选）。
   */
  function syncDomCardsToCandidates() {
    if (!PROFILE_RE.test(location.pathname)) return false;
    if (isOwnNotesPage()) return false;
    quietly(syncPageTokens());

    // 智能识别卡片归属：必须基于左侧小红书页面客观真实的 Tab / URL！
    // 严禁受侧边栏筛选按钮（state.settings.mode）篡改，防止把收藏卡片误存入点赞缓存！
    const actualTab = getPageActualTabType();
    if (actualTab !== 'collect' && actualTab !== 'like') {
      return false;
    }

    // 检测到隐式 Tab 切换（例如用户后退/前进或直接改 URL）
    if (currentScannedTabType && currentScannedTabType !== actualTab && !tabTransitionLock) {
      beginTabTransition(actualTab);
    }
    if (!currentScannedTabType) {
      currentScannedTabType = actualTab;
    }

    // 过渡期严格防护：过渡锁期间一律拒绝入库旧卡片！
    if (tabTransitionLock) {
      // 若实际 Tab 尚未切到目标 Tab，坚决不读
      if (actualTab !== tabTransitionTarget) {
        return false;
      }

      const allCards = scanCards(actualTab);
      if (!allCards.length) {
        return false; // DOM 处于清空/加载中状态，暂不入库
      }

      // 统计 DOM 中不属于旧黑名单的全新卡片
      const newCards = allCards.filter(function (c) {
        return !tabTransitionStaleIds || !tabTransitionStaleIds.has(c.id);
      });

      // 若全新卡片为 0（即 DOM 中的卡片 100% 全部来自前一模式的旧卡片），说明小红书新数据尚未到达，坚决拒绝一切入库！
      if (!newCards.length) {
        return false;
      }

      // 新批次卡片已真实到达（绝大部分为全新卡片），安全解除过渡锁与清空黑名单
      tabTransitionLock = false;
      tabTransitionStaleIds.clear();
      recordDiagEvent('UNLOCK_TRANSITION', { targetTab: actualTab, validCount: allCards.length, newCount: newCards.length });
    }

    const targetMode = actualTab === 'like' ? 'unlike' : 'uncollect';

    // 严格同源校验：必须与当前工作区设定的模式完全一致！
    if (state.settings.mode !== targetMode) {
      recordDiagEvent('SYNC_MISMATCH', { actualTab: actualTab, targetMode: targetMode, currentMode: state.settings.mode });
      beginTabTransition(actualTab);
      return false;
    }

    const cards = scanCards(actualTab);
    if (!cards.length) return false;

    // 过滤掉前一个 Tab 残留在 DOM 里的旧卡片以及本人发布的笔记
    const validCards = [];
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      if (isOwnNote(c)) continue;
      // 只要卡片属于切换前拍摄的旧卡片黑名单（说明来自前一个 Tab），坚决丢弃，绝不串仓！
      if (tabTransitionStaleIds && tabTransitionStaleIds.has(c.id)) {
        continue;
      }
      validCards.push(c);
    }

    if (!validCards.length) return false;

    let changed = false;
    const existingMap = new Map();
    for (let i = 0; i < state.candidates.length; i++) {
      existingMap.set(state.candidates[i].id, state.candidates[i]);
    }

    for (let i = 0; i < validCards.length; i++) {
      const c = validCards[i];
      if (!existingMap.has(c.id)) {
        state.candidates.push(c);
        existingMap.set(c.id, c);
        changed = true;
      } else {
        const old = existingMap.get(c.id);
        if (c.title && (!old.title || old.title === '未命名笔记' || old.title.length < c.title.length)) {
          old.title = c.title;
          changed = true;
        }
        if (c.author && !old.author) {
          old.author = c.author;
          changed = true;
        }
        if (c.cover && !old.cover) {
          old.cover = c.cover;
          changed = true;
        }
      }
    }

    state.modeCache[state.settings.mode] = state.candidates;
    syncActiveModePointers();
    if (changed) {
      recordDiagEvent('SYNC_CARDS_CHANGED', {
        actualTab: actualTab,
        mode: state.settings.mode,
        validCount: validCards.length,
        candidatesCount: state.candidates.length,
      });
    }
    return changed;
  }

  const OWN_NOTE_TAB_KEYWORDS = ['笔记', '发布', '原创', '视频', '图文'];

  function detectTabFromText(text) {
    const clean = String(text || '').replace(/\s+/g, '');
    if (/(?:赞过|点赞|喜欢)/.test(clean)) return 'like';
    if (/(?:收藏|合集)/.test(clean)) return 'collect';
    if (clean.indexOf('全部笔记') !== -1) return 'collect';
    if (/(?:笔记|发布|原创|图文|视频)/.test(clean)) return 'notes';
    return '';
  }

  function isOwnNotesTab(el) {
    if (!el) return false;
    const text = (typeof el === 'string' ? el : (el.textContent || '')).replace(/\s+/g, '').replace(/\d+/g, '');
    return OWN_NOTE_TAB_KEYWORDS.some(function (k) { return text.indexOf(k) === 0; });
  }

  function isMainTabElement(el) {
    if (!el) return false;
    const text = (el.textContent || '').trim().replace(/\s+/g, '');
    if (!text) return false;
    // 严格排除纯子标签本身（全部笔记、专辑、合集）被误当成主标签
    if (/^(?:全部笔记|全部|专辑|合集)$/.test(text)) return false;
    const detected = detectTabFromText(text);
    return detected === 'like' || detected === 'collect' || detected === 'notes';
  }

  function isTabItemActive(el) {
    if (!el) return false;
    // 排除子标签本身（如全部笔记、专辑）被误当成主标签
    if (!isMainTabElement(el)) return false;
    // 阶段 1：首选显式激活标记（aria-selected 或 active class）
    if (el.getAttribute && el.getAttribute('aria-selected') === 'true') return true;
    if (el.classList) {
      if (el.classList.contains('reds-tab-item-active') ||
          el.classList.contains('active') ||
          el.classList.contains('selected') ||
          el.classList.contains('is-active')) {
        return true;
      }
    }
    if (ACTIVE_RE.test(el.className || '')) return true;
    return false;
  }

  function mainTabs() {
    // 1. 优先定位同时包含「收藏」与（「点赞」或「发布笔记」）的主 Tab 栏容器
    const headers = $$('#userPageTabs, .user-tabs, .reds-tabs-header, .reds-tabs-list, .user-page-tabs, .user-page .reds-tabs, .reds-tabs, .tab-bar, [class*="tab-bar"], [class*="tabs-header"]');
    for (let h = 0; h < headers.length; h++) {
      if (headers[h].closest && headers[h].closest('.feeds-container, .note-list, #rn-manager-host')) continue;
      const candidates = $$('.reds-tab-item, [role="tab"], .tab-link, [class*="tab-item"]', headers[h])
        .filter(isMainTabElement);
      let hasCollect = false;
      let hasLikeOrNotes = false;
      for (let i = 0; i < candidates.length; i++) {
        const d = detectTabFromText(candidates[i].textContent);
        if (d === 'collect') hasCollect = true;
        if (d === 'like' || d === 'notes') hasLikeOrNotes = true;
      }
      if (hasCollect && hasLikeOrNotes && candidates.length >= 2) {
        return candidates;
      }
    }

    // 2. 兜底：全页面扫描，严格排除笔记卡片容器与插件自身面板
    const all = $$('#userPageTabs .reds-tab-item, .user-page .reds-tab-item, .reds-tabs-header .reds-tab-item, .reds-tab-item, [role="tab"], .tab-link, [class*="tab-item"]');
    const matched = all.filter(function (el) {
      if (el.closest && el.closest('.tab-content-item, .feeds-container, .note-list, #rn-manager-host')) return false;
      return isMainTabElement(el);
    });
    const uniq = [];
    matched.forEach(function (el) { if (uniq.indexOf(el) === -1) uniq.push(el); });
    if (uniq.length >= 2) return uniq;
    return all.filter(function (el) {
      if (el.closest && el.closest('.tab-content-item, .feeds-container, .note-list, #rn-manager-host')) return false;
      return isMainTabElement(el);
    });
  }

  function getTabFromUrl() {
    try {
      const search = new URLSearchParams(location.search);
      const tab = (search.get('tab') || search.get('tab_name') || search.get('type') || '').toLowerCase();
      // 1. 精准匹配小红书官方地址栏参数（收藏：tab=fav&subTab=note；点赞：tab=liked；发布笔记：tab=note）
      if (tab === 'fav' || tab === 'collect' || tab === 'board' || tab === 'star') return 'collect';
      if (tab === 'liked' || tab === 'like' || tab === 'zan') return 'like';
      if (tab === 'note' || tab === 'publish' || tab === 'post') return 'notes';

      // 2. 泛匹配
      if (/collect|fav|star|board|album/.test(tab)) return 'collect';
      if (/like|praise|zan/.test(tab)) return 'like';
      if (/note|publish|own|post|video/.test(tab)) return 'notes';

      const hash = (location.hash || '').toLowerCase();
      if (/collect|fav|star|board|album/.test(hash)) return 'collect';
      if (/like|praise|zan/.test(hash)) return 'like';
      if (/note|publish|own|post|video/.test(hash)) return 'notes';
    } catch (e) {}
    return '';
  }

  /**
   * 严谨判定当前左侧小红书页面客观所展示的内容类型：
   * 'collect' (收藏) | 'like' (赞过) | 'notes' (我的笔记) | '' (未识别)
   * 
   * 权威判定顺序：
   * 1. 绝对第一标准：页面主 Tab 当前客观高亮的 DOM 激活项（用户眼见为实）
   *    在 SPA 单页应用中，DOM 激活状态直接决定了页面渲染的内容。严禁盲信 URL 参数，
   *    防止用户在页面切换 Tab 时因 URL Query 未同步更新而导致点赞笔记串仓存入收藏缓存！
   * 2. 兜底：若 DOM 尚未就绪或未找到高亮项，检查官方地址栏参数（URL Query Parameter）
   * 3. 根路径 /user/profile/:id 无任何参数时，小红书默认展现博主自己的发布笔记列表 ('notes')
   */
  function getPageActualTabType() {
    // 1. 优先读取主 Tab 自身真实激活状态（用户眼见为实的 DOM 真实态）
    const cur = activeTabEl();
    if (cur) {
      const detected = detectTabFromText(cur.textContent);
      if (detected) return detected;
    }

    // 2. 兜底：若 DOM 尚未渲染完成或未检出 active 标记，读取官方地址栏参数
    const urlTab = getTabFromUrl();
    if (urlTab) return urlTab;

    // 3. 若 DOM 与 URL 尚未就绪，返回空字符串，绝不盲目套用侧边栏模式，彻底杜绝串仓！
    return '';
  }

  function activeTabEl() {
    const tabs = mainTabs();
    if (!tabs || !tabs.length) return null;

    // 阶段 1：首选显式激活标记（aria-selected 或 active class）
    for (let i = 0; i < tabs.length; i++) {
      if (isTabItemActive(tabs[i])) return tabs[i];
    }

    // 阶段 2：检查是否有红色指示条（.reds-tab-ink-bar / active indicator）对齐
    for (let i = 0; i < tabs.length; i++) {
      const el = tabs[i];
      const parent = el.parentElement;
      if (parent) {
        const bar = parent.querySelector('.reds-tab-ink-bar, .ink-bar, .indicator, .active-bar');
        if (bar) {
          try {
            const barRect = bar.getBoundingClientRect();
            const tabRect = el.getBoundingClientRect();
            const barCenter = barRect.left + barRect.width / 2;
            if (barCenter >= tabRect.left && barCenter <= tabRect.right) {
              return el;
            }
          } catch (e) {}
        }
      }
    }

    // 阶段 3：字体粗细横向对比（只有独占最高字重且比其他所有 Tab 都更粗时才采纳）
    let maxFw = 0;
    let heaviestEl = null;
    let maxCount = 0;
    for (let i = 0; i < tabs.length; i++) {
      try {
        const fwStr = window.getComputedStyle(tabs[i]).fontWeight;
        const fw = parseInt(fwStr, 10) || (fwStr === 'bold' ? 700 : 400);
        if (fw > maxFw) {
          maxFw = fw;
          heaviestEl = tabs[i];
          maxCount = 1;
        } else if (fw === maxFw) {
          maxCount++;
        }
      } catch (e) {}
    }
    if (maxCount === 1 && maxFw >= 600 && heaviestEl) {
      return heaviestEl;
    }

    return null;
  }

  function isOwnNotesPage() {
    const tabType = getPageActualTabType();
    if (tabType === 'notes') return true;
    if (tabType === 'collect' || tabType === 'like') return false;
    return false;
  }

  function syncModeWithActiveTab() {
    const tabType = getPageActualTabType();
    if (tabType === 'collect' && state.settings.mode !== 'uncollect') {
      beginTabTransition('collect');
    } else if (tabType === 'like' && state.settings.mode !== 'unlike') {
      beginTabTransition('like');
    }
  }

  function tabMatches(el, want) {
    const text = ((el && el.textContent) || '').replace(/\s+/g, '');
    const aliases = TAB_ALIASES[want] || [want];
    return aliases.some(function (a) { return text.indexOf(a) !== -1; });
  }

  function currentTabLabel() {
    const el = activeTabEl();
    return el ? ((el.textContent || '').replace(/\s+/g, '').replace(/\d+/g, '')) : '';
  }

  /** 切完标签后卡片是异步渲染的，必须等到新 Tab 的卡片出现且无旧卡片残留再算就绪 */
  async function waitForCards(timeoutMs, expectedTab) {
    const gen = tabSwitchGeneration;
    const startTime = tabTransitionStartTime || nowMs();
    const end = nowMs() + (timeoutMs || 4000);
    const minSettleMs = 250; // 强制至少等待 250ms 页面沉淀，杜绝切换瞬间的瞬时旧 DOM 误判

    while (nowMs() < end) {
      // 如果在等待期间又发生了新的 Tab 切换，此异步链已过时，立即放弃
      if (tabSwitchGeneration !== gen) return false;

      const curTab = getPageActualTabType();
      if (expectedTab && curTab !== expectedTab) {
        await sleep(150);
        continue;
      }

      // 时间门禁：防止在点击同毫秒旧 DOM 尚未卸载时误判
      if (nowMs() - startTime < minSettleMs) {
        await sleep(100);
        continue;
      }

      const cards = scanCards(curTab);
      if (cards.length > 0) {
        const newCards = cards.filter(function (c) {
          return !tabTransitionStaleIds || !tabTransitionStaleIds.has(c.id);
        });
        // 只要 DOM 中渲染出了全新批次的卡片（不再是 100% 旧卡片挂载），证明小红书新数据已就绪，安全解除过渡锁！
        if (newCards.length > 0 && tabSwitchGeneration === gen) {
          tabTransitionLock = false;
          tabTransitionStaleIds.clear();
          recordDiagEvent('UNLOCK_TRANSITION', { targetTab: expectedTab, validCount: cards.length, newCount: newCards.length });
          return true;
        }
      }
      await sleep(150);
    }

    // 超时兜底：若超时后页面确实为纯净状态（空列表或已包含新卡片），安全解锁
    if (tabSwitchGeneration === gen) {
      const curTab = getPageActualTabType();
      const finalCards = scanCards(curTab);
      const newCards = finalCards.filter(function (c) {
        return !tabTransitionStaleIds || !tabTransitionStaleIds.has(c.id);
      });
      if (!finalCards.length || newCards.length > 0) {
        tabTransitionLock = false;
        tabTransitionStaleIds.clear();
        recordDiagEvent('UNLOCK_TIMEOUT_CLEAN', { targetTab: expectedTab, count: finalCards.length, newCount: newCards.length });
        return true;
      }
      recordDiagEvent('TIMEOUT_STILL_STALE', { targetTab: expectedTab, count: finalCards.length });
    }
    return false;
  }

  async function ensureTab(want) {
    const wantTab = detectTabFromText(want);
    const cur = activeTabEl();
    if (cur && tabMatches(cur, want)) {
      if (wantTab && wantTab !== currentScannedTabType) {
        beginTabTransition(wantTab);
      }
      return true;
    }

    const tabs = mainTabs();
    const target = tabs.filter(function (el) { return tabMatches(el, want); })[0];
    if (!target) return false;

    // 记录切换前页面的旧卡片黑名单并熔断先前扫描
    if (wantTab && wantTab !== currentScannedTabType) {
      beginTabTransition(wantTab);
    }

    // 触发点击切换（支持原生与事件冒泡分发，双重触发保证 SPA 路由生效）
    try {
      const clickEl = target.querySelector('span, a, [class*="title"], [class*="text"]') || target;
      target.click();
      if (clickEl !== target) clickEl.click();
      clickEl.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      if (clickEl !== target) {
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      }
    } catch (e) {}

    const deadline = nowMs() + 4500;
    while (nowMs() < deadline) {
      await sleep(200);
      const a = activeTabEl();
      if ((a && tabMatches(a, want)) || (wantTab && getPageActualTabType() === wantTab)) {
        await sleep(200);
        return true;
      }
    }
    await sleep(200);
    const finalA = activeTabEl();
    return !!((finalA && tabMatches(finalA, want)) || (wantTab && getPageActualTabType() === wantTab));
  }

  /* ============================ DOM：滚动加载 ============================ */

  function findScrollContainer() {
    const list = [
      '.feeds-container',
      '.user-page .feeds-container',
      '.note-list',
      '#userPostedFeeds',
      '#userCollectFeeds',
      '#userLikeFeeds',
      '.user-page',
      '.main-container',
      '#app'
    ];
    for (let i = 0; i < list.length; i++) {
      const el = $(list[i]);
      if (el && el.scrollHeight > el.clientHeight + 60) return el;
    }
    return null;
  }

  function scrollStep() {
    const el = findScrollContainer();
    if (el) {
      const step = Math.max(250, Math.round(el.clientHeight * 0.85));
      el.scrollTop = Math.min(el.scrollHeight, el.scrollTop + step);
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
      return el.scrollTop + el.clientHeight >= el.scrollHeight - 16;
    }
    const step = Math.max(350, Math.round(window.innerHeight * 0.85));
    window.scrollBy(0, step);
    window.dispatchEvent(new Event('scroll'));
    const docHeight = Math.max(
      document.documentElement.scrollHeight,
      document.body.scrollHeight,
      document.documentElement.clientHeight
    );
    return window.scrollY + window.innerHeight >= docHeight - 20;
  }

  function scrollToTop() {
    const el = findScrollContainer();
    if (el) el.scrollTop = 0;
    window.scrollTo(0, 0);
  }

  async function collectCandidates() {
    const mySessionId = ++activeScanSessionId;
    state.scanning = true;
    state.stopRequested = false;
    broadcastState();

    const m = state.settings.mode;
    const M = C.MODES[m];
    const expectedTab = (m === 'unlike') ? 'like' : 'collect';

    // 严密防串仓：若当前页面实际展示的 Tab 与模式不匹配，必须先切换并等待真实卡片就绪
    let curTab = getPageActualTabType();
    if (curTab && curTab !== expectedTab) {
      log('当前在「' + (curTab === 'like' ? '点赞' : (curTab === 'collect' ? '收藏' : '我的笔记')) + '」，正在切换至「' + M.tabLabel + '」…', 'info');
      beginTabTransition(expectedTab);
      await ensureTab(M.tabLabel);
      await waitForCards(6000, expectedTab);
      curTab = getPageActualTabType();
    }
    if (curTab !== expectedTab || activeScanSessionId !== mySessionId || state.stopRequested) {
      log('页面当前未能进入「' + M.tabLabel + '」列表或任务已重置，已终止读取以彻底杜绝串仓', 'err');
      state.scanning = false;
      broadcastState();
      return (state.modeCache && state.modeCache[m]) || [];
    }

    // 读取深度独立于单次清理上限，用户可以随时停止并保留已读取的笔记。
    const cap = 3000;
    const budget = 120000;
    const started = nowMs();

    // 增量合并：若当前模式已缓存有笔记，继承已有集合，避免重复扫描时丢弃或回退
    const existing = (state.modeCache && state.modeCache[m]) || [];
    const acc = new Map();
    existing.forEach(function (n) {
      if (n && n.id) acc.set(n.id, n);
    });

    const merge = function () {
      if (activeScanSessionId !== mySessionId || state.stopRequested) return 0;
      const activeTabNow = getPageActualTabType();
      if (!activeTabNow || activeTabNow !== expectedTab) {
        // 过渡期或 Tab 错位时严格拒绝入库！
        return 0;
      }
      let added = 0;
      scanCards(expectedTab).forEach(function (n) {
        if (tabTransitionStaleIds && tabTransitionStaleIds.has(n.id)) return;
        if (!acc.has(n.id)) {
          acc.set(n.id, n);
          added++;
        } else {
          // 增量补全已有卡片可能缺失的封面、标题与安全凭证
          const old = acc.get(n.id);
          if (n.title && (!old.title || old.title.length < n.title.length)) old.title = n.title;
          if (n.cover && !old.cover) old.cover = n.cover;
          if (n.author && !old.author) old.author = n.author;
          if (n.xsecToken && !old.xsecToken) { old.xsecToken = n.xsecToken; old.url = n.url; }
        }
      });
      return added;
    };

    // 若此前没有扫描过任何笔记，先从顶部开始采集；若已有缓存，直接从当前视口继续向下滚读
    if (!existing.length) {
      scrollToTop();
      await sleep(350);
    }

    merge();
    state.modeCache[m] = Array.from(acc.values());
    syncActiveModePointers();
    broadcastState();

    let stall = 0;
    let lastLogSize = acc.size;
    let lastLogTime = nowMs();

    while (nowMs() - started < budget && acc.size < cap) {
      if (activeScanSessionId !== mySessionId || state.stopRequested) {
        log('已停止扫描列表，当前保留已识别的 ' + acc.size + ' 篇笔记', 'warn');
        break;
      }

      const curTabNow = getPageActualTabType();
      if (curTabNow !== expectedTab) {
        log('检测到页面已离开「' + M.tabLabel + '」列表，已立即中止扫描以彻底杜绝串仓', 'warn');
        break;
      }

      const before = acc.size;
      const atBottom = scrollStep();
      await sleep(700);

      if (activeScanSessionId !== mySessionId || state.stopRequested) break;
      if (getPageActualTabType() !== expectedTab) break;

      merge();

      // 实时同步数据到全局状态与面板计数看板
      state.modeCache[m] = Array.from(acc.values());
      syncActiveModePointers();
      broadcastState();

      if (acc.size > before) {
        stall = 0;
        // 每新识别出卡片，平滑打印阶段性进度（避免刷屏，间隔至少 15 条或 2.5 秒）
        if (acc.size - lastLogSize >= 15 || nowMs() - lastLogTime >= 2500) {
          log('正在读取「' + (M ? M.tabLabel : '笔记') + '」… 已累计识别 ' + acc.size + ' 篇', 'info');
          lastLogSize = acc.size;
          lastLogTime = nowMs();
        }
        continue;
      }

      if (atBottom) {
        stall++;
        // 容错提升：至少连续 6 次检测到底部且完全无新卡片，才确认已达真实末尾（给慢速网络留出充分缓冲时间）
        if (stall >= 6) break;

        // 核心技巧：在底部触发微小的上下抖动回弹，强制唤醒可能休眠的 IntersectionObserver 或滚动监听器
        const el = findScrollContainer();
        if (el) {
          el.scrollTop = Math.max(0, el.scrollTop - 40);
          await sleep(120);
          el.scrollTop = el.scrollTop + 40;
          el.dispatchEvent(new Event('scroll', { bubbles: true }));
        } else {
          window.scrollBy(0, -60);
          await sleep(120);
          window.scrollBy(0, 60);
          window.dispatchEvent(new Event('scroll'));
        }

        await sleep(1000);
        if (activeScanSessionId !== mySessionId || state.stopRequested) break;
        if (getPageActualTabType() !== expectedTab) break;
        merge();
      }
    }

    scrollToTop();
    const result = Array.from(acc.values());
    state.modeCache[m] = result;
    syncActiveModePointers();
    state.scanning = false;
    broadcastState();
    return result;
  }

  /* ============================ 前置校验 ============================ */

  function hasOwnProfileMarker() {
    const scope = $('.user-page') || $('.user-info') || $('#userPageContainer') || document.body;
    if (!scope) return false;
    const text = (scope.innerText || '').slice(0, 4000);
    return EDIT_TEXT.test(text);
  }

  async function assertOwnProfile() {
    const m = location.pathname.match(PROFILE_RE);
    if (!m) throw new Error('请先打开你自己的主页（xiaohongshu.com/user/profile/…）');
    const pageId = (m[1] || '').toLowerCase();

    const me = await detectMyUserId();
    if (pageId && me && me !== pageId) {
      throw new Error('当前是别人的主页（' + pageId + '），已阻止操作');
    }
    if (me && me === pageId) return pageId;

    if (hasOwnProfileMarker()) return pageId || me || 'self';
    log('无法从页面确认这是你自己的主页，请自己确认后再开始', 'warn');
    return pageId || me || 'self';
  }

  /* ============================ 搜索与选择 ============================ */

  function visibleCandidates() {
    const terms = C.parseKeywords(state.settings.keyword);
    const m = state.settings.mode;
    return state.candidates.filter(function (n) {
      return !isProcessed(m, n.id) && C.matchKeywords(n, terms);
    });
  }

  function noteById(id) {
    for (let i = 0; i < state.candidates.length; i++) {
      if (state.candidates[i].id === id) return state.candidates[i];
    }
    return null;
  }

  function selectedTargets() {
    const mode = state.settings.mode;
    const out = [];
    const seen = new Set();
    state.candidates.forEach(function (n) {
      if (!state.selected.has(n.id) || isProcessed(mode, n.id)) return;
      out.push(n);
      seen.add(n.id);
    });
    state.selected.forEach(function (n, id) {
      if (seen.has(id) || isProcessed(mode, id)) return;
      out.push(n);
    });
    return out;
  }

  /**
   * 勾选发生变化时的统一收尾：
   * 1. 刷新小红书页面底部的已选条数浮动反馈栏
   * 2. 刷新页面卡片的高亮与勾选状态
   * 3. 广播给 Chrome 原生侧边栏以保持实时同步
   */
  function afterSelectionChange(feedback) {
    updateSelectionFeedback(feedback);
    refreshPageCards();
    broadcastState();
  }

  function toggleSelection(note, shiftKey, ctx) {
    if (!note || !note.id) return;
    const mode = state.settings.mode;
    const id = note.id;
    if (isProcessed(mode, id)) return;

    const order = (ctx && ctx.order) || visibleCandidates().map(function (n) { return n.id; });
    const lookup = (ctx && ctx.lookup) || function (x) { return noteById(x) || { id: x, title: '' }; };

    const idx = order.indexOf(id);
    const anchorIdx = state.anchorId ? order.indexOf(state.anchorId) : -1;
    const prevSize = state.selected.size;
    const wasSel = state.selected.has(id);

    if (shiftKey && anchorIdx !== -1 && idx !== -1 && anchorIdx !== idx) {
      C.selectRange(order, anchorIdx, idx).forEach(function (x) {
        if (isProcessed(mode, x)) return;
        if (!state.selected.has(x)) state.selected.set(x, lookup(x));
      });
      state.anchorId = id;
      const delta = state.selected.size - prevSize;
      afterSelectionChange({
        type: 'range',
        delta: delta,
        total: state.selected.size,
        text: '✓ 已区间选择 ' + delta + ' 篇（当前共 ' + state.selected.size + ' 篇）',
      });
    } else if (wasSel) {
      state.selected.delete(id);
      state.anchorId = id;
      afterSelectionChange({
        type: 'remove',
        title: note.title,
        total: state.selected.size,
        text: '已取消选择：' + titleOf(note) + '（当前共 ' + state.selected.size + ' 篇）',
      });
    } else {
      state.selected.set(id, { id: id, title: note.title || '' });
      state.anchorId = id;
      afterSelectionChange({
        type: 'add',
        title: note.title,
        total: state.selected.size,
        text: '✓ 已勾选：' + titleOf(note) + '（当前共 ' + state.selected.size + ' 篇）',
      });
    }
  }

  function selectAllVisible(explicitIds) {
    const mode = state.settings.mode;
    const candMap = new Map();
    (state.candidates || []).forEach(function (n) { if (n && n.id) candMap.set(n.id, n); });
    visibleCandidates().forEach(function (n) { if (n && n.id && !candMap.has(n.id)) candMap.set(n.id, n); });

    const pool = Array.isArray(explicitIds)
      ? explicitIds.map(function (id) { return candMap.get(id) || { id: id, title: '' }; })
      : visibleCandidates();
    let added = 0;
    pool.forEach(function (n) {
      if (isProcessed(mode, n.id)) return;
      if (!state.selected.has(n.id)) {
        state.selected.set(n.id, { id: n.id, title: n.title || '' });
        added++;
      }
    });
    afterSelectionChange({
      type: 'all',
      total: state.selected.size,
      text: '✓ 已全选当前可见笔记（当前共 ' + state.selected.size + ' 篇）',
    });
  }

  function invertVisible(explicitIds) {
    const mode = state.settings.mode;
    const candMap = new Map();
    (state.candidates || []).forEach(function (n) { if (n && n.id) candMap.set(n.id, n); });
    visibleCandidates().forEach(function (n) { if (n && n.id && !candMap.has(n.id)) candMap.set(n.id, n); });

    const pool = Array.isArray(explicitIds)
      ? explicitIds.map(function (id) { return candMap.get(id) || { id: id, title: '' }; })
      : visibleCandidates();
    pool.forEach(function (n) {
      if (isProcessed(mode, n.id)) return;
      if (state.selected.has(n.id)) state.selected.delete(n.id);
      else state.selected.set(n.id, { id: n.id, title: n.title || '' });
    });
    state.anchorId = null;
    afterSelectionChange({
      type: 'invert',
      total: state.selected.size,
      text: '已反选可见笔记（当前共 ' + state.selected.size + ' 篇）',
    });
  }

  function clearSelection() {
    state.selected.clear();
    state.anchorId = null;
    afterSelectionChange({
      type: 'clear',
      total: 0,
      text: '已清空勾选',
    });
  }

  /* ============================ 页面卡片勾选框 ============================ */

  let pageStyleEl = null;
  let pageTimer = null;

  function ensurePageStyle() {
    if (pageStyleEl && pageStyleEl.isConnected) return;
    pageStyleEl = document.createElement('style');
    pageStyleEl.id = 'rn-page-style';
    pageStyleEl.textContent = STYLE;
    (document.head || document.documentElement).appendChild(pageStyleEl);
  }

  function cardIdOf(el) {
    if (!el) return '';
    let href = '';
    if (el.tagName === 'A' && el.getAttribute('href')) {
      href = el.getAttribute('href');
    }
    if (!href && el.querySelector) {
      const a = el.querySelector('a[href*="/explore/"], a.cover[href], a[href*="/discovery/item/"]');
      if (a && a.getAttribute('href')) href = a.getAttribute('href');
    }
    if (!href && el.querySelector) {
      const anyA = el.querySelector('a[href]');
      if (anyA && anyA.getAttribute('href')) href = anyA.getAttribute('href');
    }
    return C.extractNoteId(href);
  }

  function pageCardIds() {
    const ids = [];
    const seen = new Set();
    cardNodes().forEach(function (el) {
      const n = noteFromCard(el);
      const id = (n && n.id) || cardIdOf(el);
      if (!id || seen.has(id)) return;
      seen.add(id);
      ids.push(id);
    });
    return ids;
  }

  function pageNoteFor(id) {
    const cards = cardNodes();
    for (let i = 0; i < cards.length; i++) {
      if (cardIdOf(cards[i]) !== id) continue;
      const n = noteFromCard(cards[i]);
      if (n) return n;
    }
    return null;
  }

  function ensureBadge(el) {
    let badge = el.querySelector(':scope > .rn-pick');
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'rn-pick';
      badge.setAttribute('role', 'checkbox');
      badge.setAttribute('tabindex', '0');
      el.appendChild(badge);
    }
    return badge;
  }

  function isRelevantTab() {
    const curType = getPageActualTabType();
    if (curType === 'notes') return false;
    if (curType === 'like' && state.settings.mode === 'unlike') return true;
    if (curType === 'collect' && state.settings.mode === 'uncollect') return true;
    const cur = activeTabEl();
    if (!cur) return true;
    return tabMatches(cur, C.MODES[state.settings.mode].tabLabel);
  }

  function refreshPageCards() {
    // 扩展重载后，旧脚本的定时器不能再修改新实例管理的卡片。
    if (!state.mounted || !state.els?.host?.isConnected) return;
    if (!PROFILE_RE.test(location.pathname)) return;
    ensurePageStyle();

    const tabFlag = isRelevantTab() ? '1' : '0';
    if (document.documentElement.dataset.rnTab !== tabFlag) document.documentElement.dataset.rnTab = tabFlag;

    const mode = state.settings.mode;
    const rawQuery = (state.settings.keyword || '').trim();
    const terms = C.parseKeywords(rawQuery);
    const cards = cardNodes();
    let matchedCount = 0;
    let relevantCount = 0;

    for (let i = 0; i < cards.length; i++) {
      const el = cards[i];
      const id = cardIdOf(el);
      if (!id) continue;

      const n = noteById(id) || noteFromCard(el);
      if (isOwnNote(n)) {
        // 核心安全隔离：自己的原创笔记，绝对不加勾选框！
        const oldBadge = el.querySelector(':scope > .rn-pick');
        if (oldBadge) oldBadge.remove();
        el.querySelector(':scope > .rn-filter-mask')?.remove();
        el.classList.remove('rn-card-sel', 'rn-card-done');
        continue;
      }
      relevantCount++;

      if (!el.dataset.rnPos) {
        try {
          const pos = getComputedStyle(el).position;
          if (!pos || pos === 'static' || pos === 'initial') el.style.position = 'relative';
        } catch (e) { /* 忽略 */ }
        el.dataset.rnPos = '1';
      }

      const badge = ensureBadge(el);
      if (el.dataset.rnId !== id) {
        el.dataset.rnId = id;
        el.classList.remove('rn-card-sel');
        badge.classList.remove('rn-on', 'rn-done');
      }
      if (badge.dataset.rnId !== id) badge.dataset.rnId = id;

      const sel = state.selected.has(id);
      const done = isProcessed(mode, id);
      const match = !rawQuery || C.matchKeywords(n || { id }, terms);
      if (match) matchedCount++;

      el.classList.toggle('rn-card-sel', sel && !done);
      // 搜索只管理自己的静态遮罩，不改动小红书瀑布流卡片的透明度、过渡或类名。
      const dim = state.sidepanelConnected && !match;
      const mask = el.querySelector(':scope > .rn-filter-mask');
      if (dim && !mask) {
        const overlay = document.createElement('span');
        overlay.className = 'rn-filter-mask';
        overlay.setAttribute('aria-hidden', 'true');
        el.appendChild(overlay);
      } else if (!dim && mask) {
        mask.remove();
      }
      badge.classList.toggle('rn-on', sel && !done);
      badge.classList.toggle('rn-done', done);
      const checked = sel ? 'true' : 'false';
      if (badge.getAttribute('aria-checked') !== checked) badge.setAttribute('aria-checked', checked);
      const title = done
        ? '这篇已经处理过了'
        : (sel ? '取消勾选（Shift 点击可区间多选）' : '勾选这篇（Shift 点击可区间多选）');
      if (badge.title !== title) badge.title = title;
    }

    updateFilterPill(rawQuery, matchedCount, relevantCount);
  }

  function updateFilterPill(rawQuery, matchedCount, totalCount) {
    if (!state.els || !state.els.filterPill) return;
    const pill = state.els.filterPill;
    const txt = state.els.filterPillText;
    const q = (rawQuery !== undefined ? rawQuery : (state.settings.keyword || '')).trim();

    if (!state.sidepanelConnected || !q) {
      pill.classList.remove('rn-show', 'rn-pill-stacked');
      return;
    }

    const m = matchedCount !== undefined ? matchedCount : 0;
    const t = totalCount !== undefined ? totalCount : 0;
    const isWrapVisible = state.els.wrap && !state.els.wrap.classList.contains('rn-hidden');
    pill.classList.toggle('rn-pill-stacked', isWrapVisible);

    const escQ = q.length > 12 ? q.slice(0, 12) + '…' : q;
    const label = '正在搜索「<b>' + esc(escQ) + '</b>」 · ' +
      (m === 0 ? '当前页面 0 篇匹配' : '当前页面 <b>' + m + '</b>/' + t + ' 篇匹配');
    if (txt.innerHTML !== label) txt.innerHTML = label;
    pill.classList.toggle('rn-show', true);
  }

  function clearPageCards() {
    if (pageTimer) { clearInterval(pageTimer); pageTimer = null; }
    try {
      $$('.rn-pick, .rn-filter-mask').forEach(function (b) { b.remove(); });
      cardNodes().forEach(function (el) {
        el.classList.remove('rn-card-sel', 'rn-card-dim', 'rn-card-done');
        if (el.dataset.rnPos === '1' && el.style && el.style.position === 'relative') el.style.position = '';
        delete el.dataset.rnId;
        delete el.dataset.rnPos;
      });
      if (state.els && state.els.filterPill) {
        state.els.filterPill.classList.remove('rn-show', 'rn-pill-stacked');
      }
      document.documentElement.removeAttribute('data-rn-tab');
    } catch (e) { /* 忽略 */ }
  }

  function bindPageEvents() {
    if (window.__rnPageBound) return;
    window.__rnPageBound = true;

    const stopIfBadge = function (ev) {
      if (!(ev.target && ev.target.closest && ev.target.closest('.rn-pick'))) return false;
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
      return true;
    };

    window.addEventListener('mousedown', stopIfBadge, true);

    window.addEventListener('click', function (ev) {
      if (!stopIfBadge(ev)) return;
      const badge = ev.target.closest('.rn-pick');
      const el = badge.closest('.note-item') || badge.parentElement;
      const id = badge.dataset.rnId || (el && el.dataset.rnId);
      if (!id) return;
      if (!isRelevantTab()) {
        const msg = '当前不在「' + C.MODES[state.settings.mode].tabLabel + '」列表，先切换标签页再勾选';
        log(msg, 'warn');
        showToast(msg);
        return;
      }
      if (isProcessed(state.settings.mode, id)) {
        log('这篇已经处理过了', 'warn');
        showToast('这篇笔记已经处理过了');
        return;
      }

      const note = noteFromCard(el);
      if (!note || isOwnNote(note)) {
        showToast('这是你发布的原创笔记，不支持取消收藏/点赞');
        return;
      }
      note.id = id;
      if (!noteById(id)) {
        state.candidates.push(note);
        log('已把「' + titleOf(note) + '」加入候选（页面上勾选的）', 'info');
      }

      toggleSelection(note, !!ev.shiftKey, {
        order: pageCardIds(),
        lookup: function (x) { return pageNoteFor(x) || noteById(x) || { id: x, title: '' }; },
      });
    }, true);

    const onGlobalKeydown = function (ev) {
      if (ev.isComposing || ev.defaultPrevented) return;
      // 预览弹窗会接管焦点。由设置页维护预览序号，切换焦点后仍能接着看。
      if (previewPorts.size && ev.code === 'KeyM' && ev.altKey && ev.shiftKey && !ev.ctrlKey && !ev.metaKey) {
        const target = ev.composedPath()[0];
        if (!ev.isTrusted || target?.isContentEditable || target?.matches?.('input, textarea, select')) return;
        ev.preventDefault();
        ev.stopPropagation();
        if (!ev.repeat) {
          const port = previewPorts.values().next().value;
          try { port.postMessage({ type: 'RN_PREVIEW_SHORTCUT' }); }
          catch (e) { previewPorts.delete(port); }
        }
        return;
      }
      if (isStoryDialog()) {
        if (ev.key === 'Tab') {
          const buttons = [...state.els.mOverlay.querySelectorAll('button')];
          const index = buttons.indexOf(state.els.root.activeElement);
          ev.preventDefault();
          buttons[(index + (ev.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus();
          return;
        }
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          $('#rn-page-m-close', state.els.root).click();
        }
        return;
      }
      if (stackState.open && !stackSuspended) {
        if (ev.key === 'Escape' || ev.key === 'Esc' || ev.keyCode === 27) {
          ev.preventDefault();
          ev.stopPropagation();
          closeStackView();
          return;
        }
        const focused = ev.composedPath()[0];
        if (focused?.matches?.('input, textarea, select, [contenteditable]')) return;
        if ((ev.key === ' ' || ev.key === 'Enter') &&
            (focused === stackState.els.btnSponsor || focused?.matches?.('button:focus-visible'))) return;
        const undo = (ev.metaKey || ev.ctrlKey) && (ev.key === 'z' || ev.key === 'Z');
        if (ev.altKey || ev.shiftKey || (!undo && (ev.metaKey || ev.ctrlKey))) return;
        if (handleStackShortcut(undo ? 'undo' : ev.key, ev.repeat)) {
          ev.preventDefault();
          ev.stopPropagation();
        }
        return;
      }
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const badge = ev.target && ev.target.closest ? ev.target.closest('.rn-pick') : null;
      if (!badge) return;
      ev.preventDefault();
      badge.click();
    };

    window.addEventListener('keydown', onGlobalKeydown, true);

    // 用户自主滚动浏览时，自动增量捕获新渲染的卡片并同步至侧边栏
    let scrollTimer = null;
    const onManualScroll = function () {
      if (tabTransitionLock || stackSuspended || isModalOverlayRoute()) return;
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(function () {
        if (tabTransitionLock || stackSuspended || isModalOverlayRoute()) return;
        if (syncDomCardsToCandidates()) {
          refreshPageCards();
          broadcastState();
        }
      }, 150);
    };
    window.addEventListener('scroll', onManualScroll, { capture: true, passive: true });
    window.addEventListener('wheel', onManualScroll, { capture: true, passive: true });

    // 监听 DOM 树变化（无限滚动异步插入卡片）
    try {
      let mutTimer = null;
      const observer = new MutationObserver(function (mutations) {
        if (tabTransitionLock || stackSuspended || isModalOverlayRoute()) return;
        let hasNewNodes = false;
        for (let i = 0; i < mutations.length; i++) {
          if (mutations[i].addedNodes && mutations[i].addedNodes.length > 0) {
            hasNewNodes = true;
            break;
          }
        }
        if (hasNewNodes) {
          clearTimeout(mutTimer);
          mutTimer = setTimeout(function () {
            if (tabTransitionLock || stackSuspended || isModalOverlayRoute()) return;
            if (syncDomCardsToCandidates()) {
              refreshPageCards();
              broadcastState();
            }
          }, 150);
        }
      });
      observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
    } catch (e) { /* 忽略 */ }

    // 监听小红书页面主标签点击：根据被点击的 Tab 立即同步模式，切换对应独立缓存并安全过渡
    window.addEventListener('click', function (ev) {
      const tab = ev.target && ev.target.closest && ev.target.closest('.reds-tab-item, [role="tab"], .tab-link, [class*="tab-item"]');
      if (tab) {
        const detected = detectTabFromText(tab.textContent);
        recordDiagEvent('TAB_CLICK_EVENT', {
          targetTag: ev.target.tagName,
          tabText: (tab.textContent || '').trim().replace(/\s+/g, ' '),
          detected: detected,
          currentScanned: currentScannedTabType,
          currentMode: state.settings.mode,
        });
        if (detected) {
          if (detected !== currentScannedTabType) {
            beginTabTransition(detected);
          }

          if (detected === 'like') {
            state.settings.mode = 'unlike';
            saveSettings();
          } else if (detected === 'collect') {
            state.settings.mode = 'uncollect';
            saveSettings();
          }

          // 切换到目标模式的独立缓存指针并刷新界面
          syncActiveModePointers();
          state.anchorId = null;
          clearPageCards();
          broadcastState();

          // 等待新 Tab 的卡片 DOM 渲染就绪并安全合入对应缓存
          var clickGen = tabSwitchGeneration;
          waitForCards(3000, detected).then(function (success) {
            if (tabSwitchGeneration !== clickGen || !success) return; // 已过时或新卡片未到，放弃
            if (syncDomCardsToCandidates()) broadcastState();
            refreshPageCards();
          });
        }
      }
    }, true);
  }

  /* ============================ 页面浮动条反馈 ============================ */

  let toastTimer = null;

  function showToast(text, durationMs) {
    if (!state.els || !state.els.toast) return;
    const t = state.els.toast;
    t.textContent = text;
    t.classList.add('rn-show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      t.classList.remove('rn-show');
    }, durationMs || 1200);
  }

  function updateSelectionFeedback(feedback) {
    const selCount = state.selected.size;

    if (state.els && state.els.count) {
      state.els.count.textContent = String(selCount);
      state.els.count.classList.remove('rn-bump');
      void state.els.count.offsetWidth; // 触发 reflow 产生弹性跳动动画
      state.els.count.classList.add('rn-bump');
      setTimeout(function () {
        if (state.els && state.els.count) state.els.count.classList.remove('rn-bump');
      }, 200);
    }

    if (state.els && state.els.wrap) {
      state.els.wrap.classList.toggle('rn-hidden', selCount === 0);
    }

    if (feedback && feedback.text) {
      showToast(feedback.text);
    }

    setBadge(selCount > 0 ? String(selCount) : '');
  }

  function setBadge(text) {
    try {
      quietly(chrome.runtime.sendMessage({ type: 'RN_BADGE', text: text || '', color: '#FF2E4D' }));
    } catch (e) { /* SW 可能已休眠，忽略 */ }
  }

  /* ============================ 叠卡速览模式引擎 ============================ */

  const stackState = {
    open: false,
    list: [],
    index: 0,
    autoAdvance: true,
    orderMode: 'desc', // 'desc' (倒序-最新优先), 'asc' (正序-从旧到新), 'random' (随机漫游)
    randomMode: false,
    history: [],
    working: false,
    els: null,
    filter: {
      keyword: '',
      tag: 'all',
      explicitIds: null,
    },
    sessionIds: new Set(),
    roundSeen: new Set(),
    roundRemoved: new Set(),
    roundQuote: '',
  };

  try {
    const savedOrder = localStorage.getItem('rn:stack_order_mode');
    if (savedOrder && (savedOrder === 'asc' || savedOrder === 'desc' || savedOrder === 'random')) {
      stackState.orderMode = savedOrder;
      stackState.randomMode = savedOrder === 'random';
    } else {
      const savedRandom = localStorage.getItem('rn:stack_random_mode');
      if (savedRandom === 'true') {
        stackState.orderMode = 'random';
        stackState.randomMode = true;
      }
    }
  } catch (e) {}

  /**
   * 洗牌算法（Fisher-Yates Shuffle）：生成随机乱序且绝不重复的独立序列
   */
  function shuffleList(arr) {
    if (!Array.isArray(arr) || arr.length <= 1) return (arr || []).slice();
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const temp = a[i];
      a[i] = a[j];
      a[j] = temp;
    }
    return a;
  }

  /**
   * 计算当前叠卡卡组的数据源（严格与右侧侧边栏展示的数据源对齐）
   */
  function getStackFilteredList() {
    const curMode = state.settings.mode;
    let result = [];
    // 1. 如果有侧边栏精准同步过来的当前可见 ID 列表，优先严格对齐候选池（排除已处理笔记）
    if (Array.isArray(stackState.filter.explicitIds)) {
      const candMap = new Map();
      state.candidates.forEach(function (n) { candMap.set(n.id, n); });
      result = stackState.filter.explicitIds.map(function (id) {
        return candMap.get(id);
      }).filter(Boolean).filter(function (n) {
        return !isProcessed(curMode, n.id);
      });
    } else {
      // 2. 否则按关键词 + Tag 联合过滤当前模式的 candidates（排除已处理笔记）
      let list = state.candidates.slice();
      const kw = (stackState.filter.keyword || state.settings.keyword || '').trim();
      if (kw) {
        const terms = C.parseKeywords(kw);
        list = list.filter(function (n) { return C.matchKeywords(n, terms); });
      }
      const tag = stackState.filter.tag;
      if (tag && tag !== 'all') {
        list = list.filter(function (n) {
          const info = state.aiTags && state.aiTags[n.id];
          return C.matchesAiLabel(info, tag);
        });
      }
      result = list.filter(function (n) {
        return !isProcessed(curMode, n.id);
      });
    }

    // 3. 应用排序方式：正序 (asc) 翻转为从旧到新；倒序 (desc) 保持最新优先；随机 (random) 无放回随机洗牌
    if (stackState.orderMode === 'asc') {
      return result.slice().reverse();
    }
    if (stackState.orderMode === 'random') {
      return shuffleList(result);
    }
    return result;
  }

  function setStackOrderMode(newMode) {
    if (newMode !== 'desc' && newMode !== 'asc' && newMode !== 'random') return;
    stackState.orderMode = newMode;
    stackState.randomMode = newMode === 'random';
    try {
      localStorage.setItem('rn:stack_order_mode', newMode);
      localStorage.setItem('rn:stack_random_mode', String(newMode === 'random'));
    } catch (e) {}

    if (stackState.els && stackState.els.orderBtns) {
      stackState.els.orderBtns.forEach(function (btn) {
        btn.classList.toggle('rn-active', btn.dataset.order === newMode);
      });
    }

    const reordered = getStackFilteredList();
    resetStackRound();
    stackState.list = reordered;
    stackState.history = [];
    stackState.index = 0; // 切换排序模式后，从该排序的第一张开始浏览
    renderStackCard();
    if (newMode === 'random') encounter('random');
    showToast(newMode === 'asc' ? '已切换为：按时间正序（从旧到新）' : (newMode === 'random' ? '已切换为：无重复随机洗牌回顾' : '已切换为：按时间倒序（最新优先）'));
  }

  function openStackView(opts) {
    if (!state.mounted) mount();
    applyTheme();

    // 1. 核心安全校验：若停留在「我的笔记/发布」页面，坚决拦截并引导切换 Tab
    const curTab = activeTabEl();
    if (curTab && isOwnNotesTab(curTab)) {
      const targetLabel = C.MODES[state.settings.mode].tabLabel;
      try { ensureTab(targetLabel); } catch (e) {}
      const msg = '当前在「我的笔记」页面（自己发布的原创笔记不可操作），请先在小红书页面切换至「' + targetLabel + '」列表';
      log(msg, 'warn');
      showToast(msg);
      return { ok: false, count: 0, reason: msg };
    }

    // 2. 清洗可能残留的原创笔记
    state.candidates = state.candidates.filter(function (n) { return !isOwnNote(n); });

    // 3. 在合规的「收藏」或「赞过」Tab 增量同步页面卡片（由 syncDomCardsToCandidates 保证严格按实际 Tab 归仓，绝不强行串仓兜底）
    syncDomCardsToCandidates();

    // 5. 更新过滤规则（与右侧侧边栏传入的搜索、tag与ids完全同步）
    if (opts) {
      if (typeof opts.keyword === 'string') {
        stackState.filter.keyword = opts.keyword.trim();
        state.settings.keyword = stackState.filter.keyword;
      }
      if (typeof opts.tag === 'string') {
        stackState.filter.tag = opts.tag;
      }
      if (Array.isArray(opts.ids)) {
        stackState.filter.explicitIds = opts.ids.slice();
      } else if (opts.ids === null) {
        stackState.filter.explicitIds = null;
      }
    }

    const list = getStackFilteredList();

    if (!list.length) {
      const emptyMsg = (stackState.filter.tag && stackState.filter.tag !== 'all')
        ? '未找到匹配标签「' + stackState.filter.tag + '」的笔记'
        : (stackState.filter.keyword
            ? '未找到匹配「' + stackState.filter.keyword + '」的笔记'
            : '当前模式下暂无已缓存笔记，请滚动小红书页面加载');
      log(emptyMsg, 'warn');
      showToast(emptyMsg);
      return { ok: false, count: 0, reason: emptyMsg };
    }

    recordUse();
    const resumeId = opts?.resume && reminder.paused && stackState.list[stackState.index]?.id;
    reminder.paused = null;
    if (resumeId) {
      const available = new Map(list.map(n => [n.id, n]));
      stackState.list = stackState.list.map(n => available.get(n.id)).filter(Boolean);
      stackState.index = Math.max(0, stackState.list.findIndex(n => n.id === resumeId));
    } else {
      resetStackRound();
      stackState.list = list;
      stackState.index = 0;
    }
    farewell.remaining = 3;
    const hour = new Date().getHours();
    if (!nightShown && (hour >= 23 || hour < 5)) {
      clearTimeout(nightTimer);
      nightTimer = setTimeout(() => {
        if (!stackState.roundQuote && stackState.list.length && encounter('night')) nightShown = true;
      }, 4000);
    }
    stackState.reminderDeck = !!opts?.reminderDeck;
    stackState.open = true;
    stackState.working = false;
    stackState.sessionIds.clear();

    // 展开宿主容器至全视口，保证模态框与阴影遮罩可完整呈现并捕获交互
    if (state.els && state.els.host) {
      state.els.host.style.width = '100vw';
      state.els.host.style.height = '100vh';
      state.els.host.style.pointerEvents = 'auto';
    }

    try {
      chrome.storage.local.get([KEY_AI_TAGS], function (res) {
        state.aiTags = res?.[KEY_AI_TAGS] || {};
        if (stackState.open) renderStackCard();
      });
    } catch (e) {}

    if (stackState.els && stackState.els.overlay) {
      stackState.els.overlay.classList.add('rn-open');
      stackState.els.overlay.setAttribute('tabindex', '-1');
      try { stackState.els.overlay.focus(); } catch (e) {}
    }
    if (stackState.els && stackState.els.orderBtns) {
      stackState.els.orderBtns.forEach(function (btn) {
        btn.classList.toggle('rn-active', btn.dataset.order === stackState.orderMode);
      });
    }
    try { window.focus(); } catch (e) {}
    renderStackCard();
    // 保持右侧侧边栏常驻，便于用户边筛选搜索边随叠卡联动浏览
    broadcastState();

    return { ok: true, count: list.length };
  }

  function closeStackView() {
    stackState.els?.overlay?.querySelector('.rn-motion-picker')?.remove();
    clearTimeout(nightTimer);
    reviewEpoch++;
    pendingStories.length = 0;
    clearTimeout(dwellTimer);
    lastDisplayed = null;
    if (currentStory?.review || currentStory?.tier === 'visit') closeStory();
    clearTimeout(farewellTimer);
    const mark = stackState.els?.summary?.querySelector('.rn-round-mark');
    if (mark) {
      globalThis.RNOolo?.stopMotion(mark);
      mark.replaceChildren();
    }
    previewFade?.cancel();
    if (stackSuspended) {
      resumeStackView();
    }
    if (stackState.open && state.settings.mode === 'uncollect' && !stackState.roundQuote &&
        stackState.list.length && (stackState.roundSeen.size > 1 || stackState.roundRemoved.size) &&
        getPageActualTabType() === 'collect' && onMyProfile()) {
      reminder.paused = { at: Date.now(), generation: tabSwitchGeneration, path: location.pathname };
    }
    const processed = stackState.sessionIds.size;
    stackState.open = false;
    stackState.working = false;
    stackState.sessionIds.clear();
    suspendedProgress = { index: -1, noteId: null };
    if (stackState.els && stackState.els.overlay) {
      stackState.els.overlay.classList.remove('rn-open');
      stackState.els.overlay.querySelectorAll('.rn-farewell').forEach(layer => layer.remove());
    }
    // 恢复宿主容器为零尺寸，彻底避免阻挡页面底层交互
    if (state.els && state.els.host) {
      state.els.host.style.width = '0';
      state.els.host.style.height = '0';
      state.els.host.style.pointerEvents = 'none';
    }
    refreshPageCards();
    if (processed >= 3) {
      log('🎉 叠卡清理完成（共 ' + processed + ' 篇）！', 'ok', {
        isSponsor: true,
      });
    }
    broadcastState();
  }

  function syncStackListToFilter(filterPatch) {
    if (!stackState.open) return;

    const previousTag = stackState.filter.tag;
    const previousKeyword = stackState.filter.keyword;
    if (filterPatch) {
      stackState.reminderDeck = false;
      if (typeof filterPatch.keyword === 'string') {
        stackState.filter.keyword = filterPatch.keyword.trim();
        state.settings.keyword = stackState.filter.keyword;
      }
      if (typeof filterPatch.tag === 'string') {
        stackState.filter.tag = filterPatch.tag;
      }
      if (Array.isArray(filterPatch.ids)) {
        stackState.filter.explicitIds = filterPatch.ids.slice();
      } else if (filterPatch.ids === null) {
        stackState.filter.explicitIds = null;
      }
    }

    const currentNote = stackState.list[stackState.index];
    const filtered = getStackFilteredList();
    // 侧栏会重复同步同一组 ID，不应打乱随机队列或跳过回顾卡。
    const byId = new Map(filtered.map(note => [note.id, note]));
    if (previousTag === stackState.filter.tag && previousKeyword === stackState.filter.keyword &&
        filtered.length === stackState.list.length && stackState.list.every(note => byId.has(note.id))) {
      stackState.list = stackState.list.map(note => byId.get(note.id));
      renderStackCard();
      return;
    }
    resetStackRound();
    stackState.list = filtered;

    if (filtered.length === 0) {
      stackState.index = 0;
      renderStackCard();
      return;
    }

    // 若当前正在查看的卡片依然在筛选列表中，保持在此卡片
    let targetIdx = 0;
    if (currentNote && currentNote.id) {
      for (let i = 0; i < filtered.length; i++) {
        if (filtered[i].id === currentNote.id) { targetIdx = i; break; }
      }
    }
    stackState.index = targetIdx;
    renderStackCard();
  }

  function getNoteStatus(note, targetMode) {
    if (!note || !note.id) return { active: false, processed: true, liked: false, collected: false };

    const mode = targetMode || (state && state.settings && state.settings.mode) || 'uncollect';
    const isProc = isProcessed(mode, note.id);

    if (mode === 'unlike') {
      let active;
      if (typeof note._liked === 'boolean') {
        active = note._liked;
      } else {
        active = !isProc;
      }
      return {
        mode: 'unlike',
        active: active,
        processed: isProc || !active,
        liked: active,
        collected: false,
      };
    } else {
      let active;
      if (typeof note._collected === 'boolean') {
        active = note._collected;
      } else {
        active = !isProc;
      }
      return {
        mode: 'uncollect',
        active: active,
        processed: isProc || !active,
        collected: active,
        liked: false,
      };
    }
  }

  // A note counts when it first appears in the active deck, regardless of the decision.
  const encounters = {
    keep: ['nod', '嗯，我也舍不得。'],
    fast: ['rush', '等等，我的眼睛！'],
    linger: ['peek', '我也想看看。'],
    back: ['rewind', '刚才那一篇？'],
    undo: ['return', '接住了！'],
    night: ['sleep', '再看一篇就睡？'],
    random: ['stir', '下一站，去哪儿？'],
    all: ['nod', '每一篇，都还喜欢。']
  };
  let nightTimer, dwellTimer, reviewEpoch = 0, lastDisplayed = null, quietUntil = 0, nightShown = false;
  let backwards = 0, forwardTimes = [];
  const kept = new Set();
  const pendingStories = [];

  function encounter(key, preview = false) {
    const item = encounters[key];
    if (!item || !stackState.open || stackSuspended) return false;
    if (!preview && (state.stats.risk || currentStory || Date.now() < quietUntil || state.running || stackState.working ||
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)) return false;
    if (!preview) quietUntil = Date.now() + 8000;
    showPageMilestoneModal({ tier: 'visit', motion: item[0], title: item[1], desc: item[1], key }, 0);
    return true;
  }

  function noteDisplayed(id) {
    if (!stackState.open || stackSuspended || lastDisplayed === id) return;
    lastDisplayed = id;
    clearTimeout(dwellTimer);
    dwellTimer = setTimeout(() => {
      if (lastDisplayed === id && !document.hidden && !stackState.roundQuote) encounter('linger');
    }, 12000);
    const epoch = reviewEpoch;
    Promise.resolve(chrome.runtime.sendMessage({ type: 'RN_RECORD_REVIEW', id })).then(result => {
      if (!result?.total) return;
      state.reviewTotal = Math.max(state.reviewTotal || 0, result.total);
      if (stackState.roundQuote && stackState.els) {
        stackState.els.summary.querySelector('.rn-review-total').textContent = '累计回顾 ' + result.total + ' 篇';
      }
      if (!result.fresh || !stackState.open || epoch !== reviewEpoch) return;
      const story = C.REVIEW_MILESTONES.find(m => m.count === result.total);
      if (story) {
        clearTimeout(farewellTimer);
        log('乌龙 · ' + story.title + ' · 累计回顾 ' + result.total + ' 篇笔记', 'ok');
        if (currentStory && currentStory.tier !== 'visit') pendingStories.push(story);
        else showPageMilestoneModal(story, story.count);
      }
    }).catch(() => {});
  }

  function keepCurrentCard() {
    backwards = 0;
    const id = stackState.list[stackState.index]?.id;
    if (kept.has(id)) return;
    kept.add(id);
    const now = Date.now();
    forwardTimes = forwardTimes.filter(time => now - time < 2000);
    forwardTimes.push(now);
    if (kept.size % 10 === 0 && stackState.index < stackState.list.length - 1) {
      if (currentStory?.tier === 'visit') closeStory();
      quietUntil = 0;
      encounter('keep');
    }
    else if (forwardTimes.length >= 3 && encounter('fast')) forwardTimes = [];
  }

  const roundMotions = ['album', 'glasses', 'scope', 'cinema'];
  function playRoundMotion(mark, index) {
    mark.dataset.index = index;
    globalThis.RNOolo?.perform(mark, roundMotions[index]);
  }

  function resetStackRound() {
    if (currentStory?.tier === 'visit') closeStory();
    kept.clear();
    backwards = 0;
    forwardTimes = [];
    lastDisplayed = null;
    clearTimeout(dwellTimer);
    stackState.roundSeen.clear();
    stackState.roundRemoved.clear();
    stackState.roundQuote = '';
    stackState.history = [];
  }

  function finishStackRound() {
    // 筛选后可能从列表中途开始，优先补看还没浏览的笔记。
    const unseen = stackState.list.findIndex(note => !stackState.roundSeen.has(note.id));
    if (unseen >= 0) {
      stackState.index = unseen;
      return;
    }
    clearTimeout(dwellTimer);
    const allKept = !stackState.roundRemoved.size;
    stackState.roundQuote = allKept ? '看来以前的我，眼光不错。' : C.getEmotionQuote('roundEnd');
    if (currentStory?.tier === 'visit') closeStory();
    stackState.els.overlay.focus();
  }

  function startNextStackRound() {
    if (!stackState.roundQuote || state.running || stackState.working) return;
    resetStackRound();
    if (stackState.randomMode) stackState.list = shuffleList(stackState.list);
    stackState.index = 0;
    renderStackCard();
    stackState.els.overlay.focus();
  }

  function renderStackCard() {
    previewFade?.cancel();
    if (!stackState.els) return;
    const total = stackState.list.length;
    const { btnSponsor, sponsorCode } = stackState.els;
    const completed = total === 0 && stackState.sessionIds.size > 0;
    const { cardMain, btnUndo } = stackState.els;
    cardMain.classList.toggle('rn-stack-empty', total === 0);
    const { summary, deck, actions, counter } = stackState.els;
    const reviewing = !!stackState.roundQuote && total > 0;
    if (!reviewing && !summary.hidden) {
      const mark = summary.querySelector('.rn-round-mark');
      globalThis.RNOolo?.stopMotion(mark);
      mark.replaceChildren();
    }
    summary.hidden = !reviewing;
    deck.hidden = reviewing;
    actions.hidden = reviewing || total === 0;
    const latest = C.findUndoTarget(state.history, state.settings.mode);
    const target = latest?.type === 'single' ? latest : null;
    btnUndo.disabled = !target || state.running || stackState.working;
    btnUndo.title = target ? '撤销：' + (target.title || '上次操作') : '暂无可撤销的单篇操作';
    btnSponsor.hidden = !completed;
    if (!completed) sponsorCode.hidden = true;

    if (reviewing) {
      const mark = summary.querySelector('.rn-round-mark');
      if (!mark.firstElementChild) {
        playRoundMotion(mark, 0);
        if (!stackState.roundRemoved.size) summary.classList.add('rn-all-kept');
        else summary.classList.remove('rn-all-kept');
      }
      const removed = stackState.roundRemoved.size;
      summary.querySelector('h2').textContent = removed ? '又认识了一次过去的自己。' : '每一篇，都还喜欢。';
      const viewed = stackState.roundSeen.size;
      const verb = state.settings.mode === 'unlike' ? '取消点赞' : '取消收藏';
      counter.textContent = '';
      counter.removeAttribute('title');
      stackState.els.roundCount.textContent = '浏览了 ' + viewed + ' 篇笔记';
      stackState.els.roundStats.textContent = '保留 ' + (viewed - removed) + ' 篇 · ' + verb + ' ' + removed + ' 篇';
      stackState.els.roundMessage.textContent = stackState.roundQuote;
      const totalLabel = summary.querySelector('.rn-review-total');
      totalLabel.textContent = state.reviewTotal ? '累计回顾 ' + state.reviewTotal + ' 篇' : '';
      return;
    }

    // 当筛选结果为空时的提示卡片，保持叠卡不崩溃并明确指示原因
    if (total === 0) {
      stackState.els.counter.removeAttribute('title');
      stackState.els.counter.textContent = completed ? '' : '0 / 0 篇';
      stackState.els.img.removeAttribute('src');
      stackState.els.img.style.display = 'none';
      if (completed && globalThis.RNOolo) {
        const empty = stackState.els.empty;
        if (!empty.querySelector('.rn-motion')) globalThis.RNOolo.perform(empty, 'sendoff');
      } else {
        stackState.els.empty.textContent = completed ? '✓' : '—';
      }
      stackState.els.empty.style.display = sponsorCode.hidden ? 'block' : 'none';
      stackState.els.status.hidden = true;
      if (stackState.els.coverBox) stackState.els.coverBox.removeAttribute('title');
      stackState.els.title.removeAttribute('title');

      let hintReason = '';
      if (stackState.filter && stackState.filter.tag && stackState.filter.tag !== 'all') {
        hintReason = '标签「' + stackState.filter.tag + '」';
      }
      if (stackState.filter && stackState.filter.keyword) {
        hintReason += (hintReason ? ' + ' : '') + '搜索「' + stackState.filter.keyword + '」';
      }

      if (completed) {
        stackState.els.title.textContent = stackState.roundRemoved.size && stackState.roundRemoved.size === stackState.roundSeen.size
          ? '给下一次心动留点位置。' : '本轮整理完成';
        stackState.els.author.textContent = sponsorCode.hidden
          ? (state.settings.mode === 'unlike' ? '已取消点赞 ' : '已取消收藏 ') + stackState.sessionIds.size + ' 篇'
          : '微信扫一扫，感谢你的支持';
        btnSponsor.textContent = sponsorCode.hidden ? '请作者喝杯乌龙茶' : '收起赞赏码';
        btnSponsor.setAttribute('aria-expanded', String(!sponsorCode.hidden));
      } else {
        stackState.els.title.textContent = hintReason
          ? '当前' + hintReason + '下笔记已全部处理完成'
          : '当前模式下已无待处理笔记';
        stackState.els.author.textContent = '可在侧栏切换标签或修改搜索词';
      }
      stackState.els.id.textContent = '';
      stackState.els.btnPrev.disabled = true;
      stackState.els.btnNext.disabled = true;
      const actionBtn = stackState.els.btnAction || stackState.els.btnCollect || stackState.els.btnLike;
      if (actionBtn) actionBtn.disabled = true;
      stackState.els.layer1.hidden = true;
      stackState.els.layer2.hidden = true;

      return;
    }

    if (stackState.index < 0) stackState.index = 0;
    if (stackState.index >= total) stackState.index = total - 1;

    const idx = stackState.index;
    const note = stackState.list[idx];

    stackState.roundSeen.add(note.id);
    noteDisplayed(note.id);

    // 更新序号指示（带上当前筛选的 Tag 或搜索词）
    let filterHint = '';
    if (stackState.filter && stackState.filter.tag && stackState.filter.tag !== 'all') {
      filterHint = ' · ' + stackState.filter.tag;
    } else if (stackState.filter && stackState.filter.keyword) {
      filterHint = ' · "' + stackState.filter.keyword + '"';
    }

    stackState.els.counter.textContent = (idx + 1) + ' / ' + total + ' 篇' + filterHint;
    stackState.els.counter.title = stackState.els.counter.textContent +
      (localBuild ? ' · 双击预览离场动画 · Alt/Option 单击选择全部动画' : '');
    cardMain.style.setProperty('--position', ((idx + 1) / total * 100) + '%');

    // 筛选后仍是同一张封面时保留已加载的图片。
    if (note.cover) {
      if (stackState.els.img.getAttribute('src') !== note.cover) {
        stackState.els.img.src = note.cover;
      }
      stackState.els.img.style.display = 'block';
      stackState.els.empty.style.display = 'none';
    } else {
      stackState.els.img.removeAttribute('src');
      stackState.els.img.style.display = 'none';
      stackState.els.empty.textContent = '🎴';
      stackState.els.empty.style.display = 'block';
    }

    // 更新封面与标题的即时预览提示
    const token = note.xsecToken || (state.xsecTokens && state.xsecTokens[note.id]) || '';
    const noteUrl = C.buildNoteUrl(note.url || note.id, token);
    const previewTip = noteUrl ? '点击直接预览原生笔记（按住 Cmd/Ctrl 在新标签页打开）' : '';

    if (stackState.els.coverBox) {
      if (previewTip) {
        stackState.els.coverBox.title = previewTip;
      } else {
        stackState.els.coverBox.removeAttribute('title');
      }
    }

    // 更新文本信息
    stackState.els.title.textContent = note.title || '未命名笔记';
    if (previewTip) {
      stackState.els.title.title = previewTip;
    } else {
      stackState.els.title.removeAttribute('title');
    }
    stackState.els.author.textContent = note.author ? ('@' + note.author) : '';
    const aiTag = state.aiTags && state.aiTags[note.id];
    stackState.els.id.textContent = C.normalizeAiLabel(aiTag?.label) || '';

    // 状态判定与单模式专属展示
    const curMode = state.settings.mode;
    const st = getNoteStatus(note, curMode);

    stackState.els.status.hidden = !noteUrl;

    const atEnd = idx === total - 1;
    stackState.els.btnPrev.disabled = idx <= 0 && !stackState.history.length;
    stackState.els.btnNext.disabled = stackState.working;
    stackState.els.btnNext.textContent = atEnd ? '完成回顾 →' : (stackState.randomMode ? '随机下一篇 →' : '下一篇 →');
    stackState.els.btnNext.title = atEnd ? '查看本轮回顾（→）' : '下一篇（→）';

    const action = stackState.els.btnAction;
    const label = curMode === 'unlike' ? '取消点赞' : '取消收藏';
    const done = st.processed || !st.active;
    action.disabled = stackState.working || state.running || done;
    action.title = label + '（空格 / 回车 / ↓）';
    action.setAttribute('aria-label', (done ? '已' : '') + label);
    action.innerHTML = done ? '已' + label : label + '<kbd class="rn-stack-kbd">Space</kbd>';

    // 背层只表示后续张数，避免额外加载两张封面。
    stackState.els.layer1.hidden = total < 2 || (!stackState.randomMode && idx + 1 >= total);
    stackState.els.layer2.hidden = total < 3 || (!stackState.randomMode && idx + 2 >= total);
  }

  function nextStackCard(direction) {
    if (stackState.animating || stackState.working || !stackState.list.length) return;
    if (stackState.roundQuote) return startNextStackRound();
    keepCurrentCard();
    if (stackState.index === stackState.list.length - 1) {
      finishStackRound();
      renderStackCard();
      return;
    }

    stackState.animating = true;
    const cardMain = stackState.els.cardMain;
    const deck = stackState.els.deck || cardMain.parentElement;

    // 1. 克隆当前卡片作为飞离幽灵层，保证上一张卡片自然向左飞走
    const ghost = cardMain.cloneNode(true);
    ghost.removeAttribute('id');
    const childIds = ghost.querySelectorAll('[id]');
    for (let i = 0; i < childIds.length; i++) childIds[i].removeAttribute('id');
    ghost.classList.add('rn-card-ghost');
    deck.appendChild(ghost);

    // 记录历史供 prevStackCard 回溯（以 note.id 记录，避免删除卡片后索引偏移）
    if (!stackState.history) stackState.history = [];
    const currentNote = stackState.list[stackState.index];
    if (currentNote && currentNote.id) {
      stackState.history.push(currentNote.id);
      if (stackState.history.length > 100) stackState.history.shift();
    }

    stackState.index++;
    renderStackCard();

    // 3. 让克隆的旧卡片朝左侧平滑甩出并渐隐
    void ghost.offsetWidth; // 触发 reflow 确保起始帧就绪
    ghost.classList.add('rn-ghost-fly-out');

    setTimeout(function () {
      if (ghost && ghost.parentNode) ghost.parentNode.removeChild(ghost);
      stackState.animating = false;
    }, 280);
  }

  function prevStackCard() {
    if (stackState.animating || stackState.roundQuote || stackState.working) return;
    const total = stackState.list.length;
    if (total === 0) return;

    let targetIdx = -1;
    while (stackState.history && stackState.history.length > 0) {
      const prevId = stackState.history.pop();
      const found = stackState.list.findIndex(function (n) { return n.id === prevId; });
      if (found !== -1 && found !== stackState.index) {
        targetIdx = found;
        break;
      }
    }
    if (targetIdx === -1 && stackState.index > 0) {
      targetIdx = stackState.index - 1;
    }

    if (targetIdx === -1 || targetIdx === stackState.index) {
      showToast('已是第一张笔记');
      return;
    }

    stackState.animating = true;
    const cardMain = stackState.els.cardMain;

    // 1. 将主卡片先无过渡定位在左侧屏幕外
    cardMain.classList.remove('rn-enter-active');
    cardMain.classList.add('rn-entering-from-left');

    // 2. 渲染上一篇卡片的内容
    stackState.index = targetIdx;
    if (++backwards === 2) { encounter('back'); backwards = 0; }
    forwardTimes = [];
    renderStackCard();

    // 3. 强制重绘，锁定左侧起始帧
    void cardMain.offsetWidth;

    // 4. 下一帧加上过渡类，从左侧平滑滑入中央归位
    requestAnimationFrame(function () {
      cardMain.classList.remove('rn-entering-from-left');
      cardMain.classList.add('rn-enter-active');
    });

    setTimeout(function () {
      cardMain.classList.remove('rn-enter-active');
      stackState.animating = false;
    }, 320);
  }


  let farewellTimer;
  function previewSequence(effect = 'all') {
    clearTimeout(farewellTimer);
    const effects = effect === 'all' ? farewellEffects.slice() : [effect];
    const current = stackState.list[stackState.index];
    function next() {
      const result = previewFarewell(effects.shift());
      if (!result.ok) showToast(result.reason);
      else if (effects.length) {
        farewellTimer = setTimeout(() => {
          if (stackState.open && stackState.list[stackState.index] === current) next();
        }, 1250);
      }
      return result;
    }
    return next();
  }
  // DevTools can also use the extension's isolated content-script context.
  if (localBuild) globalThis.previewFarewell = previewSequence;
  function toggleMotionPicker() {
    const overlay = stackState.els.overlay;
    const existing = overlay.querySelector('.rn-motion-picker');
    if (existing) { existing.remove(); return; }
    const picker = document.createElement('select');
    picker.className = 'rn-motion-picker';
    picker.setAttribute('aria-label', '预览乌龙动画');
    picker.add(new Option('选择动画 · 仅预览', ''));
    for (const [prefix, name, list] of [
      ['review-', '回顾', C.REVIEW_MILESTONES], ['clean-', '整理', C.MILESTONES]
    ]) {
      for (const m of list) picker.add(new Option(name + ' · ' + m.count + ' 篇 · ' + m.title, prefix + m.count));
    }
    const names = ['连续保留', '快速翻阅', '长时间停留', '连续返回', '撤销', '深夜', '随机', '全部保留'];
    Object.keys(encounters).forEach((key, i) => picker.add(new Option('偶遇 · ' + names[i], key)));
    farewellEffects.forEach((key, i) => picker.add(new Option('离场 · ' + ['纸飞机', '落叶', '光点', '旧照片'][i], key)));
    picker.add(new Option('关闭预览入口', 'close'));
    picker.onchange = () => {
      if (picker.value === 'close') { picker.remove(); overlay.focus(); return; }
      if (!picker.value) return;
      const result = previewOolo(picker.value);
      if (result.reason) showToast(result.reason);
      picker.selectedIndex = 0;
      overlay.focus();
    };
    overlay.appendChild(picker);
    picker.focus();
  }

  const reminderScenes = ['reminder-first', 'reminder-return', 'reminder-ten', 'reminder-resume'];
  function previewOolo(scene) {
    if (!localBuild) return { ok: false, reason: '仅本地开发版支持' };
    if (scene == null) return { ok: true, scenes: [
      ...C.REVIEW_MILESTONES.map(m => 'review-' + m.count),
      ...C.MILESTONES.map(m => 'clean-' + m.count),
      ...Object.keys(encounters), ...farewellEffects, ...reminderScenes
    ] };
    if (reminderScenes.includes(scene)) {
      if (feedPage()) {
        if (!myProfilePath()) return { ok: false, reason: '请先登录小红书' };
        if (scene === 'reminder-ten' || scene === 'reminder-resume') return { ok: false, reason: '请在自己的收藏页预览叠卡' };
      } else if (!state.mounted || !onMyProfile() || isModalOverlayRoute()) {
        return { ok: false, reason: '请打开首页、搜索结果或自己的个人主页' };
      }
      if (stackState.open || state.running || currentStory) return { ok: false, reason: '请先关闭叠卡或弹窗并等待操作结束' };
      hideReminder();
      if (!showReminder(scene.slice('reminder-'.length), true)) {
        return { ok: false, reason: '收藏提醒未能显示，请刷新当前小红书页面后重试' };
      }
      return { ok: true };
    }
    const story = C.REVIEW_MILESTONES.find(m => scene === 'review-' + m.count) ||
      C.MILESTONES.find(m => scene === 'clean-' + m.count);
    if (story) {
      showPageMilestoneModal(story, story.count);
      return { ok: true };
    }
    if (!stackState.open || stackState.working || state.running) return { ok: false, reason: '请先打开叠卡并等待操作结束' };
    closeStory();
    if (farewellEffects.includes(scene)) return previewSequence(scene);
    if (Object.hasOwn(encounters, scene)) return { ok: encounter(scene, true) };
    return { ok: false, reason: '请运行 previewOolo() 查看可用场景' };
  }
  if (localBuild) globalThis.previewOolo = previewOolo;

  const farewellEffects = ['plane', 'leaves', 'lights', 'photo'];
  // Opening a deck resets the first guarantee. Keep a deferred effect and the
  // last visible one across deck changes on this page, including after undo.
  const farewell = { remaining: 3, last: null, pending: null };

  function chooseFarewell(milestone) {
    let effect = farewell.pending;
    if (!effect) {
      farewell.remaining--;
      if (farewell.remaining > 0 && Math.random() >= .25) return null;
      const choices = farewellEffects.filter(name => name !== farewell.last);
      effect = choices[Math.floor(Math.random() * choices.length)];
    }
    if (milestone || isStoryDialog() || currentStory?.review) {
      farewell.pending = effect;
      return null;
    }
    farewell.pending = null;
    farewell.remaining = 6;
    farewell.last = effect;
    return effect;
  }

  let previewFade;
  function previewFarewell(effect) {
    if (!farewellEffects.includes(effect)) return { ok: false, reason: '可选动效：' + farewellEffects.join('、') };
    if (!stackState.open || stackSuspended || !stackState.list.length || stackState.roundQuote) {
      return { ok: false, reason: '请先打开叠卡浏览，停在任意一篇笔记上' };
    }
    if (stackState.working || stackState.animating || state.running) {
      return { ok: false, reason: '请等待当前操作完成' };
    }
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return { ok: false, reason: '系统已开启减少动态效果，叠卡动画已关闭' };
    }
    const { cardMain, deck, overlay } = stackState.els;
    overlay.querySelectorAll('.rn-farewell').forEach(layer => layer.remove());
    previewFade?.cancel();
    // Fade the original back in without advancing the deck or submitting a write.
    playFarewell(copyFarewellCard(cardMain), deck, overlay, effect);
    previewFade = cardMain.animate([{ opacity: 0 }, { opacity: 0, offset: .72 }, { opacity: 1 }], 810);
    return { ok: true, effect };
  }

  function copyFarewellCard(card) {
    const ghost = card.cloneNode(true);
    ghost.removeAttribute('id');
    ghost.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
    return ghost;
  }

  function playFarewell(ghost, deck, overlay, forcedEffect, removal) {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    ghost.inert = true;
    ghost.setAttribute('aria-hidden', 'true');
    ghost.classList.remove('rn-enter-active', 'rn-entering-from-left');
    const eligible = removal?.mode === 'uncollect' && ghost.animate;
    const effect = forcedEffect || (eligible ? chooseFarewell(removal.milestone) : null);
    if (!effect || !ghost.animate) {
      ghost.classList.add('rn-card-ghost');
      deck.appendChild(ghost);
      void ghost.offsetWidth;
      ghost.classList.add('rn-ghost-fly-out');
      setTimeout(() => ghost.remove(), 280);
      return;
    }

    // Freeze the old deck bounds before the summary or empty state changes layout.
    const rect = deck.getBoundingClientRect();
    const layer = document.createElement('div');
    layer.className = 'rn-farewell';
    layer.dataset.effect = effect;
    layer.inert = true;
    layer.setAttribute('aria-hidden', 'true');
    const stage = document.createElement('div');
    Object.assign(stage.style, { position: 'absolute', left: rect.left + 'px',
      top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px' });
    layer.appendChild(stage);
    stage.appendChild(ghost);
    overlay.appendChild(layer);
    setTimeout(() => layer.remove(), 850);
    const play = (node, frames, duration, delay = 0) => node.animate(frames,
      { duration, delay, fill: 'both', easing: 'cubic-bezier(.22,.65,.45,1)' });
    if (effect === 'photo') {
      ghost.style.border = '8px solid #fffaf0';
      play(ghost, [
        { transform: 'perspective(700px) rotate(0deg)' },
        { transform: 'perspective(700px) translate(8%,-5%) rotate(8deg) rotateY(-18deg)', offset: .28 },
        { transform: 'perspective(700px) translate(-45%,3%) rotate(-13deg) rotateY(25deg)', opacity: .9, offset: .65 },
        { transform: 'perspective(700px) translate(-135%,-32%) rotate(-32deg) rotateY(-38deg)', opacity: 0 }
      ], 640);
      return;
    }
    if (effect === 'plane') {
      play(ghost, [
        { clipPath: 'polygon(0 0,100% 0,100% 100%,0 100%)', transform: 'scale(1)' },
        { clipPath: 'polygon(0 28%,100% 0,52% 100%,38% 56%)', transform: 'scale(.48) rotate(8deg)', opacity: 1, offset: .68 },
        { clipPath: 'polygon(0 28%,100% 0,52% 100%,38% 56%)', transform: 'scale(.29)', opacity: 0 }
      ], 310);
      const plane = document.createElement('div');
      plane.className = 'rn-paper-plane';
      plane.innerHTML = '<svg viewBox="0 0 100 100"><path fill="#fffdf5" d="M0 28 100 0 52 100 38 56Z"/><path fill="#98acc1" d="M38 56 100 0 33 79Z"/><path fill="#d1deea" d="M100 0 33 79 52 100Z"/><path fill="#536986" d="M33 79 40 67 44 71Z"/></svg>';
      stage.appendChild(plane);
      play(plane, [
        { transform: 'scale(1.3)', opacity: 0 },
        { transform: 'translate(0,8%) rotate(12deg)', opacity: 1, offset: .2 },
        { transform: 'translate(85%,-20%) rotate(24deg)', opacity: 1, offset: .56 },
        { transform: 'translate(270%,-230%) rotate(-14deg) scale(.35)', opacity: 0 }
      ], 580, 135);
      return;
    }
    const leaf = effect === 'leaves';
    play(ghost, [{ opacity: 1 }, { transform: 'scale(.84) rotate(-4deg)', opacity: 0 }], 265);
    const colors = leaf ? ['#d78838', '#e8b958', '#849f62'] : ['#ffe7a0', '#fff9ef', '#ffb963'];
    const count = leaf ? 7 : 28;
    for (let i = 0; i < count; i++) {
      const bit = document.createElement('i');
      const angle = i * 2.4;
      const x = Math.cos(angle), y = Math.sin(angle);
      const size = leaf ? 17 + i % 4 * 4 : 4 + i % 5;
      Object.assign(bit.style, { left: (48 + 31 * x) + '%', top: (42 + 28 * y) + '%',
        width: size + 'px', height: (leaf ? size * .58 : size) + 'px',
        background: colors[i % 3], color: colors[i % 3] });
      stage.appendChild(bit);
      play(bit, [
        { transform: 'scale(0)', opacity: 0 },
        { transform: 'translate(' + x * 30 + 'px,-18px) rotate(' + i * 53 + 'deg)', opacity: 1, offset: .32 },
        { transform: 'translate(' + (leaf ? -80 + x * 64 : x * 112) + 'px,' +
          (leaf ? 125 + y * 60 : y * 120 - 42) + 'px) rotate(' + (i * 53 + 155) + 'deg) scale(.35)', opacity: 0 }
      ], leaf ? 660 : 500, 35 + i % 6 * 20);
    }
  }

  /** 处理叠卡中笔记已被取消/处理后的平滑飞离与列表剔除 */
  function handleCardProcessedFlyOut(processedNoteId, removal) {
    if (!stackState.open) return;
    const cardMain = stackState.els && stackState.els.cardMain;
    const deck = stackState.els && (stackState.els.deck || (cardMain && cardMain.parentElement));

    // 幽灵卡片平滑向左甩出动画
    if (cardMain && deck) {
      const ghost = copyFarewellCard(cardMain);
      try {
        playFarewell(ghost, deck, stackState.els.overlay, null, removal);
      } catch (error) {
        ghost.remove();
        console.warn('叠卡离场动画未能播放', error);
      }
    }

    // 从叠卡列表彻底剔除已处理的笔记，确保不论在列表还是叠卡都不再出现
    stackState.list = stackState.list.filter(function (n) { return n.id !== processedNoteId; });

    // 从历史记录中剔除已处理笔记，确保「上一个」绝不回溯到已处理的笔记
    if (stackState.history) {
      stackState.history = stackState.history.filter(function (histId) { return histId !== processedNoteId; });
    }

    kept.clear();
    backwards = 0;
    forwardTimes = [];
    clearTimeout(dwellTimer);
    stackState.roundRemoved.add(processedNoteId);
    stackState.roundSeen.add(processedNoteId);
    const newTotal = stackState.list.length;
    if (!newTotal) {
      stackState.index = 0;
    } else if (stackState.index >= newTotal) {
      stackState.index = newTotal - 1;
      finishStackRound();
    }

    renderStackCard();
  }

  async function toggleStackAction(type) {
    if (stackState.roundQuote || stackState.working || state.running) return;
    if (currentStory?.tier === 'visit') closeStory();
    const note = stackState.list[stackState.index];
    if (!note || !note.id) return;

    const actionType = (type === 'unlike' || type === 'like') ? 'like' : 'collect';
    const curMode = (actionType === 'like') ? 'unlike' : 'uncollect';
    const st = getNoteStatus(note, curMode);

    if (actionType === 'like') {
      const willUnlike = st.active;
      const mode = 'unlike';
      const phase = willUnlike ? 'do' : 'undo';

      stackState.working = true;
      renderStackCard();

      try {
        const res = await callWrite(mode, phase, note.id);
        if (C.isRiskResponse(res.payload, res.status)) {
          log('⛔ 命中风控，请暂停操作：' + C.describeError(res.payload, res.status), 'err');
          showToast('命中风控提示，请稍候再试');
          return;
        }

        if (C.isSuccess(res.payload)) {
          if (willUnlike) {
            note._liked = false;
            markProcessed('unlike', note.id);
            removeCandidate('unlike', note.id);
            state.selected.delete(note.id);
            const singleId = 'single_' + nowMs() + '_' + note.id;
            const histItem = {
              id: note.id,
              title: note.title || '',
              mode: 'unlike',
              ts: nowMs(),
              type: 'single',
              batchId: singleId,
              source: 'stack',
              note: {
                id: note.id,
                title: note.title,
                author: note.author,
                cover: note.cover,
                url: note.url,
                xsecToken: note.xsecToken,
                _liked: false,
                _collected: note._collected,
              },
            };
            pushHistory(histItem);
            log('[叠卡] 已取消点赞：' + titleOf(note), 'ok', {
              canUndo: true,
              undoType: 'single',
              noteId: note.id,
              batchId: singleId,
              title: titleOf(note),
              mode: 'unlike',
            });
            stackState.sessionIds.add(note.id);
            const previous = state.lifetimeCleaned;
            updateCount(mode, note.id);
            const milestone = settleMilestones(previous);
            if (!milestone && stackState.list.length > 1) {
              showToast('已取消点赞');
            }

            // 核心：处理过的笔记在叠卡与列表中剔除
            if (stackState.autoAdvance) {
              handleCardProcessedFlyOut(note.id, { mode, milestone });
            } else {
              renderStackCard();
            }
          } else {
            note._liked = true;
            unmarkProcessed('unlike', note.id);
            stackState.sessionIds.delete(note.id);
            log('已重新点赞：' + titleOf(note), 'ok');
            showToast('已点赞 ❤️');
          }
          broadcastState();
          updateSelectionFeedback();
          refreshPageCards();
        } else {
          const errText = C.describeError(res.payload, res.status);
          log('操作失败：' + errText, 'err');
          showToast('失败：' + errText);
        }
      } catch (e) {
        log('操作出错：' + ((e && e.message) || e), 'err');
        showToast('操作出错');
      } finally {
        stackState.working = false;
        renderStackCard();
      }
    } else if (actionType === 'collect') {
      const willUncollect = st.active;
      const mode = 'uncollect';
      const phase = willUncollect ? 'do' : 'undo';

      stackState.working = true;
      renderStackCard();

      try {
        const res = await callWrite(mode, phase, note.id);
        if (C.isRiskResponse(res.payload, res.status)) {
          log('⛔ 命中风控，请暂停操作：' + C.describeError(res.payload, res.status), 'err');
          showToast('命中风控提示，请稍候再试');
          return;
        }

        if (C.isSuccess(res.payload)) {
          if (willUncollect) {
            note._collected = false;
            markProcessed('uncollect', note.id);
            removeCandidate('uncollect', note.id);
            state.selected.delete(note.id);
            const singleId = 'single_' + nowMs() + '_' + note.id;
            const histItem = {
              id: note.id,
              title: note.title || '',
              mode: 'uncollect',
              ts: nowMs(),
              type: 'single',
              batchId: singleId,
              source: 'stack',
              note: {
                id: note.id,
                title: note.title,
                author: note.author,
                cover: note.cover,
                url: note.url,
                xsecToken: note.xsecToken,
                _liked: note._liked,
                _collected: false,
              },
            };
            pushHistory(histItem);
            log('[叠卡] 已取消收藏：' + titleOf(note), 'ok', {
              canUndo: true,
              undoType: 'single',
              noteId: note.id,
              batchId: singleId,
              title: titleOf(note),
              mode: 'uncollect',
            });
            stackState.sessionIds.add(note.id);
            const previous = state.lifetimeCleaned;
            updateCount(mode, note.id);
            const milestone = settleMilestones(previous);
            if (!milestone && stackState.list.length > 1) {
              showToast('已取消收藏');
            }

            // 核心：处理过的笔记在叠卡与列表中剔除
            if (stackState.autoAdvance) {
              handleCardProcessedFlyOut(note.id, { mode, milestone });
            } else {
              renderStackCard();
            }
          } else {
            note._collected = true;
            unmarkProcessed('uncollect', note.id);
            stackState.sessionIds.delete(note.id);
            log('已重新收藏：' + titleOf(note), 'ok');
            showToast('已收藏 ⭐');
          }
          broadcastState();
          updateSelectionFeedback();
          refreshPageCards();
        } else {
          const errText = C.describeError(res.payload, res.status);
          log('操作失败：' + errText, 'err');
          showToast('失败：' + errText);
        }
      } catch (e) {
        log('操作出错：' + ((e && e.message) || e), 'err');
        showToast('操作出错');
      } finally {
        stackState.working = false;
        renderStackCard();
      }
    }
  }

  // 网页和侧栏共用一套按键行为，执行前再次核对当前叠卡状态。
  function handleStackShortcut(key, repeat) {
    if (!stackState.open || stackSuspended || isStoryDialog()) return false;
    const els = stackState.els;
    if (stackState.roundQuote && key !== 'undo') {
      if (key === 'ArrowRight' && !repeat) startNextStackRound();
      return ['ArrowRight', 'ArrowLeft', 'ArrowDown', ' ', 'Enter'].includes(key);
    }
    switch (key) {
      case 'ArrowLeft':
        if (!els.btnPrev.disabled) prevStackCard();
        break;
      case 'ArrowRight':
        if (!els.btnNext.disabled) nextStackCard('right');
        break;
      case ' ':
      case 'Enter':
      case 'ArrowDown':
        if (!repeat && !els.btnAction.disabled && !stackState.animating) executeStackAction(state.settings.mode);
        break;
      case 'undo':
        if (!repeat && !els.btnUndo.disabled) els.btnUndo.click();
        break;
      default:
        return false;
    }
    return true;
  }

  function executeStackAction(mode) {
    const curMode = mode || state.settings.mode;
    return toggleStackAction(curMode === 'unlike' ? 'like' : 'collect');
  }

  /* ============================ 运行引擎 ============================ */

  async function startRun() {
    if (state.running) return;
    if (!state.mounted) mount();

    const s = state.settings;
    const M = C.MODES[s.mode];
    const countAtStart = state.lifetimeCleaned;
    const currentBatchId = 'batch_' + nowMs() + '_' + Math.random().toString(36).slice(2, 7);

    try {
      await assertOwnProfile();
      await ensureTab(M.tabLabel);

      let scannedNow = false;
      if (!state.candidates.length) {
        log('正在读取「' + M.tabLabel + '」列表…');
        await waitForCards(6000, s.mode === 'unlike' ? 'like' : 'collect');
        state.candidates = await collectCandidates();
        if (!state.candidates.length) {
          log('没读到笔记卡片：如果当前停在「专辑」子页，请切到「笔记」子页再试', 'err');
          return;
        }
        log('读到 ' + state.candidates.length + ' 篇笔记', 'ok');
        refreshPageCards();
        scannedNow = true;
      }

      const queue = selectedTargets();
      if (!queue.length) {
        const tip = scannedNow
          ? '已读到 ' + state.candidates.length + ' 篇，但还没有勾选：在页面上逐条勾选（或侧边栏点「全选命中」）后再开始'
          : '还没有勾选要处理的笔记：直接在小红书页面点卡片勾选，或在侧边栏点「全选命中」';
        log(tip, 'warn');
        showToast('请先勾选笔记，再点开始');
        return;
      }

      const planned = Math.min(queue.length, s.maxPerRun);
      const lines = [
        '即将执行：' + M.verb,
        '',
        '已勾选 ' + queue.length + ' 篇，本次最多执行 ' + planned + ' 篇',
        '请求间隔 ' + s.minDelay + '–' + s.maxDelay + ' ms',
      ];
      const preview = queue.slice(0, 3).map(function (n) { return '· ' + titleOf(n); });
      if (preview.length) lines.push('', '前几条：', preview.join('\n'));
      if (s.cooldownEvery > 0) {
        lines.push('每 ' + s.cooldownEvery + ' 篇冷却 ' + Math.round(s.cooldownMs / 1000) + ' 秒');
      }
      lines.push('', '确定开始？');
      if (!window.confirm(lines.join('\n'))) {
        log('已取消本次运行', 'warn');
        return;
      }

      state.batchResult = null;
      state.running = true;
      state.stopRequested = false;
      state.stats = { ok: 0, fail: 0, risk: false, startedAt: nowMs(), total: planned, batch: true };
      broadcastState();

      let streak = 0;
      for (let i = 0; i < queue.length; i++) {
        if (state.stopRequested) { log('已手动停止', 'warn'); break; }
        const done = state.stats.ok + state.stats.fail;
        if (done >= s.maxPerRun) {
          log('已达单次上限 ' + s.maxPerRun + ' 篇，停止（避免风控）', 'warn');
          break;
        }

        const note = queue[i];
        if (isProcessed(s.mode, note.id)) continue;

        if (s.cooldownMs > 0 && C.shouldCooldown(done, s.cooldownEvery)) {
          state.stats.resting = true;
          log('已处理 ' + done + ' 篇，休息 ' + (s.cooldownMs / 1000) + ' 秒', 'info');
          const resume = await interruptibleSleep(s.cooldownMs);
          state.stats.resting = false;
          if (!resume) { log('休息期间已停止', 'warn'); break; }
          broadcastState();
        }

        if (!(await interruptibleSleep(C.delayBetween(s.minDelay, s.maxDelay)))) {
          log('已被停止', 'warn');
          break;
        }

        state.stats.index = i;
        broadcastState();

        try {
          const res = await callWrite(s.mode, 'do', note.id);

          if (C.isRiskResponse(res.payload, res.status)) {
            state.stats.risk = true;
            log('⛔ 命中风控，已立即停止：' + C.describeError(res.payload, res.status), 'err');
            log('建议：至少等 30 分钟，把间隔调到 3000–6000ms、单次降到 10–20 篇再试', 'warn');
            break;
          }

          if (C.isSuccess(res.payload)) {
            streak = 0;
            state.stats.ok++;
            updateCount(s.mode, note.id);
            markProcessed(s.mode, note.id);
            removeCandidate(s.mode, note.id);
            state.selected.delete(note.id);
            pushHistory({
              id: note.id,
              title: note.title || '',
              mode: s.mode,
              ts: nowMs(),
              type: 'batch',
              batchId: currentBatchId,
              source: 'batch',
              note: {
                id: note.id,
                title: note.title,
                author: note.author,
                cover: note.cover,
                url: note.url,
                xsecToken: note.xsecToken,
              },
            });
            log('[' + (done + 1) + '/' + planned + '] 已' + M.verb + '：' + titleOf(note), 'ok', {
              noteId: note.id,
              batchId: currentBatchId,
              mode: s.mode,
              type: 'batch',
            });
          } else {
            streak++;
            state.stats.fail++;
            log('[' + (done + 1) + '/' + planned + '] 失败：' + titleOf(note) + ' — ' + C.describeError(res.payload, res.status), 'err');
            if (streak >= 5) {
              log('连续失败 5 次，先停下排查（可能是接口字段或登录态变了，点「诊断」看看）', 'err');
              break;
            }
          }
        } catch (e) {
          streak++;
          state.stats.fail++;
          log('[' + (done + 1) + '/' + planned + '] 出错：' + titleOf(note) + ' — ' + ((e && e.message) || e), 'err');
          if (streak >= 5) {
            log('连续出错 5 次，已停止', 'err');
            break;
          }
        }

        broadcastState();
        updateSelectionFeedback();
        refreshPageCards();
      }
    } catch (e) {
      log('中断：' + ((e && e.message) || e), 'err');
    } finally {
      const wasRunning = state.running;
      if (wasRunning && state.stats.batch) {
        const { ok, fail, risk, total } = state.stats;
        const remaining = Math.max(0, total - ok - fail);
        const status = risk ? '触发风控，已停止' : state.stopRequested && remaining ? '已手动停止'
          : remaining ? '清理已中断' : fail ? '清理结束，有操作失败' : '本次清理完成';
        state.batchResult = {
          id: currentBatchId, mode: s.mode, status, ok, fail, remaining,
          quote: ok === total ? C.getEmotionQuote('batchDone', ok) : '',
        };
      }
      state.running = false;
      state.stopRequested = false;
      updateSelectionFeedback();
      refreshPageCards();
      broadcastState();
      if (wasRunning) {
        log('本次结束：' + C.summarize({
          ok: state.stats.ok,
          fail: state.stats.fail,
          risk: state.stats.risk,
          elapsedMs: nowMs() - state.stats.startedAt,
        }), state.stats.risk ? 'err' : 'ok', {
          canUndo: state.stats.ok > 0,
          undoType: 'batch',
          batchId: currentBatchId,
          count: state.stats.ok,
          mode: s.mode,
        });

        if (state.stats.ok > 0) {
          settleMilestones(countAtStart, !state.stats.risk && state.stats.ok === state.stats.total);
        }
      }
    }
  }

  async function scanOnly() {
    if (state.running || state.scanning) return;
    if (!state.mounted) mount();
    const M = C.MODES[state.settings.mode];
    recordUse();
    const prevCount = state.candidates ? state.candidates.length : 0;
    state.batchResult = null;
    state.running = true;
    state.scanning = true;
    state.stopRequested = false;
    broadcastState();
    try {
      await assertOwnProfile();
      await ensureTab(M.tabLabel);
      log('开始读取「' + M.tabLabel + '」列表…');
      await waitForCards(6000, state.settings.mode === 'unlike' ? 'like' : 'collect');
      state.candidates = await collectCandidates();
      broadcastState();
      if (!state.candidates.length) {
        log('没读到笔记卡片：确认当前在「收藏/赞过 → 笔记」子页（不是「专辑」），并且列表不是空的', 'err');
        return;
      }
      refreshPageCards();
      const newAdded = Math.max(0, state.candidates.length - prevCount);
      if (prevCount > 0 && newAdded > 0) {
        log('扫描完成：新增识别 ' + newAdded + ' 篇，累计共读到 ' + state.candidates.length + ' 篇。可以直接在页面上点卡片左上角勾选，或在侧边栏中搜索后「全选命中」', 'ok');
      } else {
        log('扫描完成：读到 ' + state.candidates.length + ' 篇。可以直接在页面上点卡片左上角勾选，或在侧边栏中搜索后「全选命中」', 'ok');
      }
      log('💡 提示：若此数量少于您主页总数，属于小红书正常机制：自定义专辑中的笔记需在专辑内查看，且已失效/下架笔记不会在网页中渲染。', 'info');
    } catch (e) {
      log('扫描失败：' + ((e && e.message) || e), 'err');
    } finally {
      state.running = false;
      state.scanning = false;
      state.stopRequested = false;
      broadcastState();
      refreshPageCards();
    }
  }

  async function undoRun(options) {
    if (state.running || stackState.working) return;
    const mode = (options && options.mode) || state.settings.mode;
    const M = C.MODES[mode];
    const target = C.findUndoTarget(state.history, mode, options);
    if (!target || !target.items || !target.items.length) {
      log('当前模式（' + (M ? M.label : mode) + '）没有可撤销的记录', 'warn');
      showToast('没有可撤销的记录');
      return;
    }

    const items = target.items;
    const isSingle = target.type === 'single';

    if (!isSingle) {
      const confirmMsg = '将' + M.undoVerb + '上次批量处理的 ' + items.length + ' 篇笔记，确定？';
      if (!window.confirm(confirmMsg)) return;
    }

    state.batchResult = null;
    state.running = true;
    if (stackState.open) renderStackCard();
    state.stopRequested = false;
    state.stats = { ok: 0, fail: 0, risk: false, startedAt: nowMs(), total: items.length };
    broadcastState();

    try {
      for (let i = 0; i < items.length; i++) {
        if (state.stopRequested) break;
        if (i > 0 && !(await interruptibleSleep(C.delayBetween(state.settings.minDelay, state.settings.maxDelay)))) break;

        const h = items[i];
        const itemMode = h.mode || mode;
        const itemM = C.MODES[itemMode] || M;
        try {
          const res = await callWrite(itemMode, 'undo', h.id);
          if (C.isRiskResponse(res.payload, res.status)) {
            state.stats.risk = true;
            log('⛔ 撤销时命中风控，已停止：' + C.describeError(res.payload, res.status), 'err');
            showToast('撤销命中风控，已停止');
            break;
          }
          if (C.isSuccess(res.payload)) {
            state.stats.ok++;
            h.undone = true;
            h.undoneAt = nowMs();
            unmarkProcessed(itemMode, h.id);

            // 更新日志中对应项的撤销状态标记
            state.logs.forEach(function (l) {
              if (l.noteId === h.id || (target.batchId && l.batchId === target.batchId)) {
                l.undone = true;
              }
            });

            // 恢复笔记回候选列表 / 模式独立缓存
            const restoredNote = h.note ? Object.assign({}, h.note) : { id: h.id, title: h.title };
            if (itemMode === 'uncollect') restoredNote._collected = true;
            if (itemMode === 'unlike') restoredNote._liked = true;

            if (state.candidates && !state.candidates.some(function (n) { return n.id === h.id; })) {
              state.candidates.unshift(restoredNote);
            }
            if (state.modeCache && state.modeCache[itemMode] && !state.modeCache[itemMode].some(function (n) { return n.id === h.id; })) {
              state.modeCache[itemMode].unshift(restoredNote);
            }

            // 若叠卡速览浮层处于打开状态，将恢复的笔记插回叠卡列表当前位置并刷新卡片展示
            if (stackState.open) {
              stackState.sessionIds.delete(h.id);
              if (stackState.roundQuote && stackState.roundRemoved.has(h.id)) {
                stackState.index = stackState.list.length;
              }
              stackState.roundRemoved.delete(h.id);
              stackState.roundQuote = '';
              const existingIdx = stackState.list.findIndex(function (n) { return n.id === h.id; });
              if (existingIdx === -1) {
                stackState.list.splice(stackState.index, 0, restoredNote);
              }
              renderStackCard();
              if (isSingle && h.source === 'stack') {
                quietUntil = 0;
                if (currentStory?.tier === 'visit') closeStory();
                const epoch = reviewEpoch;
                setTimeout(() => {
                  if (epoch === reviewEpoch && stackState.list[stackState.index]?.id === h.id) encounter('undo');
                }, 120);
              }
            }

            const prefix = isSingle ? ('已撤销单篇（' + itemM.undoVerb + '）') : ('[' + (i + 1) + '/' + items.length + '] 已' + itemM.undoVerb);
            log(prefix + '：' + (h.title || h.id), 'ok');
            if (isSingle) {
              showToast('已恢复' + itemM.tabLabel + '：「' + (h.title || h.id) + '」');
            }
          } else {
            state.stats.fail++;
            const errStr = C.describeError(res.payload, res.status);
            log((isSingle ? '撤销失败' : '[' + (i + 1) + '/' + items.length + '] ' + itemM.undoVerb + '失败') + '：' + (h.title || h.id) + ' — ' + errStr, 'err');
            showToast('撤销失败：' + errStr);
          }
        } catch (e) {
          state.stats.fail++;
          log((isSingle ? '撤销出错' : '[' + (i + 1) + '/' + items.length + '] 出错') + '：' + ((e && e.message) || e), 'err');
        }
        broadcastState();
        await saveHistory();
      }
    } finally {
      state.running = false;
      state.stopRequested = false;
      updateSelectionFeedback();
      refreshPageCards();
      if (stackState.open) renderStackCard();
      broadcastState();
      if (!isSingle) {
        log('批量撤销结束：' + C.summarize({ ok: state.stats.ok, fail: state.stats.fail, risk: state.stats.risk, elapsedMs: nowMs() - state.stats.startedAt }), 'ok');
        showToast('批量撤销结束：成功 ' + state.stats.ok + ' 篇');
      }
      await saveHistory();
    }
  }

  function requestStop() {
    if (!state.running && !state.scanning) return;
    state.stopRequested = true;
    if (state.scanning) {
      log('正在停止扫描列表…', 'warn');
    } else {
      log('正在停止…（当前这条请求会走完）', 'warn');
    }
  }

  async function diagnose() {
    const lines = [];
    const reportSections = [];
    reportSections.push('========== [RedNote Manager 全景运行诊断报告] ==========');
    reportSections.push('报告时间：' + new Date().toLocaleString());
    reportSections.push('UA：' + (navigator.userAgent || ''));

    // 1. 路由与用户
    reportSections.push('\n--- 【1. 路由与用户状态】 ---');
    reportSections.push('当前完整URL：' + location.href);
    reportSections.push('Pathname：' + location.pathname);
    reportSections.push('Search：' + (location.search || '(无)'));
    reportSections.push('Hash：' + (location.hash || '(无)'));
    const p = await pingBridge();
    const bridgeDesc = p
      ? '正常 (签名函数 ' + (p.signer ? '已就绪' : '缺失') + '，接口域 ' + p.origin + ')'
      : '无响应 (脚本可能未注入或页面失联)';
    reportSections.push('页面代理 Bridge：' + bridgeDesc);
    reportSections.push('博主信息：UID=' + (myProfileInfo.userId || '(未抓到)') + '，昵称=' + (myProfileInfo.nickname || '(未抓到)'));

    lines.push('页面代理：' + bridgeDesc);
    lines.push('当前路径：' + location.pathname + location.search);

    // 2. 标签与模式识别
    const tabs = mainTabs();
    const curActive = activeTabEl();
    const actualTab = getPageActualTabType();
    const urlTab = getTabFromUrl();

    lines.push('页面识别：' + (actualTab || '未知'));
    lines.push('主标签数：' + tabs.length + ' (' + (tabs.map(function (t) { return (t.textContent || '').trim().slice(0, 8); }).join(' | ') || '无') + ')');
    lines.push('激活标签：' + (currentTabLabel() || '无法判定（不影响运行）'));

    reportSections.push('\n--- 【2. 标签与模式判定深度解构】 ---');
    reportSections.push('当前工作区模式 settings.mode：' + state.settings.mode);
    reportSections.push('当前锁定Tab currentScannedTabType：' + currentScannedTabType);
    reportSections.push('过渡锁 tabTransitionLock：' + tabTransitionLock + (tabTransitionLock ? (' (目标: ' + tabTransitionTarget + ')') : ''));
    reportSections.push('陈旧黑名单卡片数 tabTransitionStaleIds：' + tabTransitionStaleIds.size);
    reportSections.push('getPageActualTabType() 结果：' + (actualTab || '(空/未识别)'));
    reportSections.push('getTabFromUrl() 结果：' + (urlTab || '(空/无参数)'));
    reportSections.push('activeTabEl() 高亮项：' + (curActive ? ('"' + (curActive.textContent || '').trim().replace(/\s+/g, ' ') + '" (' + curActive.className + ')') : '(null)'));

    reportSections.push('mainTabs() 识别出的候选主标签：');
    if (!tabs.length) {
      reportSections.push('  (未找到任何主标签！可能小红书页面未渲染或选择器失配)');
    } else {
      tabs.forEach(function (t, i) {
        const txt = (t.textContent || '').trim().replace(/\s+/g, ' ');
        const cls = t.className || '';
        const aria = t.getAttribute('aria-selected');
        const act = isTabItemActive(t);
        let fw = '';
        try { fw = window.getComputedStyle(t).fontWeight; } catch (e) {}
        reportSections.push(`  #${i + 1}: 文本="${txt}" | 类名="${cls}" | aria-selected=${aria} | isTabItemActive=${act} | font-weight=${fw}`);
      });
    }

    const rawTabs = $$('#userPageTabs .reds-tab-item, .user-tabs .reds-tab-item, .reds-tabs-list .reds-tab-item, .reds-tab-item, [role="tab"]');
    if (rawTabs.length && rawTabs.length !== tabs.length) {
      reportSections.push('页面原生 Tab 元素快照 (前 6 个)：');
      rawTabs.slice(0, 6).forEach(function (rt, i) {
        const txt = (rt.textContent || '').trim().replace(/\s+/g, ' ');
        reportSections.push(`    - [raw #${i + 1}] tag=${rt.tagName} | text="${txt}" | class="${rt.className}" | active=${ACTIVE_RE.test(rt.className)}`);
      });
    }

    // 3. 笔记卡片节点与候选池
    const cNodes = cardNodes();
    const parsedCards = scanCards();
    const scrollContainer = findScrollContainer();
    lines.push('卡片节点：section.note-item=' + $$('section.note-item').length + '，.note-item=' + $$('.note-item').length);
    lines.push('能解析出的笔记：' + parsedCards.length + ' 篇');
    lines.push('滚动方式：' + (scrollContainer ? '内部容器' : 'window'));

    reportSections.push('\n--- 【3. 笔记卡片与候选池】 ---');
    reportSections.push('滚动容器：' + (scrollContainer ? (scrollContainer.tagName + '.' + scrollContainer.className) : 'window'));
    reportSections.push('页面可见卡片 DOM 节点数：' + cNodes.length);
    reportSections.push('scanCards() 解析出有效卡片数：' + parsedCards.length);
    reportSections.push('当前工作区候选数 candidates：' + state.candidates.length);
    reportSections.push('当前勾选数 selected：' + state.selected.size);
    if (parsedCards.length) {
      reportSections.push('页面 DOM 卡片快照 (当前屏幕视口内前 3 篇，DOM共 ' + parsedCards.length + ' 篇)：');
      parsedCards.slice(0, 3).forEach(function (c, i) {
        reportSections.push(`  - [DOM #${i + 1}] id=${c.id} | title="${titleOf(c)}" | author=${c.author || '(空)'}`);
      });
    }
    if (state.candidates.length) {
      reportSections.push('工作区内存候选快照 (全量列表顶部前 3 篇，工作区共 ' + state.candidates.length + ' 篇)：');
      state.candidates.slice(0, 3).forEach(function (c, i) {
        reportSections.push(`  - [Candidate #${i + 1}] id=${c.id} | title="${titleOf(c)}" | author=${c.author || '(空)'}`);
      });
      if (state.candidates.length > parsedCards.length) {
        reportSections.push('  💡 提示：当前页面已向下滚动多屏（累积加载至第 ' + state.candidates.length + ' 篇），小红书虚拟滚动机制自动卸载了顶部 DOM 卡片。DOM 快照展示的是当前视口可见卡片，内存候选展示的是全量列表顶部卡片。若滚回页面顶部两者即完全对齐。');
      }
    }

    const uncollectCount = (state.modeCache && state.modeCache.uncollect) ? state.modeCache.uncollect.length : 0;
    const unlikeCount = (state.modeCache && state.modeCache.unlike) ? state.modeCache.unlike.length : 0;
    lines.push('独立缓存：收藏 ' + uncollectCount + ' 篇，点赞 ' + unlikeCount + ' 篇');
    lines.push('本地记录：已取消收藏 ' + state.processed.uncollect.length + ' 条，已取消点赞 ' + state.processed.unlike.length + ' 条');
    lines.push('累计历史：' + state.history.length + ' 条');

    // 4. 运行时事件轨迹
    reportSections.push('\n--- 【4. 运行时事件追踪轨迹 (Trail, 最近 20 条)】 ---');
    if (!diagnosticTrail.length) {
      reportSections.push('  (暂无运行轨迹。切 Tab 或滑动后点击诊断可查看详细事件)');
    } else {
      diagnosticTrail.slice(-20).forEach(function (tr) {
        reportSections.push(`  [${tr.t}] ${tr.name} => ${JSON.stringify(tr.detail)}`);
      });
    }

    reportSections.push('========================================================');

    const fullReportText = reportSections.join('\n');
    lines.forEach(function (l) { log('· ' + l); });
    console.info('[RedNote Manager] 诊断\n' + fullReportText);

    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(fullReportText);
        log('【诊断】完整全景报告已复制到剪贴板，可直接粘贴发给开发者排查', 'ok');
      }
    } catch (e) {}

    if (!p || !p.signer) log('提示：签名函数缺失通常刷新页面即可恢复', 'warn');
    return fullReportText;
  }

  async function clearRecords() {
    if (state.running) return;
    if (!window.confirm('清空「已处理」记录和撤销历史？这不会影响账号，只是让这些笔记重新进入候选。')) return;
    state.processed = { uncollect: [], unlike: [] };
    state.batchResult = null;
    reminder.paused = null;
    state.history = [];
    state.modeCache = { uncollect: [], unlike: [] };
    state.modeSelected = { uncollect: new Map(), unlike: new Map() };
    syncActiveModePointers();
    tabTransitionLock = false;
    tabTransitionStaleIds.clear();
    saveProcessed();
    await saveHistory();
    log('已清空本地记录与各模式缓存', 'ok');
    broadcastState();
  }

  function setMode(mode) {
    if (!C.MODES[mode] || state.running) return;

    const targetTab = mode === 'unlike' ? 'like' : 'collect';
    const curActualTab = getPageActualTabType();

    if (targetTab !== currentScannedTabType || curActualTab !== targetTab) {
      beginTabTransition(targetTab);
    }

    if (state.settings.mode === mode) return;

    state.settings.mode = mode;
    saveSettings();
    syncActiveModePointers(); // 切换指针到当前模式的独立缓存！
    state.anchorId = null;
    clearPageCards();
    log('已切换到「' + C.MODES[mode].label + '」视图，显示对应已缓存笔记（' + state.candidates.length + ' 篇）', 'info');
    afterSelectionChange();
    stackState.filter.explicitIds = null;
    if (stackState.open) syncStackListToFilter();
    refreshPageCards();
    broadcastState();
  }

  /* ============================ 主题外观同步 (Theme Sync) ============================ */

  function resolveEffectiveTheme(appearance) {
    if (appearance === 'light') return 'light';
    if (appearance === 'dark') return 'dark';
    return (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
  }

  function applyTheme() {
    const currentAppearance = (state.settings && state.settings.appearance) || 'auto';
    const effective = resolveEffectiveTheme(currentAppearance);
    if (state.els && state.els.host) {
      state.els.host.setAttribute('data-appearance', currentAppearance);
      state.els.host.setAttribute('data-theme', effective);
    }
    if (stackState.els && stackState.els.overlay) {
      stackState.els.overlay.setAttribute('data-appearance', currentAppearance);
      stackState.els.overlay.setAttribute('data-theme', effective);
    }
    if (state.els && state.els.wrap) {
      state.els.wrap.setAttribute('data-theme', effective);
    }
    if (state.els && state.els.filterPill) {
      state.els.filterPill.setAttribute('data-theme', effective);
    }
    if (state.els && state.els.mOverlay) {
      state.els.mOverlay.setAttribute('data-theme', effective);
    }
  }

  /* ============================ 挂载页面底部反馈栏与叠卡浮层 ============================ */

  function mount() {
    if (state.mounted) return;
    const existingHost = document.getElementById('rn-manager-host');
    if (existingHost) {
      try { existingHost.remove(); } catch (e) {}
    }
    const host = document.createElement('div');
    host.id = 'rn-manager-host';
    host.style.cssText = 'position: fixed; inset: 0; width: 0; height: 0; z-index: 2147483600; pointer-events: none;';
    const root = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = STYLE;
    root.appendChild(style);

    // 1. 全局居中独立提示浮层（不依赖底部条显示）
    const toast = document.createElement('div');
    toast.className = 'rn-global-toast';
    toast.id = 'rn-global-toast';
    root.appendChild(toast);

    // 2. 底部已选条数悬浮反馈栏
    const wrap = document.createElement('div');
    wrap.className = 'rn-bar-wrap rn-hidden';
    wrap.id = 'rn-bar-wrap';
    wrap.innerHTML = [
      '<div class="rn-bar-toast" id="rn-bar-toast"></div>',
      '<div class="rn-bar-badge">',
      '  <svg viewBox="0 0 24 24"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>',
      '</div>',
      '<div class="rn-bar-info">',
      '  已选择 <span class="rn-bar-count" id="rn-bar-count">0</span> 篇笔记',
      '</div>',
      '<span class="rn-bar-sep"></span>',
      '<button class="rn-bar-btn" id="rn-bar-stack" type="button" title="以叠卡形式逐篇浏览并快速操作"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block;vertical-align:-1px;margin-right:4px;"><polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 17 12 22 22 17"></polyline><polyline points="2 12 12 17 22 12"></polyline></svg>叠卡浏览</button>',
      '<button class="rn-bar-btn" id="rn-bar-clear" type="button" title="清空全部已选笔记">清空</button>',
      '<button class="rn-bar-btn rn-bar-open" id="rn-bar-open" type="button" title="展开 Chrome 原生侧边栏操作">展开侧边栏 ⇥</button>',
    ].join('');
    root.appendChild(wrap);

    // 2.5 页面端筛选状态指示胶囊（让用户一眼感知搜索筛选状态，并支持一键恢复全部笔记）
    const filterPill = document.createElement('div');
    filterPill.className = 'rn-filter-pill';
    filterPill.id = 'rn-filter-pill';
    filterPill.innerHTML = [
      '<span class="rn-filter-pill-icon"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg></span>',
      '<span class="rn-filter-pill-text" id="rn-filter-pill-text"></span>',
      '<button class="rn-filter-pill-clear" id="rn-filter-pill-clear" type="button" title="清空搜索词并恢复全部卡片">清空 ×</button>',
    ].join('');
    root.appendChild(filterPill);

    // 3. 叠卡速览交互模态框
    const isMac = typeof navigator !== 'undefined' && (/Mac|iPhone|iPod|iPad/i.test(navigator.platform) || /Macintosh/i.test(navigator.userAgent));
    const undoKeyLabel = isMac ? '⌘Z' : 'Ctrl+Z';

    const stackOverlay = document.createElement('div');
    stackOverlay.className = 'rn-stack-overlay';
    stackOverlay.id = 'rn-stack-overlay';
    stackOverlay.innerHTML = [
      '<div class="rn-stack-box">',
      '  <div class="rn-stack-header">',
      '    <div class="rn-stack-title-area">',
      '      <div class="rn-stack-order-group" id="rn-stack-order-group">',
      '        <button class="rn-stack-order-btn' + (stackState.orderMode === 'desc' ? ' rn-active' : '') + '" id="rn-order-desc" data-order="desc" type="button" title="倒序：从最新笔记开始浏览">最新</button>',
      '        <button class="rn-stack-order-btn' + (stackState.orderMode === 'asc' ? ' rn-active' : '') + '" id="rn-order-asc" data-order="asc" type="button" title="正序：按时间从旧到新浏览">最早</button>',
      '        <button class="rn-stack-order-btn' + (stackState.orderMode === 'random' ? ' rn-active' : '') + '" id="rn-order-random" data-order="random" type="button" title="随机：随机抽取回顾">随机</button>',
      '      </div>',
      '      <span class="rn-stack-counter" id="rn-stack-counter">第 0 / 0 篇</span>',
      '    </div>',
      '    <div class="rn-stack-header-actions">',
      '      <button class="rn-stack-close" id="rn-stack-close" type="button" title="关闭 (Esc)"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg></button>',
      '    </div>',
      '  </div>',
      '  <section class="rn-round" hidden aria-live="polite">',
      '    <button type="button" class="rn-round-mark" aria-label="切换乌龙回顾动画" title="点击切换乌龙动画"></button>',
      '    <h2>这一轮，回顾完成</h2>',
      '    <strong id="rn-round-count"></strong>',
      '    <span id="rn-round-stats"></span>',
      '    <div class="rn-review-total"></div><p id="rn-round-message"></p>',
      '    <button type="button" class="rn-stack-action-btn" id="rn-round-next">开始下一轮 →</button>',
      '    <button type="button" id="rn-round-exit">结束浏览 <kbd>Esc</kbd></button>',
      '  </section>',
      '  <div class="rn-stack-deck" id="rn-stack-deck">',
      '    <div class="rn-card-layer rn-layer-2" id="rn-layer-2"></div>',
      '    <div class="rn-card-layer rn-layer-1" id="rn-layer-1"></div>',
      '    <div class="rn-card-main" id="rn-card-main">',
      '      <div class="rn-card-cover-box" id="rn-card-cover-box" title="点击直接预览原生笔记（按住 Cmd/Ctrl 在新标签页打开）">',
      '        <img class="rn-card-cover-img" id="rn-card-img" alt="封面" style="display:none;" />',
      '        <img id="rn-stack-sponsor-code" alt="微信赞赏码" hidden />',
      '        <div class="rn-card-cover-empty" id="rn-card-empty"><svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" opacity="0.4"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg></div>',
      '        <span class="rn-card-status-pill" id="rn-card-status">预览笔记 ↗</span>',
      '      </div>',
      '      <div class="rn-card-info-box">',
      '        <div class="rn-card-title" id="rn-card-title"></div>',
      '        <div class="rn-card-meta">',
      '          <span class="rn-card-author" id="rn-card-author"></span>',
      '          <span class="rn-card-tag" id="rn-card-id"></span>',
      '          <button id="rn-stack-sponsor" type="button" aria-controls="rn-stack-sponsor-code" hidden></button>',
      '        </div>',
      '      </div>',
      '    </div>',
      '  </div>',
      '  <div class="rn-stack-actions">',
      '    <button class="rn-action-nav-btn" id="rn-stack-prev" type="button" title="上一张 (快捷键: ←)">',
      '      ← 上一篇',
      '    </button>',
      '    <div class="rn-action-exec-btns">',
      '      <button class="rn-stack-action-btn" id="rn-stack-action" type="button" aria-label="执行操作" title="取消操作 (快捷键: 空格 / 回车 / ↓)"></button>',
      '    </div>',
      '    <button class="rn-action-nav-btn" id="rn-stack-next" type="button" title="下一张 (快捷键: →)">',
      '      下一篇 →',
      '    </button>',
      '  </div>',
      '  <button id="rn-stack-undo" type="button" disabled>↶ 撤销上次操作 <kbd>' + undoKeyLabel + '</kbd></button>',
      '</div>',
    ].join('');
    root.appendChild(stackOverlay);

    (document.body || document.documentElement).appendChild(host);
    state.mounted = true;

    state.els = {
      host: host,
      root: root,
      wrap: wrap,
      count: $('#rn-bar-count', root),
      toast: toast,
      clear: $('#rn-bar-clear', root),
      open: $('#rn-bar-open', root),
      stack: $('#rn-bar-stack', root),
      filterPill: filterPill,
      filterPillText: $('#rn-filter-pill-text', root),
      filterPillClear: $('#rn-filter-pill-clear', root),
    };

    stackState.els = {
      overlay: stackOverlay,
      summary: $('.rn-round', root),
      roundCount: $('#rn-round-count', root),
      roundStats: $('#rn-round-stats', root),
      roundMessage: $('#rn-round-message', root),
      actions: $('.rn-stack-actions', root),
      deck: $('#rn-stack-deck', root),
      counter: $('#rn-stack-counter', root),
      close: $('#rn-stack-close', root),
      orderBtns: root.querySelectorAll('.rn-stack-order-btn'),
      layer1: $('#rn-layer-1', root),
      layer2: $('#rn-layer-2', root),
      cardMain: $('#rn-card-main', root),
      img: $('#rn-card-img', root),
      empty: $('#rn-card-empty', root),
      status: $('#rn-card-status', root),
      title: $('#rn-card-title', root),
      author: $('#rn-card-author', root),
      id: $('#rn-card-id', root),
      btnSponsor: $('#rn-stack-sponsor', root),
      sponsorCode: $('#rn-stack-sponsor-code', root),
      btnPrev: $('#rn-stack-prev', root),
      btnNext: $('#rn-stack-next', root),
      btnAction: $('#rn-stack-action', root),
      btnLike: $('#rn-stack-action', root),
      btnCollect: $('#rn-stack-action', root),
      btnUncollect: $('#rn-stack-action', root),
      btnUnlike: $('#rn-stack-action', root),
      coverBox: $('#rn-card-cover-box', root),
      btnUndo: $('#rn-stack-undo', root),
    };

    if (localBuild) {
      stackState.els.counter.addEventListener('click', ev => {
        if (ev.altKey) toggleMotionPicker();
      });
      stackState.els.counter.addEventListener('dblclick', ev => {
        ev.stopPropagation();
        if (!ev.altKey) previewSequence();
      });
    }

    function handleStackPreview(ev) {
      ev.stopPropagation();
      ev.preventDefault();
      const note = stackState.list[stackState.index];
      if (note && note.id) {
        const token = note.xsecToken || (state.xsecTokens && state.xsecTokens[note.id]) || '';
        const url = C.buildNoteUrl(note.url || note.id, token);
        if (ev.metaKey || ev.ctrlKey) {
          if (url) window.open(url, '_blank', 'noopener');
          return;
        }
        suspendStackViewAndPreview(note.id, url);
      }
    }

    if (stackState.els.coverBox) {
      stackState.els.coverBox.addEventListener('click', handleStackPreview);
    }

    if (stackState.els.title) {
      stackState.els.title.addEventListener('click', handleStackPreview);
    }

    $('#rn-bar-clear', root).addEventListener('click', function (ev) {
      ev.stopPropagation();
      clearSelection();
    });

    $('#rn-bar-open', root).addEventListener('click', function (ev) {
      ev.stopPropagation();
      try {
        quietly(chrome.runtime.sendMessage({ type: 'RN_OPEN_SIDE_PANEL' }));
      } catch (e) {}
      showToast('已请求展开侧边栏（也可随时点击右上角插件图标）');
    });

    if (state.els.filterPillClear) {
      state.els.filterPillClear.addEventListener('click', function (ev) {
        ev.stopPropagation();
        state.settings.keyword = '';
        state.anchorId = null;
        saveSettings();
        stackState.filter.keyword = '';
        stackState.filter.explicitIds = null;
        if (stackState.open) syncStackListToFilter();
        afterSelectionChange();
        try {
          quietly(chrome.runtime.sendMessage({ type: 'RN_FILTER_CLEARED' }));
        } catch (e) {}
        showToast('已清空搜索词');
      });
    }

    $('#rn-bar-stack', root).addEventListener('click', function (ev) {
      ev.stopPropagation();
      openStackView();
    });

    stackOverlay.addEventListener('click', function (ev) {
      // 叠卡点击叠卡外不要关闭弹窗，只有点关闭按钮才能关闭
      ev.stopPropagation();
    });

    $('.rn-round-mark', root).addEventListener('click', ev => {
      const mark = ev.currentTarget;
      playRoundMotion(mark, (Number(mark.dataset.index) + 1) % roundMotions.length);
    });
    $('#rn-round-next', root).addEventListener('click', startNextStackRound);
    $('#rn-round-exit', root).addEventListener('click', closeStackView);
    stackState.els.close.addEventListener('click', function (ev) {
      ev.stopPropagation();
      closeStackView();
    });

    const orderBtns = root.querySelectorAll('.rn-stack-order-btn');
    stackState.els.orderBtns = orderBtns;
    orderBtns.forEach(function (btn) {
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        setStackOrderMode(btn.dataset.order);
      });
    });

    stackState.els.btnPrev.addEventListener('click', function (ev) {
      ev.stopPropagation();
      prevStackCard();
    });

    stackState.els.btnNext.addEventListener('click', function (ev) {
      ev.stopPropagation();
      nextStackCard('left');
    });

    stackState.els.btnSponsor.addEventListener('click', function (ev) {
      ev.stopPropagation();
      const code = stackState.els.sponsorCode;
      if (!code.src) code.src = chrome.runtime.getURL('assets/sponsor.jpg');
      code.hidden = !code.hidden;
      renderStackCard();
    });

    const stackActionBtn = stackState.els.btnAction || $('#rn-stack-action', root);
    if (stackActionBtn) {
      stackActionBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        executeStackAction(state.settings.mode);
      });
    }

    if (stackState.els.btnUndo) {
      stackState.els.btnUndo.addEventListener('click', function (ev) {
        ev.stopPropagation();
        const latest = C.findUndoTarget(state.history, state.settings.mode);
        if (latest?.type !== 'single' || stackState.working) return;
        stackState.els.overlay.focus();
        undoRun({ undoType: 'single', mode: state.settings.mode, noteId: latest.noteId });
      });
    }

    // 4. 成就里程碑彩蛋弹窗
    const mOverlay = document.createElement('div');
    mOverlay.className = 'rn-page-milestone-overlay';
    mOverlay.id = 'rn-page-milestone-overlay';
    mOverlay.innerHTML = '<section class="rn-story"><button id="rn-page-m-close" aria-label="关闭">×</button>' +
      '<div id="rn-story-art" aria-hidden="true"></div><div class="rn-story-copy">' +
      '<div class="rn-story-label">乌龙 · <span id="rn-page-m-title"></span></div>' +
      '<div class="rn-story-total"><span id="rn-story-kind">累计整理</span> <b id="rn-page-m-count"></b> 篇</div>' +
      '<div id="rn-page-m-desc"></div></div>' +
      '<footer><button id="rn-story-save">保存纪念卡</button><button id="rn-page-m-ok">继续</button></footer></section>';
    root.appendChild(mOverlay);
    $('#rn-page-m-close', root).onclick = closeStory;
    $('#rn-page-m-ok', root).onclick = closeStory;
    $('#rn-story-save', root).onclick = saveStory;
    state.els.mOverlay = mOverlay;
    bindPageEvents();
    refreshPageCards();
    updateSelectionFeedback();
    applyTheme();
    if (pageTimer) clearInterval(pageTimer);
    pageTimer = setInterval(refreshPageCards, 400);
  }

  function unlockMilestone(milestone) {
    // 日志归页面端维护，确保侧边栏轮询或重新打开后仍能看到本次成就。
    appendLog('乌龙 · ' + milestone.title + ' · 累计整理 ' + state.lifetimeCleaned + ' 篇笔记 🌿', 'ok');
    quietly(chrome.runtime.sendMessage({
      type: 'RN_MILESTONE_UNLOCKED',
      milestone: milestone,
      lifetime: state.lifetimeCleaned,
      state: fullPublicState(),
    }));
    if (isStoryDialog()) pendingStories.push({ ...milestone, total: state.lifetimeCleaned });
    else showPageMilestoneModal(milestone, state.lifetimeCleaned);
  }

  let storyTimer, currentStory, storyFocus;
  function isStoryDialog() {
    return currentStory?.tier === 'card' && state.els?.mOverlay?.classList.contains('rn-open');
  }

  function closeStory() {
    clearTimeout(storyTimer);
    globalThis.RNOolo?.stopMotion(state.els?.root?.getElementById('rn-story-art'));
    const dialog = isStoryDialog();
    state.els?.mOverlay?.classList.remove('rn-open');
    currentStory = null;
    if (dialog) {
      if (stackState.open) stackState.els.overlay.focus();
      else storyFocus?.focus?.({ preventScroll: true });
    }
    storyFocus = null;
    if (pendingStories.length && stackState.open) queueMicrotask(() => {
      if (currentStory || !pendingStories.length || !stackState.open) return;
      const next = pendingStories.shift();
      showPageMilestoneModal(next, next.total || next.count);
    });
  }

  function saveStory() {
    if (!isStoryDialog()) return;
    const { count, title, desc } = currentStory;
    const total = $('#rn-page-m-count', state.els.root).textContent;
    const art = globalThis.RNOolo.story(count, currentStory.review);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1170" viewBox="0 0 360 390">' +
      '<rect width="360" height="390" fill="#fffaf0"/>' + art +
      '<g text-anchor="middle" font-family="sans-serif" fill="#382819">' +
      '<text x="180" y="269" font-size="14">乌龙 · ' + title + '</text>' +
      '<text x="180" y="313" font-size="26" font-weight="700">' + (currentStory.review ? '累计回顾 ' : '累计整理 ') + total + ' 篇</text>' +
      '<text x="180" y="351" font-size="15">' + desc + '</text></g></svg>';
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = 1080;
      canvas.height = 1170;
      canvas.getContext('2d').drawImage(img, 0, 0);
      const a = document.createElement('a');
      a.download = '乌龙-' + count + '-' + title + '.png';
      a.href = canvas.toDataURL('image/png');
      a.click();
    };
    img.onerror = () => showToast('纪念卡生成失败，请再试一次');
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  function showPageMilestoneModal(milestone, lifetimeCount) {
    if (!state.mounted) mount();
    const root = state.els.root;
    const overlay = state.els.mOverlay;
    if (currentStory) closeStory();
    if (milestone.tier !== 'visit') {
      stackState.els?.overlay?.querySelectorAll('.rn-farewell').forEach(layer => layer.remove());
      previewFade?.cancel();
    }
    currentStory = milestone;
    const dialog = milestone.tier === 'card';
    overlay.dataset.tier = milestone.tier;
    overlay.dataset.chapter = milestone.key || milestone.count;
    overlay.dataset.kind = milestone.review ? 'review' : 'cleanup';
    $('#rn-story-kind', root).textContent = milestone.review ? '累计回顾' : '累计整理';
    overlay.setAttribute('role', dialog ? 'dialog' : 'status');
    if (dialog) overlay.setAttribute('aria-modal', 'true');
    else overlay.removeAttribute('aria-modal');
    overlay.setAttribute('aria-labelledby', 'rn-page-m-title');
    $('#rn-page-m-title', root).textContent = milestone.title;
    $('#rn-page-m-count', root).textContent = String(lifetimeCount);
    $('#rn-page-m-desc', root).textContent = milestone.desc;
    const art = $('#rn-story-art', root);
    const scene = dialog ? null : milestone.motion || { 10: 'peek', 30: 'stir', 300: 'flight' }[milestone.count];
    const duration = scene && globalThis.RNOolo?.perform(art, scene);
    if (!duration) art.innerHTML = globalThis.RNOolo?.story(milestone.count, milestone.review) || '';
    overlay.style.setProperty('--rn-visit', (duration || 3500) + 'ms');
    void overlay.offsetWidth;
    overlay.classList.add('rn-open');
    if (dialog) {
      storyFocus = root.activeElement || document.activeElement;
      $('#rn-page-m-ok', root).focus();
    } else {
      storyTimer = setTimeout(closeStory, (duration || 3500) + 50);
    }
  }

  function unmount() {
    hideReminder();
    reminder.paused = null;
    clearTimeout(dwellTimer);
    clearTimeout(nightTimer);
    reviewEpoch++;
    pendingStories.length = 0;
    closeStory();
    if (!state.mounted) return;
    try {
      if (state.els && state.els.host && state.els.host.parentNode) {
        state.els.host.parentNode.removeChild(state.els.host);
      }
    } catch (e) { /* 忽略 */ }
    clearPageCards();
    state.mounted = false;
    state.els = null;
    stackState.els = null;
    stackState.open = false;
  }

  /* ============================ 与 Chrome 侧边栏通信 ============================ */

  function fullPublicState() {
    syncActiveModePointers();
    const mode = state.settings.mode;
    const M = C.MODES[mode];
    const vis = visibleCandidates();
    const selKeys = Array.from(state.selected.keys());
    const visSel = vis.filter(function (n) { return state.selected.has(n.id); }).length;

    const uncollectList = (state.modeCache && state.modeCache.uncollect) || [];
    const unlikeList = (state.modeCache && state.modeCache.unlike) || [];

    const formatNote = function (n) {
      const token = n.xsecToken || (state.xsecTokens && state.xsecTokens[n.id]) || '';
      return {
        id: n.id,
        title: n.title,
        author: n.author || '',
        cover: n.cover || '',
        url: C.buildNoteUrl(n.url || n.id, token),
        xsecToken: token,
      };
    };

    return {
      mounted: state.mounted,
      running: state.running,
      scanning: !!state.scanning,
      stackOpen: !!stackState.open,
      reminderDeck: stackState.open && !!stackState.reminderDeck,
      mode: mode,
      modeLabel: M ? M.label : '',
      candidates: state.candidates.map(formatNote),
      candidatesCount: state.candidates.length,
      selected: selKeys,
      selectedCount: state.selected.size,
      visible: vis.map(formatNote),
      visibleCount: vis.length,
      visibleSelectedCount: visSel,
      cacheCounts: {
        uncollect: uncollectList.length,
        unlike: unlikeList.length,
      },
      stats: {
        ok: state.stats.ok,
        fail: state.stats.fail,
        risk: state.stats.risk,
        total: state.stats.total || 0,
        batch: !!state.stats.batch,
        resting: !!state.stats.resting,
      },
      batchResult: state.batchResult,
      logs: state.logs.slice(-100),
      processed: {
        uncollect: state.processed.uncollect.slice(),
        unlike: state.processed.unlike.slice(),
      },
      settings: Object.assign({}, state.settings),
      lastLog: state.logs.length ? state.logs[state.logs.length - 1].msg : '',
      lastUndo: (function () {
        const u = C.findUndoTarget(state.history, mode);
        return u ? {
          canUndo: true,
          type: u.type,
          count: u.count,
          noteId: u.noteId,
          batchId: u.batchId,
          title: u.title,
          mode: u.mode,
        } : null;
      })(),
      onProfile: PROFILE_RE.test(location.pathname) || (state.mounted && (activeModalPreview || stackSuspended || isModalOverlayRoute())),
      isOwnNotes: isOwnNotesPage(),
      risk: state.stats.risk,
      lifetimeCleaned: state.lifetimeCleaned,
      reviewTotal: state.reviewTotal || 0,
      unlockedMilestones: state.unlockedMilestones,
    };
  }

  function broadcastState() {
    try {
      quietly(chrome.runtime.sendMessage({
        type: 'RN_STATE_UPDATED',
        state: fullPublicState(),
      }));
    } catch (e) { /* 忽略 */ }
  }

  let activeModalPreview = false;
  let stackSuspended = false;
  let resumeObserver = null;
  let resumeTimer = null;
  let suspendedProgress = { index: -1, noteId: null };
  let originProfileUrl = '';

  function resumeStackView() {
    if (!stackSuspended) return;
    stackSuspended = false;
    if (resumeObserver) {
      resumeObserver.disconnect();
      resumeObserver = null;
    }
    if (resumeTimer) {
      clearInterval(resumeTimer);
      resumeTimer = null;
    }

    // 1. 恢复宿主容器全屏尺寸与交互能力
    if (state.els && state.els.host) {
      state.els.host.style.width = '100vw';
      state.els.host.style.height = '100vh';
      state.els.host.style.pointerEvents = 'auto';
    }

    // 2. 恢复遮罩层与叠卡弹窗显示
    const overlay = (stackState.els && stackState.els.overlay) || $('#rn-stack-overlay');
    if (overlay) {
      overlay.style.display = '';
      overlay.classList.remove('rn-stack-suspended');
      overlay.classList.add('rn-open');
    }

    // 3. 恢复 stackState.open 状态
    stackState.open = true;

    // 4. 精确恢复当前卡片处理进度：优先通过 noteId 定位卡片下标
    if (Array.isArray(stackState.list) && stackState.list.length > 0) {
      if (suspendedProgress.noteId) {
        const found = stackState.list.findIndex(function (n) { return n.id === suspendedProgress.noteId; });
        if (found !== -1) {
          stackState.index = found;
        } else if (suspendedProgress.index >= 0 && suspendedProgress.index < stackState.list.length) {
          stackState.index = suspendedProgress.index;
        }
      } else if (suspendedProgress.index >= 0 && suspendedProgress.index < stackState.list.length) {
        stackState.index = suspendedProgress.index;
      }
    }

    renderStackCard();

    try {
      if (overlay) overlay.focus();
    } catch (e) {}
  }

  function setupPreviewModalWatcher(fromStack) {
    activeModalPreview = true;
    if (resumeObserver) {
      resumeObserver.disconnect();
      resumeObserver = null;
    }
    if (resumeTimer) {
      clearInterval(resumeTimer);
      resumeTimer = null;
    }

    let modalSeen = false;

    function attachModalGuards() {
      // 捕获小红书弹窗关闭按钮和遮罩背景点击
      const closeEls = document.querySelectorAll('.close-box, .close-circle, .close, [class*="close-circle"], [class*="close-box"], [class*="close-icon"], [class*="closeBtn"], [class*="close-btn"], [aria-label*="关闭"], .note-detail-mask');
      for (let i = 0; i < closeEls.length; i++) {
        const el = closeEls[i];
        if (el && !el._rnCloseGuard) {
          el._rnCloseGuard = true;
          el.addEventListener('click', function () {
            // 用户点击关闭按钮，如小红书单页路由错误跳往首页，立即由 popstate / onUrlChange 纠偏回个人主页
            setTimeout(function () {
              const isHomeExplore = location.pathname === '/explore' || location.pathname === '/explore/' || location.pathname === '/';
              if (isHomeExplore && originProfileUrl) {
                location.replace(originProfileUrl);
              }
            }, 30);
          }, true);
        }
      }
    }

    function checkDetailClosed() {
      if (!activeModalPreview && !stackSuspended) return true;
      attachModalGuards();
      const isExploring = isModalOverlayRoute();
      const modalEl = document.querySelector('.note-detail-mask, [class*="note-detail-mask"], [class*="noteDetail"], [class*="note-container"]');
      if (isExploring || modalEl) {
        modalSeen = true;
        return false;
      }
      // 如果曾经检测到原生弹窗出现过，或者经过轮询确认弹窗和路由均已消失，则无感恢复主页与叠卡
      if (modalSeen) {
        activeModalPreview = false;
        try {
          sessionStorage.removeItem('rn_preview_origin');
          sessionStorage.removeItem('rn_preview_time');
        } catch (e) {}
        const isHomeExplore = location.pathname === '/explore' || location.pathname === '/explore/' || location.pathname === '/';
        if (isHomeExplore && originProfileUrl) {
          location.replace(originProfileUrl);
          return true;
        }
        if (stackSuspended) {
          resumeStackView();
        }
        return true;
      }
      return false;
    }

    resumeObserver = new MutationObserver(function () {
      checkDetailClosed();
    });
    try {
      resumeObserver.observe(document.body, { childList: true, subtree: true });
    } catch (e) {}

    let pollCount = 0;
    resumeTimer = setInterval(function () {
      pollCount++;
      if ((!activeModalPreview && !stackSuspended) || pollCount > 1500) {
        if (resumeTimer) {
          clearInterval(resumeTimer);
          resumeTimer = null;
        }
        if (stackSuspended) resumeStackView();
        activeModalPreview = false;
        return;
      }
      if (pollCount > 1) {
        checkDetailClosed();
      }
    }, 250);
  }

  /**
   * 查找小红书页面 DOM 中真实挂载的笔记卡片节点（排除插件自身 UI）
   */
  function findNoteCardElement(noteId) {
    if (!noteId) return null;
    const targetId = String(noteId).toLowerCase();
    const cards = document.querySelectorAll('section.note-item, [class*="note-item"]');
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (card.closest('#rn-sidepanel, #rn-stack-overlay, #rn-undo-container, .rn-panel')) continue;
      const links = card.querySelectorAll('a[href]');
      for (let j = 0; j < links.length; j++) {
        const a = links[j];
        const href = a.getAttribute('href') || a.href || '';
        if (C.extractNoteId(href) === targetId) {
          // 优先选取 a.cover 或 a.title，这是 Vue 绑定的主点击响应节点
          const cover = card.querySelector('a.cover');
          if (cover) return cover;
          const title = card.querySelector('a.title');
          if (title) return title;
          return a;
        }
      }
    }
    return null;
  }

  /**
   * 预览笔记（方案 B+：以独立原生悬浮小窗口 popup 在原窗口上方打开，不开新标签页）
   * 彻底避免触发小红书整页重载、标签栏拥挤混乱或跳往 /explore 发现页！
   */
  function openNoteInPopup(noteId, noteUrl) {
    if (!noteId) return false;

    let token = (state.xsecTokens && state.xsecTokens[noteId]) || C.extractXsecToken(noteUrl || '') || '';
    if (!token) {
      const el = findNoteCardElement(noteId);
      if (el) {
        token = C.extractXsecToken(el.getAttribute('href') || el.href || '');
        if (token && state.xsecTokens) state.xsecTokens[noteId] = token;
      }
    }
    const finalUrl = C.buildNoteUrl(noteId, token);
    if (finalUrl) {
      // 动态计算居中悬浮坐标与尺寸，呈现宽度适宜、完整展示图文与评论的小红书轻量查看窗口
      const availW = window.screen.availWidth || 1400;
      const availH = window.screen.availHeight || 900;
      const width = Math.min(1000, Math.max(860, Math.round(availW * 0.65)));
      const height = Math.min(920, Math.max(680, Math.round(availH * 0.9)));
      const left = Math.max(0, Math.round((availW - width) / 2));
      const top = Math.max(0, Math.round((availH - height) / 2));
      const features = 'popup=yes,width=' + width + ',height=' + height + ',top=' + top + ',left=' + left + ',scrollbars=yes,resizable=yes';
      
      // 使用固定窗口名称 'rn_preview_popup'，多次点击时会在同一个浮动窗口内平滑切换展示，绝不乱堆叠窗口！
      window.open(finalUrl, 'rn_preview_popup', features);
      return true;
    }
    return false;
  }

  function suspendStackViewAndPreview(noteId, noteUrl) {
    if (!noteId) return;
    openNoteInPopup(noteId, noteUrl);
  }

  function previewNote(noteId, noteUrl, fromStack) {
    return openNoteInPopup(noteId, noteUrl);
  }

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || typeof msg.type !== 'string' || msg.type.indexOf('RN_') !== 0) return;

    if (msg.type === 'RN_STATE' || msg.type === 'RN_GET_STATE') {
      if (msg.type === 'RN_GET_STATE' && state.settings.keyword && notePanelActivity()) refreshPageCards();
      syncDomCardsToCandidates();
      sendResponse({ ok: true, state: fullPublicState() });
      return;
    }
    if (msg.type === 'RN_REFRESH_CACHE') {
      reminder.paused = null;
      abortActiveScan('刷新独立缓存');
      state.modeCache = { uncollect: [], unlike: [] };
      state.modeSelected = { uncollect: new Map(), unlike: new Map() };
      syncActiveModePointers();
      tabTransitionLock = false;
      tabTransitionStaleIds.clear();
      clearPageCards();
      syncDomCardsToCandidates();
      refreshPageCards();
      broadcastState();
      log('已清空所有独立缓存，当前已纯净重载页面卡片', 'ok');
      sendResponse({ ok: true, state: fullPublicState() });
      return;
    }
    if (msg.type === 'RN_ACTION') {
      const action = msg.action;
      if (action === 'start') startRun();
      else if (action === 'stop') requestStop();
      else if (action === 'scan') scanOnly();
      else if (action === 'undo') undoRun(msg);
      else if (action === 'diagnose') {
        diagnose().then(function (report) {
          sendResponse({ ok: true, state: fullPublicState(), report: report });
        });
        return true;
      }
      sendResponse({ ok: true, state: fullPublicState() });
      return;
    }
    if (msg.type === 'RN_SET_MODE') {
      setMode(msg.mode);
      if (stackState.open) {
        syncStackListToFilter({
          keyword: msg.keyword,
          tag: msg.tag,
          ids: msg.ids,
        });
      }
      sendResponse({ ok: true, state: fullPublicState() });
      return;
    }
    if (msg.type === 'RN_SYNC_STACK_FILTER') {
      const keyword = typeof msg.keyword === 'string' ? msg.keyword.trim().slice(0, 200) : undefined;
      const changed = keyword !== undefined && state.settings.keyword !== keyword;
      if (changed) {
        state.settings.keyword = keyword;
        state.anchorId = null;
        saveSettings();
      }
      syncStackListToFilter({ keyword, tag: msg.tag, ids: msg.ids });
      const reconnected = keyword && notePanelActivity();
      if (changed) afterSelectionChange();
      else if (reconnected) refreshPageCards();
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'RN_SET_KEYWORD') {
      notePanelActivity();
      const newKw = String(msg.keyword || '').slice(0, 200);
      const kwChanged = state.settings.keyword !== newKw || stackState.filter.keyword !== newKw.trim();
      state.settings.keyword = newKw;
      saveSettings();
      state.anchorId = null;
      afterSelectionChange();
      if (stackState.open && kwChanged) syncStackListToFilter({ keyword: newKw });
      sendResponse({ ok: true, state: fullPublicState() });
      return;
    }
    if (msg.type === 'RN_FILTER_CLEARED') {
      state.settings.keyword = '';
      saveSettings();
      state.anchorId = null;
      afterSelectionChange();
      if (stackState.open) syncStackListToFilter({ keyword: '', ids: null });
      sendResponse({ ok: true, state: fullPublicState() });
      return;
    }
    if (msg.type === 'RN_TOGGLE_SELECTION') {
      const note = noteById(msg.noteId) || pageNoteFor(msg.noteId) || { id: msg.noteId, title: '' };
      toggleSelection(note, !!msg.shiftKey, {
        order: pageCardIds(),
        lookup: function (x) { return pageNoteFor(x) || noteById(x) || { id: x, title: '' }; },
      });
      if (stackState.open) syncStackListToFilter();
      sendResponse({ ok: true, state: fullPublicState() });
      return;
    }
    if (msg.type === 'RN_SELECT_ALL_VISIBLE') {
      if (typeof msg.keyword === 'string') {
        state.settings.keyword = msg.keyword.slice(0, 200);
      }
      selectAllVisible(Array.isArray(msg.ids) ? msg.ids : null);
      if (stackState.open) syncStackListToFilter();
      sendResponse({ ok: true, state: fullPublicState() });
      return;
    }
    if (msg.type === 'RN_INVERT_VISIBLE') {
      invertVisible(Array.isArray(msg.ids) ? msg.ids : null);
      if (stackState.open) syncStackListToFilter();
      sendResponse({ ok: true, state: fullPublicState() });
      return;
    }
    if (msg.type === 'RN_CLEAR_SELECTION') {
      clearSelection();
      if (stackState.open) syncStackListToFilter();
      sendResponse({ ok: true, state: fullPublicState() });
      return;
    }
    if (msg.type === 'RN_UPDATE_SETTINGS') {
      const previous = state.settings;
      const updated = C.clampSettings({ ...previous, ...msg.settings });
      state.settings = updated;
      saveSettings().then(ok => {
        if (!ok && state.settings === updated) state.settings = previous;
        applyTheme();
        broadcastState();
        sendResponse({ ok, state: fullPublicState() });
      });
      return true;
    }
    if (msg.type === 'RN_CLEAR_RECORDS') {
      clearRecords();
      sendResponse({ ok: true, state: fullPublicState() });
      return;
    }
    if (msg.type === 'RN_OPEN_STACK_VIEW') {
      const res = openStackView(msg);
      sendResponse({
        ok: !!(res && res.ok),
        count: (res && res.count) || 0,
        reason: (res && res.reason) || '',
        state: fullPublicState(),
      });
      return;
    }
    if (msg.type === 'RN_STACK_SHORTCUT') {
      sendResponse({ ok: handleStackShortcut(msg.key, msg.repeat) });
      return;
    }
    if (msg.type === 'RN_CLOSE_STACK_VIEW') {
      if (stackState.open) closeStackView();
      sendResponse({ ok: true, state: fullPublicState() });
      return;
    }
    if (msg.type === 'RN_PREVIEW_NOTE') {
      const ok = previewNote(msg.noteId, msg.url);
      sendResponse({ ok: ok, state: fullPublicState() });
      return;
    }
    if (!localBuild) return;
    if (msg.type === 'RN_PREVIEW_FAREWELL') {
      sendResponse(previewSequence(msg.effect));
      return;
    }
    if (msg.type === 'RN_PREVIEW_OOLO') {
      const result = previewOolo(msg.scene);
      if (!result.ok || !reminderScenes.includes(msg.scene)) {
        sendResponse(result);
        return;
      }
      // 等布局完成，验证按钮确实能在视口内点到，再让侧栏推进场景。
      const bubble = reminder.node;
      setTimeout(() => {
        const button = bubble.querySelector('button');
        const box = button.getBoundingClientRect();
        const hit = bubble.isConnected && box.width > 0 && box.height > 0 &&
          bubble.getRootNode().elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        if (hit === button) sendResponse(result);
        else sendResponse({ ok: false, reason: '网页未显示收藏提醒，请刷新小红书页面后再试' });
      }, 400);
      return true;
    }
    if (msg.type === 'RN_PREVIEW_MILESTONE') {
      if (!PROFILE_RE.test(location.pathname)) {
        sendResponse({ ok: false, reason: '请切换到小红书个人主页再预览里程碑' });
        return;
      }
      const story = C.MILESTONES.find(m => m.count === msg.milestone?.count);
      if (!story) return sendResponse({ ok: false, reason: '未知里程碑' });
      showPageMilestoneModal(story, story.count);
      sendResponse({ ok: true, state: fullPublicState() });
      return;
    }
  });

  /* ============================ 生命周期 ============================ */

  let lastKnownUrl = location.href;

  function onUrlChange() {
    if (location.href !== lastKnownUrl) {
      lastKnownUrl = location.href;

      try {
        const savedOrigin = sessionStorage.getItem('rn_preview_origin');
        const savedTime = parseInt(sessionStorage.getItem('rn_preview_time') || '0', 10);
        if (savedOrigin && (Date.now() - savedTime < 180000)) {
          const isHomeExplore = location.pathname === '/explore' || location.pathname === '/explore/' || location.pathname === '/';
          if (isHomeExplore) {
            sessionStorage.removeItem('rn_preview_origin');
            sessionStorage.removeItem('rn_preview_time');
            location.replace(savedOrigin);
            return;
          }
        }
      } catch (e) {}

      if (activeModalPreview || stackSuspended) {
        const isHomeExplore = location.pathname === '/explore' || location.pathname === '/explore/' || location.pathname === '/';
        if (isHomeExplore && originProfileUrl) {
          // 彻底阻断关闭笔记后小红书单页路由误跳首页的异常行为，立即纠偏回个人主页
          location.replace(originProfileUrl);
          return;
        }
        if (stackSuspended) {
          // 如果是在叠卡挂起预览期间发生的 URL 回滚（例如从 /explore/<id> 返回到 /user/profile），
          // 立即触发 resumeStackView 并退出，坚决不重置卡片缓存！
          resumeStackView();
          return;
        }
      }

      if (isModalOverlayRoute()) {
        // 仍在原生详情弹窗路由中，跳过主页的 Tab 重置与 DOM 卡片重新读取
        return;
      }

      const detected = getPageActualTabType();
      if (detected && detected !== currentScannedTabType) {
        beginTabTransition(detected);
      }
      syncModeWithActiveTab();

      // 切 Tab / URL 变化时，切换至对应模式的独立缓存
      syncActiveModePointers();
      state.anchorId = null;
      clearPageCards();
      broadcastState();

      if (!isOwnNotesPage() && detected) {
        const urlGen = tabSwitchGeneration;
        waitForCards(3000, detected).then(function (success) {
          if (tabSwitchGeneration !== urlGen || !success) return;
          if (syncDomCardsToCandidates()) broadcastState();
          refreshPageCards();
        });
      }
    }
  }

  /* 收藏提醒只使用页面已渲染的数据，关闭叠卡后沿用内存中的原队列。 */
  const DAY = 86400000;
  const reminder = { since: 0, used: 0, shown: 0, enabled: true, paused: null, node: null };
  const reminderKeys = ['rn:installedAt', 'rn:lastUse', 'rn:lastReminder', 'rn:reminders', 'rn:savedTotal'];

  function updateReminderPrefs(values) {
    if ('rn:savedTotal' in values) reminder.snapshot = values['rn:savedTotal'];
    if ('rn:installedAt' in values) reminder.since = values['rn:installedAt'];
    if ('rn:lastUse' in values) {
      reminder.used = values['rn:lastUse'] || 0;
      if (reminder.used > reminder.paused?.at) reminder.paused = null;
      if (reminder.node) hideReminder();
    }
    if ('rn:lastReminder' in values) reminder.shown = values['rn:lastReminder'] || 0;
    if ('rn:reminders' in values) reminder.enabled = values['rn:reminders'] !== false;
    if (!reminder.enabled && !reminder.preview) hideReminder();
  }

  function recordUse() {
    hideReminder();
    reminder.used = Date.now();
    quietly(chrome.storage.local.set({ 'rn:lastUse': reminder.used }));
  }

  // 页面路由和个人资料都可能指向其他人，必须和导航栏中的「我」一致。
  function myProfilePath() {
    const link = Array.from(document.querySelectorAll('a[href*="/user/profile/"]')).find(a =>
      (a.innerText || a.textContent).trim() === '我' && a.origin === location.origin &&
      /^\/user\/profile\/[0-9a-f]{24}\/?$/i.test(a.pathname) &&
      !a.closest('#userPageContainer, .note-item, .note-detail-mask'));
    return link?.pathname.replace(/\/$/, '') || '';
  }

  function onMyProfile() {
    return PROFILE_RE.test(location.pathname) && location.pathname.replace(/\/$/, '') === myProfilePath();
  }

  function feedPage() {
    if (/^\/(?:explore\/?)?$/.test(location.pathname)) return 'home';
    return /^\/search_result\/?$/.test(location.pathname) ? 'search' : '';
  }

  function readingOrTyping() {
    return document.activeElement?.matches('input, textarea, [contenteditable="true"]') ||
      document.querySelector('.note-detail-mask, [role="dialog"][aria-modal="true"]') ||
      Array.from(document.querySelectorAll('video')).some(video => !video.paused && !video.ended);
  }

  // 只缓存最近一个账号的数字。离开个人主页后用「上次」标明数据时效。
  function rememberTotal() {
    if (!reminder.enabled || !state.mounted || !PROFILE_RE.test(location.pathname) ||
        state.running || document.hidden || !onMyProfile()) return;
    const total = savedTotal();
    if (total == null) return;
    const owner = location.origin + myProfilePath();
    const old = reminder.snapshot;
    if (old?.owner === owner && old.total === total && Date.now() - old.at < 300000) return;
    reminder.snapshot = { owner, total, at: Date.now() };
    quietly(chrome.storage.local.set({ 'rn:savedTotal': reminder.snapshot }));
  }

  function recentTotal() {
    const cached = reminder.snapshot;
    if (!cached || cached.owner !== location.origin + myProfilePath() ||
        Date.now() < cached.at || Date.now() - cached.at >= DAY) return null;
    return cached.total;
  }

  // 首页和搜索页不挂载勾选框、叠卡或个人主页事件。
  function feedReminderHost() {
    const host = document.createElement('div');
    host.id = 'rn-feed-reminder';
    host.style.cssText = 'position:fixed;inset:0;width:0;height:0;z-index:2147483600;pointer-events:none';
    host.dataset.theme = resolveEffectiveTheme(state.settings.appearance);
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = globalThis.RNReminderStyle;
    root.appendChild(style);
    reminder.feedHost = host;
    return { host, root };
  }

  async function goToCollections(owner) {
    // 打开侧栏必须保留按钮点击产生的用户手势。导航后只允许同一标签页消费一次。
    quietly(chrome.runtime.sendMessage({ type: 'RN_OPEN_SIDE_PANEL' }));
    const request = await chrome.runtime.sendMessage({ type: 'RN_REQUEST_COLLECTION_READ', owner });
    if (request?.ok && feedPage() && owner === myProfilePath() && location.pathname === reminder.path) {
      location.assign(owner + '?tab=fav&subTab=note');
    }
  }

  async function continueCollectionRead() {
    if (!onCollectionRoute()) return;
    const result = await chrome.runtime.sendMessage({ type: 'RN_TAKE_COLLECTION_READ' });
    if (!result?.owner) return;
    const valid = () => onCollectionRoute() && location.pathname === result.owner && !state.running && !stackState.open;
    for (let i = 0; i < 40 && valid(); i++) {
      if (onMyProfile() && detectTabFromText(activeTabEl()?.textContent) === 'collect') {
        syncModeWithActiveTab();
        syncActiveModePointers();
        if (state.settings.mode === 'uncollect') await scanOnly();
        return;
      }
      await sleep(250);
    }
    if (valid()) showToast('收藏页尚未就绪，请在侧栏点击读取', 3000);
  }

  function onCollectionRoute() {
    return PROFILE_RE.test(location.pathname) && new URLSearchParams(location.search).get('tab') === 'fav';
  }

  function savedTotal() {
    for (const group of document.querySelectorAll('#userPageContainer .sub-tab-list')) {
      if (!/专辑/.test(group.textContent)) continue;
      for (const tab of group.querySelectorAll('.reds-tab-item')) {
        const match = tab.textContent.trim().match(/^笔记\s*[・·]\s*([\d,]+)$/);
        if (match) return Number(match[1].replace(/,/g, ''));
      }
    }
    return null;
  }

  function availableNotes() {
    const done = new Set(state.processed.uncollect);
    return state.candidates.filter(n => n.id && !done.has(n.id) && !isOwnNote(n));
  }

  function reminderKind() {
    const now = Date.now();
    if (!reminder.enabled || !reminder.since || document.hidden || (!state.mounted && !feedPage()) ||
        state.sidepanelConnected || state.running || state.scanning || state.selected.size ||
        stackState.open || activeModalPreview || stackSuspended || currentStory ||
        isModalOverlayRoute() || now - reminder.shown < 7 * DAY) return '';
    const paused = reminder.paused;
    const resume = paused && paused.generation === tabSwitchGeneration && paused.path === location.pathname;
    const idle = now - (reminder.used || reminder.since);
    const due = idle >= (reminder.used ? 14 : 3) * DAY;
    if (!due && (!resume || now - paused.at < 30 * 60000)) return '';
    if (readingOrTyping()) return '';
    if (feedPage()) {
      if (!due || !myProfilePath() || recentTotal() === 0) return '';
      return reminder.used ? 'return' : 'first';
    }
    if (!onMyProfile()) return '';
    const tab = getPageActualTabType();
    if (tab !== 'notes' && tab !== 'collect') return '';
    if (tab === 'collect') {
      if (tabTransitionLock || state.settings.mode !== 'uncollect') return '';
      const notes = availableNotes();
      if (resume && notes.some(n => n.id === stackState.list[stackState.index]?.id)) return 'resume';
      if (due && notes.length >= 10) return 'ten';
      if (state.candidates.length) return '';
    }
    if (!due || savedTotal() === 0) return '';
    return reminder.used ? 'return' : 'first';
  }

  function hideReminder() {
    clearTimeout(reminder.timer);
    clearTimeout(reminder.expiry);
    reminder.timer = null;
    if (!reminder.node) return;
    globalThis.RNOolo?.show(reminder.node.querySelector('.art'), null);
    reminder.node.remove();
    reminder.feedHost?.remove();
    reminder.feedHost = null;
    reminder.node = null;
    reminder.preview = false;
  }

  async function acceptReminder(kind) {
    if (!reminder.node) return;
    hideReminder();
    if (state.running || stackState.open || isModalOverlayRoute() || location.pathname !== reminder.path ||
        !reminder.owner || reminder.owner !== myProfilePath()) return;
    if (feedPage()) return goToCollections(reminder.owner);
    if (!onMyProfile() || getPageActualTabType() !== reminder.tab) return;
    if (kind === 'ten' || kind === 'resume') {
      if (getPageActualTabType() !== 'collect' || state.settings.mode !== 'uncollect') {
        return showToast('请先切换到「收藏」并读取笔记', 3000);
      }
      const notes = availableNotes();
      if (kind === 'resume' && (!reminder.paused || !notes.some(n => n.id === stackState.list[stackState.index]?.id))) {
        return showToast('暂无可继续的进度，请先在叠卡中翻几篇再退出', 3000);
      }
      const ids = kind === 'resume' ? stackState.list.map(n => n.id) :
        shuffleList(notes).slice(0, 10).map(n => n.id);
      if (kind === 'ten' && ids.length < 10) return showToast('可回顾的收藏不足 10 篇，请重新读取');
      openStackView({ ids, tag: 'all', keyword: '', reminderDeck: true, resume: kind === 'resume' });
      return;
    }
    quietly(chrome.runtime.sendMessage({ type: 'RN_OPEN_SIDE_PANEL' }));
    const path = location.pathname;
    const ready = await ensureTab('收藏');
    if (location.pathname !== path || !onMyProfile() || state.running) return;
    if (!ready || getPageActualTabType() !== 'collect') return showToast('请切换到「收藏」后点击读取');
    syncModeWithActiveTab();
    syncActiveModePointers();
    if (state.settings.mode === 'uncollect') await scanOnly();
  }

  function showReminder(kind, preview = false) {
    const page = feedPage();
    const total = page ? recentTotal() : savedTotal();
    const [message, action] = {
      first: [total >= 500 ? '已经收藏了 ' + total + ' 篇笔记，要一起整理吗？' : '你的收藏夹里，藏着多少被遗忘的宝藏？', '去读取收藏'],
      return: ['好久不见，要一起看看最近的收藏吗？', '重新读取收藏'],
      ten: ['攒了好多宝藏，今天翻 10 篇？', '随机翻 10 篇'],
      resume: ['上次还没翻完呢，要继续吗？', '继续回顾'],
    }[kind];
    const node = document.createElement('aside');
    node.id = 'rn-reminder';
    node.setAttribute('aria-label', 'RedNote Manager 收藏提醒');
    node.innerHTML = '<div class="art"></div><div><strong><i class="rn-brand-icon" aria-hidden="true"></i>RedNote Manager</strong><p aria-live="polite"></p>' +
      '<button type="button"></button><button type="button">下次再说</button>' +
      '<button type="button" class="rn-dismiss" aria-label="关闭提醒">×</button></div>';
    node.querySelector('.rn-dismiss').onclick = hideReminder;
    node.querySelector('p').textContent = page && total >= 500
      ? '上次看到你收藏了 ' + total + ' 篇笔记，要一起整理吗？' : message;
    const [go, later] = node.querySelectorAll('button');
    go.textContent = page ? '去看看' : action;
    go.onclick = () => {
      if (reminder.node !== node) return;
      acceptReminder(kind).catch(() => showToast('无法启动，请刷新个人主页后重试', 3000));
    };
    later.onclick = hideReminder;
    node.onkeydown = e => { if (e.key === 'Escape') hideReminder(); };
    const expire = () => { reminder.expiry = setTimeout(hideReminder, 15000); };
    node.onmouseenter = node.onfocusin = () => clearTimeout(reminder.expiry);
    node.onmouseleave = node.onfocusout = e => {
      clearTimeout(reminder.expiry);
      if (e.type === 'focusout' ? !node.matches(':hover') && !node.contains(e.relatedTarget) :
          !node.matches(':focus-within')) expire();
    };
    reminder.node = node;
    reminder.preview = preview;
    reminder.path = location.pathname;
    reminder.owner = myProfilePath();
    reminder.tab = page || getPageActualTabType();
    // SPA 重绘或切换扩展版本后，原来的 ShadowRoot 仍可写入，但可能已经离开文档。
    const { host, root } = page ? feedReminderHost() : state.els;
    if (!host.isConnected) (document.body || document.documentElement).appendChild(host);
    root.appendChild(node);
    globalThis.RNOolo?.show(node.querySelector('.art'), 'idle', 76);
    if (!node.isConnected || (node.checkVisibility && !node.checkVisibility({ checkVisibilityCSS: true }))) {
      hideReminder();
      return false;
    }
    if (!preview) {
      reminder.shown = Date.now();
      quietly(chrome.storage.local.set({ 'rn:lastReminder': reminder.shown }));
    }
    expire();
    return true;
  }

  function checkReminder() {
    if (reminder.node) {
      if (state.running || (!reminder.preview && (state.sidepanelConnected || state.selected.size)) || stackState.open ||
          document.hidden || isModalOverlayRoute() || location.pathname !== reminder.path ||
          (feedPage() || getPageActualTabType()) !== reminder.tab || reminder.owner !== myProfilePath() ||
          (!reminder.preview && readingOrTyping())) hideReminder();
      return;
    }
    if (reminder.timer || !reminderKind()) return;
    const route = location.href;
    reminder.timer = setTimeout(() => {
      reminder.timer = null;
      const kind = reminderKind();
      if (kind && location.href === route) showReminder(kind);
    }, feedPage() === 'search' ? 9000 : 3500);
  }

  function tick() {
    try {
      const savedOrigin = sessionStorage.getItem('rn_preview_origin');
      const savedTime = parseInt(sessionStorage.getItem('rn_preview_time') || '0', 10);
      if (savedOrigin && (Date.now() - savedTime < 180000)) {
        const isHomeExplore = location.pathname === '/explore' || location.pathname === '/explore/' || location.pathname === '/';
        if (isHomeExplore) {
          sessionStorage.removeItem('rn_preview_origin');
          sessionStorage.removeItem('rn_preview_time');
          location.replace(savedOrigin);
          return;
        }
      }
    } catch (e) {}

    if ((activeModalPreview || stackSuspended) && originProfileUrl) {
      const isHomeExplore = location.pathname === '/explore' || location.pathname === '/explore/' || location.pathname === '/';
      if (isHomeExplore) {
        location.replace(originProfileUrl);
        return;
      }
    }
    const isModalOverlay = isModalOverlayRoute();
    const onProfile = PROFILE_RE.test(location.pathname);
    if (onProfile && !state.mounted) {
      mount();
    } else if (!onProfile && !stackSuspended && !activeModalPreview && !isModalOverlay && state.mounted) {
      unmount();
    }
    if (onProfile) rememberTotal();
    checkReminder();
    if ((onProfile || (state.mounted && (stackSuspended || activeModalPreview || isModalOverlay))) && state.mounted) {
      if (!stackSuspended && !activeModalPreview && !isModalOverlay) {
        onUrlChange();
        syncModeWithActiveTab();
        if (!isOwnNotesPage() && !tabTransitionLock) {
          if (syncDomCardsToCandidates()) {
            broadcastState();
            if (stackState.open) syncStackListToFilter();
          }
          refreshPageCards();
        }
      }
    }
  }

  window.addEventListener('popstate', onUrlChange);

  (async function boot() {
    try {
      const savedOrigin = sessionStorage.getItem('rn_preview_origin');
      const savedTime = parseInt(sessionStorage.getItem('rn_preview_time') || '0', 10);
      if (savedOrigin && (Date.now() - savedTime < 180000)) {
        const isHomeExplore = location.pathname === '/explore' || location.pathname === '/explore/' || location.pathname === '/';
        if (isHomeExplore) {
          sessionStorage.removeItem('rn_preview_origin');
          sessionStorage.removeItem('rn_preview_time');
          location.replace(savedOrigin);
          return;
        }
      }
    } catch (e) {}

    await loadStorage();
    applyTheme();
    updateMyProfileInfo();
    quietly(detectMyUserInfo());
    quietly(syncPageTokens());

    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area === 'local') {
          for (const key of reminderKeys) {
            if (changes[key]) updateReminderPrefs({ [key]: changes[key].newValue });
          }
        }
        if (area === 'local' && changes[KEY_AI_TAGS]) {
          state.aiTags = changes[KEY_AI_TAGS].newValue || {};
          if (stackState.open) renderStackCard();
        }
        if (area === 'local' && changes[KEY_SETTINGS]) {
          const next = changes[KEY_SETTINGS].newValue;
          if (next && next.appearance !== (state.settings && state.settings.appearance)) {
            state.settings = C.clampSettings(Object.assign({}, state.settings, next));
            applyTheme();
          }
        }
      });
    }

    if (typeof window !== 'undefined' && window.matchMedia) {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      const handleSysTheme = function () {
        if (!state.settings || state.settings.appearance === 'auto') {
          applyTheme();
        }
      };
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', handleSysTheme);
      } else if (typeof mql.addListener === 'function') {
        mql.addListener(handleSysTheme);
      }
    }
    tick();
    quietly(continueCollectionRead());
    syncDomCardsToCandidates();
    broadcastState();
    // SPA 路由跳转不会触发 load，用轮询兜住
    setInterval(tick, 1200);
    if (state.mounted) {
      log('就绪：卡片左上角可直接勾选；或展开 Chrome 原生侧边栏批量操作', 'info');
    }
  })();

  // 挂载至全局便于控制台调试与自检
  globalThis.__rnManager = {
    state: state,
    scan: scanCards,
    start: startRun,
    stop: requestStop,
    diagnose: diagnose,
    candidates: function () { return state.candidates.slice(); },
    visible: function () { return visibleCandidates().slice(); },
    selection: function () { return Array.from(state.selected.keys()); },
    selectAll: selectAllVisible,
    invert: invertVisible,
    clearSelection: clearSelection,
    fullPublicState: fullPublicState,
    stack: {
      open: openStackView,
      close: closeStackView,
      next: nextStackCard,
      prev: prevStackCard,
      execute: executeStackAction,
      state: stackState,
    },
  };
})();
