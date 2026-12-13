'use strict';

// 跨平台的小助手：这台机器是什么系统、各平台的默认目录放哪。
// Windows 专属能力（开始菜单键、系统图标原质感提取、桌面层下沉、剪贴板真文件…）
// 在非 Windows 上一律优雅降级——调用方先看这里的布尔值，别直接调 Win32。

const os = require('node:os');
const path = require('node:path');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';

// 筐的默认目录：Windows 用 E:\文件筐（领导定的）；
// mac 放「文稿/DeskBasket」，Linux 放 ~/DeskBasket。
function defaultBasketDir() {
  if (IS_WIN) return 'E:' + String.fromCharCode(92) + '文件筐';
  if (IS_MAC) return path.join(os.homedir(), 'Documents', 'DeskBasket');
  return path.join(os.homedir(), 'DeskBasket');
}

// 开发与打包共用同一份协议。缺少已编译助手时从源码编译，避免维护两套 Win32 实现。
// Electron 的 fs 能读取 asar 内的 C# 文件，外部 PowerShell 不能直接按路径读取。
function spawnStateHelper(mode, dockHandle = '0') {
  const fs = require('node:fs');
  const { spawn } = require('node:child_process');
  const env = { ...process.env, DESKBASKET_PARENT_PID: String(process.pid), DESKBASKET_MOUSE_DOCK: dockHandle };
  const options = { windowsHide: true, stdio: [mode === 'mouse' ? 'ignore' : 'pipe', 'pipe', 'ignore'], env };
  const helpers = [
    process.resourcesPath && path.join(process.resourcesPath, 'native', 'DeskBasketState.exe'),
    path.resolve(__dirname, '../../native/DeskBasketState.exe')
  ];
  const helper = helpers.find(file => file && fs.existsSync(file));
  if (helper) return spawn(helper, [mode], options);

  env.DESKBASKET_SOURCE = fs.readFileSync(path.join(__dirname, '../native/DeskBasketState.cs'), 'utf8');
  env.DESKBASKET_MODE = mode;
  return spawn('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    'Add-Type -TypeDefinition $env:DESKBASKET_SOURCE -ErrorAction Stop; [Program]::Main([string[]]@($env:DESKBASKET_MODE))'
  ], options);
}

module.exports = { IS_WIN, IS_MAC, IS_LINUX, defaultBasketDir, spawnStateHelper };
