/*
 * RedNote Manager · Chrome 原生侧边栏脚本
 * ---------------------------------------------------------------
 * 职责：
 *   - 作为主交互界面，展示统计看板、搜索筛选、候选列表与实时日志
 *   - 与当前激活的小红书标签页 content.js 通信，双向同步勾选状态
 */
'use strict';

const C = globalThis.RNCore;
const RNAI = globalThis.RNAI;
const localBuild = C.isDevBuild(chrome.runtime.getManifest?.());
const $ = (id) => document.getElementById(id);
const $$ = (sel) => Array.prototype.slice.call(document.querySelectorAll(sel));

const CUP_SVG_INLINE = '<svg class="rn-cup-icon rn-cup-inline" width="16" height="16" aria-hidden="true"><use href="#rn-tea-cup"/></svg>';

let activeTabId = null;
let pollTimer = null;
let lastState = null;
let settingsOpen = false;
let aiTagsCache = {};
const aiPendingIds = new Set();
let activeTagFilter = 'all';
let isAiAnalyzing = false;
let showProcessedNotes = false;
let sidepanelPort = null;
let connectedTabId = null;
let listRenderLimit = 200;
let currentAppearance = 'auto';
const fixedEmptyQuotes = {};
let composingQuery = null;
let lastSyncedStackSig = '';
let pendingFilter = null;

// 搜索词、标签和命中 ID 属于同一次筛选，合并发送，避免用新词配旧卡组。
function syncCurrentFilterToStack(query, visible) {
  if (!lastState || composingQuery !== null) return;
  const tag = activeTagFilter;
  const ids = (query || tag !== 'all') ? visible.map(n => n.id) : null;
  const signature = JSON.stringify([activeTabId, lastState.mode, query, tag, ids]);
  if (pendingFilter?.signature === signature) return;
  clearTimeout(pendingFilter?.timer);
  pendingFilter = null;
  if (lastState.stackOpen && signature === lastSyncedStackSig) return;

  const request = { signature };
  pendingFilter = request;
  request.timer = setTimeout(async function () {
    lastSyncedStackSig = '';
    try {
      const result = await sendToTab('RN_SYNC_STACK_FILTER', { keyword: query, tag, ids });
      if (pendingFilter === request && result?.ok && lastState?.stackOpen) {
        lastSyncedStackSig = signature;
      }
    } finally {
      if (pendingFilter === request) pendingFilter = null;
    }
  }, 120);
}

/* ============================ 外观主题管理 (Light / Dark / Auto) ============================ */

function getSystemTheme() {
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function resolveEffectiveTheme(appearance) {
  if (appearance === 'light') return 'light';
  if (appearance === 'dark') return 'dark';
  return getSystemTheme();
}

function applyAppearance(appearance) {
  currentAppearance = appearance || 'auto';
  const effective = resolveEffectiveTheme(currentAppearance);
  document.documentElement.setAttribute('data-appearance', currentAppearance);
  document.documentElement.setAttribute('data-theme', effective);
}

// 监听系统主题偏好变化（仅在 auto 模式下动态生效）
if (window.matchMedia) {
  const mql = window.matchMedia('(prefers-color-scheme: dark)');
  const handleThemeChange = function () {
    if (currentAppearance === 'auto') {
      applyAppearance('auto');
    }
  };
  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', handleThemeChange);
  } else if (typeof mql.addListener === 'function') {
    mql.addListener(handleThemeChange);
  }
}

// 脚本载入时第一时间从本地存储获取主题，杜绝界面初次渲染时的深浅色闪烁
try {
  if (chrome && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get('rn:settings', function (res) {
      const s = res && res['rn:settings'];
      if (s && s.appearance) {
        applyAppearance(s.appearance);
      } else {
        applyAppearance('auto');
      }
    });
  } else {
    applyAppearance('auto');
  }
} catch (e) {
  applyAppearance('auto');
}

function syncPreviewShortcut() {
  if (!localBuild) return;
  try {
    sidepanelPort?.postMessage({ type: 'RN_PREVIEW_SHORTCUT_ENABLED', enabled: settingsOpen });
  } catch (e) { /* 下一次建立连接时重新同步 */ }
}

function ensurePortConnection(tabId) {
  if (typeof tabId !== 'number') return;
  if (sidepanelPort && connectedTabId === tabId) return;
  if (sidepanelPort) {
    try { sidepanelPort.disconnect(); } catch (e) {}
    sidepanelPort = null;
  }
  try {
    if (chrome.tabs && chrome.tabs.connect) {
      const port = chrome.tabs.connect(tabId, { name: 'rn-sidepanel' });
      sidepanelPort = port;
      connectedTabId = tabId;
      port.onMessage?.addListener(msg => {
        if (port !== sidepanelPort || tabId !== activeTabId || !settingsOpen) return;
        if (localBuild && msg.type === 'RN_PREVIEW_SHORTCUT' && $('rn-sponsor-modal').hidden) {
          globalThis.previewMilestone();
        }
      });
      syncPreviewShortcut();
      port.onDisconnect.addListener(function () {
        if (chrome.runtime && chrome.runtime.lastError) {
          // 消费掉非活跃页面的断开错误，防止控制台打印噪声
        }
        if (sidepanelPort === port) sidepanelPort = null;
      });
    }
  } catch (e) {
    sidepanelPort = null;
  }
}

/* ============================ 与当前标签页通信 ============================ */

let isInjecting = false;

// 侧栏属于一个浏览器窗口。即使预览小窗获得焦点，仍查询原窗口的活动标签。
let panelWindowId = null;
let stateRequestId = 0;

async function getActiveTab() {
  const scope = panelWindowId === null ? { currentWindow: true } : { windowId: panelWindowId };
  const [tab] = await chrome.tabs.query({ active: true, ...scope });
  if (tab && typeof tab.windowId === 'number') {
    if (panelWindowId === null) panelWindowId = tab.windowId;
    if (tab.windowId !== panelWindowId) return null;
  }
  return tab;
}

async function sendToTab(type, data, targetTab) {
  const tab = targetTab || await getActiveTab();
  if (!tab || typeof tab.id !== 'number') return null;
  const tabId = tab.id;
  if (activeTabId !== null && activeTabId !== tabId) return null;
  activeTabId = tabId;
  ensurePortConnection(tabId);
  try {
    const result = await chrome.tabs.sendMessage(tabId, Object.assign({ type }, data));
    return activeTabId === tabId ? result : null;
  } catch (e) {
    const msg = (e && e.message) || String(e);
    const isConnErr = msg.includes('Receiving end does not exist') || msg.includes('Could not establish connection');

    // 智能自愈：若因扩展刚重载/更新导致页面内容脚本未挂载，尝试动态无感补注并重试
    if (isConnErr && chrome.scripting && tab.url && /xiaohongshu\.com|rednote\.com/.test(tab.url) && !isInjecting) {
      isInjecting = true;
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['src/core.js', 'src/oolo.js', 'src/content/style.js', 'src/content/content.js'],
        });
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['src/page/bridge.js'],
          world: 'MAIN',
        });
        await new Promise(function (resolve) { setTimeout(resolve, 200); });
        if (activeTabId !== tabId) return null;
        ensurePortConnection(tabId);
        const retryRes = await chrome.tabs.sendMessage(tabId, Object.assign({ type }, data));
        return activeTabId === tabId ? retryRes : null;
      } catch (injectErr) {
        // 动态注入受阻时静默，降级至在侧边栏提供一键刷新指引
      } finally {
        isInjecting = false;
      }
    }

    if (!isConnErr) {
      console.warn('[RedNote Sidepanel] 发送消息异常:', e);
    }
    return null;
  }
}

async function requestState() {
  const requestId = ++stateRequestId;
  const tab = await getActiveTab();
  if (requestId !== stateRequestId) return;
  if (!tab || typeof tab.id !== 'number') {
    renderDisconnected('未找到激活的标签页');
    return;
  }
  activeTabId = tab.id;
  ensurePortConnection(activeTabId);

  const url = tab.url || '';
  const isXhs = /xiaohongshu\.com|rednote\.com/.test(url);
  if (!isXhs) {
    renderDisconnected('当前不是小红书页面。<br>请在左侧浏览器中打开小红书（xiaohongshu.com）。');
    return;
  }

  const res = await sendToTab('RN_GET_STATE', null, tab);
  if (requestId !== stateRequestId || tab.id !== activeTabId) return;
  if (!res || !res.ok || !res.state) {
    renderDisconnected(
      '尚未检测到小红书页面就绪（插件刚更新或页面未连接）。<br>' +
      '<button id="rn-btn-reload-active-tab" class="rn-btn rn-mini" style="margin-top:8px;padding:4px 12px;font-size:12px;cursor:pointer;">🔄 刷新小红书页面重连</button>'
    );
    const reloadBtn = $('rn-btn-reload-active-tab');
    if (reloadBtn) {
      reloadBtn.onclick = function () {
        if (activeTabId && chrome.tabs && chrome.tabs.reload) {
          chrome.tabs.reload(activeTabId);
        }
      };
    }
    return;
  }

  applyState(res.state);
}

/* ============================ 状态渲染 ============================ */

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function titleOf(note) {
  const t = (note && note.title) || '未命名笔记';
  return t.length > 34 ? t.slice(0, 34) + '…' : t;
}

function getUnprocessedCandidates(st) {
  if (!st) return [];
  const list = Array.isArray(st.candidates) ? st.candidates : [];
  if (showProcessedNotes) return list;
  const mode = st.mode || 'uncollect';
  const processedSet = new Set((st.processed && st.processed[mode]) || []);
  if (processedSet.size === 0) return list;
  return list.filter(function (n) { return !processedSet.has(n.id); });
}

function getFilteredVisible(candidates, query, tagFilter) {
  let list = (candidates || []).slice();
  if (lastState && !showProcessedNotes) {
    const mode = lastState.mode || 'uncollect';
    const processedSet = new Set((lastState.processed && lastState.processed[mode]) || []);
    if (processedSet.size > 0) {
      list = list.filter(function (n) { return !processedSet.has(n.id); });
    }
  }
  if (query) {
    const terms = C.parseKeywords(query);
    list = list.filter(function (n) {
      return C.matchKeywords(n, terms);
    });
  }
  const tf = tagFilter !== undefined ? tagFilter : activeTagFilter;
  if (tf && tf !== 'all') {
    list = list.filter(n => C.matchesAiLabel(aiTagsCache[n.id], tf));
  }
  return list;
}

let disconnectTimer = null;

function renderDisconnected(message) {
  // 如果侧边栏当前已有正常展示的主页数据（lastState 存在），坚决不进行瞬间白屏重置！
  // 启动 500ms 宽容防抖缓冲，平滑过滤初生期 about:blank 与瞬间焦点切换导致的假断开
  if (lastState) {
    if (!disconnectTimer) {
      disconnectTimer = setTimeout(function () {
        disconnectTimer = null;
        executeRenderDisconnected(message);
      }, 500);
    }
    return;
  }
  executeRenderDisconnected(message);
}

