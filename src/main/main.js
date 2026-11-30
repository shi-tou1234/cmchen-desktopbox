'use strict';

// DeskBasket 主进程：Dock 编排、文件夹弹窗、设置窗口、托盘、IPC、自启。
//
// 形态（按领导要求）：
// - 不再有"桌面文件筐"独立窗口：筐（文件夹）显示在 Dock 里，点击弹出文件夹弹窗；
// - Dock 完全透明（无任何系统材质、无底色）、紧贴屏幕底边、多行排布保证全部渲染；
// - 快捷方式图标：.lnk 先从 readShortcutLink 拿目标再取真实图标；拿不到目标的是
//   MSI 通告式快捷方式（.lnk 里只有 Darwin 描述符），改由 shellIcons 让 Windows
//   shell 自己解析（Electron 的 getFileIcon 对 .lnk 只会给通用白纸图标）；
// - 弹窗材质自研：透明窗口 + 截取弹窗背后的屏幕区域，渲染层自己高斯模糊成磨砂玻璃。

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { fileURLToPath } = require('node:url');
const { execFileSync, spawn } = require('node:child_process');

const {
  app,
  BrowserWindow,
  desktopCapturer,
  globalShortcut,
  Menu,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  shell,
  screen
} = require('electron');

const store = require('./store');
const basketModel = require('./baskets');
const dockmodel = require('./dockmodel');
const filebrowse = require('./filebrowse');
const folderskins = require('./folderskins');
const shellIcons = require('./shellIcons');
const recyclebin = require('./recyclebin');
const specials = require('./specials');
const windowLayer = require('./windowLayer');
const zorder = require('./zorder');
const windowFrame = require('./windowFrame');
const winFactory = require('./windows');
const { prepareDockStartup, showDockWhenReady } = require('./dockStartup');
const organize = require('./organize');
const autostart = require('./autostart');
const theme = require('./theme');
const weatherModel = require('./weather');
const mouseState = require('./mouseState');
const basketfiles = require('./basketfiles');

const APP_NAME = 'DeskBasket';
const DOCK_PADDING = 8;

// 关掉 Windows 的"窗口遮挡计算"。
//
// 频谱绘制窗要压在桌面层（工具要求的"跟 Dock 一样，只出现在桌面上"）。它正好落在
// Dock 窗口那块矩形里——Dock 虽然整块透明，但 Chromium 只按窗口矩形算遮挡，于是判定
// 频谱窗"被完全盖住"，把它的 requestAnimationFrame / 合成一起停掉：画面定格在最后一帧，
// 改设置触发重排才会重画一次（真机日志里 draw page hidden 一直不翻回 visible，就是它）。
// 绘制窗本身还有定时器 + backgroundThrottling:false 兜底，这个开关是釜底抽薪。
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// 文件夹弹窗：位置在 Dock 上方；大小由设置 popup_width/height 决定（可在右下角拖着改，见 persistPopupSize）
const POPUP_EDGE_GAP = 8;    // 弹窗与屏幕左右/上边的最小距离
const POPUP_DOCK_GAP = 10;   // 弹窗与 Dock 上沿的间距
// 拖完右下角之后的落盘防抖：拖边时每帧都发 resize，攒一下再写设置
const POPUP_RESIZE_SAVE_MS = 350;
const POPUP_BLUR_CLOSE_MS = 220; // 失焦后多久关（留出"点击 Dock 图标切换"的时间）
// 失焦这条路要等"失焦之后的报数"才敢下判断（见 schedulePopupBlurClose）：
// 最多补等这么多拍，等不到就按老行为关，不让正常场景跟着变慢
const POPUP_BLUR_RECHECK_MAX = 5;
// 渲染层报的"拖拽中"多久不更新就作废：拖拽被 Esc 取消之类的情况可能收不到"结束"，
// 不能让它把弹窗钉在屏幕上
const POPUP_DRAG_STALE_MS = 30000;
const POPUP_CLOSE_ANIM_MS = 210; // 收起动画时长：先让渲染层缩回去，再隐藏窗口
// 磨砂模式的收起更短：内容淡掉就可以收，别让一块空的材质底多晾着（那看着就是"闪一下"）
const POPUP_CLOSE_ANIM_GLASS_MS = 170;
// 打开/收起的淡入淡出全部由页面自己用 CSS 做（见 popup.html）。
// **不要用 setOpacity 去淡窗口**：挂系统材质（磨砂）的窗口改不透明度时，
// 材质底会先闪一下再跟上，开着和关着都能看见"闪一闪"。
// 鼠标离开自动关：弹窗显示不抢焦点（showInactive），拿不到系统失焦事件，
// 由主进程轮询鼠标位置——不在弹窗 ∪ Dock 的附近区域连续一段时间就关。
const POPUP_HOVER_CHECK_MS = 250;
const POPUP_AWAY_CLOSE_MS = 900;
// 光标停在桌面上时给的长预算：这时候用户多半是走去桌面抓一个文件回来拖进弹窗，
// 路上不该把弹窗收掉（真正"拖起来了"的判据是鼠标键按着，见 mouseState）。
// 10 秒：6 秒对"翻两页桌面、找到那个文件再拎起来"仍然偏紧——窗口在用户还没抓到文件时
// 就收了，回到原位置只剩桌面（表现就是"文件拖不进去、弹回去了"）。
const POPUP_AWAY_CLOSE_DESKTOP_MS = 10000;
// 空闲释放（内存）：弹窗和天气卡收起时只是 hide()——窗口藏起来了，但它的**渲染进程还整份
// 活着**，页面、解码过的图标位图、JS 堆全在原地。实测一个用过的筐弹窗就是 80MB 上下，
// 一个桌面工具挂在后台一整天，这部分等于白占。收起后闲置这么久就真的把窗口销毁，
// 下次打开重建（图标缓存在主进程里，冷开也只是一次本地页面加载）。
// 设置里 idle_release 关掉就退回"一直留着热窗口"的老行为。
const POPUP_IDLE_RELEASE_MS = 180000;      // 弹窗：3 分钟
const WEATHER_CARD_IDLE_RELEASE_MS = 60000; // 天气卡：1 分钟（它重建最便宜，一屏数据而已）

let settings = null;
let focusActive = false;
let focusTimer = null;
let dockManuallyHidden = false;
let resolvedTheme = 'dark';    // theme_mode=auto 时按壁纸亮度算出来的实际深浅色（dark/light）；
                               // 页面配色由 nativeTheme→prefers-color-scheme 跟随，不进 state 载荷（PE-7）
// 壁纸亮度缓存（PE-4）：三样东西存在一起——上次 reg 查到的壁纸路径（file）、该文件的
// path+mtime 键（key，命中即免解码）、以及 reg 结果的保鲜时间（regAt）。
// 换壁纸才会改路径，所以 TTL 内直接复用 reg 结果，不再每次 applyTheme 都 spawn reg；
// 保鲜期过了或存的壁纸文件对不上（被删/换过）才重查注册表。luminance = 该键对应的亮度。
let wallpaperCache = { key: '', luminance: null, file: '', regAt: 0 };
let tray = null;
let dockWindow = null;
let settingsWindow = null;
let renameWindow = null;       // 改名输入窗（钉在 Dock 上方）
let organizerWindow = null;    // 一键整理预览窗（1.4.0）
let renameTarget = null;       // { kind:'basket', id } | { kind:'shortcut', path }

let popupWindow = null;        // 当前文件夹弹窗（收起时隐藏、不销毁，下次复用）
let popupKey = null;           // 'basket:b1' 或 'dir:C:\\xx'，用于点同一个文件夹时切换关闭
let popupPayload = null;        // 弹窗渲染层就绪时取走的数据
let popupGlass = null;         // 这个弹窗窗口是用哪种材质建的（材质建窗时锁定，模式变了只能重建）
let popupPageReady = false;    // 弹窗页面是否已完成首次加载（复用的前提）
let popupSource = null;        // { kind, payload }：重新取内容（比如往筐里加了东西）时要用
let popupHideTimer = null;     // 收起动画放完后的"隐藏"定时器
let popupIdleTimer = null;     // 隐藏之后闲置太久 → 销毁窗口、把内存还给系统（见 POPUP_IDLE_RELEASE_MS）
let popupOpenedAt = 0;         // 这次打开是什么时候发起的（量"点击到显示"的耗时）
let popupPainted = false;      // 页面是否已经画出第一帧（没画出来就显示会闪一下空白材质）
let popupOpenMode = '';        // '新建窗口' | '复用热窗口'，只用于日志
let popupBlurTimer = null;
let popupHoverTimer = null;    // 鼠标离开自动关的轮询
let popupExternalDrag = false; // 渲染层报上来的"有东西正拖在弹窗上"（见 popup:drag-state）
let popupExternalDragAt = 0;   // 上面这条是何时报的（过期作废，见 POPUP_DRAG_STALE_MS）
let menuOpen = false;          // 自绘右键菜单开着：期间弹窗不许"失焦即关"
// 行内改名输入框开着：弹窗绝不自动收起。右键菜单关掉后主进程会补挂一个只有 220ms 的
// "失焦就收"定时器（POP-2），改名输入框常常还没挂上/刚打两个字就被收掉，名字于是原样画回
// 去——用户看到的就是"改名又变回去了"。见 popup:rename-state。
let popupEditorActive = false;
// 菜单点「重命名」到渲染层真正挂上输入框之间有一段 IPC 往返，而失焦收窗只有 220ms——
// 实测这段保护来晚一步，弹窗先被收掉了。所以主进程在**菜单点选那一刻**先给它一段
// 宽限（渲染层 popup:rename-state(true) 会接管，结束时清掉；没接管也会自动过期）。
let popupEditorPendingUntil = 0;
const POPUP_EDITOR_PENDING_MS = 4000;
const MENU_EDITOR_KEYS = new Set(['rename']);   // 会打开行内输入框的菜单项
function popupEditorProtected() {
  return popupEditorActive || Date.now() < popupEditorPendingUntil;
}

// 天气：快照常驻内存（页面随时可取），由定时器刷新；悬浮卡片是另一个小窗口
let weatherSnapshot = null;    // { ok, city, place, current, days, updatedAt, error, installed }
let weatherRefreshTimer = null;
let weatherRefreshPending = null;  // 进行中的刷新：同一时刻只跑一个（切城市/定时到点不会叠起来）
let weatherPlace = null;       // { city, name, label, latitude, longitude }：城市没换就不再查坐标
let weatherLastError = '';
let weatherCardWindow = null;
let weatherCardPainted = false;
let weatherCardWanted = false;     // 想要卡片显示（页面还没画出第一帧时先记下，画完再浮出来）
let weatherCardPollTimer = null;
let weatherIconScreenX = null;      // 天气图标中心的屏幕 x（showWeatherCard 记）：离开判定只认图标格子与卡片两块
let weatherCardHideTimer = null;   // 退出动画播完再隐藏窗口的定时器（AN-4）
let weatherCardIdleTimer = null;   // 隐藏之后闲置太久 → 销毁窗口（见 WEATHER_CARD_IDLE_RELEASE_MS）
let weatherCardHiding = false;     // 正在播退出：防重入（AN-4）

const iconCache = new Map();      // `${size}:${pathKey}` -> dataURL
const shortcutCache = new Map();  // pathKey -> shell.readShortcutLink 结果或 null
// 缓存上限（PE-5）：Map 保持插入序，超了就淘汰最老的一条。图标种类（大小×路径）
// 理论上无界，不设限会把主进程内存慢慢吃光；1024 足够盖住 Dock＋几个筐的常用图标。
const CACHE_MAX = 1024;

// 往缓存里写一条（超出上限就丢弃插入序最老的那条）
function cacheSet(map, key, value) {
  map.set(key, value);
  const limit = settings?.low_memory ? 128 : CACHE_MAX;
  let bytes = 0;
  for (const v of map.values()) bytes += typeof v === 'string' ? v.length * 2 : 128;
  while (map.size > limit || bytes > 8 * 1024 * 1024) {
    const oldest = map.keys().next().value;
    const v = map.get(oldest); bytes -= typeof v === 'string' ? v.length * 2 : 128;
    map.delete(oldest);
  }
}

// ------------------------------------------------------------------ 工具

// 收录来源目录：设置里指定（shortcuts_dir），没设就是系统桌面。
// Dock 的自动收录、设置面板两份候选清单、文件对话框的默认落点都看这里。
function sourceDir() {
  return settings.shortcuts_dir || path.join(os.homedir(), 'Desktop');
}

function sourceItems() {
  try {
    return fs
      .readdirSync(sourceDir())
      .filter((name) => name.toLowerCase() !== 'desktop.ini')
      .map((name) => path.join(sourceDir(), name));
  } catch (_) {
    return [];
  }
}

function persist() {
  settings = store.saveSettings(settings);
  broadcastState();
  return settings;
}

// 渲染层来源页（日志里用来指出"谁干的"）：dock.html / settings.html / popup.html
function pageTag(event) {
  try {
    const url = event && event.sender ? String(event.sender.getURL() || '') : '';
    const file = url.split('/').pop() || '';
    return file.split('?')[0] || 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

// 本应用自己创建的窗口（SEC-7a）：所有 BrowserWindow 都在 attachDiagnostics 里登记，
// 高权 IPC 通道只认这个集合里的窗口发来的请求。
const appWindows = new Set();

function rememberWindow(win) {
  appWindows.add(win);
  win.once('closed', () => appWindows.delete(win));
  return win;
}

// 可信发送方：event.sender 的 webContents 必须属于本应用已创建、且还没销毁的窗口
function trustedSender(event) {
  try {
    const win = BrowserWindow.fromWebContents(event && event.sender);
    return Boolean(win && !win.isDestroyed() && appWindows.has(win));
  } catch (_) {
    return false;
  }
}

// 高权通道的包装：不可信来源直接拒绝（handle 必须有返回值，不能让 invoke 悬着），
// fallback 是拒绝时回给渲染层的形状（与正常返回同型，调用方不用改）。
// 传函数则在拒绝那一刻求值——注册时 settings 可能还是 null（registerIpc 先于 bootstrap）。
let fileMutationBusy = false;
const BASKET_MUTATIONS = new Set(['basket:move-out', 'basket:trash', 'basket:rename-item', 'basket:delete', 'basket:update', 'basket:remove', 'basket:reorder', 'basket:pin', 'basket:prune', 'basket:create', 'basket:add', 'basket:pick-add', 'basket:paste-clipboard', 'popup:create-folder', 'popup:drop-into']);
function guardHandle(channel, handler, fallback = null) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!trustedSender(event)) {
      console.log(`[ipc] 拒绝非本应用窗口调用 ${channel}（${pageTag(event)}）`);
      return typeof fallback === 'function' ? fallback() : fallback;
    }
    if ((organizeBusy || basketAddActive || fileMutationBusy) && BASKET_MUTATIONS.has(channel)) throw new Error('文件操作进行中，请稍候再试');
    if (!BASKET_MUTATIONS.has(channel)) return handler(event, ...args);
    fileMutationBusy = true;
    try { return Promise.resolve(handler(event, ...args)).finally(() => { fileMutationBusy = false; }); }
    catch (error) { fileMutationBusy = false; throw error; }
  });
}

// 本应用自己的页面（SEC-7b）：渲染层发起的导航只允许落在 src/renderer 下的 file: 页面。
// 页面切换全在主进程 loadPage（windows.js 的 win.loadFile）里做，主进程发起的导航不走
// will-navigate，所以这条不会把自己拦死（渲染层 grep 过：没有任何 location/window.open 用法）。
function isOwnPageUrl(target) {
  try {
    const text = String(target || '');
    if (!/^file:/i.test(text)) return false;
    const file = path.normalize(fileURLToPath(text.split(/[?#]/)[0]));
    const dir = path.join(__dirname, '..', 'renderer');
    const rel = path.relative(dir, file);
    return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch (_) {
    return false;
  }
}

// 导航与新窗口收口（SEC-7b）：非本应用页面的导航拦下；window.open 一律不让自己的窗口
// 变成任意网页的容器——http(s) 交系统浏览器打开，其余直接拒。
function hardenWebContents(win, tag) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) {
      shell.openExternal(url).catch(() => {});
      console.log(`[${tag}] 新窗口请求交给系统浏览器：${url}`);
    }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (isOwnPageUrl(url)) return;
    event.preventDefault();
    console.log(`[${tag}] 拦下非本应用页面的导航：${url}`);
  });
}

// 出问题要看得见：页面加载失败、渲染进程抛错都转发到主进程 stderr
function attachDiagnostics(win, tag) {
  rememberWindow(win);        // 本应用的窗口都从这里登记（高权 IPC 的可信发送方，SEC-7a）
  hardenWebContents(win, tag);   // 导航/新窗口收口（SEC-7b）
  win.webContents.on('did-fail-load', (_event, code, description, url) => {
    console.error(`[${tag}] 页面加载失败 ${code} ${description} ${url}`);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error(`[${tag}] 渲染进程退出`, details && details.reason);
  });
  win.webContents.on('console-message', (...args) => {
    const params = args[1];
    if (params && typeof params === 'object') {
      if (params.level === 'error') {
        console.error(`[${tag}] 渲染层报错: ${params.message} (${params.sourceId}:${params.lineNumber})`);
      }
      return;
    }
    if (Number(params) >= 2) {
      console.error(`[${tag}] 渲染层报错: ${args[2]} (${args[4]}:${args[3]})`);
    }
  });
  win.once('ready-to-show', () => console.log(`[${tag}] 已就绪`));
}

// Dock 的诊断日志：打包后的程序没有 stdout，「开机后 Dock 不显示」这类问题以前只能靠猜。
// 首帧门禁走了哪条路、看门狗看到什么，全部落盘到 %APPDATA%\DeskBasket\dock.log
// （与 viz.log 同一套路，上限 128KB，超了清空重写）。
function dockLog(text) {
  try {
    const file = path.join(app.getPath('userData'), 'dock.log');
    try {
      if (fs.statSync(file).size > 128 * 1024) fs.writeFileSync(file, '');
    } catch (_) {
      /* 还没有日志文件 */
    }
    fs.appendFileSync(file, `${new Date().toTimeString().slice(0, 8)} ${text}\n`);
  } catch (_) {
    /* 写日志失败不影响功能 */
  }
}

// 状态载荷（PE-7）：broadcastState 与 state:get 共用一份字段。
// 只留渲染层确有读者的：settings（各页都读）、displays（settings.js 的显示器下拉）。
// theme / desktop / platform / autostartSupported grep 过 src/renderer 无人读——
// 页面配色走 prefers-color-scheme（跟 nativeTheme）、平台信息走 autostart:get——删掉。
function statePayload() {
  return { settings, displays: displaySummaries(), focus: { active: focusActive, manual: settings?.focus_manual === true }, hotkey: { key: dockHotkeyRegistered, registered: Boolean(dockHotkeyRegistered) } };
}

function broadcastState() {
  const payload = statePayload();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('state:changed', payload);
  }
}

function findBasket(id) {
  return basketModel.findBasket(settings.baskets, id);
}

function replaceBasket(basket) {
  basket = { ...basket, pinned: (basket.pinned || []).filter(p => (basket.items || []).some(item => basketfiles.samePath(item, p))) };
  basketScanCache.delete(basket.id);
  settings.baskets = settings.baskets.map((item) => (item.id === basket.id ? basket : item));
  persist();
  return basket;
}

// ---------------------------------------------------------------- 剪贴板（真文件）
//
// Electron 的 clipboard 模块只能放文本/图片，放不了资源管理器认的文件列表（CF_HDROP），
// 所以复制/粘贴真文件这两步交给一次性 PowerShell。走行式输出，不依赖编码。

const POWERSHELL_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

const PS_CLIP_COPY = `
$ErrorActionPreference = 'Stop'
$paths = $env:DESKBASKET_CLIP_PATHS -split "\n" | Where-Object { $_ }
if (-not $paths) { [Console]::Out.WriteLine('EMPTY'); exit }
Set-Clipboard -Path $paths
[Console]::Out.WriteLine('OK ' + $paths.Count)
`;

