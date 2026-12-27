'use strict';

const api = window.deskbasket;
const el = (id) => document.getElementById(id);
const frame = document.querySelector('.popup-frame');
const panel = frame.querySelector('.card');
const header = panel.querySelector('header');
const popupMotion = createPopupMotion(frame, document.body);

// 头部按钮用线条 SVG（与样稿一致），不用系统 glyph 字形——「⌂↑＋✕」在各字体里粗细对不齐
for (const [id, path] of Object.entries({
  btnFind: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  btnReset: '<path d="M19 12H5m6-6-6 6 6 6"/>',
  btnLayout: '<path d="M4 6h16M4 12h16M4 18h16"/><path stroke-width="4" d="M9 6h.1M15 12h.1M9 18h.1"/>',
  btnUp: '<path d="M12 19V5"/><path d="m5 12 7-7 7 7"/>',
  btnHome: '<path d="m3 11 9-8 9 8M5 10v10h5v-6h4v6h5V10"/>',
  btnAdd: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  btnKeep: '<path d="M7 3h10l-1.5 7 3.5 4v1H5v-1l3.5-4Z"/><path d="M12 15v6"/>',
  btnClose: '<path d="m6 6 12 12"/><path d="M18 6 6 18"/>'
})) {
  el(id).innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

function showKeepOpen(keepOpen) {
  const pin = el('btnKeep');
  pin.setAttribute('aria-pressed', String(keepOpen));
  pin.title = keepOpen ? '已固定，点击恢复自动收起' : '固定窗口，切换应用时保持打开';
}

el('btnKeep').addEventListener('click', () => {
  if (presentationId !== null && !closingMotion) void api.togglePopupKeepOpen(presentationId);
});
api.onPopupKeepOpen(({ revision, keepOpen }) => {
  if (revision === presentationId) showKeepOpen(keepOpen);
});

// 只移动高光层，光标停下后不再绘制。两种布局的标题栏都以窗口中线为中心。
const glint = el('glint');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
frame.addEventListener('pointermove', event => {
  if (event.buttons || !motionEnabled()) return;
  glint.style.translate = `${(event.clientX - innerWidth / 2) * .8}px 0`;
});

let view = null;       // 当前视图：{ kind, name, path?, parent?, basketId?, view?, entries, error }
let homeView = null;   // 初始视图（从筐导航出去后能回来）
// 图标请求 96px 源：150% 缩放下 48px 源是糊的（与 Dock 的预热/缓存键统一）
const ICON_REQUEST_PX = 96;
// 仅为可视区域附近的条目取系统图标，长文件夹不同时发起几百次 Shell 请求。
const iconObserver = new IntersectionObserver(records => {
  for (const record of records) {
    if (!record.isIntersecting) continue;
    iconObserver.unobserve(record.target);
    const load = record.target.__loadIcon;
    delete record.target.__loadIcon;
    if (load) load(0);
  }
}, { rootMargin: '80px' });
let selection = new Set();   // 选中的条目路径（筐视图支持多选：Ctrl 点选、Shift 连选、Ctrl+A 全选）
let anchorIndex = -1;        // Shift 连选的起点
let focusIndex = -1;       // 键盘光标停在哪个格子（roving tabindex：只有它进 Tab 序列，方向键在它之间挪）
let reorderDrag = null;    // 进行中的拖动换位手势（见底部「弹窗内拖动换位」）
let suppressClick = false; // 拖动换位松手后的那次 click 是"拖完了"，别当选择处理
let presentationId = null;
let sourceKey = null;
let closeStamp = 0;        // 区分本次开合与之前尚未完成的动画回调
let closingMotion = null;

let matches = null;
function currentEntries() {
  return matches ?? view?.entries ?? [];
}

function applySelection() {
  for (const node of el('grid').children) {
    const on = selection.has(node.dataset.path);
    if (node.getAttribute('aria-selected') === String(on)) continue;
    node.classList.toggle('selected', on);
    node.setAttribute('aria-selected', on ? 'true' : 'false');   // listbox 的 option 要如实上报选中态（U-2）
  }
}

// roving tabindex（U-2）：整片网格只有一个格子在 Tab 序列里——键盘光标停的那个，
// 其余一律 -1。光标没设过或越界（重绘后条目变少）就落回第一个。
function applyRoving() {
  const cells = el('grid').children;
  if (!cells.length) {
    focusIndex = -1;
    return;
  }
  if (focusIndex < 0 || focusIndex >= cells.length) focusIndex = 0;
  const old = el('grid').querySelector('.cell[tabindex="0"]');
  if (old === cells[focusIndex]) return;
  if (old) old.tabIndex = -1;
  cells[focusIndex].tabIndex = 0;
}

function selectSingle(entry, index) {
  selection = new Set([entry.path]);
  anchorIndex = index;
  applySelection();
}

function toggleSelect(entry, index) {
  if (selection.has(entry.path)) selection.delete(entry.path);
  else selection.add(entry.path);
  anchorIndex = index;
  applySelection();
}

function selectRange(fromIndex, toIndex) {
  const [a, b] = fromIndex <= toIndex ? [fromIndex, toIndex] : [toIndex, fromIndex];
  selection = new Set(currentEntries().slice(a, b + 1).map((entry) => entry.path));
  applySelection();
}

// 当前操作的对象：选区 ∩ 现有条目（翻页/删除后选区里的死路径自动不算数）
function selectedEntries() {
  return currentEntries().filter((entry) => selection.has(entry.path));
}

// 只有从选区内起拖才带上其余项，保留搜索结果的显示顺序。
function draggedPaths(entry) {
  return selection.size > 1 && selection.has(entry.path)
    ? selectedEntries().map(item => item.path)
    : [entry.path];
}

// 键盘光标挪到 index：光标、选区（复用 selectSingle 的高亮）、真实焦点三者一次同步（U-2）
function moveCursor(index) {
  const entries = currentEntries();
  if (!entries.length) return;
  const next = Math.max(0, Math.min(entries.length - 1, index));
  focusIndex = next;
  applyRoving();
  selectSingle(entries[next], next);
  const cell = el('grid').children[next];
  if (cell) cell.focus();
}

// 格子按行排布、同一行 offsetTop 相同：数第一行有几个就是列数（↑↓ 一次跳一行，←→ 一格一格走）
function columnCount() {
  const cells = el('grid').children;
  if (cells.length < 2) return 1;
  const top = cells[0].offsetTop;
  let n = 1;
  while (n < cells.length && cells[n].offsetTop === top) n += 1;
  return n;
}

// 扇形第一项靠近 Dock，向上滚动可浏览全部内容。只更新可见弧段。
const stack = el('grid');
const query = el('query');
const layouts = { auto: '自动布局', grid: '四列网格', list: '文件列表', fan: '扇形堆栈' };
let layout = 'auto';
let fan = false;
let searching = false;
let beforeSearch = 0;
let searchCells;
let step = 50;
let rows = 1;

function arrangeArc() {
  if (!fan || !stack.childElementCount) return;
  const offset = Math.max(0, -stack.scrollTop);
  const total = currentEntries().length;
  if (total > rows) {
    const first = Math.max(0, Math.min(total - rows, Math.round(offset / step)));
    const label = `${first + 1}–${first + rows} / ${total}`;
    if (el('count').textContent !== label) el('count').textContent = label;
  }
  const sign = stack.classList.contains('labels-right') ? -1 : 1;
  const start = Math.max(0, Math.floor(offset / step) - 1);
  const cells = reorderDrag?.placeholder ? stack.querySelectorAll(':scope > :not(.dragging-source)') : stack.children;
  const end = Math.min(cells.length, Math.ceil((offset + stack.clientHeight) / step) + 1);
  // 接近屏幕边缘时缩小侧向偏移，避免图标越出窗口。
  const width = Math.min(82, stack.clientWidth * .21);
  for (let i = start; i < end; i++) {
    const cell = cells[i];
    const rise = Math.max(0, (i + .5) * step - offset);
    const turn = Math.min(1, rise / 390);
    cell.style.setProperty('--lean', sign * width * turn * turn + 'px');
    cell.style.setProperty('--tilt', sign * turn * 7 + 'deg');
  }
}

// 自动模式仅在一屏能放下时展开扇形。较大的文件筐按整行分配空间。
function layoutStack() {
  if (!view) return;
  const total = currentEntries().length;
  const size = homeView?.iconSize || 48;
  const icon = Math.min(52, Math.max(28, size * .8));
  // 上下留出 14px 外阴影、9px 标题外距和 18px 网格内距。
  const room = Math.max(60, innerHeight - header.offsetHeight - 42);
  rows = Math.max(1, Math.floor(room / (icon + 9)));
  fan = !searching && (layout === 'fan' || (layout === 'auto' && total > 0 && total <= Math.min(6, rows)));
  const list = searching || layout === 'list';
  document.body.classList.toggle('fan', fan);
  document.body.classList.toggle('list', list);
  el('btnLayout').title = '切换布局 · ' + layouts[layout];
  el('btnLayout').setAttribute('aria-label', el('btnLayout').title);
  el('count').textContent = total ? total + ' 项' : '';
  el('count').style.minWidth = '';
  el('count').title = fan && total > rows ? '向上滚动查看更多' : '文件数量';
  el('results').textContent = total + ' / ' + (view.entries?.length || 0);
  if (!fan) {
    const cols = list ? 1 : layout === 'grid' ? 4 :
      Math.max(4, Math.floor((innerWidth - 36) / Math.max(68, size + 20)));
    const full = Math.max(1, Math.ceil(total / cols));
    const fit = Math.max(1, Math.floor(room / (Math.min(size, room < 144 ? 32 : 42) + 30)));
    const row = list ? 44 : Math.min(size + 36, Math.floor(room / Math.min(fit, full)));
    stack.classList.toggle('overflowing', !list && full > fit);
    stack.style.setProperty('--page-height', fit * row + 'px');
    stack.style.setProperty('--cols', cols);
    stack.style.setProperty('--row-height', row + 'px');
    stack.style.setProperty('--tile-icon', (list ? 30 : Math.min(size, row - 30)) + 'px');
    return;
  }
  const anchor = parseFloat(frame.style.getPropertyValue('--origin-x')) || innerWidth / 2;
  const right = anchor < innerWidth / 2 - 8;
  stack.classList.toggle('labels-right', right);
  if (total > rows) el('count').style.minWidth = (String(total).length * 3 + 3) + 'ch';
  step = Math.min(Math.floor(room / rows), Math.round(icon + 17));
  const stem = right ? Math.max(innerWidth * .35, anchor) : Math.min(innerWidth * .65, anchor);
  stack.style.setProperty('--stem', stem + 'px');
  stack.style.setProperty('--fan-icon', icon + 'px');
  stack.style.setProperty('--step', step + 'px');
  stack.style.setProperty('--stack-height', rows * step + 'px');
  arrangeArc();
}

stack.addEventListener('scroll', arrangeArc);
stack.addEventListener('wheel', () => {
  if (!closingMotion && document.body.classList.contains('popup-moving')) popupMotion.cancel();
}, { passive: true });
window.addEventListener('resize', layoutStack);

// 窗口保留用户设置的高度，短列表上方的透明区让给网页。留 8px 给边缘阴影。
function panelTop() {
  return Math.max(0, Math.floor((fan ? header : panel).getBoundingClientRect().top) - 8);
}
function syncContentTop() {
  if (presentationId === null || closingMotion) return;
  const top = panelTop();
  if (fan) el('grip').style.setProperty('--fan-top', top + 'px');
  api.popupContentTop(presentationId, top);
}
const contentObserver = new ResizeObserver(syncContentTop);
for (const node of [frame, panel, header, stack]) contentObserver.observe(node);

function chooseLayout(mode) {
  popupMotion.cancel();
  layout = mode;
  localStorage.setItem('basket-layout:' + sourceKey, mode);
  stack.scrollTop = 0;
  layoutStack();
  if (focusIndex > 0) stack.children[focusIndex]?.scrollIntoView({ block: 'nearest' });
}

el('btnLayout').addEventListener('click', async event => {
  if (closingMotion || reorderDrag) return;
  const stamp = closeStamp;
  const options = Object.entries(layouts).map(([key, name]) => ({
    key, label: (layout === key ? '✓  ' : '　 ') + name
  }));
  const mode = await window.showContextMenu(options, anchorOf(event.currentTarget));
  if (!Object.hasOwn(layouts, mode) || stamp !== closeStamp || closingMotion) return;
  chooseLayout(mode);
  await keepPopupOpen();
});

function setSearch(active) {
  searching = active;
  document.body.classList.toggle('searching', active);
  query.value = '';
  matches = null;
  searchCells = active ? Array.from(stack.children) : null;
}

function toggleSearch(active) {
  if (!view || closingMotion || reorderDrag || stack.querySelector('.rename-editor')) return;
  if (active !== searching) {
    popupMotion.cancel();
    if (active) beforeSearch = stack.scrollTop;
    if (!active && matches) {
      query.value = '';
      filterEntries();
    }
    setSearch(active);
    layoutStack();
    stack.scrollTop = active ? 0 : beforeSearch;
  }
  if (active) {
    query.focus();
    query.select();
  } else el('btnFind').focus({ preventScroll: true });
}

el('btnFind').addEventListener('click', () => toggleSearch(true));
el('btnReset').addEventListener('click', () => toggleSearch(false));
query.addEventListener('input', () => {
  if (!searching || closingMotion) return;
  filterEntries();
});

// 输入只重排已有节点。保留已经取回的图标和原清单顺序，选择操作只作用于匹配项。
function filterEntries() {
  const terms = query.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  selection.clear();
  anchorIndex = focusIndex = -1;
  const oldFocus = stack.querySelector('[tabindex="0"]');
  if (oldFocus) oldFocus.tabIndex = -1;
  matches = terms.length ? [] : null;
  const visible = document.createDocumentFragment();
  view.entries?.forEach((entry, index) => {
    if (matches) {
      const name = entry.name.toLowerCase();
      if (!terms.every(term => name.includes(term))) return;
      matches.push(entry);
    }
    const cell = searchCells[index];
    cell.dataset.index = matches ? matches.length - 1 : index;
    visible.append(cell);
  });
  stack.replaceChildren(visible);
  stack.scrollTop = 0;
  updateContents();
}

function isDirEntry(entry) {
  return Boolean(entry && entry.isDir);
}

function baseName(target) {
  return String(target).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || target;
}

// 图标取不到时的兜底：既不留空白，也不让浏览器画「破图」标记
const FALLBACK_ICON = (() => {
  const full = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">',
    '<path d="M12 4h16l8 8v32a2 2 0 0 1-2 2H12a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" fill="#8d93a5"/>',
    '<path d="M28 4l8 8h-8z" fill="#c3c8d6"/>',
    '</svg>'
  ].join('');
  return 'data:image/svg+xml;utf8,' + encodeURIComponent(full);
})();

