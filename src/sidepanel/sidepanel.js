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
const $ = (id) => document.getElementById(id);
const $$ = (sel) => Array.prototype.slice.call(document.querySelectorAll(sel));

const CUP_SVG_INLINE = '<svg class="rn-cup-icon rn-cup-inline" width="12" height="12" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M7 6.5C7 5.67 7.67 5 8.5 5H15.5C16.33 5 17 5.67 17 6.5V7H7V6.5Z" fill="#F8FAFC" stroke="#CBD5E1" stroke-width="0.8"/><rect x="5.5" y="7" width="13" height="2.2" rx="1.1" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="0.6"/><path d="M6.6 9.2L7.8 19.3C7.9 20.3 8.7 21 9.7 21H14.3C15.3 21 16.1 20.3 16.2 19.3L17.4 9.2H6.6Z" fill="#1E3A8A"/><path d="M7.1 13.2C8.6 14.3 10.3 14.6 12 14C13.7 13.4 15.4 13.6 16.9 14.3L16.2 19.3C16.1 20.3 15.3 21 14.3 21H9.7C8.7 21 7.9 20.3 7.8 19.3L7.1 13.2Z" fill="#FFFFFF"/><circle cx="12" cy="11.4" r="1.1" fill="#FFFFFF"/></svg>';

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
let listRenderLimit = 200;
let currentAppearance = 'auto';
const fixedEmptyQuotes = {};
let lastSyncedStackMode = null;
let lastSyncedStackSig = '';
let syncStackTimer = null;