// 路径用 base64 传回来：控制台输出编码（GBK/代码页）在 -EncodedCommand + 隐藏窗口下
// 靠不住，连 [Console]::OutputEncoding = UTF8 都会抛"句柄无效"——与 shellIcons 同一个坑。
const PS_CLIP_PASTE = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms | Out-Null
$data = [System.Windows.Forms.Clipboard]::GetDataObject()
if ($null -eq $data -or -not $data.GetDataPresent([System.Windows.Forms.DataFormats]::FileDrop)) {
    [Console]::Out.WriteLine('EMPTY'); exit
}
$effect = 2
if ($data.GetDataPresent('Preferred DropEffect')) {
    $stream = $data.GetData('Preferred DropEffect')
    if ($stream) {
        $bytes = New-Object byte[] 4
        [void]$stream.Read($bytes, 0, 4)
        $effect = [BitConverter]::ToInt32($bytes, 0)
    }
}
[Console]::Out.WriteLine('EFFECT ' + $effect)
foreach ($p in $data.GetData([System.Windows.Forms.DataFormats]::FileDrop)) {
    [Console]::Out.WriteLine('FILE ' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($p)))
}
`;

// 一次性 PowerShell：8 秒没回来就放弃（剪贴板被别的程序占着时会卡）
function runPowerShell(script, env = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(
        POWERSHELL_EXE,
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64')
        ],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }
      );
    } catch (error) {
      resolve({ ok: false, out: '', err: String((error && error.message) || error) });
      return;
    }
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    const finish = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (_) {
        /* 可能已退出 */
      }
      finish({ ok: false, out, err: (err + ' (超时)').trim() });
    }, 8000);
    child.on('error', (error) => finish({ ok: false, out, err: String((error && error.message) || error) }));
    child.on('close', () => finish({ ok: true, out, err }));
  });
}

// 筐的文件目录（3.3.0 起）：每个筐在磁盘上有一个真实文件夹，加进来的文件会被移动进去，
// 从此归筐所有 —— 原始位置删掉也照样打得开。边界见 src/main/basketfiles.js 的文件头。
function basketRoot() {
  return settings.basket_dir || basketfiles.DEFAULT_DIR;
}

// 给筐定目录：已经定过的沿用（改筐名不挪目录，免得把文件搬来搬去）
function resolveBasketDir(basket, taken) {
  if (basket.dir) return basket.dir;
  const name = basketfiles.uniqueName(basketfiles.sanitizeFolderName(basket.name), taken);
  return path.join(basketRoot(), name);
}

// 除了这个筐，还有谁在引用这些路径：Dock 的条目 ＋ 别的筐的条目。
// 被别处引用着的文件只复制不移动 —— 搬走会把那边弄坏。
function protectedKeysFor(basketId) {
  const keys = new Set();
  for (const item of settings.dock_items || []) keys.add(basketfiles.keyOf(item));
  for (const basket of settings.baskets) {
    if (!basket || basket.id === basketId) continue;
    for (const item of basket.items || []) keys.add(basketfiles.keyOf(item));
  }
  return keys;
}

// 往筐里加东西：先把文件搬进筐目录，再把**筐里的那份**登记进清单。
// mode 缺省按"拖进来 = 移动"处理（Dock/别的筐在用的自动降级成复制）；粘贴会显式传。
// 搬不动的（被占用）原样保留源文件并如实报数，绝不让"东西不知去向"。
let basketAddQueue = Promise.resolve();
let basketAddActive = false;
function addPathsToBasket(basket, paths, tag, options = {}) {
  const work = basketAddQueue.then(async () => {
    basketAddActive = true;
    try { return await addPathsToBasketNow(findBasket(basket.id) || basket, paths, tag, options); }
    finally { basketAddActive = false; }
  });
  basketAddQueue = work.catch(() => {});
  return work;
}
async function addPathsToBasketNow(basket, paths, tag, { mode, onTransfer, onPrepared } = {}) {
  const list = (paths || []).filter(Boolean);
  const failed = [];
  const transfers = [];
  const notes = [];
  let next = basket;
  let added = 0;
  let moved = 0;
  let copied = 0;
  let dir = '';
  let note = '';

  if (list.length) {
    const taken = new Set(
      settings.baskets.filter((item) => item.dir).map((item) => path.basename(item.dir))
    );
    dir = resolveBasketDir(basket, taken);
    try {
      basketfiles.ensureDir(dir);
    } catch (error) {
      // 目录建不起来（盘不在、没权限）：什么都不动，照旧登记原路径并说明白
      dir = '';
      note = '筐的文件夹建不起来（' + basketfiles.errorText(error) + '）：文件未移动，也未登记';
      console.log(`[basket] ${note}`);
    }
  }

  if (!dir && list.length) return { added: 0, total: basket.items.length, moved: 0, copied: 0, transfers, failed: list.map(item => ({ name: path.basename(item), reason: note || '筐目录不可用，文件未移动' })), note };
  const protect = protectedKeysFor(basket.id);
  for (const item of list) {
    let target = item;
    if (dir) {
      // 已经在筐目录里的不用搬；源文件都不在了就别登记死条目（页面上不会再有灰色残影）
      if (basketfiles.isInside(dir, item)) {
        target = item;
      } else if (!fs.existsSync(item)) {
        failed.push({ name: path.basename(item), reason: '源文件不存在' });
        target = '';   // 源文件都没了：不登记死条目（页面上不会再有灰色残影）
      } else {
        // 拖进来/加进来默认是"移动"；被 Dock 或别的筐引用着的只复制，免得把那边弄坏。
        // 剪贴板粘贴会显式给 mode（剪切=移动、复制=复制），但保护规则两种模式都生效。
        let useMode = mode || 'move';
        if (useMode === 'move' && protect.has(basketfiles.keyOf(item))) useMode = 'copy';
        const result = await basketfiles.placeInto(dir, item, { mode: useMode, onPrepared });
        if (result.ok) {
          if (result.action === 'move') moved += 1;
          else copied += 1;
          target = result.dest;
          const stat = fs.statSync(result.dest);
          const transfer = { from: item, to: result.dest, moved: result.action === 'move', identity: { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino } };
          transfers.push(transfer);
          if (onTransfer) onTransfer(transfer);
          if (result.note) notes.push({ name: path.basename(item), reason: result.note });
          if (result.note) console.log(`[basket] ${result.note}：${item}`);
        } else {
          failed.push({ name: path.basename(item), reason: result.error });
          target = ''; // 失败不登记为已收纳
        }
      }
    }
    if (!target) continue;
    const outcome = basketModel.addItem(next, target);
    if (outcome.result === 'added') {
      next = outcome.basket;
      added += 1;
    }
  }

  const saved = replaceBasket({ ...next, dir: dir || next.dir || '' });
  console.log(
    `[basket] ${tag}：登记 ${added} 条（移入 ${moved}、复制 ${copied}、失败 ${failed.length}）` +
      `→ 现有 ${saved.items.length} 条` + (saved.dir ? `，目录 ${saved.dir}` : '')
  );
  for (const problem of failed) {
    console.log(`[basket] 没能移进筐：${problem.name} —— ${problem.reason}`);
  }
  syncDock();
  prewarmBasketIcons();
  return { added, total: saved.items.length, moved, copied, failed, note, notes, dir: saved.dir, transfers };
}

// 老条目归位：把筐里还引用着外部路径的条目搬进筐目录。
// 幂等 —— 已经躺在筐目录里的直接跳过，所以每次启动跑一遍即可（上次没搬成的这次会重试）。
// 源文件已经不在了的保持原样（页面上照旧显示成缺失），绝不删登记。
async function migrateBasketFiles() {
  const taken = new Set(settings.baskets.filter(b => b.dir).map(b => path.basename(b.dir)));
  let moved = 0, copied = 0;
  const failed = [];
  for (const id of settings.baskets.map(b => b.id)) {
    let basket = findBasket(id);
    if (!basket) continue;
    let dir = basket.dir;
    if (!dir) {
      const name = basketfiles.uniqueName(basketfiles.sanitizeFolderName(basket.name), taken);
      dir = path.join(basketRoot(), name); taken.add(name);
      basket = replaceBasket({ ...basket, dir });
    }
    try { basketfiles.ensureDir(dir); }
    catch (error) { console.log('[basket] 目录不可用，保留原路径：' + basketfiles.errorText(error)); continue; }
    const protect = protectedKeysFor(id);
    for (const item of [...basket.items]) {
      const decision = basketfiles.moveDecision({ item, dir, protectKeys: protect, exists: fs.existsSync(item) });
      if (decision.action === 'inside' || decision.action === 'missing') continue;
      const result = await basketfiles.moveInto(dir, item, { protect: decision.action === 'copy' ? new Set([basketfiles.keyOf(item)]) : null });
      if (result.action === 'move' || result.action === 'copy') {
        if (result.action === 'move') moved++; else copied++;
        const current = findBasket(id);
        if (!current) continue;
        replaceBasket({ ...current,
          items: current.items.map(p => basketfiles.samePath(p, item) ? result.dest : p),
          pinned: (current.pinned || []).map(p => basketfiles.samePath(p, item) ? result.dest : p)
        });
      } else if (result.action === 'failed') failed.push({ basket: basket.name, name: path.basename(item), reason: result.error });
    }
  }
  if (moved || copied || failed.length) console.log('[basket] 老条目归位：移入 ' + moved + '、复制 ' + copied + '、失败 ' + failed.length);
  return { moved, copied, failed };
}

// 筐视图的扫描缓存（PE-1）：弹窗每 2 秒轮询 basket:get，每次对每个条目做
// existsSync/statSync 太贵。筐目录自身的 mtime 就是"里面增删过没有"的凭证：
// 没变、清单也没变 → 直接复用上次的逐条结果；变了才重扫（清残影的语义不变，
// 依旧在全量扫描那一次里 replaceBasket→persist）。筐目录不可用时不走缓存（老路径）。
// 注意：登记在筐目录**之外**的老条目被外部删除不会改目录 mtime，会晚一拍才变灰，
// 点「清理失效项」（basket:prune，仍逐条 existsSync）会立刻纠正。
const basketScanCache = new Map();   // basketId -> { stamp, keys, entries }

function sameItemList(items, cachedKeys) {
  const list = items || [];
  if (list.length !== cachedKeys.length) return false;
  for (let i = 0; i < list.length; i += 1) {
    if (basketfiles.keyOf(list[i]) !== cachedKeys[i]) return false;
  }
  return true;
}

// 把一个筐转成渲染层直接可用的视图：带上每个条目是否存在、是不是目录
function basketView(basket) {
  if (basket?.id) basket = findBasket(basket.id); // await 过的旧对象不能把撤销前清单写回来
  if (!basket) return null;
  let dirReady = false;
  if (basket.dir) { try { fs.readdirSync(basket.dir); dirReady = true; } catch (_) {} }
  // 目录 mtime：一次 stat 代替逐条 existsSync（PE-1）。读不到就当不可缓存。
  let stamp = '';
  if (dirReady) {
    try {
      stamp = String(fs.statSync(basket.dir).mtimeMs);
    } catch (_) {
      stamp = '';
    }
  }
  const cached = basketScanCache.get(basket.id);
  if (
    stamp &&
    cached &&
    cached.stamp === stamp &&
    sameItemList(basket.items, cached.keys)
  ) {
    return { ...basket, entries: cached.entries };
  }

  // 文件管理器里删掉的条目：清单里直接消失（不留灰色残影）。只在筐目录本身 accessible 时才清：
  // 盘不在/目录被占用时整筐都不能动，免得一次误判把清单清光。清掉的只是登记，磁盘本来就没这个文件了。
  if (dirReady) {
    const { items, removed } = basketModel.dropMissing(basket.items, item => {
      try { fs.statSync(item); return true; } catch (error) { return !['ENOENT', 'ENOTDIR'].includes(error.code); }
    });
    if (removed.length) {
      basket = replaceBasket(basketModel.updateItems(basket, items));
      console.log(`[basket] 「${basket.name}」清掉 ${removed.length} 条已不存在的登记`);
    }
  }
  const entries = (basket.items || []).map((item) => {
    let exists = false;
    let isDir = false;
    try {
      const stat = fs.statSync(item);
      exists = true;
      isDir = stat.isDirectory();
    } catch (_) {
      exists = false;
    }
    return { path: item, name: path.basename(item) || item, exists, isDir };
  });
  if (stamp) {
    basketScanCache.set(basket.id, {
      stamp,
      keys: (basket.items || []).map((item) => basketfiles.keyOf(item)),
      entries
    });
  } else {
    basketScanCache.delete(basket.id);   // 目录不可用：不留会误导下次的旧缓存
  }
  return { ...basket, entries };
}

function ensureBasket() {
  if (settings.baskets.length) return settings;
  const created = basketModel.createBasket([], '桌面文件筐');
  settings.baskets = created.baskets;
  persist();
  return settings;
}

// ------------------------------------------------------------------ 深浅色主题（#1）
//
// 页面配色按深色主题写；完全透明模式下，浅色壁纸上压浅色字会看不清。
// theme_mode=auto 时读桌面壁纸算平均亮度来决定深浅；也可在设置里手动固定 dark/light。
//
// 只读取，绝不写：壁纸路径从注册表读，用 nativeImage 解码后缩到很小算亮度，缓存到
// 路径+修改时间，避免每次轮询都重新解码。取不到壁纸就退回深色（与历史行为一致）。

// Windows 壁纸文件路径。slideshow（多张）会带多个 NUL 分隔，只取第一张；非 Windows 返回 null。
// reg.exe 的输出编码跟着控制台代码页走（zh-CN 是 GBK），直接按 utf8 解会把中文路径读成乱码——
// 所以两种解码都试，取**文件真的存在**的那一份：乱码解出来的路径必然 existsSync 失败，不会误伤。
function wallpaperPath() {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Control Panel\\Desktop', '/v', 'Wallpaper'],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const texts = [];
    try {
      texts.push(out.toString('utf8'));
    } catch (_) {
      /* 解码失败：跳过这一种 */
    }
    try {
      texts.push(new TextDecoder('gbk').decode(out));
    } catch (_) {
      /* 没有 GBK 支持（非中文机器/精简 ICU）：跳过 */
    }
    for (const text of texts) {
      const match = /Wallpaper\s+REG_SZ\s+(.+?)(?:\r?\n|$)/i.exec(text);
      if (!match) continue;
      const first = match[1].split('\0')[0].trim();
      if (first && fs.existsSync(first)) return first;
    }
    return null;
  } catch (_) {
    return null;
  }
}

// reg 结果的保鲜期（PE-4）：壁纸路径只在用户换壁纸时才变，这么短的 TTL 足以挡掉
// 「display-metrics-changed 连发 / 来回切 theme_mode」这类一串 applyTheme，
// 又不至于让换壁纸后的深浅色判断迟到超过这几秒。
const WALLPAPER_REG_TTL_MS = 5000;

function wallpaperLuminance() {
  const now = Date.now();
  let file = wallpaperCache.file;
  // 命中：保鲜期内直接用上次 reg 查到的路径（连"查过、没有"也命中，免得失败时反复 spawn）；
  // miss：过了保鲜期，或存的壁纸文件已经不在了（换过/被删）→ 重查注册表
  if (now - wallpaperCache.regAt >= WALLPAPER_REG_TTL_MS || (file && !fs.existsSync(file))) {
    file = wallpaperPath();
    wallpaperCache = { key: '', luminance: null, file: file || '', regAt: now };
  }
  if (!file) return null;
  let stamp = '';
  try {
    stamp = String(fs.statSync(file).mtimeMs);
  } catch (_) {
    return null;
  }
  const cacheKey = `${file}|${stamp}`;
  if (wallpaperCache.key === cacheKey) return wallpaperCache.luminance;
  let luminance = null;
  try {
    const image = nativeImage.createFromPath(file);
    if (!image.isEmpty()) {
      const small = image.resize({ width: 32, height: 32 });   // 缩到 32×32 足够估平均亮度
      const size = small.getSize();
      luminance = theme.luminanceFromRgba(small.toBitmap(), size.width, size.height);
    }
  } catch (_) {
    luminance = null;
  }
  wallpaperCache = { ...wallpaperCache, key: cacheKey, luminance };
  return luminance;
}

// 解析并应用主题：设置 nativeTheme.themeSource（让系统材质/滚动条/原生菜单跟着变），
// 更新 resolvedTheme。返回是否发生变化（变了才需要广播）。
function applyTheme() {
  const next = theme.resolveTheme(settings.theme_mode, wallpaperLuminance());
  if (nativeTheme.themeSource !== next) {
    try {
      nativeTheme.themeSource = next;
    } catch (_) {
      /* 个别平台/版本不支持：忽略即可，页面配色跟随系统深浅色（nativeTheme 的媒体查询） */
    }
  }
  const changed = resolvedTheme !== next;
  resolvedTheme = next;
  return changed;
}

// ------------------------------------------------------------------ 多显示器（#9）
//
// 默认 primary：Dock/弹窗/改名窗都落在主屏（与旧行为一致）。
// 可设 mouse（光标所在屏）或按 getAllDisplays 下标的整数。单屏机器上三者等价。

function displaySummaries() {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((display, index) => ({
    index,
    id: display.id,
    bounds: display.bounds,
    label: `${display.bounds.width}×${display.bounds.height}`,
    primary: display.id === primaryId
  }));
}

// 当前 Dock 该用的那块屏（一个真实 Electron Display 对象，含 bounds/workArea）。
function activeDisplay() {
  const primaryId = screen.getPrimaryDisplay().id;
  const list = screen.getAllDisplays().map((display) => ({
    ...display,
    primary: display.id === primaryId
  }));
  const chosen = dockmodel.pickDisplay(list, settings.dock_display, screen.getCursorScreenPoint());
  return chosen || screen.getPrimaryDisplay();
}

// ------------------------------------------------------------------ 快捷方式解析与图标

function readShortcutCached(target) {
  const key = store.pathKey(target);
  if (shortcutCache.has(key)) return shortcutCache.get(key);
  let info = null;
  try {
    info = shell.readShortcutLink(target);
  } catch (_) {
    info = null;
  }
  cacheSet(shortcutCache, key, info);
  return info;
}

// .url 文件是 INI：IconFile= 一行指向图标；%SystemRoot% 之类环境变量展开
function iconFileFromUrl(target) {
  const extract = (text) => {
    const match = /^[ \t]*IconFile[ \t]*=[ \t]*(.+)$/gim.exec(text);
    if (!match) return null;
    const raw = match[1].trim();
    if (!raw) return null;
    const expanded = raw.replace(/%([^%]+)%/g, (_all, name) => process.env[name] || '');
    return expanded || null;
  };
  try {
    const buffer = fs.readFileSync(target);
    // UTF-16 BOM 先按 utf16le 读，否则按 utf8
    if (buffer[0] === 0xff && buffer[1] === 0xfe) {
      const found = extract(buffer.toString('utf16le'));
      if (found) return found;
    }
    return extract(buffer.toString('utf8'));
  } catch (_) {
    return null;
  }
}

// 快捷方式自己声明的落点 / 图标位置（.lnk 来自 readShortcutLink，.url 来自 IconFile）
function declaredIconSource(target) {
  const lowered = String(target).toLowerCase();
  if (lowered.endsWith('.lnk')) {
    const link = readShortcutCached(target);
    return link ? { target: link.target, icon: link.icon } : null;
  }
  if (lowered.endsWith('.url')) return { target: '', icon: iconFileFromUrl(target) };
  return null;
}

function iconExists(candidate) {
  try {
    return fs.existsSync(candidate);
  } catch (_) {
    return false;
  }
}

async function electronIcon(target, size) {
  try {
    const image = await app.getFileIcon(target, { size: size >= 48 ? 'large' : 'normal' });
    if (image && !image.isEmpty()) return image.toDataURL();
  } catch (_) {
    /* 取不到就走下一个候选来源 */
  }
  return '';
}

// 依次尝试候选来源，第一个拿到图标的即为结果（候选顺序见 shellIcons.iconSources）：
// 快捷方式先让 Windows shell 解析——Explorer 显示什么就显示什么；Electron 只兜底。
async function iconFor(target, size = 48) {
  const key = `${size}:${store.pathKey(target)}`;
  if (iconCache.has(key)) return iconCache.get(key);
  // 非 Windows：app.getFileIcon 就是系统原生文件图标，直接用
  if (process.platform !== 'win32') {
    const dataUrl = await electronIcon(target, size);
    cacheSet(iconCache, key, dataUrl);
    return dataUrl;
  }
  const sources = shellIcons.iconSources(target, declaredIconSource(target), iconExists);
  let dataUrl = '';
  for (const source of sources) {
    dataUrl =
      source.kind === 'shell'
        ? await shellIcons.iconDataUrl(source.path, shellIcons.ICON_PX)
        : await electronIcon(source.path, size);
    if (dataUrl) break;
  }
  // 空结果**不进缓存**：拖入文件的那一拍抽取可能临时失败（搬移还没落定/管线忙），
  // 缓存了 '' 这条目就永久灰脸、重开弹窗都救不回来；不缓存则下次请求自动重试
  if (dataUrl) cacheSet(iconCache, key, dataUrl);
  return dataUrl;
}

// 系统虚拟项（此电脑 / 回收站）的图标与打开方式。它们没有磁盘路径：
// 图标让 shell 按解析名换成 PIDL 去取（固定 128px，渲染层按需缩放），
// 打开交给 ShellExecute 的 shell: URI。
// 「开始菜单」的图标：Windows 四格窗标没有 shell 来源，内置一张 Win11 风格的 SVG
// （四格圆角 ＋ 上浅下深的蓝色渐变——纯平面色块和旁边的系统原图放一起会显生）。
const START_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">' +
    '<defs>' +
      '<linearGradient id="g" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0" stop-color="#4FC3F7"/>' +
        '<stop offset="0.55" stop-color="#2196F3"/>' +
        '<stop offset="1" stop-color="#0D5BD4"/>' +
      '</linearGradient>' +
    '</defs>' +
    '<rect x="5.5" y="5.5" width="18" height="18" rx="3.5" fill="url(#g)"/>' +
    '<rect x="24.5" y="5.5" width="18" height="18" rx="3.5" fill="url(#g)"/>' +
    '<rect x="5.5" y="24.5" width="18" height="18" rx="3.5" fill="url(#g)"/>' +
    '<rect x="24.5" y="24.5" width="18" height="18" rx="3.5" fill="url(#g)"/>' +
  '</svg>';
const START_ICON_DATA_URL = 'data:image/svg+xml;utf8,' + encodeURIComponent(START_ICON_SVG);

// 非 Windows 没有系统天气应用可取图标：内置一张太阳＋云的 SVG 兜底
const WEATHER_FALLBACK_ICON_DATA_URL =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">' +
      '<circle cx="19" cy="19" r="10" fill="#FDB813"/>' +
      '<g fill="#ECEFF4">' +
        '<ellipse cx="30" cy="30" rx="11" ry="7.5"/>' +
        '<ellipse cx="21" cy="32" rx="8" ry="6"/>' +
      '</g>' +
    '</svg>'
  );

function specialIconFor(id) {
  const special = specials.findSpecial(id);
  if (!special) return Promise.resolve('');
  if (id === specials.WINDOWS_ID) return Promise.resolve(START_ICON_DATA_URL);
  if (process.platform !== 'win32') {
    return Promise.resolve(id === specials.WEATHER_ID ? WEATHER_FALLBACK_ICON_DATA_URL : '');
  }
  // 答不出就排一次补拉：渲染层只问这一次，拿到空串就摆占位图，不会自己再问。
  // 补拉成功走 sendSpecialIcon 广播，dock.js 收到直接换 img.src。
  // 回收站另有看门狗在盯着状态变化，这条只兜「启动时抽不出来」这种情况。
  const answer = askShellForSpecialIcon(id, special);
  answer.then((dataUrl) => {
    if (!dataUrl) scheduleSpecialIconRetry(id);
  });
  return answer;
}

function askShellForSpecialIcon(id, special) {
  // 回收站：看门狗正在现拉新图就等它一下（上限 2 秒），首屏直接拿到新状态，
  // 不会先闪一张按天缓存里的旧图再被广播换掉；超时才退回缓存，广播稍后照样会来。
  if (id === 'recyclebin' && recycleIconPending) {
    const raced = Promise.race([
      recycleIconPending.catch(() => ''),
      new Promise((resolve) => setTimeout(() => resolve(''), RECYCLE_WAIT_FRESH_MS))
    ]);
    return raced.then((dataUrl) => dataUrl || shellIcons.parsingNameIconDataUrl(special.parsingName, 96));
  }
  return shellIcons.parsingNameIconDataUrl(special.parsingName, 96);
}

// ---------------------------------------------------------------- 回收站图标的「空 / 满」
//
// 回收站图标是状态相关的（空/满两张不同，shell 按当前状态现给），但 shellIcons 的
// 虚拟项缓存按天失效——当天第一问是什么状态，之后一整天 Dock 上都是那张图；在
// 资源管理器里删东西/清空，主进程也全然不知（真机报障：图标答不出「回收站里到底
// 有没有文件」，取证见对应批次的提交说明）。
//
// 修法把「探状态」与「取图」拆开：
//   - 探：每秒 recyclebin.probeToken() 扫一遍各盘 $Recycle.Bin\SID 目录的 mtime
//     （目录里增删 $R/$I 子文件都会顶到 mtime），几次 stat、不起进程，没变就到此为止；
//   - 取：变了才 { fresh: true } 让 shell 现拉一张（绕过按天缓存、写回缓存），
//     拿到后广播 special:icon-changed，Dock 渲染层直接换 img.src（不整块重画）。
const RECYCLE_WATCH_MS = 1000;      // 探测节拍：本机 26 个盘符全扫实测 2ms，1 秒绰绰有余
const RECYCLE_RETRY_MS = 2000;      // 现拉失败（PowerShell 起不来/超时）后的补拉间隔
const RECYCLE_MAX_RETRIES = 3;      // 连败上限：不无限起进程，下一次状态变化重置预算
const RECYCLE_WAIT_FRESH_MS = 2000; // special:icon 等在途现拉的上限（见 specialIconFor）
let recycleWatchTimer = null;
let recycleWatchToken = '';         // 上次探测的 token（空串 = 看门狗没在跑）
let recycleIconPending = null;      // 正在现拉的那张（首屏 special:icon 会等它）
let recycleIconAgain = false;       // 拉取途中状态又变了一次：这张回来立刻补拉
let recycleIconRetryTimer = null;
let recycleIconRetries = 0;

// 把现拉到的新图广播给各窗口（做法同天气快照；目前只有 Dock 页面有读者）
function sendSpecialIcon(id, dataUrl) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('special:icon-changed', { id, dataUrl });
  }
}

// 补拉一次：连败到上限就歇着，等下一次状态变化（recycleWatchTick）重置预算
function scheduleRecycleRetry() {
  if (recycleIconRetries >= RECYCLE_MAX_RETRIES) return;
  recycleIconRetries += 1;
  if (recycleIconRetryTimer) return;
  console.log(`[recyclebin] 现拉图标失败，第 ${recycleIconRetries} 次补拉排在 ${RECYCLE_RETRY_MS}ms 后`);
  recycleIconRetryTimer = setTimeout(() => {
    recycleIconRetryTimer = null;
    refreshRecycleIcon().catch(() => {});
  }, RECYCLE_RETRY_MS);
}

// 现拉一张回收站图标并广播。同一时刻只拉一张：拉取途中状态又变就记个「回头再补」，
// 等这张回来立刻再拉，不叠着起 PowerShell。
function refreshRecycleIcon() {
  if (recycleIconPending) {
    recycleIconAgain = true;
    return recycleIconPending;
  }
  const special = specials.findSpecial('recyclebin');
  if (!special) return Promise.resolve('');
  recycleIconPending = (async () => {
    try {
      const dataUrl = await shellIcons.parsingNameIconDataUrl(special.parsingName, shellIcons.ICON_PX, {
        fresh: true
      });
      if (!dataUrl) {
        scheduleRecycleRetry();   // 手里那张还对的图原样留着（fresh 失败不写缓存）
        return '';
      }
      recycleIconRetries = 0;
      sendSpecialIcon('recyclebin', dataUrl);
      console.log('[recyclebin] 已现拉新图标并广播给 Dock（绕过按天缓存）');
      return dataUrl;
    } catch (_) {
      scheduleRecycleRetry();
      return '';
    }
  })();
  const done = recycleIconPending;
  return done
    .finally(() => {
      recycleIconPending = null;
      if (recycleIconAgain) {
        recycleIconAgain = false;
        refreshRecycleIcon().catch(() => {});
      }
    })
    .then(() => done);
}

// 一拍探测：token 变了（任何盘的回收站目录有增删）才现拉
function recycleWatchTick() {
  if (!recycleWatchTimer) return;   // 已被撤下 Dock / 正在退出
  let token = '';
  try {
    token = recyclebin.probeToken();
  } catch (_) {
    return;   // 探测整体失败不致命，下一拍再试
  }
  if (token === recycleWatchToken) return;
  recycleWatchToken = token;
  recycleIconRetries = 0;   // 状态变了 = 重试预算重置
  refreshRecycleIcon().catch(() => {});
}

function startRecycleWatch() {
  if (process.platform !== 'win32') return;
  stopRecycleWatch();
  try {
    recycleWatchToken = recyclebin.probeToken();
  } catch (_) {
    recycleWatchToken = '';
  }
  recycleIconRetries = 0;
  // 启动先现拉一次：把「按天缓存」里可能是旧状态的那张当场顶掉，
  // 而不是等回收站下一次有动静（specialIconFor 会等这张，首屏不闪旧图）
  refreshRecycleIcon().catch(() => {});
  recycleWatchTimer = setInterval(recycleWatchTick, RECYCLE_WATCH_MS);
}

function stopRecycleWatch() {
  if (recycleWatchTimer) clearInterval(recycleWatchTimer);
  recycleWatchTimer = null;
  if (recycleIconRetryTimer) clearTimeout(recycleIconRetryTimer);
  recycleIconRetryTimer = null;
  recycleWatchToken = '';
  recycleIconRetries = 0;
}

// ---------------------------------------------------------------- shell 虚拟项图标的补拉
//
// 真机报障：此电脑 / 回收站 / 天气三个 shell 虚拟项同时破图（只剩占位图），重启 Dock 才恢复。
// 两个原因叠在一起，缺一个都修不好：
//   1. 缓存侧——抽取失败时把空串写进了 shellIcons 的内存缓存，之后每次请求都命中空串、
//      永远不再问 shell。已修：失败不写 memory，改记带 TTL 的负缓存自动放行重试。
//   2. 触发侧——渲染层每个图标只问一次（dock.js），拿到空串就摆占位图，
//      唯一的恢复途径是主进程广播 special:icon-changed，而 dock.js 还直接忽略空 dataUrl。
//      回收站本来就有补拉（scheduleRecycleRetry），此电脑与天气没有，于是永远没人再问。
// 这里给剩下的 shell 虚拟项补上同一套形状：失败 → 隔 SPECIAL_RETRY_MS 重试 →
// 拿到就广播，渲染层直接换 img.src（不整块重画，理由同 applyWeather）。
const SPECIAL_RETRY_MS = RECYCLE_RETRY_MS;      // 沿用补拉间隔
const SPECIAL_MAX_RETRIES = RECYCLE_MAX_RETRIES; // 沿用连败上限
const specialIconRetries = new Map();           // id -> 已用掉的补拉次数
const specialIconRetryTimers = new Map();       // id -> 定时器句柄

function scheduleSpecialIconRetry(id) {
  const used = specialIconRetries.get(id) || 0;
  if (used >= SPECIAL_MAX_RETRIES) return;
  if (specialIconRetryTimers.has(id)) return;   // 已在排队，不叠第二个
  specialIconRetries.set(id, used + 1);
  console.log(`[special] ${id} 图标抽取失败，第 ${used + 1}/${SPECIAL_MAX_RETRIES} 次补拉排在 ${SPECIAL_RETRY_MS}ms 后`);
  const timer = setTimeout(() => {
    specialIconRetryTimers.delete(id);
    const special = specials.findSpecial(id);
    if (!special) return;
    // 不走 fresh：负缓存只挡普通请求，fresh 语义是「缓存一概不算」。
    // 这里要的就是「按正常路径重新问一次 shell」——失败已经不入 memory，重新问必然真问。
    shellIcons
      .parsingNameIconDataUrl(special.parsingName, shellIcons.ICON_PX)
      .then((dataUrl) => {
        if (!dataUrl) {
          scheduleSpecialIconRetry(id);   // 再败就再排，连败到上限就歇着
          return;
        }
        specialIconRetries.delete(id);    // 成功：预算清零，下次再坏从头来
        sendSpecialIcon(id, dataUrl);
        console.log(`[special] ${id} 补拉成功，已广播给 Dock`);
      })
      .catch(() => scheduleSpecialIconRetry(id));
  }, SPECIAL_RETRY_MS);
  specialIconRetryTimers.set(id, timer);
}

function stopSpecialIconRetries() {
  for (const timer of specialIconRetryTimers.values()) clearTimeout(timer);
  specialIconRetryTimers.clear();
  specialIconRetries.clear();
}

// 打开开始菜单：模拟按一下 Win 键（keybd_event 注入，全局生效，不需要窗口焦点）。
// Ctrl+Esc 也等价，但真 Win 键连带搜索体验更完整。
const PS_START_MENU = `
$ErrorActionPreference = 'Stop'
Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);' -Name K -Namespace DB | Out-Null
[DB.K]::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 30
[DB.K]::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)
`;

async function openStartMenu() {
  if (process.platform !== 'win32') return { ok: false, error: '开始菜单仅 Windows 支持' };
  const res = await runPowerShell(PS_START_MENU);
  if (!res.ok) return { ok: false, error: (res.err || '打不开开始菜单').trim() };
  return { ok: true, error: '' };
}

async function openSpecial(id) {
  const special = specials.findSpecial(id);
  if (!special) return { ok: false, error: '未知的系统图标' };
  // 先用解析名打开（openPath 会回一个错误字符串，能拿到真实成败），失败再试 shell: URI
  const message = await shell.openPath(special.parsingName);
  if (!message) return { ok: true, error: '' };
  try {
    await shell.openExternal(special.openUri);
    return { ok: true, error: '' };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error || message) };
  }
}

// 点击 Dock 快捷方式时的落点：快捷方式指向文件夹（或拖进来的本来就是文件夹）就弹窗
function resolveDirTarget(target) {
  try {
    if (fs.statSync(target).isDirectory()) return target;
  } catch (_) {
    return null;
  }
  return null;
}

function dirTargetForShortcut(target) {
  const direct = resolveDirTarget(target);
  if (direct) return direct;
  const lowered = String(target).toLowerCase();
  if (lowered.endsWith('.lnk')) {
    const link = readShortcutCached(target);
    if (link && link.target) {
      const resolved = resolveDirTarget(link.target);
      if (resolved) return resolved;
    }
  }
  return null;
}

// ------------------------------------------------------------------ 天气
//
// 数据源 Open-Meteo（免费、免注册、不要 API Key）：城市名 → 坐标 → 当前天气 ＋ 未来几天。
// 取数必须在主进程：各页面的 CSP 是 default-src 'self'，渲染层发不出网络请求。
// 结果存成一份常驻快照广播出去，Dock 图标下面那行气温与悬浮卡片都读它。
//
// 取天气失败一律**不弹窗**：保留上一次的数据，只把错误记进快照、日志里记一条。
const WEATHER_REFRESH_MS = 15 * 60 * 1000;   // 15 分钟刷一次（实时性够用，又不至于频繁打接口）
const WEATHER_CARD_CHECK_MS = 50;            // 悬浮卡片"鼠标还在不在"的轮询间隔（要「移开就收」，50ms 内必须发现离开）
const WEATHER_CARD_CLOSE_MS = 160;           // 卡片退场：weather.html 的 .closing 淡出 140ms ＋ 20ms 消息送达余量（AN-4）

function weatherCity() {
  // 空 = 自动按网络位置判断（见 weather.resolveAutoPlace）：多数人不必去设置里填城市
  return settings.weather_city || '';
}

// 天气应用装着没有：问 shell 要它的图标，拿得到就说明系统里有这个应用。
// 图标本来就在 Dock 预热的那批里，这里等于白拿（拿不到就是被卸载了，点击退到网页版）。
async function weatherAppInstalled() {
  try {
    const url = await shellIcons.parsingNameIconDataUrl(
      specials.WEATHER_APP_URI,
      shellIcons.ICON_PX
    );
    return Boolean(url);
  } catch (_) {
    return false;
  }
}

// 渲染层要的那份天气（还没取到时给一份空壳，页面照样画得出来）
function weatherPayload() {
  if (!weatherSnapshot) {
    return {
      ok: false,
      city: weatherCity(),
      auto: !weatherCity(),
      place: null,
      current: null,
      days: [],
      updatedAt: 0,
      error: '',
      installed: null
    };
  }
  return weatherSnapshot;
}

function sendWeather() {
  const payload = weatherPayload();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('weather:changed', payload);
  }
}

async function refreshWeather(force = false) {
  if (weatherRefreshPending) return weatherRefreshPending;
  const city = weatherCity();
  weatherRefreshPending = (async () => {
    try {
      if (force || !weatherPlace || weatherPlace.city !== city) {
        // 填了城市就按名字查；留空则自动定位（IP → 城市名 → 中文坐标）
        const place = city
          ? await weatherModel.resolveCity(city)
          : await weatherModel.resolveAutoPlace();
        weatherPlace = { ...place, city };
      }
      const data = await weatherModel.fetchForecast(weatherPlace);
      // 「今天/明天/后天」在这里就算好：渲染层只负责把 label 印出来，
      // 周几的换算只存在于 weather.dayLabel 一处（那边有单测）
      const today = data.current.date || (data.days[0] ? data.days[0].date : '');
      weatherSnapshot = {
        ok: true,
        city,
        auto: Boolean(weatherPlace.auto),
        place: { name: weatherPlace.name, label: weatherPlace.label },
        current: data.current,
        days: data.days.map((day) => ({ ...day, label: weatherModel.dayLabel(day.date, today) })),
        updatedAt: Date.now(),
        error: '',
        installed: await weatherAppInstalled()
      };
      weatherLastError = '';
      console.log(
        `[weather] ${weatherPlace.label} ${data.current.temperature}° ${data.current.text}` +
          (weatherPlace.auto ? '（自动定位）' : '')
      );
    } catch (error) {
      const message = String((error && error.message) || error || '取天气失败');
      // 同一条错误只记一次：断网时每 15 分钟刷一次，别把日志刷满
      if (message !== weatherLastError) {
        weatherLastError = message;
        console.log(`[weather] 取「${city || '自动定位'}」的天气失败：${message}`);
      }
      weatherSnapshot = {
        ok: false,
        city,
        auto: !city,
        // 这次失败了也留着上次的数据与城市名：一次网络抖动不该让气温凭空消失
        place: weatherSnapshot ? weatherSnapshot.place : null,
        current: weatherSnapshot ? weatherSnapshot.current : null,
        days: weatherSnapshot ? weatherSnapshot.days : [],
        updatedAt: weatherSnapshot ? weatherSnapshot.updatedAt : 0,
        error: message,
        installed: weatherSnapshot ? weatherSnapshot.installed : null
      };
    } finally {
      weatherRefreshPending = null;
    }
    sendWeather();
    return weatherSnapshot;
  })();
  return weatherRefreshPending;
}

function startWeatherRefresh() {
  if (weatherRefreshTimer) clearInterval(weatherRefreshTimer);
  refreshWeather().catch(() => {});
  weatherRefreshTimer = setInterval(() => {
    refreshWeather().catch(() => {});
  }, WEATHER_REFRESH_MS);
}

function stopWeatherRefresh() {
  if (weatherRefreshTimer) clearInterval(weatherRefreshTimer);
  weatherRefreshTimer = null;
}

// 子进程"起完就不管"：explorer 代劳打开 shell: 时用得到，错误一律折成 false
function spawnDetached(exe, args) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true });
    } catch (_) {
      resolve(false);
      return;
    }
    child.once('error', () => resolve(false));
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}

// 点 Dock 上的天气图标 = 打开 Windows 自带的天气应用。
// 三层兜底：AppsFolder 解析名（与本机开始菜单里点它等价）→ 让 explorer 代劳
// → MSN 天气网页（应用被卸载/系统精简掉时）。
async function openWeatherApp() {
  const special = specials.findSpecial(specials.WEATHER_ID);
  if (!special) return { ok: false, error: '天气项没注册' };
  if (!(await weatherAppInstalled())) {
    try {
      await shell.openExternal(special.webFallback);
      return { ok: true, error: '' };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }
  const message = await shell.openPath(special.openUri);
  if (!message) return { ok: true, error: '' };
  if (await spawnDetached('explorer.exe', [special.openUri])) return { ok: true, error: '' };
  return { ok: false, error: message };
}

// 卡片锚在天气图标上方：与文件夹弹窗同一套算法（左右不出屏、顶部留边）
function weatherCardGeometry(anchorCenterX, size) {
  const display = activeDisplay();
  const bounds = dockWindow && !dockWindow.isDestroyed() ? dockWindow.getBounds() : null;
  // 锚在图标行上沿，不是带放大余量的窗口上沿（U-1 连带：余量变大后卡片整体飘高）
  const anchor = bounds
    ? dockmodel.dockContentBounds(bounds, settings.dock_icon_size, settings.dock_magnify)
    : null;
  return dockmodel.popupGeometry(
    display.workArea,
    anchor,
    anchorCenterX,
    size,
    POPUP_EDGE_GAP,
    POPUP_DOCK_GAP
  );
}

function stopWeatherCardWatch() {
  if (weatherCardPollTimer) clearInterval(weatherCardPollTimer);
  weatherCardPollTimer = null;
}

// 取消进行中的退场（重新悬停/窗口没了时用，AN-4）
function stopWeatherCardHide() {
  if (weatherCardHideTimer) {
    clearTimeout(weatherCardHideTimer);
    weatherCardHideTimer = null;
  }
  weatherCardHiding = false;
}

function hideWeatherCard() {
  weatherCardWanted = false;
  weatherIconScreenX = null;
  stopWeatherCardWatch();
  const win = weatherCardWindow;
  if (!win || win.isDestroyed() || !win.isVisible()) {
    stopWeatherCardHide();   // 没在显示：把可能残留的退场状态一并清掉
    return;
  }
  if (weatherCardHiding) return;   // 已经在收了：别叠第二发（防重入）
  weatherCardHiding = true;
  // 先让卡片播退场：weathercard.js 收到后摘 .ready 加 .closing，卡片自己淡出。
  // 渲染层回执不了（preload 没有为天气卡留回执通道，不能动 preload.js），
  // 所以用与 CSS 等长的对齐时延让主进程到点再 hide（窗口销毁有守卫）。
  try {
    win.webContents.send('weather:changed', { ...weatherPayload(), closing: true });
  } catch (_) {
    /* 页面可能还没就绪：直接走下面的隐藏 */
  }
  const closeMs = settings && settings.reduce_motion ? 0 : WEATHER_CARD_CLOSE_MS;
  if (weatherCardHideTimer) clearTimeout(weatherCardHideTimer);
  weatherCardHideTimer = setTimeout(() => {
    weatherCardHideTimer = null;
    weatherCardHiding = false;
    const card = weatherCardWindow;
    // 期间又悬停上了（weatherCardWanted 真）就别藏：退场被 showWeatherCard 取消过，
    // 这里只是兜底再确认一次
    if (card && !card.isDestroyed() && card.isVisible() && !weatherCardWanted) {
      card.hide();
      scheduleWeatherCardIdleRelease();
    }
  }, closeMs);
}

// 天气卡也一样：藏起来不等于不占内存。闲置一分钟就销毁，下次悬停重建
// （页面很小、数据在主进程里现成，重建几乎看不出延迟）。
function clearWeatherCardIdleRelease() {
  if (weatherCardIdleTimer) {
    clearTimeout(weatherCardIdleTimer);
    weatherCardIdleTimer = null;
  }
}

function scheduleWeatherCardIdleRelease() {
  clearWeatherCardIdleRelease();
  if (!settings || (!settings.low_memory && settings.idle_release === false)) return;
  weatherCardIdleTimer = setTimeout(() => {
    weatherCardIdleTimer = null;
    const card = weatherCardWindow;
    if (!card || card.isDestroyed()) return;
    if (card.isVisible() || weatherCardWanted) return;
    console.log('[weather] 空闲释放：销毁隐藏的天气卡窗口（回收内存）');
    weatherCardWindow = null;
    weatherCardPainted = false;
    try {
      card.destroy();
    } catch (_) {
      /* 已经没了 */
    }
  }, settings.low_memory ? 3000 : WEATHER_CARD_IDLE_RELEASE_MS);
}

// 鼠标必须停在「天气图标格子」或「卡片」上——离开就收，没有任何宽限（领导要求：一旦移开就消失）。
// 图标→卡片的穿行不会踏空：卡片锚在图标中心、比格子宽得多（正常布局下横向包住图标格子），
// 纵向两块在图标行上沿相接（卡片底边 16px 包络压进图标行区 22px），直线/斜线过去都落在其中一块里。
// 这条轮询同时兜住「Dock 自动收起把卡片留在屏幕中间」：Dock 一滑走，鼠标不在这些矩形里，卡片跟着收。
function startWeatherCardWatch() {
  if (weatherCardPollTimer) return;
  weatherCardPollTimer = setInterval(() => {
    const win = weatherCardWindow;
    if (!win || win.isDestroyed() || !win.isVisible()) {
      stopWeatherCardWatch();
      return;
    }
    const point = screen.getCursorScreenPoint();
    // 图标格子：中心 x 由 showWeatherCard 记下；纵向用剪掉放大余量带后的图标行范围
    let onIcon = false;
    if (weatherIconScreenX !== null && dockWindow && !dockWindow.isDestroyed()) {
      const row = dockmodel.dockContentBounds(
        dockWindow.getBounds(),
        settings.dock_icon_size,
        settings.dock_magnify
      );
      const cell = {
        x: weatherIconScreenX - settings.dock_icon_size / 2,
        y: row.y,
        width: settings.dock_icon_size,
        height: row.height
      };
      onIcon = dockmodel.pointNearBounds(point, cell, 16);
    }
    const onCard = dockmodel.pointNearBounds(point, win.getBounds(), 16);
    const mouse = mouseState.poll();
    const observed = mouse.pointer ? screen.screenToDipPoint(mouse.pointer) : null;
    const current = observed && Math.abs(observed.x - point.x) <= 12 && Math.abs(observed.y - point.y) <= 12;
    const cardExposed = process.platform !== 'win32' ||
      (mouse.known && current && mouse.rootHandle === windowLayer.handleOf(win));
    if ((onIcon && dockCanInteract()) || (onCard && cardExposed)) return;
    hideWeatherCard();   // 一离开就收：50ms 轮询发现 ＋ 160ms 淡出 ≈ 210ms 内消失
  }, WEATHER_CARD_CHECK_MS);
}

function ensureWeatherCardWindow(size) {
  if (weatherCardWindow && !weatherCardWindow.isDestroyed()) return weatherCardWindow;
  const win = winFactory.createWeatherCardWindow({
    width: size.width,
    height: size.height,
    title: `${APP_NAME} 天气`
  });
  weatherCardWindow = win;
  weatherCardPainted = false;
  attachDiagnostics(win, 'weather');
  winFactory.loadPage(win, 'weather.html', settings.reduce_motion ? { rm: 1 } : undefined);
  win.on('closed', () => {
    if (weatherCardWindow === win) weatherCardWindow = null;
    stopWeatherCardWatch();
    stopWeatherCardHide();   // 窗口没了，退场定时器也别留（AN-4）
    clearWeatherCardIdleRelease();
  });
  // 页面画出第一帧再浮出来：不然会闪一下空白卡片。
  // 期间鼠标可能已经离开（weatherCardWanted 变 false），那就干脆不显示。
  win.once('ready-to-show', () => {
    weatherCardPainted = true;
    if (weatherCardWindow !== win || win.isDestroyed()) return;
    if (!weatherCardWanted) return;
    win.showInactive();
    startWeatherCardWatch();
  });
  return win;
}

// 鼠标靠近 Dock 上的天气图标：在图标上方浮出未来天气卡片（只读，不抢焦点）
function showWeatherCard(anchorCenterX) {
  if (!dockCanInteract() || !settings.dock_specials.includes(specials.WEATHER_ID)) return false;
  // 自动收起模式下 Dock 收着的时候它贴在屏幕外，别把卡片也跟着摆到屏幕外去
  if (settings.dock_auto_hide && !dockRevealed) return false;
  const days = weatherSnapshot && weatherSnapshot.days ? weatherSnapshot.days.length : 0;
  const size = weatherModel.cardSize(days || weatherModel.FORECAST_DAYS);
  const spot = weatherCardGeometry(Number(anchorCenterX) || 0, size);
  if (!spot) return false;
  weatherCardWanted = true;
  // 记下图标中心的屏幕 x：离开判定只认这个格子（图标宽 ±16 呼吸）与卡片两块，一移开就收
  weatherIconScreenX =
    (dockWindow && !dockWindow.isDestroyed() ? dockWindow.getBounds().x : spot.x) +
    (Number(anchorCenterX) || 0);
  stopWeatherCardHide();   // 正在退场又被悬停上：取消退场，别让旧定时器把窗口藏掉（AN-4）
  clearWeatherCardIdleRelease();   // 同理：刚被销毁/正要销毁的也要撤回，下面 ensure 会重建
  const win = ensureWeatherCardWindow(size);
  win.setBounds(spot);
  if (weatherCardPainted) {
    win.showInactive();
    // 重播进场：推一份不带 closing 的快照让页面走"摘 .ready → reflow → 加 .ready"（AN-4）
    try {
      win.webContents.send('weather:changed', weatherPayload());
    } catch (_) {
      /* 页面还没就绪：首帧由页面自己的 getWeather 负责 */
    }
    startWeatherCardWatch();
  }
  return true;
}

// ------------------------------------------------------------------ 窗口：Dock

function dockSize() {
  const display = activeDisplay();
  // Dock 条目 = 系统虚拟项（此电脑/回收站）＋筐（文件夹）＋快捷方式
  const count =
    settings.dock_items.length +
    settings.dock_specials.length +
    Math.max(1, settings.baskets.length);
  const layout = dockmodel.dockLayout(count, settings.dock_icon_size, display.bounds.width, DOCK_PADDING, settings.dock_magnify);
  return { width: layout.width, height: layout.height };
}

function dockTargetGeometry() {
  const display = activeDisplay();
  const size = dockSize();
  // 贴任务栏上沿，再往上抬 dock_bottom_gap：贴死底边时自动隐藏的任务栏一冒头就盖住图标
  const anchor = dockmodel.bottomAnchor(
    display.workArea,
    display.bounds,
    settings.dock_bottom_gap
  );
  return dockmodel.revealedGeometry(display.bounds, size, dockmodel.EDGE_BOTTOM, 0, anchor);
}

function applyDockGeometry() {
  if (!dockWindow || dockWindow.isDestroyed()) return;
  // 收起状态下别把它拽回底边（比如改了图标大小触发几何重算时）
  const target =
    !settings.dock_auto_hide || dockRevealed ? dockTargetGeometry() : dockHiddenGeometry();
  // 走滑动而不是瞬移：改图标大小/离底边距离时看得见它是"挪"过去的
  slideDockTo(target);
}

// ------------------------------------------------------------------ Dock 自动收起
//
// 领导要求 Dock「只在桌面上显示，不浮在其他程序上面」。
// 真正的"桌面层"（窗口位于壁纸之上、所有应用窗口之下）在这台机器上做不到：
// 实测四种 SetWindowPos 插入点都会让窗口被壁纸盖住或掉到桌面层之下（"可见但看不见"），
// 与上一版 BLOCKED.md 里 Qt 的结论一致。
//
// 所以改用收放：鼠标不在 Dock 附近时把它滑到屏幕外，需要时碰一下底边就滑出来。
// 效果上它不会挡着任何窗口，而判定只用屏幕坐标（Electron 自带，不需要任何系统调用）。
const DOCK_WATCH_MS = 180;
const DOCK_SLIDE_STEPS = 8;
const DOCK_SLIDE_STEP_MS = 18;
const DOCK_PEEK_PX = 1;      // 收起时留一条发丝在屏幕内，避免窗口完全离屏
const DOCK_HOT_ZONE_PX = 8;  // 底边感应带厚度：太薄不好瞄（任务栏自己也占着底边）

let dockWatchTimer = null;
let dockSlideTimer = null;
let dockRevealed = true;
let dockLeftAt = 0;

function dockHiddenGeometry() {
  const display = activeDisplay();
  return dockmodel.hiddenGeometry(display.bounds, dockSize(), dockmodel.EDGE_BOTTOM, DOCK_PEEK_PX);
}

// 平滑滑动到目标位置（逐帧改窗口 y，做出"滑出/收起"的手感）
//
// 滑出（往屏内、y 变小）用 easeOutBack：中段它会大于 1，位置先冲过目标一点点再收回，
// "啪"地弹到位。但 easeOutBack 的标准过冲约是距离的 10%——Dock 滑出距离 130~200px，
// 就是 13~20px，太夸张；所以按 REVEAL_OVERSHOOT_DAMP 打折，只留 ~4%（5~8px）的一下。
// 收起（往屏外）仍用纯缓出：收尾干脆，不弹。reduce_motion 开着直接一步到位。
//
// 进度按 performance.now() 实时算（AN-5），定时器只当节拍：被同步 IO 卡一拍时
// 整段不会跟着拖长，只是那一拍跨过去；末帧仍精确落在目标位置上。
const DOCK_SLIDE_STEPS_BACK = 12;       // 带过冲要多给几帧才看得出"冲过头再收回"
const REVEAL_OVERSHOOT_DAMP = 0.4;      // 过冲幅度打折：eased 超过 1 的那部分 × 0.4

function slideDockTo(target) {
  if (!dockWindow || dockWindow.isDestroyed()) return;
  clearInterval(dockSlideTimer);
  dockSlideTimer = null;
  const from = dockWindow.getBounds();
  if (from.y === target.y && from.x === target.x &&
      from.width === target.width && from.height === target.height) return;
  if (settings.reduce_motion) {
    dockWindow.setBounds(target);
    return;
  }
  const revealing = target.y < from.y;   // 从屏幕外往回滑出
  const steps = revealing ? DOCK_SLIDE_STEPS_BACK : DOCK_SLIDE_STEPS;
  const startAt = performance.now();
  const duration = steps * DOCK_SLIDE_STEP_MS;   // 名义总时长：进度 = 真实经过时间 / 它
  dockSlideTimer = setInterval(() => {
    if (!dockWindow || dockWindow.isDestroyed()) {
      clearInterval(dockSlideTimer);
      dockSlideTimer = null;
      return;
    }
    const t = Math.min(1, (performance.now() - startAt) / duration);   // clamp 0..1
    let eased;
    if (revealing) {
      const raw = dockmodel.easeOutBack(t);
      eased = raw > 1 ? 1 + (raw - 1) * REVEAL_OVERSHOOT_DAMP : raw;
    } else {
      eased = 1 - Math.pow(1 - t, 3);   // 缓出：收尾干脆
    }
    const y = t >= 1 ? target.y : from.y + (target.y - from.y) * eased;   // 末态必须精确落在目标上
    dockWindow.setBounds({
      x: target.x,
      y: Math.round(y),
      width: target.width,
      height: target.height
    });
    if (t >= 1) {
      clearInterval(dockSlideTimer);
      dockSlideTimer = null;
    }
  }, DOCK_SLIDE_STEP_MS);
}

function cursorNearDock() {
  if (!dockWindow || dockWindow.isDestroyed()) return false;
  const display = activeDisplay();
  const point = screen.getCursorScreenPoint();
  // 抬起来之后，Dock 底边与屏幕底边之间那条缝也算"在附近"：鼠标从底边往上移过去时
  // 不能中途判定成"离开"而收起来
  const pad = 6 + Math.max(0, settings.dock_bottom_gap || 0);
  if (dockmodel.pointNearBounds(point, dockWindow.getBounds(), pad)) return true;
  // 天气悬浮卡片算 Dock 的一部分：鼠标从天气图标往上移去看预报时，
  // 既不能让 Dock 收走，也不能让卡片跟着消失
  if (
    weatherCardWindow &&
    !weatherCardWindow.isDestroyed() &&
    weatherCardWindow.isVisible() &&
    dockmodel.pointNearBounds(point, weatherCardWindow.getBounds(), 16)
  ) {
    return true;
  }
  return dockmodel.isHotZone(point, display.bounds, dockmodel.EDGE_BOTTOM, DOCK_HOT_ZONE_PX);
}

function tickDockAutoHide() {
  if (!dockWindow || dockWindow.isDestroyed()) return;
  if (!settings.dock_enabled || focusActive || dockManuallyHidden) return;
  if (!settings.dock_auto_hide) {
    // 常驻显示：一直贴在底边
    if (!dockRevealed) {
      dockRevealed = true;
      slideDockTo(dockTargetGeometry());
    }
    return;
  }
  if (cursorNearDock()) {
    dockLeftAt = 0;
    if (!dockRevealed) {
      dockRevealed = true;
      slideDockTo(dockTargetGeometry());
      // 自动隐藏的任务栏会在光标贴底边时弹出来，并且它自己会重新置顶；
      // 这里把 Dock 再抬到最前，否则刚滑出来就被任务栏盖住。
      setDockTopmost(true);
    }
    return;
  }
  if (!dockRevealed) return;
  if (!dockLeftAt) {
    dockLeftAt = Date.now();
    return;
  }
  if (Date.now() - dockLeftAt >= settings.dock_hide_delay_ms) {
    dockRevealed = false;
    dockLeftAt = 0;
    // 弹窗跟着 Dock 一起收——但"正拖着东西 / 光标还赖在弹窗或桌面上"时例外。
    // 自动收起模式下 Dock 400ms 就滑走，比弹窗自己的 900ms 离开判定还早：
    // 用户点开弹窗、走去桌面抓文件，第一段路就足够让 Dock 收起，
    // 不豁免的话弹窗会被这条路先收掉，拖到地方已经没有落点了（真机复现过）。
    if (!popupAutoCloseBlocked()) closeFolderPopup('Dock 收起');
    hideWeatherCard();   // Dock 都要滑走了，挂在它上面的天气卡片跟着收
    slideDockTo(dockHiddenGeometry());
  }
}

function startDockAutoHide() {
  if (dockWatchTimer) clearInterval(dockWatchTimer);
  dockWatchTimer = setInterval(tickDockAutoHide, DOCK_WATCH_MS);
}

// ------------------------------------------------------------------ Dock 鼠标穿透
//
// Dock 是一扇**比看得见的图标大得多**的透明窗口：顶上那条"悬停放大余量"按当前档位就有
// 100+px（见 dockmodel.dockHeadroom），整块矩形又都压在桌面上。透明不等于穿透——Chromium
// 只按窗口矩形派发鼠标，于是矩形里的桌面图标既点不到、也框不进选择框（用户报的就是这个）。
//
// Windows 用页面上报的可见区域设置原生窗口形状。系统直接分发点击，即使远程触控没有先移动
// 鼠标，图标也能收到第一次按下。页面没画好或原生形状不可用时，仍走整窗穿透和悬停命中。
//
// forward 那一项不能省：穿透之后窗口收不到任何鼠标消息，页面也就永远不知道指针已经挪到
// 图标上了——forward 让 Chromium 继续把 mousemove 送进页面，命中测试才有的可测。
//
// 两条补充，都是真机会露馅的场合：
//   1) 拖拽：穿透的窗口在 OLE 眼里根本不存在（WindowFromPoint 跳过它），往 Dock 上拖文件
//      会直接落到桌面。所以按住左键期间（mouseState 报 held）只要光标还在窗口里，就把鼠标
//      接回来当落点；
//   2) 光标不动：窗口滑到静止的光标底下、条目重排之后都不会产生 mousemove，这时靠这一拍
//      把光标位置推给页面补一次命中测试（页面自己判断"刚有过移动就别采信"）。
const DOCK_HIT_TEST_MS = 80;
const DOCK_DRAG_WATCH_PAD = 200;   // 光标进到 Dock 外这么大一圈就把鼠标侦察起来（给拖拽留出预热时间）
const DOCK_MOVE_EPSILON = 6;       // 一拍（80ms）里位移超过这么多像素才算"在动"
let dockHitTimer = null;
let dockPointerNear = false;       // 上一拍光标在不在 Dock 附近（只在"刚离开"那一拍做回收）
let dockPointerInside = false;     // 上一拍光标在不在窗口里（离开那一拍要通知页面复位）
let dockPointerMoving = false;     // 上一拍光标有没有明显移动（侦察进程预热期当"可能在拖拽"的替身）
let dockLastPoint = null;
let dockWatchAt = 0;               // 上一次去"问鼠标侦察起没起"的时间（节流用）
let dockDragArmed = false;         // 这一轮按住里光标动过 = 在拖东西（纯点击按下去不会移动）

// 开合穿透。状态记在窗口对象上：Dock 关掉再打开会换一扇新窗口，新窗口默认是"吃鼠标"的，
// 必须重新下发一次（挂在模块变量上会误判成"已经穿透过了"而跳过）。
function setDockClickThrough(ignore) {
  if (!dockWindow || dockWindow.isDestroyed()) return;
  const want = Boolean(ignore);
  if (dockWindow.__ignoreMouse === want) return;
  try {
    dockWindow.setIgnoreMouseEvents(want, { forward: true });
    dockWindow.__ignoreMouse = want;
  } catch (_) {
    /* 个别平台没有这个 API：退化成老样子（整窗吃鼠标），功能不受影响 */
  }
}

// Dock 的「图标行」矩形：窗口顶上那条放大余量（按当前档位就有 100+px）只是给悬停放大留的
// 空白，**不算 Dock 的地盘**。拖拽落点只认这一条带——把文件拖到图标上方那片空白松手时，
// 用户的意思是"放在桌面上"，不该被 Dock 吃掉（真机反馈：音乐律动条就浮在那条带里，
// 拖过去松手文件会莫名其妙被加进 Dock）。
const DOCK_DROP_PAD = 12;   // 行上沿放宽一点：瞄准图标边缘时不至于太苛刻

function dockRowBounds(bounds) {
  const headroom = dockmodel.dockHeadroom(settings.dock_icon_size, settings.dock_magnify);
  const top = bounds.y + headroom - DOCK_DROP_PAD;
  return {
    x: bounds.x,
    y: top,
    width: bounds.width,
    height: Math.max(0, bounds.y + bounds.height - top)
  };
}

function setDockNativeShape(win, rects, dropBounds = null, force = false) {
  if (win.__dockShapeFailed) return false;
  const dropTop = dropBounds ? dockRowBounds(dropBounds).y - dropBounds.y : null;
  const drop = dropBounds && {
    x: 0, y: Math.max(0, dropTop), width: dropBounds.width,
    height: dropBounds.height - Math.max(0, dropTop)
  };
  const dropKey = drop && `${drop.y}:${drop.width}:${drop.height}`;
  const previous = win.__dockNativeShape;
  if (!force && previous?.rects === rects && previous.dropKey === dropKey) return true;
  const shape = drop && drop.height > 0 ? [...rects, drop] : rects;
  // Electron 把空数组解释为取消裁剪。页面暂时没有可见内容时，用窗外区域表示空形状。
  try {
    win.setShape(shape.length ? shape : [{ x: -1, y: -1, width: 1, height: 1 }]);
    win.__dockNativeShape = { rects, dropKey };
    return true;
  } catch (error) {
    win.__dockShapeFailed = true;
    win.__dockNativeShape = null;
    try { win.setShape([]); } catch (_) { /* 不支持原生形状 */ }
    dockLog(`native shape unavailable: ${error.message}`);
    setDockClickThrough(true);
    return false;
  }
}

// 按住左键 + 光标在 Dock 图标行里 = 多半正把文件往 Dock 上拖。这一拍窗口必须是"活的"，
// 否则拖到地方没有落点（穿透窗口收不到 OLE 的 DragEnter）。
//
// 但"按着"不等于"在拖"：点在桌面图标上时窗口还穿透得好好的，这一刻要是把鼠标抢过来，
// 双击的第二下就被吞了。所以多一道 arm——**这一轮按住期间光标动过**才算拖拽。
// 拖东西一定在动（要么正在往这边拖，要么停在落点上等松手，那时已经 arm 过了）；
// 单纯点一下按下去不会移动。侦察进程刚起、还没报第一行（grace）时 poll 报的就是 held，
// 同一套判据照样成立。
function dockDragHeld() {
  if (!dockWindow || dockWindow.isDestroyed()) return false;
  if (!dockDragArmed || !dockCanInteract()) return false;
  // 只认图标行：顶上那条空白带拖拽期间保持穿透，文件会落到底下的桌面
  return dockmodel.pointNearBounds(screen.getCursorScreenPoint(), dockRowBounds(dockWindow.getBounds()), 2);
}

// 把光标位置（窗口内坐标）推给页面。坐标是 DIP，与页面 CSS 像素 1:1（窗口没有缩放），
// 直接 elementFromPoint 就能用；传 null = 指针已经离开窗口，页面据此复位命中判定与放大联动。
function sendDockPointer(point) {
  if (!dockWindow || dockWindow.isDestroyed()) return;
  try {
    dockWindow.webContents.send('dock:pointer', point);
  } catch (_) {
    /* 页面还没就绪：下一拍再说 */
  }
}

// 报数新鲜度：侦察进程每 125ms 报一次，主进程每 80ms 问一次，所以"报数比当前光标旧一拍"
// 是常态，不是异常。以前拿 12px 的坐标差当新鲜度代理（≈ 96px/s 就判失败），光标只要正常
// 划过 Dock，每 125ms 就有一两拍被判成"不可交互" → sendDockPointer(null) → 页面把悬停联动
// 清零 → 图标缩回去，下一拍又放大，真机上就是一抽一抽。现在新鲜度只看报数时间戳，坐标差
// 只用来排掉"光标已经瞬移到别处、这份无遮挡结论明显失效"的情况（正常划过远不到 160px）。
const DOCK_POINTER_MAX_AGE_MS = 400;
const DOCK_POINTER_MAX_DRIFT = 160;

// 坐标落在窗口矩形里不代表 Dock 可见；穿透转发会越过遮挡窗口发送 mousemove。
function dockCanInteract() {
  if (focusActive || dockManuallyHidden) return false;
  if (!dockWindow || dockWindow.isDestroyed() || !settings.dock_enabled ||
      !dockWindow.isVisible() || dockWindow.isMinimized() || !dockRevealed) return false;
  if (process.platform !== 'win32') return true;
  const mouse = mouseState.poll();
  if (!mouse.known || !mouse.dockExposed || !mouse.pointer) return false;
  if (!Number.isFinite(mouse.at) || Date.now() - mouse.at > DOCK_POINTER_MAX_AGE_MS) return false;
  const observed = screen.screenToDipPoint(mouse.pointer);
  const current = screen.getCursorScreenPoint();
  return Math.abs(observed.x - current.x) <= DOCK_POINTER_MAX_DRIFT &&
         Math.abs(observed.y - current.y) <= DOCK_POINTER_MAX_DRIFT;
}

function tickDockClickThrough() {
  if (focusActive || dockManuallyHidden) { setDockClickThrough(true); sendDockPointer(null); return; }
  if (!dockWindow || dockWindow.isDestroyed() || !settings.dock_enabled) return;
  const now = Date.now();
  const point = screen.getCursorScreenPoint();
  const bounds = dockWindow.getBounds();
  const nativeShape = dockWindow.__dockNativeShape;
  if (nativeShape) setDockClickThrough(!dockRevealed);
  const near = dockmodel.pointNearBounds(point, bounds, DOCK_DRAG_WATCH_PAD);
  const inside = dockmodel.pointNearBounds(point, bounds, 0);
  dockPointerMoving = Boolean(
    dockLastPoint &&
      Math.abs(point.x - dockLastPoint.x) + Math.abs(point.y - dockLastPoint.y) >= DOCK_MOVE_EPSILON
  );
  dockLastPoint = point;

  // 拖拽的 arm / 解除：按着期间动过就 arm，一松手立刻解除（见 dockDragHeld）
  const mouse = mouseState.poll();
  if (!mouse.held) dockDragArmed = false;
  else if (dockPointerMoving) dockDragArmed = true;

  // 全局鼠标侦察只在光标靠近 Dock 时才问：它是一套 PowerShell 小循环，平时（光标在别处）
  // 没必要养着；离开后交给 mouseState 自己的闲置回收（弹窗还开着时不动它，那边也在用）。
  // 靠近期间每 2s 拉一次：既把可能被别处回收掉的进程找回来，又不至于在 spawn 失败时
  // 每一拍都去试一遍（80ms 一次会变成起进程风暴）。
  if (near && now - dockWatchAt >= 2000) {
    dockWatchAt = now;
    mouseState.ensureRunning({ dockHandle: windowLayer.handleOf(dockWindow) });
  } else if (!near && dockPointerNear && (!popupWindow || popupWindow.isDestroyed() || !popupWindow.isVisible())) {
    mouseState.scheduleIdleStop();
  }
  dockPointerNear = near;

  if (!dockCanInteract()) {
    if (nativeShape) setDockNativeShape(dockWindow, nativeShape.rects);
    else setDockClickThrough(true);
    sendDockPointer(null);
    dockPointerInside = false;
    dockDragArmed = false;
    return;
  }

  // 拖拽优先：这一刻窗口要能接落点，哪怕光标正压在空白处
  if (dockDragHeld()) {
    if (nativeShape) setDockNativeShape(dockWindow, nativeShape.rects, bounds);
    else setDockClickThrough(false);
    return;
  }
  if (nativeShape) setDockNativeShape(dockWindow, nativeShape.rects);

  // 光标压根不在窗口里：直接回到穿透。页面这时收不到 mouseleave 的场合（窗口被滑走、
  // 页面刚重载、forward 不通）就靠这一条兜底，顺手让页面把放大联动也收掉。
  if (!inside) {
    if (!nativeShape) setDockClickThrough(true);
    if (dockPointerInside) sendDockPointer(null);
    dockPointerInside = false;
    return;
  }
  dockPointerInside = true;

  // 光标在窗口里：把位置推给页面补一次命中测试。指针静止时不会有 mousemove，窗口滑到
  // 它底下、条目重排之后，页面得靠这一拍重新认一次指针在谁头上（页面自己会判断
  // "刚有过 mousemove 就别采信"）。
  sendDockPointer({
    x: Math.round(point.x - bounds.x),
    y: Math.round(point.y - bounds.y)
  });
}

function startDockClickThrough() {
  if (dockHitTimer) clearInterval(dockHitTimer);
  dockHitTimer = setInterval(tickDockClickThrough, DOCK_HIT_TEST_MS);
}

// 「常驻显示」＝放到桌面层：可见、但不压在其他程序上面（见 windowLayer）。
// 「自动收起」＝置顶，这样滑出来时盖得住同样贴着底边的任务栏。
function applyDockLayerMode() {
  if (!dockWindow || dockWindow.isDestroyed()) return;
  const topmost = Boolean(settings.dock_auto_hide);
  setDockTopmost(topmost);
  // 常驻模式不再做「桌面层逐步下沉」：普通非置顶窗口的可观测行为与它一致
  // （桌面露出时可见、被窗口盖住时不可见），而那次外部 SetWindowPos 走链会把
  // Electron 的置顶/窗口树账本搞失同步——set 静默失效与
  // 「显示了但 DOM 鼠标事件为零」两个 bug 都是它触发的。真机实测详见 zorder.js 文件头。
  // if (!topmost) placeDockOnDesktopLayer(dockWindow);
}

// 抬到/放回最上面。两条路并用，各管一件事：
//   1) Electron 的 setAlwaysOnTop —— **输入靠它**：Chromium 派发鼠标事件用的是它自家的
//      aura 窗口树，只有 Electron 自己"真抬过"，渲染层才收得到输入（真机 CDP 实测：
//      外部 SetWindowPos 抬升画面正常、DOM 事件为零——用户报"能显示但点不动"的后半句）。
//      同步版 set(true) 在被「桌面层放置」打断过的窗口上会静默失效（内部置顶账本与真实
//      WS_EX_TOPMOST 位失同步，set(false)→set(true) 同一回合里下发也会被吞），
//      所以状态翻转那一拍先 false、隔一个事件循环回合再 true，强制账本重新下发；
//   2) zorder 助手的 SetWindowPos —— **可见性靠它**：上面那次 Electron 抬升在失同步的
//      窗口上可能不改真实样式位，外部直连 SetWindowPos 保证物理上真的置顶。
// 看门狗每拍只做便宜的重申（3s 一发，任务栏抢前排够用），账本重置只在翻转那一拍做一次。
let zorderSent = { on: null, at: 0 };
let dockLayerRevision = 0;

function setDockTopmost(topmost) {
  if (!dockWindow || dockWindow.isDestroyed()) return;
  const want = Boolean(topmost);
  const now = Date.now();
  if (zorderSent.on === want && now - zorderSent.at < 3000) return;
  const changed = zorderSent.on !== want;
  const win = dockWindow;
  const revision = ++dockLayerRevision;
  zorderSent = { on: want, at: now };
  try {
    if (want && changed) {
      dockWindow.setAlwaysOnTop(false, 'floating');
      setTimeout(() => {
        if (dockWindow !== win || win.isDestroyed() || revision !== dockLayerRevision || !zorderSent.on) return;
        try {
          dockWindow.setAlwaysOnTop(true, 'floating');
          dockWindow.moveTop();
        } catch (_) {
          /* 忽略 */
        }
      }, 30);
    } else {
      dockWindow.setAlwaysOnTop(want, 'floating');
      if (want) dockWindow.moveTop();
    }
  } catch (_) {
    /* 个别平台没有：忽略 */
  }
  zorder.ensureRunning();
  zorder.apply(windowLayer.handleOf(dockWindow), want).then((result) => {
    if (!result.ok) {
      console.log(`[dock] SetWindowPos 置顶失败 err=${result.err}（want=${want}）`);
    } else if (result.top !== want) {
      console.log(`[dock] SetWindowPos 置顶后核对不符：want=${want} 实际=${result.top}`);
    }
  });
}

function placeDockOnDesktopLayer(win) {
  windowLayer
    .placeOnDesktopLayer(win)
    .then((result) => {
      if (win.isDestroyed()) return;
      // 结果形如 'ABOVE_DESKTOP steps=...'；不是到位就把轨迹打出来，便于排查
      console.log(`[dock] 桌面层放置：${result || '（没做成）'}`);
    })
    .catch(() => {});
}

// 首次显示后补一次「表面刷新」。
//
// 真机现象：Dock 出来了，但窗口矩形里留着一块淡淡的半透明底（页面自己没画任何底色），
// 鼠标一靠近图标就消失——那一下真实鼠标消息让 Chromium 提交了新表面，DWM 才把旧的
// 合成缓存换掉。首帧门禁保证了"内容已画好"，但没保证 DWM 真的换了表面。
// 这里在 show 之后补齐三件事：让 DWM 重算窗口外观、走一次真实的重绘提交、重申 DWM
// 边框属性（部分驱动在窗口 show 时会把它重置回默认值）。
const DOCK_SURFACE_NUDGE_MS = 120;
let dockSurfaceTimer = null;

function nudgeDockSurface(win) {
  if (!win || win.isDestroyed()) return;
  if (dockSurfaceTimer) clearTimeout(dockSurfaceTimer);
  dockSurfaceTimer = setTimeout(() => {
    dockSurfaceTimer = null;
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    // ① 让 DWM 重算窗口外观（边框/阴影层）
    try { win.invalidateShadow(); } catch (_) { /* 个别平台没有：忽略 */ }
    // ② 走一次真实的重绘提交：鼠标移到左上角空白处（那里没有条目，不会触发放大）
    try { win.webContents.sendInputEvent({ type: 'mouseMove', x: 2, y: 2 }); } catch (_) { /* 正在销毁 */ }
    // ③ 抖一下图层 alpha：透明窗口是 layered window，改一次不透明度会让系统重建 alpha 层，
    //    残留的旧表面跟着被替换——真机上"鼠标一靠近图标就消失"走的正是同一条重建路径
    try {
      win.setOpacity(0.99);
      setTimeout(() => { try { if (!win.isDestroyed()) win.setOpacity(1); } catch (_) { /* 已销毁 */ } }, 40);
    } catch (_) { /* 平台不支持：忽略 */ }
    // ④ show 时部分驱动会把底色和 DWM 边框属性重置回默认值，都再重申一次
    try { win.setBackgroundColor('#00000000'); } catch (_) { /* 忽略 */ }
    windowFrame.clearBorder(win, dockLog);
    dockLog('surface nudge');
  }, DOCK_SURFACE_NUDGE_MS);
  if (typeof dockSurfaceTimer.unref === 'function') dockSurfaceTimer.unref();
}

// 所有显示入口共用：先过首帧门禁，再补表面刷新（四条路径：启动 / F9 / 退出专注 / 看门狗）
function showDockWindow(win) {
  if (!showDockWhenReady(win)) return false;
  nudgeDockSurface(win);
  return true;
}

function createDockWindow() {
  // 自动收起模式下直接建在屏幕外；如果鼠标本来就在底边附近，下一次 tick 会把它滑出来
  const autoHide = settings.dock_auto_hide;
  const rect = autoHide ? dockHiddenGeometry() : dockTargetGeometry();
  dockRevealed = !autoHide;
  const win = winFactory.createBehaviorWindow('floating', {
    ...rect,
    movable: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    // 常驻模式下不能置顶，否则会压在其他程序上面；它会被放到桌面层去
    alwaysOnTop: autoHide,
    skipTaskbar: true,
    focusable: false,   // 不抢焦点：点图标不打断当前应用的输入
    glass: false,       // Dock 永远完全透明，不跟随磨砂模式
    thickFrame: false,  // 固定透明 Dock 不需要 Windows 的原生边框/启动动画
    title: `${APP_NAME} Dock`
  });
  zorderSent = { on: null, at: 0 };
  dockLayerRevision += 1;
  attachDiagnostics(win, 'dock');
  // 明确清除系统材质，并在首次显示前重申透明背景；不靠改设置/等天气触发后续重绘。
  if (process.platform === 'win32') win.setBackgroundMaterial('none');
  win.setBackgroundColor('#00000000');
  // Win11 会沿窗口外沿描一圈 DWM 边框（透明窗口照样描，thickFrame:false 管不到它）。
  // 趁窗口还没 show 先把属性关掉，真机截图里那圈"透明边框"就是它，见 windowFrame.js。
  windowFrame.clearBorder(win, dockLog);
  win.webContents.on('did-start-loading', () => {
    if (dockWindow !== win || !win.__dockNativeShape) return;
    setDockClickThrough(true);
    win.setShape([]);
    win.__dockNativeShape = null;
  });
  prepareDockStartup(win, ipcMain, () => {
    // 只有首帧已经建立原生区域时，才让窗口直接接收点击。
    if (dockWindow === win) {
      if (win.__dockNativeShape && !focusActive && !dockManuallyHidden && dockRevealed) {
        setDockClickThrough(false);
      } else {
        setDockClickThrough(true);
      }
    }
    if (!focusActive && !dockManuallyHidden) showDockWindow(win);
    // 常驻模式的「桌面层下沉」已停用（见 applyDockLayerMode 里的说明：
    // 外部 SetWindowPos 走链会让 Electron 的置顶/窗口树账本失同步，peek 两个 bug 的总根源）
  }, { log: dockLog });
  winFactory.loadPage(win, 'dock.html');
  win.on('closed', () => {
    if (dockWindow === win) dockWindow = null;
  });
  return win;
}

// 启动看门狗（一次性，不常驻轮询）：首帧门禁已经带了超时兜底，但"放了行却没真显示"
// 在冷启动里确实出现过——DWM 忽略 showInactive、或开机自启的壁纸/小组件窗口压在
// 常驻 Dock（普通非置顶窗口）上面。开机后只查一次：窗口不在就重建，在但不可见就
// 重申一次显示与 z 序，两个分支都写 dock.log，下次开机直接看日志就能定性。
const DOCK_STARTUP_WATCH_MS = 4000;

function armDockStartupWatchdog(delay = DOCK_STARTUP_WATCH_MS) {
  const timer = setTimeout(() => {
    if (!settings.dock_enabled || focusActive || dockManuallyHidden) {
      dockLog('watchdog skip（关闭/专注/手动隐藏）');
      return;
    }
    if (!dockWindow || dockWindow.isDestroyed()) {
      dockLog('watchdog dock 窗口不存在 → 重建');
      syncDock();
      return;
    }
    const visible = dockWindow.isVisible();
    dockLog(`watchdog visible=${visible} paintReady=${dockWindow.__dockPaintReady} reason=${dockWindow.__dockReadyReason || '-'}`);
    if (visible) return;
    showDockWindow(dockWindow);
    try { dockWindow.moveTop(); } catch (_) { /* 个别平台没有：忽略 */ }
    dockLog(`watchdog 重申显示后 visible=${dockWindow.isVisible()}`);
  }, delay);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

// 把若干路径加进 Dock：重复的跳过，并从"移除过"的黑名单里解封（拖入、设置面板勾选、
// 文件选择器三条路都走这里，行为一致）
function addDockPaths(paths, from = '?') {
  let items = settings.dock_items;
  for (const item of paths || []) {
    const result = dockmodel.addItem(items, item);
    items = result.items;
    settings.dock_removed = dockmodel.removeItem(settings.dock_removed, item);
  }
  settings.dock_items = items;
  console.log(`[dock] 加入 ${(paths || []).length} 条（来源 ${from}）→ 现有 ${items.length} 条`);
  persist();
  syncDock();
  return items;
}

// 预取 Dock 里靠 shell 解析的图标（快捷方式与系统虚拟项）。从这里一次性发起，
// 避免渲染层逐条请求把同一批拆成好几个 PowerShell 进程——每次都重付一遍编译开销。
// 已有缓存时整批直接命中，等于空操作。
function prewarmDockIcons() {
  const jobs = [];
  for (const item of settings.dock_items) {
    if (String(item).toLowerCase().endsWith('.lnk')) {
      jobs.push(shellIcons.iconDataUrl(item, 96));
    }
  }
  for (const id of settings.dock_specials) {
    const special = specials.findSpecial(id);
    if (special) jobs.push(shellIcons.parsingNameIconDataUrl(special.parsingName, 96));
  }
  if (jobs.length) Promise.all(jobs).catch(() => {});
}

// 预热所有筐里条目的图标：这样第一次打开某个筐的弹窗时图标已经在缓存里，
// 窗口一出来就是齐的（不然图标会在展开动画播到一半时才开始解码，看着一顿一顿）。
// 与 Dock 那批一样一次性批量发起，命中缓存时等于空操作。
function prewarmBasketIcons() {
  if (settings.low_memory) return;
  // 与渲染层的请求分辨率对齐（96）：键不一致的话预热等于白热，弹窗首帧还得现抽
  const size = 96;
  const jobs = [];
  const seen = new Set();
  for (const basket of settings.baskets) {
    for (const item of basket.items || []) {
      const key = `${size}:${store.pathKey(item)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      jobs.push(shellIcons.iconDataUrl(item, size));
    }
  }
  if (jobs.length) Promise.all(jobs).catch(() => {});
}