// 文件夹外观（Kimicon 图标包，12 张插画 = 6 造型 × 2 版本，见 src/main/folderskins.js）：
// 主进程按目录分好一款并记进配置，这里只把 id 拼成图片路径。
const FOLDER_SKIN_DIR = '../../assets/folders/';

function folderSkinUrl(id) {
  return /^kimi-[0-9]{2}$/.test(String(id || '')) ? FOLDER_SKIN_DIR + id + '.webp' : '';
}

// 这一格用的是图标包还是系统图标（拖拽影子也要跟着换外观）
function skinOf(entry) {
  return entry && entry.isDir ? folderSkinUrl(entry.folderSkin) : '';
}

// ---------------------------------------------------------------- 渲染

function makeCell(entry, index) {
  const cell = document.createElement('div');
  cell.className = 'cell';
  cell.setAttribute('role', 'option');   // 容器 #grid 是 role="listbox"（U-2）
  cell.tabIndex = -1;                    // 基准值：render 收尾的 applyRoving 把键盘光标那格改成 0
  cell.dataset.path = entry.path;
  cell.dataset.index = String(index);
  cell.title = entry.path;

  const img = document.createElement('img');
  img.draggable = false;   // 图标图片别自己可拖（原生图片拖拽会吃掉换位手势的指针事件）
  const skinUrl = skinOf(entry);
  if (skinUrl) {
    // 文件夹：直接画图标包里的那款（不用再问 shell 要系统图标，也不用异步补取）
    img.src = skinUrl;
  } else {
    img.src = view.previewIcons?.[index] || FALLBACK_ICON;
    // 异步补取：拖入文件的那一拍抽取可能临时失败（主进程已改成失败不缓存），
    // 这里失败/为空就隔 2.5 秒再试，最多两轮，图标总会跟上来
    const fillIcon = (attempt) => {
      if (!cell.isConnected && !searching) return;
      api
        .getIcon(entry.path, ICON_REQUEST_PX)
        .then((dataUrl) => {
          if (!cell.isConnected && !searching) return;
          if (dataUrl) {
            img.src = dataUrl;
            if (img.flight) img.flight.src = dataUrl;
          }
          else if (attempt < 2) setTimeout(() => fillIcon(attempt + 1), 2500);
        })
        .catch(() => {});
    };
    if (!view.previewIcons?.[index]) {
      cell.__loadIcon = fillIcon;
      iconObserver.observe(cell);
    }
  }

  const plate = document.createElement('div');
  plate.className = 'plate';
  plate.append(img);

  const name = document.createElement('div');
  name.className = 'name';
  // 与桌面图标一致：快捷方式不带 .lnk/.url 后缀展示
  name.textContent = entry.name.replace(/\.(lnk|url)$/i, '');

  // 同一批文件往往只有结尾的编号不同，截断时优先保留编号。
  const parts = name.textContent.match(/^(.+?)([(（]?[0-9]{1,4}[章页节份版期次)）]?(?:\.[a-z0-9]{1,5})?)$/i);
  if (parts) {
    const stem = document.createElement('span');
    stem.textContent = parts[1];
    name.replaceChildren(stem, parts[2]);
    name.classList.add('numbered');
  }

  if (entry.pinned) {
    const badge = document.createElement('span');
    badge.className = 'pin-badge'; badge.textContent = '★'; badge.title = '常用文件';
    cell.append(badge);
  }
  cell.append(plate, name);

  // 拖出交给接收应用处理，窗口内支持换位、放入子目录。
  // 格子**不挂** HTML5 draggable：原生拖拽手势会把后续指针事件整个吞掉（真机实测），
  // 换位和"探出弹窗才发起 OS 拖拽"都靠指针事件做。
  cell.addEventListener('pointerdown', (event) => armReorderDrag(event, entry, cell));

  cell.addEventListener('click', (event) => {
    if (suppressClick) {   // 刚拖着放完手的那一下不是点击
      suppressClick = false;
      return;
    }
    const index = Number(cell.dataset.index);
    if (event.ctrlKey || event.metaKey) toggleSelect(entry, index);
    else if (event.shiftKey && anchorIndex >= 0) selectRange(anchorIndex, index);
    else selectSingle(entry, index);
    // 鼠标点哪格，键盘光标跟到哪：Tab / 方向键从这一格接着走（U-2）
    focusIndex = index;
    applyRoving();
  });

  cell.addEventListener('dblclick', () => openEntry(entry));

  cell.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    // 右键没在选区里的格子：先把它变成当前选中（Windows 的习惯），操作作用于整个选区
    if (!selection.has(entry.path)) selectSingle(entry, Number(cell.dataset.index));
    const items = [
      { key: 'open', label: isDirEntry(entry) ? '打开文件夹' : '打开' }
    ];
    // 文件夹格上顺手就能"在里面建一个"：不用先进去再右键空白处
    if (isDirEntry(entry) && entry.exists !== false) {
      items.push({ key: 'newsub', label: '在里面新建文件夹' });
    }
    items.push({ key: 'reveal', label: '在系统资源管理器中显示' });
    if (view.kind === 'basket') {
      items.push(
        { separator: true },
        { key: 'pin', label: entry.pinned ? '取消常用固定' : '固定为常用（排在前面）' },
        { key: 'copy', label: '复制' },
        { key: 'trash', label: '删除（进回收站）' },
        { key: 'moveout', label: '移出到桌面' }
      );
    }
    // 筐视图和目录视图都能改名：前者改的是筐清单条目，后者改的是当前目录里的真文件。
    // 以前只在筐视图给这一项，点进文件夹后里面新建的子文件夹就完全没法改名字。
    items.push({ separator: true }, { key: 'rename', label: '重命名' });
    window.showContextMenu(items, event).then(async (picked) => {
      if (!picked) return;
      if (picked === 'open') {
        if (isDirEntry(entry)) navigate(entry.path, 'forward');
        else api.openPath(entry.path);
      } else if (picked === 'newsub') {
        await keepPopupOpen();   // 菜单关掉后主进程会补挂"失焦就收"：先续住弹窗再动手
        await createFolder(entry.path);
      } else if (picked === 'reveal') {
        api.revealPath(entry.path);
      } else if (picked === 'pin') {
        const stamp = closeStamp;
        const fresh = await api.pinItems(view.basketId, selectedEntries().map(e => e.path), !entry.pinned);
        if (fresh && stamp === closeStamp && !closingMotion) {
          view = homeView = { ...fresh, sourceKey };
          render();
        }
      } else if (picked === 'copy') {
        await copySelection();
      } else if (picked === 'trash') {
        await trashSelection();
      } else if (picked === 'rename') {
        startRename(entry, cell);
      } else if (picked === 'moveout') {
        await moveOutSelection();
      }
    });
  });

  return cell;
}