function syncCurrentFilterToStack() {
  clearTimeout(syncStackTimer);
  syncStackTimer = setTimeout(async function () {
    if (!lastState) return;
    const qEl = $('rn-q');
    const query = qEl ? qEl.value.trim() : '';
    const candList = getUnprocessedCandidates(lastState);
    const filtered = getFilteredVisible(candList, query, activeTagFilter);
    const hasFilter = !!(query || (activeTagFilter && activeTagFilter !== 'all'));
    const ids = hasFilter ? filtered.map(function (n) { return n.id; }) : null;
    await sendToTab('RN_SYNC_STACK_FILTER', {
      keyword: query,
      tag: activeTagFilter,
      ids: ids,
    });
  }, 60);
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

function ensurePortConnection(tabId) {
  if (typeof tabId !== 'number') return;
  if (sidepanelPort && sidepanelPort.__tabId === tabId) return;
  if (sidepanelPort) {
    try { sidepanelPort.disconnect(); } catch (e) {}
    sidepanelPort = null;
  }
  try {
    if (chrome.tabs && chrome.tabs.connect) {
      sidepanelPort = chrome.tabs.connect(tabId, { name: 'rn-sidepanel' });
      sidepanelPort.__tabId = tabId;
      sidepanelPort.onDisconnect.addListener(function () {
        if (chrome.runtime && chrome.runtime.lastError) {
          // 消费掉非活跃页面的断开错误，防止控制台打印噪声
        }
        sidepanelPort = null;
      });
    }
  } catch (e) {
    sidepanelPort = null;
  }
}

/* ============================ 与当前标签页通信 ============================ */

let isInjecting = false;

let lastProfileTabId = null;
let popupOpeningTimer = 0;

function isNotePreviewTab(tab) {
  if (!tab) return false;
  const url = tab.url || tab.pendingUrl || '';
  if (/xiaohongshu\.com\/(?:explore|discovery\/item|404)\b/i.test(url)) return true;
  // 在主动呼出弹窗的 2 秒窗口期内，任何初生空白页或未就绪页面均视为主体弹窗
  if (Date.now() - popupOpeningTimer < 2000) {
    if (!url || url === 'about:blank' || url.startsWith('chrome://')) return true;
  }
  return false;
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  let candidate = (tabs && tabs[0]) || null;
  if (!candidate) {
    const allTabs = await chrome.tabs.query({ active: true, currentWindow: true });
    candidate = (allTabs && allTabs[0]) || null;
  }

  // 核心防线：如果当前获得焦点的标签页是笔记预览弹窗或 popup 独立小窗，坚决锁定在个人主页
  if (candidate && lastProfileTabId) {
    let isPopup = isNotePreviewTab(candidate);
    if (!isPopup && candidate.windowId) {
      try {
        const win = await chrome.windows.get(candidate.windowId);
        if (win && win.type === 'popup') {
          isPopup = true;
        }
      } catch (e) {}
    }

    if (isPopup) {
      try {
        const profileTab = await chrome.tabs.get(lastProfileTabId);
        if (profileTab && profileTab.url && /xiaohongshu\.com\/user\/profile/i.test(profileTab.url)) {
          return profileTab;
        }
      } catch (e) {
        lastProfileTabId = null;
      }
    }
  }

  // 记录合法的个人主页标签 ID
  if (candidate && candidate.url && /xiaohongshu\.com\/user\/profile/i.test(candidate.url)) {
    lastProfileTabId = candidate.id;
  }

  return candidate;
}

async function sendToTab(type, data) {
  const tab = await getActiveTab();
  if (!tab || typeof tab.id !== 'number') return null;
  activeTabId = tab.id;
  ensurePortConnection(activeTabId);
  try {
    return await chrome.tabs.sendMessage(activeTabId, Object.assign({ type: type }, data || {}));
  } catch (e) {
    const msg = (e && e.message) || String(e);
    const isConnErr = msg.includes('Receiving end does not exist') || msg.includes('Could not establish connection');

    // 智能自愈：若因扩展刚重载/更新导致页面内容脚本未挂载，尝试动态无感补注并重试
    if (isConnErr && chrome.scripting && tab.url && /xiaohongshu\.com|rednote\.com/.test(tab.url) && !isInjecting) {
      isInjecting = true;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: activeTabId },
          files: ['src/core.js', 'src/content/style.js', 'src/content/content.js'],
        });
        await chrome.scripting.executeScript({
          target: { tabId: activeTabId },
          files: ['src/page/bridge.js'],
          world: 'MAIN',
        });
        await new Promise(function (resolve) { setTimeout(resolve, 200); });
        ensurePortConnection(activeTabId);
        const retryRes = await chrome.tabs.sendMessage(activeTabId, Object.assign({ type: type }, data || {}));
        return retryRes;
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
  const tab = await getActiveTab();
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

  const res = await sendToTab('RN_GET_STATE');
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
  const bannerTitle = $('rn-mode-title');
  if (bannerTitle) {
    bannerTitle.innerHTML = '已读取 <b id="rn-s-cand">–</b> 条收藏';
  } else if ($('rn-s-cand')) {
    $('rn-s-cand').textContent = '–';
  }
  if ($('rn-s-sel')) $('rn-s-sel').textContent = '–';
  if ($('rn-s-ok')) $('rn-s-ok').textContent = '–';
  if ($('rn-s-fail')) $('rn-s-fail').textContent = '–';
  if ($('rn-hit')) $('rn-hit').textContent = '0/0';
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
  if ($('rn-undo')) $('rn-undo').disabled = true;
  if ($('rn-log-undo')) {
    $('rn-log-undo').disabled = true;
    $('rn-log-undo').hidden = true;
  }
  if ($('rn-list')) $('rn-list').innerHTML = '<div class="rn-empty">' + message + '</div>';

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
    alert.innerHTML = '⛔ 触发风控熔断，已停止！建议休息 30 分钟后再试。';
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

  const modeBanner = $('rn-mode-banner');
  if (modeBanner) {
    const isUnlike = st.mode === 'unlike';
    const isOwn = !!st.isOwnNotes;
    const bannerTitle = $('rn-mode-title');
    const bannerSub = $('rn-mode-sub');
    const bannerBadge = $('rn-mode-badge');
    const bannerIcon = $('rn-mode-icon');
    const curCount = isUnlike ? unlikeNum : uncollectNum;

    const SVG_ICON_STAR = '<svg width="14" height="14" viewBox="0 0 24 24" fill="#f59e0b" stroke="#f59e0b" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>';
    const SVG_ICON_HEART = '<svg width="14" height="14" viewBox="0 0 24 24" fill="#ff2442" stroke="#ff2442" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path></svg>';
    const SVG_ICON_NOTES = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line></svg>';

    if (isOwn) {
      if (bannerTitle) bannerTitle.textContent = '当前模式：我的笔记（安全保护）';
      if (bannerSub) bannerSub.textContent = '请在小红书切换至「收藏」或「赞过」';
      if (bannerBadge) bannerBadge.textContent = '';
      if (bannerIcon) bannerIcon.innerHTML = SVG_ICON_NOTES;
    } else if (isUnlike) {
      if (bannerTitle) bannerTitle.innerHTML = '已读取 <b id="rn-s-cand">' + candCount + '</b> 条点赞';
      if (bannerSub) bannerSub.textContent = '跟随网页';
      if (bannerBadge) bannerBadge.textContent = '';
      if (bannerIcon) bannerIcon.innerHTML = SVG_ICON_HEART;
    } else {
      if (bannerTitle) bannerTitle.innerHTML = '已读取 <b id="rn-s-cand">' + candCount + '</b> 条收藏';
      if (bannerSub) bannerSub.textContent = '跟随网页';
      if (bannerBadge) bannerBadge.textContent = '';
      if (bannerIcon) bannerIcon.innerHTML = SVG_ICON_STAR;
    }
  }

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
  if ($('rn-s-ok')) $('rn-s-ok').textContent = String((st.stats && st.stats.ok) || processedOnPage);
  if ($('rn-s-fail')) $('rn-s-fail').textContent = String(st.stats ? st.stats.fail : 0);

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

  // 执行中温情陪伴微语录轮播
  const companionBanner = $('rn-companion-banner');
  if (companionBanner) {
    if (isRunning) {
      companionBanner.hidden = false;
      startCompanionRotation();
    } else {
      companionBanner.hidden = true;
      stopCompanionRotation();
    }
  }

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

  // 动态更新撤销按钮（设置中 + 底部操作面板，按需出现，智能匹配 Mac ⌘Z 与 Windows Ctrl+Z）
  const undoBtns = [$('rn-undo'), $('rn-log-undo')].filter(Boolean);
  const lastUndo = st.lastUndo;
  const isMac = typeof navigator !== 'undefined' && (/Mac|iPhone|iPod|iPad/i.test(navigator.platform) || /Macintosh/i.test(navigator.userAgent));
  const undoKeyLabel = isMac ? '⌘Z' : 'Ctrl+Z';

  undoBtns.forEach(function (btn) {
    const isLogUndo = btn.id === 'rn-log-undo';
    if (isRunning || isScanning) {
      btn.disabled = true;
    } else if (lastUndo && lastUndo.canUndo) {
      btn.disabled = false;
      if (isLogUndo) {
        btn.hidden = false;
        btn.title = lastUndo.type === 'single'
          ? ('撤销上一次操作（' + (lastUndo.title || lastUndo.noteId) + '） (' + undoKeyLabel + ')')
          : ('撤销上一次操作：批量处理的 ' + lastUndo.count + ' 篇笔记 (' + undoKeyLabel + ')');
        return;
      }
      const labelText = lastUndo.type === 'single'
        ? ('撤销 (' + undoKeyLabel + ')')
        : ('撤销 ' + lastUndo.count + '篇 (' + undoKeyLabel + ')');
      const innerLabel = btn.querySelector('.rn-undo-label');
      if (innerLabel) {
        innerLabel.textContent = labelText;
      } else {
        btn.textContent = labelText;
      }
      if (lastUndo.type === 'single') {
        btn.title = '撤销最近划走/处理的单篇笔记：' + (lastUndo.title || lastUndo.noteId) + ' (' + undoKeyLabel + ')';
      } else {
        btn.title = '撤销最近批量处理的 ' + lastUndo.count + ' 篇笔记 (' + undoKeyLabel + ')';
      }
    } else {
      btn.disabled = true;
      if (isLogUndo) {
        btn.hidden = true;
        btn.title = '当前没有可撤销的操作记录 (' + undoKeyLabel + ')';
        return;
      }
      const labelText = '撤销 (' + undoKeyLabel + ')';
      const innerLabel = btn.querySelector('.rn-undo-label');
      if (innerLabel) {
        innerLabel.textContent = labelText;
      } else {
        btn.textContent = labelText;
      }
      btn.title = '当前没有可撤销的操作记录 (' + undoKeyLabel + ')';
    }
  });

  const actionVerb = st.mode === 'unlike' ? '取消点赞' : '取消收藏';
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
  if (!userEditing && s.keyword !== undefined && qEl && s.keyword !== qEl.value) {
    qEl.value = s.keyword;
  }
  if (qClearEl && qEl) {
    qClearEl.hidden = !qEl.value;
  }
  const currentQuery = (qEl ? qEl.value : '').trim();

  // 根据当前搜索词与标签筛选过滤出展示内容
  const visList = getFilteredVisible(candList, currentQuery, activeTagFilter);

  // 搜索结果与筛选统计
  $('rn-hit').textContent = visList.length + '/' + candCount;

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

  // 渲染 AI 标签胶囊栏
  renderTagChips(candList);

  // 渲染笔记列表（在下方展示过滤命中的笔记）
  renderList(candList, visList, st, currentQuery);

  // 渲染设置项
  syncSettings(s);

  // 渲染日志
  renderLogs(st.logs || []);

  // 若叠卡浏览处于开启状态，当模式切换或筛选 pool 变化时实时同步叠卡数据源
  if (st.stackOpen) {
    const hasFilter = !!(currentQuery || (activeTagFilter && activeTagFilter !== 'all'));
    const curSig = (st.mode || '') + '|' + currentQuery + '|' + activeTagFilter + '|' + (hasFilter ? visList.map(function (n) { return n.id; }).join(',') : 'ALL');
    if (st.mode !== lastSyncedStackMode || (hasFilter && curSig !== lastSyncedStackSig)) {
      lastSyncedStackMode = st.mode;
      lastSyncedStackSig = curSig;
      syncCurrentFilterToStack();
    }
  } else {
    lastSyncedStackMode = null;
    lastSyncedStackSig = '';
  }
}