const SCAN_BTN_TITLE_IDLE =
  '批量管理前需先读取页面数据：\n' +
  '• 点击【读取】：自动向下滚动页面并读取更多笔记\n' +
  '• 手动浏览：在小红书页面自主下滑浏览，笔记也会实时自动载入';

const SCAN_BTN_TITLE_BUSY = '点击停止当前自动读取/执行操作';

function executeRenderDisconnected(message) {
  lastState = null;
  stopCompanionRotation();
  $('rn-companion-banner').hidden = true;
  $('rn-batch-result').hidden = true;
  clearTimeout(pendingFilter?.timer);
  pendingFilter = null;
  lastSyncedStackSig = '';
  renderHeading(null, '–');
  logWasBusy = false;
  lastLogError = '';
  setLogExpanded(false);
  if ($('rn-s-sel')) $('rn-s-sel').textContent = '–';
  if ($('rn-s-ok')) $('rn-s-ok').textContent = '–';
  if ($('rn-s-fail')) $('rn-s-fail').textContent = '–';
  renderFilters([], '');
  if ($('rn-sel-count')) $('rn-sel-count').textContent = '已选 0';
  if ($('rn-bar')) $('rn-bar').style.width = '0%';
  if ($('rn-start')) $('rn-start').disabled = true;
  if ($('rn-stop')) $('rn-stop').disabled = true;
  if ($('rn-scan')) {
    $('rn-scan').disabled = true;
    $('rn-scan').textContent = '读取';
    $('rn-scan').className = 'rn-btn rn-mini rn-mode-scan-btn';
    $('rn-scan').title = SCAN_BTN_TITLE_IDLE;
  }
  if ($('rn-log-undo')) {
    $('rn-log-undo').disabled = true;
    $('rn-log-undo').hidden = true;
  }
  if ($('rn-list')) updateMarkup($('rn-list'), '<div class="rn-empty">' + message + '</div>');

  const alert = $('rn-alert');
  if (alert) {
    alert.innerHTML = message;
    alert.hidden = false;
  }
}

function applyAlert(st) {
  const alert = $('rn-alert');
  if (!alert) return;
  if (!st || !st.onProfile) {
    alert.innerHTML = '提示：当前不在你的个人主页。请进入「我的主页 → 收藏 / 赞过」后再操作。';
    alert.hidden = false;
  } else if (st.risk) {
    if (!$('rn-risk-cup')) alert.innerHTML = '<span id="rn-risk-cup"></span>⛔ 触发风控熔断，已停止！建议休息 30 分钟后再试。';
    globalThis.RNOolo?.show($('rn-risk-cup'), 'risk', 48);
    alert.hidden = false;
  } else if (st.isOwnNotes) {
    alert.innerHTML = '💡 当前在「我的笔记」（原创发布）页面。受安全保护不会读取您的原创笔记，请在左侧小红书切换至「收藏」或「赞过」列表。';
    alert.hidden = false;
  } else {
    alert.hidden = true;
  }
}

let tabHintTimer = null;
function showTabFollowHint(targetMode) {
  const alert = $('rn-alert');
  if (!alert) return;
  if (tabHintTimer) clearTimeout(tabHintTimer);
  const targetLabel = targetMode === 'unlike' ? '赞过' : '收藏';
  alert.innerHTML = '💡 侧边栏已锁定跟随小红书页面。请在左侧点击「' + targetLabel + '」标签进行切换';
  alert.hidden = false;
  alert.style.borderColor = 'rgba(255, 46, 77, 0.6)';
  tabHintTimer = setTimeout(function () {
    alert.style.borderColor = '';
    if (lastState) {
      applyAlert(lastState);
    } else {
      alert.hidden = true;
    }
  }, 3500);
}

/* ============================ 情感化伴随与成就里程碑 ============================ */

let companionTimer = null;
function startCompanionRotation() {
  if (companionTimer) return;
  updateCompanionText();
  companionTimer = setInterval(updateCompanionText, 7000);
}

function stopCompanionRotation() {
  if (companionTimer) {
    clearInterval(companionTimer);
    companionTimer = null;
  }
}

function updateCompanionText() {
  const el = $('rn-companion-text');
  if (!el) return;
  const quote = (typeof RNCore !== 'undefined' && RNCore.getEmotionQuote)
    ? RNCore.getEmotionQuote('cooldown')
    : '正在轻柔处理中… 给小红书服务器喘口气的机会 🍃';
  el.style.opacity = '0';
  setTimeout(function () {
    el.textContent = quote;
    el.style.opacity = '1';
  }, 200);
}

const dismissedResults = new Set();
function renderBatchFeedback(st, busy) {
  const stats = st.stats || {};
  const running = st.running && !st.scanning && stats.batch;
  $('rn-companion-banner').hidden = !running;
  if (running) {
    const done = stats.ok + stats.fail;
    globalThis.RNOolo?.show($('rn-working-cup'), stats.resting ? 'rest' : 'clean', 42, done / (stats.total || 1));
    $('rn-batch-phase').textContent = stats.resting ? '批次休息中' : '正在整理';
    $('rn-batch-count').textContent = done + ' / ' + stats.total + ' 篇';
    $('rn-batch-progress').max = stats.total;
    $('rn-batch-progress').value = done;
    startCompanionRotation();
  } else {
    stopCompanionRotation();
  }

  const result = st.batchResult;
  const card = $('rn-batch-result');
  card.hidden = busy || !result || result.mode !== st.mode || dismissedResults.has(result.id);
  if (card.hidden || card.dataset.batch === result.id) return;
  card.dataset.batch = result.id;
  globalThis.RNOolo?.show($('rn-result-cup'), result.quote && !st.risk ? 'done' : null, 44);
  card.classList.toggle('rn-complete', !!result.quote);
  $('rn-batch-title').textContent = result.status;
  const verb = st.mode === 'unlike' ? '已取消点赞' : '已取消收藏';
  $('rn-batch-summary').textContent = verb + ' ' + result.ok + ' 篇 · 失败 ' + result.fail + ' 篇 · 未处理 ' + result.remaining + ' 篇';
  $('rn-batch-quote').textContent = result.quote || '可展开操作日志查看详情。';
  $('rn-batch-tea').hidden = !result.quote;
}

function renderActivity(st) {
  const scene = st?.risk ? null : isAiAnalyzing ? 'classify' : st?.scanning ? 'read' : null;
  globalThis.RNOolo?.show($('rn-activity'), scene, 36);
}

function renderHeading(st, count) {
  renderActivity(st);
  const mode = st?.isOwnNotes ? 'notes' : st?.mode === 'unlike' ? 'unlike' : 'uncollect';
  $('rn-mode-banner').dataset.mode = mode;
  $('rn-mode-title').textContent = { notes: '我的笔记', unlike: '我赞过的', uncollect: '我的收藏' }[mode];
  $('rn-s-cand').textContent = count;
  $('rn-read-count').hidden = mode === 'notes' || isAiAnalyzing;
}

function showClassificationProgress(done, total) {
  renderActivity(lastState);
  const progress = $('rn-ai-progress');
  const status = $('rn-ai-status');
  progress.hidden = status.hidden = !isAiAnalyzing;
  $('rn-read-count').hidden = isAiAnalyzing || !!lastState?.isOwnNotes;
  if (!isAiAnalyzing) return;
  if (total) {
    progress.max = total;
    progress.value = done;
    status.textContent = done.toLocaleString('zh-CN') + ' / ' + total.toLocaleString('zh-CN');
  } else {
    progress.removeAttribute('value');
    status.textContent = '整理主标签…';
  }
}