// 给弹窗载荷补上图标（dataURL）：渲染层拿到就直接塞进 img，不再逐格 IPC。
// 超过 POPUP_ICON_WAIT_MS 就先开窗，剩下的由渲染层自己补（走同一条缓存链路）。
const POPUP_ICON_WAIT_MS = 400;
// 翻目录时等图标的时间要短得多：先出内容、图标随后补上（后台已经预热过）
const POPUP_NAVIGATE_ICON_WAIT_MS = 120;
// 只等"进场动画真正会显示"的那批图标（AN-1）：popup.js 的 makeCell 把交错下标 --i
// 夹在 20（cell.style.setProperty('--i', Math.min(index, 20))），common.css 每格延后 16ms
// ——也就是说 21 格之后的格子根本不参与 stagger。其余条目不进 await、转后台预热，
// 免得冷缓存时几十个 shell 解析把展开+进场的帧抢光。400ms race 保留。
const POPUP_ICON_ANIM_MAX = 21;

async function withEntryIcons(payload, waitMs = POPUP_ICON_WAIT_MS) {
  const entries = (payload && payload.entries) || [];
  if (!entries.length) return payload;
  const size = payload.iconSize || settings.icon_size;
  const awaited = entries.slice(0, POPUP_ICON_ANIM_MAX);
  // 动画范围外的：不等，直接丢进后台预热（renderer 的兜底 getIcon 会命中同一条缓存链）
  for (const entry of (settings.low_memory ? [] : entries.slice(POPUP_ICON_ANIM_MAX))) {
    if (entry.folderSkin) continue;   // 文件夹画图标包，不用问 shell（省一次抽取）
    shellIcons.iconDataUrl(entry.path, size).catch(() => {});
  }
  const jobs = awaited.map((entry) =>
    entry.folderSkin
      ? Promise.resolve([entry.path, ''])
      : shellIcons.iconDataUrl(entry.path, size).then(
        (url) => [entry.path, url || ''],
        () => [entry.path, '']
      )
  );
  const icons = await Promise.race([
    Promise.all(jobs).then((pairs) => new Map(pairs)),
    new Promise((resolve) => setTimeout(() => resolve(null), waitMs))
  ]);
  if (!icons) return payload;
  return {
    ...payload,
    entries: entries.map((entry, index) =>
      index < POPUP_ICON_ANIM_MAX
        ? { ...entry, iconUrl: icons.get(entry.path) || '' }
        : entry
    )
  };
}