// 打开一条（双击与回车共用这一条路径，U-2）：文件夹往里走一级（翻页动画），文件交给系统打开
async function openEntry(entry) {
  if (isDirEntry(entry)) {
    navigate(entry.path, 'forward');   // 进下一级：新页从右边推进来
  } else {
    const result = await api.openPath(entry.path);
    if (result && result.ok === false) setStatus('打不开：' + entry.name, true);
  }
}

// 菜单操作需要保持窗口可见。旧内容的请求不能重新显示已收起的窗口。
async function keepPopupOpen() {
  return api.popupPresent(presentationId).catch(() => false);
}

let statusHoldUntil = 0;   // 改名提示保留几秒，避免被轮询刷新冲掉
function setStatus(text, isError = false) {
  if (!text && Date.now() < statusHoldUntil) return;
  el('status').textContent = text || '';
  el('status').className = 'popup-status' + (isError ? ' error' : '');
}

// 加进来的回执：说清楚文件去哪了（搬进筐目录 / 因为 Dock 也在用而只复制了一份 / 没能搬进去）
function addStatus(result) {
  const moved = Number(result.moved) || 0;
  const copied = Number(result.copied) || 0;
  const bad = (result.failed || []).length;
  const how = moved ? '（已移进筐的文件夹）' : copied ? '（Dock 也在用，复制了一份）' : '';
  if (!result.added && !bad) return '没有新增（已在这个筐里的会跳过）';
  let text = '已加入 ' + result.added + ' 项' + how + '，筐里共 ' + result.total + ' 项';
  if (bad) text += '；' + bad + ' 项没能移进去（原文件留在原处）';
  return text;
}

// ------------------------------------------------- 选中项的操作（真文件）
//
// 右键菜单与 Ctrl+C / Ctrl+V / Delete / F2 都走这里。操作对象是"选区 ∩ 现有条目"，
// 所以翻页、自动清理之后选区里残留的死路径不会误伤。

function opTargets() {
  if (!view || view.kind !== 'basket') return [];
  const list = selectedEntries();
  if (!list.length) setStatus('先选中要操作的条目', true);
  return list;
}

async function copySelection() {
  const list = opTargets();
  if (!list.length) return;
  const result = await api.copyToClipboard(list.map((entry) => entry.path));
  if (result.ok) setStatus('已复制 ' + list.length + ' 项（去资源管理器 Ctrl+V 可粘贴出来）');
  else setStatus('复制失败：' + result.error, true);
}

async function pasteClipboard() {
  if (!view || view.kind !== 'basket') return;
  setStatus('粘贴中…');
  const result = await api.pasteFromClipboard(view.basketId);
  await reloadHome();
  if (result && result.error) {
    setStatus('粘贴失败：' + result.error, true);
    return;
  }
  if (!result || !result.added) {
    setStatus('剪贴板里没有可粘贴的文件', true);
    return;
  }
  const how = result.moved ? '（剪切来的已移入）' : '（复制了一份）';
  setStatus('已粘贴 ' + result.added + ' 项' + how + '，筐里共 ' + result.total + ' 项');
}

async function trashSelection() {
  const list = opTargets();
  if (!list.length) return;
  const names = list.map((entry) => entry.name);
  const result = await api.trashItems(view.basketId, list.map((entry) => entry.path));
  await reloadHome();
  if (result.failed && result.failed.length) {
    setStatus('有 ' + result.failed.length + ' 项没能删：' + result.failed[0].reason, true);
    return;
  }
  setStatus('已删除（进回收站，可恢复）：' + names.slice(0, 3).join('、') + (names.length > 3 ? ' 等' : ''));
}

async function moveOutSelection() {
  const list = opTargets();
  if (!list.length) return;
  const result = await api.moveOutItems(view.basketId, list.map((entry) => entry.path));
  await reloadHome();
  const ok = (result.results || []).filter((r) => r.ok);
  const bad = (result.results || []).filter((r) => !r.ok);
  if (!ok.length) {
    setStatus('没能移出：' + ((bad[0] && bad[0].error) || '未知原因'), true);
    return;
  }
  setStatus('已移出到桌面 ' + ok.length + ' 项' + (bad.length ? '；' + bad.length + ' 项失败' : '') + '，筐里共 ' + result.total + ' 项');
}

// 行内改名：把格子上的名字换成输入框，Enter 提交、Esc 取消（改的是磁盘上的真名字）。
// 右键菜单关掉后主进程会恢复失焦检测，改名期间需要让它跳过当前窗口，
// 输入框随之被判"放弃"，格子又画回「新建文件夹」——所以动手前先把弹窗钉住、露面、聚焦。
async function startRename(entry, cell) {
  if (api.popupRenameState) await api.popupRenameState(true).catch(() => false);
  if (api.popupPresent) await keepPopupOpen();
  // **先把弹窗拿到前台，再挂输入框**：右键菜单是另一个小窗口，菜单关掉后焦点还在它身上；
  // 顺序反过来（先挂输入框再去抢焦点）时，"窗口刚拿到焦点"这一下会让刚挂上的输入框瞬间失焦。
  if (api.popupFocus) await api.popupFocus().catch(() => false);
  // 菜单开着的那几秒、加上上面这几个 await，视图可能已经重画过：原格子早就脱节了，
  // 把输入框挂上去用户根本看不见。按路径重新找一次，找不到就刷一遍再找。
  const findCell = () =>
    [...el('grid').children].find((node) => node.dataset && node.dataset.path === entry.path) || null;
  let target = findCell() || (cell && cell.isConnected ? cell : null);
  if (!target) {
    await refreshView();
    target = findCell();
  }
  if (!target || !target.isConnected || target.querySelector('input')) {
    if (api.popupRenameState) api.popupRenameState(false);
    return;
  }
  attachRenameEditor(entry, target);
}

const RENAME_GRACE_MS = 500;   // 刚打开这几百毫秒里的失焦不算"放弃"（窗口正在做前后台切换）

