'use strict';

// 窗口工厂：统一出「磨砂玻璃无边框窗口」。
//
// 材质配置是实测定的（1920x1080 / 100% 缩放，背景亮度 225 作基准）：
//   transparent:false + backgroundMaterial:'acrylic'  → 透光比 0.86、糊化比 0.09（真磨砂玻璃）
//   transparent:true（不挂材质）                       → 透光比 0.98、糊化比 0.26（几乎全透不磨砂）
// 透明网页与原生窗口的合成是两层；Dock 另做首帧门禁，避免启动时先露出空表面。
// 与 token 监测的写法一致：Win 上用系统材质，mac 上用 vibrancy。

const { BrowserWindow, screen } = require('electron');
const path = require('node:path');

const behavior = require('./windowBehavior');

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');

// 应用图标（assets/icon.ico，见 scripts/make_ico.py）：挂到每个窗口上。打包后窗口图标
// 会落到 exe（electron-builder 认 build.win.icon），这里主要管开发态的任务栏/Alt-Tab，
// 以及 Dock 窗口在任务栏里的那一格。
const APP_ICON = path.join(__dirname, '..', '..', 'assets', 'icon.ico');

const GLASS_MATERIAL = 'acrylic';

// 所有窗口共用的渲染进程参数。**spellcheck 特意关掉**：界面全中文，输入框只有城市、
// 目录、文件名这几处，拼写检查一次也用不上；而 Chromium 默认会为每个渲染进程挂一套
// 拼写检查服务、并把字典读进内存——本程序常驻五六个窗口、开机跑一整天，这部分纯粹白付。
// 其余几项是必须显式写死的安全姿态：渲染层只通过 preload 暴露的 API 操作文件，页面本身不碰 Node。
const RENDERER_PREFS = {
  preload: path.join(__dirname, 'preload.js'),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: false,
  spellcheck: false
};

// 在共用参数上叠每个窗口自己的（backgroundThrottling / partition 之类）
function rendererPrefs(extra = {}) {
  return { ...RENDERER_PREFS, ...extra };
}

// 磨砂模式由设置决定：off 走完全透明（token 的透明模式），其余走系统材质（token 的磨砂模式）
function glassEnabled(settings) {
  return Boolean(settings) && settings.accent_mode !== 'off';
}

function glassOptions(enabled = true) {
  if (!enabled) return { transparent: true, backgroundColor: '#00000000' };
  if (process.platform === 'win32') {
    return {
      transparent: false,
      backgroundColor: '#00000000',
      backgroundMaterial: GLASS_MATERIAL
    };
  }
  if (process.platform === 'darwin') {
    return {
      transparent: true,
      backgroundColor: '#00000000',
      vibrancy: 'hud',
      visualEffectState: 'active'
    };
  }
  return { transparent: true, backgroundColor: '#00000000' };
}

function baseOptions(options = {}) {
  const {
    width = 480,
    height = 320,
    x,
    y,
    glass = true,
    resizable = false,
    minimizable = false,
    maximizable = false,
    focusable = false,
    skipTaskbar = true,
    movable = true,
    alwaysOnTop = false,
    title = 'DeskBasket',
    thickFrame = true
  } = options;

  return {
    width,
    height,
    ...(Number.isInteger(x) ? { x } : {}),
    ...(Number.isInteger(y) ? { y } : {}),
    frame: false,
    thickFrame,
    show: false,
    hasShadow: false,
    resizable,
    movable,
    minimizable,
    maximizable,
    focusable,
    skipTaskbar,
    alwaysOnTop,
    title,
    icon: APP_ICON,
    webPreferences: rendererPrefs(),
    ...glassOptions(glass)
  };
}

function loadPage(win, page, query) {
  const search = query ? `?${new URLSearchParams(query).toString()}` : undefined;
  const target = path.join(RENDERER_DIR, page);
  if (search) win.loadFile(target, { search });
  else win.loadFile(target);
  return win;
}