function applyState(st) {
  if (!st) return;
  if (disconnectTimer) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }
  lastState = st;

  const s = st.settings || {};
  const isRunning = !!st.running;

  // 顶部提示
  applyAlert(st);

  // 候选与统计（已处理的笔记不进入候选与已读取计数）
  const allCandidates = Array.isArray(st.candidates) ? st.candidates : [];
  const processedSet = new Set((st.processed && st.processed[st.mode]) || []);
  const processedOnPage = allCandidates.filter(function (n) { return processedSet.has(n.id); }).length;

  const candList = getUnprocessedCandidates(st);
  const candCount = candList.length;
  const selCount = Array.isArray(st.selected) ? st.selected.length : (st.selectedCount || 0);

  // 模式状态指示条（跟随左侧小红书页面）
  const counts = st.cacheCounts || {};
  const uncollectNum = counts.uncollect !== undefined ? counts.uncollect : 0;
  const unlikeNum = counts.unlike !== undefined ? counts.unlike : 0;

  renderHeading(st, candCount);

  // 兼容模式 Tab 存在时的状态同步
  $$('.rn-tab').forEach(function (btn) {
    const isCur = btn.dataset.mode === st.mode;
    btn.classList.toggle('rn-on', isCur);
    btn.disabled = isRunning;
    const modeKey = btn.dataset.mode;
    const num = modeKey === 'uncollect' ? uncollectNum : unlikeNum;
    const badge = btn.querySelector('.rn-badge-cnt');
    if (badge && badge.textContent !== String(num)) {
      badge.textContent = String(num);
    }
  });

  const M = C && C.MODES ? C.MODES[st.mode] : null;
  if ($('rn-hint')) $('rn-hint').textContent = M ? M.tabLabel : '小红书主页';

  // 已读取提示信息 title
  if ($('rn-s-cand')) {
    if (processedOnPage > 0 && !showProcessedNotes) {
      $('rn-s-cand').title = '待处理 ' + candCount + ' 篇（页面共读取 ' + allCandidates.length + ' 篇，已隐藏 ' + processedOnPage + ' 篇已处理）';
    } else {
      $('rn-s-cand').removeAttribute('title');
    }
  }

  // 日志区：已处理与失败统计
  if ($('rn-s-ok')) $('rn-s-ok').textContent = String(st.stats?.ok ?? processedOnPage);
  $('rn-s-fail').textContent = String(st.stats?.fail || 0);
  $('rn-s-fail').classList.toggle('rn-bad', st.stats?.fail > 0);

  // 进度条
  const total = (st.stats && st.stats.total) || 0;
  const done = (st.stats && (st.stats.ok + st.stats.fail)) || 0;
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  if ($('rn-bar')) $('rn-bar').style.width = pct + '%';

  // 控制按钮
  const startBtn = $('rn-start');
  const stopBtn = $('rn-stop');
  const scanBtn = $('rn-scan');

  const isScanning = !!st.scanning;
  const isBusy = isRunning || isScanning;

  renderBatchFeedback(st, isBusy);

  if (startBtn) {
    startBtn.disabled = isRunning || isScanning || !candCount || !selCount;
  }
  if (stopBtn) {
    stopBtn.disabled = !isBusy;
  }

  // 读取与停止按钮双态合一（紧跟在顶部标题之后）
  if (scanBtn) {
    scanBtn.disabled = false;
    if (isBusy) {
      scanBtn.textContent = '⏹ 停止';
      scanBtn.className = 'rn-btn rn-mini rn-mode-scan-btn rn-scanning';
      scanBtn.title = SCAN_BTN_TITLE_BUSY;
    } else {
      scanBtn.textContent = '读取';
      scanBtn.className = 'rn-btn rn-mini rn-mode-scan-btn';
      scanBtn.title = SCAN_BTN_TITLE_IDLE;
    }
  }

  const actionVerb = st.mode === 'unlike' ? '取消点赞' : '取消收藏';
  const undo = $('rn-log-undo');
  const lastUndo = st.lastUndo;
  undo.hidden = undo.disabled = isBusy || !lastUndo?.canUndo;
  if (!undo.hidden) {
    const shortcut = /Mac|iPhone|iPod|iPad/i.test(navigator.platform) ? '⌘Z' : 'Ctrl+Z';
    const detail = lastUndo.type === 'single' ? lastUndo.title || '1 篇' : lastUndo.count + ' 篇';
    undo.title = '撤销上次' + actionVerb + '（' + detail + '） ' + shortcut;
    undo.setAttribute('aria-label', undo.title);
  }

  if (startBtn) {
    if (isScanning) {
      const planned = Math.min(selCount, s.maxPerRun || 30);
      startBtn.textContent = selCount ? (actionVerb + '（' + planned + ' 篇）') : actionVerb;
    } else if (isRunning) {
      startBtn.textContent = '正在' + actionVerb + '…';
    } else {
      const planned = Math.min(selCount, s.maxPerRun || 30);
      startBtn.textContent = selCount ? (actionVerb + '（' + planned + ' 篇）') : actionVerb;
    }
  }

  ['rn-sel-all', 'rn-sel-invert', 'rn-sel-clear', 'rn-btn-stack'].forEach(function (id) {
    const b = $(id);
    if (b) b.disabled = isRunning || !candCount;
  });

  // 搜索框状态同步与即时筛选
  const qEl = $('rn-q');
  const qClearEl = $('rn-search-clear');
  const userEditing = qEl && document.activeElement === qEl;
  if (!userEditing && !pendingFilter && composingQuery === null && s.keyword !== undefined && qEl && s.keyword !== qEl.value) {
    qEl.value = s.keyword;
  }
  if (qClearEl && qEl) {
    qClearEl.hidden = !qEl.value;
  }
  const currentQuery = composingQuery ?? (qEl ? qEl.value : '').trim();

  const visList = renderFilters(candList, currentQuery);

  const selectedSet = new Set(st.selected || []);
  const visSelCount = visList.filter(function (n) { return selectedSet.has(n.id); }).length;
  const hiddenCount = Math.max(0, selCount - visSelCount);
  let selText = '已选 ' + selCount;
  if (hiddenCount > 0) {
    selText += ' · 隐藏 ' + hiddenCount;
  } else if (processedOnPage > 0 && !showProcessedNotes) {
    selText += ' · 隐藏 ' + processedOnPage + ' 篇已处理';
  }
  const selCountEl = $('rn-sel-count');
  if (selCountEl) {
    selCountEl.textContent = selText;
    if (processedOnPage > 0) {
      selCountEl.title = '点击可在「仅看待处理」与「显示全部（含已处理）」之间切换';
    } else {
      selCountEl.removeAttribute('title');
    }
  }

  // 渲染笔记列表（在下方展示过滤命中的笔记）
  renderList(candList, visList, st, currentQuery);

  // 渲染设置项
  syncSettings(s);

  // 只在任务启动或出现新错误时展开，轮询不覆盖用户手动收起的状态。
  const logs = st.logs || [];
  const error = logs.findLast(entry => entry.kind === 'err');
  const errorKey = error ? error.t + ' ' + error.msg : '';
  if ((isBusy && !logWasBusy) || (errorKey && errorKey !== lastLogError)) setLogExpanded(true);
  logWasBusy = isBusy;
  lastLogError = errorKey;
  renderLogs(logs);

  // 提醒打开的卡组已有明确范围和顺序，常规状态轮询不能将它替换为全部收藏。
  if (st.reminderDeck) {
    clearTimeout(pendingFilter?.timer);
    pendingFilter = null;
    lastSyncedStackSig = '';
  } else if (st.stackOpen) syncCurrentFilterToStack(currentQuery, visList);
  else lastSyncedStackSig = '';
}

// 状态轮询时保留未变化的列表与标签节点，避免打断点击、滚动和键盘焦点。
const renderedMarkup = new WeakMap();
function updateMarkup(container, html) {
  if (renderedMarkup.get(container) === html) return;
  container.innerHTML = html;
  renderedMarkup.set(container, html);
}

function updateSearchLayout(expand = document.activeElement === $('rn-q')) {
  const hasTags = !$('rn-find-row').hidden;
  const hasQuery = !!$('rn-q').value.trim();
  const expanded = expand || hasQuery || composingQuery !== null;
  $('rn-search').hidden = hasTags && !expanded;
  const toggle = $('rn-search-toggle');
  toggle.setAttribute('aria-expanded', String(hasTags && expanded));
  toggle.title = hasQuery ? '编辑搜索词' : expanded ? '收起搜索框' : '搜索笔记标题';
}

// 输入、标签变化和状态轮询共用同一份筛选范围和命中统计。
function renderFilters(candList, query) {
  const scopeCount = renderTagChips(candList);
  updateSearchLayout();
  const visible = getFilteredVisible(candList, query, activeTagFilter);
  $('rn-hit').textContent = visible.length + '/' + scopeCount;
  const selected = new Set(lastState?.selected || []);
  const processed = showProcessedNotes ? new Set(lastState?.processed?.[lastState.mode] || []) : null;
  let selectable = 0;
  let checked = 0;
  for (const note of visible) {
    if (processed?.has(note.id)) continue;
    selectable++;
    if (selected.has(note.id)) checked++;
  }
  const filtered = !!query || activeTagFilter !== 'all';
  const selectAll = $('rn-sel-all');
  selectAll.dataset.selection = !checked ? 'none' : checked === selectable ? 'all' : 'some';
  selectAll.textContent = filtered ? '全选命中' : '全选';
  selectAll.title = filtered ? '勾选当前筛选命中的全部 ' + selectable + ' 篇未处理笔记' : '勾选当前列表的全部未处理笔记';
  return visible;
}

function renderTagChips(candList) {
  const container = $('rn-tag-chips');
  const counts = new Map();
  let unlabeled = 0;
  for (const note of candList) {
    const label = C.normalizeAiLabel(aiTagsCache[note.id]?.label);
    if (label) counts.set(label, (counts.get(label) || 0) + 1);
    else unlabeled++;
  }

  $('rn-find-row').hidden = counts.size === 0;
  if (!counts.size) {
    activeTagFilter = 'all';
    updateMarkup(container, '');
    return candList.length;
  }

  const scopeCount = activeTagFilter === 'unlabeled' ? unlabeled : counts.get(activeTagFilter.slice(6));
  if (!scopeCount) activeTagFilter = 'all';

  const chips = [];

  // 全部胶囊
  const allActive = activeTagFilter === 'all';
  chips.push(
    '<button class="rn-chip' + (allActive ? ' rn-chip-active' : '') + '" data-tag="all" type="button">' +
    '全部 <span class="rn-chip-cnt">' + candList.length + '</span>' +
    '</button>'
  );

  for (const [label, count] of [...counts].sort((a, b) => b[1] - a[1])) {
    const filter = 'label:' + label;
    const isActive = activeTagFilter === filter;
    chips.push(
      '<button class="rn-chip rn-chip-cat' + (isActive ? ' rn-chip-active' : '') + '" data-tag="' + esc(filter) + '" type="button">' +
      esc(label) + ' <span class="rn-chip-cnt">' + count + '</span>' +
      '</button>'
    );
  }
  if (unlabeled) {
    chips.push('<button class="rn-chip' + (activeTagFilter === 'unlabeled' ? ' rn-chip-active' : '') +
      '" data-tag="unlabeled" type="button">待分类 <span class="rn-chip-cnt">' + unlabeled + '</span></button>');
  }

  updateMarkup(container, chips.join(''));
  return scopeCount || candList.length;
}

