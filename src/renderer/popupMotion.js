'use strict';

const POPUP_OPEN_MS = 230;
const POPUP_CLOSE_MS = 110;

function createPopupMotion(frame, body) {
  const layer = document.getElementById('flights');
  const grid = document.getElementById('grid');
  let geometry;
  let animations = [];
  let run = 0;

  function cancel() {
    ++run;
    for (const animation of animations) animation.cancel();
    animations = [];
    layer.replaceChildren();
    for (const img of grid.querySelectorAll('.popup-flight-source')) {
      img.classList.remove('popup-flight-source');
      delete img.flight;
    }
    body.classList.remove('popup-moving');
  }

  function setGeometry(next) {
    geometry = next;
    frame.style.setProperty('--origin-x', next ? `${next.anchorX}px` : '50%');
    body.classList.toggle('attached', next?.attached === true);
  }

  // 面板只淡入。所有轨道共用起止时间，反向时保留当前位置、透明度和错峰。
  function build(open) {
    body.classList.add('popup-moving');
    const bounds = grid.getBoundingClientRect();
    const targets = [];
    const fan = body.classList.contains('fan');
    const step = fan ? parseFloat(grid.style.getPropertyValue('--step')) : 1;
    const startRow = fan ? Math.max(0, Math.floor(-grid.scrollTop / step)) : 0;
    const limit = fan ? startRow + Math.ceil(bounds.height / step) + 1 :
      Math.min(9, Number(grid.style.getPropertyValue('--cols')) || 4);
    for (let i = startRow; i < Math.min(limit, grid.children.length); i++) {
      const cell = grid.children[i];
      const img = cell.querySelector('.plate img');
      if (!img) continue;
      const rect = img.getBoundingClientRect();
      if (rect.width && rect.top >= bounds.top && rect.bottom <= bounds.bottom) {
        targets.push({ img, rect, i });
      }
    }

    function track(node, frames) {
      if (frames[0].offset > 0) frames.unshift({ ...frames[0], offset: 0 });
      const animation = node.animate(frames, { duration: POPUP_OPEN_MS, fill: 'both' });
      animation.pause();
      animation.currentTime = open ? 0 : POPUP_OPEN_MS;
      animations.push(animation);
    }
    track(frame, [{ opacity: 0 }, { opacity: 1, offset: 0.62 }, { opacity: 1 }]);
    // 让飞行先越过下方几排，再显出网格，避开文件名和固定星标。
    if (targets.length) track(grid, [{ opacity: 0, offset: .48 }, { opacity: 1 }]);
    for (const { img, rect, i } of targets) {
      const clone = img.cloneNode();
      clone.className = 'popup-flight';
      Object.assign(clone.style, {
        left: rect.left + 'px', top: rect.top + 'px',
        width: rect.width + 'px', height: rect.height + 'px'
      });
      layer.append(clone);
      img.flight = clone;
      img.classList.add('popup-flight-source');

      // 最远的图标先出发，避免后面的图标穿过已落位的图标。
      const cols = geometry?.columns || 2;
      const slot = i % (cols * cols);
      const spread = 40 / cols;
      const x = (geometry?.anchorX ?? innerWidth / 2) + (slot % cols - (cols - 1) / 2) * spread - rect.left - rect.width / 2;
      const y = (geometry?.sourceY ?? innerHeight + 24) + (Math.floor(slot / cols) - (cols - 1) / 2) * spread - rect.top - rect.height / 2;
      const delay = fan ? targets.at(-1).i - i : i;
      const start = fan ? Math.min(.22, delay * .036) : .12 * delay / Math.max(1, limit - 1);
      track(clone, [
        { transform: `translate(${x}px,${y}px) scale(.38)`, offset: start, easing: 'ease-out' },
        { transform: `translate(${x * .56}px,${y * .38}px) scale(.76)`, offset: start + .31, easing: 'cubic-bezier(.25,.65,.4,1)' },
        { transform: 'none', offset: (fan ? .78 : .88) + start }
      ]);
    }
  }

  function prepare(animate, restart) {
    if (!animate || restart) {
      cancel();
      body.classList.toggle('collapsed', animate);
    }
    if (animate && !animations.length && body.classList.contains('collapsed')) build(true);
  }

  async function play(open, animate) {
    const collapsed = body.classList.contains('collapsed');
    body.classList.toggle('collapsed', !open);
    if (!animate) return cancel();
    if (!animations.length) {
      if (collapsed === !open) return;
      build(open);
    }
    const id = ++run;
    // 中途收回最多用完整的退场时长。短程按原速反向，避免反复点击时越退越快。
    const rate = open ? 1 : -Math.max(1, animations[0].currentTime / POPUP_CLOSE_MS);
    for (const animation of animations) {
      // play() 在终点会从另一端重播，连续点击时必须跳过已到位的轨道。
      if (open ? animation.currentTime >= POPUP_OPEN_MS : animation.currentTime <= 0) {
        animation.pause();
        continue;
      }
      animation.updatePlaybackRate(rate);
      animation.play();
    }
    const timeline = animations[0];
    if (timeline.playState !== 'paused') await timeline.finished.catch(() => {});
    if (id === run) cancel();
  }

  return { prepare, setGeometry, cancel, open: animate => play(true, animate), close: animate => play(false, animate) };
}