function attachRenameEditor(entry, cell) {
  const nameEl = cell.querySelector('.name');
  if (!nameEl || cell.querySelector('input')) return;
  const editor = document.createElement('input');
  editor.value = entry.name;
  editor.className = 'rename-editor';
  editor.setAttribute('spellcheck', 'false');
  nameEl.replaceWith(editor);
  const openedAt = Date.now();
  let settled = false;
  const release = () => { if (api.popupRenameState) api.popupRenameState(false); };
  const finish = async (commit) => {
    if (settled) return;
    settled = true;
    const value = editor.value.trim();
    try {
      if (commit && value && value !== entry.name) {
        const result = await api.renameItem(view.basketId, entry.path, value);
        // 成败都刷新当前这一层：目录视图没有筐清单，reloadHome() 不会重列目录，
        // 以前在文件夹里改完名，磁盘改了但画面还画着旧名字（"又变回新建文件夹"）。
        await refreshView();
        if (result && result.ok) {
          setStatus('已改名为 ' + baseName(result.path));
          return;
        }
        // 失败原因要在状态行留久一点（比如"已经有同名的了"），别被 2 秒轮询立刻冲掉
        setStatus('改名失败：' + ((result && result.error) || '未知原因'), true);
        statusHoldUntil = Date.now() + 6000;
        return;
      }
      await refreshView();   // 取消：把格子画回去
    } finally {
      release();
    }
  };
  editor.addEventListener('keydown', (event) => {
    // 输入框里的事件不再往下传（全局快捷键不该在改名时触发）
    event.stopPropagation();
    // 中文输入法组词期间 Enter 是"确认候选"，不是"提交改名"
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') finish(true);
    else if (event.key === 'Escape') finish(false);
  });
  editor.addEventListener('blur', () => {
    if (settled) return;
    // 刚打开这一下：窗口正在前后台切换，不是用户放弃——把焦点抢回来，别把改名判死
    if (Date.now() - openedAt < RENAME_GRACE_MS) {
      editor.focus();
      return;
    }
    const value = editor.value.trim();
    // 打了新名字点了别处：按资源管理器习惯算"确认"，不再当成放弃把名字画回去。
    // 名字没动就**不做任何判定**：输入框留着，用户回来还能接着打；只有 Enter / Esc
    // 才结束。以前这里一律 finish(false)，窗口焦点一飘就把刚打开的输入框拆了。
    if (value && value !== entry.name) finish(true);
  });
  editor.focus();
  editor.select();
}

// 弹窗开着时，资源管理器那边删掉/改名/加进来的，2 秒内跟上：取一次筐视图，变了就重画。
// 主进程取视图时会顺手清掉"文件已不在"的登记。只在筐首页且窗口可见时轮询。
let refreshPending = false;
setInterval(async () => {
  if (closingMotion || refreshPending) return;
  if (!view || view.kind !== 'basket' || view !== homeView) return;
  if (document.querySelector('input.rename-editor')) return;   // 正在改名，别打断
  if (reorderDrag) return;                                     // 正在拖动换位，别把拖着的格子换掉
  if (document.visibilityState !== 'visible') return;          // 窗口藏着就不白问
  refreshPending = true;
  try {
    const asked = view;                    // 记下这次问的是哪一版视图
    const fresh = await api.basketGet(asked.basketId);
    // 期间弹窗收起或换了内容：
    // 这一拍的结果作废，别再拿它去比对/重画
    if (closingMotion || view !== asked || !fresh || reorderDrag || stack.querySelector('.rename-editor')) return;
    // 只合并刷新字段，保留当前弹窗身份，旧预览不能套到新顺序上。
    const next = { ...asked, name: fresh.name, entries: fresh.entries, previewIcons: null };
    if (!samePage(asked, next)) {
      view = homeView = next;
      render();
    }
  } catch (_) {
    /* 取不到就这一拍不刷 */
  } finally {
    refreshPending = false;
  }
}, 2000);

// 翻目录的方向：给网格加一次性动画类，动画放完自动摘掉（避免下次布局也吃这个动画）
function playNav(direction) {
  const grid = el('grid');
  grid.classList.remove('nav-forward', 'nav-backward');
  void grid.offsetWidth;   // 强制重排，让同名 class 再挂上也能重播动画
  grid.classList.add(direction === 'back' ? 'nav-backward' : 'nav-forward');
  const done = () => {
    grid.classList.remove('nav-forward', 'nav-backward');
    grid.removeEventListener('animationend', done);
  };
  grid.addEventListener('animationend', done);
}

function render(navDirection) {
  popupMotion.cancel();
  const title = view.kind === 'basket' ? view.name : (view.name || baseName(view.path || ''));
  el('title').textContent = title;
  document.title = 'DeskBasket · ' + title;

  const grid = el('grid');
  grid.classList.remove('nav-forward', 'nav-backward');
  iconObserver.disconnect();
  if (navDirection) {
    setSearch(false);
    selection.clear();
    anchorIndex = focusIndex = -1;
  }
  const cells = document.createDocumentFragment();
  view.entries?.forEach((entry, index) => cells.append(makeCell(entry, index)));
  grid.replaceChildren(cells);
  if (navDirection) grid.scrollTop = 0;

  if (navDirection) playNav(navDirection);

  document.body.classList.toggle('directory', view.kind === 'dir');
  const hasHome = homeView && view !== homeView;
  el('btnHome').style.display = hasHome ? '' : 'none';
  el('btnHome').title = hasHome ? '回到「' + homeView.name + '」' : '回到文件夹';
  el('btnUp').disabled = !(view.kind === 'dir' && view.parent);
  el('btnUp').style.display = view.kind === 'dir' ? '' : 'none';
  // 「＋」两个视图都给：筐视图是加东西的菜单，dir 视图里就是"在这里新建文件夹/刷新"
  el('btnAdd').style.display = '';
  el('btnAdd').title = view.kind === 'basket'
    ? '添加文件 / 添加文件夹 / 新建文件夹（也可以直接把文件拖进窗口，或拖到 Dock 的文件夹图标上）'
    : '在这里新建文件夹（也可以把文件直接拖进这个窗口）';

  if (searching) {
    searchCells = Array.from(grid.children);
    filterEntries();
  } else updateContents();
}

function updateContents() {
  const entries = currentEntries();
  layoutStack();
  if (view.error) {
    setStatus(view.error, true);
    el('emptyTip').style.display = 'none';
    return;
  }
  el('emptyTip').style.display = entries.length ? 'none' : '';
  el('emptyTip').textContent = matches ? '没有匹配的文件或文件夹' :
    view.kind === 'basket'
      ? '拖入文件，或点「＋」添加\n文件会移入此筐，原位置不保留'
      : '拖入文件，或点「＋」新建文件夹';
  // 条目数是标题旁的灰字（启动器风格）；脚栏只报消息（复制/删除/出错…），不占常驻文案
  setStatus('');
  applySelection();
  applyRoving();   // 格子刚重建完：把 roving tabindex 重新落到键盘光标那一格上（U-2）
}

// ---------------------------------------------------------------- 导航

let navigationId = 0;
async function navigate(target, direction) {
  const request = ++navigationId;
  const stamp = closeStamp;
  const next = await api.popupNavigate(target);
  if (!next || request !== navigationId || stamp !== closeStamp || closingMotion) return;
  view = next;
  render(direction === 'back' ? 'back' : 'forward');
}

async function reloadHome() {
  // 筐内容被移除后刷新当前视图
  if (!view) return;
  if (view.kind === 'basket') {
    const stamp = closeStamp;
    const fresh = await api.popupRefresh(presentationId);
    if (stamp !== closeStamp) return;
    if (fresh) {
      homeView = fresh;
      view = fresh;
    }
  }
  render();
}

// 原地刷新当前这一层（不播翻页动画）：dir 视图没有"筐清单"可问，得重新列一次目录。
// 新建文件夹 / 往里面放完文件之后都走这里。
async function refreshView() {
  if (!view) return;
  if (view.kind === 'basket') {
    await reloadHome();
    return;
  }
  const asked = view;
  const next = await api.popupNavigate(asked.path);
  if (view !== asked || closingMotion) return;
  if (next) view = next;
  render();
}

el('btnUp').addEventListener('click', () => {
  if (view.kind === 'dir' && view.parent) navigate(view.parent, 'back');   // 回上一级：从左边推
});
el('btnHome').addEventListener('click', () => {
  if (homeView) {
    navigationId++;
    const leaving = view !== homeView;
    view = homeView;
    render(leaving ? 'back' : undefined);
  }
});
// 「＋」：往这个筐里添加文件 / 添加文件夹 / 新建文件夹（4.0 起是一个小菜单）。
// 以前只有"添加文件"一个入口，想有子文件夹就只能先去桌面建好再拖进来——那一步多余。
function anchorOf(node) {
  const rect = node.getBoundingClientRect();
  return { clientX: Math.round(rect.right - 2), clientY: Math.round(rect.bottom + 2) };
}

async function addPickedBasket(mode) {
  if (!view || view.kind !== 'basket') return;
  const result = await api.pickBasketFiles(view.basketId, mode);
  if (!result) return;
  // 文件对话框里点了「取消」（主进程返回 canceled:true，形状其余不变）：没东西要刷，提一句就行（C-2）。
  // 主进程还没带上 canceled 时这个分支自然不触发，落到下面的「没有新增」，属正常降级。
  if (result.canceled) {
    setStatus('已取消添加');
    return;
  }
  if (!result.added && !(result.failed || []).length) {
    setStatus('没有新增（已在这个筐里的会跳过）');
    return;
  }
  await reloadHome();
  setStatus(addStatus(result));
}

// 新建文件夹：筐视图 → 建在筐目录里并登记成筐的条目；dir 视图 → 建在当前目录里；
// 传了 into（右键某个文件夹格「在里面新建文件夹」）就建在那个文件夹里。
// 建完就刷视图，然后**在状态行报一句**（render 会把状态清空，所以顺序不能反）。
async function createFolder(into) {
  if (!view) return null;
  const target = typeof into === 'string' ? into : '';
  const payload = target
    ? { kind: 'dir', path: target }
    : view.kind === 'basket'
      ? { kind: 'basket', basketId: view.basketId }
      : { kind: 'dir', path: view.path };
  const result = await api.popupCreateFolder(payload);
  if (!result || !result.ok) {
    setStatus('新建文件夹失败：' + ((result && result.error) || '未知原因'), true);
    return null;
  }
  await refreshView();
  setStatus('已新建文件夹「' + result.name + '」');
  return result;
}