function renderList(candidates, visible, st, query) {
  const container = $('rn-list');
  const mode = (st && st.mode) || 'uncollect';
  const allCandidates = Array.isArray(st && st.candidates) ? st.candidates : [];
  const selectedSet = new Set((st && st.selected) || []);
  const processedSet = new Set((st && st.processed && st.processed[mode]) || []);

  const candList = showProcessedNotes
    ? (candidates || [])
    : (candidates || []).filter(function (n) { return !processedSet.has(n.id); });
  const visList = showProcessedNotes
    ? (visible || [])
    : (visible || []).filter(function (n) { return !processedSet.has(n.id); });

  if (!candList.length) {
    if (st && st.isOwnNotes) {
      updateMarkup(container, '<div class="rn-empty">当前处于「我的笔记」页面。<br>RedNote Manager 仅管理您的收藏与赞过列表，<br>受安全保护不会读取您的原创笔记。<br>请在左侧小红书页面切换至「收藏」或「赞过」标签。</div>');
      return;
    }
    // 关键体验优化：如果页面上其实已经读到了笔记，但全部处于已处理状态被隐藏，明确告知用户并提供快捷操作
    if (allCandidates.length > 0) {
      updateMarkup(container, '<div class="rn-empty">' +
        '🎉 当前页面已识别到 <b>' + allCandidates.length + '</b> 篇笔记，全部已标记为已处理（已为您自动隐藏）。<br>' +
        '如需重新查看这些笔记或再次操作，可点击下方按钮：' +
        '<div style="margin-top:12px; display:flex; gap:8px; justify-content:center;">' +
        '<button class="rn-btn rn-mini" id="rn-btn-toggle-show-processed" type="button">查看已处理笔记</button>' +
        '<button class="rn-btn rn-mini rn-btn-danger" id="rn-btn-quick-reset" type="button">清空已处理记录</button>' +
        '</div></div>');
      return;
    }
    const modeName = mode === 'unlike' ? '赞过' : '收藏';
    if (!fixedEmptyQuotes[mode]) {
      fixedEmptyQuotes[mode] = (typeof RNCore !== 'undefined' && RNCore.getEmotionQuote)
        ? RNCore.getEmotionQuote('empty', mode)
        : '给数字生活做一次断舍离，腾出空间装下新的心动与灵感 ✨';
    }
    const randomQuote = fixedEmptyQuotes[mode];
    const existingEmpty = container.querySelector('.rn-empty-emotional');
    if (existingEmpty && existingEmpty.dataset.mode === mode) {
      return;
    }
    updateMarkup(container, '<div class="rn-empty rn-empty-emotional" data-mode="' + esc(mode) + '">' +
      '<div class="rn-empty-quote-box">' +
      '  <div class="rn-empty-sparkle">' + (mode === 'unlike' ? '❤️' : '☕') + '</div>' +
      '  <div class="rn-empty-quote">' + esc(randomQuote) + '</div>' +
      '</div>' +
      '<div class="rn-empty-hint">' +
      '  「' + modeName + '」暂无待整理笔记。<br>' +
      '  浏览小红书或点击上方<b>「读取」</b>加载笔记。' +
      '</div>' +
      '</div>');
    globalThis.RNOolo?.show(container.querySelector('.rn-empty-sparkle'), 'idle', 88);
    return;
  }

  if (!visList.length) {
    const filterName = activeTagFilter === 'unlabeled' ? '待分类' : activeTagFilter.slice(6);
    const filterHint = activeTagFilter !== 'all' ? '（当前筛选：' + esc(filterName) + '）' : '';
    updateMarkup(container, '<div class="rn-empty">未找到匹配「' + esc(query || '全部') + '」' + filterHint + ' 的笔记。<br>可按 Esc 清空搜索或点击「全部」标签查看全部 ' + candList.length + ' 篇已加载笔记。</div>');
    return;
  }

  const topNotice = showProcessedNotes
    ? '<div class="rn-banner-processed-notice" style="padding:6px 10px; background:rgba(255,255,255,0.06); border-radius:6px; font-size:11px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center;">' +
      '<span>已显示全部笔记（包含已处理）</span>' +
      '<button class="rn-btn rn-mini" id="rn-btn-hide-processed" type="button" style="padding:2px 8px; font-size:11px;">仅看待处理</button>' +
      '</div>'
    : '';

  const maxShow = listRenderLimit;
  const itemsHtml = visList.slice(0, maxShow).map(function (n) {
    const isDone = processedSet.has(n.id);
    const isSel = !isDone && selectedSet.has(n.id);
    const mainLabel = C.normalizeAiLabel(aiTagsCache[n.id]?.label);
    const labelHtml = '<button class="rn-ai-edit-label' + (mainLabel ? ' rn-badge-tag rn-badge-cat' : '') +
      '" type="button" title="编辑主标签">' + (mainLabel ? esc(mainLabel) : '设置标签') + '</button>';
    const pendingText = aiPendingIds.has(n.id) ? '<span class="rn-badge-reason">待重试</span>' : '';
    const tagsHtml = '<div class="rn-item-tags">' + labelHtml + pendingText + '</div>';

    const noteUrl = C.buildNoteUrl(n.url || n.id, n.xsecToken);
    return (
      '<div class="rn-item' + (isSel ? ' rn-sel' : '') + (isDone ? ' rn-done' : '') + '"' +
      ' data-id="' + esc(n.id) + '" role="checkbox" aria-checked="' + (isSel ? 'true' : 'false') + '"' +
      ' title="' + esc(n.title) + (n.author ? ' · ' + esc(n.author) : '') + (isDone ? ' (已处理)' : '') + ' · ' + esc(n.id) + '">' +
      '<span class="rn-box"></span>' +
      '<div class="rn-item-main">' +
        '<span class="rn-nm">' + esc(titleOf(n)) + '</span>' +
        tagsHtml +
      '</div>' +
      '<a class="rn-item-link" href="' + esc(noteUrl) + '" target="_blank" rel="noopener" title="查看原文（悬浮小窗口打开）">' +
            '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>' +
      '</a>' +
      '</div>'
    );
  }).join('');

  const remaining = visList.length - maxShow;
  let footerHtml = '';
  if (remaining > 0) {
    const isFiltered = !!((query && query.trim()) || (activeTagFilter && activeTagFilter !== 'all'));
    if (isFiltered) {
      footerHtml = '<div class="rn-list-more-bar" style="padding:10px 12px; text-align:center; font-size:12px; color:var(--text-dim); background:var(--bg-card); border:1px solid var(--border); border-radius:6px; margin:8px 0;">' +
        '… 还有 ' + remaining + ' 篇匹配笔记未展示。可缩小搜索词，或：' +
        '<div style="margin-top:6px; display:flex; gap:8px; justify-content:center;">' +
        '<button class="rn-btn rn-mini" id="rn-btn-show-more" type="button">加载更多 (+100)</button>' +
        '<button class="rn-btn rn-mini" id="rn-btn-show-all" type="button">展示全部 (' + visList.length + ')</button>' +
        '</div></div>';
    } else {
      footerHtml = '<div class="rn-list-more-bar" style="padding:10px 12px; text-align:center; font-size:12px; color:var(--text-dim); background:var(--bg-card); border:1px solid var(--border); border-radius:6px; margin:8px 0;">' +
        '… 已展示前 ' + maxShow + ' 篇，还有 ' + remaining + ' 篇未展示：' +
        '<div style="margin-top:6px; display:flex; gap:8px; justify-content:center;">' +
        '<button class="rn-btn rn-mini" id="rn-btn-show-more" type="button">加载更多 (+100)</button>' +
        '<button class="rn-btn rn-mini" id="rn-btn-show-all" type="button">展示全部 (' + visList.length + ')</button>' +
        '</div></div>';
    }
  }

  updateMarkup(container, topNotice + itemsHtml + footerHtml);
}

function syncSettings(s) {
  const active = document.activeElement;
  const setVal = function (id, val) {
    const el = $(id);
    if (!el || val === undefined) return;
    if (id === 'rn-appearance') {
      el.querySelectorAll('button').forEach(btn => btn.setAttribute('aria-pressed', String(btn.value === val)));
    } else if (active !== el) {
      el.value = val / settingScale(id.slice(3));
    }
  };
  setVal('rn-minDelay', s.minDelay);
  setVal('rn-maxDelay', s.maxDelay);
  setVal('rn-maxPerRun', s.maxPerRun);
  setVal('rn-cooldownEvery', s.cooldownEvery);
  setVal('rn-cooldownMs', s.cooldownMs);
  setVal('rn-appearance', s.appearance || 'auto');
  applyAppearance(s.appearance || 'auto');
}

let logWasBusy = false;
let lastLogError = '';

function setLogExpanded(expanded) {
  const toggle = $('rn-log-toggle');
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.title = expanded ? '收起操作日志' : '展开操作日志';
  $('rn-log-collapse').hidden = !expanded;
  if (expanded) $('rn-log').scrollTop = $('rn-log').scrollHeight;
}

function renderLogs(logs) {
  const container = $('rn-log');
  if (!container) return;
  const wasAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 25;
  const html = logs.slice(-100).map(function (l) {
    const cls = l.kind && l.kind !== 'info' ? ' rn-l-' + l.kind : '';
    let undoHtml = '';
    if (l.canUndo) {
      if (l.undone) {
        undoHtml = '<button class="rn-line-undo-btn rn-undone" type="button" disabled>已撤销</button>';
      } else {
        const btnText = l.undoType === 'batch' ? ('撤销本批 (' + (l.count || '') + '篇)') : '撤销';
        const btnTitle = l.undoType === 'batch' ? ('撤销此批处理的 ' + (l.count || '') + ' 篇笔记') : ('撤销对「' + (l.title || l.noteId || '') + '」的操作');
        undoHtml = '<button class="rn-line-undo-btn" data-undo-type="' + esc(l.undoType || 'single') + '" data-note-id="' + esc(l.noteId || '') + '" data-batch-id="' + esc(l.batchId || '') + '" data-mode="' + esc(l.mode || '') + '" type="button" title="' + esc(btnTitle) + '">' + esc(btnText) + '</button>';
      }
    } else if (l.isSponsor) {
      undoHtml = '<button class="rn-line-sponsor-btn" type="button" title="请作者喝杯乌龙茶">' + CUP_SVG_INLINE + '<span>请喝乌龙茶</span></button>';
    }
    return '<div class="rn-line' + cls + '">' +
      '<span class="rn-t">' + esc(l.t) + '</span> ' +
      '<span class="rn-msg">' + esc(l.msg) + '</span>' +
      (undoHtml ? undoHtml : '') +
      '</div>';
  }).join('');
  updateMarkup(container, html);
  const hasSponsor = logs && logs.length && logs.some(function (l) { return l.isSponsor; });
  if (wasAtBottom || hasSponsor) container.scrollTop = container.scrollHeight;
}

function openSponsorModal() {
  const modal = $('rn-sponsor-modal');
  if (modal) {
    modal.hidden = false;
    globalThis.RNOolo?.show($('rn-refill'), 'refill', 46);
  }
}

function closeSponsorModal() {
  const modal = $('rn-sponsor-modal');
  if (modal) {
    modal.hidden = true;
    globalThis.RNOolo?.show($('rn-refill'), null);
  }
}

/* ============================ 视图切换引擎 (平滑横向滑入/滑出收起) ============================ */

function settingScale(key) {
  return ['minDelay', 'maxDelay', 'cooldownMs'].includes(key) ? 1000 : 1;
}

let settingsPage = 'settings';
function showSettingsPage(page) {
  const previous = settingsPage;
  settingsPage = page;
  $('status').hidden = page === 'ai';
  const titles = { settings: '设置', ai: 'AI 分类', tools: '数据与维护' };
  for (const id of Object.keys(titles)) $(id).hidden = id !== page;
  $('rn-settings').querySelector('h1').textContent = titles[page];
  if ($('rn-ai-key').type === 'text') $('rn-ai-key-eye').click();
  if (page === 'settings' && previous !== page) {
    document.querySelector('[data-go="' + previous + '"]').focus();
  } else {
    $(page).scrollTop = 0;
    $('rn-btn-close').focus({ preventScroll: true });
  }
}

function backFromSettings() {
  if (settingsPage !== 'settings') return showSettingsPage('settings');
  rnSetView('main');
  $('rn-gear').focus();
}