// 后台预热的分拍大小：对齐 shellIcons 一个 PowerShell 进程的批量（那边 BATCH_SIZE=64，
// 未导出，这里写死同值）——一拍登记一批，批与批之间让出事件循环
const WARM_CHUNK_SIZE = 64;

// 目录图标后台预热（AN-2）：**等 IPC 返回之后**再跑（setImmediate），按批分拍登记；
// shellIcons 自带 30ms 防抖的批量队列会把登记合并成一次 PowerShell 调用。
// 原来是同步逐个探测（.lnk 的 statSync+readFileSync）堵在 handler 里，拖慢 navigate 的返回。
function warmEntryIcons(entries, size) {
  const chunks = filebrowse.chunked(entries || [], WARM_CHUNK_SIZE);
  let index = 0;
  const step = () => {
    const chunk = chunks[index];
    if (!chunk) return;
    index += 1;
    for (const entry of chunk) {
      if (entry.folderSkin) continue;   // 同上：文件夹不用抽系统图标
      shellIcons.iconDataUrl(entry.path, size).catch(() => {});
    }
    if (index < chunks.length) setImmediate(step);
  };
  setImmediate(step);
}

function syncDock() {
  if (focusActive) return;
  if (!settings.dock_enabled) {
    if (dockWindow && !dockWindow.isDestroyed()) {
      dockWindow.destroy();
      dockWindow = null;
    }
    hideWeatherCard();   // Dock 都没了，挂在它上面的天气卡片没有存在的理由
    return;
  }
  prewarmDockIcons();
  if (!dockWindow || dockWindow.isDestroyed()) {
    dockWindow = createDockWindow();
    return;
  }
  applyDockGeometry();
  // Dock 条目增减会改 Dock 宽度 → 贴在它上方的律动条跟着重算落点
  viz.position();
  // 不再单独给 Dock 发一份 state:changed（PE-3）：走到这里的改动静辄先 persist 过，broadcastState 已经全窗口发过一遍，dock.js 的 onStateChanged 会跟着刷新；
  // 新建窗口那条路由页面自己 getState，也不需要补发。
}

// Dock 条目同步：把来源目录里新出现的快捷方式补进来（用户移除过的不再加回）
function syncDockItems() {
  const synced = dockmodel.syncDesktopShortcuts(
    settings.dock_items,
    settings.dock_removed,
    sourceItems()
  );
  if (synced.length !== settings.dock_items.length) {
    settings.dock_items = synced;
    persist();
  }
}

// ------------------------------------------------------------------ Dock 热键唤出（1.4.0）
//
// 双击 Ctrl 那种玩法需要底层键盘钩子（Electron 没有现成的），这里用可配置的
// globalShortcut 组合键（默认 F9）做「唤出/收起」开关。Windows 会静默吞掉全局热键
// （别的应用抢注、切输入法、睡眠唤醒），所以配一个看门狗：掉了就再挂回去。
let dockHotkeyWatch = null;
let dockHotkeyRegistered = '';   // 真正挂上系统的那一个：换键时先把旧的摘掉（F9 会一直按旧的生效）

function toggleDockByHotkey() {
  if (focusActive || !settings.dock_enabled) return;
  if (!settings.dock_auto_hide) {
    dockManuallyHidden = !dockManuallyHidden;
    if (dockWindow && !dockWindow.isDestroyed()) {
      if (dockManuallyHidden) { dockWindow.hide(); closeFolderPopup('热键收起'); hideWeatherCard(); }
      else { showDockWindow(dockWindow); setDockTopmost(false); }
    }
    return;
  }
  //   // 常驻模式下 Dock 永远在，热键无事可做
  if (dockRevealed) {
    dockRevealed = false;
    dockLeftAt = 0;
    if (!popupAutoCloseBlocked()) closeFolderPopup('热键收起');
    hideWeatherCard();
    slideDockTo(dockHiddenGeometry());
  } else {
    dockRevealed = true;
    dockLeftAt = 0;
    slideDockTo(dockTargetGeometry());
  }
}