el('btnAdd').addEventListener('click', async (event) => {
  if (!view) return;
  // 筐视图：加文件 / 加文件夹 / 新建；dir 视图：只在当前这一层建新的（加文件在这里没有落点概念）
  const items = view.kind === 'basket'
    ? [
        { key: 'files', label: '添加文件…' },
        { key: 'dirs', label: '添加文件夹…' },
        { separator: true },
        { key: 'newfolder', label: '新建文件夹' }
      ]
    : [
        { key: 'newfolder', label: '在这里新建文件夹' },
        { key: 'refresh', label: '刷新' }
      ];
  const picked = await window.showContextMenu(items, anchorOf(event.currentTarget));
  if (!picked) return;
  // 菜单是另一个小窗，关掉之后主进程会补挂"失焦就收"——对话框/新建都要几百毫秒，
  // 先把弹窗续住，别让它在事情做完之前被收走
  await keepPopupOpen();
  if (picked === 'files') await addPickedBasket('files');
  else if (picked === 'dirs') await addPickedBasket('dirs');
  else if (picked === 'newfolder') await createFolder();
  else if (picked === 'refresh') await refreshView();
});
function startClosing() {
  return closingMotion ??= popupMotion.close(motionEnabled());
}

function requestClose() {
  if (presentationId === null || closingMotion) return;
  startClosing();
  // 先给出视觉反馈，再把关闭请求交给主进程。主进程回执复用同一段退场。
  void api.popupClose(presentationId).catch(() => false);
}

el('btnClose').addEventListener('click', requestClose);
document.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    toggleSearch(true);
    return;
  }
  if (event.key === 'Escape') {
    if (searching) toggleSearch(false);
    else requestClose();
    return;
  }
  if (closingMotion) return;
  // 正在改名时事件不往下走（startRename 里已经 stopPropagation，这里是双保险）
  if (event.target === query) {
    if (event.key === 'Enter' && currentEntries().length) openEntry(currentEntries()[0]);
    if (event.key === 'ArrowDown') moveCursor(0);
    return;
  }
  if (event.target && event.target.tagName === 'INPUT') return;
  if (searching && event.key === 'ArrowUp' && focusIndex === 0) {
    event.preventDefault();
    query.focus();
    return;
  }

  // 方向键 / Home / End 移动选区、Enter 打开（listbox 的键盘语义，U-2）。
  // 放在「只认筐视图」的早退之前：文件夹视图同样要能键盘走进子目录。
  if (
    event.key === 'ArrowLeft' || event.key === 'ArrowRight' ||
    event.key === 'ArrowUp' || event.key === 'ArrowDown' ||
    event.key === 'Home' || event.key === 'End'
  ) {
    const entries = currentEntries();
    if (!entries.length) return;
    event.preventDefault();
    const cols = fan ? -1 : columnCount();          // ↑↓ 一次跳一行，←→ 一格一格走
    const cursor = focusIndex < 0 ? 0 : focusIndex;
    let next = cursor;
    if (event.key === 'ArrowLeft') next = cursor - 1;
    else if (event.key === 'ArrowRight') next = cursor + 1;
    else if (event.key === 'ArrowUp') next = cursor - cols;
    else if (event.key === 'ArrowDown') next = cursor + cols;
    else if (event.key === 'Home') next = 0;
    else next = entries.length - 1;      // End
    moveCursor(next);                    // 越界在 moveCursor 里统一钳到 [0, len-1]
    return;
  }
  if (event.key === ' ' || event.code === 'Space') {
    // QuickLook（1.4.0）：空格预览键盘光标那格（多选时唯一选中项优先）。
    // 头部按钮上的空格是原生激活，别抢；预览窗自己再按空格/Esc 收掉。
    if (event.target && event.target.tagName === 'BUTTON') return;
    const entries = currentEntries();
    if (!entries.length) return;
    const picked = selectedEntries();
    const target = picked.length === 1 ? picked[0] : entries[focusIndex < 0 ? 0 : focusIndex];
    if (!target) return;
    event.preventDefault();
    api.previewOpen({ path: target.path });
    return;
  }
  if (event.key === 'Enter') {
    // 焦点停在头部按钮上时交给按钮自己原生激活，别再叠一次「打开」
    if (event.target && event.target.tagName === 'BUTTON') return;
    const entries = currentEntries();
    if (!entries.length) return;
    event.preventDefault();
    // 单选开选中那个；多选（或还没选）开键盘光标停着的那格——都是双击走的那条路径
    const picked = selectedEntries();
    const target = picked.length === 1 ? picked[0] : entries[focusIndex < 0 ? 0 : focusIndex];
    if (target) openEntry(target);
    return;
  }

  // F2 两个视图都给：目录视图里的条目同样能改名（与右键菜单一致）
  if (event.key === 'F2') {
    event.preventDefault();
    const list = selectedEntries();
    if (list.length !== 1) {
      setStatus('先选中一个要改名的条目', true);
      return;
    }
    const index = currentEntries().findIndex((entry) => entry.path === list[0].path);
    const cell = el('grid').children[index];
    if (cell) startRename(list[0], cell);
    return;
  }

  if (!view) return;
  const mod = event.ctrlKey || event.metaKey;
  if (mod && event.key.toLowerCase() === 'a') {
    event.preventDefault();
    selection = new Set(currentEntries().map(entry => entry.path));
    applySelection();
    return;
  }
  if (view.kind !== 'basket') return;
  if (mod && (event.key === 'c' || event.key === 'C')) {
    event.preventDefault();
    copySelection();
  } else if (mod && (event.key === 'v' || event.key === 'V')) {
    event.preventDefault();
    pasteClipboard();
  } else if (event.key === 'Delete') {
    event.preventDefault();
    trashSelection();
  }
});

// ------------------------------------------------- 弹窗内拖动换位（3.9.0；3.9.1 动画翻新）
//
// 指针手势：按住格子挪过阈值——原格让位成一个虚线空位、「拎起来」的影子（图标＋名字）
// 从原格弹起跟着鼠标走，空位实时滑到插入点、其余格子 FLIP 补间平移；松手就把该条目
// 重排到落点（走 basket:reorder，只改 basket.items 的登记顺序——显示顺序就是清单顺序，
// 磁盘不动），影子飞进新格子、格子回弹落定。
// 手势中途把指针拖出弹窗 = 老语义「拖出去复制一份」：在探出边框那一刻把 OS 拖拽
// （basket:item-drag → startDrag）从当前位置接手过去，弹窗内的换位就地作废。
// 不借 OS 拖拽做弹窗内换位的原因：startDrag 的回环（拖回自己的窗口）实测不给页面
// dragover/drop 事件（拖拽影子和 tooltip 都正常，页面却全程蒙在鼓里），指针事件才是稳的。
// 格子也不能挂 HTML5 draggable：原生拖拽手势会把后续指针事件整个吞掉（真机实测）。

const REORDER_START_PX = 6;   // 挪过这个距离才算"在拖"：单击选中的手感不受影响

let dragGhost = null;      // 跟着鼠标走的影子（整个手势期间存在，松手飞进落点后移除）
let ghostRaf = 0;          // 影子跟手滑动的 rAF
const ghostPos = { x: 0, y: 0 };     // 影子当前渲染位置（每帧向目标滑一段，跟手又不生硬）
const ghostTarget = { x: 0, y: 0 };  // 影子要去的位置（=光标）

// 减弱动画（#7）与系统「减少动效」：拖拽的全部动效（影子、滑位、落定）一起关
function motionEnabled() {
  return !document.body.classList.contains('reduce-motion') && !reducedMotion.matches;
}

// FLIP：记录 mutate 前每格的位置，mutate 后把挪了位的格子用一小段平移补间回原样。
// 隐身的原格（display:none）rect 全零、记进表也会被跳过。
function flipCells(grid, mutate) {
  const before = new Map();
  for (const node of grid.children) {
    if (node.nodeType !== 1) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width || rect.height) before.set(node, rect);
  }
  mutate();
  arrangeArc();
  if (!motionEnabled()) return;
  for (const [node, rect0] of before) {
    if (!node.isConnected) continue;
    const rect1 = node.getBoundingClientRect();
    const dx = rect0.left - rect1.left;
    const dy = rect0.top - rect1.top;
    if (dx || dy) {
      node.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }],
        { duration: 170, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)' }
      );
    }
  }
}

