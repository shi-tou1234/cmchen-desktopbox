'use strict';

const FIRST_PAINT_TIMEOUT_MS = 150;
const CLOSE_TIMEOUT_MS = 200;

function createPopupPresentation({ currentWindow, hasContent, onShow, onHide, log }) {
  let revision = 0;
  let hideTimer = null;
  let openedAt = null;
  let tracked = null;

  function clearHideTimer() {
    clearTimeout(hideTimer);
    hideTimer = null;
  }

  function begin(time) {
    clearHideTimer();
    openedAt = time;
    return ++revision;
  }

  function track(win, bounds) {
    let paintTimer = null;
    let resolvePaint;
    const firstPaint = new Promise(resolve => { resolvePaint = resolve; });
    const state = { win, bounds, painted: false, shown: false, waitForPaint };
    tracked = state;

    function settlePaint() {
      if (state.painted) return;
      state.painted = true;
      clearTimeout(paintTimer);
      win.removeListener('ready-to-show', settlePaint);
      resolvePaint();
    }

    function waitForPaint() {
      if (!state.painted && !paintTimer) paintTimer = setTimeout(settlePaint, FIRST_PAINT_TIMEOUT_MS);
      return firstPaint;
    }

    win.once('ready-to-show', settlePaint);
    win.once('closed', () => {
      settlePaint();
      if (tracked === state) tracked = null;
    });
  }

  function isCurrent(win, request) {
    return win && win === currentWindow() && !win.isDestroyed() && request === revision;
  }

  function position(win, bounds) {
    if (tracked?.win !== win) return;
    // 比较请求坐标，避免 Windows 的 DPI 取整让同一位置每次热开都再搬一次。
    if (Object.keys(bounds).every(key => bounds[key] === tracked.bounds[key])) return;
    win.setBounds(bounds);
    tracked.bounds = bounds;
  }

  async function present(win, request) {
    if (!hasContent() || !isCurrent(win, request) || tracked?.win !== win) return false;
    const state = tracked;
    if (!state.painted) await state.waitForPaint();
    if (!hasContent() || !isCurrent(win, request)) return false;
    if (!win.isVisible()) {
      win.showInactive();
      if (!win.isVisible()) return false;
      win.moveTop();
    }

    if (openedAt !== null) {
      const mode = state.shown ? '复用热窗口' : '新建窗口';
      log(`[popup] ${mode}：从点击到显示 ${Date.now() - openedAt}ms`);
      openedAt = null;
    }
    state.shown = true;
    onShow();
    return true;
  }

  function finish(win, request) {
    if (hasContent() || !isCurrent(win, request)) return false;
    clearHideTimer();
    win.hide();
    onHide();
    return true;
  }

  function close(win) {
    const request = ++revision;
    clearHideTimer();
    if (!win || win.isDestroyed()) return;
    if (!win.isVisible()) {
      finish(win, request);
      return;
    }
    hideTimer = setTimeout(() => finish(win, request), CLOSE_TIMEOUT_MS);
    try {
      win.webContents.send('popup:closing', request);
    } catch (_) {
      finish(win, request);
    }
  }

  return { begin, track, position, present, close, finish };
}

module.exports = { createPopupPresentation };