function registerDockHotkey() {
  const combo = String(settings.dock_hotkey || '').trim();
  if (dockHotkeyRegistered && dockHotkeyRegistered !== combo) {
    // 换键/关掉：先把上一个组合键摘掉，否则它还挂在系统里一直生效（改设置.json 也是同一条路）
    try {
      globalShortcut.unregister(dockHotkeyRegistered);
    } catch (_) {
      /* 注册表里已经没了：继续 */
    }
    dockHotkeyRegistered = '';
  }
  if (!combo) return;
  try {
    if (globalShortcut.isRegistered(combo)) globalShortcut.unregister(combo);
    const ok = globalShortcut.register(combo, toggleDockByHotkey);
    dockHotkeyRegistered = ok ? combo : '';
    if (ok) console.log(`[hotkey] Dock 唤出热键已注册：${combo}`);
    else console.log(`[hotkey] 热键 ${combo} 注册失败（可能被别的程序占用）`);
  } catch (error) {
    console.log(`[hotkey] 热键 ${combo} 注册异常：${basketfiles.errorText(error)}`);
  }
  if (!dockHotkeyWatch) {
    dockHotkeyWatch = setInterval(() => {
      const want = String(settings.dock_hotkey || '').trim();
      if (!want) {
        clearInterval(dockHotkeyWatch);
        dockHotkeyWatch = null;
        return;
      }
      try {
        if (!globalShortcut.isRegistered(want)) registerDockHotkey();
      } catch (_) {
        /* 查询失败下一轮再试 */
      }
    }, 60 * 1000);
  }
}

// 专注只改变展示状态，不改文件和用户的 Dock/律动开关。
function updateFocusMode() {
  if (!settings) return;
  if (settings.focus_fullscreen) mouseState.ensureRunning({ dockHandle: dockWindow && !dockWindow.isDestroyed() ? windowLayer.handleOf(dockWindow) : '0' });
  const native = mouseState.poll();
  const next = Boolean(settings.focus_manual || (settings.focus_fullscreen && (native.known ? native.fullscreen : focusActive)));
  if (next === focusActive) return;
  focusActive = next;
  if (next) {
    if (dockSlideTimer) { clearInterval(dockSlideTimer); dockSlideTimer = null; }
    dockLayerRevision++;
    closeMenuIfOpen(); hideWeatherCard();
    if (!popupExternalDrag && !organizeBusy) closeFolderPopup('专注模式');
    if (dockWindow && !dockWindow.isDestroyed()) dockWindow.hide();
  } else {
    syncDock();
    if (!dockManuallyHidden) showDockWindow(dockWindow);
    applyDockLayerMode();
  }
  viz.applySetting();
  broadcastState();
}

// ------------------------------------------------------------------ 一键整理桌面（1.4.0）
//
// 桌面乱成一锅粥时的一键收拾：扫描收录来源目录（默认桌面）→ 按扩展名分类（organize.js，
// 纯逻辑、有单测）→ 预览窗让用户确认 → 执行（按类建筐，文件真的搬进筐文件夹，走
// addPathsToBasket 的既有管线：保护集/跨卷回退/登记持久化全复用）→ 记录搬家清单，支持一键撤销。
// 执行前**重新规划**一次：预览窗开着的时候桌面可能又变了，一切以执行那一刻的盘面为准。

function pathExists(p) {
  try {
    fs.statSync(p);
    return true;
  } catch (_) {
    return false;
  }
}

// 扫描可整理的文件：桌面上的文件夹保持原位、点开头文件和 desktop.ini 跳过、
// 已经是 Dock 条目/别的筐成员的跳过（动了会弄坏那边的登记）。
function scanOrganizable() {
  // **扫真实桌面**（shell 桌面），不是「收录来源目录」——后者可能被指到 E:\快捷方式
  // 之类的集中文件夹，那里面的快捷方式早已在 Dock 上，不该被当成桌面文件再整一遍
  const root = app.getPath('desktop');
  let dirents = [];
  try {
    dirents = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    return { root, entries: [], error: basketfiles.errorText(error) };
  }
  const registered = protectedKeysFor('');
  const entries = [];
  for (const dirent of dirents) {
    const name = dirent.name;
    if (name.startsWith('.')) continue;                        // .accelerate 这类点文件
    if (name.toLowerCase() === 'desktop.ini') continue;
    const full = path.join(root, name);
    let stat = null;
    try {
      stat = fs.statSync(full);
    } catch (error) {
      entries.push({ path: full, name, missing: true, reason: basketfiles.errorText(error) });
      continue;
    }
    if (!stat.isFile()) { entries.push({ path: full, name, isDir: true }); continue; }
    entries.push({
      path: full,
      name,
      isDir: false,
      missing: false,
      registered: registered.has(basketfiles.keyOf(full)),
      hidden: false
    });
  }
  return { root, entries, error: '' };
}

// 规划 + 载荷瘦身：每组最多带 24 个文件名（再多弹窗也装不下，用「等 N 个」示意）；
// 新建筐的展示色这里先分配好（执行时原色落地），预览窗里色点 = 到时候 Dock 上的颜色
function planFromScan({ full = false } = {}) {
  const scan = scanOrganizable();
  if (scan.error) return { root: scan.root, groups: [], skipped: [], error: scan.error };
  const takenColors = new Set(settings.baskets.map((b) => b.color).filter(Boolean));
  const plan = organize.planOrganization(scan.entries, settings.baskets, { rules: settings.organize_rules, exclude: settings.organize_exclude });
  const groups = plan.groups.map((group) => {
    let color = '';
    if (group.action === 'create') {
      color = basketModel.assignColor('organize:' + group.id, takenColors);
      takenColors.add(color);
    } else {
      const existing = findBasket(group.basketId);
      color = existing ? existing.color : '';
      group.basketName = existing ? existing.name : group.name;
    }
    return {
      id: group.id,
      name: group.name,
      count: group.count,
      color,
      action: group.action,
      basketId: group.basketId,
      items: (full ? group.items : group.items.slice(0, 24)).map((item) => ({ path: item.path, name: item.name })),
      more: full ? 0 : Math.max(0, group.items.length - 24)
    };
  });
  const skipped = plan.skipped.slice(0, 30).map((item) => ({ name: item.name, reason: item.reason }));
  return { root: scan.root, groups, skipped, error: '' };
}

function openOrganizerWindow() {
  if (organizerWindow && !organizerWindow.isDestroyed()) {
    organizerWindow.show();
    organizerWindow.focus();
    return true;
  }
  const area = screen.getPrimaryDisplay().workArea;
  const width = 560;
  const height = 640;
  organizerWindow = winFactory.createRenameWindow({
    width,
    height,
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    glass: false,
    title: `${APP_NAME} 一键整理`
  });
  attachDiagnostics(organizerWindow, 'organize');
  winFactory.loadPage(organizerWindow, 'organize.html');
  const win = organizerWindow;
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    win.show();
    win.focus();
  });
  win.on('closed', () => {
    if (organizerWindow === win) organizerWindow = null;
  });
  return true;
}

guardHandle('window:organize', () => {
  closeMenuIfOpen();
  return openOrganizerWindow();
});

let organizeBusy = false;
let organizerPreview = null;
function organizerPlan() {
  const plan = planFromScan({ full: true });
  organizerPreview = new Map(plan.groups.map(g => [g.id, new Set(g.items.map(i => basketfiles.keyOf(i.path)))]));
  return { ...plan, undoable: Boolean(settings.organize_undo?.moves?.length), busy: organizeBusy, rules: settings.organize_rules, exclude: settings.organize_exclude };
}
guardHandle('organize:plan', () => organizerPlan());
guardHandle('organize:rules', (_event, { rules, exclude } = {}) => {
  if (organizeBusy) throw new Error('整理期间不能修改规则');
  settings = store.mergedSettings({ ...settings, organize_rules: rules, organize_exclude: exclude });
  persist();
  return organizerPlan();
});

guardHandle('organize:execute', async (_event, { groups } = {}) => {
  if (organizeBusy || basketAddActive || fileMutationBusy) throw new Error('文件操作进行中，请稍候');
  if (settings.organize_undo?.moves?.length) throw new Error('上次整理仍有可撤销记录，请先撤销或确认结束上次记录');
  organizeBusy = true;
  try {
  const wanted = new Map((groups || []).map((group) => [group.id, group]));
  const fresh = planFromScan({ full: true });
  if (fresh.error) throw new Error(fresh.error);
  const results = [];
  const undoMoves = [];
  for (const group of fresh.groups) {
    if (!wanted.has(group.id)) continue;                       // 用户在预览里取消了的类
    const accepted = organizerPreview?.get(group.id);
    const origins = group.items.filter(item => accepted?.has(basketfiles.keyOf(item.path))).map(item => item.path);
    if (!origins.length) continue;
    let basket = group.action === 'reuse' ? findBasket(group.basketId) : settings.baskets.find(b => b.name === group.name);
    if (!basket) {
      const created = basketModel.createBasket(settings.baskets, group.name);
      settings.baskets = created.baskets;
      basket = created.basket;
      if (group.color && basketModel.isValidColor(group.color)) basket.color = group.color;
    }
    const outcome = await addPathsToBasket(basket, origins, '一键整理', { onPrepared: transfer => {
      const stat = fs.statSync(transfer.to);
      undoMoves.push({ ...transfer, moved: true, prepared: true, identity: { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino } });
      settings.organize_undo = { at: new Date().toISOString(), moves: [...undoMoves] };
      persist();
    }, onTransfer: transfer => {
      const index = undoMoves.findIndex(item => basketfiles.samePath(item.to, transfer.to));
      if (index >= 0) undoMoves.splice(index, 1);
      if (transfer.moved) undoMoves.push(transfer);
      settings.organize_undo = { at: new Date().toISOString(), moves: [...undoMoves] };
      persist();
    } });
    if (undoMoves.length) {
      settings.organize_undo = { at: new Date().toISOString(), moves: [...undoMoves] };
      persist();
    }
    results.push({ id: group.id, name: group.name, basketId: basket.id, ...outcome });
  }
  settings.organize_undo = undoMoves.length ? { at: new Date().toISOString(), moves: undoMoves } : null;
  persist();
  syncDock();
  return { results, undoable: undoMoves.some((m) => m.moved) };
  } finally { organizeBusy = false; }
});

guardHandle('organize:forget-undo', () => {
  if (organizeBusy) throw new Error('操作进行中');
  settings.organize_undo = null; persist(); return true;
});
guardHandle('organize:undo', async () => {
  if (organizeBusy || basketAddActive || fileMutationBusy) throw new Error('文件操作进行中，请稍候');
  organizeBusy = true;
  try {
    const record = settings.organize_undo;
    if (!record?.moves?.length) return { done: 0, skipped: 0, remaining: 0, failed: [] };
    let done = 0;
    const failed = [];
    for (const move of [...record.moves]) {
      if (move.moved === false) continue;
      let error = '';
      if (!pathExists(move.to)) error = '整理后的文件已不存在；若上次撤销被中断，请核对原位置后结束记录';
      else if (pathExists(move.from)) error = '原位置已被占用，未覆盖';
      else if (move.identity && (() => { try { const stat = fs.statSync(move.to); return stat.ino !== move.identity.ino || stat.size !== move.identity.size || Math.abs(stat.mtimeMs - move.identity.mtimeMs) > 1; } catch (_) { return true; } })()) error = '整理后的文件已被修改或替换，请手动处理';
      else {
        const result = await basketfiles.placeInto(path.dirname(move.from), move.to, { mode: 'move', exactName: path.basename(move.from) });
        if (!result.ok || result.action !== 'move') error = result.error || result.note || '未完成移动，原件保留';
      }
      if (error) { failed.push({ name: path.basename(move.from), reason: error }); continue; }
      done++;
      for (const basket of settings.baskets) {
        if ((basket.items || []).some(item => basketfiles.samePath(item, move.to))) replaceBasket(basketModel.removeItem(basket, move.to));
      }
      record.moves = record.moves.filter(item => item !== move);
      settings.organize_undo = record.moves.length ? record : null;
      persist();
    }
    syncDock();
    return { done, skipped: failed.length, remaining: record.moves.length, failed };
  } finally { organizeBusy = false; }
});

// ------------------------------------------------------------------ QuickLook 空格预览（1.4.0）
//
// 开窗/读文件/是否开着，整块搬到了 ./preview.js——读文件的三个 IPC 只对预览窗自己放行，
// 边界逻辑跟窗口一起放在那边更清楚。这里只注入它需要的外围能力。

const preview = require('./preview').createPreviewController({
  guardHandle,
  winFactory,
  attachDiagnostics,
  appName: APP_NAME,
  closeMenuIfOpen,
  pathExists
});

// ------------------------------------------------------------------ 音乐律动频谱（1.6.0）
//
// 整块逻辑搬到了 ./viz.js（两扇窗 + FFT 中转 + 诊断日志都在那边），这里只注入它需要的能力：
//   · 位置/宽度跟着 Dock 与设置走 → 用 dockTargetGeometry / activeDisplay / settings
//   · 建窗、开页面 → 用 winFactory / attachDiagnostics
//   · 取屏幕源那条 IPC 要走可信发送方校验 → 把 guardHandle 一起给它
const viz = require('./viz').createVizController({
  getSettings: () => ({ ...settings, reduce_motion: settings.reduce_motion || focusActive }),
  dockTargetGeometry,
  activeDisplay,
  winFactory,
  attachDiagnostics,
  appName: APP_NAME,
  guardHandle
});

// ------------------------------------------------------------------ 窗口：文件夹弹窗（自研磨砂）

function popupKeyFor(kind, payload = {}) {
  return kind === 'basket' ? `basket:${payload.id}` : `dir:${store.pathKey(payload.path || '')}`;
}

// 弹窗里的文件夹套什么图标（图标包见 folderskins.js）：整页一次算好，新分配到的顺手记进配置。
// 只有 isDir 的条目带 folderSkin；文件照旧由 shell 给真图标。
// 分配是"见过就定下来"的：往筐里加个新文件夹，不会把别的文件夹的图标洗牌。
function withFolderSkins(entries) {
  if (!Array.isArray(entries) || !entries.length) return entries;
  if (settings.folder_skin !== 'kimi') return entries;
  const dirs = entries.filter((entry) => entry.isDir).map((entry) => entry.path);
  if (!dirs.length) return entries;
  const plan = folderskins.assign(settings.folder_skins, dirs);
  if (plan.changed) {
    settings.folder_skins = plan.skins;
    persist();
  }
  return entries.map((entry) => {
    if (!entry.isDir) return entry;
    const index = plan.byKey.get(folderskins.pathKey(entry.path));
    const id = index === undefined ? '' : folderskins.idAt(index);
    return id ? { ...entry, folderSkin: id } : entry;
  });
}

function pinnedEntries(basket, entries) {
  const pinned = new Set((basket?.pinned || []).map(basketfiles.keyOf));
  return entries.map(entry => ({ ...entry, pinned: pinned.has(basketfiles.keyOf(entry.path)) }))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned));
}

function popupDataFor(kind, payload = {}) {
  if (kind === 'basket') {
    const basket = findBasket(payload.id);
    if (!basket) return null;
    const view = basketView(basket);
    // color：筐的主色（1.3 悬浮卡片）——标题圆点/选中环/拖拽空位全跟 Dock 上的筐色走
    return {
      kind,
      name: basket.name,
      basketId: basket.id,
      color: basket.color,
      entries: pinnedEntries(basket, withFolderSkins(view.entries))
    };
  }
  if (kind === 'dir') {
    const listing = filebrowse.listEntries(payload.path);
    if (listing.error) return { kind, name: path.basename(payload.path) || payload.path, path: payload.path, entries: [], error: listing.error };
    return {
      kind,
      name: path.basename(payload.path) || payload.path,
      path: payload.path,
      entries: withFolderSkins(listing.entries)
    };
  }
  return null;
}

// 重新取一份当前弹窗的内容：往筐里加了东西之后，页面会用 popupReady 再来要一次数据
function rebuildPopupPayload() {
  if (!popupSource || !popupPayload) return popupPayload;
  const fresh = popupDataFor(popupSource.kind, popupSource.payload);
  if (fresh) popupPayload = { ...popupPayload, ...fresh };
  return popupPayload;
}

// ---------------------------------------------------------------- 归属白名单（SEC-2）
//
// file:open / file:reveal 只放行"本应用本来就展示过的地方"：
//   静态归属 = 筐的清单条目 / 任一筐目录之下 / 桌面之下 / 收录来源目录之下 /
//              Dock 快捷方式（含 .lnk 解析出的目录）之下；
//   动态归属 = 当前弹窗会话真浏览过的地方（打开根 + 逐级上/下走过一格），
//              由 canEnterPopupDir / rememberPopupDir 维护（见 popup:navigate）。
// 调用场景（只读核实）：popup.js 的 open/reveal 只作用于当前视图的条目（筐条目或
// 正在浏览的目录的子项），dock.js 的 open/reveal 只作用于 dock_items —— 都覆盖得住。
let popupBrowseDirs = new Set();   // 走过的目录（basketfiles.keyOf 键）
let popupSessionDir = '';          // 当前所在目录（dir 视图），用于"上溯一格"的相邻判断

function resetPopupBrowseSession(root = '') {
  popupBrowseDirs = new Set();
  popupSessionDir = '';
  if (root) rememberPopupDir(root);
}

function rememberPopupDir(target) {
  if (!target) return;
  popupBrowseDirs.add(basketfiles.keyOf(target));
  popupSessionDir = target;
}

// 静态归属：这个路径是不是本应用"本来就拥有"的地方
function staticFileAllowed(target) {
  const key = basketfiles.keyOf(target);
  if (!key) return false;
  for (const basket of settings.baskets || []) {
    for (const item of basket.items || []) {
      if (basketfiles.keyOf(item) === key) return true;
    }
    if (basket.dir && basketfiles.isInside(basket.dir, target)) return true;
  }
  try {
    const desktop = app.getPath('desktop');
    if (desktop && basketfiles.isInside(desktop, target)) return true;
  } catch (_) {
    /* app 未就绪等极端情况：跳过这一条 */
  }
  const source = sourceDir();
  if (source && basketfiles.isInside(source, target)) return true;
  for (const item of settings.dock_items || []) {
    if (basketfiles.keyOf(item) === key) return true;
    const dir = dirTargetForShortcut(item);
    if (dir && basketfiles.isInside(dir, target)) return true;
  }
  return false;
}

// 弹窗里点开/显示所在位置：静态归属 ∪ 会话浏览过的地方（含其直接子项——
// 页面上列出来的条目永远是"走过目录"的直接子项）
function fileOpAllowed(target) {
  const key = basketfiles.keyOf(target);
  if (!key) return false;
  if (staticFileAllowed(target)) return true;
  if (popupBrowseDirs.has(key)) return true;
  return popupBrowseDirs.has(basketfiles.keyOf(path.dirname(String(target))));
}

// 弹窗能不能进这个目录：走过/本就归属 → 行；否则只放行与当前目录相邻的一格（上/下）
function canEnterPopupDir(target) {
  const key = basketfiles.keyOf(target);
  if (!key) return false;
  if (popupBrowseDirs.has(key)) return true;
  if (staticFileAllowed(target)) return true;
  // 从走过的地方往下走一格
  if (popupBrowseDirs.has(basketfiles.keyOf(path.dirname(String(target))))) return true;
  // 从当前目录往上走一格
  const parent = popupSessionDir ? filebrowse.parentOf(popupSessionDir) : '';
  if (parent && basketfiles.keyOf(parent) === key) return true;
  return false;
}

// ---------------------------------------------------------------- 弹窗内的写操作
//
// 弹窗里「新建文件夹」和「把文件拖进子文件夹」都要真动磁盘，所以门槛跟 SEC-2 同一条线：
// 目标目录必须真实存在、确实是目录，而且只在**筐目录之下**或**本次弹窗真浏览过的地方**才放行。
// 不能因为渲染层传了个路径就往外写——那就成了任意目录写入的后门。
function dirWritableInPopup(target) {
  const value = store.normalizePath(target);
  if (!value) return '';
  try {
    if (!fs.statSync(value).isDirectory()) return '';
  } catch (_) {
    return '';
  }
  if (popupBrowseDirs.has(basketfiles.keyOf(value))) return value;
  // 走过目录的直接子项：弹窗里画出来的文件夹格就是这些，用户看得见的东西得能当落点。
  // 只放行一层，父目录必须是本次会话真的走过/本来就归属的地方，不是任意路径。
  if (popupBrowseDirs.has(basketfiles.keyOf(path.dirname(String(value))))) return value;
  for (const basket of settings.baskets || []) {
    if (basket.dir && basketfiles.isInside(basket.dir, value)) return value;
  }
  return '';
}

// 在 parent 里建一个真文件夹，重名顺延成「新建文件夹 (2)」。
// 不用 recursive：父目录必须已经在那儿（上面刚校验过），别顺手把路径上缺的层也建出来。
function createFolderIn(parent) {
  const taken = fs.readdirSync(parent);
  const full = path.join(parent, basketfiles.uniqueName('新建文件夹', taken));
  fs.mkdirSync(full);
  return full;
}

// dock:activate 的目标白名单（SEC-2）：必须在 Dock 清单里，或对上某个系统项的
// 解析名/打开 URI（系统项没有磁盘路径，只能按字符串对）
function dockTargetAllowed(target) {
  const key = basketfiles.keyOf(target);
  if (!key) return false;
  for (const item of settings.dock_items || []) {
    if (basketfiles.keyOf(item) === key) return true;
  }
  const text = String(target || '').toLowerCase();
  for (const id of settings.dock_specials || []) {
    const special = specials.findSpecial(id);
    if (!special) continue;
    if (special.parsingName && String(special.parsingName).toLowerCase() === text) return true;
    if (special.openUri && String(special.openUri).toLowerCase() === text) return true;
  }
  return false;
}

// 关文件夹弹窗：先通知渲染层播"收回"动画，动画放完再隐藏窗口。
// 立刻隐藏会看到窗口"啪"地消失，和打开时的抽出动画对不上。
// reason 只进日志：自动收弹窗的路有好几条（鼠标离开、Dock 收起、失焦），
// 出问题时日志里要能看出是哪条收的
let popupPinned = false;   // 拖入/拖出发生后置 true：弹窗不再自动关，只认 ✕/Esc/再点一次/换内容
function closeFolderPopup(reason = '?') {
  // 拖入/拖出之后用户要求弹窗保持开着——四条自动收起的路（失焦/离开/Dock 收起/热键）
  // 全部让路；显式的关闭（✕/Esc/再点一次/打开别的筐）照旧
  if ((popupPinned || popupEditorProtected()) && ['blur', 'away', 'Dock 收起', '热键收起', '专注模式'].includes(reason)) {
    console.log(`[popup] 已钉住，忽略自动收起（${reason}）`);
    return;
  }
  console.log(`[popup] 收起（${reason}）`);
  popupPinned = false;
  popupEditorActive = false;          // 显式关闭（✕/Esc/换内容）：输入框没了，状态别留着
  popupEditorPendingUntil = 0;
  clearTimeout(popupBlurTimer);
  popupBlurTimer = null;
  stopPopupAwayWatch();
  mouseState.scheduleIdleStop();
  popupExternalDrag = false;
  popupPayload = null;
  popupKey = null;
  resetPopupBrowseSession();   // 会话结束：归属白名单的动态部分清掉（SEC-2）
  if (!popupWindow || popupWindow.isDestroyed()) return;
  const win = popupWindow;
  try {
    win.webContents.send('popup:closing');
  } catch (_) {
    /* 页面可能还没就绪：直接隐藏即可 */
  }
  // 收起动画（内容缩小/淡出）放完先**隐藏**、不销毁：马上又打开的话直接复用这个热窗口——
  // 不用再起一个渲染进程、不用重新加载页面，图标也在解码缓存里。
  // 真正闲置久了才释放（见 schedulePopupIdleRelease）：藏着的窗口照样整份占着内存。
  // 窗口自己不做透明度动画：材质底跟着 setOpacity 会闪（见文件头的说明）。
  // 减弱动画时不白晾 210/170ms 的空材质底（AN-3，口径同 slideDockTo 的 reduce_motion 分支）。
  const closeMs = settings.reduce_motion
    ? 0
    : popupGlass
      ? POPUP_CLOSE_ANIM_GLASS_MS
      : POPUP_CLOSE_ANIM_MS;
  clearTimeout(popupHideTimer);
  popupHideTimer = setTimeout(() => {
    popupHideTimer = null;
    if (popupWindow !== win || win.isDestroyed()) return;
    win.hide();
    schedulePopupIdleRelease();
  }, closeMs);
}

// 空闲释放：藏起来很久没人用就把窗口销毁（渲染进程跟着退，内存立刻还给系统）。
// 只销毁"确实闲置"的那个窗口——期间又被打开（isVisible）、被钉住、或正拖着东西，都留着。
function clearPopupIdleRelease() {
  if (popupIdleTimer) {
    clearTimeout(popupIdleTimer);
    popupIdleTimer = null;
  }
}

function schedulePopupIdleRelease() {
  clearPopupIdleRelease();
  if (!settings || (!settings.low_memory && settings.idle_release === false)) return;
  popupIdleTimer = setTimeout(() => {
    popupIdleTimer = null;
    const win = popupWindow;
    if (!win || win.isDestroyed()) return;
    if (win.isVisible() || popupPinned || popupEditorProtected() || popupExternalDrag || menuOpen) return;
    console.log('[popup] 空闲释放：销毁隐藏的弹窗窗口（回收内存）');
    // 先把账本清干净再 destroy：closed 处理里的 if (popupWindow === win) 这时已经对不上，
    // 不能再指望它来重置状态
    popupWindow = null;
    popupKey = null;
    popupPayload = null;
    popupSource = null;
    popupGlass = null;
    popupPageReady = false;
    try {
      win.destroy();
    } catch (_) {
      /* 已经没了 */
    }
  }, settings.low_memory ? 5000 : POPUP_IDLE_RELEASE_MS);
}

// 鼠标离开自动关的轮询
function stopPopupAwayWatch() {
  if (popupHoverTimer) {
    clearInterval(popupHoverTimer);
    popupHoverTimer = null;
  }
}

// 光标是不是还在弹窗 ∪ Dock 的附近（两条"该不该自动收"的路共用）
function popupPointerNear() {
  if (!popupWindow || popupWindow.isDestroyed()) return false;
  const point = screen.getCursorScreenPoint();
  const popupBounds = popupWindow.getBounds();
  const dockBounds = dockWindow && !dockWindow.isDestroyed() ? dockWindow.getBounds() : null;
  // Dock 四周多让一点：上方给图标的放大动画，下方把"Dock 与屏幕底边之间的那条缝"也包进来
  // （Dock 抬起来之后鼠标从底边往上移到图标要经过那条缝，不能算离开）
  const dockPad = 16 + Math.max(0, settings.dock_bottom_gap || 0);
  return (
    dockmodel.pointNearBounds(point, popupBounds, 16) ||
    dockmodel.pointNearBounds(point, dockBounds, dockPad)
  );
}

// 这些情况下弹窗不该被"自动收"的任何一条路收掉（三条路共用）：
//   · 鼠标键按着 / 有东西正拖在弹窗上：拖拽还没结束，收窗口 = 撤掉落点；
//   · 光标还在弹窗附近：用户没走；
//   · 光标停在桌面上：多半正走去抓一个文件（这一条只用于 Dock 收起的连带关闭，
//     弹窗自己的离开判定给它的是"长预算"而不是"豁免"，见 startPopupAwayWatch）。
function popupAutoCloseBlocked(includeDesktop = true) {
  if (popupEditorProtected()) return true;   // 行内改名中：鼠标/焦点怎么动都不收窗
  if (popupPointerNear()) return true;
  const mouse = mouseState.poll();
  if (mouse.held || popupDragActive()) return true;
  return includeDesktop ? mouse.overDesktop : false;
}

