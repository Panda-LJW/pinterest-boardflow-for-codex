(() => {
  // Dynamic registration and backfill can reach the same frame.
  if (globalThis.boardflowDropBridge || !/^https?:$/.test(location.protocol)) return;
  globalThis.boardflowDropBridge = true;
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  const marker = "application/x-boardflow-asset";
  const idPrefix = "application/x-boardflow-drag-";
  const editable = 'textarea, [contenteditable]:not([contenteditable="false" i])';
  let hover;
  let lastEditor;
  let toast;

  function showHint() {
    if (listeners.signal.aborted) return;
    toast?.remove();
    const hint = document.createElement("div");
    hint.setAttribute("role", "status");
    hint.textContent = "此网页不接受拖入，请点卡片上的『复制』后粘贴";
    hint.style.cssText = "position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:2147483647;pointer-events:none;padding:8px 14px;border-radius:18px;background:#272421ed;color:white;font:13px/1.5 system-ui;text-align:center";
    document.documentElement.append(hint);
    toast = hint;
    setTimeout(() => hint.remove(), 4500);
  }

  function targetAt(point) {
    return document.elementFromPoint(point.clientX, point.clientY) || document.documentElement;
  }
  function withFile(file) {
    const transfer = new DataTransfer();
    transfer.items.add(file);
    transfer.effectAllowed = "copy";
    transfer.dropEffect = "copy";
    return transfer;
  }
  function dispatchDrag(type, point, file) {
    const event = new DragEvent(type, {
      bubbles: true, composed: true, cancelable: true, ...point, dataTransfer: withFile(file)
    });
    targetAt(point).dispatchEvent(event);
    return event.defaultPrevented;
  }
  function leave(session) {
    if (!session || session.left) return;
    session.left = true;
    if (session.placeholder) dispatchDrag("dragleave", session.point, session.placeholder);
  }

  function startHover(id, point) {
    const session = { id, point, depth: 0 };
    hover = session;
    // getData() is protected here. The worker starts the original read and
    // returns only its name and MIME so the site's own overlay can open.
    session.ready = chrome.runtime.sendMessage({ type: "boardflow:hover", id }).then(info => {
      if (!info?.type || session.left || listeners.signal.aborted) return;
      session.placeholder = new File([], info.name, { type: info.type });
      dispatchDrag("dragenter", session.point, session.placeholder);
      if (session.over) dispatchDrag("dragover", session.point, session.placeholder);
    }).catch(() => {}); // A quick drop retries the lookup and reports any failure.
    return session;
  }

  function editorAt(point) {
    const usable = node => node?.isConnected && !node.disabled && !node.readOnly && node.getClientRects().length;
    for (const candidate of [document.activeElement, targetAt(point), lastEditor]) {
      const editor = candidate?.closest(editable);
      if (usable(editor)) return editor;
    }
    let closest, shortest = Infinity;
    for (const editor of document.querySelectorAll(editable)) {
      if (!usable(editor)) continue;
      const r = editor.getBoundingClientRect();
      const distance = Math.hypot(Math.max(r.left - point.clientX, 0, point.clientX - r.right),
        Math.max(r.top - point.clientY, 0, point.clientY - r.bottom));
      if (distance < shortest) { closest = editor; shortest = distance; }
    }
    return closest;
  }

  async function deliver(id, raw, point, session) {
    try {
      const asset = JSON.parse(raw);
      const parts = [];
      let offset = 0;
      while (!listeners.signal.aborted) {
        const reply = await chrome.runtime.sendMessage({ type: "boardflow:read", id, asset, offset });
        if (!reply?.base64) throw new Error("未收到原图");
        const binary = atob(reply.base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
        parts.push(bytes);
        offset += bytes.length;
        if (reply.done) break;
      }
      await session?.ready;
      if (listeners.signal.aborted) { leave(session); return; }
      const file = new File(parts, asset.name, { type: asset.type });
      if (dispatchDrag("drop", point, file)) return;
      leave(session);
      const editor = editorAt(point);
      if (editor && !editor.dispatchEvent(new ClipboardEvent("paste", {
        bubbles: true, composed: true, cancelable: true, clipboardData: withFile(file)
      }))) return;
    } catch {
      leave(session);
    }
    showHint();
  }

  function handle(event) {
    if (!event.isTrusted || !chrome.runtime?.id || !event.dataTransfer?.types.includes(marker)) return;
    const transfer = event.dataTransfer;
    const id = transfer.types.find(type => type.startsWith(idPrefix))?.slice(idPrefix.length);
    const point = { clientX: event.clientX, clientY: event.clientY };
    event.stopImmediatePropagation();
    if (event.type === "drop") {
      event.preventDefault();
      // The native data store becomes unreadable as soon as this handler yields.
      const raw = transfer.getData(marker);
      const session = hover;
      hover = null;
      void deliver(id, raw, point, session);
      return;
    }
    if (event.type === "dragleave") {
      if (hover && --hover.depth <= 0 && !event.relatedTarget) {
        leave(hover);
        hover = null;
      }
      return;
    }
    event.preventDefault();
    transfer.dropEffect = "copy";
    if (hover && hover.id !== id) { leave(hover); hover = null; }
    const session = hover || startHover(id, point);
    session.point = point;
    if (event.type === "dragenter") session.depth++;
    else {
      session.over = true;
      if (session.placeholder) dispatchDrag("dragover", point, session.placeholder);
    }
  }

  for (const type of ["dragenter", "dragover", "dragleave", "drop"]) window.addEventListener(type, handle, options);
  window.addEventListener("focusin", event => {
    const editor = event.target.closest?.(editable);
    if (editor) lastEditor = editor;
  }, options);
  function disable(message) {
    if (message?.type !== "boardflow:disable") return;
    leave(hover);
    listeners.abort();
    toast?.remove();
    chrome.runtime.onMessage.removeListener(disable);
    delete globalThis.boardflowDropBridge;
  }
  chrome.runtime.onMessage.addListener(disable);
})();