// 抓起（挪过阈值那一刻）：原格隐身让位、虚线空位落在原位、「拎起来」的影子从原格弹起。
// 目录视图没有换位这回事，所以不插空位——原格只淡淡"拎走"，影子照样跟着手。
function liftCell(drag, event) {
  const grid = el('grid');
  const cellRect = drag.cell.getBoundingClientRect();
  // 少量文件时面板上方有大片透明区，拖到那里的网页也应交给系统接管。
  drag.top = panelTop();
  if (drag.canReorder) {
    const placeholder = document.createElement('div');
    placeholder.className = 'drag-placeholder';
    placeholder.style.height = `${drag.cell.offsetHeight}px`;
    drag.placeholder = placeholder;
    drag.at = [...grid.children].indexOf(drag.cell);          // 空位先落在原位（其余格子的下标）
    grid.insertBefore(placeholder, drag.cell);
  }
  drag.cell.classList.add(drag.canReorder ? 'dragging-source' : 'dragging-copy');               // 与上一步同一次布局：格子数不增不减

  const img = drag.cell.querySelector('img');
  const nameEl = drag.cell.querySelector('.name');
  const ghost = document.createElement('div');
  ghost.className = 'drag-ghost';
  drag.paths = draggedPaths(drag.entry);
  if (drag.paths.length > 1) ghost.dataset.count = drag.paths.length;
  ghost.style.width = cellRect.width + 'px';   // 跟随弹性列宽，别固定 94
  const card = document.createElement('div');
  card.className = 'drag-ghost-card';
  const ghostImg = document.createElement('img');
  ghostImg.draggable = false;
  if (img) ghostImg.src = img.src;
  const ghostPlate = document.createElement('div');
  ghostPlate.className = 'plate';
  ghostPlate.append(ghostImg);
  const ghostName = document.createElement('div');
  ghostName.className = 'name';
  ghostName.textContent = nameEl ? nameEl.textContent : drag.entry.name.replace(/\.(lnk|url)$/i, '');
  card.append(ghostPlate, ghostName);
  ghost.append(card);
  document.body.append(ghost);
  // 影子上的"手握位置"：夹在格子矩形中带，别在边角上
  drag.ghostDX = fan ? 24 : Math.min(Math.max(event.clientX - cellRect.left, 14), Math.max(cellRect.width / 2, 14));
  drag.ghostDY = Math.min(Math.max(event.clientY - cellRect.top, 14), Math.max(cellRect.height / 2, 14));
  drag.ghostW = ghost.offsetWidth;
  drag.ghostH = ghost.offsetHeight;
  ghostPos.x = fan ? drag.startX : cellRect.left + drag.ghostDX;   // 影子先贴在原格上，随后被"拎"到手里
  ghostPos.y = cellRect.top + drag.ghostDY;
  ghostTarget.x = event.clientX;
  ghostTarget.y = event.clientY;
  drag.placeGhost = () => {
    // 影子贴着光标，但夹在弹窗客户区里，贴边时别被窗口裁掉半截
    const x = Math.min(Math.max(ghostPos.x - drag.ghostDX, 2), Math.max(window.innerWidth - drag.ghostW - 2, 2));
    const y = Math.min(Math.max(ghostPos.y - drag.ghostDY, 2), Math.max(window.innerHeight - drag.ghostH - 2, 2));
    ghost.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  };
  dragGhost = ghost;
  drag.placeGhost();
  if (motionEnabled()) {
    const step = () => {
      if (!dragGhost) { ghostRaf = 0; return; }
      ghostPos.x += (ghostTarget.x - ghostPos.x) * 0.42;   // 每帧向光标滑 42%：跟手又有一点惯性
      ghostPos.y += (ghostTarget.y - ghostPos.y) * 0.42;
      drag.placeGhost();
      ghostRaf = requestAnimationFrame(step);
    };
    ghostRaf = requestAnimationFrame(step);
  }
}

// 影子退场：targetRect 给了就飞进那个矩形里缩小淡出（落位回填），没给就原地淡出
function retireGhost(targetRect) {
  const ghost = dragGhost;
  if (!ghost) return;
  dragGhost = null;
  if (ghostRaf) {
    cancelAnimationFrame(ghostRaf);
    ghostRaf = 0;
  }
  if (!motionEnabled() || !targetRect) {
    ghost.remove();
    return;
  }
  const from = ghost.style.transform || 'translate3d(0px, 0px, 0px)';
  const toX = targetRect.left + targetRect.width / 2 - ghost.offsetWidth / 2;
  const toY = targetRect.top + targetRect.height / 2 - ghost.offsetHeight / 2;
  const flight = ghost.animate(
    [
      { transform: from, opacity: 1 },
      { transform: `translate3d(${toX}px, ${toY}px, 0) scale(0.88)`, opacity: 0.25 }
    ],
    { duration: 170, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)', fill: 'forwards' }
  );
  flight.onfinish = () => ghost.remove();
  setTimeout(() => {
    if (ghost.isConnected) ghost.remove();   // 兜底：动画回执等不到也别留尸体
  }, 420);
}

function clearReorderDrag() {
  const drag = reorderDrag;
  if (drag) {
    try {
      drag.cell.releasePointerCapture(drag.pointerId);
    } catch (_) {
      /* 指针早释放了/格子已重建 */
    }
    setDragInto(drag, null);   // 悬着的文件夹格摘掉高亮
  }
  reorderDrag = null;
  if (drag && drag.placeholder && drag.placeholder.isConnected) {
    // 取消/交棒：占位框滑回原位、原格现身，格子们温柔归位
    flipCells(el('grid'), () => {
      drag.placeholder.remove();
      drag.cell.classList.remove('dragging-source', 'dragging-copy');
    });
  }
  if (drag) drag.cell.classList.remove('dragging-source', 'dragging-copy');
  retireGhost();
}

// 按下（左键、不带 Ctrl/Shift）：登记一场可能的换位手势，指针捕获到这格上，
// 之后就算指针滑出格子/窗口，move/up 也照样送到这里。
// 两个视图都挂：筐视图能换位也能放进子文件夹；目录视图只能放进子文件夹（目录里
// 没有"摆放顺序"这回事，重排的是筐的清单）。
function armReorderDrag(event, entry, cell) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (!view || view.error) return;
  clearReorderDrag();
  reorderDrag = {
    entry,
    cell,
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    canReorder: view.kind === 'basket' && !matches,   // 目录视图：拎起来只为了"放进某个文件夹"
    active: false,     // 过了位移阈值、真在拖
    handedOff: false,  // 已交给 OS 拖拽（拖出弹窗）
    placeholder: null,
    at: -1,            // 空位此刻在「其余格子」里的下标
    slot: -1,          // 折算回「含被拖项的全清单」的落点（发 basket:reorder 用）
    from: -1,          // 被拖项在清单里的原位
    into: null,        // 指针正悬着的文件夹格（松手就放进它）
    intoNode: null,
    ghostDX: 0,
    ghostDY: 0,
    ghostW: 0,
    ghostH: 0,
    placeGhost: null
  };
  try {
    cell.setPointerCapture(event.pointerId);
  } catch (_) {
    /* 拿不到捕获就只在格子上拖，出了格子松手算取消 */
  }
}

// 指针下面那一格是不是文件夹（能当"放进去"的落点）。
// 不能用 event.target：指针被捕获到按下的那格之后，move 的 target 永远是它；指针实际
// 飘到谁头上得问 elementFromPoint（影子和虚线空位都是 pointer-events:none，不挡路）。
function folderUnderPointer(event, drag) {
  const hit = document.elementFromPoint(event.clientX, event.clientY);
  const node = hit && hit.closest ? hit.closest('.cell') : null;
  if (!node || node === drag.cell || !node.dataset || !node.dataset.path) return null;
  const entry = currentEntries().find((item) => item.path === node.dataset.path);
  if (!entry || !isDirEntry(entry) || entry.exists === false) return null;
  // 目标是它自己、或它自己里面的目录 = 原地打转：连高亮都不给（主进程也会拒）
  if (isUnder(entry.path, drag.entry.path)) return null;
  return { node, entry };
}

// child 是不是 parent 本身或它的后代（Windows 路径，大小写不敏感，尾分隔符先抹掉）
function isUnder(child, parent) {
  const a = String(child || '').replace(/[\\/]+$/, '').toLowerCase();
  const b = String(parent || '').replace(/[\\/]+$/, '').toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  return a.startsWith(b + (b.includes('\\') ? '\\' : '/'));
}

// 悬停目标换人：旧格摘高亮、新格戴上；同时把"换位"的两个视觉（虚线空位、影子）压暗，
// 让人一眼看出"这一下不是挪位置，是往里放"
function setDragInto(drag, folder) {
  const node = folder ? folder.node : null;
  if (drag && node === drag.intoNode) return;
  if (drag && drag.intoNode) drag.intoNode.classList.remove('drop-into');
  if (node) node.classList.add('drop-into');
  if (drag) {
    drag.intoNode = node;
    drag.into = folder || null;
    if (drag.placeholder) drag.placeholder.classList.toggle('muted', Boolean(node));
  }
  if (dragGhost) dragGhost.classList.toggle('into-folder', Boolean(node));
}

// 拖到网格上下边缘附近自动滚（条目多到出了滚动条才用得上）；move 帧率触发，步子给小
function autoScrollGrid(grid, rect, event) {
  const edge = 28;
  if (event.clientY < rect.top + edge) grid.scrollTop -= 9;
  else if (event.clientY > rect.bottom - edge) grid.scrollTop += 9;
}