function rnSetView(viewName) {
  const isSettings = viewName === 'settings';
  settingsOpen = isSettings;
  syncPreviewShortcut();
  const bodyEl = document.querySelector('.rn-panel > .rn-body');
  const mainView = $('rn-main-view');
  const settingsView = $('rn-settings');
  const closeBtn = $('rn-btn-close') || $('rn-btn-back');
  const gearBtn = $('rn-gear');
  const scanBtn = $('rn-scan');
  const aiBtn = $('rn-btn-ai');
  $('rn-mode-banner').hidden = isSettings;
  mainView.inert = isSettings;
  settingsView.inert = !isSettings;
  if (scanBtn) scanBtn.hidden = isSettings;
  if (aiBtn) aiBtn.hidden = isSettings;

  if (isSettings) {
    if (settingsView) {
      settingsView.hidden = false;
      settingsView.scrollTop = 0;
      void settingsView.offsetWidth; // 触发回流建立起始动画帧
    }
    if (bodyEl) {
      bodyEl.classList.add('rn-settings-open');
    }
    if (gearBtn) {
      gearBtn.hidden = true;
      gearBtn.classList.add('rn-active');
    }
    if (closeBtn) closeBtn.hidden = false;
    showSettingsPage('settings');
  } else {
    if (bodyEl) bodyEl.classList.remove('rn-settings-open');
    if (gearBtn) {
      gearBtn.hidden = false;
      gearBtn.classList.remove('rn-active');
    }
    if (closeBtn) closeBtn.hidden = true;

    // 平滑向右滑出收起
    if (settingsView) {
      settingsView.classList.add('rn-animating');
      setTimeout(function () {
        if (!settingsOpen && settingsView) {
          settingsView.hidden = true;
          settingsView.classList.remove('rn-animating');
        }
      }, 290);
    }
  }
}

if (typeof globalThis !== 'undefined') {
  globalThis.rnSetView = rnSetView;
}

/* ============================ 事件绑定 ============================ */

// Side panel DevTools: previewFarewell() or previewFarewell('plane').
if (localBuild) globalThis.previewOolo = async function (scene) {
  const result = await sendToTab('RN_PREVIEW_OOLO', { scene });
  return result?.scenes || result?.reason || result?.ok || '请刷新小红书页面后重试';
};

if (localBuild) globalThis.previewFarewell = async function (effect = 'all') {
  const result = await sendToTab('RN_PREVIEW_FAREWELL', { effect });
  if (result?.ok) return true;
  const reason = result?.reason || '请重新加载扩展并刷新小红书页面';
  showToast(reason);
  return reason;
};