// 按行为模式建窗：floating / normal / desktop 三个 profile 与 token 一致
function createBehaviorWindow(behaviorName, options = {}) {
  const profile = behavior.WINDOW_BEHAVIOR_PROFILES[
    behavior.normalizeWindowBehavior(behaviorName, 'normal')
  ];
  // 显式传入的选项优先于 profile：Dock 需要"常驻可见 + 锁死位置大小"这个组合，
  // 它不是 token 三个 profile 里的任何一个，只能靠覆盖实现。
  const resolved = {
    focusable: profile.focusable,
    skipTaskbar: false,
    resizable: profile.resizable,
    movable: profile.draggable,
    minimizable: profile.mode !== 'desktop',
    maximizable: profile.mode !== 'desktop',
    alwaysOnTop: profile.alwaysOnTop,
    ...options
  };
  const win = new BrowserWindow(baseOptions(resolved));
  if (typeof win.setAlwaysOnTop === 'function') {
    win.setAlwaysOnTop(Boolean(resolved.alwaysOnTop), 'floating');
  }
  if (typeof win.setMovable === 'function') win.setMovable(Boolean(resolved.movable));
  if (typeof win.setResizable === 'function') win.setResizable(Boolean(resolved.resizable));
  win.__behavior = profile.mode;
  win.setMenuBarVisibility?.(false);
  // 菜单条藏起来不够：Electron 默认菜单的加速键（Ctrl+A 全选/Ctrl+R 刷新/F11…）仍然
  // 活着且**抢在页面 keydown 之前**——弹窗里 Ctrl+A 全选失灵的真凶就是它。整个摘掉。
  win.removeMenu?.();
  return win;
}

// 这些窗口都由主进程定位。只接收尺寸、位置和标题，窗口权限由各自的配置决定。
function createPanel({ width, height, x, y, title }, defaults, level, overrides = {}) {
  const win = new BrowserWindow({
    width: width ?? defaults.width,
    height: height ?? defaults.height,
    title: title ?? defaults.title,
    ...(Number.isInteger(x) ? { x } : {}),
    ...(Number.isInteger(y) ? { y } : {}),
    frame: false,
    show: false,
    hasShadow: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    movable: false,
    focusable: true,
    skipTaskbar: true,
    alwaysOnTop: Boolean(level),
    icon: APP_ICON,
    webPreferences: rendererPrefs(),
    ...glassOptions(false),
    ...overrides
  });
  if (level) win.setAlwaysOnTop(true, level);
  win.setMenuBarVisibility?.(false);
  win.removeMenu?.(); // 避免默认菜单快捷键抢走页面的 Ctrl+A 等按键
  return win;
}

function createWeatherCardWindow(options = {}) {
  return createPanel(options, { width: 272, height: 250, title: 'DeskBasket 天气' }, 'popup', { focusable: false });
}

function listDisplays() {
  return screen.getAllDisplays().map((display) => ({
    bounds: display.bounds,
    primary: display.id === screen.getPrimaryDisplay().id
  }));
}

// 文件夹弹窗的透明表面同时绘制内容和底色，整张面板在同一层开合。
// 置顶可聚焦（聚焦才能在失焦时自动关闭），不进任务栏。
// **刻意 resizable:false**：Windows 可缩放的无边框窗口左/右/下各有一圈 8px 隐形 resize 边、
// 顶部没有，页面永远画不到那圈里——1.3 的悬浮卡片就被它衬成了"套盒"。关掉原生缩放后
// 客户区＝窗口矩形，卡片才能铺满浑然一体；缩放走页面右上角把手（popup:resize → setBounds，
// setBounds 不受 resizable 影响）。

function createPopupWindow(options = {}) {
  return createPanel(options, { width: 480, height: 460, title: 'DeskBasket 文件夹' }, 'floating', { hasShadow: false });
}

// 律动窗不置顶，关闭原生厚边框以防透明区域出现 DWM 描边。后台也要持续绘制和采样。
function createVizWindow(options = {}) {
  return createPanel(options, { width: 960, height: 130, title: 'DeskBasket 律动' }, null, {
    thickFrame: false,
    hasShadow: false,
    focusable: false,
    webPreferences: rendererPrefs({ backgroundThrottling: false })
  });
}

function createVizCaptureWindow(options = {}) {
  return createPanel(options, { width: 320, height: 96, title: 'DeskBasket 律动授权' }, null, {
    thickFrame: false,
    hasShadow: false,
    // 只有抓取窗的独立分区放行 media，且需能聚焦以接受手动授权。
    webPreferences: rendererPrefs({ backgroundThrottling: false, partition: 'persist:deskbasket-vizcap' })
  });
}

function createRenameWindow(options = {}) {
  return createPanel(options, { width: 320, height: 132, title: 'DeskBasket 改名' }, 'floating', {
    movable: true,
    ...glassOptions(options.glass ?? true)
  });
}

function createMenuWindow(options = {}) {
  return createPanel(options, { width: 220, height: 120, title: 'DeskBasket 菜单' }, 'popup');
}

module.exports = {
  GLASS_MATERIAL,
  createBehaviorWindow,
  createMenuWindow,
  createPopupWindow,
  createRenameWindow,
  createWeatherCardWindow,
  createVizCaptureWindow,
  createVizWindow,
  glassEnabled,
  glassOptions,
  listDisplays,
  loadPage
};
