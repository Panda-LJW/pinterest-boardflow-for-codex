(function startPinterestInboxCollector() {
  "use strict";

  if (document.getElementById("pinterest-inbox-extension-root")) return;
  const shared = globalThis.PinterestInboxShared;
  const selected = new Map();
  let enabled = true;
  let panelHidden = false;
  let mode = "quick";
  let downloadQuality = shared.DEFAULT_DOWNLOAD_QUALITY;
  let currentJobId = null;
  // UI group of jobs already submitted to the existing serial background queue.
  const currentJobs = new Map();
  let cancellingQueue = false;
  let submissionError = "";
  let scanningBoard = false;
  let abortBoardScan = false;
  let qualityTouched = false;
  let jobNotice = "";
  let position = null;
  // Per-pin visual state: queued | downloading | saved | failed. savedPins is the persisted history.
  const pinStates = new Map();
  const savedPins = new Set();
  const PIN_LABELS = { queued: "排队中", downloading: "下载中…", saved: "✓ 已保存", failed: "下载失败", history: "✓" };
  const DEFAULT_STATUS = "";

  const root = document.createElement("div");
  root.id = "pinterest-inbox-extension-root";
  root.style.cssText = "position:fixed;right:14px;top:78px;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif";
  const shadow = root.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <style>
      :host{--paper:#faf9f6;--surface:#fff;--ink:#242522;--muted:#797b74;--line:#e7e7e0;--soft:#efefe8;--red:#d91c3b;--tint:#fcecef;--green:#0a7f45;color-scheme:light}
      *{box-sizing:border-box}[hidden],.hidden{display:none!important}
      .panel{width:272px;contain:layout;max-width:calc(100vw - 16px);max-height:calc(100dvh - 24px);overflow-y:auto;padding:12px;border:1px solid var(--line);border-radius:16px;background:var(--paper);box-shadow:0 8px 32px #24252224;color:var(--ink);font-size:12px;line-height:1.5}
      .head,.identity,.head-actions,.selection-row,.progress-label,.setting-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
      .head{cursor:grab;user-select:none;touch-action:none}.head.dragging{cursor:grabbing}
      .identity{justify-content:flex-start;min-width:0}.identity>div{min-width:0}.mark{display:block;width:30px;height:30px;flex:none;border-radius:8px;object-fit:contain}
      .title{font-weight:750;font-size:13px;letter-spacing:-.3px;white-space:nowrap}.sub{margin-top:1px;color:var(--muted);font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:130px;font-variant-numeric:tabular-nums}
      .head-actions{gap:4px;flex:none}button{font:inherit;font-weight:600;color:inherit;border:1px solid transparent;cursor:pointer;border-radius:9px;background:var(--soft);padding:8px;transition:background-color 150ms,transform 120ms,box-shadow 150ms}
      button:hover:not(:disabled){background:var(--line)}button:active:not(:disabled){transform:scale(.96)}button:disabled{opacity:.42;cursor:default}button:focus-visible{outline:2px solid var(--red);outline-offset:3px}
      .power,.collapse{padding:4px 8px;height:26px;background:var(--surface);border-color:var(--line);font-size:10px}.power[aria-pressed="false"]{background:var(--ink);color:var(--surface);border-color:var(--ink)}.collapse{width:26px;padding:5px}.collapse svg{display:block;width:14px;fill:none;stroke:currentColor;stroke-width:1.8;transition:transform 180ms}
      .collapsed{width:auto;padding:6px 7px 6px 7px;border-radius:999px}.collapsed .power{display:none}.collapse[aria-expanded="false"] svg{transform:rotate(180deg)}.collapsed .head{cursor:pointer}
      .morphing{overflow:hidden!important;display:flex;flex-direction:column;align-items:flex-end;will-change:width,height}.morphing>.head{align-self:stretch;flex:none}.morphing>.body{flex:none}
      .morphing .head-actions{position:relative}.morphing .power{position:absolute;right:calc(100% + 4px);white-space:nowrap;pointer-events:none}
      .body{padding-top:12px}.modes,.qualities{display:grid;gap:4px}.modes{grid-template-columns:1fr 1fr;padding:3px;border-radius:11px;background:var(--soft)}.modes button{padding:6px 5px;background:none;color:var(--muted);font-size:11px}.modes button.active{background:var(--surface);color:var(--ink);box-shadow:0 1px 4px #0000000b}
      .status:empty{display:none}.hint:empty{height:0;margin:0 0 10px}.hint{margin:7px 2px 10px;font-size:10.5px;color:var(--muted);line-height:1.6}
      .setting-row{width:100%;padding:8px 10px;background:var(--surface);border-color:var(--line);font-size:11px;font-weight:500;text-align:left}.setting-row .value{margin-left:auto;font-weight:650}.setting-row svg{width:12px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;transition:transform 180ms}.setting-row[aria-expanded="true"] svg{transform:rotate(180deg)}
      .quality-panel{margin-top:6px}.qualities{grid-template-columns:repeat(3,1fr)}.qualities button{font-size:10px;padding:7px 3px;background:var(--surface);border-color:var(--line)}.qualities button.active{background:var(--tint);border-color:var(--red);color:var(--red)}
      .quality-detail{margin:6px 2px 0;color:var(--muted);font-size:10px}
      .stack{display:grid;gap:7px;margin-top:10px}.selection-row{padding:0 2px;font-size:11px}.selection-row strong{font-variant-numeric:tabular-nums}.text-button{padding:3px 5px;background:none;color:var(--muted);font-size:10px}
      .stack button.action{width:100%;padding:9px 5px;font-size:11px;background:var(--surface);border-color:var(--line)}.stack .primary{background:var(--red)!important;border-color:var(--red)!important;color:white}.stack .primary:hover:not(:disabled){background:#b91934!important}
      .progress-area{margin-top:10px;padding:10px 11px;border:1px solid var(--line);border-radius:12px;background:var(--surface)}.progress-label{font-size:10px;color:var(--muted)}.progress-label strong{color:var(--ink);font-weight:650}progress{display:block;width:100%;height:5px;margin:8px 0 10px;accent-color:var(--red);border:0;border-radius:6px;overflow:hidden}progress::-webkit-progress-bar{background:var(--soft)}progress::-webkit-progress-value{background:var(--red);transition:width 180ms}
      .stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;font-size:9px;color:var(--muted)}.stats strong{display:block;color:var(--ink);font-size:16px;font-weight:650;font-variant-numeric:tabular-nums}.stats .failed strong{color:var(--red)}
      .status{margin:10px 2px 0;color:var(--muted);font-size:10.5px;line-height:1.6;overflow-wrap:anywhere}.status[data-kind="error"]{color:var(--red)}.cancel{width:100%;margin-top:8px;background:var(--tint);color:var(--red);font-size:11px}.paused .body{padding-top:4px}
      @media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}button:active:not(:disabled){transform:none}}
      @media(prefers-color-scheme:dark){:host{--paper:#232421;--surface:#2b2d29;--ink:#eeeeea;--muted:#a2a69b;--line:#3f423a;--soft:#32352e;--red:#ff647e;--tint:#422930;color-scheme:dark}.stack .primary{color:#251b1d}}
    </style>
    <section class="panel" aria-label="Pinterest BoardFlow 下载器">
      <div id="head" class="head" title="拖动移动面板，双击复位"><div class="identity"><img class="mark" alt="" aria-hidden="true" src="${chrome.runtime.getURL("icons/icon-128.png")}"><div><div class="title">Pinterest BoardFlow</div><div id="qualitySummary" class="sub">智能轻量 · 就绪</div></div></div><div class="head-actions"><button id="toggleEnabled" class="power" aria-pressed="true" aria-label="暂停 Pinterest BoardFlow 采集">暂停</button><button id="collapse" class="collapse" aria-label="收起面板" aria-expanded="true" aria-controls="body" title="收起面板"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 10 4-4 4 4"/></svg></button></div></div>
      <div id="body" class="body"><div id="controls">
        <div class="modes" role="group" aria-label="图片选择方式"><button id="quick" class="active" aria-pressed="true" title="点图即存，⌘ / Ctrl 点击照常打开">单张下载</button><button id="multi" aria-pressed="false" title="点图勾选，选好后统一下载">多选下载</button></div>
        <p id="modeHint" class="hint"></p>
        <button id="qualityToggle" class="setting-row" aria-expanded="false" aria-controls="qualityPanel"><span>保存质量</span><span id="qualityValue" class="value">智能轻量</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button>
        <div id="qualityPanel" class="quality-panel" hidden>
          <div class="qualities" role="group" aria-label="图片保存质量"><button data-quality="original">原图</button><button data-quality="high">JPEG 高清</button><button data-quality="light" class="active">智能轻量</button></div>
          <p id="qualityDetail" class="quality-detail">都从 originals 原图获取。WebP 原样保留，其他图片仅在体积更小时缩小。</p>
        </div>
        <div class="stack">
          <button id="downloadPin" class="action primary" hidden>下载这张 Pin</button>
          <div id="selectionArea" class="stack" style="margin:0" hidden>
            <div class="selection-row"><span>已选 <strong id="selectionCount">0</strong> 张</span><button id="clearSelected" class="text-button" disabled>清空选择</button></div>
            <button id="downloadSelected" class="action primary" disabled>下载已选</button>
          </div>
          <button id="downloadBoard" class="action" title="按住 ⇧ 点击：连此前下载过的也重新下载">下载整个图版</button>
        </div>
      </div>
      <div id="progressArea" class="progress-area" hidden><div class="progress-label"><strong id="progressPhase">下载中</strong><span id="progressCount">0 / 0</span></div><progress id="progress" max="1" value="0" aria-label="下载处理进度"></progress><div class="stats"><div><strong id="successCount">0</strong>已保存</div><div><strong id="skippedCount">0</strong>已跳过</div><div class="failed"><strong id="failedCount">0</strong>失败</div></div></div>
      <div id="status" class="status" role="status" aria-live="polite">${DEFAULT_STATUS}</div>
      <button id="cancel" class="cancel hidden">取消下载队列</button>
      </div>
    </section>`;

  const quickButton = shadow.getElementById("quick");
  const multiButton = shadow.getElementById("multi");
  const selectedButton = shadow.getElementById("downloadSelected");
  const boardButton = shadow.getElementById("downloadBoard");
  const pinButton = shadow.getElementById("downloadPin");
  const selectionArea = shadow.getElementById("selectionArea");
  const cancelButton = shadow.getElementById("cancel");
  const status = shadow.getElementById("status");
  const panel = shadow.querySelector(".panel");
  const head = shadow.getElementById("head");
  const body = shadow.getElementById("body");
  const controls = shadow.getElementById("controls");
  const toggleEnabledButton = shadow.getElementById("toggleEnabled");
  const qualitySummary = shadow.getElementById("qualitySummary");
  const qualityToggle = shadow.getElementById("qualityToggle");
  const qualityPanel = shadow.getElementById("qualityPanel");
  const qualityButtons = [...shadow.querySelectorAll("[data-quality]")];
  const clearSelectedButton = shadow.getElementById("clearSelected");
  const progressArea = shadow.getElementById("progressArea");
  const progress = shadow.getElementById("progress");
  const collapseButton = shadow.getElementById("collapse");

  function storageSet(values) {
    try { chrome.storage.local.set(values); } catch { /* storage unavailable: keep in-memory state */ }
  }

  function setStatus(text, kind = "info") {
    status.textContent = text;
    status.dataset.kind = kind;
  }

  function isActive() {
    return enabled && !panelHidden;
  }

  function busyNow() {
    return scanningBoard || Boolean(currentJobId);
  }

  function setBusy(busy) {
    cancelButton.classList.toggle("hidden", !busy);
    boardButton.disabled = busy || !enabled;
    selectedButton.disabled = busy || !enabled || selected.size === 0;
    qualityButtons.forEach((button) => { button.disabled = busy || !enabled; });
    quickButton.disabled = multiButton.disabled = busy || !enabled;
    clearSelectedButton.disabled = busy || !enabled || selected.size === 0;
    pinButton.disabled = !enabled || scanningBoard || cancellingQueue || (busy && mode !== "quick");
    panel.setAttribute("aria-busy", String(busy));
  }

  function idleSummary() {
    return `${shared.DOWNLOAD_QUALITIES[downloadQuality].label} · 就绪`;
  }

  function setQuality(nextQuality, persist = true) {
    downloadQuality = shared.normalizeDownloadQuality(nextQuality);
    qualityButtons.forEach((button) => {
      const active = button.dataset.quality === downloadQuality;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    const selectedQuality = shared.DOWNLOAD_QUALITIES[downloadQuality];
    if (!busyNow()) qualitySummary.textContent = idleSummary();
    shadow.getElementById("qualityValue").textContent = selectedQuality.label;
    shadow.getElementById("qualityDetail").textContent = downloadQuality === "light"
      ? "都从 originals 原图获取。WebP 原样保留，其他图片仅在体积更小时缩小。"
      : downloadQuality === "high" ? "全分辨率 JPEG 90；透明图片保留为 PNG，体积可能增大。" : "保留原始分辨率、文件字节与真实格式。";
    if (persist) {
      qualityTouched = true;
      storageSet({ downloadQuality, downloadQualityVersion: shared.QUALITY_PREFERENCE_VERSION });
    }
  }

  function setMode(nextMode) {
    if (currentJobId || scanningBoard || !enabled) return;
    mode = nextMode;
    quickButton.classList.toggle("active", mode === "quick");
    multiButton.classList.toggle("active", mode === "multi");
    quickButton.setAttribute("aria-pressed", String(mode === "quick"));
    multiButton.setAttribute("aria-pressed", String(mode === "multi"));
    toggleSection(selectionArea, mode === "multi");
    if (mode === "quick") {
      clearSelection();
      setStatus("");
    } else {
      setStatus("");
    }
  }

  function bestImageUrl(image) {
    const candidates = [shared.bestSrcsetUrl(image.getAttribute("srcset")), image.currentSrc, image.src].filter(Boolean);
    return candidates.find(shared.isPinterestImageUrl) ?? null;
  }

  function assetFromAnchor(anchor, pinId = selectedKey(anchor), boardSlug = shared.boardSlugFromUrl(location.href)) {
    if (!pinId) return { asset: null, reason: "无 Pin ID" };
    const card = anchor.closest('[data-test-id="pin"]') ?? anchor.parentElement ?? anchor;
    if (card.querySelector("video")) return { asset: null, reason: "视频 Pin" };
    const image = anchor.querySelector("img") ?? card.querySelector("img");
    const imageUrl = image ? bestImageUrl(image) : null;
    if (!imageUrl) return { asset: null, reason: "无静态图片", retry: true };
    const title = titleFromCard(card, image, pinId);
    return {
      asset: {
        pinId,
        boardSlug,
        title,
        imageUrl
      },
      reason: null
    };
  }

  function selectedKey(anchor) {
    return shared.parsePinId(anchor.href);
  }

  function titleFromCard(card, image, pinId) {
    const structuredTitle = card.querySelector('[data-test-id="pinrep-footer-organic-title"]')?.textContent
      || card.querySelector('[data-test-id="pinrep-footer"] h2')?.textContent
      || card.querySelector("h2")?.textContent;
    // Reading innerText can force layout. A structured title already takes precedence.
    const title = structuredTitle || card.innerText?.split("\n").map((line) => line.trim()).find(Boolean);
    return shared.cleanPinTitle(title || image.getAttribute("alt"), `pin-${pinId}`);
  }

  // Pin closeup page (/pin/<id>/): the main image is not wrapped in a pin link.
  function currentPinPageId() {
    const match = String(location.pathname ?? "").match(/^\/pin\/([a-zA-Z0-9-]+)/);
    return match?.[1] ?? null;
  }

  function assetFromPinPage() {
    const pinId = currentPinPageId();
    if (!pinId) return { asset: null, reason: "当前不是 Pin 详情页" };
    const closeup = document.querySelector('[data-test-id="closeup-image"], [data-test-id="pin-closeup-image"], [data-test-id="closeup-body-image-container"], [data-test-id="visual-content-container"]');
    if (closeup?.querySelector("video")) return { asset: null, reason: "视频 Pin" };
    let image = closeup?.querySelector("img") ?? null;
    if (!image || !bestImageUrl(image)) {
      // Fallback: the largest rendered pinimg image outside pin-card links.
      let bestArea = 0;
      for (const candidate of document.querySelectorAll('img[src*="pinimg.com"]')) {
        if (candidate.closest('a[href*="/pin/"]')) continue;
        const rect = candidate.getBoundingClientRect();
        const area = rect.width * rect.height;
        if (area > bestArea && bestImageUrl(candidate)) { bestArea = area; image = candidate; }
      }
    }
    const imageUrl = image ? bestImageUrl(image) : null;
    if (!imageUrl) return { asset: null, reason: "没有找到这张 Pin 的静态大图" };
    const heading = document.querySelector('[data-test-id="pinTitle"] h1, [data-test-id="closeup-title"] h1, h1')?.textContent;
    const title = shared.cleanPinTitle(heading || image.getAttribute("alt"), `pin-${pinId}`);
    return { asset: { pinId, boardSlug: shared.boardSlugFromUrl(location.href), title, imageUrl }, reason: null };
  }

  let lastContextUrl = null;
  function refreshPageContext() {
    if (lastContextUrl === location.href) return;
    lastContextUrl = location.href;
    pinButton.hidden = !currentPinPageId();
    boardButton.hidden = shared.boardSlugFromUrl(location.href) === "unsorted";
  }

  function refreshSelectedUi() {
    shadow.getElementById("selectionCount").textContent = String(selected.size);
    selectedButton.textContent = selected.size ? `下载已选 ${selected.size} 张` : "下载已选";
    selectedButton.disabled = !enabled || selected.size === 0 || Boolean(currentJobId) || scanningBoard;
    clearSelectedButton.disabled = selectedButton.disabled;
  }

  function pinVisualState(pinId) {
    const state = pinStates.get(pinId);
    if (state) return state;
    return savedPins.has(pinId) ? "history" : null;
  }

  const badgeLinks = "a[data-pinterest-inbox-selected],a[data-pinterest-inbox-state]";
  const markedLinks = 'a[href*="/pin/"],' + badgeLinks;
  let wroteMarks = false;
  function updateMark(anchor, active = true) {
    const pinId = active && anchor.getAttribute("href")?.includes("/pin/") ? selectedKey(anchor) : null;
    const picked = selected.has(pinId);
    if (picked !== (anchor.getAttribute("data-pinterest-inbox-selected") === "true")) {
      if (picked) anchor.setAttribute("data-pinterest-inbox-selected", "true");
      else anchor.removeAttribute("data-pinterest-inbox-selected");
    }
    // Only label image cards, not text links such as comment permalinks.
    const badge = pinVisualState(pinId);
    const state = badge && anchor.querySelector("img") ? badge : null;
    if (picked || state) wroteMarks = true;
    if (anchor.getAttribute("data-pinterest-inbox-state") === state) return;
    if (state) {
      anchor.setAttribute("data-pinterest-inbox-state", state);
      anchor.setAttribute("data-pinterest-inbox-label", PIN_LABELS[state]);
    } else {
      anchor.removeAttribute("data-pinterest-inbox-state");
      anchor.removeAttribute("data-pinterest-inbox-label");
    }
  }

  function refreshSelectionMarks(pinId) {
    // A single ID can have several copies on screen. Query those copies without
    // holding on to cards removed by Pinterest's virtual list.
    const selector = pinId ? `a[href*="/pin/${CSS.escape(pinId)}"]` : markedLinks;
    for (const anchor of document.querySelectorAll(selector)) updateMark(anchor);
  }

  let markFrame = null, markPin = null;
  function scheduleMarks(pinId) {
    if (markFrame !== null) {
      if (markPin !== pinId) markPin = null;
      return;
    }
    markPin = pinId;
    markFrame = requestAnimationFrame(() => {
      markFrame = null;
      if (!orphaned) refreshSelectionMarks(markPin);
    });
  }

  function setPinState(pinId, state) {
    if (!pinId) return;
    if (state === "saved") savedPins.add(pinId);
    if ((pinStates.get(pinId) ?? null) === state) return;
    if (state) pinStates.set(pinId, state);
    else pinStates.delete(pinId);
    scheduleMarks(pinId);
  }

  function clearSelection() {
    selected.clear();
    document.querySelectorAll('[data-pinterest-inbox-selected="true"]').forEach((element) => element.removeAttribute("data-pinterest-inbox-selected"));
    refreshSelectedUi();
  }

  const pageStyle = document.createElement("style");
  pageStyle.textContent = [
    'html[data-pinterest-inbox-enabled="true"] a[data-pinterest-inbox-selected="true"]{outline:4px solid #e60023!important;outline-offset:2px!important;border-radius:18px!important}',
    'html[data-pinterest-inbox-enabled="true"] a[href*="/pin/"]:hover{cursor:copy}',
    'html[data-pinterest-inbox-enabled="true"] a[data-pinterest-inbox-state]{position:relative!important}',
    'html[data-pinterest-inbox-enabled="true"] a[data-pinterest-inbox-state]::after{content:attr(data-pinterest-inbox-label);position:absolute;top:10px;left:10px;z-index:6;padding:3px 9px;border-radius:999px;background:#111111d9;color:#fff;font:600 12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;pointer-events:none;box-shadow:0 2px 8px #0003}',
    'html[data-pinterest-inbox-enabled="true"] a[data-pinterest-inbox-state="downloading"]::after{background:#e60023}',
    'html[data-pinterest-inbox-enabled="true"] a[data-pinterest-inbox-state="saved"]::after{background:#0a7f45}',
    'html[data-pinterest-inbox-enabled="true"] a[data-pinterest-inbox-state="failed"]::after{background:#b3122e}',
    'html[data-pinterest-inbox-enabled="true"] a[data-pinterest-inbox-state="history"]::after{padding:2px 7px;background:#0a7f45cc;font-size:11px}'
  ].join("\n");

  // After the extension is reloaded/updated, this script stays in the page but can no
  // longer reach the background. Stop intercepting clicks so Pinterest works normally.
  let orphaned = false;
  function contextAlive() {
    if (orphaned) return false;
    try { if (chrome.runtime?.id) return true; } catch { /* invalidated */ }
    orphaned = true;
    observer?.disconnect();
    abortBoardScan = true;
    scanLinks?.clear();
    currentJobs.clear();
    selected.clear();
    pinStates.clear();
    savedPins.clear();
    root.remove();
    pageStyle.remove();
    document.documentElement?.removeAttribute("data-pinterest-inbox-enabled");
    console.info("[Pinterest BoardFlow] 扩展已更新，请刷新页面以加载新版本。");
    return false;
  }

  function ensureMounted() {
    if (!contextAlive()) return;
    const html = document.documentElement;
    const pageBody = document.body;
    if (!html || !pageBody) return;
    // Keep extension UI outside Pinterest's application root, in valid HTML containers.
    // Reuse the same nodes after hydration/SPA replacement to retain all UI/job state.
    if (root.parentNode !== pageBody) pageBody.append(root);
    const styleParent = document.head || html;
    if (pageStyle.parentNode !== styleParent) styleParent.append(pageStyle);
    if (html.getAttribute("data-pinterest-inbox-enabled") !== String(isActive())) {
      html.setAttribute("data-pinterest-inbox-enabled", String(isActive()));
    }
  }

  // Use the same mutation feed for live badges and the short-lived board scan.
  // An href may be recycled, or an image added/removed inside an existing link.
  let scanLinks = null;
  function changedLinks(records, selector) {
    const links = new Set();
    for (const { target, type, attributeName, addedNodes } of records) {
      if (type === "attributes") {
        if (attributeName === "href" && target.localName === "a") links.add(target);
        continue;
      }
      const parent = target.closest?.("a");
      if (parent) links.add(parent);
      for (const node of addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.localName === "a") links.add(node);
        if (node.firstElementChild) for (const anchor of node.querySelectorAll(selector)) links.add(anchor);
      }
    }
    return links;
  }

  let observer = null;
  observer = new MutationObserver((records) => {
    ensureMounted();
    if (orphaned) return;
    refreshPageContext();
    const marking = selected.size || pinStates.size || savedPins.size;
    // A detached card can reappear after the user has cleared every badge.
    if (!scanLinks && !marking && !wroteMarks) return;
    for (const anchor of changedLinks(records, marking || scanLinks ? markedLinks : badgeLinks)) {
      if (!anchor.isConnected) continue;
      if (marking || wroteMarks) updateMark(anchor, marking);
      if (scanLinks && anchor.getAttribute("href")?.includes("/pin/")) scanLinks.add(anchor);
    }
  });
  observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["href", "data-pinterest-inbox-enabled"] });
  ensureMounted();
  refreshPageContext();

  // ---- Panel position, collapse and visibility ----

  function clampPosition(anchor, panelWidth, panelHeight) {
    return {
      right: Math.round(Math.min(Math.max(8, anchor.right), Math.max(8, window.innerWidth - panelWidth - 8))),
      top: Math.round(Math.min(Math.max(8, anchor.top), Math.max(8, window.innerHeight - Math.min(panelHeight, 120) - 8)))
    };
  }

  // The panel is always anchored by its top-right corner, where the collapse button
  // sits, so collapsing and expanding pivot on that button wherever the panel is.
  function applyPosition() {
    root.style.left = "";
    if (!position) {
      root.style.right = "14px";
      root.style.top = "78px";
      return;
    }
    const { right, top } = clampPosition(position, panel.offsetWidth || 272, panel.offsetHeight || 48);
    root.style.right = `${right}px`;
    root.style.top = `${top}px`;
  }

  // ---- Motion ----
  // The frame pivots on the collapse button and reveals the body at its full width.
  const SPRING = springCurve(0.42, 0.84);
  const CLOSE_SPRING = springCurve(0.28, 0.86);
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  let finishMorph = null;
  const sectionMotion = new Map();

  function springCurve(response, dampingRatio) {
    const omega = (2 * Math.PI) / response;
    const zeta = dampingRatio;
    const at = (t) => {
      if (zeta < 1) {
        const damped = omega * Math.sqrt(1 - zeta * zeta);
        return 1 - Math.exp(-zeta * omega * t) * (Math.cos(damped * t) + ((zeta * omega) / damped) * Math.sin(damped * t));
      }
      return 1 - Math.exp(-omega * t) * (1 + omega * t);
    };
    let settle = 0.1;
    while (settle < 2 && Math.abs(1 - at(settle)) > 0.002) settle += 0.01;
    const steps = 40;
    const points = Array.from({ length: steps + 1 }, (_, index) => (index === steps ? 1 : Number(at((settle * index) / steps).toFixed(4))));
    const supported = Boolean(globalThis.CSS?.supports?.("animation-timing-function", "linear(0, 1)"));
    return { easing: supported ? `linear(${points.join(", ")})` : "cubic-bezier(.22,1,.36,1)", duration: Math.round(settle * 1000) };
  }

  function canAnimate() {
    if (typeof panel.animate !== "function" || typeof panel.getBoundingClientRect !== "function") return false;
    return !reducedMotion?.matches;
  }

  function isShown(element) {
    return Boolean(element?.getClientRects?.().length);
  }

  function frameOf(rect) {
    const style = getComputedStyle(panel);
    // The pill uses a 999px radius; clamp to half the height so it interpolates cleanly.
    const radius = Math.min(parseFloat(style.borderTopLeftRadius) || 0, rect.height / 2, rect.width / 2);
    return { width: `${rect.width}px`, height: `${rect.height}px`, borderRadius: `${radius}px`, padding: style.padding };
  }

  function animatePanel(collapsed) {
    // Sample before settling any interrupted animation. Reversing mid-flight
    // must start at the displayed size and opacity, not the previous target.
    const start = panel.getBoundingClientRect();
    const first = frameOf(start);
    const opacity = body.hidden ? 0 : getComputedStyle(body).opacity;
    const powerOpacity = body.hidden ? 0 : getComputedStyle(toggleEnabledButton).opacity;
    const bodyWidth = collapsed ? body.getBoundingClientRect().width : null;
    finishMorph?.();
    for (const finish of sectionMotion.values()) finish();
    applyCollapsed(collapsed);
    if (position) applyPosition();
    const end = panel.getBoundingClientRect();
    const last = frameOf(end);
    // The button already describes the target. Keep the contents present until
    // the closing frame actually covers them.
    if (collapsed) {
      panel.classList.remove("collapsed");
      body.hidden = false;
    }
    body.style.width = `${bodyWidth ?? body.getBoundingClientRect().width}px`;
    panel.classList.add("morphing");
    const spring = collapsed ? CLOSE_SPRING : SPRING;
    const frame = panel.animate([first, last], { ...spring, fill: "both" });
    const fade = (element, from, duration, delay) => element.animate(
      [{ opacity: from }, { opacity: collapsed ? 0 : 1 }],
      { duration, delay, easing: "ease-out", fill: "both" }
    );
    const animations = [
      frame,
      fade(body, opacity, collapsed ? 100 : 175, collapsed ? 0 : 35),
      // The compact header has room for the title and chevron only.
      fade(toggleEnabledButton, powerOpacity, collapsed ? 35 : 100, collapsed ? 0 : 175)
    ];
    // Near a viewport edge the two sizes have different clamped anchors.
    // Move with the frame instead of jumping when it settles.
    if (position && (start.right !== end.right || start.top !== end.top)) {
      animations.push(root.animate([
        { transform: `translate(${start.right - end.right}px,${start.top - end.top}px)` },
        { transform: "none" }
      ], { ...spring, fill: "both" }));
    }
    const settle = () => {
      if (finishMorph !== settle) return;
      finishMorph = null;
      applyCollapsed(collapsed);
      panel.classList.remove("morphing");
      body.style.width = "";
      for (const animation of animations) animation.cancel();
      if (position) applyPosition();
    };
    finishMorph = settle;
    frame.finished.then(settle, settle);
  }

  // Sections inside the panel open like an accordion so content below glides.
  function toggleSection(element, show) {
    const last = sectionMotion.get(element);
    if (!last && element.hidden === !show) return;
    if (!canAnimate() || !isShown(panel)) { last?.(); element.hidden = !show; return; }
    const pose = () => {
      const style = getComputedStyle(element);
      return { height: `${element.getBoundingClientRect().height}px`, marginTop: style.marginTop, opacity: style.opacity, transform: style.transform };
    };
    const current = last ? pose() : null;
    last?.();
    if (show) element.hidden = false;
    const gap = parseFloat(getComputedStyle(element.parentElement).rowGap) || 0;
    const open = pose();
    const closed = { height: "0px", marginTop: `${(parseFloat(open.marginTop) || 0) - gap}px`, opacity: 0, transform: "translateY(-4px)" };
    element.style.overflow = "hidden";
    const animation = element.animate([current ?? (show ? closed : open), show ? open : closed], {
      ...(show ? SPRING : CLOSE_SPRING), fill: "both"
    });
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (!show) element.hidden = true;
      animation.cancel();
      element.style.overflow = "";
      sectionMotion.delete(element);
    };
    sectionMotion.set(element, settle);
    animation.finished.then(settle, () => {});
  }

  function applyCollapsed(collapsed) {
    body.hidden = collapsed;
    panel.classList.toggle("collapsed", collapsed);
    collapseButton.setAttribute("aria-expanded", String(!collapsed));
    const label = collapsed ? "展开面板" : "收起面板";
    collapseButton.setAttribute("aria-label", label); collapseButton.title = label;
  }

  function setCollapsed(collapsed, persist = true, animate = persist) {
    if (animate && canAnimate() && isShown(panel) && (finishMorph || body.hidden !== collapsed)) {
      animatePanel(collapsed);
    } else {
      finishMorph?.();
      applyCollapsed(collapsed);
      if (position) applyPosition();
    }
    if (persist) storageSet({ panelCollapsed: collapsed });
  }

  reducedMotion?.addEventListener("change", () => {
    if (!reducedMotion.matches) return;
    finishMorph?.();
    for (const finish of sectionMotion.values()) finish();
  });

  function setPanelHidden(hidden, persist = true) {
    panelHidden = hidden;
    root.style.display = hidden ? "none" : "";
    if (hidden) clearSelection();
    ensureMounted();
    if (persist) storageSet({ panelHidden: hidden });
  }

  let drag = null;
  head.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target?.closest?.("button")) return;
    finishMorph?.();
    const rect = root.getBoundingClientRect();
    drag = { rect, startX: event.clientX, startY: event.clientY, moved: false };
    head.setPointerCapture?.(event.pointerId);
  });
  head.addEventListener("pointermove", (event) => {
    if (!drag) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return;
    if (!drag.moved) { drag.moved = true; head.classList.add("dragging"); }
    const { rect, startX, startY } = drag;
    position = clampPosition({
      right: window.innerWidth - rect.right - (event.clientX - startX),
      top: rect.top + event.clientY - startY
    }, rect.width, rect.height);
    // Move the compositor layer once per frame and commit the final CSS anchor on release.
    if (drag.frame != null) return;
    const moving = drag;
    moving.frame = requestAnimationFrame(() => {
      if (drag !== moving) return;
      moving.frame = null;
      root.style.transform = `translate3d(${window.innerWidth - rect.right - position.right}px,${position.top - rect.top}px,0)`;
    });
  });
  const endDrag = (event) => {
    if (!drag) return;
    const { moved } = drag;
    drag = null;
    head.classList.remove("dragging");
    head.releasePointerCapture?.(event.pointerId);
    if (moved) {
      root.style.transform = "";
      applyPosition();
      storageSet({ panelAnchor: position });
    }
    else if (body.hidden && event.type === "pointerup") setCollapsed(false);
  };
  head.addEventListener("pointerup", endDrag);
  head.addEventListener("pointercancel", endDrag);
  head.addEventListener("dblclick", (event) => {
    if (event.target?.closest?.("button")) return;
    position = null;
    applyPosition();
    storageSet({ panelAnchor: null });
  });
  window.addEventListener?.("resize", () => { if (position && !drag) applyPosition(); });

  // ---- Queue submission ----

  function sendMessage(message) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve(response);
      });
    });
  }

  function newJobId() {
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  async function enqueueAssets(assets, skipped = 0, clearAcceptedSelection = false, notice = "", appendToQueue = false) {
    if (!enabled) return;
    if (scanningBoard || cancellingQueue || (currentJobId && !(appendToQueue && mode === "quick"))) {
      setStatus(cancellingQueue ? "正在取消队列，请结束后再添加图片。" : "当前任务仍在处理，请完成或取消后再下载。"); return;
    }
    if (assets.length === 0) {
      setStatus(skipped ? `没有可下载的静态图片，已跳过 ${skipped} 项。` : "没有找到可下载的 Pin。"); return;
    }
    if (appendToQueue && currentJobId) {
      const pendingKeys = new Set([...currentJobs.values()].filter(job => !job.acknowledged || job.status.pending > 0).flatMap(job => job.assetKeys));
      assets = assets.filter(asset => !pendingKeys.has(`${asset.boardSlug}/${asset.pinId}`));
      if (!assets.length) { setStatus("这张图片已在下载队列中，无需重复点击。"); return; }
    }
    const jobId = newJobId();
    if (!currentJobId) {
      currentJobs.clear();
      currentJobId = jobId;
      jobNotice = notice;
      submissionError = "";
    }
    const entry = {
      acknowledged: false, cancelling: false,
      pinIds: assets.map(asset => asset.pinId),
      assetKeys: assets.map(asset => `${asset.boardSlug}/${asset.pinId}`),
      status: { jobId, total: assets.length + skipped, pending: assets.length, success: 0, skipped, failed: 0, originalUnavailable: 0, processingFailed: 0, cancelled: false, done: false }
    };
    currentJobs.set(jobId, entry);
    for (const asset of assets) setPinState(asset.pinId, "queued");
    renderQueueProgress();
    try {
      const response = await sendMessage({ type: "pinterestInboxEnqueue", jobId, assets, skipped, quality: downloadQuality });
      if (currentJobs.get(jobId) !== entry) return;
      if (!response?.ok || response.status?.jobId !== jobId) throw new Error(response?.error || "未收到下载队列确认，请重试");
      entry.acknowledged = true;
      if (clearAcceptedSelection) {
        for (const asset of assets) if (selected.get(asset.pinId) === asset) selected.delete(asset.pinId);
        refreshSelectionMarks(); refreshSelectedUi();
      }
      renderProgress(response.status);
      if (cancellingQueue && entry.status.pending) await cancelQueueEntry(entry);
    } catch (error) {
      if (currentJobs.get(jobId) !== entry) return;
      entry.acknowledged = true;
      for (const asset of assets) setPinState(asset.pinId, "failed");
      // Submission failure affects this request only; other queued downloads continue.
      entry.status = { ...entry.status, pending: 0, failed: assets.length, done: true };
      submissionError = `无法启动下载：${error.message}。未加入的图片可重试${clearAcceptedSelection ? "，已选图片仍保留" : ""}。`;
      renderQueueProgress();
    }
  }

  async function cancelQueueEntry(entry) {
    if (!entry.acknowledged || !entry.status.pending || entry.cancelling) return;
    entry.cancelling = true;
    const jobId = entry.status.jobId;
    try {
      const response = await sendMessage({ type: "pinterestInboxCancel", jobId });
      if (currentJobs.get(jobId) !== entry) return;
      if (!response?.ok || response.status?.jobId !== jobId) throw new Error("未收到取消确认，请重试");
      renderProgress(response.status);
    } catch (error) {
      if (currentJobs.get(jobId) === entry && currentJobId) setStatus(`取消失败：${error.message}。可再次点击“取消下载队列”。`, "error");
    } finally {
      entry.cancelling = false;
    }
  }

  async function cancelCurrentQueue() {
    if (!currentJobId) return;
    cancellingQueue = true;
    renderQueueProgress();
    // Unacknowledged requests are cancelled as soon as their enqueue reply arrives.
    await Promise.all([...currentJobs.values()].map(cancelQueueEntry));
  }

  document.addEventListener("click", (event) => {
    if (!enabled) return;
    if (panelHidden || !contextAlive()) return;
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    const anchor = target?.closest('a[href*="/pin/"]');
    if (!anchor || root.contains(target)) return;
    const { asset, reason } = assetFromAnchor(anchor);
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (scanningBoard || (currentJobId && mode !== "quick")) { setStatus("当前任务仍在处理；⌘ / Ctrl 点击可正常打开图片。"); return; }
    if (!asset) {
      setStatus(`${reason}，已跳过。`);
      return;
    }
    if (mode === "quick") {
      void enqueueAssets([asset], 0, false, "", true);
      return;
    }
    const key = asset.pinId;
    if (selected.has(key)) {
      selected.delete(key);
    } else {
      selected.set(key, asset);
    }
    refreshSelectedUi();
    refreshSelectionMarks(key);
    setStatus(`已选择 ${selected.size} 张静态图片。${savedPins.has(key) ? "这张此前下载过，会覆盖同名文件。" : ""}`);
  }, true);

  function collectVisiblePins(assets, skippedKeys) {
    let added = 0;
    const boardSlug = shared.boardSlugFromUrl(location.href);
    for (const anchor of scanLinks) {
      if (!anchor.isConnected || !anchor.getAttribute("href")?.includes("/pin/")) { scanLinks.delete(anchor); continue; }
      const pinId = selectedKey(anchor);
      const key = pinId ?? anchor.href;
      if (assets.has(key)) { scanLinks.delete(anchor); continue; }
      const result = assetFromAnchor(anchor, pinId, boardSlug);
      // A placeholder can get a real image or srcset without a new anchor.
      if (!result.retry) scanLinks.delete(anchor);
      if (result.asset) {
        skippedKeys.delete(key);
        assets.set(key, result.asset);
        added += 1;
      } else {
        skippedKeys.add(key);
      }
    }
    return added;
  }

  async function collectWholeBoard(includeSaved = false) {
    if (!enabled || currentJobId || scanningBoard) return;
    if (shared.boardSlugFromUrl(location.href) === "unsorted") {
      setStatus("请先打开一个具体 Pinterest 图版，再使用整板下载。");
      return;
    }
    scanningBoard = true;
    abortBoardScan = false;
    setBusy(true);
    const originalScrollY = window.scrollY;
    const originalPath = location.pathname;
    const assets = new Map();
    const skippedKeys = new Set();
    let stableRounds = 0;
    let previousHeight = 0;
    let reachedSafetyLimit = true;
    progressArea.hidden = false;
    progress.removeAttribute("value");
    shadow.getElementById("progressPhase").textContent = "扫描图版";
    for (const id of ["successCount", "skippedCount", "failedCount"]) shadow.getElementById(id).textContent = "0";
    try {
      scanLinks = new Set(document.querySelectorAll('a[href*="/pin/"]'));
      for (let step = 0; step < 1000; step += 1) {
        if (abortBoardScan || location.pathname !== originalPath) break;
        const added = collectVisiblePins(assets, skippedKeys);
        const height = document.documentElement.scrollHeight;
        const nearBottom = window.scrollY + window.innerHeight >= height - 32;
        stableRounds = added === 0 && height === previousHeight && nearBottom ? stableRounds + 1 : 0;
        setStatus(`正在扫描图版：发现 ${assets.size} 张，跳过 ${skippedKeys.size} 项…`);
        shadow.getElementById("progressCount").textContent = `发现 ${assets.size} 张`;
        qualitySummary.textContent = `扫描中 · ${assets.size} 张`;
        if (stableRounds >= 5) {
          reachedSafetyLimit = false;
          break;
        }
        previousHeight = height;
        window.scrollTo({ top: Math.min(window.scrollY + Math.max(640, window.innerHeight * 0.85), height), behavior: "auto" });
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
    } catch (error) {
      abortBoardScan = true;
      setStatus(`扫描未完成：${error.message}`, "error");
      return;
    } finally {
      scanLinks = null;
      if (location.pathname === originalPath) window.scrollTo({ top: originalScrollY, behavior: "auto" });
      scanningBoard = false;
      setBusy(Boolean(currentJobId));
      progressArea.hidden = true;
    }
    if (abortBoardScan || location.pathname !== originalPath) {
      qualitySummary.textContent = enabled ? "扫描已停止" : "采集已暂停";
      setStatus(location.pathname !== originalPath ? "页面已切换，整板扫描已停止，未开始下载。"
        : enabled ? `已取消整板扫描；已发现 ${assets.size} 张，未开始下载。` : "");
      return;
    }
    let found = [...assets.values()];
    let alreadySaved = 0;
    if (!includeSaved) {
      const fresh = found.filter((asset) => !savedPins.has(asset.pinId));
      alreadySaved = found.length - fresh.length;
      found = fresh;
    }
    if (alreadySaved && found.length === 0) {
      qualitySummary.textContent = idleSummary();
      setStatus(`这个图版的 ${alreadySaved} 张图片此前都下载过。按住 ⇧ 点击“下载整个图版”可全部重新下载。`);
      return;
    }
    const notices = [];
    if (reachedSafetyLimit) notices.push("已达到扫描上限，本次仅处理已发现的图片。");
    if (alreadySaved) notices.push(`已略过此前下载过的 ${alreadySaved} 张（⇧ 点击可全部重下）。`);
    await enqueueAssets(found, skippedKeys.size, false, notices.join(""));
  }

  quickButton.addEventListener("click", () => { if (mode !== "quick") setMode("quick"); });
  multiButton.addEventListener("click", () => { if (mode !== "multi") setMode("multi"); });
  qualityToggle.addEventListener("click", () => {
    const open = qualityToggle.getAttribute("aria-expanded") !== "true";
    qualityToggle.setAttribute("aria-expanded", String(open));
    toggleSection(qualityPanel, open);
  });
  qualityButtons.forEach((button) => button.addEventListener("click", () => {
    if (currentJobId || scanningBoard) return;
    setQuality(button.dataset.quality);
    const selectedQuality = shared.DOWNLOAD_QUALITIES[downloadQuality];
    setStatus(`保存质量已切换为“${selectedQuality.label}”：${selectedQuality.description}。`);
  }));
  selectedButton.addEventListener("click", () => {
    const assets = [...selected.values()];
    void enqueueAssets(assets, 0, true);
  });
  pinButton.addEventListener("click", () => {
    const { asset, reason } = assetFromPinPage();
    if (!asset) { setStatus(`${reason}。`, "error"); return; }
    void enqueueAssets([asset], 0, false, "", true);
  });
  clearSelectedButton.addEventListener("click", () => {
    if (currentJobId || scanningBoard) return;
    clearSelection(); setStatus("已清空选择。");
  });
  collapseButton.addEventListener("click", () => setCollapsed(collapseButton.getAttribute("aria-expanded") !== "false"));
  boardButton.addEventListener("click", (event) => void collectWholeBoard(Boolean(event?.shiftKey)));
  toggleEnabledButton.addEventListener("click", async () => {
    enabled = !enabled;
    panel.classList.toggle("paused", !enabled);
    controls.hidden = !enabled;
    toggleEnabledButton.textContent = enabled ? "暂停" : "启用";
    toggleEnabledButton.setAttribute("aria-pressed", String(enabled));
    toggleEnabledButton.setAttribute("aria-label", enabled ? "暂停 Pinterest BoardFlow 采集" : "启用 Pinterest BoardFlow 采集");
    document.documentElement.setAttribute("data-pinterest-inbox-enabled", String(isActive()));
    if (enabled) {
      setBusy(scanningBoard || Boolean(currentJobId));
      qualitySummary.textContent = scanningBoard ? "正在停止扫描" : currentJobId ? "正在结束原任务" : idleSummary();
      if (scanningBoard) setStatus("正在停止上一次整板扫描…");
      else if (currentJobId) setStatus("采集已启用，正在等待原下载任务结束…");
      else setStatus(mode === "quick" ? `采集已启用。当前使用“${shared.DOWNLOAD_QUALITIES[downloadQuality].label}”质量。` : "采集已启用。单击 Pin 进行勾选。");
      return;
    }
    abortBoardScan = true;
    clearSelection();
    const jobId = currentJobId;
    setBusy(scanningBoard || Boolean(currentJobId));
    qualitySummary.textContent = "采集已暂停";
    setStatus("");
    if (jobId) await cancelCurrentQueue();
  });
  cancelButton.addEventListener("click", async () => {
    if (scanningBoard) {
      abortBoardScan = true;
      setStatus("正在停止整板扫描…");
      return;
    }
    await cancelCurrentQueue();
  });

  function renderProgress(value, item) {
    const entry = currentJobs.get(value?.jobId);
    // A late report must not restore a finished job's in-flight badge.
    const current = entry && value.pending <= entry.status.pending && !(entry.status.cancelled && !value.cancelled);
    if (item?.pinId) {
      const previous = pinStates.get(item.pinId);
      if (current && entry.status.pending) {
        if (item.state === "saved" || item.state === "failed" || item.state === "downloading") setPinState(item.pinId, item.state);
        else if (previous !== "saved") setPinState(item.pinId, null);
      } else if (item.state === "saved") {
        // A job can finish after a page reload or a new download of the same pin.
        if (previous === "queued" || previous === "downloading") savedPins.add(item.pinId);
        else setPinState(item.pinId, "saved");
      }
    }
    if (!entry || !currentJobId) return;
    if (current) entry.status = value;
    // Even a stale enqueue reply can release the last pending acknowledgement.
    renderQueueProgress();
  }

  function renderQueueProgress() {
    const entries = [...currentJobs.values()];
    const value = {total: 0, pending: 0, success: 0, skipped: 0, failed: 0, originalUnavailable: 0, processingFailed: 0, cancelled: cancellingQueue};
    for (const entry of entries) {
      for (const key of ["total", "pending", "success", "skipped", "failed", "originalUnavailable", "processingFailed"]) value[key] += entry.status[key] || 0;
      value.cancelled ||= entry.status.cancelled;
      if (entry.status.lastError) value.lastError = entry.status.lastError;
    }
    const submitting = entries.some(entry => !entry.acknowledged);
    value.done = value.pending === 0 && !submitting;
    const unavailable = value.originalUnavailable ? `（无可用原图 ${value.originalUnavailable}）` : "";
    const processingFailed = value.processingFailed ? `（处理失败 ${value.processingFailed}）` : "";
    const recentError = value.lastError ? ` · ${value.lastError}` : "";
    progressArea.hidden = false;
    progress.max = Math.max(1, value.total);
    progress.value = Math.max(0, value.total - value.pending);
    shadow.getElementById("progressCount").textContent = `${value.total - value.pending} / ${value.total}`;
    const phase = value.cancelled ? value.done ? "已取消" : "取消中" : value.done ? value.failed ? "部分失败" : "处理完成" : submitting ? "加入队列中" : "下载中";
    shadow.getElementById("progressPhase").textContent = phase;
    for (const [id, count] of [["successCount", value.success], ["skippedCount", value.skipped], ["failedCount", value.failed]]) shadow.getElementById(id).textContent = String(count);
    qualitySummary.textContent = value.done ? `${phase} · 已保存 ${value.success} 张` : `${phase} · 剩 ${value.pending} 张`;
    setStatus(`${jobNotice}${value.pending ? `队列还有 ${value.pending} 张，后台按顺序下载。${mode === "quick" ? "可继续点击图片加入。" : ""}` : ""}跳过 ${value.skipped}${unavailable} · 失败 ${value.failed}${processingFailed}${recentError}`, value.failed ? "error" : "info");
    if (value.done) {
      // Anything still marked in-flight was cancelled or skipped: drop its badge.
      for (const entry of entries) {
        for (const pinId of entry.pinIds ?? []) {
          const state = pinStates.get(pinId);
          if (state === "queued" || state === "downloading") setPinState(pinId, null);
        }
      }
      currentJobId = null;
      currentJobs.clear();
      cancellingQueue = false;
      setBusy(false);
      if (value.cancelled) setStatus(`任务已取消，已保存的 ${value.success} 张图片仍保留。`);
      else if (!value.failed && !value.skipped) setStatus(`${jobNotice}已保存 ${value.success} 张图片到 PinterestInbox。`);
    } else {
      setBusy(true);
      if (value.cancelled) setStatus("正在取消，等待当前下载停止…");
    }
    if (submissionError) setStatus(`${value.pending ? `队列还有 ${value.pending} 张待处理。` : ""}${submissionError}`, "error");
    if (!enabled) setStatus(value.done ? "" : "正在停止…");
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (orphaned) return;
    if (message?.type === "pinterestInboxTogglePanel") {
      setPanelHidden(!panelHidden);
      return;
    }
    if (message?.type !== "pinterestInboxDownloadProgress") return;
    renderProgress(message.status, message.item);
  });

  function applySavedPins(record, previous) {
    const next = record ?? {};
    for (const id of savedPins) if (!Object.hasOwn(next, id)) {
      // Drop old session badges when bounded history actually evicts them.
      // A successful item report can arrive before its storage write.
      if (pinStates.get(id) === "saved") {
        if (!previous || !Object.hasOwn(previous, id)) continue;
        pinStates.delete(id);
      }
      savedPins.delete(id);
      if (!pinStates.has(id)) scheduleMarks(id);
    }
    for (const id of Object.keys(next)) if (!savedPins.has(id)) {
      savedPins.add(id);
      if (!pinStates.has(id)) scheduleMarks(id);
    }
  }

  try {
    chrome.storage.onChanged?.addListener((changes, area) => {
      if (orphaned || area !== "local") return;
      if (changes.savedPins) applySavedPins(changes.savedPins.newValue, changes.savedPins.oldValue);
      if (changes.panelHidden && Boolean(changes.panelHidden.newValue) !== panelHidden) setPanelHidden(Boolean(changes.panelHidden.newValue), false);
    });
  } catch { /* storage events unavailable */ }

  chrome.storage.local.get(["downloadQuality", "downloadQualityVersion", "savedPins", "panelAnchor", "panelCollapsed", "panelHidden"], (values) => {
    if (orphaned) return;
    values = values ?? {};
    applySavedPins(values.savedPins);
    if (values.panelAnchor && Number.isFinite(values.panelAnchor.right) && Number.isFinite(values.panelAnchor.top)) {
      position = values.panelAnchor;
      applyPosition();
    }
    if (values.panelCollapsed) setCollapsed(true, false);
    if (values.panelHidden) setPanelHidden(true, false);
    if (qualityTouched) return;
    const needsMigration = values.downloadQualityVersion !== shared.QUALITY_PREFERENCE_VERSION;
    const nextQuality = needsMigration ? shared.DEFAULT_DOWNLOAD_QUALITY : values.downloadQuality;
    setQuality(nextQuality, false);
    if (needsMigration) {
      storageSet({
        downloadQuality: shared.DEFAULT_DOWNLOAD_QUALITY,
        downloadQualityVersion: shared.QUALITY_PREFERENCE_VERSION
      });
    }
  });
})();
