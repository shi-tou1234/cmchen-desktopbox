'use strict';

// 弹窗开着时要问系统两件 Electron 问不到的事：
//   · 鼠标左/右键现在是不是按着的（按着 = 多半正在拖东西）；
//   · 光标是不是停在桌面上（= 用户可能正走去桌面抓一个文件）。
//
// 为什么要问：弹窗的「鼠标离开 900ms 就收回」在"从桌面/资源管理器拖文件进来"时是致命的——
// 用户必须先把光标移到源文件上（这一段光标确实离开了弹窗），弹窗就在这 900ms 里被收掉了，
// 等文件拖到弹窗原来的位置时已经没有落点了（真机复现：拖到第 2.2 秒，窗口 IsWindowVisible
// 已经是 False）。所以按下按钮期间冻结这个倒计时，光标停在桌面上时给一个更长的预算。
//
// 这两条都只能问 Win32（GetAsyncKeyState / WindowFromPoint + GetClassName），
// 由 DeskBasketState 助手采样，缺少可执行文件时由 PowerShell 编译同一份源码。
// 每 125ms 往 stdout 写一行，前两项是按下位图、是否桌面，其余字段见 parseReport。
// 进程起不来、报数过期、非 Windows —— 一律当"问不到"，调用方退回原来的行为。

const { spawnStateHelper } = require('./platform');

const POLL_MS = 125;
const LINE_FRESH_MS = 800;      // 超过这么久没收到新行 = 状态过期，当"问不到"
const START_GRACE_MS = 1500;    // 刚起进程、还没报第一行：这段按"有拖拽"处理（别在预热里关弹窗）
const IDLE_STOP_MS = 30000;     // 弹窗收掉之后再过这么久就把进程收掉，别常驻占着

// 桌面判定在原生助手（DeskBasketState.cs）里做：光标下的根窗口是 Progman / WorkerW 才算
// "停在桌面上"。这里只认它报回来的 held / overDesktop，不再自己比类名。

// 一行报数 → { held, overDesktop }；不认识的行返回 null（协议出错不该当成"没拖拽"）
function parseReport(line) {
  const text = String(line === undefined || line === null ? '' : line).trim();
  const match = /^([0-9]{1,3}):([01])(?::([01]):(-?\d+):(-?\d+)(?::(\d+)(?::([01]))?)?)?$/.exec(text);
  if (!match) return null;
  const bits = Number(match[1]);
  const report = { held: (bits & 3) !== 0, overDesktop: match[2] === '1' };
  if (match[3] !== undefined) {
    report.dockExposed = match[3] === '1';
    report.pointer = { x: Number(match[4]), y: Number(match[5]) };
    if (match[6] !== undefined) report.rootHandle = match[6];
    if (match[7] !== undefined) report.fullscreen = match[7] === '1';
  }
  return report;
}

let child = null;
let latest = null;
let lastLineAt = 0;
let startedAt = 0;
let buffer = '';
let idleTimer = null;
let announced = false;
let dockHandle = '0';

function forget(proc) {
  if (child !== proc) return;
  child = null;
  latest = null;
  lastLineAt = 0;
}

function stop() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const proc = child;
  child = null;
  latest = null;
  lastLineAt = 0;
  startedAt = 0;
  buffer = '';
  if (!proc) return;
  try {
    proc.kill();
  } catch (_) {
    /* 可能已经退出 */
  }
}

function ensureRunning(options = {}) {
  const want = options.dockHandle === undefined ? dockHandle : String(options.dockHandle);
  if (want !== dockHandle) {
    stop();
    dockHandle = /^\d+$/.test(want) ? want : '0';
  }
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (child) return;
  if (process.platform !== 'win32') return;
  let proc;
  try {
    proc = spawnStateHelper('mouse', dockHandle);
  } catch (_) {
    return;
  }
  child = proc;
  startedAt = Date.now();
  buffer = '';
  if (!announced) {
    announced = true;
    console.log('[mouseState] 起了全局鼠标侦察进程（拖拽判定用，随应用退出）');
  }
  proc.stdout.on('data', (chunk) => {
    if (child !== proc) return;
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      const report = parseReport(line);
      if (!report) continue;
      latest = report;
      lastLineAt = Date.now();
    }
  });
  // 进程出问题就"问不到"：调用方会退回原来的行为（弹窗按老规矩自动收），不影响功能
  proc.on('error', (error) => {
    console.log(`[mouseState] 侦察进程出错：${String((error && error.message) || error)}`);
    forget(proc);
  });
  proc.on('close', () => forget(proc));
}

// 弹窗收掉之后再收进程：拖拽/再次打开弹窗随时会用到，留着比"每次重付一遍 Add-Type 编译"便宜
function scheduleIdleStop() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    stop();
  }, IDLE_STOP_MS);
}

// 取当前状态。带 `at`（这份报数是什么时候到的）：调用方要判断"某个事件之后的状态"时
// 必须看 at —— 光看 held 会踩到"刚按下、报数还是上一拍的"这个空档（真机踩过，见 main.js 失焦那条路）。
// 问不到时 held/overDesktop 一律 false（= 完全按老行为走），
// 唯一的例外是"刚起还没报第一行"的预热期：这时 held 当 true，先别关弹窗。
function poll(now = Date.now()) {
  if (child && latest && now - lastLineAt <= LINE_FRESH_MS) {
    return {
      active: true,
      known: true,
      held: latest.held,
      overDesktop: latest.overDesktop,
      dockExposed: latest.dockExposed === true,
      fullscreen: latest.fullscreen === true,
      pointer: latest.pointer || null,
      rootHandle: latest.rootHandle || null,
      grace: false,
      at: lastLineAt
    };
  }
  if (child && !latest && now - startedAt < START_GRACE_MS) {
    return { active: true, known: false, held: true, overDesktop: false, grace: true, at: 0 };
  }
  return { active: Boolean(child), known: false, held: false, overDesktop: false, grace: false, at: 0 };
}

module.exports = {
  IDLE_STOP_MS,
  LINE_FRESH_MS,
  POLL_MS,
  START_GRACE_MS,
  ensureRunning,
  parseReport,
  poll,
  scheduleIdleStop,
  stop
};
