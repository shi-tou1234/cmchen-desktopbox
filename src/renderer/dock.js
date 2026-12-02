'use strict';

// Dock 页面：条目渲染 + Nexus 式悬停放大 + 点击弹跳/回弹 + 拖拽排序 + 拖入落筐 + FLIP 进出场。
// 悬停、布局和点击动画共用会自行停歇的 tick。

const api = window.deskbasket;
const dockEl = document.getElementById('dock');

// 把一个 #rrggbb 主色调亮/调暗，用于文件夹图标的渐变（顶部亮、底部深）
function shade(hex, amount) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return hex;
  const num = parseInt(m[1], 16);
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  const r = clamp(((num >> 16) & 255) * amount);
  const g = clamp(((num >> 8) & 255) * amount);
  const b = clamp((num & 255) * amount);
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`;
}

// 文件夹筐图标：按筐的主色画一个 Windows 风格的文件夹（筐没有磁盘路径可问系统要图标）。
// 每个筐颜色不同，Dock 上并排摆着时一眼能分清是谁（#2）。传空就用原来的金色。
function folderIcon(color) {
  const base = color && /^#[0-9a-f]{6}$/i.test(color) ? color : '#e8973a';
  const top = shade(base, 1.18);      // 翻盖高光
  const body1 = base;                 // 正面渐变上端
  const body2 = shade(base, 0.78);    // 正面渐变下端
  const flap = shade(base, 0.9);      // 后翻盖
  const full = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">',
    '<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">',
    `<stop offset="0" stop-color="${body1}"/><stop offset="1" stop-color="${body2}"/>`,
    '</linearGradient></defs>',
    `<path d="M4 10a3 3 0 0 1 3-3h11l4 4h16a3 3 0 0 1 3 3v3H4z" fill="${flap}"/>`,
    `<path d="M4 15h37a3 3 0 0 1 3 3l-2 16a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3z" fill="url(#g)"/>`,
    `<path d="M4 15h40v2H4z" fill="${top}" opacity="0.5"/>`,
    '</svg>'
  ].join('');
  return 'data:image/svg+xml;utf8,' + encodeURIComponent(full);
}

// 图标取不到时的兜底：既不留空白，也不让浏览器画「破图」标记
function fallbackIcon() {
  const full = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">',
    '<path d="M12 4h16l8 8v32a2 2 0 0 1-2 2H12a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" fill="#8d93a5"/>',
    '<path d="M28 4l8 8h-8z" fill="#c3c8d6"/>',
    '</svg>'
  ].join('');
  return 'data:image/svg+xml;utf8,' + encodeURIComponent(full);
}

let iconSize = 48;
// 图标请求分辨率：显示 48px，但本机 150% 缩放 + 悬停放大 ~1.5×，48px 源会被拉糊。
// 固定向管线要 96px（和 main 的预热、缓存键一致），CSS 侧仍按 --icon 显示。
const ICON_REQUEST_PX = 96;
let reduceMotion = false;   // 减弱动画开关（#7）：来自设置 reduce_motion
// 减弱动效的二合一判定：设置开关与系统级「减少动效」偏好取或，任一命中就不播装饰动画。
//（CSS 侧同理：dock.html 里 @media (prefers-reduced-motion: reduce) 和 body.reduce-motion 各管各的入口）
const systemReduceMotion =
  typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;
function motionOff() {
  return reduceMotion || Boolean(systemReduceMotion && systemReduceMotion.matches);
}
let entries = [];       // { type:'special', id, name } | { type:'weather', id, name } | { type:'basket', id, name, color } | { type:'shortcut', path }
let openFolderKey = null;
let nodes = [];         // 与 entries 对齐的动画节点
// 天气快照（主进程每 15 分钟刷一次）：天气条目的图标与那行气温都读它
let weatherState = null;

const weatherIcons = window.weatherIcons;

function baseName(target) {
  return String(target).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || target;
}

function stripExt(name) {
  return name.replace(/\.(lnk|url|exe)$/i, '');
}

// 条目对外显示的名字（主进程已经算好：快捷方式是"别名优先，其次文件名去后缀"）
function displayName(entry) {
  if (entry.type === 'shortcut') return entry.name || stripExt(baseName(entry.path));
  return entry.name || '';
}

// 图标下面那行字：筐写筐名，天气写实时气温（'26° 多云'），其余留空（这一格本来就是留给筐名的）
function captionText(entry) {
  if (entry.type === 'basket') return displayName(entry);
  if (entry.type === 'weather') return weatherIcons.caption(weatherState) || '天气';
  // 悬空条目（1.4.0）：名字上墙（背板药丸保证读得清），用户才知道哪个图标已经失效
  if (entry.type === 'shortcut' && entry.missing) return displayName(entry);
  return '';
}

// 条目的身份：用来判断这次重画里谁是新来的、谁走了、谁只是挪了位置
function keyOf(entry) {
  return entry.type === 'shortcut' ? 'p:' + entry.path : entry.type + ':' + entry.id;
}

// ---------------------------------------------------------------- 渲染

function makeNode(entry) {
  const item = document.createElement('div');
  // 带上类型类名：天气那行气温要用到更宽的 max-width（见 dock.html）
  item.className = 'dock-item ' + entry.type + (entry.missing ? ' missing' : '');
  // 每条挂一份动画状态，全部由 tick 逐帧积分：
  //   influence 悬停联动 / press 按下回弹 / hopAt 点开时的弹跳 / enter 新条目进场 / dx,dy 位移
  const node = {
    entry,
    el: item,
    key: keyOf(entry),
    influence: 0,
    press: 0,
    pressV: 0,
    pressTarget: 0,
    hopAt: 0,
    enter: 0,
    enterAt: 0,
    dx: 0,
    dy: 0
  };

  const img = document.createElement('img');
  img.alt = '';
  if (entry.type === 'basket' && entry.preview && entry.preview.icons && entry.preview.icons.length) {
    // 叠放预览（1.4.0）：筐色底板上 2×2 摆前 4 个条目缩略 + 数量角标（手机文件夹那味）
    const stack = document.createElement('div');
    stack.className = 'dock-stack';
    stack.style.setProperty('--tint', entry.color || '#e8973a');
    for (const url of entry.preview.icons.slice(0, 4)) {
      const mini = document.createElement('img');
      mini.alt = '';
      mini.draggable = false;
      mini.src = url;
      stack.append(mini);
    }
    item.append(stack);
    node.stack = stack;
  }
  if (entry.type === 'basket' && !node.stack) {
    img.src = folderIcon(entry.color);
  } else if (entry.type === 'weather') {
    img.src = weatherIcons.tile();   // 先摆兜底图，免得这一格空一下
    // 天气：优先用 Windows 天气应用的真图标（问 shell 要 AppsFolder 解析名），
    // 拿不到（应用被卸载）就留着这块同款橙色方块
    api
      .getSpecialIcon('weather')
      .then((dataUrl) => {
        if (dataUrl) img.src = dataUrl;
      })
      .catch(() => {});
  } else if (entry.type === 'special') {
    // 此电脑 / 回收站：图标由 shell 按解析名给（带状态，如回收站空/满）
    api
      .getSpecialIcon(entry.id)
      .then((dataUrl) => {
        img.src = dataUrl || fallbackIcon();
      })
      .catch(() => {
        img.src = fallbackIcon();
      });
  } else {
    api
      .getIcon(entry.path, ICON_REQUEST_PX)
      .then((dataUrl) => {
        img.src = dataUrl || fallbackIcon();
      })
      .catch(() => {
        img.src = fallbackIcon();
      });
  }
  node.img = img;   // 主进程推新图（回收站空/满翻转）时直接换这张，不必整块重画
  // 叠放预览接管了图标位（node.stack）：img 不上树，免得一张空 src 的破图占位
  if (!node.stack) item.append(img);

  // 图标下面那行小字：文件夹筐写筐名、天气写实时气温（'26° 多云'），其余条目留空保持对齐
  const caption = document.createElement('div');
  caption.className = 'dock-caption';
  caption.textContent = captionText(entry);
  item.append(caption);
  node.caption = caption;

  // 不画悬停名称气泡（领导要求）：视觉名称只留给无障碍用
  item.setAttribute('aria-label', entry.type === 'weather' ? '天气' : displayName(entry));

  // 天气：鼠标靠近就在图标上方浮出未来几天的预报卡片。
  // （卡片由主进程单独开一个小窗——Dock 只有一条窄带，装不下预报。
  //   图标放大是以底边中心为原点的，中心横坐标不变，所以不用跟着重算锚点。）
  // 触发点在下面的 trackPointer 里统一做：Dock 窗口平时是鼠标穿透的，穿透状态下
  // Chromium 不一定会派 pointerenter，只有 mousemove 是稳定有的。
  // 这里**不**监听 pointerleave 立刻收卡：鼠标从图标挪到卡片上必然先离开图标，
  // 立刻收就永远看不成卡片；收卡由主进程的轮询接管（鼠标离开 Dock 与卡片 500ms 才收）。

  // 按下与松手由 tick 积分；打开时图标向上弹一下。
  item.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    node.pressTarget = 1;
    ensureTick();
  });
  const releasePress = () => {
    node.pressTarget = 0;
  };
  item.addEventListener('pointerup', releasePress);
  item.addEventListener('pointerleave', releasePress);
  item.addEventListener('pointercancel', releasePress);
  item.addEventListener('dragstart', releasePress);

  item.addEventListener('click', () => {
    if (entry.type !== 'basket' && entry.type !== 'shortcut') {
      playDockHop(node);
    }
    if (entry.type === 'basket') {
      toggleBasketFromDock(node);
    } else if (entry.type === 'weather') {
      // 点天气 = 打开 Windows 自带的天气应用；顺手把悬停卡片收掉（鼠标这会儿还在图标上）
      api.hideWeatherCard();
      api.openWeatherApp().then((result) => {
        if (result && result.ok === false) {
          api.alertMessage('打不开天气应用：\n' + result.error);
        }
      });
    } else if (entry.type === 'special') {
      api.openSpecial(entry.id).then((result) => {
        if (result && result.ok === false) {
          api.alertMessage('打不开「' + entry.name + '」：\n' + result.error);
        }
      });
    } else {
      api.activateDockItem(entry.path, folderAnchor(node)).then((result) => {
        if (result?.opened === 'popup' || result?.opened === 'app') {
          playDockHop(node);
        }
        if (result && result.opened === 'app' && result.ok === false) {
          api.alertMessage('打不开这一项：\n' + entry.path);
        }
      });
    }
  });

  item.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    if (entry.type === 'basket') {
      window.showContextMenu(
        [
          { key: 'open', label: '打开' },
          { key: 'prune', label: '清理失效项' },
          { separator: true },
          { key: 'rename', label: '改名…' },
          { key: 'delete', label: '删除这个筐' }
        ],
        event
      ).then((picked) => {
        if (!picked) return;
        if (picked === 'open') {
          toggleBasketFromDock(node);
        } else if (picked === 'prune') {
          api.pruneMissing(entry.id);
        } else if (picked === 'rename') {
          // 不能在 Dock 里弹输入框：Electron 不支持 window.prompt（调用会抛异常、
          // 渲染进程就像卡死），而且 Dock 窗口本身不可聚焦、收不到键盘。
          // 所以让主进程在图标上方开一个可聚焦的小输入窗。
          const rect = item.getBoundingClientRect();
          api.openRename({
            kind: 'basket',
            id: entry.id,
            anchorX: rect.left + rect.width / 2
          });
        } else if (picked === 'delete') {
          api.deleteBasket(entry.id);
        }
      });
    } else if (entry.type === 'weather') {
      window.showContextMenu(
        [
          { key: 'open', label: '打开天气' },
          { key: 'refresh', label: '刷新天气' },
          { key: 'city', label: '换个城市…' },
          { separator: true },
          { key: 'remove', label: '从 Dock 移除' }
        ],
        event
      ).then((picked) => {
        if (!picked) return;
        if (picked === 'open') {
          api.openWeatherApp().then((result) => {
            if (result && result.ok === false) api.alertMessage('打不开天气应用：\n' + result.error);
          });
        } else if (picked === 'refresh') {
          api.refreshWeather();
        } else if (picked === 'city') {
          api.openSettings();
        } else if (picked === 'remove') {
          api.removeDockSpecial('weather');
        }
      });
    } else if (entry.type === 'special') {
      window.showContextMenu([
        { key: 'open', label: '打开' },
        { separator: true },
        { key: 'remove', label: '从 Dock 移除' }
      ], event).then((picked) => {
        if (picked === 'open') api.openSpecial(entry.id);
        else if (picked === 'remove') api.removeDockSpecial(entry.id);
      });
    } else {
      window.showContextMenu(
        [
          ...(entry.missing
            ? [{ key: 'prune', label: '移除这个失效项' }, { separator: true }]
            : [{ key: 'open', label: '打开' }, { key: 'reveal', label: '用系统资源管理器打开所在位置' }, { separator: true }]),
          { key: 'rename', label: '改名…' },
          { key: 'remove', label: '从 Dock 移除' }
        ],
        event
      ).then((picked) => {
        if (!picked) return;
        if (picked === 'prune') api.removeDockItem(entry.path);
        else if (picked === 'open') api.openPath(entry.path);
        else if (picked === 'reveal') api.revealPath(entry.path);
        else if (picked === 'rename') {
          // 改的是 Dock 上的显示名（别名），磁盘上的文件名一个字都不动
          const rect = item.getBoundingClientRect();
          api.openRename({
            kind: 'shortcut',
            path: entry.path,
            anchorX: rect.left + rect.width / 2
          });
        } else if (picked === 'remove') api.removeDockItem(entry.path);
      });
    }
  });

  // 拖拽排序（筐固定在最前，只有快捷方式之间可排）
  if (entry.type === 'shortcut') {
    item.draggable = true;
    item.addEventListener('dragstart', (event) => {
      item.classList.add('dragging');
      event.dataTransfer.setData('text/deskbasket-index', String(shortcutIndexOf(entry)));
      event.dataTransfer.effectAllowed = 'move';
    });
    item.addEventListener('dragend', () => item.classList.remove('dragging'));
    item.addEventListener('dragover', (event) => {
      if (event.dataTransfer.types.includes('text/deskbasket-index')) {
        event.preventDefault();
      }
    });
    item.addEventListener('drop', async (event) => {
      const raw = event.dataTransfer.getData('text/deskbasket-index');
      if (raw === '') return;
      event.preventDefault();
      event.stopPropagation();
      const from = Number(raw);
      const to = shortcutIndexOf(entry);
      if (Number.isNaN(from) || from === to) return;
      const paths = entries.filter((e) => e.type === 'shortcut').map((e) => e.path);
      const [moved] = paths.splice(from, 1);
      paths.splice(to, 0, moved);
      await api.reorderDock(paths);
    });
  }

  return node;
}

function shortcutIndexOf(entry) {
  let index = 0;
  for (const item of entries) {
    if (item === entry) return index;
    if (item.type === 'shortcut') index += 1;
  }
  return -1;
}

// 量条目在布局里的本征位置。tick 每帧都往 el 上写内联 transform（悬停放大/弹跳会把矩形抬高），
// 直接 getBoundingClientRect 量到的是被抬过的矩形——拿它当 FLIP 基线，新节点会从错误的
// 放大位滑回来、肉眼可见抖一下。所以量之前临时清掉 inline transform、量完立刻恢复：
// 整段同步执行，两次绘制之间浏览器没有机会重排上屏，不会闪。
function layoutRect(el) {
  const saved = el.style.transform;
  el.style.transform = '';
  const rect = el.getBoundingClientRect();
  el.style.transform = saved;
  return rect;
}

function folderAnchor(node) {
  const original = node.el.style.transform;
  node.el.style.transform = '';
  const rect = (node.stack || node.img).getBoundingClientRect();
  node.el.style.transform = original;
  return { centerX: rect.left + rect.width / 2, top: rect.top };
}

function toggleBasketFromDock(node) {
  api.toggleFolder({ kind: 'basket', id: node.entry.id }, folderAnchor(node)).then((result) => {
    if (result?.open) playDockHop(node);
  });
}

function playDockHop(node) {
  if (motionOff()) return;
  const current = node.el.isConnected ? node : nodes.find(item => item.key === node.key);
  if (!current) return;
  current.hopAt = performance.now();
  ensureTick();
}

api.onDockFolderActive((key) => {
  openFolderKey = key;
  ensureTick();
});

let lastDockShape = '';

function reportDockShape() {
  if (!api.setDockShape) return;
  const { innerWidth, innerHeight } = window;
  const rects = [];
  for (const el of document.querySelectorAll('.dock-item, .dock-caption:not(:empty), .dock-empty')) {
    const box = el.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    // 给图标投影和拖放高亮留边，宽出的标题独立上报。坐标与页面同为逻辑像素。
    const item = el.classList.contains('dock-item');
    const side = item ? 5 : 1;
    const x = Math.max(0, Math.floor(box.left - side));
    const y = Math.max(0, Math.floor(box.top - side));
    const right = Math.min(innerWidth, Math.ceil(box.right + side));
    const bottom = Math.min(innerHeight, Math.ceil(box.bottom + (item ? 8 : 1)));
    if (right > x && bottom > y) rects.push({ x, y, width: right - x, height: bottom - y });
  }
  const key = JSON.stringify(rects);
  if (key === lastDockShape) return;
  lastDockShape = key;
  api.setDockShape(rects);
}

function removeLeavingGhost(ghost) {
  ghost.remove();
  reportDockShape();
}

function render() {
  document.documentElement.style.setProperty('--icon', iconSize + 'px');
  // 空 Dock：一条都没有时显示一行拖拽提示（#4）。
  // 条目不是"啪"一下全灭：先把现有条目克隆成离场幽灵播缩小淡出（与下面认领分支同一套做法），
  // 幽灵挂在 document.body 上，随后清空 dockEl 不影响它。
  if (!entries.length) {
    for (const node of nodes) {
      const ghost = node.el.cloneNode(true);
      ghost.classList.add('leaving');
      ghost.classList.remove('dragging');
      // 清掉动画帧留下的内联 transform/opacity，否则它们会盖住 .leaving 的缩小淡出
      ghost.style.transform = '';
      ghost.style.opacity = '';
      const rect = layoutRect(node.el);   // 量本征位置（元素还挂在 DOM 上，清空前先量）
      ghost.style.left = rect.left + 'px';
      ghost.style.top = rect.top + 'px';
      ghost.style.width = rect.width + 'px';
      ghost.style.height = rect.height + 'px';
      document.body.append(ghost);
      if (motionOff()) {
        ghost.remove();
        continue;
      }
      requestAnimationFrame(() => ghost.classList.add('gone'));
      setTimeout(() => removeLeavingGhost(ghost), 260);
    }
    dockEl.innerHTML = '';
    nodes = [];
    const hint = document.createElement('div');
    hint.className = 'dock-empty';
    hint.textContent = '把文件或快捷方式拖到这里';
    dockEl.append(hint);
    reportDockShape();
    return;
  }

  // 重画前先记住旧图标的位置和身份，好让这次重画有"来龙去脉"：
  // 新来的淡入放大、走掉的缩小淡出、留下的按位移滑过去（拖拽排序也吃这套）
  const before = new Map();
  for (const node of nodes) {
    before.set(node.key, { el: node.el, rect: layoutRect(node.el) });
  }

  dockEl.innerHTML = '';
  const firstPaint = before.size === 0;
  nodes = entries.map((entry) => {
    const node = makeNode(entry);
    dockEl.append(node.el);
    return node;
  });
  measureNodes();

  nodes.forEach((node, index) => {
    const old = before.get(node.key);
    if (old) {
      before.delete(node.key);
      if (motionOff()) return;   // 减弱动画：直接落位，不播 FLIP 滑动
      const rect = node.el.getBoundingClientRect();
      node.dx = old.rect.left - rect.left;
      node.dy = old.rect.top - rect.top;
      return;
    }
    if (motionOff()) return;   // 减弱动画：新条目直接到位，不播进场
    // 新条目：从小、淡 → 正常。首次铺满时按顺序错开一点，像依次落位
    node.enter = 1;
    node.enterAt = performance.now() + (firstPaint ? index * 26 : 0);
  });

  // 剩下没被认领的就是这次消失的条目
  for (const old of before.values()) {
    const ghost = old.el.cloneNode(true);
    ghost.classList.add('leaving');
    ghost.classList.remove('dragging');
    // 清掉动画帧留下的内联 transform/opacity，否则它们会盖住 .gone 的缩小淡出
    ghost.style.transform = '';
    ghost.style.opacity = '';
    ghost.style.left = old.rect.left + 'px';
    ghost.style.top = old.rect.top + 'px';
    ghost.style.width = old.rect.width + 'px';
    ghost.style.height = old.rect.height + 'px';
    document.body.append(ghost);
    if (motionOff()) {
      ghost.remove();
      continue;
    }
    requestAnimationFrame(() => ghost.classList.add('gone'));
    setTimeout(() => removeLeavingGhost(ghost), 260);
  }
  ensureTick();
}

// 测量每个条目的中心点（动画联动按中心距离衰减）
function measureNodes() {
  const base = dockEl.getBoundingClientRect();
  for (const node of nodes) {
    const rect = node.el.getBoundingClientRect();
    node.centerX = rect.left + rect.width / 2 - base.left;
    node.centerY = rect.top + rect.height / 2 - base.top;
  }
}

async function refresh() {
  const state = await api.getState();
  applyRuntimeFlags(state);
  iconSize = state.settings.dock_icon_size || 48;
  // 悬停放大程度由设置决定（百分比 → 比例）
  const magnify = Number(state.settings.dock_magnify);
  boostScale = Math.max(0, (Number.isFinite(magnify) ? magnify : 50) / 100);
  const data = await api.getDockItems();
  // 天气快照要在建节点之前拿到：天气条目那行气温是画的时候就写上的
  weatherState = await api.getWeather().catch(() => null);
  entries = [
    // 顺序：系统虚拟项（此电脑/回收站/天气）→ 筐 → 快捷方式
    ...(data.specials || []).map((item) => ({
      type: item.kind === 'weather' ? 'weather' : 'special',
      id: item.id,
      name: item.label
    })),
    ...(data.baskets || []).map((basket) => ({ type: 'basket', id: basket.id, name: basket.name, color: basket.color, preview: basket.preview })),
    ...(data.shortcuts || []).map((item) => ({
      type: 'shortcut',
      path: item.path,
      name: item.name,
      missing: item.missing === true
    }))
  ];
  render();
}

// 天气刷新（主进程每 15 分钟推一次）：只改天气那一格图下的小字，
// 不整块重画——重画会把入场动画又播一遍，看着像 Dock 闪了一下。
function applyWeather(state) {
  weatherState = state;
  for (const node of nodes) {
    if (node.entry.type === 'weather' && node.caption) {
      node.caption.textContent = captionText(node.entry);
    }
  }
  reportDockShape();
}

// 主题 / 减弱动画：主进程随 state 一起广播，这里同步 body 类名（#1 #7）
function applyRuntimeFlags(state) {
  reduceMotion = Boolean(state.settings.reduce_motion);
  document.body.classList.toggle('reduce-motion', reduceMotion);
}

// ------------------------------------------------ Nexus 式靠近动画
//
// 鼠标附近的图标放大上浮，两侧邻居按余弦衰减依次变小：
//   influence = cos衰减(x) × cos衰减(y)
// x 方向影响半径罩住直接邻居（左右轻微呼应），y 方向陡（只联动本行）。
// 每帧向目标值缓动，避免生硬跳变。

const BOOST_LIFT = 10;     // 中心最大上浮 10px
const RANGE_X = 1.5;       // x 影响半径 = 图标尺寸 × 1.5（≈1.2 格：直接邻居只剩约 10% 的
                           //   轻微呼应、再往外归零；取 2.2 时邻居高达 44%、看着像整排一起浮）
const RANGE_Y = 1.1;       // y 影响半径 = 图标尺寸 × 1.1
const EASE = 0.45;         // 60Hz 一帧的缓动系数（tick 里按帧间隔归一，时长与帧率无关；
                           //   0.25 要 ~270ms 才收敛、手感发粘，0.45 ≈ 150ms 收敛、跟手又不生硬）

let boostScale = 0.5;      // 中心最大放大比例，由设置 dock_magnify 决定（50 = 放大 50%）

let pointer = null;        // { x, y } 相对 dock 容器；null = 鼠标不在内

// ------------------------------------------------ 鼠标穿透（空白处不挡桌面）
//
// Dock 窗口比看得见的图标大得多：顶上那条"悬停放大余量"按当前档位就有 100+px，整块矩形
// 又都压在桌面上。透明不等于穿透——窗口矩形里的桌面图标既点不到、也框不进选择框。
// Windows 通过 reportDockShape 让系统直接命中图标。整窗穿透是原生形状不可用时的兜底，
// 这时先判定指针是不是压在条目上，再报给主进程接回鼠标。
// 穿透状态下页面收不到 click/mousedown，但 mousemove 还在（主进程开了 forward），
// "指针挪到图标上"这一下能测到，接回鼠标之后点击就正常了。
let pointerOverItem = null;   // 最近一次报给主进程的判定（null = 还没报过，主进程默认就是穿透）
let hoveredItem = null;       // 上一次指针停在哪一格：用来认"刚移进来"这一下（天气卡片）
let lastMoveAt = 0;
let pointerAllowed = false;   // 主进程确认 Dock 在此光标位置确实露出后才接收悬停
// 悬停联动的复位宽限。主进程每 80ms 推一次光标，偶尔会因为一拍报数滞后判成"此刻不可交互"
// 而发 null；单次 null 不等于鼠标走了，立刻把 pointer 清掉会让正在放大的图标缩回去、
// 下一拍又放大，划过时就是一抽一抽（真机反馈）。只有连续 POINTER_GRACE_MS 没有任何鼠标
// 信号（mousemove 或有效 probe）才真的收掉联动。
const POINTER_GRACE_MS = 220;
let lastPointerAt = 0;       // 最后一次收到真实鼠标信号的时刻
// 页面自己的拖拽（Dock 条目换位）期间窗口必须保持"活"的：中途切成穿透，dragend/drop 就收不到了
let dragInProgress = false;

function reportPointerOverItem(next) {
  if (next === pointerOverItem) return;
  pointerOverItem = next;
  api.setDockInteractive(next);
}

// 指针底下是不是某个条目。图标/名字/叠放预览都是 pointer-events:none，命中的一定是
// .dock-item 本身；空白处命中的是 #dock 容器，closest 找不到条目 → null。
function itemUnderPoint(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el || typeof el.closest !== 'function') return null;
  return el.closest('.dock-item');
}

function trackPointer(clientX, clientY, moved = true) {
  if (!pointerAllowed) { reportPointerOverItem(false); return; }
  const item = clientX === null ? null : itemUnderPoint(clientX, clientY);
  if (clientX !== null && moved) lastMoveAt = performance.now();
  reportPointerOverItem(dragInProgress ? true : Boolean(item));
  if (item && item !== hoveredItem) {
    const node = nodes.find((candidate) => candidate.el === item);
    if (node && node.entry.type === 'weather') {
      const rect = item.getBoundingClientRect();
      api.showWeatherCard(rect.left + rect.width / 2).then((shown) => {
        // 请求跨过了新的一拍遮挡/坐标判定：下次有效探测仍可重试，不必先移出图标。
        if (!shown && hoveredItem === item) hoveredItem = null;
      }).catch(() => { if (hoveredItem === item) hoveredItem = null; });
    }
  }
  hoveredItem = item;
}

dockEl.addEventListener('mousemove', (event) => {
  // 放大联动只跟真实鼠标走，不受"这会儿允不允许交互"影响：穿透状态下 forward 仍会把
  // mousemove 送进来，主进程偶发一拍 null 不该把动画掐断（trackPointer 里另管命中上报）。
  const base = dockEl.getBoundingClientRect();
  pointer = { x: event.clientX - base.left, y: event.clientY - base.top };
  lastPointerAt = performance.now();
  trackPointer(event.clientX, event.clientY);
  ensureTick();
});
dockEl.addEventListener('mouseleave', () => {
  // 也不立刻清 pointer：setIgnoreMouseEvents 在穿透/接回之间切换时 Chromium 会派发伪
  // mouseleave。真离开窗口后不再有鼠标信号，tick 里的宽限超时会把联动收掉。
  trackPointer(null, null);
});
window.addEventListener('resize', () => {
  measureNodes();
  reportDockShape();
});

document.addEventListener('dragstart', () => {
  dragInProgress = true;
});
document.addEventListener('dragend', () => {
  dragInProgress = false;
});
document.addEventListener('drop', () => {
  dragInProgress = false;
});

// 主进程每 ~80ms 推一次光标位置（窗口内坐标）：光标静止时不会有 mousemove，窗口滑到
// 它底下 / 条目重排之后，页面得靠这一拍重新认一次指针在谁头上。
api.onDockPointerProbe((point) => {
  // null = 主进程这一拍认定 Dock 不可交互（被遮挡、报数滞后一拍、或指针出了窗口）。
  // 只撤销命中授权，不掐断放大联动：偶发一拍不该让图标抽一下。真的离开后不会再有
  // mousemove / 有效 probe，tick 里的 hoverExpired 会在宽限超时后收掉联动与命中状态。
  // 也别清 lastMoveAt：清零会让下一拍有效 probe 拿 80ms 前的旧坐标盖掉刚更新的位置。
  if (!point) {
    pointerAllowed = false;
    reportPointerOverItem(false);
    return;
  }
  pointerAllowed = true;
  lastPointerAt = performance.now();
  // 刚有过 mousemove 就不采信：那一拍的位置最多比它旧一拍（80ms），指针正在动的时候
  // 拿旧位置覆盖会把判定闪一下
  if (performance.now() - lastMoveAt < 120) return;
  trackPointer(point.x, point.y, false);
  // 顺带补上放大联动的位置：forward 万一不通，这一拍就是放大动画的唯一来源
  const base = dockEl.getBoundingClientRect();
  pointer = { x: point.x - base.left, y: point.y - base.top };
  ensureTick();
});

function cosineFalloff(distance, range) {
  if (distance >= range) return 0;
  return 0.5 + 0.5 * Math.cos((Math.PI * distance) / range);
}

// 点击与进场的动画参数
const PRESS_SCALE = 0.16;   // 按住时压到 84%
const HOP_LIFT = 22;        // 点开时向上跳 22px
const HOP_SCALE = 0.10;     // 同时放大 10%
const HOP_MS = 420;         // 一次弹跳的时长（按 performance.now 走，本来就与帧率无关）
const ENTER_DECAY = 0.84;   // 进场衰减：60Hz 下每 16.67ms 剩 84%，降到 1% 约 26 帧 ≈ 440ms（下面按帧间隔归一）
const SLIDE_DECAY = 0.80;   // 位移衰减：60Hz 下每 16.67ms 剩 80%，降到 1% 约 21 帧 ≈ 340ms（下面按帧间隔归一）

const FRAME_REF_MS = 1000 / 60;   // 归一化基准：60Hz 的一帧
let lastFrameAt = 0;              // 上一帧时间戳（停转时清 0，下次唤醒从基准帧起步）
let ticking = false;        // 动画循环是否在跑（静止时会停掉，见 tick 末尾）

// 这一帧要不要把悬停联动的 pointer 收掉。抽成纯函数便于单测：只有"还在联动中 +
// 主进程没授权 + 超过宽限没收到任何鼠标信号"三条同时成立才算真离开。
function hoverExpired(now, allowed, lastSignalAt, currentPointer) {
  return Boolean(currentPointer) && !allowed && now - lastSignalAt > POINTER_GRACE_MS;
}

function tick() {
  const now = performance.now();
  if (hoverExpired(now, pointerAllowed, lastPointerAt, pointer)) {
    pointer = null;
    hoveredItem = null;
  }
  // 帧间隔归一化：所有逐帧系数都是"60Hz 一帧"的值，这里按实际 dt 折算——
  // 120Hz 只走半步（不会速度翻倍）、掉帧多走几步（不会被拖慢）。
  // dt 夹在 [1, 50]ms：后台标签页被挂起再醒来会攒出一个巨大的间隔，不掐断会把动画一口气跳完。
  const rawDt = lastFrameAt ? now - lastFrameAt : FRAME_REF_MS;
  lastFrameAt = now;
  const step = Math.min(Math.max(rawDt, 1), 50) / FRAME_REF_MS;
  const easeNow = 1 - Math.pow(1 - EASE, step);   // 悬停缓动：剩余差距每步留 (1-EASE)^step
  const pressDamp = Math.pow(0.62, step);         // 弹簧阻尼：0.62 是 60Hz 一帧的衰减
  const slideK = Math.pow(SLIDE_DECAY, step);     // 位移衰减
  let busy = false;
  for (const node of nodes) {
    // 悬停联动
    let target = 0;
    if (pointer && node.key !== openFolderKey) {
      const dx = Math.abs(pointer.x - node.centerX);
      const dy = Math.abs(pointer.y - node.centerY);
      target = cosineFalloff(dx, iconSize * RANGE_X) * cosineFalloff(dy, iconSize * RANGE_Y);
    }
    node.influence += (target - node.influence) * easeNow;
    if (Math.abs(target - node.influence) < 0.002) node.influence = target;

    // 按下回弹：欠阻尼弹簧，松手会自己过冲一下，看着是"弹"回来的。
    // 系数按 step 缩放（step=1 时与原式逐位相同）。减弱动效：弹簧不播——
    // 直接贴到目标值，按下不过冲、松手不回弹。
    const pressTarget = node.pressTarget;
    if (motionOff()) {
      node.press = pressTarget;
      node.pressV = 0;
    } else {
      node.pressV = (node.pressV + (pressTarget - node.press) * 0.35 * step) * pressDamp;
      node.press += node.pressV * step;
      if (Math.abs(pressTarget - node.press) < 0.002 && Math.abs(node.pressV) < 0.002) {
        node.press = pressTarget;
        node.pressV = 0;
      }
    }

    // 点开时的一次弹跳（半个正弦波）
    let hop = 0;
    if (node.hopAt) {
      const t = (now - node.hopAt) / HOP_MS;
      if (t >= 1) node.hopAt = 0;
      else hop = Math.sin(Math.PI * t);
    }

    // 新条目进场
    if (node.enter && now >= node.enterAt) {
      node.enter *= Math.pow(ENTER_DECAY, step);
      if (node.enter < 0.01) node.enter = 0;
    }

    // 位移缓动回 0
    node.dx = Math.abs(node.dx) < 0.4 ? 0 : node.dx * slideK;
    node.dy = Math.abs(node.dy) < 0.4 ? 0 : node.dy * slideK;

    const resting =
      !node.influence && !node.press && !hop && !node.enter && !node.dx && !node.dy;
    if (resting) {
      node.el.style.transform = '';
      node.el.style.opacity = '';
      continue;
    }
    busy = true;
    const scale =
      (1 + boostScale * node.influence) *
      (1 - PRESS_SCALE * node.press + HOP_SCALE * hop) *
      (1 - 0.35 * node.enter);
    const lift = BOOST_LIFT * node.influence + HOP_LIFT * hop;
    node.el.style.transform =
      `translate(${node.dx.toFixed(2)}px, ${(-lift + node.dy).toFixed(2)}px) scale(${scale.toFixed(3)})`;
    node.el.style.opacity = node.enter ? (1 - 0.8 * node.enter).toFixed(3) : '';
  }
  reportDockShape();
  // 全部静止就停掉循环（mousemove 会调 ensureTick 唤醒，见上面的监听）。
  // 常驻 60fps 空转会把合成器一直占着，别的动画（弹窗、菜单）容易被挤得一顿一顿。
  if (busy) {
    requestAnimationFrame(tick);
  } else {
    ticking = false;
    lastFrameAt = 0;   // 停转的时间不算进下一次唤醒的第一步
  }
}

function ensureTick() {
  if (ticking) return;
  ticking = true;
  requestAnimationFrame(tick);
}

ensureTick();

// ---------------------------------------------------------------- 拖入
//
// 拖到**文件夹筐**图标上 = 放进那个筐；拖到 Dock 其它地方 = 加到 Dock 上。
// （领导问过"新建文件夹后怎么往里面添加东西"，这是最顺手的那个入口。）

function basketUnderPointer(target) {
  const el = target && target.closest ? target.closest('.dock-item') : null;
  if (!el) return null;
  return nodes.find((node) => node.el === el && node.entry.type === 'basket') || null;
}

function markDropTarget(basket) {
  for (const node of nodes) node.el.classList.toggle('droptarget', node === basket);
}

// 往筐里放完东西后，在名字那一行闪一下「＋N」当作回执
function flashCaption(node, text) {
  if (!node || !node.caption) return;
  const cap = node.caption;
  cap.textContent = text;
  cap.classList.add('flash');
  reportDockShape();
  clearTimeout(node.flashTimer);
  node.flashTimer = setTimeout(() => {
    cap.textContent = displayName(node.entry);
    cap.classList.remove('flash');
    reportDockShape();
  }, 1200);
}

// 图标行：所有条目矩形的并集（含图标之间的缝隙；多行时覆盖每一行）。
// 拖拽落点只认这一条带——窗口顶上那条"悬停放大余量"的空白带不算 Dock：把文件拖到那儿
// 松手，不该被加进 Dock（主进程那边同一条带拖拽期间也是穿透的，文件会落到底下的桌面）。
function itemRowRect() {
  const width = dockEl.clientWidth;
  const height = dockEl.clientHeight;
  if (!nodes.length) {
    // 空 Dock：条目区就是底下那条提示带。高度按一个图标 + 名字行 + 行距 + 内边距估，
    // 与 dock.html / dockmodel 的口径对齐（iconSize 是当前设置的图标尺寸）
    const top = height - (iconSize + 15 + 16 + 8);
    return { left: 0, right: width, top: Math.max(0, top), bottom: height };
  }
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const node of nodes) {
    const rect = node.el.getBoundingClientRect();
    if (!rect.width && !rect.height) continue;
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }
  if (left === Infinity) return null;
  return { left, top, right, bottom };
}

const DROP_ROW_PAD = 12;   // 行上沿放宽一点，和主进程的 DOCK_DROP_PAD 对齐

function inDropRow(x, y) {
  const row = itemRowRect();
  if (!row) return false;
  return x >= row.left && x <= row.right && y >= row.top - DROP_ROW_PAD && y <= row.bottom;
}

document.addEventListener('dragover', (event) => {
  if (event.dataTransfer.types.includes('text/deskbasket-index')) return;
  // 不在图标行里就不接：不 preventDefault 等于告诉系统"这里不是投放区"，
  // 文件会继续往下走（落到桌面），而不是被 Dock 当成"要加进来"
  if (!inDropRow(event.clientX, event.clientY)) {
    markDropTarget(null);
    return;
  }
  event.preventDefault();
  markDropTarget(basketUnderPointer(event.target));
});
document.addEventListener('dragleave', (event) => {
  // 只有真的离开窗口才取消高亮（在条目之间移动也会触发 dragleave）
  if (!event.relatedTarget) markDropTarget(null);
});
document.addEventListener('drop', async (event) => {
  if (event.dataTransfer.types.includes('text/deskbasket-index')) return;
  // 兜底：窗口万一还活着（拖拽起点就在 Dock 上），图标行外的落点也不处理
  if (!inDropRow(event.clientX, event.clientY)) {
    markDropTarget(null);
    return;
  }
  event.preventDefault();
  const basket = basketUnderPointer(event.target);
  markDropTarget(null);
  const paths = api.pathsFromFiles();
  if (!paths.length) return;
  if (!basket) {
    await api.addDockPaths(paths);
    return;
  }
  const result = await api.addPathsToBasket(basket.entry.id, paths);
  if (!result) return;
  flashCaption(basket, '＋' + result.added);
  playDockHop(basket);
});

// ---------------------------------------------------------------- 状态同步

api.onStateChanged((state) => {
  applyRuntimeFlags(state);
  refresh();
});

// 天气更新就改那一行小字（不整块重画）
api.onWeatherChanged((state) => applyWeather(state));

// 回收站空/满翻转：主进程现拉的新图直接换 src——同样不整块重画
//（重画会把入场动画又播一遍，看着像 Dock 闪了一下，理由同 applyWeather）
api.onSpecialIconChanged((payload) => {
  if (!payload || !payload.id || !payload.dataUrl) return;
  for (const node of nodes) {
    if (node.entry.type === 'special' && node.entry.id === payload.id && node.img) {
      node.img.src = payload.dataUrl;
      return;
    }
  }
});

// 内容布局完成后跨过两次绘制回调，再通知主进程显示透明窗口。
// 不等待天气联网或全部图标解码，也不增加常驻计时器。
refresh().catch((error) => {
  console.error('Dock 首帧初始化失败', error);
  render(); // 初始化异常时也画出空态，避免整窗永久不可见。
}).then(() => {
  requestAnimationFrame(() => requestAnimationFrame(() => api.dockPaintReady()));
});