function renderTagChips(candidates) {
  const bar = $('rn-tag-filter-bar');
  const container = $('rn-tag-chips');
  if (!bar || !container) return;

  const candList = candidates || [];
  const counts = new Map();
  let unlabeled = 0;
  for (const note of candList) {
    const label = C.normalizeAiLabel(aiTagsCache[note.id]?.label);
    if (label) counts.set(label, (counts.get(label) || 0) + 1);
    else unlabeled++;
  }

  if (!candList.length) {
    bar.hidden = true;
    return;
  }

  bar.hidden = false;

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
  if (unlabeled || activeTagFilter === 'unlabeled') {
    chips.push('<button class="rn-chip' + (activeTagFilter === 'unlabeled' ? ' rn-chip-active' : '') +
      '" data-tag="unlabeled" type="button">待分类 <span class="rn-chip-cnt">' + unlabeled + '</span></button>');
  }

  container.innerHTML = chips.join('');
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
      container.innerHTML = '<div class="rn-empty">当前处于「我的笔记」页面。<br>RedNote Manager 仅管理您的收藏与赞过列表，<br>受安全保护不会读取您的原创笔记。<br>请在左侧小红书页面切换至「收藏」或「赞过」标签。</div>';
      return;
    }
    // 关键体验优化：如果页面上其实已经读到了笔记，但全部处于已处理状态被隐藏，明确告知用户并提供快捷操作
    if (allCandidates.length > 0) {
      container.innerHTML = '<div class="rn-empty">' +
        '🎉 当前页面已识别到 <b>' + allCandidates.length + '</b> 篇笔记，全部已标记为已处理（已为您自动隐藏）。<br>' +
        '如需重新查看这些笔记或再次操作，可点击下方按钮：' +
        '<div style="margin-top:12px; display:flex; gap:8px; justify-content:center;">' +
        '<button class="rn-btn rn-mini" id="rn-btn-toggle-show-processed" type="button">查看已处理笔记</button>' +
        '<button class="rn-btn rn-mini rn-btn-danger" id="rn-btn-quick-reset" type="button">清空已处理记录</button>' +
        '</div></div>';
      return;
    }
    const modeName = mode === 'unlike' ? '取消点赞' : '取消收藏';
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
    container.innerHTML = '<div class="rn-empty rn-empty-emotional" data-mode="' + esc(mode) + '">' +
      '<div class="rn-empty-quote-box">' +
      '  <div class="rn-empty-sparkle">' + (mode === 'unlike' ? '❤️' : '☕') + '</div>' +
      '  <div class="rn-empty-quote">' + esc(randomQuote) + '</div>' +
      '</div>' +
      '<div class="rn-empty-hint">' +
      '  当前「' + modeName + '」暂无待处理数据。<br>' +
      '  可在小红书页面自主浏览，或点击上方<b>【读取】</b>按钮自动读取。' +
      '</div>' +
      '</div>';
    return;
  }

  if (!visList.length) {
    const filterName = activeTagFilter === 'unlabeled' ? '待分类' : activeTagFilter.slice(6);
    const filterHint = activeTagFilter !== 'all' ? '（当前筛选：' + esc(filterName) + '）' : '';
    container.innerHTML = '<div class="rn-empty">未找到匹配「' + esc(query || '全部') + '」' + filterHint + ' 的笔记。<br>可按 Esc 清空搜索或点击「全部」标签查看全部 ' + candList.length + ' 篇已加载笔记。</div>';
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
        '<div class="rn-item-row">' +
          '<span class="rn-nm">' + esc(titleOf(n)) + '</span>' +
          '<a class="rn-item-link" href="' + esc(noteUrl) + '" target="_blank" rel="noopener" title="查看原文（悬浮小窗口打开）">' +
            '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>' +
          '</a>' +
        '</div>' +
        tagsHtml +
      '</div>' +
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

  container.innerHTML = topNotice + itemsHtml + footerHtml;
}