// 渲染层说"有东西拖在弹窗上"（dragover 起、拖出去或放下止）。带过期时间：
// 拖拽被 Esc 取消这类情况可能收不到"结束"，不能让一个旧标记把弹窗钉在屏幕上
function popupDragActive() {
  return popupExternalDrag && Date.now() - popupExternalDragAt < POPUP_DRAG_STALE_MS;
}

function startPopupAwayWatch() {
  stopPopupAwayWatch();
  // 轮询前先把全局鼠标状态问起来（PowerShell 有启动开销，第一秒按"可能有拖拽"处理，见 mouseState）
  mouseState.ensureRunning();
  let awayMs = 0;
  popupHoverTimer = setInterval(() => {
    if (!popupWindow || popupWindow.isDestroyed()) {
      stopPopupAwayWatch();
      return;
    }
    const mouse = mouseState.poll();
    // 鼠标键按着 = 多半正拖着东西（从桌面/资源管理器往弹窗里拖，或者拖着桌面图标）。
    // 这时候弹窗是那个文件唯一可能的落点，收了就白拖——倒计时归零、重新等。
    if (popupPointerNear() || mouse.held || popupDragActive()) {
      awayMs = 0;
      return;
    }
    awayMs += POPUP_HOVER_CHECK_MS;
    // 停在桌面上：用户可能正走去抓文件，给长预算（真抓起东西之后按钮按住会冻结倒计时）
    const budget = mouse.overDesktop ? POPUP_AWAY_CLOSE_DESKTOP_MS : POPUP_AWAY_CLOSE_MS;
    if (awayMs >= budget) closeFolderPopup('away');
  }, POPUP_HOVER_CHECK_MS);
}

// 失焦自动关：点了别的窗口/桌面之后 220ms 关掉（留出"点 Dock 图标切换"的时间）。
// 三条让路规则都是真机拖拽时踩出来的：
//   · 光标还在弹窗附近 → 用户没走（刚把文件拖进来松手时，窗口是失焦的，别把战果收掉）；
//   · 鼠标键按着 / 拖拽还没结束 → 收窗口等于撤掉落点；
//   · 判据必须是"失焦之后"产生的那份报数 —— PowerShell 每 125ms 报一次，按下那一拍的报数
//     往往还是按之前的，拿旧报数判"没在拖拽"就会把刚抓起的文件连着窗口一起收掉
//     （真机复现：倒计时被正确冻结了，窗口却还是被失焦这条路关掉）。
//     等到一份新报数再决定；一直等不到（比如这台机器上根本没起侦察进程）就按老行为关。
function schedulePopupBlurClose(blurredAt = Date.now(), rechecks = 0) {
  clearTimeout(popupBlurTimer);
  popupBlurTimer = setTimeout(() => {
    popupBlurTimer = null;
    if (!popupWindow || popupWindow.isDestroyed()) return;
    if (menuOpen) return;                 // 菜单正开着：弹窗的失焦不该收窗
    if (popupEditorProtected()) return;   // 改名输入框（含即将挂上）不许被这个 220ms 定时器收窗
    // QuickLook 预览窗（1.4.0）开着时弹窗钉住：预览盖在网格上，关预览回到弹窗
    if (preview.isOpen()) return;
    // 注意不含"光标在桌面上"：点桌面关掉弹窗是用户明确的意思，这里不该豁免
    if (popupAutoCloseBlocked(false)) return;
    const mouse = mouseState.poll();
    if (mouse.active && mouse.at < blurredAt && rechecks < POPUP_BLUR_RECHECK_MAX) {
      schedulePopupBlurClose(blurredAt, rechecks + 1);
      return;
    }
    closeFolderPopup('blur');
  }, POPUP_BLUR_CLOSE_MS);
}

// 弹窗尺寸持久化（#3）：用户拖右下角改大小 → 防抖落盘到 popup_width/height。
// 主进程自己 setBounds（锚位、复用换尺寸）不算用户操作：用一次性标志跳过，
// 而且落盘前比对当前值，漏网的程序性 resize 也只会写成和设置一样的值。
let popupProgrammaticResize = false;
let popupResizeSaveTimer = null;

function setPopupBounds(win, rect) {
  popupProgrammaticResize = true;
  win.setBounds(rect);
  setTimeout(() => {
    popupProgrammaticResize = false;
  }, 120);
}

function onPopupResized() {
  if (popupProgrammaticResize) return;
  if (!popupWindow || popupWindow.isDestroyed()) return;
  const [width, height] = popupWindow.getContentSize();
  if (width === settings.popup_width && height === settings.popup_height) return;
  clearTimeout(popupResizeSaveTimer);
  popupResizeSaveTimer = setTimeout(() => {
    if (!popupWindow || popupWindow.isDestroyed()) return;
    const [w, h] = popupWindow.getContentSize();
    settings.popup_width = w;
    settings.popup_height = h;
    persist();   // mergedSettings 会夹到合法范围，广播让设置面板与下次开窗都用新尺寸
    console.log(`[popup] 尺寸记住为 ${w}×${h}`);
  }, POPUP_RESIZE_SAVE_MS);
}

function cancelPopupBlurClose() {
  clearTimeout(popupBlurTimer);
  popupBlurTimer = null;
}

// anchor: { centerX } —— Dock 窗口坐标里的图标中心 x（主进程换算到屏幕坐标）
async function openFolderPopup(kind, payload, anchorXInDock) {
  const t0 = Date.now();
  const data = popupDataFor(kind, payload);
  if (!data) return null;
  // 打开就先把全局鼠标状态问起来：PowerShell 编译要几百毫秒，等到"鼠标离开"那一步再起就晚了
  mouseState.ensureRunning();
  popupExternalDrag = false;

  // 先关旧弹窗：一是不叠窗，二是它不能出现在磨砂背景的截屏里
  closeFolderPopup('换内容');
  clearPopupIdleRelease();   // closeFolderPopup 会给"马上要被复用的窗口"排上释放定时器，这里撤销

  const dockBounds = dockWindow && !dockWindow.isDestroyed() ? dockWindow.getContentBounds() : null;
  // 弹窗贴图标行上沿：窗口顶部那条是放大余量的空白带，拿窗口上沿当地锚会跟着余量飘高（U-1 连带）
  const anchorBounds = dockBounds
    ? dockmodel.dockContentBounds(dockBounds, settings.dock_icon_size, settings.dock_magnify)
    : null;
  const display = activeDisplay();
  const popupSize = { width: settings.popup_width, height: settings.popup_height };
  const rect = dockmodel.popupGeometry(
    display.workArea,
    anchorBounds,
    anchorXInDock || 0,
    popupSize,
    POPUP_EDGE_GAP,
    POPUP_DOCK_GAP
  );

  popupKey = popupKeyFor(kind, payload);
  popupSource = { kind, payload };
  // 归属会话重新起算（SEC-2）：dir 弹窗从根目录起；筐弹窗从空开始
  // （筐首页的条目靠静态归属，点进目录那一步由 canEnterPopupDir 的静态分支放行）
  resetPopupBrowseSession(kind === 'dir' ? payload.path : '');
  // 动画原点：被点开的 Dock 图标中心在弹窗里的横向比例（配合底边原点 = 从图标抽出来）
  const anchorScreenX = (dockBounds ? dockBounds.x : rect.x + rect.width / 2) + (anchorXInDock || 0);
  const originX = Math.max(0, Math.min(1, (anchorScreenX - rect.x) / rect.width));
  popupPayload = {
    ...data,
    originX,
    iconSize: settings.icon_size,
    // 页面按这个挑动画：磨砂模式窗口底是整块材质，内容不能缩得太小（见 popup.html）
    glass: winFactory.glassEnabled(settings),
    // 减弱动画开关塞进载荷：弹窗打开这一帧就要用，不等 state:changed（popup.js:562 在读）。
    // 原来这里还有 theme: resolvedTheme——grep 过渲染层零读者（配色走 prefers-color-scheme），
    // 随 state 载荷一并删掉（PE-7）。
    reduceMotion: Boolean(settings.reduce_motion)
  };

  // 复用上一个热窗口：渲染进程、页面、图片解码缓存都是现成的，展开动画从第一帧就顺。
  // 只有材质变了（完全透明 ⇄ 磨砂，材质建窗时锁定）或页面没就绪时才重建。
  const glass = winFactory.glassEnabled(settings);
  if (popupWindow && !popupWindow.isDestroyed() && popupPageReady && popupGlass === glass) {
    clearTimeout(popupHideTimer);
    popupHideTimer = null;
    const win = popupWindow;
    win.setTitle(`${APP_NAME} · ${data.name}`);
    setPopupBounds(win, rect);
    popupOpenedAt = t0;
    popupOpenMode = '复用热窗口';
    withEntryIcons(popupPayload).then((full) => {
      if (popupWindow !== win || win.isDestroyed()) return;
      win.webContents.send('popup:data', full);
    });
    return win;
  }

  // 需要重建（材质变了，或页面没就绪）：先把旧的收掉，别留一个隐形的窗口在后台
  if (popupWindow && !popupWindow.isDestroyed()) {
    clearTimeout(popupHideTimer);
    popupHideTimer = null;
    const old = popupWindow;
    popupWindow = null;
    old.destroy();
  }

  const win = winFactory.createPopupWindow({
    ...rect,
    // 跟随「磨砂模式」：完全透明就全透，磨砂就挂系统材质
    glass,
    title: `${APP_NAME} · ${data.name}`
  });
  attachDiagnostics(win, 'popup');
  popupWindow = win;
  popupGlass = glass;
  popupPageReady = false;
  popupPainted = false;
  win.once('ready-to-show', () => {
    popupPainted = true;
  });
  popupOpenedAt = t0;
  popupOpenMode = '新建窗口';
  win.on('closed', () => {
    if (popupWindow === win) {
      popupWindow = null;
      popupPayload = null;
      popupKey = null;
      popupSource = null;
      popupGlass = null;
      popupPageReady = false;
    }
  });
  win.on('blur', () => {
    if (popupWindow !== win) return;
    // 自绘菜单弹着的这一小段时间、以及改名输入框（含刚点完菜单还没挂上的空档）不算"失焦"
    if (menuOpen || popupEditorProtected()) return;
    schedulePopupBlurClose();
  });
  win.on('focus', () => {
    if (popupWindow === win) cancelPopupBlurClose();
  });
  win.on('resized', () => onPopupResized());
  // 「鼠标离开就关」的轮询放到窗口真的显示出来之后（popup:present）再开：
  // 弹窗要等图标算好才开始显示，趁它还没露面就计时会让它刚出来就被收掉。
  winFactory.loadPage(win, 'popup.html', {
    kind,
    ...(kind === 'basket' ? { id: payload.id } : { path: payload.path })
  });
  return win;
}

async function toggleFolderPopup(kind, payload, anchorXInDock) {
  cancelPopupBlurClose();
  const key = popupKeyFor(kind, payload);
  console.log(`[popup] toggle kind=${kind} key=${key} 现有=${popupKey} 窗口=${Boolean(popupWindow)}`);
  if (popupWindow && popupKey === key) {
    closeFolderPopup('再点一次');
    return { open: false };
  }
  await openFolderPopup(kind, payload, anchorXInDock);
  return { open: Boolean(popupWindow) };
}

// ------------------------------------------------------------------ 窗口：右键菜单
//
// 以前用系统原生菜单（Menu.popup）。它确实不会被小窗口裁掉，但**挂在一个不聚焦的
// Dock 窗口上时，点别的窗口/桌面经常关不掉**（领导报的就是这个），而且收不到键盘。
// 现在自绘：一个尺寸刚好的可聚焦小窗，失焦即关（点别处左键就消失了）、方向键+回车
// 可选、Esc 取消，还能做淡入动画。

const MENU_GAP = 6;          // 菜单与鼠标点击处的间距
const MENU_EDGE_PAD = 4;     // 菜单与工作区边缘的最小距离

let menuWindow = null;
let menuItems = [];
let menuResolve = null;
let menuFocused = false;     // 已经拿到过焦点才认「失焦即关」，否则刚开就被自己的 blur 关掉

function menuPosition(ownerBounds, clickX, clickY, size) {
  // 菜单贴着点击它的窗口/图标，锚定在 Dock 所在的那块屏（#9）
  const area = activeDisplay().workArea;
  const baseX = ownerBounds ? ownerBounds.x : area.x;
  const baseY = ownerBounds ? ownerBounds.y : area.y;
  const pointX = baseX + (Number.isFinite(clickX) ? clickX : 0);
  const pointY = baseY + (Number.isFinite(clickY) ? clickY : 0);
  // 默认往下展开；下面放不下就翻到点击处上方（Dock 贴底，实际总是向上翻）
  let y =
    pointY + size.height + MENU_GAP > area.y + area.height - MENU_EDGE_PAD
      ? pointY - size.height - MENU_GAP
      : pointY + MENU_GAP;
  let x = pointX;
  x = Math.max(area.x + MENU_EDGE_PAD, Math.min(x, area.x + area.width - size.width - MENU_EDGE_PAD));
  y = Math.max(area.y + MENU_EDGE_PAD, y);
  return { x: Math.round(x), y: Math.round(y) };
}

// 菜单收掉之后，把弹窗被丢掉的"失焦即关"补挂回来（POP-2）：菜单开着期间 popup 的 blur
// 被无条件丢弃（见下面 win.on('blur')），关了不补就只能等 6 秒 away 兜底。
// 弹窗还聚焦着就不用补——它压根没失焦。
function resumePopupBlurAfterMenu() {
  if (!popupWindow || popupWindow.isDestroyed()) return;
  if (popupEditorProtected()) return;   // 菜单点的是「重命名」：别给刚要挂的输入框埋定时炸弹
  if (popupWindow.isFocused()) return;
  schedulePopupBlurClose();
}

// 点了会做事的入口先把自绘菜单收掉（POP-1）：Dock/天气卡都是 focusable:false，
// 点它们不发生焦点转移，菜单窗收不到自己的 blur 就会滞留，还会把弹窗的失焦关闭拦住。
// 菜单没开时是空操作。
function closeMenuIfOpen() {
  if (menuOpen) closeMenuWindow(null);
}

function closeMenuWindow(picked = null) {
  const resolve = menuResolve;
  menuResolve = null;
  menuOpen = false;
  menuFocused = false;
  const win = menuWindow;
  menuWindow = null;
  if (win && !win.isDestroyed()) win.destroy();
  if (resolve) resolve(picked);
  resumePopupBlurAfterMenu();   // POP-2：菜单关了，弹窗的失焦关闭要补回来
}

function openMenuWindow(event, payload = {}) {
  const raw = Array.isArray(payload.items) ? payload.items : [];
  const items = raw
    .filter((item) => item && (item.separator || item.key))
    .map((item) =>
      item.separator
        ? { separator: true }
        : { key: String(item.key), label: String(item.label || '').slice(0, 60) }
    );
  if (!items.some((item) => !item.separator)) return Promise.resolve(null);

  closeMenuWindow(null);            // 连点两次右键：先收掉上一个（顺带把上一个等的人放掉）
  // 上面这次 closeMenuWindow 会补挂一个 220ms 的「失焦就收」；菜单马上要重新打开，
  // 那颗定时炸弹得就地拆掉——否则用户看菜单超过 220ms，弹窗就在菜单还开着的时候被收走
  // （点「重命名」自然也就没了落点，名字又画回原名）。
  cancelPopupBlurClose();
  const owner = BrowserWindow.fromWebContents(event.sender);
  const ownerBounds = owner && !owner.isDestroyed() ? owner.getContentBounds() : null;
  const size = dockmodel.menuLayout(items);
  const spot = menuPosition(ownerBounds, Number(payload.x), Number(payload.y), size);

  menuItems = items;
  menuOpen = true;                  // 菜单开着时，文件夹弹窗不许"失焦即关"
  return new Promise((resolve) => {
    menuResolve = resolve;
    menuFocused = false;
    const win = winFactory.createMenuWindow({
      ...spot,
      ...size,
      title: APP_NAME
    });
    menuWindow = win;
    attachDiagnostics(win, 'menu');
    winFactory.loadPage(win, 'menu.html', settings.reduce_motion ? { rm: 1 } : undefined);
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      win.show();
      win.focus();
    });
    win.on('focus', () => {
      menuFocused = true;
    });
    // 点别处 → 窗口失焦 → 关掉。这就是"右键后点其他地方菜单不消失"的修法。
    win.on('blur', () => {
      if (menuFocused) closeMenuWindow(null);
    });
    win.on('closed', () => {
      if (menuWindow === win) menuWindow = null;
      const pending = menuResolve;
      menuResolve = null;
      menuOpen = false;
      menuFocused = false;
      if (pending) pending(null);
      // 未经 closeMenuWindow 的关闭路径（连点右键销毁旧窗等）也要补挂弹窗失焦关闭（POP-2）。
      // schedulePopupBlurClose 自己会清旧定时器，与 closeMenuWindow 里那次重复调用不冲突。
      resumePopupBlurAfterMenu();
    });
  });
}

// ------------------------------------------------------------------ 窗口：设置

// 打开设置窗口
function openSettings() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
  } else {
    settingsWindow = winFactory.createBehaviorWindow('normal', {
      glass: winFactory.glassEnabled(settings),
      width: 560,
      height: 560,
      title: `${APP_NAME} 设置`
    });
    attachDiagnostics(settingsWindow, 'settings');
    winFactory.loadPage(settingsWindow, 'settings.html');
    settingsWindow.once('ready-to-show', () => settingsWindow.show());
    settingsWindow.on('closed', () => {
      settingsWindow = null;
    });
  }
  return settingsWindow;
}

// ------------------------------------------------------------------ 窗口：改名

// Electron 里没有 window.prompt（调用直接抛异常，渲染进程看着就像卡死），Dock 窗口又
// 不可聚焦、收不到键盘。所以改名单独开一个可聚焦的小输入窗，钉在 Dock 上方。
// 快捷方式改的是「别名」：只写进设置，磁盘上的 .lnk 一个字都不动（项目对桌面的承诺）。
const RENAME_WIDTH = 320;
const RENAME_HEIGHT = 132;
const RENAME_DOCK_GAP = 12;

function renamePosition(anchorScreenX) {
  const area = activeDisplay().workArea;   // 改名窗钉在 Dock 上方，跟着 Dock 那块屏（#9）
  // 贴图标行上沿：窗口顶部那条是放大余量的空白带，拿窗口上沿当地锚会跟着余量飘高（U-1 连带）
  const dockTop =
    dockTargetGeometry().y +
    dockmodel.dockHeadroom(settings.dock_icon_size, settings.dock_magnify);
  const wanted = Number.isFinite(anchorScreenX)
    ? Math.round(anchorScreenX - RENAME_WIDTH / 2)
    : Math.round(area.x + (area.width - RENAME_WIDTH) / 2);
  const x = Math.min(
    Math.max(wanted, area.x + POPUP_EDGE_GAP),
    area.x + area.width - RENAME_WIDTH - POPUP_EDGE_GAP
  );
  const y = Math.max(area.y + POPUP_EDGE_GAP, Math.round(dockTop - RENAME_HEIGHT - RENAME_DOCK_GAP));
  return { x, y };
}

function closeRenameWindow() {
  if (renameWindow && !renameWindow.isDestroyed()) renameWindow.destroy();
  renameWindow = null;
  renameTarget = null;
}

function openRenameWindow(event, payload = {}) {
  let pending = null;
  let current = '';
  if (payload.kind === 'basket') {
    const basket = findBasket(payload.id);
    if (!basket) return false;
    pending = { kind: 'basket', id: basket.id };
    current = basket.name;
  } else {
    const target = store.normalizePath(payload.path);
    if (!target) return false;
    pending = { kind: 'shortcut', path: target };
    current = dockmodel.displayName(target, settings.dock_aliases);
  }
  closeRenameWindow();     // 连点两次右键时，先收掉上一个
  renameTarget = pending;
  // 渲染层给的是**窗口内坐标**（右键那个图标的中心），先换算到屏幕坐标，
  // 否则从 Dock 里改名时窗口会跑到屏幕最左边（Dock 窗口本身不在 x=0）
  const owner = event && event.sender ? BrowserWindow.fromWebContents(event.sender) : null;
  const ownerBounds = owner && !owner.isDestroyed() ? owner.getContentBounds() : null;
  const localX = Number(payload.anchorX);
  const anchorScreenX = Number.isFinite(localX) ? (ownerBounds ? ownerBounds.x : 0) + localX : NaN;
  const spot = renamePosition(anchorScreenX);
  renameWindow = winFactory.createRenameWindow({
    ...spot,
    glass: winFactory.glassEnabled(settings),
    title: `${APP_NAME} 改名`
  });
  attachDiagnostics(renameWindow, 'rename');
  winFactory.loadPage(renameWindow, 'rename.html', { value: current, kind: pending.kind });
  const win = renameWindow;
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    win.show();
    win.focus();
  });
  // 失焦即关（POP-4）：与弹窗/菜单同一口径——点别处就收掉，不留一个 alwaysOnTop 小窗浮着。
  // Enter/Esc/按钮路径照旧（它们都会先于 blur 走 rename:commit/rename:cancel 关窗）。
  win.on('blur', () => {
    if (renameWindow !== win || win.isDestroyed()) return;
    closeRenameWindow();
  });
  // 只有"当前这个窗口"关闭时才清状态：连点两次右键时，旧窗口的 closed 不能把新目标抹掉
  win.on('closed', () => {
    if (renameWindow !== win) return;
    renameWindow = null;
    renameTarget = null;
  });
  return true;
}

// ------------------------------------------------------------------ 托盘

function installTray() {
  const iconPath = path.join(__dirname, '..', '..', 'assets', 'icon.ico');
  let image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) image = nativeImage.createEmpty();
  tray = new Tray(image);
  tray.setToolTip(APP_NAME);
  const menu = Menu.buildFromTemplate([
    { label: '切换专注模式', click: () => { settings.focus_manual = !settings.focus_manual; persist(); updateFocusMode(); } },
    { label: '一键整理桌面…', click: () => openOrganizerWindow() },
    {
      label: '新建文件夹',
      click: () => {
        const created = basketModel.createBasket(settings.baskets);
        settings.baskets = created.baskets;
        persist();
        syncDock();
      }
    },
    { type: 'separator' },
    {
      label: '显示 Dock',
      type: 'checkbox',
      checked: settings.dock_enabled,
      click: (item) => {
        settings.dock_enabled = item.checked;
        persist();
        syncDock();
      }
    },
    { label: '设置…', click: () => openSettings() },
    { type: 'separator' },
    {
      label: '开机自启动',
      type: 'checkbox',
      checked: autostart.isEnabled(),
      click: (item) => {
        autostart.sync(item.checked);
        settings.autostart = item.checked;
        persist();
      }
    },
    { label: '退出', click: () => app.quit() }
  ]);
  tray.setContextMenu(menu);
  return tray;
}

// ------------------------------------------------------------------ IPC

