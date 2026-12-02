'use strict';

const POPUP_OPEN_MS = 168;
const POPUP_CLOSE_MS = 88;
const POPUP_KEYFRAMES = [
  { transform: 'scale(.86)', opacity: 0, easing: 'cubic-bezier(.18,.42,.54,.85)' },
  { transform: 'scale(1)', opacity: 1 }
];

function createPopupMotion(frame, body) {
  let timeline = null;
  let run = 0;

  function setGeometry(next) {
    frame.style.setProperty('--origin-x', next ? `${next.anchorX}px` : '50%');
    body.classList.toggle('attached', next?.attached === true);
  }

  function cancel() {
    ++run;
    timeline?.cancel();
    timeline = null;
    body.classList.remove('popup-moving');
  }

  function hold(at) {
    body.classList.add('popup-moving');
    timeline = frame.animate(POPUP_KEYFRAMES, { duration: POPUP_OPEN_MS, fill: 'both' });
    timeline.pause();
    timeline.currentTime = at;
    return timeline;
  }

  function prepare(geometry, animate, restart) {
    setGeometry(geometry);
    if (!animate) {
      cancel();
      body.classList.remove('collapsed');
    } else if (restart) {
      cancel();
      body.classList.add('collapsed');
      hold(0);
    }
  }

  async function play(open, animate) {
    const wasCollapsed = body.classList.contains('collapsed');
    body.classList.toggle('collapsed', !open);
    if (!animate) {
      cancel();
      return;
    }
    if (!timeline && wasCollapsed === !open) return;
    const id = ++run;
    const animation = timeline || hold(open ? 0 : POPUP_OPEN_MS);
    // 已收回到起点时直接结束，避免负向播放从终点重新起跑。
    if (open || animation.currentTime > 0) {
      animation.updatePlaybackRate(open ? 1 : -POPUP_OPEN_MS / POPUP_CLOSE_MS);
      animation.play();
      await animation.finished.catch(() => {});
    }
    if (id === run) cancel();
  }

  return { prepare, setGeometry, open: animate => play(true, animate), close: animate => play(false, animate) };
}