function reorderDragMove(event) {
  const drag = reorderDrag;
  if (!drag || drag.handedOff) return;
  if (!drag.active) {
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < REORDER_START_PX) return;
    drag.active = true;
    drag.from = currentEntries().findIndex((item) => item.path === drag.entry.path);
    liftCell(drag, event);
  }
  ghostTarget.x = event.clientX;
  ghostTarget.y = event.clientY;
  if (!motionEnabled() && drag.placeGhost) drag.placeGhost();   // 无动画：影子钉在光标上
  // 越过可见面板即交给系统拖拽，不必继续拖到原生窗口边缘。
  if (
    event.clientX < 0 || event.clientY < drag.top ||
    event.clientX >= innerWidth || event.clientY >= innerHeight
  ) {
    drag.handedOff = true;
    clearReorderDrag();          // 占位框归位、影子退场（OS 拖拽自己的影子马上顶上）
    api.startItemDrag(drag.paths, presentationId);
    return;
  }
  const grid = el('grid');
  const rect = grid.getBoundingClientRect();
  // 悬在文件夹格上：这一手势改成"放进这一层"——整格高亮、空位淡掉，不再算插入位。
  // （放在出窗判断之后：指针已经出了窗口时 elementFromPoint 也取不到格子，自然走拖出。）
  const folder = folderUnderPointer(event, drag);
  setDragInto(drag, folder);
  if (folder) {
    drag.slot = -1;   // 上一次悬停算出的落点作废，别在松手时被当成换位
    autoScrollGrid(grid, rect, event);
    return;
  }
  if (!drag.canReorder) return;   // 目录视图：没悬在文件夹格上就什么都不动，松手即取消
  // 插入位 = 指针在「其余格子」行主序里的位置 at：逐格问「这格是不是已经被指针越过了」
  // ——整格在指针上方、或同行但越过了它的中线；全部越过（网格底部留白）就是追加到末尾。
  // 同行必须看左右半边：只看竖直中线的话，同一行里中线以上的横向拖动永远算出 0。
  // 发给主进程的落点折算回「含被拖项的全清单」：at 在原位之前照传，之后 +1 补回自己那格。
  const inside =
    event.clientX >= rect.left && event.clientX <= rect.right &&
    event.clientY >= rect.top && event.clientY <= rect.bottom;
  const others = [...grid.children].filter((node) => node !== drag.cell && node !== drag.placeholder);
  let at = others.length;
  if (inside) {
    for (let i = 0; i < others.length; i += 1) {
      const box = others[i].getBoundingClientRect();
      const passed = fan ? event.clientY < box.top + box.height / 2 :
        event.clientY > box.bottom ||
        (event.clientY >= box.top && event.clientX > box.left + box.width / 2);
      if (!passed) { at = i; break; }
    }
  } else if (fan ? event.clientY > rect.bottom : event.clientY < rect.top) {
    at = 0;
  }
  if (at !== drag.at) {
    drag.at = at;
    // 空位滑到新插入点，其余格子 FLIP 平移让位
    flipCells(grid, () => {
      if (at >= others.length) grid.append(drag.placeholder);
      else grid.insertBefore(drag.placeholder, others[at]);
    });
  }
  drag.slot = at < drag.from ? at : at + 1;
  autoScrollGrid(grid, rect, event);
}

async function reorderDragEnd(event) {
  const drag = reorderDrag;
  if (!drag) return;
  const { cell, entry, active, handedOff, slot, into } = drag;
  try {
    cell.releasePointerCapture(drag.pointerId);
  } catch (_) {
    /* 指针早释放了 */
  }
  reorderDrag = null;   // 先摘手势状态：await 期间轮询/重画别再当成"拖拽中"
  setDragInto(drag, null);   // 文件夹格的高亮先摘掉（松手了就不再"要放进去"）
  // 把"拎着"的视觉收干净：虚线空位滑回原位、原格现身；目录视图没有空位，只让原格现身
  const settle = () => {
    if (drag.placeholder && drag.placeholder.isConnected) {
      flipCells(el('grid'), () => {
        drag.placeholder.remove();
        cell.classList.remove('dragging-source', 'dragging-copy');
      });
    } else {
      cell.classList.remove('dragging-source', 'dragging-copy');
    }
  };
  if (!active || handedOff || !cell.isConnected) {
    // 没真拖起来（按下就松）/已交给 OS 拖拽：收拾干净就算完
    settle();
    retireGhost();
    return;
  }
  suppressClick = true;   // 拖过的手势，松手那一下别把落点格子选中
  // 松手在文件夹格上 = 放进那一层（放进会重画，先把手势视觉收干净）
  if (into) {
    settle();
    retireGhost();
    await dropIntoFolder(into.entry, entry);
    return;
  }
  const from = currentEntries().findIndex((item) => item.path === entry.path);
  // 落回原位（空位停在原格处或它紧后面）就不动：占位框滑回去、影子飞回原格。
  // 目录视图没有"换位"这回事，拖到哪儿没放下都算取消。
  if (!drag.canReorder || !view || view.kind !== 'basket' || !Number.isInteger(slot) || slot < 0 ||
      from < 0 || slot === from || slot === from + 1) {
    settle();
    retireGhost(cell.isConnected ? cell.getBoundingClientRect() : null);
    return;
  }
  // 真换位：占位框与原格都交给 render 重建（await 的几毫秒里画面停在"拎着"的状态）；
  // 重画后影子飞进新格子、格子回弹落定
  const stamp = closeStamp;
  const fresh = await api.reorderBasket(view.basketId, entry.path, slot);
  if (stamp !== closeStamp || closingMotion) {
    settle();
    retireGhost();
    return;
  }
  if (fresh && fresh.kind === 'basket') {
    view = homeView = { ...fresh, sourceKey };
    render();
    const landed = el('grid').querySelector(`[data-path="${CSS.escape(entry.path)}"]`);
    if (landed) {
      retireGhost(landed.getBoundingClientRect());
      if (motionEnabled()) {
        landed.classList.add('just-dropped');
        landed.addEventListener('animationend', () => landed.classList.remove('just-dropped'), { once: true });
      }
    } else {
      retireGhost();   // 没找到落点格（理论上不会）：影子原地淡出
    }
  } else {
    cell.classList.remove('dragging-source', 'dragging-copy');   // 重排没成（理论上不该发生）：原格现身、影子淡出
    retireGhost();
  }
}

// 把条目放进某个文件夹格（弹窗内部的拖动，4.0.1）。
// 被拖的那项在选区里、且选区不止一个时整个选区一起放（资源管理器的习惯）；目标自己、
// 以及目标的上级先剔掉——把文件夹放进自己里面是个环，主进程也会拒，本地先挡更利索。
// 放入走的是「外部拖入」同一条主进程通道：被 Dock/别的筐引用着的只复制，本筐条目才真移动，
// 旧登记由下次读筐视图的"文件不在了"清掉。
async function dropIntoFolder(target, sourceEntry) {
  if (!target || !target.path || !view) return;
  const targetPath = target.path;
  const paths = draggedPaths(sourceEntry).filter(item => !isUnder(targetPath, item));
  if (!paths.length) {
    setStatus('不能放进它自己里面', true);
    return;
  }
  const basketId = view.basketId || null;
  const result = await api.popupDropInto({ basketId, dir: targetPath, paths });
  await refreshView();
  const report = placeIntoStatus(result, target.name.replace(/\.(lnk|url)$/i, ''));
  if (report) setStatus(report.text, report.bad);
}

// 放进文件夹之后的那句话：外部拖入和弹窗内部拖动共用一份，省得两边说法走偏
function placeIntoStatus(result, targetName) {
  if (!result) return null;
  if (!result.ok) return { text: '没能放进去：' + (result.error || '未知原因'), bad: true };
  const done = (result.moved || 0) + (result.copied || 0);
  const failed = (result.failed || []).length;
  if (!done) {
    const why = (result.failed && result.failed[0] && result.failed[0].reason) || '未知原因';
    return { text: '没有放进去：' + why, bad: true };
  }
  const how = result.copied ? `（${result.copied} 项是复制，原件还留着）` : '';
  return { text: `已放入「${targetName}」 ${done} 项${how}` + (failed ? `；${failed} 项失败` : ''), bad: Boolean(failed) };
}

// move/up 挂 document 捕获阶段：指针落到哪格、甚至滑出窗口（捕获在手时）都收得到，
// 不赌"事件一定路由回按下的那格"。state 判重入：一次手势只有一份。
document.addEventListener('pointermove', (event) => {
  if (reorderDrag && !reorderDrag.handedOff) reorderDragMove(event);
}, true);
document.addEventListener('pointerup', (event) => {
  if (reorderDrag) reorderDragEnd(event);
}, true);
document.addEventListener('pointercancel', () => {
  if (reorderDrag) clearReorderDrag();
}, true);

// 把文件直接拖进弹窗（4.0 起两个视图都接）：
//   · 筐视图：丢在空白/文件格上 = 加进这个筐（搬进筐目录并登记）；丢在**文件夹格**上 = 放进那个子文件夹；
//   · dir 视图：丢在文件夹格上 = 放进那一层，丢在空白处 = 放进当前正在看的目录。
// 以前只有筐视图接拖放、而且一律丢进筐根目录——于是"拖进子文件夹"要么落到上一层、
// 要么（打开子文件夹之后）干脆被系统拒收、文件弹回原处。
// 拖动期间还要告诉主进程"别收窗"：用户得先离开弹窗去桌面抓文件，那一段光标确实不在弹窗
// 附近，弹窗会被收掉，文件到了没有落点。dragover 在拖动期间以帧率连续触发，所以只在状态
// 真的变了时上报（一次拖拽就两条 IPC）。
let draggingFiles = false;
let dropFolderCell = null;   // 当前拖拽悬停的文件夹格（松手就放进它）

function setDragState(next) {
  if (next === draggingFiles) return;
  draggingFiles = next;
  api.popupDragState(next);
}

function clearDropFolder() {
  if (dropFolderCell) dropFolderCell.classList.remove('drop-into');
  dropFolderCell = null;
}