function syncSettings(s) {
  const active = document.activeElement;
  const setVal = function (id, val) {
    const el = $(id);
    if (el && active !== el && val !== undefined) el.value = val;
  };
  setVal('rn-minDelay', s.minDelay);
  setVal('rn-maxDelay', s.maxDelay);
  setVal('rn-maxPerRun', s.maxPerRun);
  setVal('rn-cooldownEvery', s.cooldownEvery);
  setVal('rn-cooldownMs', s.cooldownMs);
  setVal('rn-appearance', s.appearance || 'auto');
  applyAppearance(s.appearance || 'auto');
  const auto = $('rn-autoScroll');
  if (auto && active !== auto && typeof s.autoScroll === 'boolean') {
    auto.checked = s.autoScroll;
  }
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
      undoHtml = '<button class="rn-line-sponsor-btn" type="button" title="请作者喝杯咖啡">' + CUP_SVG_INLINE + '<span>请喝咖啡</span></button>';
    }
    return '<div class="rn-line' + cls + '">' +
      '<span class="rn-t">' + esc(l.t) + '</span> ' +
      '<span class="rn-msg">' + esc(l.msg) + '</span>' +
      (undoHtml ? undoHtml : '') +
      '</div>';
  }).join('');
  container.innerHTML = html;
  const hasSponsor = logs && logs.length && logs.some(function (l) { return l.isSponsor; });
  if (wasAtBottom || hasSponsor) container.scrollTop = container.scrollHeight;
}

