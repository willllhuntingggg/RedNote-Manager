/*
 * RedNote Manager · 页面交互与勾选样式
 * ---------------------------------------------------------------
 * 作用于小红书页面本身：卡片勾选框 + 底部已选条数浮动反馈栏 + 提示浮层
 */
globalThis.RNReminderStyle = `
  #rn-reminder {
    position:fixed; right:20px; bottom:88px; width:min(332px,calc(100vw - 40px));
    display:flex; align-items:center; gap:8px; padding:16px 16px 16px 8px;
    box-sizing:border-box; border:1px solid #bb814533; border-radius:22px;
    background:#fffaf0; color:#45352c; box-shadow:0 8px 36px #38200c26;
    font:14px/1.55 system-ui,sans-serif; text-align:left; pointer-events:auto;
  }
  :host([data-theme="dark"]) #rn-reminder { background:#302b29; color:#fff6e5; }
  #rn-reminder strong { font-size:13px; color:#b55926; }
  :host([data-theme="dark"]) #rn-reminder strong { color:#ffca88; }
  #rn-reminder p { margin:3px 0 12px; }
  #rn-reminder button { background:none; color:inherit; font:500 13px system-ui; cursor:pointer;
    border:0; padding:8px 10px; border-radius:16px; }
  #rn-reminder button:first-of-type { background:#ab4729; color:white; }
  #rn-reminder button:hover { text-decoration:underline; }
  @media (prefers-reduced-motion:no-preference) {
    #rn-reminder { animation:rnHello .32s ease-out; }
    @keyframes rnHello { from { opacity:0; transform:translateY(14px); } }
  }

  #rn-reminder strong { display:flex; align-items:center; gap:6px; padding-right:20px; }
  #rn-reminder .rn-brand-icon { width:16px; height:16px; border-radius:4px; background:#ff3851; display:grid; place-items:center; }
  #rn-reminder .rn-brand-icon::before { content:""; width:9px; height:9px; border:2px solid #fff; border-radius:50%;
    background:linear-gradient(-45deg,transparent 41%,white 42% 58%,transparent 59%); }
  #rn-reminder .rn-dismiss { position:absolute; top:6px; right:6px; padding:3px 8px; font-size:18px; }
`;
globalThis.RNStyle = globalThis.RNReminderStyle + `
  /* 卡片勾选框 */
  .rn-pick {
    position: absolute !important;
    top: 6px !important;
    left: 6px !important;
    width: 24px !important;
    height: 24px !important;
    border-radius: 8px !important;
    background: rgba(15, 15, 20, 0.6) !important;
    border: 1.5px solid rgba(255, 255, 255, 0.95) !important;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4) !important;
    z-index: 9999 !important;
    display: flex !important;
    align-items: center !important;
    justify-content: center !important;
    cursor: pointer !important;
    box-sizing: border-box !important;
    transition: transform 0.14s ease, background 0.14s ease, border-color 0.14s ease !important;
    backdrop-filter: blur(4px) !important;
  }
  .rn-pick::after {
    content: "";
    width: 5px;
    height: 9px;
    border: solid #fff;
    border-width: 0 2.2px 2.2px 0;
    transform: rotate(45deg) translateY(-1px);
    opacity: 0;
    transition: opacity 0.12s ease;
  }
  .rn-pick:hover {
    transform: scale(1.12) !important;
    background: rgba(15, 15, 20, 0.88) !important;
  }
  .rn-pick.rn-on {
    background: #ff2e4d !important;
    border-color: #fff !important;
  }
  .rn-pick.rn-on::after {
    opacity: 1 !important;
  }
  .rn-pick.rn-done {
    background: rgba(74, 222, 128, 0.9) !important;
    border-color: #4ade80 !important;
    cursor: default !important;
  }
  .rn-pick.rn-done::after {
    opacity: 1 !important;
  }
  .rn-card-sel {
    outline: 3px solid #ff2e4d !important;
    outline-offset: -3px !important;
    border-radius: 8px !important;
  }
  .rn-filter-mask {
    --rn-note-opacity: 0.62;
    position: absolute !important;
    inset: 0 !important;
    z-index: 2 !important;
    pointer-events: none !important;
    border-radius: inherit !important;
    background: var(--color-background, Canvas) !important;
    opacity: calc(1 - var(--rn-note-opacity)) !important;
  }
  .rn-card-done {
    opacity: 0.42 !important;
    filter: grayscale(0.75) !important;
    pointer-events: none !important;
    transition: opacity 0.25s ease, filter 0.25s ease !important;
  }
  html[data-rn-tab="0"] .rn-pick {
    display: none !important;
  }

  /* 底部已选条数浮动反馈栏 */
  .rn-bar-wrap {
    position: fixed !important;
    bottom: 24px !important;
    left: 50% !important;
    transform: translateX(-50%) !important;
    z-index: 2147483600 !important;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif !important;
    pointer-events: auto !important;
    display: flex !important;
    align-items: center !important;
    gap: 10px !important;
    padding: 8px 16px !important;
    background: rgba(22, 22, 28, 0.94) !important;
    border: 1px solid rgba(255, 255, 255, 0.18) !important;
    border-radius: 36px !important;
    box-shadow: 0 12px 36px rgba(0, 0, 0, 0.5), 0 0 0 1px rgba(255, 46, 77, 0.25) !important;
    color: #fff !important;
    backdrop-filter: blur(16px) !important;
    -webkit-backdrop-filter: blur(16px) !important;
    transition: transform 0.25s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.25s ease !important;
    box-sizing: border-box !important;
  }
  .rn-bar-wrap.rn-hidden {
    display: none !important;
    opacity: 0 !important;
    transform: translateX(-50%) translateY(28px) scale(0.92) !important;
    pointer-events: none !important;
  }

  /* 页面端筛选状态指示胶囊 */
  .rn-filter-pill {
    max-width: calc(100vw - 24px) !important;
    box-sizing: border-box !important;
    position: fixed !important;
    bottom: 24px !important;
    left: 50% !important;
    transform: translateX(-50%) !important;
    z-index: 2147483602 !important;
    display: none !important;
    align-items: center !important;
    gap: 8px !important;
    padding: 6px 14px 6px 12px !important;
    background: rgba(22, 22, 28, 0.94) !important;
    border: 1px solid rgba(255, 255, 255, 0.2) !important;
    border-radius: 30px !important;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(255, 46, 77, 0.22) !important;
    color: #fff !important;
    font-size: 12px !important;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif !important;
    backdrop-filter: blur(12px) !important;
    -webkit-backdrop-filter: blur(12px) !important;
    pointer-events: auto !important;
    user-select: none !important;
    transition: bottom 0.25s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.2s ease !important;
  }
  .rn-filter-pill.rn-show {
    display: flex !important;
  }
  .rn-filter-pill.rn-pill-stacked {
    bottom: 76px !important;
  }
  .rn-filter-pill-icon {
    font-size: 13px !important;
    line-height: 1 !important;
  }
  .rn-filter-pill-text {
    min-width: 0 !important;
    overflow: hidden !important;
    text-overflow: ellipsis !important;
    font-weight: 500 !important;
    color: #f1f1f5 !important;
    white-space: nowrap !important;
  }
  .rn-filter-pill-text b {
    color: #ff4d6a !important;
    font-weight: 700 !important;
    margin: 0 2px !important;
  }
  .rn-filter-pill-clear {
    all: unset !important;
    flex-shrink: 0 !important;
    cursor: pointer !important;
    background: rgba(255, 255, 255, 0.12) !important;
    color: #fff !important;
    border: 1px solid rgba(255, 255, 255, 0.18) !important;
    border-radius: 12px !important;
    padding: 2px 8px !important;
    font-size: 11px !important;
    font-weight: 500 !important;
    margin-left: 4px !important;
    transition: all 0.15s ease !important;
    white-space: nowrap !important;
  }
  .rn-filter-pill-clear:hover {
    background: rgba(255, 46, 77, 0.85) !important;
    border-color: #ff2e4d !important;
    color: #fff !important;
  }
  .rn-bar-badge {
    display: flex !important;
    align-items: center !important;
    justify-content: center !important;
    width: 24px !important;
    height: 24px !important;
    border-radius: 50% !important;
    background: linear-gradient(135deg, #ff2e4d, #ff5c78) !important;
    box-shadow: 0 2px 8px rgba(255, 46, 77, 0.45) !important;
    flex: 0 0 auto !important;
  }
  .rn-bar-badge svg {
    width: 13px !important;
    height: 13px !important;
    fill: #fff !important;
  }
  .rn-bar-info {
    display: flex !important;
    align-items: center !important;
    font-size: 13px !important;
    font-weight: 500 !important;
    color: #ededf2 !important;
    white-space: nowrap !important;
    user-select: none !important;
  }
  .rn-bar-count {
    font-weight: 700 !important;
    color: #ff4d6a !important;
    margin: 0 4px !important;
    font-size: 15px !important;
    display: inline-block !important;
    transition: transform 0.16s ease !important;
  }
  .rn-bar-count.rn-bump {
    transform: scale(1.35) !important;
  }
  .rn-bar-sep {
    width: 1px !important;
    height: 14px !important;
    background: rgba(255, 255, 255, 0.2) !important;
    margin: 0 2px !important;
  }
  .rn-bar-btn {
    all: unset !important;
    cursor: pointer !important;
    padding: 4px 10px !important;
    border-radius: 20px !important;
    font-size: 12px !important;
    font-weight: 500 !important;
    color: #cfcfe0 !important;
    background: rgba(255, 255, 255, 0.08) !important;
    border: 1px solid rgba(255, 255, 255, 0.12) !important;
    transition: all 0.15s ease !important;
    white-space: nowrap !important;
    user-select: none !important;
  }
  .rn-bar-btn:hover {
    background: rgba(255, 255, 255, 0.18) !important;
    color: #fff !important;
  }
  .rn-bar-btn.rn-bar-open {
    background: linear-gradient(135deg, #ff2e4d, #ff5c78) !important;
    color: #fff !important;
    border-color: #ff2e4d !important;
    font-weight: 600 !important;
    box-shadow: 0 2px 8px rgba(255, 46, 77, 0.35) !important;
  }
  .rn-bar-btn.rn-bar-open:hover {
    background: linear-gradient(135deg, #ff4664, #ff718a) !important;
  }

  /* 提示浮层 */
  .rn-bar-toast {
    position: absolute !important;
    bottom: calc(100% + 10px) !important;
    left: 50% !important;
    transform: translateX(-50%) translateY(6px) !important;
    background: rgba(18, 18, 24, 0.94) !important;
    border: 1px solid rgba(255, 255, 255, 0.18) !important;
    border-radius: 8px !important;
    padding: 6px 12px !important;
    font-size: 12px !important;
    color: #fff !important;
    white-space: nowrap !important;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.38) !important;
    backdrop-filter: blur(8px) !important;
    pointer-events: none !important;
    opacity: 0 !important;
    transition: opacity 0.2s ease, transform 0.2s cubic-bezier(0.16, 1, 0.3, 1) !important;
    user-select: none !important;
  }
  .rn-bar-toast.rn-show {
    opacity: 1 !important;
    transform: translateX(-50%) translateY(0) !important;
  }

  /* 全局悬浮提示（置于顶部中央，避免遮挡底部操作栏与叠卡操作按钮） */
  .rn-global-toast {
    position: fixed !important;
    top: 30px !important;
    bottom: auto !important;
    left: 50% !important;
    transform: translateX(-50%) translateY(-10px) !important;
    background: rgba(18, 18, 24, 0.94) !important;
    border: 1px solid rgba(255, 255, 255, 0.18) !important;
    border-radius: 20px !important;
    padding: 7px 16px !important;
    font-size: 12.5px !important;
    font-weight: 500 !important;
    color: #fff !important;
    white-space: nowrap !important;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45) !important;
    backdrop-filter: blur(10px) !important;
    -webkit-backdrop-filter: blur(10px) !important;
    pointer-events: none !important;
    opacity: 0 !important;
    z-index: 2147483647 !important;
    transition: opacity 0.18s ease, transform 0.18s cubic-bezier(0.16, 1, 0.3, 1) !important;
    user-select: none !important;
  }
  .rn-global-toast.rn-show {
    opacity: 1 !important;
    transform: translateX(-50%) translateY(0) !important;
  }

  /* ================= 叠卡速览模式 (Stack Deck Modal) ================= */
  .rn-stack-overlay {
    position: fixed !important;
    inset: 0 !important;
    z-index: 2147483640 !important;
    background: rgba(10, 10, 14, 0.78) !important;
    display: none !important;
    align-items: center !important;
    justify-content: center !important;
    opacity: 0 !important;
    pointer-events: none !important;
    transition: opacity 0.25s ease !important;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif !important;
    user-select: none !important;
  }
  .rn-stack-overlay.rn-open {
    display: flex !important;
    opacity: 1 !important;
    pointer-events: auto !important;
    backdrop-filter: blur(14px) !important;
    -webkit-backdrop-filter: blur(14px) !important;
  }
  .rn-stack-overlay.rn-stack-suspended {
    display: none !important;
    opacity: 0 !important;
    pointer-events: none !important;
  }

  .rn-stack-overlay {
    outline: none;
    --surface: #242630;
    --fill: #353845;
    --line: #454958;
    --ink: #f5f6fa;
    --quiet: #b4bacb;
    --primary: #eef1f8;
    --on-primary: #202635;
    --accent: #ff6980;
    overflow: auto;
  }
  .rn-stack-overlay[data-theme="light"] {
    background: rgba(243,246,250,.88) !important;
    --surface: #fff;
    --fill: #e8edf3;
    --line: #d9e1ea;
    --ink: #1d2837;
    --quiet: #59697e;
    --primary: #222c3b;
    --on-primary: #fff;
    --accent: #e64a65;
  }
  .rn-stack-box, .rn-stack-box * { box-sizing: border-box; }
  .rn-stack-box [hidden] { display: none !important; }
  .rn-stack-box {
    width: min(380px, 100vw - 28px);
    margin: auto;
    padding: 14px 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 14px;
    color: var(--ink);
    font-size: 14px;
    line-height: 1.4;
  }
  .rn-stack-box button {
    appearance: none;
    font: inherit;
    color: inherit;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    white-space: nowrap;
    cursor: pointer;
    background: transparent;
    border: 0;
    padding: 0;
    transition: background .15s, transform .15s;
  }
  .rn-stack-box button:disabled { cursor: default; opacity: .48; }
  .rn-stack-box button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .rn-stack-box button:not(:disabled):active { transform: scale(.97); }
  .rn-stack-header, .rn-stack-title-area, .rn-stack-order-group {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .rn-stack-header { width: 100%; margin-bottom: 12px; }
  .rn-stack-title-area { flex: 1; justify-content: space-between; }
  .rn-stack-order-group { background: var(--fill); gap: 1px; padding: 3px; border-radius: 11px; }
  .rn-stack-box .rn-stack-order-btn {
    font-size: 12px;
    padding: 6px 12px;
    border-radius: 8px;
    color: var(--quiet);
  }
  .rn-stack-order-btn.rn-active {
    background: var(--surface);
    color: var(--ink);
    box-shadow: 0 1px 4px #15233b1a;
    font-weight: 600;
  }
  .rn-stack-counter, .rn-card-meta span {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: 13px;
    color: var(--quiet);
    font-variant-numeric: tabular-nums;
  }
  .rn-stack-box .rn-stack-close { width: 32px; height: 32px; border-radius: 50%; color: var(--quiet); }
  .rn-stack-box:has(.rn-round:not([hidden])) .rn-stack-title-area { visibility: hidden; }
  .rn-round {
    width: 100%;
    text-align: center;
    background: var(--surface);
    border-radius: 21px;
    padding: clamp(16px, 5vh, 36px) 26px 20px;
    box-shadow: 0 10px 26px #10172720;
    color: var(--quiet);
    font-size: 13px;
  }
  .rn-stack-box .rn-round-mark {
    border: none; background: transparent; display: block; margin: 0 auto;
    width: clamp(96px, 18vh, 148px); padding: 0; cursor: pointer;
  }
  .rn-round-mark .rn-motion { display: block; width: 100%; overflow: visible; }
  .rn-round-mark:hover { filter: drop-shadow(0 4px 5px #2118201c); }
  .rn-round h2 { color: var(--ink); margin: 10px 0 20px; font-size: 21px; }
  .rn-round strong { display: block; font-size: 16px; color: var(--ink); margin-bottom: 6px; }
  .rn-round p {
    margin: 22px 0;
    border-top: 1px solid var(--line);
    padding: 18px 8px 0;
    line-height: 1.8;
    text-wrap: balance;
  }
  #rn-round-exit { padding: 10px; margin-top: 6px; }
  #rn-round-exit:hover { color: var(--ink); }
  @media (max-height: 520px) {
    .rn-stack-box .rn-round-mark { display: none; }
    .rn-round p { margin: 12px 0; padding-top: 10px; }
    .rn-round h2 { margin: 0 0 12px; }
  }
  .rn-stack-deck {
    width: 100%;
    height: clamp(242px, 100dvh - 200px, 492px);
    position: relative;
  }
  .rn-card-layer, .rn-card-main { position: absolute; inset: 0; border-radius: 21px; }
  .rn-layer-2 { inset: -12px 24px 50%; background: var(--line); }
  .rn-layer-1 { inset: -6px 12px 50%; background: var(--fill); }
  .rn-card-main {
    background: var(--surface);
    box-shadow: 0 10px 26px #1017272b, 0 1px 4px #10172714;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    z-index: 10;
  }
  /* 替身卡片：旧卡片飞走时盖在顶层向左甩出并淡出，底层新卡片原地不动直接出现 */
  .rn-farewell {
    position: absolute; inset: 0; z-index: 30; overflow: hidden;
    pointer-events: none; contain: strict;
  }
  .rn-farewell * { pointer-events: none !important; box-sizing: border-box; }
  .rn-paper-plane { position: absolute; width: 32%; left: 34%; top: 34%; z-index: 11; filter: drop-shadow(0 5px 6px #26375540); }
  .rn-farewell i { position: absolute; z-index: 11; border-radius: 50%; box-shadow: 0 0 9px 2px currentColor; }
  .rn-farewell[data-effect="leaves"] i { border-radius: 100% 0; box-shadow: inset 0 -4px #76432324; }
  .rn-farewell[data-effect="leaves"] i::after {
    content: ''; position: absolute; inset: 49% 4% auto; height: 1px;
    transform: rotate(-27deg); background: #fff7cf96;
  }
  .rn-card-ghost {
    position: absolute !important;
    inset: 0 !important;
    z-index: 20 !important;
    pointer-events: none !important;
    transform: translate3d(0, 0, 0) rotate(0deg) scale(1) !important;
    transition: transform 0.28s cubic-bezier(0.2, 0.85, 0.3, 1), opacity 0.24s ease !important;
  }
  .rn-card-ghost.rn-ghost-fly-out {
    transform: translate3d(-140%, 15px, 0) rotate(-16deg) scale(0.9) !important;
    opacity: 0 !important;
  }

  /* 点击上一个时：从左侧平滑滑入中央归位 */
  .rn-card-main.rn-entering-from-left {
    transform: translate3d(-135%, 15px, 0) rotate(-15deg) scale(0.92) !important;
    opacity: 0 !important;
    transition: none !important;
  }
  .rn-card-main.rn-enter-active {
    transform: translate3d(0, 0, 0) rotate(0deg) scale(1) !important;
    opacity: 1 !important;
    transition: transform 0.28s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.24s ease !important;
  }

  .rn-card-cover-box {
    flex: 1;
    min-height: 0;
    position: relative;
    background: var(--fill);
    display: grid;
    place-items: center;
    overflow: hidden;
    cursor: pointer;
  }
  .rn-card-cover-img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    transition: transform .25s;
  }
  .rn-card-cover-box:hover .rn-card-cover-img { transform: scale(1.035); }
  .rn-card-cover-empty { font-size: 38px; color: var(--quiet); }
  .rn-card-status-pill {
    position: absolute;
    top: 12px;
    right: 12px;
    background: #10223099;
    color: white;
    padding: 6px 11px;
    border-radius: 18px;
    font-size: 12px;
  }
  .rn-card-info-box {
    position: relative;
    padding: 16px 18px;
    min-height: 108px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 9px;
  }
  .rn-card-main:not(.rn-stack-empty) .rn-card-info-box::before {
    content: "";
    position: absolute;
    inset: 0 0 auto;
    height: 3px;
    background: linear-gradient(to right, var(--accent) var(--position), var(--fill) var(--position));
  }
  .rn-card-title {
    cursor: pointer;
    font-size: 17px;
    font-weight: 600;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  .rn-card-meta { display: flex; align-items: center; gap: 10px; }
  .rn-card-meta span:empty { display: none; }
  .rn-card-meta .rn-card-tag {
    margin-left: auto;
    padding: 4px 8px;
    max-width: 55%;
    font-size: 12px;
    background: var(--fill);
    border-radius: 7px;
  }
  .rn-stack-actions {
    display: grid;
    width: 100%;
    grid-template-columns: 1fr 1.65fr 1fr;
    gap: 10px;
  }
  .rn-stack-box .rn-action-nav-btn, .rn-stack-box .rn-stack-action-btn {
    width: 100%;
    height: 46px;
    border-radius: 13px;
    background: var(--surface);
    border: 1px solid var(--line);
    font-size: 13px;
  }
  .rn-stack-box .rn-stack-action-btn {
    background: var(--primary);
    color: var(--on-primary);
    font-weight: 600;
    border: 0;
  }
  .rn-stack-box kbd {
    font: 11px system-ui;
    padding: 2px 5px;
    border: 1px solid color-mix(in srgb,currentColor 30%,transparent);
    border-radius: 5px;
  }
  #rn-stack-undo {
    font-size: 13px;
    color: var(--quiet);
    padding: 5px 10px;
    border-radius: 9px;
  }
  .rn-stack-close:hover, .rn-action-nav-btn:not(:disabled):hover,
  #rn-stack-undo:not(:disabled):hover { background: var(--fill); }
  .rn-stack-action-btn:not(:disabled):hover { opacity: .88; }
  .rn-stack-empty .rn-card-cover-box, .rn-stack-empty .rn-card-title { cursor: default; }
  .rn-stack-empty .rn-card-info-box { text-align: center; }
  .rn-stack-empty .rn-card-meta { flex-direction: column; }
  .rn-stack-empty .rn-card-author { white-space: normal; }
  #rn-stack-sponsor { background: var(--fill); font-size: 13px; padding: 9px 16px; border-radius: 10px; }
  #rn-stack-sponsor-code {
    position: absolute;
    width: min(92%, 320px);
    height: 94%;
    object-fit: contain;
  }
  .rn-stack-box:has(.rn-stack-empty) .rn-stack-title-area { visibility: hidden; }
  .rn-stack-box:has(.rn-stack-empty) .rn-stack-header { margin-bottom: 0; }
  .rn-stack-deck:has(.rn-stack-empty):not(:has(#rn-stack-sponsor-code:not([hidden]))) {
    height: 246px;
  }
  .rn-stack-empty .rn-card-cover-box { background: var(--surface); }
  .rn-stack-empty .rn-card-cover-empty:has(svg[aria-hidden]) { width: auto; background: none; }
  .rn-stack-empty .rn-card-cover-empty {
    color: #299971;
    font-size: 36px;
    line-height: 72px;
    width: 72px;
    border-radius: 50%;
    background: #29997118;
    text-align: center;
  }
  .rn-stack-empty .rn-card-info-box { padding: 0 16px 24px; }
  .rn-stack-empty .rn-card-title { font-size: 20px; }
  .rn-stack-empty .rn-card-meta { gap: 16px; }
  .rn-stack-deck:has(#rn-stack-sponsor-code:not([hidden])) { min-height: 362px; }
  #rn-stack-sponsor:hover { color: var(--accent); }

  @media (max-width: 385px) {
    .rn-stack-actions { gap: 5px; }
    .rn-stack-box .rn-action-nav-btn { font-size: 12px; gap: 2px; }
    .rn-stack-box .rn-stack-order-btn { padding-inline: 8px; }
  }
  @media (max-width: 325px) {
    .rn-stack-action-btn kbd { display: none; }
  }
  @media (max-height: 580px) {
    .rn-stack-box { gap: 8px; padding: 8px 0; }
    .rn-stack-deck { height: max(232px, 100dvh - 168px); }
    .rn-card-info-box { padding: 10px 14px; min-height: 86px; gap: 5px; }
    .rn-card-title { font-size: 15px; }
    .rn-stack-box .rn-action-nav-btn, .rn-stack-box .rn-stack-action-btn { height: 38px; }
  }

  /* 底部条与筛选指示胶囊浅色适配 */
  .rn-bar-wrap[data-theme="light"] {
    background: rgba(255, 255, 255, 0.94) !important;
    border-color: rgba(0, 0, 0, 0.1) !important;
    box-shadow: 0 12px 36px rgba(0, 0, 0, 0.12), 0 0 0 1px rgba(255, 46, 77, 0.2) !important;
    color: #191924 !important;
  }
  .rn-bar-wrap[data-theme="light"] .rn-bar-info {
    color: #191924 !important;
  }
  .rn-bar-wrap[data-theme="light"] .rn-bar-btn {
    background: #f1f5f9 !important;
    border: 1px solid #cbd5e1 !important;
    color: #334155 !important;
  }
  .rn-bar-wrap[data-theme="light"] .rn-bar-btn:hover {
    background: #e2e8f0 !important;
    color: #0f172a !important;
  }
  .rn-filter-pill[data-theme="light"] {
    background: rgba(255, 255, 255, 0.94) !important;
    border-color: rgba(0, 0, 0, 0.12) !important;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.1), 0 0 0 1px rgba(255, 46, 77, 0.2) !important;
    color: #191924 !important;
  }
  .rn-filter-pill[data-theme="light"] .rn-filter-pill-clear:not(:hover) {
    background: #f1f5f9 !important;
    border-color: #cbd5e1 !important;
    color: #334155 !important;
  }
  .rn-filter-pill[data-theme="light"] .rn-filter-pill-text {
    color: #334155 !important;
  }

  .rn-page-milestone-overlay {
    display:none; position:fixed; inset:0; z-index:2147483647; pointer-events:none;
    font:14px/1.45 system-ui,sans-serif; --paper:#fffaf1; --ink:#35261d; --accent:#94502f;
  }
  .rn-page-milestone-overlay[data-theme="dark"] { --paper:#302b29; --ink:#fff6e5; --accent:#ffca88; }
  .rn-page-milestone-overlay.rn-open { display:flex; justify-content:center; align-items:center; }
  .rn-story { background:var(--paper); color:var(--ink); border-radius:24px; text-align:center;
    box-shadow:0 12px 40px #16141b30; overflow:hidden; position:relative; width:min(360px,92vw); }
  .rn-story * { box-sizing:border-box; }
  #rn-story-art > svg { display:block; width:100%; height:auto; }
  .rn-story-copy { padding:20px 12px; }
  .rn-story-label { color:var(--accent); font-size:12px; font-weight:600; letter-spacing:1px; }
  .rn-story-total { margin:3px 0 6px; font-weight:600; }
  #rn-page-m-count { font-size:29px; font-variant-numeric:tabular-nums; }
  .rn-story footer, #rn-page-m-close { display:none; }
  .rn-page-milestone-overlay:not([data-tier="card"]) {
    align-items:flex-start; justify-content:flex-end; padding:clamp(12px,9vh,76px) 14px 0;
  }
  .rn-page-milestone-overlay:not([data-tier="card"]) .rn-story {
    display:flex; align-items:center; width:auto; max-width:92vw; text-align:left;
    border-radius:18px; animation:rnVisit var(--rn-visit) both;
  }
  [data-tier] .rn-story button { border:none; font:inherit; font-weight:600; cursor:pointer; }
  [data-tier]:not([data-tier="card"]) .rn-story-copy { padding:13px 18px 13px 0; }
  [data-tier]:not([data-tier="card"]) .rn-story-label { display:none; }
  [data-tier]:not([data-tier="card"]) .rn-story-total { margin:0; font-size:13px; color:var(--accent); }
  [data-tier]:not([data-tier="card"]) #rn-page-m-count { font-size:18px; }
  [data-tier="peek"] #rn-story-art { width:84px; }

  .rn-page-milestone-overlay[data-tier="card"] { background:#15151e88; pointer-events:auto; backdrop-filter:blur(7px); }
  [data-tier="card"] .rn-story { max-height:94dvh; overflow:auto; animation:rnArrive .35s ease-out; }
  [data-tier="card"] #rn-page-m-close { display:block; position:absolute; z-index:1; top:12px; right:12px;
    background:#fffc; color:#32271d; border-radius:50%; width:32px; height:32px; font-size:20px; }
  [data-tier="card"] footer { display:flex; gap:10px; padding:0 20px 20px; }
  .rn-story footer button { flex:1; border-radius:13px; padding:12px 5px; color:var(--ink); background:#b58b5d25; }
  #rn-page-m-ok { background:var(--ink); color:var(--paper); }
  .rn-stack-overlay.rn-open ~ .rn-page-milestone-overlay:not([data-tier="card"]) {
    padding-top:clamp(134px,calc(50dvh - 210px),42dvh);
    padding-right:max(14px,calc(50vw - 188px));
  }
  .rn-stack-overlay.rn-open ~ .rn-page-milestone-overlay[data-tier="stage"] { justify-content:center; padding-inline:10px; }
  [data-tier="stage"] #rn-story-art { width:min(168px,36vw); }
  .rn-story button:hover { filter:brightness(.91); }
  .rn-actor,.rn-hat,.rn-stars { transform-box:fill-box; transform-origin:50% 93%; }
  .rn-story .rn-motion { overflow:visible; }
  [data-chapter="10"] .rn-motion { animation:rnPeek var(--rn-visit) both; }
  [data-chapter="100"] .rn-actor { animation:rnHop 1.2s .25s; }
  .rn-hat { animation:rnHat 1.1s both; }
  .rn-stars { animation:rnTwinkle 1.3s ease-in-out 3; }
  [data-chapter="300"] .rn-motion { animation:rnFlight var(--rn-visit) both; position:relative; }
  .rn-page-milestone-overlay[data-chapter="300"] .rn-story { overflow:visible; }
  .rn-page-milestone-overlay[data-chapter="300"] { overflow:hidden; }
  [data-chapter="300"] #rn-story-art { width:min(138px,34vw); }
  [data-chapter="300"] .rn-story-copy { animation:rnLeave var(--rn-visit) both; }
  @keyframes rnLeave { 0%,65% {opacity:1} 79%,100% {opacity:0} }
  [data-chapter="500"] .rn-actor { animation:rnDoze 2.8s ease-in-out 2; }
  .rn-comet { animation:rnComet 1.5s both; }
  .rn-friend { animation:rnJoin 2.3s both; }
  @keyframes rnVisit { 0%,100% { opacity:0; transform:translateY(-12px); } 12%,88% {opacity:1;transform:none;} }
  @keyframes rnArrive { from { opacity:0; transform:translateY(18px); } }
  @keyframes rnPeek { 0%,100% {transform:translateY(110%)} 22%,75% {transform:rotate(-9deg)} 46% {transform:rotate(7deg)} }
  @keyframes rnHop { 25%,71% {transform:scale(1.08,.9)} 48% {transform:translateY(-16px) rotate(-7deg)} }
  @keyframes rnHat { 0%,30% { transform:translateY(-85px) rotate(28deg); } 76% {transform:translateY(5px)} }
  @keyframes rnTwinkle { 50% {opacity:.36} }
  @keyframes rnFlight {
    0% { transform:translate(-64%,28%) rotate(9deg) }
    17% { transform:translate(0,4%) rotate(4deg) }
    38% { transform:translate(0,-6%) rotate(-4deg) }
    60% { transform:translate(-8%,2%) rotate(3deg) }
    78% { transform:translate(45%,-64%) rotate(-19deg) }
    100% { transform:translate(305%,-121%) rotate(6deg) scale(.54) }
  }
  @keyframes rnDoze { 50% {transform:scale(1.025,.96) rotate(-3deg)} }
  @keyframes rnComet { from {transform:translate(120px,-52px); opacity:0} 40% {opacity:1} to {transform:translate(-88px,46px); opacity:0} }
  @keyframes rnJoin { 0%,20% { transform:translate(-170px,50px) scale(.42) } 68% {transform:translate(156px,51px) scale(.48)} }
  .rn-motion-picker {
    position:absolute; top:8px; left:8px; max-width:calc(100% - 16px); z-index:50;
    font:13px system-ui; background:var(--surface); color:var(--ink); padding:7px;
    border:1px solid var(--line); border-radius:10px;
  }
  .rn-all-kept .rn-round-mark { animation:rnHop 1.1s ease-out; }
  .rn-review-total { font-size:12px; margin-top:6px; font-variant-numeric:tabular-nums; }
  .rn-stack-empty .rn-card-cover-empty .rn-motion { display:block; width:135px; }
  .rn-page-milestone-overlay:not([data-tier="card"]) .rn-story {
    background:transparent; box-shadow:none; overflow:visible;
  }
  [data-tier="peek"] .rn-story-copy, [data-tier="stage"] .rn-story-copy {
    background:color-mix(in srgb,var(--paper) 84%,transparent);
    backdrop-filter:blur(14px) saturate(125%); border-radius:16px;
    box-shadow:0 4px 18px #14243821; min-width:0;
  }
  [data-tier="peek"] #rn-story-art, [data-tier="stage"] #rn-story-art {
    position:relative; z-index:1; margin-right:-16px;
    filter:drop-shadow(0 2px 2px #2a1b1940);
  }
  .rn-page-milestone-overlay[data-tier="peek"] .rn-story-copy,
  .rn-page-milestone-overlay[data-tier="stage"] .rn-story-copy { padding:12px 15px 12px 24px; }
  [data-tier="stage"] .rn-story-copy { min-height:86px; display:grid; align-content:center; }
  .rn-page-milestone-overlay[data-tier="visit"] .rn-story-total { display:none; }
  .rn-page-milestone-overlay[data-tier="visit"] #rn-story-art { width:min(114px,30vw); filter:drop-shadow(0 2px 2px #fff9); }
  [data-tier="visit"] #rn-page-m-desc { color:#fff; font-weight:650; text-shadow:0 1px 3px #142138,0 0 5px #192439; -webkit-text-stroke:2px #19243994; paint-order:stroke fill; }
  [data-tier="visit"]:is([data-chapter="fast"],[data-chapter="back"],[data-chapter="random"]) .rn-story-copy { display:none; }
  .rn-stack-overlay.rn-open ~ .rn-page-milestone-overlay[data-tier="visit"] {
    align-items:center; justify-content:flex-start; padding:0 10px 0 max(10px,calc(50vw - 190px));
  }
  [data-tier="visit"] #rn-story-art { animation:rnNudge var(--rn-visit) both; }
  @keyframes rnNudge { 0%,100% {transform:translate(-38%,16px) rotate(-12deg)} 17%,82% {transform:none} }
  [data-kind="review"] .scope { animation:rnSurvey 3.6s ease-in-out; }
  [data-kind="review"] .beam { animation:rnTwinkle 1.3s 4; }
  @keyframes rnSurvey { 25% {transform:translateX(8px)} 68% {transform:translateX(-8px)} }
  @media (prefers-reduced-motion: reduce) {
    .rn-page-milestone-overlay .rn-story,.rn-story *,.rn-all-kept .rn-round-mark { animation:none !important; }
  }
`;