function bindEvents() {
  $('rn-batch-dismiss').addEventListener('click', () => {
    const card = $('rn-batch-result');
    dismissedResults.add(card.dataset.batch);
    card.hidden = true;
  });
  $('rn-batch-tea').addEventListener('click', openSponsorModal);
  // 模式状态卡片：点击平滑滚动至列表顶部（排除按钮交互）
  const modeBanner = $('rn-mode-banner');
  if (modeBanner) {
    modeBanner.addEventListener('click', function (ev) {
      if (ev.target && ev.target.closest('button')) return;
      const list = $('rn-list');
      if (list) list.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }

  // 兼容模式 Tab 存在时的事件处理
  $$('.rn-tab').forEach(function (btn) {
    btn.addEventListener('click', function () {
      const mode = btn.dataset.mode;
      if (!mode) return;
      if (lastState && lastState.mode === mode) {
        const list = $('rn-list');
        if (list) list.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      showTabFollowHint(mode);
    });
  });

  // 读取与停止按钮双态事件
  const scanBtn = $('rn-scan');
  if (scanBtn) {
    scanBtn.addEventListener('click', async function (ev) {
      const isBusy = (lastState && lastState.running) || (lastState && lastState.scanning);
      if (isBusy) {
        // 乐观即刻切为普通读取状态，无延迟响应用户操作
        scanBtn.textContent = '读取';
        scanBtn.className = 'rn-btn rn-mini rn-mode-scan-btn';
        scanBtn.title = SCAN_BTN_TITLE_IDLE;
        if (lastState) {
          lastState.running = false;
          lastState.scanning = false;
        }
        const res = await sendToTab('RN_ACTION', { action: 'stop' });
        if (res && res.state) applyState(res.state);
      } else {
        // 乐观即刻切换为停止按钮状态，红底醒目并提供即时视觉反馈
        scanBtn.textContent = '⏹ 停止';
        scanBtn.className = 'rn-btn rn-mini rn-mode-scan-btn rn-scanning';
        scanBtn.title = SCAN_BTN_TITLE_BUSY;
        if (lastState) {
          lastState.scanning = true;
        }
        if (ev && ev.shiftKey) {
          await sendToTab('RN_REFRESH_CACHE');
        }
        const res = await sendToTab('RN_ACTION', { action: 'scan' });
        if (res && res.state) applyState(res.state);
      }
      requestState();
    });
  }

  const startBtn = $('rn-start');
  if (startBtn) {
    startBtn.addEventListener('click', async function () {
      if (scanBtn) {
        scanBtn.textContent = '⏹ 停止';
        scanBtn.className = 'rn-btn rn-mini rn-mode-scan-btn rn-scanning';
        scanBtn.title = SCAN_BTN_TITLE_BUSY;
      }
      if (lastState) lastState.running = true;
      const res = await sendToTab('RN_ACTION', { action: 'start' });
      if (res && res.state) applyState(res.state);
      requestState();
    });
  }

  const stopBtn = $('rn-stop');
  if (stopBtn) {
    stopBtn.addEventListener('click', async function () {
      if (scanBtn) {
        scanBtn.textContent = '读取';
        scanBtn.className = 'rn-btn rn-mini rn-mode-scan-btn';
        scanBtn.title = SCAN_BTN_TITLE_IDLE;
      }
      if (lastState) {
        lastState.running = false;
        lastState.scanning = false;
      }
      const res = await sendToTab('RN_ACTION', { action: 'stop' });
      if (res && res.state) applyState(res.state);
      requestState();
    });
  }

  const logUndoBtn = $('rn-log-undo');
  if (logUndoBtn) {
    logUndoBtn.addEventListener('click', async function () {
      await sendToTab('RN_ACTION', { action: 'undo' });
      requestState();
    });
  }

  $('rn-log-toggle').addEventListener('click', function () {
    setLogExpanded($('rn-log-collapse').hidden);
  });

  const logContainer = $('rn-log');
  if (logContainer) {
    logContainer.addEventListener('click', async function (ev) {
      const sponsorBtn = ev.target && ev.target.closest ? ev.target.closest('.rn-line-sponsor-btn') : null;
      if (sponsorBtn) {
        ev.stopPropagation();
        openSponsorModal();
        return;
      }
      const btn = ev.target && ev.target.closest ? ev.target.closest('.rn-line-undo-btn:not(.rn-undone)') : null;
      if (!btn) return;
      ev.stopPropagation();
      const undoType = btn.dataset.undoType || 'single';
      const noteId = btn.dataset.noteId || '';
      const batchId = btn.dataset.batchId || '';
      const mode = btn.dataset.mode || '';
      btn.disabled = true;
      btn.textContent = '撤销中…';
      await sendToTab('RN_ACTION', {
        action: 'undo',
        undoType: undoType,
        noteId: noteId,
        batchId: batchId,
        mode: mode,
      });
      requestState();
    });
  }

  let toastTimer = null;
  function showToast(msg, duration) {
    let toastEl = $('rn-toast');
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.id = 'rn-toast';
      toastEl.className = 'rn-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.add('rn-show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.classList.remove('rn-show');
    }, duration || 3200);
  }

  async function runDiagnosisWithFeedback(btn) {
    const label = btn?.querySelector('b') || btn;
    const originalText = label?.textContent;
    if (btn) {
      btn.disabled = true;
      label.textContent = '正在诊断…';
    }
    try {
      const res = await sendToTab('RN_ACTION', { action: 'diagnose' });
      if (res && res.report) {
        try {
          await navigator.clipboard.writeText(res.report);
          showToast('✅ 全景诊断报告已复制到剪贴板！可直接粘贴发给开发者');
        } catch (e) {
          showToast('✅ 诊断完成，已写入操作记录');
        }
      } else {
        showToast('✅ 诊断完成，已写入操作记录');
      }
    } catch (err) {
      showToast('❌ 诊断失败：' + ((err && err.message) || err));
    } finally {
      if (btn) {
        btn.disabled = false;
        label.textContent = originalText;
      }
      requestState();
    }
  }

  const diagBtn = $('rn-diag');
  if (diagBtn) {
    diagBtn.addEventListener('click', function () {
      runDiagnosisWithFeedback(diagBtn);
    });
  }

  const logDiagBtn = $('rn-log-diag');
  if (logDiagBtn) {
    logDiagBtn.addEventListener('click', function () {
      runDiagnosisWithFeedback(logDiagBtn);
    });
  }

  const refreshBtn = $('rn-refresh');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', async function () {
      await sendToTab('RN_REFRESH_CACHE');
      requestState();
    });
  }

  // 供侧栏开发者工具和设置页快捷键共用。仅预览，不触发成就解锁。
  let previewMilestoneIdx = 0;
  async function previewMilestone(count) {
    const list = C.MILESTONES;
    const index = count === undefined ? previewMilestoneIdx : list.findIndex(m => m.count === count);
    const milestone = list[index];
    if (!milestone) {
      showToast('可预览的里程碑为 ' + list.map(m => m.count).join('、') + ' 篇');
      return false;
    }
    const res = await sendToTab('RN_PREVIEW_MILESTONE', { milestone, lifetime: milestone.count });
    if (!res?.ok) {
      showToast(res?.reason || '请先打开小红书页面，再预览里程碑特效');
      return false;
    }
    previewMilestoneIdx = (index + 1) % list.length;
    return true;
  }
  if (localBuild) globalThis.previewMilestone = previewMilestone;


  // 搜索筛选：本地即时响应 + 页面联动与叠卡数据完全同步
  const q = $('rn-q');

  function doSearchLocally() {
    if (!lastState) return;
    const query = composingQuery ?? q.value.trim();
    const allCandidates = Array.isArray(lastState.candidates) ? lastState.candidates : [];
    const mode = lastState.mode || 'uncollect';
    const processedSet = new Set((lastState.processed && lastState.processed[mode]) || []);
    const processedOnPage = allCandidates.filter(function (n) { return processedSet.has(n.id); }).length;

    const candList = getUnprocessedCandidates(lastState);
    const filtered = renderFilters(candList, query);
    const selectedSet = new Set(lastState.selected || []);
    const visSelCount = filtered.filter(function (n) { return selectedSet.has(n.id); }).length;
    const hiddenCount = Math.max(0, selectedSet.size - visSelCount);
    let selText = '已选 ' + selectedSet.size;
    if (hiddenCount > 0) {
      selText += ' · 隐藏 ' + hiddenCount;
    } else if (processedOnPage > 0 && !showProcessedNotes) {
      selText += ' · 隐藏 ' + processedOnPage + ' 篇已处理';
    }
    const selCountEl = $('rn-sel-count');
    if (selCountEl) selCountEl.textContent = selText;

    // 立即在下方展示胶囊栏与搜索结果
    renderList(candList, filtered, lastState, query);

    // 侧栏即时显示，页面端只同步最后一次筛选。
    syncCurrentFilterToStack(query, filtered);
  }

  const qClear = $('rn-search-clear');

  function clearSearchInput() {
    composingQuery = null;
    q.value = '';
    if (qClear) qClear.hidden = true;
    doSearchLocally();
  }

  const toggleSearch = $('rn-search-toggle');
  toggleSearch.addEventListener('click', function () {
    const expand = $('rn-search').hidden || !!q.value.trim();
    updateSearchLayout(expand);
    if (expand) q.focus();
  });

  if (qClear) {
    qClear.addEventListener('click', function () {
      q.focus();
      clearSearchInput();
    });
  }

  if (q) {
    // 鼠标点列表时等点击命中原目标再收起，避免列表提前上移。
    q.addEventListener('blur', function (ev) {
      if (ev.relatedTarget === toggleSearch || document.querySelector(':active:not(html, body, #rn-q)')) return;
      updateSearchLayout(false);
    });
    document.addEventListener('click', function (ev) {
      if (!toggleSearch.contains(ev.target) && !q.value.trim() && !$('rn-search').hidden) updateSearchLayout();
    });

    // 输入法组词期间沿用上一次确认的搜索词，轮询也不能把拼音送进叠卡。
    q.addEventListener('compositionstart', function () {
      composingQuery = q.value.trim();
    });
    q.addEventListener('compositionend', function () {
      composingQuery = null;
      doSearchLocally();
    });
    q.addEventListener('input', function (ev) {
      if (qClear) qClear.hidden = !q.value;
      if (!ev.isComposing && composingQuery === null) doSearchLocally();
    });

    q.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape' || ev.isComposing || composingQuery !== null) return;
      if (q.value) {
        ev.stopPropagation();
        clearSearchInput();
      } else if (!$('rn-find-row').hidden) {
        ev.stopPropagation();
        toggleSearch.focus();
        updateSearchLayout(false);
      }
    });
  }

  // 隐藏滚动条后，普通鼠标也能横向浏览标签。触控板横滑和缩放保留原生行为。
  const tagBar = $('rn-tag-filter-bar');
  if (tagBar) {
    tagBar.addEventListener('wheel', function (ev) {
      if (ev.ctrlKey || ev.shiftKey || ev.deltaX || !ev.deltaY) return;
      const max = tagBar.scrollWidth - tagBar.clientWidth;
      if (max <= 0 || (ev.deltaY < 0 ? tagBar.scrollLeft <= 0 : tagBar.scrollLeft >= max)) return;
      ev.preventDefault();
      const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? tagBar.clientWidth : 1;
      tagBar.scrollLeft += ev.deltaY * unit;
    }, { passive: false });
  }

  // 胶囊标签点击事件（支持点击激活或再次点击反选）
  const chipsBar = $('rn-tag-chips');
  if (chipsBar) {
    chipsBar.addEventListener('click', function (ev) {
      const chip = ev.target && ev.target.closest ? ev.target.closest('.rn-chip') : null;
      if (!chip) return;
      const tag = chip.dataset.tag;
      if (!tag) return;
      if (activeTagFilter === tag && tag !== 'all') {
        activeTagFilter = 'all';
      } else {
        activeTagFilter = tag;
      }
      doSearchLocally();
    });
  }

  // 批量操作（基于当前关键词+AI标签联合过滤结果）
  const selAllBtn = $('rn-sel-all');
  if (selAllBtn) {
    selAllBtn.addEventListener('click', async function () {
      const query = $('rn-q') ? $('rn-q').value : '';
      const candList = getUnprocessedCandidates(lastState);
      const filtered = getFilteredVisible(candList, query, activeTagFilter);
      const ids = filtered.map(function (n) { return n.id; });
      await sendToTab('RN_SELECT_ALL_VISIBLE', { keyword: query, ids: ids });
      requestState();
    });
  }

  const selInvertBtn = $('rn-sel-invert');
  if (selInvertBtn) {
    selInvertBtn.addEventListener('click', async function () {
      const query = $('rn-q') ? $('rn-q').value : '';
      const candList = getUnprocessedCandidates(lastState);
      const filtered = getFilteredVisible(candList, query, activeTagFilter);
      const ids = filtered.map(function (n) { return n.id; });
      await sendToTab('RN_INVERT_VISIBLE', { ids: ids });
      requestState();
    });
  }

  const selClearBtn = $('rn-sel-clear');
  if (selClearBtn) {
    selClearBtn.addEventListener('click', async function () {
      await sendToTab('RN_CLEAR_SELECTION');
      requestState();
    });
  }

  // 点击叠卡浏览：传入当前搜索词、激活的Tag以及精确过滤的列表IDs，100%保持完全一致
  const stackBtn = $('rn-btn-stack');
  if (stackBtn) {
    stackBtn.addEventListener('click', async function () {
      // Chrome 的侧栏与网页有独立焦点，避免空格再次激活打开按钮。
      stackBtn.blur();
      const query = $('rn-q') ? $('rn-q').value.trim() : '';
      const candList = getUnprocessedCandidates(lastState);
      const filtered = getFilteredVisible(candList, query, activeTagFilter);
      const hasFilter = !!(query || (activeTagFilter && activeTagFilter !== 'all'));
      const ids = hasFilter ? filtered.map(function (n) { return n.id; }) : null;
      const res = await sendToTab('RN_OPEN_STACK_VIEW', {
        keyword: query,
        tag: activeTagFilter,
        ids: ids,
      });
      if (res?.ok && res.state) applyState(res.state);
      if (!res) {
        alert('未检测到小红书页面或通信超时。\n请确认左侧网页已打开小红书（xiaohongshu.com）主页并刷新页面重试。');
      } else if (!res.ok) {
        alert(res.reason || '当前未检测到笔记卡片：\n请在小红书页面向下滚动浏览加载内容，或点击「读取列表」后再试。');
      }
    });
  }

  const labelEditor = $('rn-ai-label-editor');
  let editingNoteId = '';
  if (labelEditor) {
    const saveLabel = $('rn-ai-label-save');
    const labelError = $('rn-ai-label-error');
    $('rn-ai-label-cancel').addEventListener('click', () => labelEditor.close());
    $('rn-ai-label-form').addEventListener('submit', async function (ev) {
      ev.preventDefault();
      if (saveLabel.disabled) return;
      const id = editingNoteId;
      saveLabel.disabled = true;
      labelError.hidden = true;
      try {
        aiTagsCache = await RNAI.saveManualLabel(id, $('rn-ai-label-input').value);
        aiPendingIds.delete(id);
        doSearchLocally();
        labelEditor.close();
      } catch (error) {
        labelError.textContent = error.message || '保存主标签失败，请重试。';
        labelError.hidden = false;
      } finally {
        saveLabel.disabled = false;
      }
    });
    labelEditor.addEventListener('cancel', function (ev) {
      if (saveLabel.disabled) ev.preventDefault();
    });
  }

  async function openLabelEditor(id) {
    if (!labelEditor || labelEditor.open || $('rn-ai-label-save').disabled) return;
    editingNoteId = id;
    const input = $('rn-ai-label-input');
    const options = $('rn-ai-label-options');
    $('rn-ai-label-error').hidden = true;
    input.value = C.normalizeAiLabel(aiTagsCache[id]?.label);
    options.replaceChildren();
    labelEditor.showModal();
    try {
      const labels = await RNAI.loadLabels();
      if (labelEditor.open && editingNoteId === id) {
        options.replaceChildren(...labels.map(label => new Option(label, label)));
      }
    } catch (error) {
      // 读取已有标签失败时，仍可以手动填写。
    }
  }

  // AI 分类按钮点击：生成并复用主要用途标签
  const aiBtn = $('rn-btn-ai');
  if (aiBtn) {
    aiBtn.addEventListener('click', async function () {
      if (isAiAnalyzing) return;

      let cfg;
      try {
        cfg = await RNAI.loadConfig();
        if (!cfg.apiKey) throw new Error('请先填写密钥并测试启用 AI 分类。');
        if (cfg.provider && cfg.provider !== 'deepseek' &&
            !await chrome.permissions.contains(RNAI.hostPermission(cfg))) {
          throw new Error('服务地址访问权限已失效，请重新测试并授权。');
        }
      } catch (error) {
        rnSetView('settings');
        showSettingsPage('ai');
        $('rn-ai-key').focus();
        alert(error.message);
        return;
      }

      if (isAiAnalyzing) return;
      const candList = getUnprocessedCandidates(lastState);
      if (!candList.length) {
        alert('当前暂无已读取的笔记数据。\n请在小红书页面滚动加载笔记或点击「① 读取列表」后再试。');
        return;
      }

      // 区分未分析和已分析笔记
      const unanalyzed = candList.filter(n => {
        const tag = aiTagsCache[n.id];
        return !tag || !Object.hasOwn(tag, 'label') || !C.hasAiAdvice(tag) || aiPendingIds.has(n.id);
      });
      const uncategorized = candList.filter(n => {
        const tag = aiTagsCache[n.id];
        return tag?.label === null && !tag.manual && n.title?.trim();
      });
      let notesToAnalyze = unanalyzed;

      if (unanalyzed.length === 0 && uncategorized.length < 3) {
        const redo = confirm('当前 ' + candList.length + ' 篇笔记全部已有打标结果。是否需要重新全部分析？');
        if (!redo) return;
        notesToAnalyze = candList;
      }

      isAiAnalyzing = true;
      aiBtn.classList.add('rn-loading');
      aiBtn.disabled = true;
      const label = aiBtn.querySelector('span');
      const originText = 'AI 分类';
      label.textContent = '分类中';
      showClassificationProgress();

      try {
        const previous = await RNAI.loadLabels();
        const hasAutoResults = candList.some(note => {
          const tag = aiTagsCache[note.id];
          return tag && Object.hasOwn(tag, 'label') && C.hasAiAdvice(tag);
        });
        const labels = await RNAI.prepareLabels(cfg, candList, hasAutoResults ? uncategorized : unanalyzed);
        if (labels.length > previous.length) {
          notesToAnalyze = [...new Map([...notesToAnalyze, ...uncategorized].map(note => [note.id, note])).values()];
        }
        if (!notesToAnalyze.length) {
          alert('暂时没有适合新增的主标签。可以点击「设置标签」手动归类。');
          label.textContent = originText;
          return;
        }
        showClassificationProgress(0, notesToAnalyze.length);
        const newTags = await RNAI.analyzeNotes(cfg, notesToAnalyze, function (done, total) {
          showClassificationProgress(done, total);
        }, labels);

        const validCount = Object.keys(newTags).length;
        const pendingCount = notesToAnalyze.length - validCount;
        if (validCount > 0) aiTagsCache = await RNAI.saveTags(newTags);
        const unassigned = Object.keys(newTags).filter(id => !C.normalizeAiLabel(aiTagsCache[id]?.label)).length;
        const summary = 'AI 分类完成 ' + validCount + ' 篇'
          + (unassigned ? '，' + unassigned + ' 篇待分类' : '')
          + (pendingCount ? '，' + pendingCount + ' 篇待重试' : '');
        for (const note of notesToAnalyze) {
          if (Object.hasOwn(newTags, note.id)) aiPendingIds.delete(note.id);
          else aiPendingIds.add(note.id);
        }
        label.textContent = pendingCount ? '待重试' : '已完成';

        doSearchLocally();

        if (lastState && lastState.logs) {
          lastState.logs.push({
            t: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
            kind: pendingCount ? 'warn' : 'ok',
            msg: summary,
          });
          renderLogs(lastState.logs);
        }

        if (pendingCount) alert(summary + '。再次点击 AI 分类可重试。');
        setTimeout(function () {
          if (!isAiAnalyzing) label.textContent = originText;
        }, 2200);
      } catch (err) {
        alert('AI 打标失败：' + (err && err.message ? err.message : String(err)));
        label.textContent = originText;
      } finally {
        isAiAnalyzing = false;
        showClassificationProgress();
        aiBtn.classList.remove('rn-loading');
        aiBtn.disabled = false;
      }
    });
  }

  // 点击单条勾选 / Shift 区间勾选 / 快捷操作按钮
  const listEl = $('rn-list');
  if (listEl) {
    listEl.addEventListener('click', async function (ev) {
    if (ev.target && ev.target.id === 'rn-btn-toggle-show-processed') {
      showProcessedNotes = true;
      if (lastState) applyState(lastState);
      return;
    }
    if (ev.target && ev.target.id === 'rn-btn-hide-processed') {
      showProcessedNotes = false;
      if (lastState) applyState(lastState);
      return;
    }
    if (ev.target && ev.target.id === 'rn-btn-quick-reset') {
      await sendToTab('RN_CLEAR_RECORDS');
      requestState();
      return;
    }
    if (ev.target && ev.target.id === 'rn-btn-show-more') {
      listRenderLimit += 100;
      if (lastState) applyState(lastState);
      return;
    }
    if (ev.target && ev.target.id === 'rn-btn-show-all') {
      listRenderLimit = 999999;
      if (lastState) applyState(lastState);
      return;
    }
    // 单击预览图标不触发列表勾选。
    const link = ev.target.closest('.rn-item-link');
    if (link) {
      ev.preventDefault();
      ev.stopPropagation();
      const targetUrl = link.getAttribute('href') || link.href;
      openNotePopup(targetUrl);
      return;
    }
    const item = ev.target && ev.target.closest ? ev.target.closest('.rn-item') : null;
    if (!item || !item.dataset.id) return;
    if (ev.target.closest('.rn-ai-edit-label')) {
      await openLabelEditor(item.dataset.id);
      return;
    }
    if (item.classList.contains('rn-done')) return;
    const noteId = item.dataset.id;
    await sendToTab('RN_TOGGLE_SELECTION', { noteId: noteId, shiftKey: !!ev.shiftKey });
    requestState();
  });

  function openNotePopup(targetUrl) {
    if (!targetUrl || targetUrl === '#' || targetUrl.startsWith('javascript:')) return;
    const availW = window.screen.availWidth || 1400;
    const availH = window.screen.availHeight || 900;
    const width = Math.min(1000, Math.max(860, Math.round(availW * 0.65)));
    const height = Math.min(920, Math.max(680, Math.round(availH * 0.9)));
    const left = Math.max(0, Math.round((availW - width) / 2));
    const top = Math.max(0, Math.round((availH - height) / 2));
    const features = 'popup=yes,width=' + width + ',height=' + height + ',top=' + top + ',left=' + left + ',scrollbars=yes,resizable=yes';
    window.open(targetUrl, 'rn_preview_popup', features);
  }

  // 双击列表项：快捷在原窗口上方独立小弹窗打开预览
  listEl.addEventListener('dblclick', function (ev) {
    if (ev.target?.closest?.('.rn-ai-edit-label')) return;
    const item = ev.target && ev.target.closest ? ev.target.closest('.rn-item') : null;
    if (!item || !item.dataset.id) return;
    const link = item.querySelector('.rn-item-link');
    const targetUrl = link ? (link.getAttribute('href') || link.href) : '';
    openNotePopup(targetUrl);
  });
  }

  // 点击已选统计可快捷切换显示/隐藏已处理笔记
  const selCountBtn = $('rn-sel-count');
  if (selCountBtn) {
    selCountBtn.addEventListener('click', function () {
      if (!lastState) return;
      const allCandidates = Array.isArray(lastState.candidates) ? lastState.candidates : [];
      const mode = lastState.mode || 'uncollect';
      const processedSet = new Set((lastState.processed && lastState.processed[mode]) || []);
      const processedOnPage = allCandidates.filter(function (n) { return processedSet.has(n.id); }).length;
      if (processedOnPage > 0) {
        showProcessedNotes = !showProcessedNotes;
        applyState(lastState);
      }
    });
  }

  // 设置面板切换 (平滑向左滑入)
  const gearBtn = $('rn-gear');
  if (gearBtn) {
    gearBtn.addEventListener('click', function () {
      rnSetView('settings');
    });
  }

  // 关闭/返回主视图按钮 (平滑向右滑出收起)
  const closeBtn = $('rn-btn-close') || $('rn-btn-back');
  if (closeBtn) {
    closeBtn.addEventListener('click', function () {
      backFromSettings();
    });
  }

  document.querySelectorAll('#rn-settings [data-go]').forEach(btn => {
    btn.addEventListener('click', () => showSettingsPage(btn.dataset.go));
  });

  let saves = Promise.resolve();
  function saveChange(write) {
    const status = $('rn-save-state');
    status.textContent = '保存中…';
    $('status').classList.add('busy');
    const task = saves.then(write);
    saves = task.catch(() => {});
    const current = saves;
    task.then(() => {
      if (saves !== current) return;
      status.textContent = '已自动保存';
      $('status').classList.remove('busy');
    }, () => {
      if (saves === current) status.textContent = '保存失败，请重试';
    });
  }

  function saveSettingsPatch(patch) {
    saveChange(async () => {
      const response = await sendToTab('RN_UPDATE_SETTINGS', { settings: patch });
      if (response?.state?.settings) {
        syncSettings(response.state.settings);
        if (!response.ok) throw new Error('保存设置失败');
        return;
      }
      const stored = await chrome.storage.local.get('rn:settings');
      const settings = C.clampSettings({ ...stored['rn:settings'], ...patch });
      await chrome.storage.local.set({ 'rn:settings': settings });
      syncSettings(settings);
    });
  }

  const settingFields = ['minDelay', 'maxDelay', 'maxPerRun', 'cooldownEvery', 'cooldownMs'];
  settingFields.forEach(key => {
    const input = $('rn-' + key);
    input.addEventListener('change', () => {
      if (input.value === '') {
        input.value = (lastState?.settings?.[key] ?? C.DEFAULTS[key]) / settingScale(key);
        return;
      }
      saveSettingsPatch({ [key]: Math.round(input.valueAsNumber * settingScale(key)) });
    });
  });
  $('reset').addEventListener('click', () => {
    if (confirm('将五项清理参数恢复为默认值？外观和 AI 配置将保留。')) {
      saveSettingsPatch(Object.fromEntries(settingFields.map(key => [key, C.DEFAULTS[key]])));
    }
  });
  $('rn-appearance').querySelectorAll('button').forEach(btn => {
    btn.addEventListener('click', () => {
      applyAppearance(btn.value);
      saveSettingsPatch({ appearance: btn.value });
    });
  });

  const clearBtn = $('rn-clear');
  if (clearBtn) {
    clearBtn.addEventListener('click', async function () {
      await sendToTab('RN_CLEAR_RECORDS');
      requestState();
    });
  }

  // AI 设置相关事件绑定
  const aiKeyEye = $('rn-ai-key-eye');
  if (aiKeyEye) {
    aiKeyEye.addEventListener('click', function () {
      const keyInput = $('rn-ai-key');
      if (!keyInput) return;
      const isPass = keyInput.type === 'password';
      keyInput.type = isPass ? 'text' : 'password';
      const SVG_EYE = '<svg class="rn-eye-svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
      const SVG_EYE_OFF = '<svg class="rn-eye-svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>';
      aiKeyEye.setAttribute('aria-label', isPass ? '隐藏密钥' : '显示密钥');
      aiKeyEye.innerHTML = isPass ? SVG_EYE_OFF : SVG_EYE;
    });
  }

  const aiClearBtn = $('rn-ai-clear');
  if (aiClearBtn) {
    aiClearBtn.addEventListener('click', async function () {
      if (isAiAnalyzing) {
        alert('请等待本次分类结束后再清空。');
        return;
      }
      if (!confirm('确定清空本地主标签、手动修改和清理建议吗？')) return;
      if (!(await RNAI.clearTags())) {
        alert('无法清空标签，请重试。');
        return;
      }
      aiTagsCache = {};
      aiPendingIds.clear();
      activeTagFilter = 'all';
      doSearchLocally();
      alert('已清空本地 AI 标签缓存！');
    });
  }

  // 赞赏支持弹窗事件绑定
  const sponsorModal = $('rn-sponsor-modal');
  const sponsorCloseBtn = $('rn-sponsor-close');
  const hdrSponsorBtn = $('rn-btn-sponsor-hdr');
  const reminders = $('rn-reminders');
  if (reminders && chrome.storage?.local) {
    reminders.disabled = true;
    chrome.storage.local.get(['rn:reminders']).then(values => {
      reminders.checked = values['rn:reminders'] !== false;
      reminders.disabled = false;
    });
    reminders.onchange = async () => {
      try {
        await chrome.storage.local.set({ 'rn:reminders': reminders.checked, ...(!reminders.checked ? { 'rn:savedTotal': null } : {}) });
      } catch {
        reminders.checked = !reminders.checked;
      }
    };
  }
  if (reminders && localBuild) {
    const preview = document.createElement('button');
    preview.type = 'button';
    preview.className = 'row';
    preview.innerHTML = '<b>预览收藏提醒</b><span class="sub"></span>';
    const scenes = [['first', '首次使用'], ['return', '回访'], ['ten', '随机翻 10 篇'], ['resume', '继续回顾']];
    let index = 0;
    const updateLabel = () => { preview.lastElementChild.textContent = '开发版 · ' + scenes[index][1]; };
    updateLabel();
    preview.onclick = async () => {
      if (lastState?.mounted === false && index > 1) index = 0;
      preview.disabled = true;
      const result = await globalThis.previewOolo('reminder-' + scenes[index][0])
        .finally(() => { preview.disabled = false; });
      if (result !== true) return showToast(result);
      index = (index + 1) % (lastState?.mounted === false ? 2 : scenes.length);
      updateLabel();
    };
    reminders.closest('.row').after(preview);
  }
  const settingsSponsorBtn = $('rn-btn-sponsor-settings');

  if (hdrSponsorBtn) {
    hdrSponsorBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      openSponsorModal();
    });
  }
  if (settingsSponsorBtn) {
    settingsSponsorBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      openSponsorModal();
    });
  }
  if (sponsorCloseBtn) {
    sponsorCloseBtn.addEventListener('click', function () {
      closeSponsorModal();
    });
  }
  if (sponsorModal) {
    sponsorModal.addEventListener('click', function (ev) {
      if (ev.target === sponsorModal) {
        closeSponsorModal();
      }
    });
  }
  window.addEventListener('keydown', function (ev) {
    if (labelEditor?.open || ev.isComposing || composingQuery !== null) return;
    // macOS 上 Option 会改变 ev.key，按物理键位识别。
    if (localBuild && settingsOpen && ev.code === 'KeyM' && ev.altKey && ev.shiftKey && !ev.ctrlKey && !ev.metaKey) {
      if (!sponsorModal?.hidden || document.activeElement?.matches('input, textarea, select, [contenteditable]')) return;
      ev.preventDefault();
      if (!ev.repeat) previewMilestone();
      return;
    }
    if (ev.key === 'Escape' || ev.key === 'Esc' || ev.keyCode === 27) {
      if (sponsorModal && !sponsorModal.hidden) {
        closeSponsorModal();
      } else if (settingsOpen) {
        backFromSettings();
      } else {
        sendToTab('RN_CLOSE_STACK_VIEW').then(requestState).catch(function () {});
      }
    }

    // 智能快捷键撤销 (Mac: Cmd+Z, Windows/Linux: Ctrl+Z)
    const isMac = typeof navigator !== 'undefined' && (/Mac|iPhone|iPod|iPad/i.test(navigator.platform) || /Macintosh/i.test(navigator.userAgent));
    const isUndoKey = (isMac ? ev.metaKey : ev.ctrlKey) && !ev.shiftKey && (ev.key === 'z' || ev.key === 'Z');
    // 侧栏仍持有键盘焦点时转发叠卡快捷键，不接管搜索框或其他控件。
    if (lastState?.stackOpen && !settingsOpen && sponsorModal?.hidden &&
        document.activeElement === document.body && !ev.defaultPrevented &&
        !ev.altKey && !ev.shiftKey && (isUndoKey || (!ev.ctrlKey && !ev.metaKey &&
          [' ', 'Enter', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(ev.key)))) {
      ev.preventDefault();
      if (!ev.repeat || ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
        sendToTab('RN_STACK_SHORTCUT', { key: isUndoKey ? 'undo' : ev.key, repeat: ev.repeat });
      }
      return;
    }
    if (isUndoKey && !settingsOpen) {
      const activeTag = document.activeElement ? document.activeElement.tagName : '';
      if (activeTag !== 'INPUT' && activeTag !== 'TEXTAREA' && !document.activeElement?.isContentEditable &&
          !ev.repeat && !$('rn-log-undo').disabled) {
        ev.preventDefault();
        $('rn-log-undo').click();
      }
    }
  });

  // 监听来自 content.js 的主动状态广播（保证实时性）
  chrome.runtime.onMessage.addListener(function (msg, sender) {
    if (!msg || typeof msg.type !== 'string') return;
    // 每个小红书页面启动时都会广播，包括 window.open 出来的笔记页。
    if (sender?.tab && sender.tab.id !== activeTabId) return;
    if ((msg.type === 'RN_STATE_UPDATED' || msg.type === 'RN_MILESTONE_UNLOCKED') && msg.state) {
      if (localBuild && settingsOpen && msg.state.scanning && !lastState?.scanning) rnSetView('main');
      applyState(msg.state);
    } else if (msg.type === 'RN_FILTER_CLEARED') {
      clearSearchInput();
    }
  });

  // 监听标签页切换与更新
  chrome.tabs.onActivated.addListener(function (activeInfo) {
    if (panelWindowId !== null && activeInfo.windowId !== panelWindowId) return;
    if (activeInfo.tabId !== activeTabId) {
      clearTimeout(pendingFilter?.timer);
      pendingFilter = null;
      lastSyncedStackSig = '';
    }
    requestState();
  });

  chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
    if (tabId === activeTabId && changeInfo.status === 'complete') {
      ensurePortConnection(activeTabId);
      requestState();
    }
  });

  window.addEventListener('beforeunload', function () {
    if (sidepanelPort) {
      try { sidepanelPort.disconnect(); } catch (e) {}
      sidepanelPort = null;
    }
  });
}