function registerIpc() {
  // QuickLook 预览的三个通道（preview:open / preview:read / preview:media）
  preview.registerIpc();

  // 音乐律动那几个通道（viz:sources / viz:bands / viz:log / viz:status / viz:grant-state）
  viz.registerIpc();

  ipcMain.handle('state:get', () => statePayload());

  guardHandle('basket:get', (_event, { basketId } = {}) => {
    const view = basketView(findBasket(basketId));
    // 弹窗每 2 秒拿它比对一次，重画时也得带着文件夹外观，否则图标会退回系统图标再跳回来
    return view ? { ...view, entries: pinnedEntries(findBasket(basketId), withFolderSkins(view.entries)) } : view;
  });

  // 往筐里加东西。四条入口共用：拖到 Dock 的文件夹图标上、拖进文件夹弹窗、弹窗/设置面板里的
  // 「添加文件…」、设置面板的勾选清单。先把文件**移动进筐目录**再登记，所以原位置删掉也打得开。
  // 不加路径白名单（SEC-5）：用户经对话框/拖放本来就能合法加任意路径；
  // 这里只需要可信发送方校验（guardHandle），mode 逻辑不动。
  guardHandle('basket:add', async (event, { basketId, paths } = {}) => {
    const basket = findBasket(basketId);
    if (!basket) return null;
    popupPinned = true;                          // 拖入发生：弹窗钉住，等用户自己关
    return addPathsToBasket(basket, paths, `加入（来源 ${pageTag(event)}）`);
  });

  // 设置面板：往选中的筐里批量勾选（来源目录里的条目，勾上就加进去、取消就移出）。
  // 这是"一次加一堆"最省事的入口——不用一层层翻文件对话框。
  guardHandle('basket:candidates', (_event, { basketId } = {}) => {
    const basket = findBasket(basketId);
    if (!basket) return [];
    return dockmodel.basketCandidates(sourceItems(), basket.items);
  });

  // 「添加文件…」/「添加文件夹…」：选完直接登记进筐。
  // 注意 Windows 上 openFile 与 openDirectory **不能同时传**——同时传时对话框只剩选文件夹
  // （标签都变成「文件夹:」），那就没法加文件了。所以分成两个入口。
  guardHandle('basket:pick-add', async (_event, { basketId, mode } = {}) => {
    const basket = findBasket(basketId);
    if (!basket) return null;
    const wantsDirs = mode === 'dirs';
    const picked = await dialog.showOpenDialog({
      title: (wantsDirs ? '往「' : '把文件加进「') + basket.name + '」',
      buttonLabel: '添加',
      // 默认停在收录来源目录：这个程序整理的就是那里面的东西，省得每次从头翻目录
      defaultPath: sourceDir(),
      properties: wantsDirs ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections']
    });
    const empty = { added: 0, total: basket.items.length, moved: 0, copied: 0, failed: [], dir: basket.dir || '' };
    // 取消要能和"真没新增"区分开（PE-6）：渲染层分支据此决定提示口径
    if (picked.canceled) return { ...empty, canceled: true };
    if (!picked.filePaths.length) return empty;
    return addPathsToBasket(basket, picked.filePaths, `从对话框加入（${wantsDirs ? '文件夹' : '文件'}）`);
  });

  guardHandle('basket:remove', (_event, { basketId, itemPath }) => {
    const basket = findBasket(basketId);
    if (!basket) return null;
    return replaceBasket(basketModel.removeItem(basket, itemPath));
  });

  // 弹窗里拖动条目换位（3.9.0）：渲染层把系统拖拽放回弹窗自己的格子上时走这条。
  // 只重排 basket.items 的登记顺序（显示顺序 = 清单顺序），磁盘文件一概不动。
  // 归属校验（与 move-out 的 SEC-4 同款底线）：路径不在清单里就原样返回现视图，不落盘。
  guardHandle('basket:pin', (_event, { basketId, paths, pinned } = {}) => {
    const basket = findBasket(basketId);
    if (!basket) return null;
    const owned = new Set((basket.items || []).map(basketfiles.keyOf));
    const targets = new Set((paths || []).map(basketfiles.keyOf).filter(key => owned.has(key)));
    const next = (basket.pinned || []).filter(p => !targets.has(basketfiles.keyOf(p)));
    if (pinned) for (const item of basket.items) if (targets.has(basketfiles.keyOf(item))) next.push(item);
    replaceBasket({ ...basket, pinned: next });
    return popupDataFor('basket', { id: basketId });
  });

  guardHandle('basket:reorder', (_event, { basketId, path: target, index } = {}) => {
    const basket = findBasket(basketId);
    if (!basket) return null;
    const displayed = pinnedEntries(basket, (basket.items || []).map(path => ({ path })));
    const anchor = displayed[Number(index)];
    const actualIndex = anchor ? basket.items.findIndex(p => basketfiles.samePath(p, anchor.path)) : basket.items.length;
    const next = basketModel.reorderItems(basket, target, actualIndex);
    if (!next) {
      console.log(`[basket] 拒绝重排不属于筐「${basket.name}」的路径：${target}`);
      return popupDataFor('basket', { id: basket.id });
    }
    return withEntryIcons(popupDataFor('basket', { id: replaceBasket(next).id }), POPUP_NAVIGATE_ICON_WAIT_MS);
  });

  guardHandle('basket:update', (_event, { basket }) => {
    if (organizeBusy) throw new Error('整理或撤销期间不能修改筐');
    const current = findBasket(basket && basket.id);
    if (!current) return null;
    // items 与 dir 以主进程为准：这两个字段管着磁盘上的东西，不接受渲染层改写
    const merged = { ...current, ...basket, items: current.items, dir: current.dir, pinned: current.pinned };
    settings.baskets = settings.baskets.map((item) =>
      item.id === merged.id ? merged : item
    );
    persist();
    // 改名与显隐都会影响 Dock：名字变了要刷新标签，visible 变了要重算窗口尺寸
    syncDock();
    return merged;
  });

  guardHandle('basket:prune', (_event, { basketId }) => {
    const basket = findBasket(basketId);
    if (!basket) return null;
    const alive = [];
    const removed = [];
    for (const item of basket.items) {
      if (fs.existsSync(item)) alive.push(item);
      else removed.push(item);
    }
    replaceBasket(basketModel.updateItems(basket, alive));
    return { removed: removed.length };
  });

  guardHandle('basket:create', (_event, { name } = {}) => {
    const created = basketModel.createBasket(settings.baskets, name);
    const taken = new Set(settings.baskets.filter((item) => item.dir).map((item) => path.basename(item.dir)));
    created.basket.dir = resolveBasketDir(created.basket, taken);
    try {
      basketfiles.ensureDir(created.basket.dir);
      console.log(`[basket] 新筐「${created.basket.name}」的目录：${created.basket.dir}`);
    } catch (error) {
      console.log(`[basket] 新筐的目录建不起来（${created.basket.dir}）：${basketfiles.errorText(error)}`);
    }
    settings.baskets = created.baskets;
    persist();
    syncDock();
    return created.basket;
  });

  // ---------------------------------------------------------------- 选中项的操作

  // 右键「移出到桌面」：真把文件从筐目录搬回桌面（重名自动加 (2)），清单里同步去掉
  guardHandle('basket:move-out', async (_event, { basketId, paths } = {}) => {
    const basket = findBasket(basketId);
    if (!basket) return null;
    // 归属校验（SEC-4）：只动这个筐清单里的路径——渲染层传来的别的路径一律拒绝并报错。
    // 用 basketfiles.keyOf 归一（绝对化+去尾斜杠+小写），顺带把大小写变体折回清单原文，
    // 下面 movedKeys 的过滤才对得上。
    const owned = new Map();
    for (const item of basket.items || []) owned.set(basketfiles.keyOf(item), item);
    const destDir = app.getPath('desktop');
    const results = [];
    for (const item of paths || []) {
      const canonical = owned.get(basketfiles.keyOf(item));
      if (!canonical) {
        results.push({ path: item, ok: false, dest: '', error: '不属于这个筐，拒绝移出' });
        continue;
      }
      const result = await basketfiles.placeInto(destDir, canonical, { mode: 'move' });
      results.push({ path: canonical, ok: Boolean(result.ok && result.action === 'move'), dest: result.dest || '', error: result.error || result.note || (result.action === 'copy' ? '只完成复制，原件仍保留' : '') });
    }
    const movedKeys = new Set(results.filter((r) => r.ok).map((r) => basketfiles.keyOf(r.path)));
    const saved = replaceBasket(
      basketModel.updateItems(basket, (basket.items || []).filter((it) => !movedKeys.has(basketfiles.keyOf(it))))
    );
    syncDock();
    prewarmBasketIcons();
    console.log(
      `[basket] 移出到桌面 ${movedKeys.size} 条、失败 ${results.length - movedKeys.size}` +
        `（目录 ${destDir}）→ 现有 ${saved.items.length} 条`
    );
    return { results, total: saved.items.length };
  });

  // Delete / 右键「删除」：进系统回收站（可恢复），清单同步去掉。
  // 这是全应用唯一的删除面，必须逐条校验归属（SEC-1）：不在这个筐清单里的路径直接拒收，
  // 计入 failed，绝不交给 shell.trashItem。
  guardHandle('basket:trash', async (_event, { basketId, paths } = {}) => {
    const basket = findBasket(basketId);
    if (!basket) return null;
    const owned = new Map();
    for (const item of basket.items || []) owned.set(basketfiles.keyOf(item), item);
    const done = [];
    const failed = [];
    for (const item of paths || []) {
      const canonical = owned.get(basketfiles.keyOf(item));
      if (!canonical) {
        failed.push({ path: item, reason: '不属于这个筐，拒绝删除' });
        continue;
      }
      try {
        await shell.trashItem(canonical);
        done.push(canonical);
      } catch (error) {
        failed.push({ path: canonical, reason: String((error && error.message) || error) });
      }
    }
    const saved = replaceBasket(
      basketModel.updateItems(basket, (basket.items || []).filter((it) => !done.includes(it)))
    );
    syncDock();
    prewarmBasketIcons();
    // 删除一发生就立刻探一拍：回收站状态刚变，不等下一秒的节拍
    if (done.length) recycleWatchTick();
    console.log(`[basket] 删除（进回收站）${done.length} 条、失败 ${failed.length} → 现有 ${saved.items.length} 条`);
    return { done, failed, total: saved.items.length };
  });

  // 改名之后把应用里所有指向旧路径的引用一起换掉：筐清单、常用固定、Dock 快捷方式。
  // 以前只改当前筐，别的引用还指着旧路径，下一拍「清掉已不存在的登记」就会把格子弄没
  // 或者看起来名字又回去了。缓存也一起作废，免得下一帧还画旧名字。
  function renamePathReferences(oldPath, dest) {
    const swap = (item) => basketfiles.samePath(item, oldPath) ? dest : item;
    settings.baskets = (settings.baskets || []).map((item) => ({
      ...item,
      items: (item.items || []).map(swap),
      pinned: (item.pinned || []).map(swap)
    }));
    settings.dock_items = (settings.dock_items || []).map(swap);
    basketScanCache.clear();
    persist();
    syncDock();
    prewarmBasketIcons();
    // 会话白名单里记过的旧目录也换掉：改完名接着往里拖文件不该被判"归属外"
    const oldKey = basketfiles.keyOf(oldPath);
    if (popupBrowseDirs.delete(oldKey)) rememberPopupDir(dest);
    if (basketfiles.samePath(popupSessionDir, oldPath)) popupSessionDir = dest;
  }

  // F2 / 右键「重命名」：改的是磁盘上的真实名字（同盘 rename，原子）。
  // 4.0.2 起不再只认筐清单：点进子文件夹后看到的条目没有登记在清单里，但它们是应用
  // 本来拥有的目录里的东西，也该能改名。归属仍卡在同一条白名单（dirWritableInPopup），
  // 归属外的路径一律拒绝。
  guardHandle('basket:rename-item', (_event, { basketId, oldPath, newName } = {}) => {
    const basket = basketId ? findBasket(basketId) : null;
    const inBasket = Boolean(basket && (basket.items || []).some(
      (item) => basketfiles.keyOf(item) === basketfiles.keyOf(oldPath)
    ));
    const parent = oldPath ? path.dirname(String(oldPath)) : '';
    if (!inBasket && !dirWritableInPopup(parent)) return { ok: false, error: '这个文件不在筐里' };
    if (organizeBusy) return { ok: false, error: '整理或撤销期间请稍候' };
    const clean = basketfiles.sanitizeFileName(newName);
    if (!clean) return { ok: false, error: '这个名字用不了' };
    if (!fs.existsSync(oldPath)) return { ok: false, error: '文件已经不在了' };
    const dest = path.join(path.dirname(oldPath), clean);
    if (basketfiles.samePath(oldPath, dest)) return { ok: true, path: oldPath };
    if (fs.existsSync(dest)) return { ok: false, error: '已经有同名的了' };
    try {
      fs.renameSync(oldPath, dest);
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
    renamePathReferences(oldPath, dest);
    console.log(`[basket] 重命名：${path.basename(oldPath)} → ${clean}`);
    return { ok: true, path: dest };
  });

  // Ctrl+C / 右键「复制」：把真文件放进系统剪贴板（Electron 的 clipboard 模块给不了
  // 资源管理器认的文件列表，这一步交给 PowerShell 的 Set-Clipboard -Path）
  guardHandle('basket:copy-clipboard', async (_event, { paths } = {}) => {
    const list = (paths || []).filter((item) => {
      try {
        return fs.existsSync(item);
      } catch (_) {
        return false;
      }
    });
    if (!list.length) return { ok: false, error: '没有可复制的文件' };
    const res = await runPowerShell(PS_CLIP_COPY, { DESKBASKET_CLIP_PATHS: list.join('\n') });
    const ok = res.ok && res.out.includes('OK');
    return { ok, error: ok ? '' : (res.err || res.out || '剪贴板被别的程序占着').trim() };
  });

  // Ctrl+V：读剪贴板里的文件列表（带"剪切/复制"的意图），复制或移动进筐目录再登记。
  // 剪切来的也遵守保护规则：被 Dock/别的筐引用着的只复制，不搬。
  guardHandle('basket:paste-clipboard', async (_event, { basketId } = {}) => {
    const basket = findBasket(basketId);
    if (!basket) return null;
    const res = await runPowerShell(PS_CLIP_PASTE);
    if (!res.ok) return { added: 0, total: basket.items.length, moved: 0, copied: 0, failed: [], error: res.err || '读不到剪贴板' };
    let effect = 2;
    const paths = [];
    for (const line of res.out.split(/\r?\n/)) {
      if (line.startsWith('EFFECT ')) effect = Number(line.slice(7)) || 2;
      else if (line.startsWith('FILE ')) {
        try {
          paths.push(Buffer.from(line.slice(5), 'base64').toString('utf8'));
        } catch (_) {
          /* 解不出的一行放弃 */
        }
      }
    }
    console.log(`[basket] 粘贴：剪贴板读到 ${paths.length} 个文件（effect=${effect}）`);
    if (!paths.length) {
      console.log(`[basket] 粘贴：剪贴板原始输出=${JSON.stringify(res.out.slice(0, 200))} stderr=${JSON.stringify(res.err.slice(0, 200))}`);
      return { added: 0, total: basket.items.length, moved: 0, copied: 0, failed: [], error: '剪贴板里没有文件' };
    }
    const mode = effect === 5 ? 'move' : 'copy';   // 5 = 剪切，2 = 复制
    const tag = mode === 'move' ? '粘贴（剪切）' : '粘贴（复制）';
    const result = await addPathsToBasket(basket, paths, tag, { mode });
    return { ...result, error: '' };
  });

  guardHandle('basket:delete', (_event, { basketId }) => {
    const basket = findBasket(basketId);
    if (popupWindow && popupKey === `basket:${basketId}`) closeFolderPopup('筐被删');
    basketPreviewCache.delete(basketId);
    basketScanCache.delete(basketId);   // 筐没了，视图缓存跟着走（PE-1：别留无主条目）
    settings.baskets = basketModel.dropBasket(settings.baskets, basketId);
    persist();
    syncDock();
    // 删筐只删清单：筐目录连同里面的文件原样留在磁盘上，一个不删
    if (basket && basket.dir) console.log(`[basket] 已删筐「${basket.name}」，它的目录原样保留：${basket.dir}`);
    return settings.baskets;
  });

  // Dock 条目 = 系统虚拟项（此电脑/回收站/天气）＋筐（文件夹，点击弹文件夹弹窗）＋快捷方式；
  // 隐藏的筐不上 Dock。快捷方式的名字在这里就定好（别名优先），渲染层只管画
// 筐的叠放预览（1.4.0）：前 4 个条目的图标 + 总数。按「筐内容签名」缓存——
// 图标抽取走的是 PowerShell 管线，没缓存的话每次 Dock 刷新都要白抽一轮。
const basketPreviewCache = new Map();   // id -> { key, payload }

async function basketPreviewFor(basket) {
  const view = basketView(basket);
  const entries = view.entries || [];
  const key = entries.map((entry) => entry.path).join('|');
  const cached = basketPreviewCache.get(basket.id);
  if (cached && cached.key === key && Date.now() - cached.at < 30000) return cached.payload;
  const icons = [];
  for (const entry of entries.slice(0, 4)) {
    try {
      const url = await shellIcons.iconDataUrl(entry.path, 48);
      if (url) icons.push(url);
    } catch (_) {
      /* 单个图标失败不拖垮整块预览 */
    }
  }
  const payload = { count: entries.length, icons };
  basketPreviewCache.set(basket.id, { key, payload, at: Date.now() });
  return payload;
}

  ipcMain.on('dock:shape', (event, rects) => {
    const win = dockWindow;
    if (process.platform !== 'win32' || !win || win.isDestroyed() ||
        event.sender !== win.webContents || typeof win.setShape !== 'function') return;
    if (!Array.isArray(rects) || rects.length > 4096) return;
    const { width, height } = win.getContentBounds();
    // 页面和原生窗口的 resize 不一定同一拍，接收时按当前客户区再裁一次。
    const clipped = [];
    for (const rect of rects) {
      if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger) ||
          rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0) return;
      const w = Math.min(rect.width, width - rect.x);
      const h = Math.min(rect.height, height - rect.y);
      if (w > 0 && h > 0) clipped.push({ x: rect.x, y: rect.y, width: w, height: h });
    }
    const dropBounds = win.__dockNativeShape?.dropKey ? win.getBounds() : null;
    if (setDockNativeShape(win, clipped, dropBounds)) {
      setDockClickThrough(focusActive || dockManuallyHidden || !dockRevealed);
    }
  });

  // 原生形状不可用时，页面的悬停结果决定整窗是否穿透。
  // 只认 Dock 那一页（别的窗口也能发同名通道，但没必要给它改 Dock 的行为）。
  ipcMain.on('dock:interactive', (event, { interactive } = {}) => {
    if (!dockWindow || dockWindow.isDestroyed()) return;
    if (event.sender !== dockWindow.webContents || dockWindow.__dockNativeShape) return;
    if (!dockCanInteract()) { setDockClickThrough(true); return; }
    // 拖拽期间窗口必须保持"活的"：这一刻把鼠标放走，落点就没了（见 dockDragHeld）
    if (dockDragHeld()) return;
    setDockClickThrough(!interactive);
  });

  ipcMain.handle('dock:get', async () => {
    const baskets = [];
    for (const basket of settings.baskets.filter((item) => item.visible !== false)) {
      baskets.push({
        id: basket.id,
        name: basket.name,
        color: basket.color,
        // 叠放预览（1.4.0）：筐色底板上 2×2 摆前 4 个条目的图标 + 数量角标；
        // 图标走既有抽取管线（命中缓存就是零成本），按筐内容签名缓存
        preview: await basketPreviewFor(basket)
      });
    }
    return {
      specials: settings.dock_specials
        .filter((id) => process.platform === 'win32' || id === 'weather')   // 开始菜单等是 Windows 概念
        .map((id) => specials.findSpecial(id))
        .filter(Boolean)
        .map((item) => ({ id: item.id, label: item.label, kind: item.kind || 'shell' })),
      baskets,
      shortcuts: settings.dock_items.map((item) => ({
        path: item,
        name: dockmodel.displayName(item, settings.dock_aliases),
        // 悬空条目（1.4.0）：指向的文件没了就如实标记，Dock 灰显 + 名字上墙，右键可清理
        missing: !pathExists(item)
      }))
    };
  });

  ipcMain.handle('special:icon', (_event, { id }) => specialIconFor(id));

  // 天气项不走 shell 打开（要三层兜底 + 应用是否装着的判断），单独一条路。
  // 点了会做事：先把可能滞留的自绘菜单收掉（POP-1）
  ipcMain.handle('special:open', (_event, { id }) => {
    closeMenuIfOpen();
    return id === specials.WEATHER_ID
      ? openWeatherApp()
      : id === specials.WINDOWS_ID
        ? openStartMenu()
        : openSpecial(id);
  });

  // 天气：快照（Dock 图标下的气温、悬浮卡片都读它）／立刻刷新／打开天气应用／悬浮卡片
  ipcMain.handle('weather:get', () => weatherPayload());
  ipcMain.handle('weather:refresh', () => {
    closeMenuIfOpen();   // POP-1：天气入口（设置面板「立即刷新」等）
    return refreshWeather(true);
  });
  ipcMain.handle('weather:open-app', () => {
    closeMenuIfOpen();   // POP-1
    return openWeatherApp();
  });
  ipcMain.handle('weather:card-show', (event, { itemCenterX } = {}) => {
    if (!dockWindow || event.sender !== dockWindow.webContents || !dockCanInteract()) return false;
    closeMenuIfOpen();   // POP-1：悬停天气图标时也把可能滞留的菜单收掉
    return showWeatherCard(itemCenterX);
  });
  ipcMain.handle('weather:card-hide', () => {
    hideWeatherCard();
    return true;
  });

  ipcMain.handle('dock:remove-special', (_event, { id }) => {
    settings.dock_specials = settings.dock_specials.filter((item) => item !== id);
    if (id === specials.WEATHER_ID) {
      // 天气撤下来了：定时请求停掉（不取就别白打接口），悬浮卡片也收掉
      stopWeatherRefresh();
      hideWeatherCard();
    }
    persist();
    syncDock();
    return settings.dock_specials;
  });

  guardHandle('dock:add', (event, { paths }) => {
    closeMenuIfOpen();   // POP-1：往 Dock 拖入也算"点了会做事"
    return addDockPaths(paths, pageTag(event));
  });

  // 设置面板里的"逐个添加"：列出来源目录里可收录的条目，并标出哪些已经在 Dock 上
  ipcMain.handle('dock:candidates', () =>
    dockmodel.shortcutCandidates(sourceItems(), settings.dock_items)
  );

  // 从磁盘任意位置挑文件加进 Dock（不限于来源目录）
  ipcMain.handle('dock:pick', async () => {
    closeMenuIfOpen();   // POP-1
    const options = {
      title: '选择要放进 Dock 的快捷方式',
      buttonLabel: '加入 Dock',
      defaultPath: sourceDir(),
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '快捷方式与程序', extensions: ['lnk', 'url', 'exe'] },
        { name: '全部文件', extensions: ['*'] }
      ]
    };
    const owner = settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : null;
    // 两个重载分开写：不要把 undefined 当第一个参数传进去
    const picked = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    if (picked.canceled || !picked.filePaths.length) return settings.dock_items;
    return addDockPaths(picked.filePaths);
  });

  // 设置面板「收录来源目录 → 浏览…」：挑一个目录，交回渲染层走 settings:update 落盘
  ipcMain.handle('dir:pick', async (_event, { purpose } = {}) => {
    closeMenuIfOpen();   // POP-1
    const owner = settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : null;
    const forBaskets = purpose === 'baskets';
    const options = {
      title: forBaskets ? '选择筐的文件目录' : '选择收录来源目录',
      buttonLabel: '选这个目录',
      defaultPath: forBaskets ? basketRoot() : sourceDir(),
      properties: ['openDirectory', 'createDirectory']
    };
    // 两个重载分开写：不要把 undefined 当第一个参数传进去
    const picked = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    if (picked.canceled || !picked.filePaths.length) return null;
    return picked.filePaths[0];
  });

  guardHandle('dock:remove', (event, { itemPath }) => {
    settings.dock_items = dockmodel.removeItem(settings.dock_items, itemPath);
    const blocked = dockmodel.addItem(settings.dock_removed, itemPath);
    settings.dock_removed = blocked.items;
    // 别名跟着条目一起清掉，不然配置里会留一条指向"已不在 Dock 上"的路径的名字
    const key = store.pathKey(itemPath || '');
    const kept = {};
    for (const [target, alias] of Object.entries(settings.dock_aliases || {})) {
      if (store.pathKey(target) !== key) kept[target] = alias;
    }
    settings.dock_aliases = kept;
    // 记录来源页：条目被"莫名移除"时，这条日志能指出是谁干的
    console.log(
      `[dock] 移除条目（来源 ${pageTag(event)}）${path.basename(String(itemPath || ''))} → 现有 ${settings.dock_items.length} 条`
    );
    persist();
    syncDock();
    return settings.dock_items;
  });

  guardHandle('dock:reorder', (event, { items }) => {
    const next = store.normalizePathList(items);
    // 只许"重排"，不许改集合（SEC-8）：normalizePathList 之后与现有清单比集合是否相同。
    // 数量变了曾经导致条目被整表清空（配置丢失事故），集合变了就拒绝落盘。
    const beforeKeys = settings.dock_items.map((item) => store.pathKey(item)).sort();
    const afterKeys = next.map((item) => store.pathKey(item)).sort();
    const sameSet =
      beforeKeys.length === afterKeys.length &&
      beforeKeys.every((key, index) => key === afterKeys[index]);
    if (!sameSet) {
      console.log(
        `[dock] 重排的条目集合与现有不一致（${settings.dock_items.length} → ${next.length}，来源 ${pageTag(event)}），拒绝落盘`
      );
      return settings.dock_items;
    }
    settings.dock_items = next;
    persist();
    syncDock();
    return settings.dock_items;
  });

  // 点击 Dock 快捷方式：指向文件夹的弹文件夹弹窗（再点一次收起），其余交给系统打开
  guardHandle('dock:activate', async (_event, { path: target, itemCenterX }) => {
    closeMenuIfOpen();   // POP-1：点 Dock 不发生焦点转移，菜单收不到自己的 blur
    // 归属校验（SEC-2）：目标必须在 Dock 清单里（或对上系统项的解析名），否则不开
    if (!dockTargetAllowed(target)) {
      console.log(`[dock] 拒绝打开不在 Dock 上的条目：${target}`);
      return { opened: 'app', ok: false, error: '这一项不在 Dock 上' };
    }
    cancelPopupBlurClose();
    const dirTarget = dirTargetForShortcut(target);
    if (dirTarget) {
      const result = await toggleFolderPopup('dir', { path: dirTarget }, itemCenterX);
      return { opened: result.open ? 'popup' : 'none' };
    }
    if (popupWindow) closeFolderPopup('点开了别的条目');
    const error = await shell.openPath(target);
    return { opened: 'app', ok: !error, error: error || '' };
  });

  // 点击 Dock 里的文件夹（筐）：切换对应弹窗
  guardHandle('folder:toggle', (_event, { kind, id, path: target, itemCenterX }) => {
    closeMenuIfOpen();   // POP-1
    if (kind !== 'basket') {
      // dir 视图的根必须有静态归属（SEC-2）：否则任意路径一起头，下面的文件就都能 open 了。
      // 当前渲染层只发 basket（dock.js 只 toggleFolder({kind:'basket'})），这条是兜底。
      if (!staticFileAllowed(target)) {
        console.log(`[popup] 拒绝对归属外目录弹窗：${target}`);
        return { open: false };
      }
      return toggleFolderPopup('dir', { path: target }, itemCenterX);
    }
    return toggleFolderPopup('basket', { id }, itemCenterX);
  });

  // 右键菜单：自绘菜单窗（见 openMenuWindow）。返回被选中的 key，取消返回 null。
  ipcMain.handle('menu:open', (event, payload = {}) => openMenuWindow(event, payload));

  // 菜单窗加载完来取要画哪些项
  ipcMain.handle('menu:items', () => menuItems);

  ipcMain.handle('menu:pick', (_event, { key } = {}) => {
    const picked = key === undefined ? null : String(key);
    // 「重命名」会打开行内输入框：这一刻就把弹窗护住。等渲染层上报再护就来不及了——
    // 菜单关掉后补挂的失焦收窗只有 220ms，IPC 往返经常比它慢（实测弹窗先收、名字白改）。
    if (picked && MENU_EDITOR_KEYS.has(picked)) {
      popupEditorPendingUntil = Date.now() + POPUP_EDITOR_PENDING_MS;
      cancelPopupBlurClose();
    }
    closeMenuWindow(picked);
    return true;
  });

  ipcMain.handle('menu:dismiss', () => {
    closeMenuWindow(null);
    return true;
  });

  ipcMain.handle('popup:ready', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win !== popupWindow || !popupPayload) return null;
    popupPageReady = true;      // 页面已就绪，这个窗口之后可以复用
    return withEntryIcons(rebuildPopupPayload());
  });

  ipcMain.handle('popup:present', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    // showInactive：显示但不抢用户当前应用的焦点（Dock 本身也不抢焦点，体验一致）
    if (win !== popupWindow || win.isDestroyed()) return false;
    // 正在收起（closeFolderPopup 已经把内容清了）：别掐掉隐藏定时器、也别把窗口
    // 重新露出来，让收起动画走完（POP-3）。这一条同时挡住"收起动画期间点到窗口"
    // 把 away 轮询又挂回去、对着马上要隐藏的窗口空转的问题。
    if (!popupKey || !popupPayload) return false;
    // 关掉上一次收起留下的隐藏定时器：关闭动画 210ms 内再次打开不能被旧定时器盖掉（POP-3）
    clearTimeout(popupHideTimer);
    popupHideTimer = null;
    clearPopupIdleRelease();   // 又被打开了：别让"空闲释放"把它拆掉
    // 等页面画出第一帧再显示：不然窗口先亮起来、内容后到，磨砂模式会闪一下空白矩形
    // （看起来就是"弹出来一顿"）。复用热窗口时早就画好了，这里不会等。
    if (!popupPainted) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 150);
        win.once('ready-to-show', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      popupPainted = true;
    }
    if (win.isDestroyed() || win !== popupWindow) return false;
    // 从"点下去"到"真的看见"花了多久——量弹窗手感的：第一次要起渲染进程，
    // 之后复用热窗口应该只有几毫秒
    if (popupOpenedAt) {
      console.log(`[popup] ${popupOpenMode}：从点击到显示 ${Date.now() - popupOpenedAt}ms`);
      popupOpenedAt = 0;
      popupOpenMode = '';
    }
    win.showInactive();
    // 窗口真露面了才开"鼠标离开就关"的轮询（POP-3）：对隐藏窗口跑没有意义，白留定时器
    if (win.isVisible()) startPopupAwayWatch();
    return true;
  });

  ipcMain.handle('popup:close', () => {
    closeFolderPopup('页面要求');
    return true;
  });

  // 弹窗要吃键盘（行内改名等）：推到前台并聚焦。弹窗平时 showInactive 不抢焦点，
  // 但右键菜单（另一个小窗口）关掉之后焦点不一定回来——改名输入框没有键盘焦点就是摆设。
  // focus 事件会取消失焦自动关的定时器，这里不会和"鼠标离开就收"打架。
  ipcMain.handle('popup:focus', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || win !== popupWindow) return false;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return true;
  });

  // 行内改名期间把弹窗钉住：右键菜单关掉后主进程补挂的 220ms「失焦就收」、鼠标离开轮询、
  // Dock 收起/热键，全都不许把输入框收掉（否则打了一半的名字被当成取消，格子画回原名）。
  // 只认当前弹窗窗口自己发的状态，别的窗口改不了这个标志。
  ipcMain.handle('popup:rename-state', (event, { active } = {}) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || win !== popupWindow) return false;
    popupEditorActive = Boolean(active);
    if (popupEditorActive) {
      popupEditorPendingUntil = 0;   // 正式接管，宽限期不再需要
      cancelPopupBlurClose();
      clearPopupIdleRelease();
    } else {
      popupEditorPendingUntil = 0;
      // 不主动补挂「失焦就收」：刚改完名让用户看清状态行的回执，鼠标移开交给
      // away 轮询自然收起；真失焦了 blur 事件自己会补挂。
    }
    return true;
  });

  // 从筐里把文件拖出去（格子 dragstart → 这里）：作为系统拖拽源交给资源管理器/桌面。
  // 拖出去 = 复制一份到落点，筐里那份保留——startDrag 拿不到"拖到哪了/放没放下"的回执，
  // 做不到"拖出去就从筐里消失"；真要移出用右键「移出到桌面」。
  // 载荷纪律（DeskBox drag_contract 8.1.1 的坑）：startDrag 的 { file } 走原生 CF_HDROP，
  // 只有 Files、不带文本格式——千万别改成渲染层 setData 文本路径再拖，那会被映射成
  // text/plain+text/uri-list，接收端 dataTransfer.types 变三样，微信收得下、别的
  // Electron 应用反而拒收。接收端（drop）也只认 api.pathsFromFiles() 给的文件列表。
  ipcMain.on('basket:item-drag', async (event, { path: target } = {}) => {
    if (!trustedSender(event)) {
      console.log(`[ipc] 拒绝非本应用窗口调用 basket:item-drag（${pageTag(event)}）`);
      return;
    }
    if (!target || !staticFileAllowed(target) || !fs.existsSync(target)) return;
    let icon = nativeImage.createEmpty();
    try {
      const url = await shellIcons.iconDataUrl(target, settings.icon_size || 48);
      if (url) icon = nativeImage.createFromDataURL(url);
    } catch (_) {
      /* 取不到就退兜底图标 */
    }
    if (icon.isEmpty()) {
      icon = nativeImage.createFromPath(path.join(__dirname, '..', '..', 'assets', 'icon.ico'));
    }
    if (icon.isEmpty()) return;
    try {
      event.sender.startDrag({ file: target, icon });
    } catch (error) {
      console.log(`[basket] 拖出失败：${String((error && error.message) || error)}`);
    }
  });

  // startDrag 无成功回执，原件始终保留；明确移动走 move-out。
  guardHandle('basket:drag-out', (_event, { basketId, path: target } = {}) => {
    const basket = findBasket(basketId);
    if (!basket || !(basket.items || []).some(item => basketfiles.samePath(item, target))) return { ok: false, error: '不属于这个筐' };
    popupPinned = true;
    return { ok: true, mode: 'copy', originalRetained: true };
  });

  // 渲染层报"有东西正拖在弹窗上"（dragover 起、dragleave 出窗或 drop 止）：
  // 拖拽期间弹窗不许自动收——它就是这个文件唯一可能的落点
  ipcMain.on('popup:drag-state', (_event, payload = {}) => {
    popupExternalDrag = Boolean(payload && payload.dragging);
    popupExternalDragAt = popupExternalDrag ? Date.now() : 0;
    if (popupExternalDrag) {
      clearTimeout(popupBlurTimer);
      popupBlurTimer = null;
    }
  });

  // 弹窗内导航：进入子目录 / 返回上级。窗口不动，磨砂背景也不变。
  // 图标只等很短一下（热缓存是立刻的），剩下的由渲染层自己补——翻目录要立刻出内容。
  ipcMain.handle('popup:navigate', async (event, { path: target }) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win !== popupWindow || !target) return null;
    // 归属闸门（SEC-2）：只许在会话走过的地方与本就归属的目录之间上/下一格
    if (!canEnterPopupDir(target)) {
      console.log(`[popup] 拒绝对归属外目录的浏览：${target}`);
      return null;
    }
    const listing = filebrowse.listEntries(target);
    const entries = withFolderSkins(listing.entries || []);
    if (!listing.error) rememberPopupDir(target);   // 真走过去了才记进会话（SEC-2）
    const result = await withEntryIcons(
      {
        kind: 'dir',
        name: path.basename(target) || target,
        path: target,
        parent: filebrowse.parentOf(target),
        entries,
        error: listing.error,
        iconSize: settings.icon_size
      },
      POPUP_NAVIGATE_ICON_WAIT_MS
    );
    // 预热挪到返回值算完之后（AN-2，warmEntryIcons 内部再 setImmediate 分拍）：
    // 原来是同步逐个探测（.lnk 的 statSync+readFileSync）堵在 handler 首轮，拖慢这次返回
    warmEntryIcons(entries, settings.icon_size);
    return result;
  });

  // 弹窗里「新建文件夹」（4.0）：筐视图建在筐目录里，并当场登记成筐的顶层条目——
  // 筐的清单只认登记过的路径，光在磁盘上建个目录是看不见的（这就是用户说的
  // "得先在桌面上建好再拖进来"）。dir 视图建在当前目录里，目录是实时列出来的，刷一下就在。
  guardHandle('popup:create-folder', (event, { kind, basketId, path: parentPath } = {}) => {
    const basket = basketId ? findBasket(basketId) : null;
    let parent = store.normalizePath(parentPath) || '';
    let registerInto = '';

    if (kind === 'basket' || (parentPath === undefined && basket)) {
      if (!basket) return { ok: false, error: '这个筐已经不在了' };
      // 筐目录可能还没定过、或者被用户删掉了：与"加文件"同一条路，按筐名重新定一个
      const taken = new Set(settings.baskets.filter((item) => item.dir).map((item) => path.basename(item.dir)));
      parent = resolveBasketDir(basket, taken);
      try {
        basketfiles.ensureDir(parent);
      } catch (error) {
        return { ok: false, error: '筐的文件夹建不起来：' + basketfiles.errorText(error) };
      }
      if (!basket.dir) replaceBasket({ ...basket, dir: parent });
      registerInto = basket.id;
    } else {
      parent = dirWritableInPopup(parent);
      if (!parent) {
        console.log(`[popup] 拒绝在归属外目录新建文件夹：${parentPath}`);
        return { ok: false, error: '这个位置不允许新建文件夹' };
      }
    }

    let created = '';
    try {
      created = createFolderIn(parent);
    } catch (error) {
      return { ok: false, error: '新建文件夹失败：' + basketfiles.errorText(error) };
    }

    if (registerInto) {
      const current = findBasket(registerInto);
      if (current) {
        replaceBasket(basketModel.addItem(current, created).basket);
        syncDock();
      }
    }
    console.log(`[popup] 新建文件夹：${created}（来源 ${pageTag(event)}）`);
    return { ok: true, path: created, name: path.basename(created) };
  });

  // 把拖进弹窗的文件放进指定文件夹（4.0）：在子文件夹格子上松手 = 放进那一格，
  // dir 视图里松手 = 放进当前这个目录。落在筐根目录仍走 addPathsToBasket（那里要登记成
  // 筐的条目）；落进子文件夹就不登记——它是那一层文件夹里的东西，不属于筐的顶层清单。
  guardHandle('popup:drop-into', async (event, { basketId, dir, paths } = {}) => {
    const list = (Array.isArray(paths) ? paths : []).map(store.normalizePath).filter(Boolean);
    if (!list.length) return { ok: false, error: '没有可放入的文件' };
    const target = dirWritableInPopup(dir);
    if (!target) {
      console.log(`[popup] 拒绝把文件放进归属外目录：${dir}`);
      return { ok: false, error: '这个位置不允许放入文件' };
    }
    const basket = basketId ? findBasket(basketId) : null;
    if (basket && basket.dir && basketfiles.samePath(basket.dir, target)) {
      popupPinned = true;   // 放完别自动收：用户还要接着收拾
      const result = await addPathsToBasket(basket, list, `拖进筐（来源 ${pageTag(event)}）`);
      return { ok: true, ...result, target, registered: true };
    }
    popupPinned = true;
    // 被 Dock / 别的筐引用着的只复制不移动；本筐自己的条目允许真移（筐根 → 子文件夹，
    // 跟资源管理器里同一块盘内拖动的语义一致），旧登记会在下次读筐视图时按"文件不在了"清掉
    const protect = protectedKeysFor(basket ? basket.id : undefined);
    const failed = [];
    let moved = 0;
    let copied = 0;
    let skipped = 0;
    for (const item of list) {
      if (basketfiles.isInside(target, item)) { skipped += 1; continue; }   // 已经在里面了
      if (!fs.existsSync(item)) { failed.push({ name: path.basename(item), reason: '源文件不存在' }); continue; }
      const mode = protect.has(basketfiles.keyOf(item)) ? 'copy' : 'move';
      const result = await basketfiles.placeInto(target, item, { mode });
      if (!result.ok) { failed.push({ name: path.basename(item), reason: result.error }); continue; }
      if (result.action === 'move') moved += 1; else copied += 1;
    }
    if (basket) basketScanCache.delete(basket.id);
    console.log(
      `[popup] 拖入 ${target}：移动 ${moved}、复制 ${copied}、跳过 ${skipped}、失败 ${failed.length}` +
        `（来源 ${pageTag(event)}）`
    );
    return { ok: true, moved, copied, skipped, failed, target, registered: false };
  });

  // 拖右下角把手改弹窗尺寸（#3）：夹到合法范围与所在屏工作区内，再 setBounds，
  // 触发的 resized 会被防抖落盘。返回 false 表示这个窗口已经不算数了（被顶掉/销毁）。
  ipcMain.handle('popup:resize', (event, { width, height } = {}) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win !== popupWindow || !win || win.isDestroyed()) return false;
    let w = Math.round(Number(width));
    let h = Math.round(Number(height));
    if (!Number.isFinite(w) || !Number.isFinite(h)) return false;
    w = Math.max(store.POPUP_WIDTH_MIN, Math.min(store.POPUP_WIDTH_MAX, w));
    h = Math.max(store.POPUP_HEIGHT_MIN, Math.min(store.POPUP_HEIGHT_MAX, h));
    const area = activeDisplay().workArea;
    w = Math.min(w, area.width - POPUP_EDGE_GAP * 2);
    h = Math.min(h, area.height - POPUP_EDGE_GAP * 2);
    const bounds = win.getBounds();
    win.setBounds({ x: bounds.x, y: bounds.y, width: w, height: h });
    return true;
  });

  ipcMain.handle('file:icon', (_event, { path: target, size }) => iconFor(target, size || 48));

  // 打开/定位文件（SEC-2）：只放行归属白名单内的路径——筐条目、筐目录/桌面/来源目录/
  // Dock 目录之下，或当前弹窗会话真浏览过的地方。渲染层调用场景（popup.js 双击与右键、
  // dock.js 右键）全部落在这些范围里，正常 UX 不受影响。
  guardHandle('file:open', async (_event, { path: target }) => {
    if (!target) return false;
    if (!fileOpAllowed(target)) {
      console.log(`[file] 拒绝打开归属外的路径：${target}`);
      return { ok: false, error: '这个位置不在本应用可打开的范围里' };
    }
    const error = await shell.openPath(target);
    return { ok: !error, error: error || '' };
  });

  guardHandle('file:reveal', (_event, { path: target }) => {
    if (!target) return true;
    if (!fileOpAllowed(target)) {
      console.log(`[file] 拒绝定位归属外的路径：${target}`);
      return false;
    }
    shell.showItemInFolder(target);
    return true;
  });

  guardHandle('file:list', (_event, { path: target }) => filebrowse.listEntries(target));

  ipcMain.handle('window:settings', () => {
    openSettings();
    return true;
  });

  // 性能面板：把 Electron 自己报的各进程内存加总。workingSetSize 单位是 KB
  // （官方文档口径），这里换成 MB 给设置面板显示——比让用户去任务管理器里数
  // "哪几个 DeskBasket.exe 才是这个程序的"直观得多。
  guardHandle('perf:metrics', () => {
    const metrics = app.getAppMetrics();
    let total = 0;
    let privateBytes = 0;
    let renderers = 0;
    for (const item of metrics) {
      const memory = item && item.memory;
      if (memory && typeof memory.workingSetSize === 'number') total += memory.workingSetSize;
      if (memory && typeof memory.privateBytes === 'number') privateBytes += memory.privateBytes;
      if (item && (item.type === 'Tab' || item.type === 'Renderer')) renderers += 1;
    }
    return {
      processes: metrics.length,
      renderers,
      totalMB: Math.round(total / 1024),
      privateMB: Math.round(privateBytes / 1024)
    };
  });

  // 改名：Dock 右键「改名…」与设置面板里的「改名」都走这里
  ipcMain.handle('rename:open', (event, payload = {}) => openRenameWindow(event, payload));

  ipcMain.handle('rename:commit', (_event, payload = {}) => {
    const target = renameTarget;
    if (!target) return false;
    const alias = store.normalizeAlias(payload.value);
    if (target.kind === 'basket') {
      const basket = findBasket(target.id);
      closeRenameWindow();
      if (!basket || !alias || alias === basket.name) return false;
      replaceBasket({ ...basket, name: alias });
    } else {
      const next = { ...settings.dock_aliases };
      // 输入的就是文件名本身 → 等于没改名，把别名删掉，免得配置里留一条无意义的记录
      if (!alias || alias === dockmodel.displayName(target.path, {})) delete next[target.path];
      else next[target.path] = alias;
      settings.dock_aliases = next;
      closeRenameWindow();
      persist();
    }
    syncDock();
    // 不再额外 broadcastState（PE-3）：两个分支到这里都已经 persist 过，
    // persist 自己会全窗口广播一次，再发就是重复（Dock 收到两遍会连刷两次）
    return true;
  });

  ipcMain.handle('rename:cancel', () => {
    closeRenameWindow();
    return true;
  });

  ipcMain.handle('window:close', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) win.close();
    return true;
  });

  // 渲染层要提示用户时走这里：由主进程弹，不阻塞页面。
  // （Dock 窗口 focusable:false，页内的 alert 会把渲染进程卡住，跟 window.prompt 一个坑）
  ipcMain.handle('ui:alert', async (_event, payload = {}) => {
    const message = String(payload.text || '').slice(0, 500);
    if (!message) return false;
    await dialog.showMessageBox({
      type: 'warning',
      title: APP_NAME,
      message,
      buttons: ['好']
    });
    return true;
  });

  // settings:update 的键白名单（SEC-6）：只认 settings.js 的 push/Set 里那些标量设置键。
  // baskets 必须走 basket:update（items/dir 以主进程为准的保护在那边），dock_items 走 dock:*；
  // 其余未知键一律忽略并记日志——渲染层不能借 patch 整体覆写配置。
  const SETTINGS_PATCH_KEYS = new Set([
    'accent_mode', 'theme_mode', 'reduce_motion', 'idle_release', 'music_viz',
    'viz_style', 'viz_theme', 'viz_width', 'viz_reflect', 'viz_position', 'viz_align',
    'icon_size', 'shortcuts_dir', 'basket_dir',
    'folder_skin',
    'dock_enabled', 'dock_auto_hide', 'dock_icon_size', 'dock_magnify',
    'dock_bottom_gap', 'dock_display', 'dock_specials', 'weather_city',
    'dock_hotkey', 'low_memory', 'focus_manual', 'focus_fullscreen'
  ]);
  const SETTINGS_PATCH_DENIED = new Set(['baskets', 'dock_items']);

  function sanitizeSettingsPatch(patch) {
    const clean = {};
    for (const [key, value] of Object.entries(patch || {})) {
      if (SETTINGS_PATCH_DENIED.has(key)) {
        console.log(`[settings] 拒绝经 settings:update 覆写 ${key}（走 basket:update / dock:*）`);
        continue;
      }
      if (!SETTINGS_PATCH_KEYS.has(key)) {
        console.log(`[settings] 忽略未知设置键：${key}`);
        continue;
      }
      clean[key] = value;
    }
    return clean;
  }

  // 设置补丁的统一入口：合并 → 主题解析 → 落盘 → 按变化面同步 Dock，返回新设置。
  // settings:update 和 settings:reset 都走这一条路，行为不会分叉。
  function applySettingsPatch(rawPatch) {
    if (organizeBusy || basketAddActive || fileMutationBusy) throw new Error('文件操作进行中，请稍候修改设置');
    const patch = sanitizeSettingsPatch(rawPatch);   // SEC-6：键白名单在合并前过滤
    const before = {
      dock_enabled: settings.dock_enabled,
      dock_auto_hide: settings.dock_auto_hide,
      dock_icon_size: settings.dock_icon_size,
      dock_magnify: settings.dock_magnify,
      dock_bottom_gap: settings.dock_bottom_gap,
      dock_display: settings.dock_display,
      dock_specials: (settings.dock_specials || []).join(','),
      dock_hotkey: settings.dock_hotkey,
      shortcuts_dir: settings.shortcuts_dir,
      theme_mode: settings.theme_mode,
      weather_city: settings.weather_city,
      low_memory: settings.low_memory,
      music_viz: settings.music_viz,
      viz_width: settings.viz_width,
      viz_position: settings.viz_position,
      viz_align: settings.viz_align,
      reduce_motion: settings.reduce_motion,
      basket_count: settings.baskets.length
    };
    settings = store.mergedSettings({ ...settings, ...(patch || {}) });
    // 主题要在 persist（=广播）之前解析好：nativeTheme 先切，页面配色（媒体查询）
    // 与系统材质会跟着 state:changed 同一拍到位
    if (settings.theme_mode !== before.theme_mode) applyTheme();
    persist();
    // 音乐律动：开关切换、或减弱动画被打开（律动属于装饰动画，一并收）→ 收敛到该开的开、该关的关；
    // 只是换了 Dock 所在屏（activeDisplay 变了）→ 条子跟着挪到新屏底边。
    if (
      settings.music_viz !== before.music_viz ||
      settings.reduce_motion !== before.reduce_motion ||
      settings.low_memory !== before.low_memory
    ) {
      viz.applySetting();
    } else if (
      settings.dock_display !== before.dock_display ||
      settings.viz_width !== before.viz_width ||
      settings.viz_position !== before.viz_position ||
      settings.viz_align !== before.viz_align
    ) {
      // 换屏 / 改了频谱宽度、位置、对齐：重新摆一次
      viz.position();
    }
    if (settings.weather_city !== before.weather_city) {
      // 换了城市：坐标要重新查，立刻刷一次（不等下一个 15 分钟）
      weatherPlace = null;
      weatherSnapshot = null;
      refreshWeather().catch(() => {});
      hideWeatherCard();
    }
    const weatherOn = settings.dock_specials.includes(specials.WEATHER_ID);
    const weatherWas = before.dock_specials.includes(specials.WEATHER_ID);
    if (weatherOn && !weatherWas) startWeatherRefresh();   // 刚把天气摆上 Dock
    if (!weatherOn && weatherWas) {
      // 天气图标被撤下：停掉定时请求（不取就不要白打接口），卡片也跟着收
      stopWeatherRefresh();
      hideWeatherCard();
    }
    const binOn = settings.dock_specials.includes('recyclebin');
    const binWas = before.dock_specials.includes('recyclebin');
    if (binOn && !binWas) startRecycleWatch();   // 刚把回收站摆上 Dock
    if (!binOn && binWas) stopRecycleWatch();    // 撤下来就别每秒扫盘了
    if (settings.dock_hotkey !== before.dock_hotkey) registerDockHotkey();
    if (settings.dock_enabled !== before.dock_enabled) syncDock();
    if (settings.dock_auto_hide !== before.dock_auto_hide) {
      applyDockLayerMode();
      tickDockAutoHide();
    }
    if (settings.shortcuts_dir !== before.shortcuts_dir) {
      // 收录来源换了：黑名单按文件名跟到新目录（以前移除过的同名文件不再自动收录），
      // 与黑名单冲突的现存条目一并请出 Dock，然后常规同步把新目录里的补进来
      settings.dock_removed = dockmodel.migrateRemoved(settings.dock_removed, sourceItems());
      settings.dock_items = dockmodel.removeItems(settings.dock_items, settings.dock_removed);
      persist();
      syncDockItems();
      syncDock();
    } else if (
      settings.dock_icon_size !== before.dock_icon_size ||
      settings.dock_magnify !== before.dock_magnify ||
      settings.dock_bottom_gap !== before.dock_bottom_gap ||
      settings.dock_display !== before.dock_display ||
      // 增删系统图标（此电脑/回收站/天气）也会改变条目数 → Dock 要重算宽度
      settings.dock_specials.join(',') !== before.dock_specials ||
      settings.baskets.length !== before.basket_count
    ) {
      // 换屏（primary ⇄ mouse ⇄ 下标）要重算底边锚点与居中，跟改尺寸/抬起同一套处理
      // （内容刷新交给上面 persist 的 broadcastState，这里不用再单发一遍，PE-3；
      //  dock_magnify 决定顶部余量留多少——放大档位变了窗口高要跟着重算）
      applyDockGeometry();
      // 律动条贴在 Dock 上方：Dock 宽度/落点一变，条子跟着重算，别留在旧位置
      viz.position();
    }
    updateFocusMode();
    if (settings.low_memory !== before.low_memory) {
      iconCache.clear(); shortcutCache.clear();
      shellIcons.clearMemory();
      schedulePopupIdleRelease(); scheduleWeatherCardIdleRelease();
    }
    return settings;
  }

  guardHandle(
    'settings:update',
    (_event, { patch }) => applySettingsPatch(patch),
    () => settings   // 拒绝时仍回一份当前设置：settings.js 会直接拿返回值继续 render
  );

  // 「恢复默认」：设置窗口里能调的那些项回到 DEFAULTS；筐、Dock 条目、弹窗尺寸、
  // 开机自启这类用户数据/系统登记不动。
  const RESETTABLE_KEYS = [
    'accent_mode', 'theme_mode', 'reduce_motion', 'idle_release', 'music_viz', 'icon_size', 'folder_skin',
    'viz_style', 'viz_theme', 'viz_width', 'viz_reflect', 'viz_position', 'viz_align',
    'dock_enabled', 'dock_auto_hide', 'dock_icon_size',
    'dock_magnify', 'dock_bottom_gap', 'dock_display', 'weather_city',
    'dock_hotkey', 'low_memory', 'focus_manual', 'focus_fullscreen'
  ];
  ipcMain.handle('settings:reset', () => {
    const patch = {};
    for (const key of RESETTABLE_KEYS) patch[key] = store.DEFAULTS[key];
    return applySettingsPatch(patch);
  });

  ipcMain.handle('autostart:get', () => ({
    enabled: autostart.isEnabled(),
    command: autostart.currentCommand(),
    supported: autostart.isSupported(),
    // 渲染层要分 win32/macOS 说不同的话（见 autostart.js 的两条实现），而它那边
    // contextIsolation 下没有 process，只能由主进程把平台报过去
    platform: process.platform
  }));

  ipcMain.handle('autostart:set', (_event, { enabled }) => {
    autostart.sync(Boolean(enabled));
    settings.autostart = Boolean(enabled);
    persist();
    return autostart.isEnabled();
  });
}

