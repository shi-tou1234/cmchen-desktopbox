'use strict';

// 渲染进程与主进程之间的桥。渲染页面不直接碰 Node，全部走这里。

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// 从桌面/资源管理器拖进来的文件：路径只能在**这个 preload 世界**里取。
// Electron 32 起 File.path 被移除，得用 webUtils.getPathForFile；而 File / FileList
// **过不了 contextBridge**——真机实测：渲染层那边 drop 里明明有 1 个文件、files.length=1，
// 桥这边拿到的却是个空列表，于是"拖进去了但什么也没发生"。
// 所以路径不由页面传进来：preload 自己监听 drop（捕获阶段，先于页面自己的处理），
// 用 webUtils 把路径算好放进 droppedPaths，页面在它的 drop 处理里同步调 pathsFromFiles() 取走。
let droppedPaths = [];

function rememberDroppedPaths(event) {
  const out = [];
  try {
    const files = event.dataTransfer ? event.dataTransfer.files : null;
    for (const file of files || []) {
      const value = webUtils.getPathForFile(file);
      if (value) out.push(value);
    }
  } catch (_) {
    /* 取不到就当作这次没有文件（内部拖拽排序会走到这里） */
  }
  droppedPaths = out;
}

window.addEventListener('drop', rememberDroppedPaths, true);

// basket:add 的唯一实现：addPaths / addPathsToBasket 是同一条通道的两个历史名字，
// 六个页面混着用（调用方一个都不改），这里合并成一个函数、两个键都指向它。
function addBasketPaths(basketId, paths) {
  return ipcRenderer.invoke('basket:add', { basketId, paths });
}