function openSponsorModal() {
  const modal = $('rn-sponsor-modal');
  if (modal) {
    modal.hidden = false;
  }
}

function closeSponsorModal() {
  const modal = $('rn-sponsor-modal');
  if (modal) {
    modal.hidden = true;
  }
}

/* ============================ 视图切换引擎 (平滑横向滑入/滑出收起) ============================ */

function rnSetView(viewName) {
  const isSettings = viewName === 'settings';
  settingsOpen = isSettings;
  const bodyEl = document.querySelector('.rn-body');
  const mainView = $('rn-main-view');
  const settingsView = $('rn-settings');
  const closeBtn = $('rn-btn-close') || $('rn-btn-back');
  const gearBtn = $('rn-gear');
  const scanBtn = $('rn-scan');

  if (isSettings) {
    if (settingsView) {
      settingsView.hidden = false;
      settingsView.scrollTop = 0;
      void settingsView.offsetWidth; // 触发回流建立起始动画帧
    }
    if (bodyEl) {
      bodyEl.classList.add('rn-settings-open');
    }
    if (scanBtn) scanBtn.hidden = true;
    if (gearBtn) {
      gearBtn.hidden = true;
      gearBtn.classList.add('rn-active');
    }
    if (closeBtn) closeBtn.hidden = false;
  } else {
    if (bodyEl) bodyEl.classList.remove('rn-settings-open');
    if (scanBtn) scanBtn.hidden = false;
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

function bindEvents() {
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

  const undoBtn = $('rn-undo');
  if (undoBtn) {
    undoBtn.addEventListener('click', async function () {
      await sendToTab('RN_ACTION', { action: 'undo' });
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

  // 操作记录折叠/展开控制（默认展开，可收起为笔记列表腾出空间）
  let logExpanded = true;
  const logToggleBtn = $('rn-log-toggle');
  const logCollapse = $('rn-log-collapse');
  const logArrow = $('rn-log-arrow');
  if (logToggleBtn && logCollapse) {
    logToggleBtn.addEventListener('click', function () {
      logExpanded = !logExpanded;
      logCollapse.hidden = !logExpanded;
      if (logArrow) logArrow.textContent = logExpanded ? '▾' : '▸';
      logToggleBtn.classList.toggle('rn-collapsed', !logExpanded);
      logToggleBtn.title = logExpanded ? '收起操作记录' : '展开操作记录';
    });
  }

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
    const originalText = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '正在诊断…';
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
        btn.textContent = originalText;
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

  const previewMilestoneBtn = $('rn-btn-preview-milestone');
  let previewMilestoneIdx = 0;
  if (previewMilestoneBtn) {
    previewMilestoneBtn.addEventListener('click', async function () {
      const list = (C && C.MILESTONES) || [];
      if (!list.length) return;
      const m = list[previewMilestoneIdx % list.length];
      previewMilestoneIdx++;
      const res = await sendToTab('RN_PREVIEW_MILESTONE', { milestone: m, lifetime: m.count });
      if (!res || !res.ok) {
        log('请先在左侧打开小红书页面以在视口中央全屏预览里程碑特效', 'warn');
      }
    });
  }

  // 搜索筛选：本地即时响应 + 页面联动与叠卡数据完全同步
  const q = $('rn-q');
  let qTimer = null;

  function doSearchLocally() {
    if (!lastState) return;
    const query = q.value.trim();
    const allCandidates = Array.isArray(lastState.candidates) ? lastState.candidates : [];
    const mode = lastState.mode || 'uncollect';
    const processedSet = new Set((lastState.processed && lastState.processed[mode]) || []);
    const processedOnPage = allCandidates.filter(function (n) { return processedSet.has(n.id); }).length;

    const candList = getUnprocessedCandidates(lastState);
    const filtered = getFilteredVisible(candList, query, activeTagFilter);

    // 立即更新命中数与已选统计
    $('rn-hit').textContent = filtered.length + '/' + candList.length;

    // 动态调整全选按钮文案：无筛选时为「全选」，有搜索或标签筛选时为「全选命中」
    const selAllBtn = $('rn-sel-all');
    if (selAllBtn) {
      if (query || (activeTagFilter && activeTagFilter !== 'all')) {
        selAllBtn.textContent = '全选命中';
        selAllBtn.title = '勾选当前搜索/标签筛选命中的全部 ' + filtered.length + ' 篇未处理笔记';
      } else {
        selAllBtn.textContent = '全选';
        selAllBtn.title = '勾选当前列表的全部未处理笔记（共 ' + candList.length + ' 篇）';
      }
    }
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
    renderTagChips(candList);
    renderList(candList, filtered, lastState, query);

    // 立即实时向左侧页面正在浏览的叠卡同步筛选卡组
    syncCurrentFilterToStack();
  }

  const qClear = $('rn-search-clear');

  function clearSearchInput() {
    q.value = '';
    if (qClear) qClear.hidden = true;
    activeTagFilter = 'all';
    doSearchLocally();
    sendToTab('RN_SET_KEYWORD', { keyword: '' });
  }

  if (qClear) {
    qClear.addEventListener('click', function () {
      clearSearchInput();
      q.focus();
    });
  }

  if (q) {
    q.addEventListener('input', function () {
      if (qClear) qClear.hidden = !q.value;
      // 1. 本地即时计算并渲染搜索结果，并同步叠卡卡组
      doSearchLocally();

      // 2. 联动向小红书页面同步搜索词（暗化页面未命中的卡片）
      clearTimeout(qTimer);
      qTimer = setTimeout(async function () {
        await sendToTab('RN_SET_KEYWORD', { keyword: q.value });
      }, 120);
    });

    q.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        clearSearchInput();
      }
    });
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
      if (!res) {
        alert('未检测到小红书页面或通信超时。\n请确认左侧网页已打开小红书（xiaohongshu.com）主页并刷新页面重试。');
      } else if (!res.ok) {
        alert(res.reason || '当前未检测到笔记卡片：\n请在小红书页面向下滚动浏览加载内容，或点击「读取列表」后再试。');
      }
    });
  }

  function refreshAiList() {
    if (activeTagFilter !== 'all' && !getUnprocessedCandidates(lastState)
      .some(note => C.matchesAiLabel(aiTagsCache[note.id], activeTagFilter))) {
      activeTagFilter = 'all';
    }
    doSearchLocally();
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
        refreshAiList();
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

      // 动态读取输入框中的实时密钥，优先使用界面上的新输入并自动持久化，防止用户未点「保存」导致读取旧数据
      const inputKey = ($('rn-ai-key') ? $('rn-ai-key').value : '');
      const cleanedInputKey = (RNAI && RNAI.cleanApiKey) ? RNAI.cleanApiKey(inputKey) : inputKey.trim();

      let cfg = (RNAI && RNAI.loadConfig) ? await RNAI.loadConfig() : null;
      if (!cfg) cfg = Object.assign({}, RNAI.DEFAULT_CONFIG);
      const currentModel = $('rn-ai-model')?.value || cfg.model;

      // 若当前输入框有内容，且与存储不一致，自动同步并静默持久化保存
      if (cleanedInputKey) {
        if (cleanedInputKey !== cfg.apiKey || currentModel !== cfg.model) {
          cfg.apiKey = cleanedInputKey;
          cfg.model = currentModel;
          await RNAI.saveConfig(cfg);
        }
        // 回写规范化后的密钥至输入框
        if ($('rn-ai-key') && $('rn-ai-key').value !== cleanedInputKey) {
          $('rn-ai-key').value = cleanedInputKey;
        }
      }

      if (!cfg || !cfg.apiKey || !cfg.apiKey.trim()) {
        rnSetView('settings');
        const keyInput = $('rn-ai-key');
        if (keyInput) keyInput.focus();
        alert('请先在「⚙️ 设置与维护」中填写 DeepSeek API Key 并点击保存（可前往 platform.deepseek.com 获取）。');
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
      label.textContent = '整理主标签…';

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
        label.textContent = '分析中 (0/' + notesToAnalyze.length + ')';
        const newTags = await RNAI.analyzeNotes(cfg, notesToAnalyze, function (done, total) {
          label.textContent = '分析中 (' + done + '/' + total + ')';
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
        label.textContent = pendingCount ? '待重试 ' + pendingCount : '✓ 完成打标';

        refreshAiList();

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
    // 点击即时预览图标：普通点击优先呼出小红书原生详情弹窗；按住 Cmd/Ctrl 键则在新标签页打开
    const link = ev.target && ev.target.closest ? ev.target.closest('.rn-item-link') : null;
    if (link) {
      ev.preventDefault();
      ev.stopPropagation();
      const targetUrl = link.getAttribute('href') || link.href;
      const itemEl = link.closest('.rn-item');
      const noteId = itemEl ? itemEl.dataset.id : '';

      // 方案 B+：统一在原窗口上方以独立悬浮小弹窗打开（不开浏览器新页签，绝不破坏主页）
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
    popupOpeningTimer = Date.now();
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
      rnSetView('main');
    });
  }

  // 设置项保存
  const settingFields = ['minDelay', 'maxDelay', 'maxPerRun', 'cooldownEvery', 'cooldownMs'];
  settingFields.forEach(function (key) {
    const el = $('rn-' + key);
    if (!el) return;
    el.addEventListener('change', async function () {
      const patch = {};
      patch[key] = el.value;
      await sendToTab('RN_UPDATE_SETTINGS', { settings: patch });
      requestState();
    });
  });

  const autoScrollEl = $('rn-autoScroll');
  if (autoScrollEl) {
    autoScrollEl.addEventListener('change', async function () {
      await sendToTab('RN_UPDATE_SETTINGS', { settings: { autoScroll: !!autoScrollEl.checked } });
      requestState();
    });
  }

  const appEl = $('rn-appearance');
  if (appEl) {
    appEl.addEventListener('change', async function () {
      const val = appEl.value;
      applyAppearance(val);
      try {
        if (chrome && chrome.storage && chrome.storage.local) {
          const got = await chrome.storage.local.get('rn:settings');
          const current = (got && got['rn:settings']) || {};
          current.appearance = val;
          await chrome.storage.local.set({ 'rn:settings': current });
        }
      } catch (e) {}
      await sendToTab('RN_UPDATE_SETTINGS', { settings: { appearance: val } });
      requestState();
    });
  }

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
      aiKeyEye.innerHTML = isPass ? SVG_EYE_OFF : SVG_EYE;
    });
  }

  // 监听输入框变动并自动保存，防止用户填完直接使用时因未手动点保存而读取旧配置
  const aiKeyInput = $('rn-ai-key');
  if (aiKeyInput) {
    const handleKeyChange = async function () {
      const raw = aiKeyInput.value || '';
      const cleaned = (RNAI && RNAI.cleanApiKey) ? RNAI.cleanApiKey(raw) : raw.trim();
      if (cleaned !== raw) {
        aiKeyInput.value = cleaned;
      }
      const model = $('rn-ai-model')?.value || RNAI.DEFAULT_CONFIG.model;
      if (RNAI && RNAI.saveConfig) {
        await RNAI.saveConfig({ apiKey: cleaned, model: model, baseUrl: 'https://api.deepseek.com' });
      }
    };
    aiKeyInput.addEventListener('change', handleKeyChange);
    aiKeyInput.addEventListener('blur', handleKeyChange);
    aiKeyInput.addEventListener('paste', function () {
      setTimeout(handleKeyChange, 60);
    });
  }

  const aiModelSelect = $('rn-ai-model');
  if (aiModelSelect) {
    aiModelSelect.addEventListener('change', async function () {
      const rawKey = ($('rn-ai-key') ? $('rn-ai-key').value : '');
      const apiKey = (RNAI && RNAI.cleanApiKey) ? RNAI.cleanApiKey(rawKey) : rawKey.trim();
      if (RNAI && RNAI.saveConfig) {
        await RNAI.saveConfig({ apiKey: apiKey, model: aiModelSelect.value, baseUrl: 'https://api.deepseek.com' });
      }
    });
  }

  const aiSaveBtn = $('rn-ai-save');
  if (aiSaveBtn) {
    aiSaveBtn.addEventListener('click', async function () {
      const rawKey = ($('rn-ai-key') ? $('rn-ai-key').value : '');
      const apiKey = (RNAI && RNAI.cleanApiKey) ? RNAI.cleanApiKey(rawKey) : rawKey.trim();
      if ($('rn-ai-key')) $('rn-ai-key').value = apiKey;
      const model = $('rn-ai-model')?.value || RNAI.DEFAULT_CONFIG.model;
      if (RNAI && RNAI.saveConfig) {
        const saved = await RNAI.saveConfig({ apiKey: apiKey, model: model, baseUrl: 'https://api.deepseek.com' });
        alert(saved ? 'DeepSeek 密钥与配置已保存。' : '无法保存 DeepSeek 配置，请重试。');
      }
    });
  }

  const aiTestBtn = $('rn-ai-test');
  if (aiTestBtn) {
    aiTestBtn.addEventListener('click', async function () {
      const rawKey = ($('rn-ai-key') ? $('rn-ai-key').value : '');
      const apiKey = (RNAI && RNAI.cleanApiKey) ? RNAI.cleanApiKey(rawKey) : rawKey.trim();
      if ($('rn-ai-key')) $('rn-ai-key').value = apiKey;
      const model = $('rn-ai-model')?.value || RNAI.DEFAULT_CONFIG.model;
      if (!apiKey) {
        alert('请先填入 DeepSeek API Key');
        return;
      }
      // 测试前先自动同步保存
      if (RNAI && RNAI.saveConfig) {
        await RNAI.saveConfig({ apiKey: apiKey, model: model, baseUrl: 'https://api.deepseek.com' });
      }
      aiTestBtn.disabled = true;
      aiTestBtn.textContent = '测试中…';
      const res = await RNAI.testConnection({ apiKey: apiKey, model: model });
      aiTestBtn.disabled = false;
      aiTestBtn.textContent = '测试连接';
      if (res && res.ok) {
        alert('连接成功。DeepSeek 已返回有效的示例分类结果。');
      } else {
        alert('❌ 连接失败：' + (res && res.error ? res.error : '未知错误'));
      }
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
    if (labelEditor?.open) return;
    if (ev.key === 'Escape' || ev.key === 'Esc' || ev.keyCode === 27) {
      if (sponsorModal && !sponsorModal.hidden) {
        closeSponsorModal();
      } else if (settingsOpen) {
        rnSetView('main');
      } else {
        sendToTab('RN_CLOSE_STACK_VIEW').then(requestState).catch(function () {});
      }
    }

    // 智能快捷键撤销 (Mac: Cmd+Z, Windows/Linux: Ctrl+Z)
    const isMac = typeof navigator !== 'undefined' && (/Mac|iPhone|iPod|iPad/i.test(navigator.platform) || /Macintosh/i.test(navigator.userAgent));
    const isUndoKey = (isMac ? ev.metaKey : ev.ctrlKey) && !ev.shiftKey && (ev.key === 'z' || ev.key === 'Z');
    if (isUndoKey) {
      const activeTag = document.activeElement ? document.activeElement.tagName : '';
      if (activeTag !== 'INPUT' && activeTag !== 'TEXTAREA') {
        ev.preventDefault();
        sendToTab('RN_ACTION', { action: 'undo' }).then(requestState);
      }
    }
  });

  // 监听来自 content.js 的主动状态广播（保证实时性）
  chrome.runtime.onMessage.addListener(function (msg) {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'RN_STATE_UPDATED' && msg.state) {
      applyState(msg.state);
    } else if (msg.type === 'RN_MILESTONE_UNLOCKED' && msg.milestone) {
      // 页面端已在视口正中央大屏弹出里程碑成就与撒花特效，侧边栏仅在运行日志中记录喜讯
      const m = msg.milestone;
      log('达成里程碑成就 [' + (m.badge || '✨') + ' ' + (m.title || '') + ']！累计已断舍离 ' + (msg.lifetime || m.count) + ' 篇笔记 🌿', 'ok');
    } else if (msg.type === 'RN_FILTER_CLEARED') {
      const qInput = $('rn-q');
      const qClearBtn = $('rn-search-clear');
      if (qInput) qInput.value = '';
      if (qClearBtn) qClearBtn.hidden = true;
      activeTagFilter = 'all';
      doSearchLocally();
    }
  });

  // 监听标签页切换与更新
  chrome.tabs.onActivated.addListener(async function (activeInfo) {
    try {
      const tab = await chrome.tabs.get(activeInfo.tabId);
      if (tab && lastProfileTabId) {
        if (isNotePreviewTab(tab)) return;
        const win = await chrome.windows.get(tab.windowId);
        if (win && win.type === 'popup') return;
      }
    } catch (e) {}
    activeTabId = activeInfo.tabId;
    ensurePortConnection(activeTabId);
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
  if (RNAI && RNAI.loadConfig) {
    const cfg = await RNAI.loadConfig();
    const keyInput = $('rn-ai-key');
    const modelSelect = $('rn-ai-model');
    if (keyInput && cfg.apiKey) keyInput.value = cfg.apiKey;
    if (modelSelect) {
      const supported = Array.from(modelSelect.options).some(option => option.value === cfg.model);
      if (!supported) modelSelect.add(new Option(cfg.model, cfg.model));
      modelSelect.value = cfg.model;
    }
  }
}

async function boot() {
  if (RNAI && RNAI.loadSavedTags) {
    aiTagsCache = (await RNAI.loadSavedTags()) || {};
  }
  bindEvents();
  await initAiSettings();
  await requestState();
  // 轮询作为兜底保活
  pollTimer = setInterval(requestState, 1000);
}

document.addEventListener('DOMContentLoaded', boot);