// ------------------------------------------------------------------ 生命周期

// 命令行开关：`electron . --settings` 直接打开设置窗口（调试与截图核对用；
// 平时仍从托盘菜单打开）
function wantsSettingsWindow() {
  return process.argv.slice(1).includes('--settings');
}

function bootstrap() {
  settings = store.loadSettings();
  ensureBasket();
  // 启动时落一次盘：把 normalizeBaskets 给缺色筐补出来的主色固定下来。
  // 颜色本就按 id 稳定分配，但存一次能保证即使日后色板扩容或删筐，老筐的颜色也不会漂。
  persist();
  applyTheme();   // 解析深浅色（theme_mode + 壁纸亮度），设 nativeTheme，更新 resolvedTheme
  syncDockItems();
  syncDock();
  installTray();
  startDockAutoHide();
  startDockClickThrough();
  registerDockHotkey();
  updateFocusMode();
  focusTimer = setInterval(updateFocusMode, 750);
  viz.applySetting();   // 音乐律动悬浮条：按当前设置决定开不开（关着时抓取窗/绘制窗都不建）
  // 天气：图标在 Dock 上才去取（撤下来就不白打接口）
  if (settings.dock_specials.includes(specials.WEATHER_ID)) startWeatherRefresh();
  // 回收站：图标在 Dock 上才起空/满看门狗（同天气的取舍）
  if (settings.dock_specials.includes('recyclebin')) startRecycleWatch();
  // 老条目归位（搬进筐目录）之后再热图标：顺序反了会给"已经不在那个路径"的图标白热一遍
  basketAddActive = true;
  migrateBasketFiles()
    .finally(() => { basketAddActive = false; })
    .then(() => {
      syncDock();
      prewarmBasketIcons();
    })
    .catch((error) => console.log(`[basket] 老条目归位失败：${basketfiles.errorText(error)}`));
  if (settings.autostart) autostart.sync(true);
  if (wantsSettingsWindow()) openSettings();
  // 开机自启这条路最容易出"窗口建了但没真显示"，4 秒后自查一次（见 armDockStartupWatchdog）
  armDockStartupWatchdog();
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  // 静默退出会让"程序没反应"变得无法排查，这里必须留一条日志
  console.log('已有实例在运行（单实例锁被占用），本次启动退出');
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!focusActive && !dockManuallyHidden) showDockWindow(dockWindow);
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('com.cmchen.deskbasket');
    // 深浅色在 bootstrap 里按 theme_mode + 壁纸亮度解析（applyTheme 会设 nativeTheme.themeSource，
    // 让系统材质/滚动条/原生菜单与页面配色一致）。先兜个深色，万一主题解析出问题页面也不至于白底。
    nativeTheme.themeSource = 'dark';
    registerIpc();
    bootstrap();
    // 三个显示事件都要接：display-metrics-changed 只在「度量变了」时发，
    // 而插拔显示器主要走 display-added / display-removed——只挂 metrics-changed 的话，
    // 拔掉外接屏而剩余内屏度量恰好没变，就什么都不会触发（这里本来就写着「显示器增减
    // 也要处理」，只是事件没挂全）。三条共用一个处理函数，免得以后再漏。
    const onDisplaysChanged = () => {
      applyDockGeometry();
      if (dockWindow?.__dockNativeShape) {
        setDockNativeShape(dockWindow, dockWindow.__dockNativeShape.rects, null, true);
      }
      // 常驻模式下 z 序位置也得重做：Dock 是靠 windowLayer 一步步下沉到桌面层的，
      // 换屏/拔插之后那个相对位置不再成立，不重做就会留在旧屏那一层。
      applyDockLayerMode();
      // 音乐律动条也贴在活动屏底边：换屏/拔插后跟着挪，别留在旧屏
      viz.position();
      // 显示器增减：下拉列表（displays）与选屏结果都可能变，重解析并广播
      applyTheme();
      broadcastState();
    };
    screen.on('display-metrics-changed', onDisplaysChanged);
    screen.on('display-added', onDisplaysChanged);
    screen.on('display-removed', onDisplaysChanged);
  });

  app.on('window-all-closed', () => {
    // 托盘常驻：窗口关光了也不退出
  });

  app.on('will-quit', () => {
    // 定时器留着会把进程吊住：退出前明确停掉
    stopWeatherRefresh();
    stopRecycleWatch();
    stopSpecialIconRetries();
    stopWeatherCardWatch();
    if (focusTimer) clearInterval(focusTimer);
    if (dockHotkeyWatch) clearInterval(dockHotkeyWatch);
    globalShortcut.unregisterAll();
    if (dockWatchTimer) clearInterval(dockWatchTimer);
    if (dockHitTimer) clearInterval(dockHitTimer);
    // 鼠标状态、置顶助手的 PowerShell 小循环也要收掉，别留孤儿进程
    mouseState.stop();
    zorder.stop();
  });
}

module.exports = { bootstrap, dockTargetGeometry, dockSize };