contextBridge.exposeInMainWorld('deskbasket', {
  dockPaintReady: () => ipcRenderer.send('dock:paint-ready'),
  // 状态
  getState: () => ipcRenderer.invoke('state:get'),
  onStateChanged: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('state:changed', listener);
    return () => ipcRenderer.removeListener('state:changed', listener);
  },

  // 筐
  basketGet: (basketId) => ipcRenderer.invoke('basket:get', { basketId }),
  addPaths: addBasketPaths,
  pickBasketFiles: (basketId, mode) => ipcRenderer.invoke('basket:pick-add', { basketId, mode }),
  // 设置面板里的批量勾选清单：桌面上所有条目 + 是否已在这个筐里
  basketCandidates: (basketId) => ipcRenderer.invoke('basket:candidates', { basketId }),
  removeItem: (basketId, itemPath) => ipcRenderer.invoke('basket:remove', { basketId, itemPath }),
  // 弹窗里拖动换位：itemPath 挪到「第 index 个格子前面」（0..条目数，含自己那格）
  reorderBasket: (basketId, itemPath, index) =>
    ipcRenderer.invoke('basket:reorder', { basketId, path: itemPath, index }),
  updateBasket: (basket) => ipcRenderer.invoke('basket:update', { basket }),
  pruneMissing: (basketId) => ipcRenderer.invoke('basket:prune', { basketId }),
  createBasket: (name) => ipcRenderer.invoke('basket:create', { name }),
  deleteBasket: (basketId) => ipcRenderer.invoke('basket:delete', { basketId }),

  // Dock
  getDockItems: () => ipcRenderer.invoke('dock:get'),
  addDockPaths: (paths) => ipcRenderer.invoke('dock:add', { paths }),
  removeDockItem: (itemPath) => ipcRenderer.invoke('dock:remove', { itemPath }),
  reorderDock: (items) => ipcRenderer.invoke('dock:reorder', { items }),
  // 逐个添加：桌面候选清单 ＋ 从磁盘挑文件
  dockCandidates: () => ipcRenderer.invoke('dock:candidates'),
  pickDockFiles: () => ipcRenderer.invoke('dock:pick'),
  // 系统虚拟项（此电脑 / 回收站 / 天气）
  getSpecialIcon: (id) => ipcRenderer.invoke('special:icon', { id }),
  openSpecial: (id) => ipcRenderer.invoke('special:open', { id }),
  removeDockSpecial: (id) => ipcRenderer.invoke('dock:remove-special', { id }),
  // 主进程推来「图标换了」：回收站空/满翻转时现拉的新图（页面直接换 img.src）
  onSpecialIconChanged: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('special:icon-changed', listener);
    return () => ipcRenderer.removeListener('special:icon-changed', listener);
  },

  // 天气：当前天气＋未来几天的那份快照（主进程每 15 分钟刷一次，页面只管画）
  getWeather: () => ipcRenderer.invoke('weather:get'),
  refreshWeather: () => ipcRenderer.invoke('weather:refresh'),
  openWeatherApp: () => ipcRenderer.invoke('weather:open-app'),
  onWeatherChanged: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('weather:changed', listener);
    return () => ipcRenderer.removeListener('weather:changed', listener);
  },
  // 鼠标靠近 Dock 上的天气图标：在它上方浮出未来天气卡片（itemCenterX 是图标中心的窗口内横坐标）
  showWeatherCard: (itemCenterX) => ipcRenderer.invoke('weather:card-show', { itemCenterX }),
  hideWeatherCard: () => ipcRenderer.invoke('weather:card-hide'),
  // 点击 Dock 条目：指向文件夹的弹文件夹弹窗（再点一次收起），其余交给系统打开
  activateDockItem: (itemPath, itemCenterX) =>
    ipcRenderer.invoke('dock:activate', { path: itemPath, itemCenterX }),
  setDockShape: process.platform === 'win32' ? (rects) => ipcRenderer.send('dock:shape', rects) : null,
  // Dock 空白处鼠标穿透：页面的命中测试结果推给主进程——
  // true = 指针正压在某个条目上（窗口要把鼠标接回来），false = 在空白处（整窗穿透，别挡桌面）
  setDockInteractive: (interactive) =>
    ipcRenderer.send('dock:interactive', { interactive: Boolean(interactive) }),
  // 主进程每 ~80ms 推一次光标位置（窗口内坐标）：光标静止时不会有 mousemove，
  // 窗口滑到它底下之后页面得靠这一拍重新认一次指针在谁头上
  onDockPointerProbe: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('dock:pointer', listener);
    return () => ipcRenderer.removeListener('dock:pointer', listener);
  },
  // 点击 Dock 里的筐（文件夹）：切换对应弹窗
  toggleFolder: (payload, itemCenterX) =>
    ipcRenderer.invoke('folder:toggle', { ...payload, itemCenterX }),

  // 文件
  getIcon: (target, size) => ipcRenderer.invoke('file:icon', { path: target, size }),
  openPath: (target) => ipcRenderer.invoke('file:open', { path: target }),
  revealPath: (target) => ipcRenderer.invoke('file:reveal', { path: target }),

  // 文件夹弹窗（自研磨砂）
  popupReady: () => ipcRenderer.invoke('popup:ready'),
  popupPresent: (revision) => ipcRenderer.invoke('popup:present', revision),
  popupExitFinished: (revision) => ipcRenderer.invoke('popup:exit-finished', revision),
  popupClose: () => ipcRenderer.invoke('popup:close'),
  // 有东西正拖在弹窗上（dragover→true，拖出窗口或放下→false）：拖拽期间主进程不自动收弹窗
  popupDragState: (dragging) =>
    ipcRenderer.send('popup:drag-state', { dragging: Boolean(dragging) }),
  popupNavigate: (target) => ipcRenderer.invoke('popup:navigate', { path: target }),
  // 弹窗里新建文件夹（筐视图建在筐目录里并登记成条目，dir 视图建在当前目录里）
  popupCreateFolder: (payload) => ipcRenderer.invoke('popup:create-folder', payload || {}),
  // 把拖进弹窗的文件放进指定文件夹（子文件夹格子上松手 / dir 视图空白处松手）
  popupDropInto: (payload) => ipcRenderer.invoke('popup:drop-into', payload || {}),
  // 行内改名输入框开着/关了：期间主进程不许自动收弹窗（否则名字白改）
  popupRenameState: (active) =>
    ipcRenderer.invoke('popup:rename-state', { active: Boolean(active) }),
  // 拖右下角改弹窗大小：主进程负责夹范围并落到该屏工作区内，尺寸随后被记住（#3）
  resizePopup: (width, height) => ipcRenderer.invoke('popup:resize', { width, height }),
  // 主进程要收窗口时先通知渲染层播"收回"动画
  onPopupClosing: (handler) => {
    const listener = (_event, revision) => handler(revision);
    ipcRenderer.on('popup:closing', listener);
    return () => ipcRenderer.removeListener('popup:closing', listener);
  },
  // 复用同一个热窗口时，新内容从这里送进来（页面重画 + 再播一次展开动画）
  onPopupData: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('popup:data', listener);
    return () => ipcRenderer.removeListener('popup:data', listener);
  },
  // 弹窗里把文件拖到筐外/Dock 的场景不需要；反向（往筐里加）走 basket:add（与 addPaths 同一个实现）
  addPathsToBasket: addBasketPaths,

  // 设置
  openSettings: () => ipcRenderer.invoke('window:settings'),
  // 一键整理（1.4.0）
  openOrganizer: () => ipcRenderer.invoke('window:organize'),
  organizePlan: () => ipcRenderer.invoke('organize:plan'),
  organizeExecute: (groups) => ipcRenderer.invoke('organize:execute', { groups }),
  organizeRules: (rules, exclude) => ipcRenderer.invoke('organize:rules', { rules, exclude }),
  organizeForgetUndo: () => ipcRenderer.invoke('organize:forget-undo'),
  pinItems: (basketId, paths, pinned) => ipcRenderer.invoke('basket:pin', { basketId, paths, pinned }),
  organizeUndo: () => ipcRenderer.invoke('organize:undo'),
  // 空格预览 QuickLook（1.4.0）
  previewOpen: (payload) => ipcRenderer.invoke('preview:open', payload),
  dragOutItem: (basketId, path) => ipcRenderer.invoke('basket:drag-out', { basketId, path }),
  previewRead: (payload) => ipcRenderer.invoke('preview:read', payload),
  // 音频律动频谱：取音频字节给渲染层做 Blob（只对预览窗放行，见主进程 preview:media）
  previewMedia: (payload) => ipcRenderer.invoke('preview:media', payload),
  // 音乐律动悬浮条（Chromium 系统音频环回）：抓取窗取屏幕源、推 64 段 FFT 与状态、开关授权面板；
  // 绘制窗收 viz:bands / viz:status 广播来画。通道口径见主进程 viz:* 注册处。
  vizSources: () => ipcRenderer.invoke('viz:sources'),
  vizBands: (bands) => ipcRenderer.send('viz:bands', { bands }),
  vizStatus: (status) => ipcRenderer.send('viz:status', { status }),
  vizLog: (text) => ipcRenderer.send('viz:log', { text: String(text || '') }),
  vizGrantState: (show) => ipcRenderer.send('viz:grant-state', { show: Boolean(show) }),
  onVizBands: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('viz:bands', listener);
    return () => ipcRenderer.removeListener('viz:bands', listener);
  },
  onVizStatus: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('viz:status', listener);
    return () => ipcRenderer.removeListener('viz:status', listener);
  },
  // 改名：开一个钉在 Dock 上方的小输入窗（Electron 没有 window.prompt，Dock 又收不到键盘）
  openRename: (payload) => ipcRenderer.invoke('rename:open', payload),
  commitRename: (value) => ipcRenderer.invoke('rename:commit', { value }),
  cancelRename: () => ipcRenderer.invoke('rename:cancel'),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', { patch }),
  resetSettings: () => ipcRenderer.invoke('settings:reset'),
  // 性能面板：整程序所有进程的内存合计（主进程 app.getAppMetrics 汇总，见 main.js）
  perfMetrics: () => ipcRenderer.invoke('perf:metrics'),
  // 「目录 → 浏览…」：主进程弹目录对话框，返回所选绝对路径（取消返回 null）。
  // purpose='baskets' 时是选筐的文件目录，标题与默认落点都不一样
  pickSourceDir: (purpose) => ipcRenderer.invoke('dir:pick', { purpose }),
  getAutostart: () => ipcRenderer.invoke('autostart:get'),
  setAutostart: (enabled) => ipcRenderer.invoke('autostart:set', { enabled }),

  // 窗口自身的动作
  closeWindow: () => ipcRenderer.invoke('window:close'),

  // 提示框交给主进程弹：Dock 窗口不可聚焦，页内 alert 会阻塞渲染进程（和 window.prompt 同一类问题）
  alertMessage: (text) => ipcRenderer.invoke('ui:alert', { text: String(text || '') }),

  // 页面内右键菜单：主进程弹一个自绘的小菜单窗（失焦即关，支持键盘）
  openMenu: (items, x, y) => ipcRenderer.invoke('menu:open', { items, x, y }),
  // 菜单窗自己用：取要画的项、选中、取消
  menuItems: () => ipcRenderer.invoke('menu:items'),
  menuPick: (key) => ipcRenderer.invoke('menu:pick', { key }),
  menuDismiss: () => ipcRenderer.invoke('menu:dismiss'),

  // 拖放：取刚才那次真实拖放的本地路径（preload 在 drop 的捕获阶段已经算好，见文件头）
  pathsFromFiles: () => droppedPaths.slice(),

  // 筐里选中项的操作（真文件）
  moveOutItems: (basketId, paths) => ipcRenderer.invoke('basket:move-out', { basketId, paths }),
  trashItems: (basketId, paths) => ipcRenderer.invoke('basket:trash', { basketId, paths }),
  renameItem: (basketId, oldPath, newName) =>
    ipcRenderer.invoke('basket:rename-item', { basketId, oldPath, newName }),
  copyToClipboard: (paths) => ipcRenderer.invoke('basket:copy-clipboard', { paths }),
  pasteFromClipboard: (basketId) => ipcRenderer.invoke('basket:paste-clipboard', { basketId }),
  // 行内改名前先把弹窗推到前台（右键菜单关掉后键盘焦点不一定回来）
  popupFocus: () => ipcRenderer.invoke('popup:focus'),
  // 把筐里的文件作为系统拖拽源拖出去（落点收到的是一份复制）
  startItemDrag: (target) => ipcRenderer.send('basket:item-drag', { path: target }),
});