// 指针下面那一格是不是文件夹（且真的存在）：只有它能当"放进去"的落点
function folderUnder(event) {
  const node = event.target && event.target.closest ? event.target.closest('.cell') : null;
  if (!node || !node.dataset || !node.dataset.path) return null;
  const entry = currentEntries().find((item) => item.path === node.dataset.path);
  if (!entry || !isDirEntry(entry) || entry.exists === false) return null;
  return { node, entry };
}

document.addEventListener('dragover', (event) => {
  if (!view || view.error) return;
  // Dock 内部换位用的自定义类型：那不是文件，别接
  if (event.dataTransfer && event.dataTransfer.types.includes('text/deskbasket-index')) return;
  event.preventDefault();
  document.body.classList.add('dragover');
  setDragState(true);
  const folder = folderUnder(event);
  const node = folder ? folder.node : null;
  if (node !== dropFolderCell) {
    clearDropFolder();
    if (node) {
      dropFolderCell = node;
      node.classList.add('drop-into');
    }
  }
  // 刻意**不设** dropEffect='move'：真移动是我们自己做的（basketfiles.placeInto），
  // 而系统拖拽源（资源管理器）看到 MOVE 回执会自己去删源文件——那是"删两遍、删错"的坑。
});
document.addEventListener('dragleave', (event) => {
  // 拖到窗口外才取消高亮（子元素之间移动也会触发 dragleave）
  if (event.relatedTarget === null) {
    document.body.classList.remove('dragover');
    clearDropFolder();
    setDragState(false);
  }
});
document.addEventListener('drop', async (event) => {
  setDragState(false);
  if (!view || view.error) return;
  event.preventDefault();
  document.body.classList.remove('dragover');
  const folder = folderUnder(event);
  clearDropFolder();
  const paths = api.pathsFromFiles();
  if (!paths.length) return;
  const kind = view.kind;
  const basketId = view.basketId || null;
  const here = view.path || '';
  let result = null;
  if (folder) {
    // 子文件夹格上松手：放进那一层（筐视图/dir 视图同一条路）
    result = await api.popupDropInto({ basketId, dir: folder.entry.path, paths });
    await refreshView();
    const report = placeIntoStatus(result, folder.entry.name.replace(/\.(lnk|url)$/i, ''));
    if (report) setStatus(report.text, report.bad);
    return;
  }
  if (kind === 'basket') {
    result = await api.addPaths(basketId, paths);
    await reloadHome();
    if (result) setStatus(addStatus(result));
    return;
  }
  // dir 视图空白处：放进当前目录
  result = await api.popupDropInto({ basketId, dir: here, paths });
  await refreshView();
  if (result && result.ok) {
    const done = (result.moved || 0) + (result.copied || 0);
    setStatus(done ? `已放入这一层 ${done} 项` : '没有放进去：' + ((result.failed && result.failed[0] && result.failed[0].reason) || '未知原因'), !done);
  } else if (result) {
    setStatus('没能放进去：' + (result.error || '未知原因'), true);
  }
});

// 空白处右键 = 当前这一层的新建文件夹（文件夹格的右键菜单在 makeCell 里，已经有了）
el('grid').addEventListener('contextmenu', (event) => {
  if (!view) return;
  if (event.target && event.target.closest && event.target.closest('.cell')) return;
  event.preventDefault();
  window.showContextMenu([
    { key: 'newfolder', label: '新建文件夹' },
    { key: 'refresh', label: '刷新' }
  ], event).then(async (picked) => {
    if (!picked) return;
    await keepPopupOpen();   // 同上：菜单关掉后别让弹窗被"失焦就收"抢在前面
    if (picked === 'newfolder') await createFolder();
    else if (picked === 'refresh') await refreshView();
  });
});

// 点击弹窗本身保持主进程的聚焦状态（失焦自动关的定时器会被取消）
document.addEventListener('mousedown', () => {
  if (el('btnKeep').getAttribute('aria-pressed') !== 'true') keepPopupOpen();
});

// ---------------------------------------------------------------- 拖角调尺寸（#3）
//
// 固定住图标接合点，从右上角调整宽高。使用屏幕坐标，窗口本身上移时也不会跳动。
const grip = el('grip');
let gripDrag = null;
let resizeFrame = 0;
let pendingSize = null;

grip.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || !presentationId) return;
  event.preventDefault();
  popupMotion.cancel();
  event.stopPropagation();
  gripDrag = {
    x: event.screenX,
    y: event.screenY,
    width: frame.clientWidth,
    height: frame.clientHeight
  };
  grip.setPointerCapture(event.pointerId);
});
grip.addEventListener('pointermove', (event) => {
  if (!gripDrag) return;
  pendingSize = {
    width: gripDrag.width + event.screenX - gripDrag.x,
    height: gripDrag.height + gripDrag.y - event.screenY
  };
  if (resizeFrame) return;
  const revision = presentationId;
  resizeFrame = requestAnimationFrame(async () => {
    resizeFrame = 0;
    if (revision !== presentationId) return;
    const { width, height } = pendingSize;
    const geometry = await api.resizePopup(revision, width, height).catch(() => null);
    if (geometry && revision === presentationId) {
      popupMotion.setGeometry(geometry);
      layoutStack();
    }
  });
});
const endGrip = (event) => {
  if (!gripDrag) return;
  gripDrag = null;
  try {
    grip.releasePointerCapture(event.pointerId);
  } catch (_) {
    /* 指针已释放 */
  }
};
grip.addEventListener('pointerup', endGrip);
grip.addEventListener('pointercancel', endGrip);

// ---------------------------------------------------------------- 启动

// 短时间复用同一页。每次仍用主进程的新清单检查顺序、固定状态、皮肤和可用性。
let cachedPage;
let releaseGrid;

function samePage(a, b) {
  return a && a.sourceKey === b.sourceKey && a.name === b.name && a.error === b.error &&
    a.entries.length === b.entries.length && a.entries.every((item, i) => {
      const next = b.entries[i];
      return item.path === next.path && item.name === next.name && item.pinned === next.pinned &&
        item.isDir === next.isDir && item.exists === next.exists && item.folderSkin === next.folderSkin;
    });
}

async function showPayload(payload) {
  const stamp = ++closeStamp;
  clearTimeout(releaseGrid);
  const reuse = (!searching || closingMotion) && samePage(view || cachedPage, payload) && !reorderDrag && !document.querySelector('.rename-editor');
  const reverse = Boolean(reuse && view && closingMotion);
  cachedPage = null;
  presentationId = payload.presentationId;
  showKeepOpen(payload.keepOpen);
  glint.style.translate = '';
  sourceKey = payload.sourceKey;
  if (!reverse) setSearch(false);
  layout = localStorage.getItem('basket-layout:' + sourceKey) || 'auto';
  view = payload;
  homeView = payload;
  closingMotion = null;
  selection.clear();
  anchorIndex = -1;
  clearReorderDrag();
  suppressClick = false;
  document.body.classList.toggle('glass', payload.glass === true);
  // 选中和拖拽保留文件筐的主色。
  const accent = payload.kind === 'basket' && typeof payload.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(payload.color)
    ? payload.color
    : '';
  if (accent) document.documentElement.style.setProperty('--basket-accent', accent);
  else document.documentElement.style.removeProperty('--basket-accent');
  // 主题（#1）与减弱动画（#7）：主进程把结果塞进载荷，这一帧就用对
  document.body.classList.toggle('reduce-motion', payload.reduceMotion === true);
  popupMotion.setGeometry(payload.motion);
  frame.style.setProperty('--icon-size', (payload.iconSize || 48) + 'px');
  if (reuse) {
    setStatus(payload.error || '', Boolean(payload.error));
    for (const node of el('grid').querySelectorAll('.selected')) {
      node.classList.remove('selected');
      node.setAttribute('aria-selected', 'false');
    }
    applyRoving();
  } else {
    render();
  }
  if (!reverse) {
    stack.scrollTop = 0;
    if (reuse) layoutStack();
    else arrangeArc();
  }
  const animate = motionEnabled();
  popupMotion.prepare(animate, !reverse);
  syncContentTop();
  const present = api.popupPresent(payload.presentationId).catch(() => false);
  // 窗口已经在屏幕上时立即折返，不等下一次 IPC 往返。
  if (reverse) void popupMotion.open(animate);
  const ok = await present;
  if (ok && stamp === closeStamp && !closingMotion && !reverse) void popupMotion.open(animate);
}

api.onPopupClosing(async (revision) => {
  const stamp = ++closeStamp;
  presentationId = null;
  await startClosing();
  if (stamp !== closeStamp) return;
  await api.popupExitFinished(revision).catch(() => false);
  if (stamp !== closeStamp) return;
  if (!searching && view === homeView && view?.sourceKey && !reorderDrag && !document.querySelector('.rename-editor')) {
    cachedPage = view;
  }
  releaseGrid = setTimeout(() => {
    cachedPage = null;
    iconObserver.disconnect();
    el('grid').replaceChildren();
  }, cachedPage ? 4000 : 0);
  setSearch(false);
  view = null;
  homeView = null;
  sourceKey = null;
  selection = new Set();
  anchorIndex = -1;
  focusIndex = -1;
  clearReorderDrag();
});
// 弹窗窗口是复用的：新内容从这里送进来（不用重新加载页面，动画从第一帧就顺）
if (api.onPopupData) api.onPopupData((payload) => {
  if (payload) showPayload(payload);
});

(async () => {
  const payload = await api.popupReady();
  if (payload && !homeView && closeStamp === 0) showPayload(payload);
})();