/* ============================ 初始化与启动 ============================ */

async function initAiSettings() {
  if (!RNAI?.PROVIDERS) return;
  const provider = $('rn-provider');
  const region = $('rn-region');
  const workspace = $('rn-workspace');
  const url = $('rn-base-url');
  const model = $('rn-model');
  const manual = $('rn-model-id');
  const key = $('rn-ai-key');
  const test = $('rn-ai-test');
  const clear = $('rn-clear-key');
  const result = $('rn-test-result');
  const link = $('rn-key-link');
  let active, saved;
  for (const [id, service] of Object.entries(RNAI.PROVIDERS)) {
    provider.add(new Option(service.name, id));
  }

  function report(text, error = false) {
    result.hidden = !text;
    result.classList.toggle('error', error);
    result.textContent = text;
    if (text) result.scrollIntoView?.({block: 'nearest'});
  }

  function busy(value) {
    for (const control of $('ai').querySelectorAll('input,select,button')) control.disabled = value;
  }

  function draft() {
    return {provider: provider.value, region: region.value, workspace: workspace.value,
      baseUrl: url.value, model: model.value || manual.value, apiKey: key.value};
  }

  function matches(config, other) {
    return other?.apiKey && config.provider === other.provider && config.baseUrl === other.baseUrl &&
      config.model === other.model && config.apiKey === other.apiKey;
  }

  function refresh() {
    report('');
    manual.hidden = !!model.value;
    test.textContent = '测试并启用';
    const endpoint = $('rn-endpoint');
    try {
      const base = RNAI.resolveBaseUrl(draft());
      endpoint.textContent = '分类时，笔记 ID、标题、作者名和标签名将发送至 ' + new URL(base).hostname;
      if (provider.value === 'custom') endpoint.textContent += '。请求地址为 ' + base + '/chat/completions';
      if (!draft().model.trim()) return;
      const config = RNAI.normalizeConfig(draft());
      if (matches(config, active)) test.textContent = '重新测试';
      else if (matches(config, saved)) test.textContent = '启用已验证配置';
    } catch (e) {
      endpoint.textContent = e.message;
    }
  }

  function render(config) {
    saved = config;
    provider.value = config.provider;
    const service = RNAI.PROVIDERS[config.provider];
    const name = RNAI.PROVIDERS[active.provider].name;
    const summary = active.apiKey ? name + ' · ' + active.model : name + ' · 待配置';
    $('modelName').textContent = summary;
    $('rn-active-ai').textContent = active.apiKey ? '当前使用 ' + name : '尚未启用 AI 分类';
    $('rn-active-model').textContent = active.apiKey ? active.model : '为 ' + name + ' 填写密钥，或选择其他服务商';
    $('rn-qwen-options').hidden = config.provider !== 'qwen';
    $('rn-custom-options').hidden = config.provider !== 'custom';
    region.value = config.region || 'cn-beijing';
    workspace.value = config.workspace || '';
    url.value = config.provider === 'custom' ? config.baseUrl : '';
    link.hidden = !service.link;
    link.href = service.link || '';
    model.replaceChildren(...service.models.map(id => new Option(id, id)), new Option('手动填写模型 ID', ''));
    model.hidden = !service.models.length;
    model.value = service.models.includes(config.model) ? config.model : '';
    manual.value = model.value ? '' : config.model;
    key.value = config.apiKey;
    clear.hidden = !config.apiKey;
    $('rn-key-note').textContent = config.provider === 'deepseek' ? 'DeepSeek 密钥保存在本机。' : '密钥仅在本次浏览器会话中保存，重启后需重新填写。';
    refresh();
  }

  provider.addEventListener('change', async () => {
    if (key.type === 'text') $('rn-ai-key-eye').click();
    busy(true);
    key.value = '';
    try {
      render(await RNAI.loadConfig(provider.value));
    } catch {
      render(active);
      report('读取配置失败，请重试', true);
    } finally { busy(false); }
  });
  for (const input of [region, workspace, url]) {
    input.addEventListener(input === region ? 'change' : 'input', () => {
      key.value = '';
      refresh();
    });
  }
  model.addEventListener('change', refresh);
  manual.addEventListener('input', refresh);
  key.addEventListener('input', refresh);

  test.addEventListener('click', async () => {
    busy(true);
    try {
      const config = RNAI.normalizeConfig(draft());
      if (!config.apiKey) throw new Error('请填写 API 密钥');
      if (config.provider !== 'deepseek') {
        const granted = await chrome.permissions.request(RNAI.hostPermission(config));
        if (!granted) throw new Error('未授权访问该服务地址');
      }
      if (!matches(config, saved) || matches(config, active)) {
        report('正在用示例笔记测试分类…');
        const response = await RNAI.testConnection(config);
        if (!response.ok) throw new Error(response.error);
      }
      await RNAI.saveConfig(config);
      active = config;
      render(config);
      report('已启用 ' + RNAI.PROVIDERS[config.provider].name + '，已有分类保持不变。');
    } catch (e) {
      report(e.message + '。当前配置未更改。', true);
    } finally { busy(false); }
  });

  clear.addEventListener('click', async () => {
    busy(true);
    try {
      await RNAI.clearKey(saved.provider);
      if (active.provider === saved.provider) active.apiKey = '';
      render({...saved, apiKey: ''});
      report('已清除该平台密钥，已有分类保持不变。');
    } catch { report('清除密钥失败，请重试', true); }
    finally { busy(false); }
  });
  busy(true);
  try {
    active = await RNAI.loadConfig();
    render(active);
  } catch { report('读取配置失败，请重新打开侧边栏', true); return; }
  busy(false);
}

async function boot() {
  if (RNAI && RNAI.loadSavedTags) {
    aiTagsCache = (await RNAI.loadSavedTags()) || {};
  }
  const stored = await chrome.storage?.local?.get('rn:settings').catch(() => null);
  syncSettings(C.clampSettings(stored?.['rn:settings']));
  await initAiSettings();
  bindEvents();
  await requestState();
  // 轮询作为兜底保活
  pollTimer = setInterval(requestState, 1000);
}

document.addEventListener('DOMContentLoaded', boot);
