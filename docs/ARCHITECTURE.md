# 代码结构

> 这份文档只讲「东西放在哪、为什么这么分」。功能说明看 README，配置项看 README 的「配置速查」。

## 一、三层

```
src/main/        Electron 主进程（Node 环境）：窗口、IPC、文件、系统集成
src/renderer/    渲染层（浏览器环境）：每个窗口一个页面 + 若干脚本
tests/           Node 单测与 integration/ 下的 Electron 集成测试
scripts/         启动器、图标生成、取证小工具（不参与打包）
assets/          图标资源：应用图标 + folders/ 下 12 张 Kimicon 文件夹插画（打包时按 package.json 的 files 带上）
```

主进程和渲染层之间只有两条通路：`preload.js` 暴露的 `window.deskbasket.*`（invoke/send），
以及主进程 `webContents.send` 的广播（`state:changed` / `weather:changed` / `viz:bands` 等）。

## 二、主进程模块

| 文件 | 负责 | 备注 |
|---|---|---|
| `main.js` | 窗口编排、Dock 收放与层级、筐与文件搬运、托盘、IPC 注册、生命周期 | 逐步在瘦身：频谱、预览、弹窗呈现等已拆出 |
| `viz.js` | 音乐律动（1.6.0）：绘制窗 + 抓取窗 + FFT 中转 + 诊断日志 | `createVizController(deps)` 工厂，依赖从 main 注入 |
| `preview.js` | QuickLook 空格预览：开窗、读文件、是否开着 | 同上，`createPreviewController(deps)` |
| `windows.js` | 所有 BrowserWindow 的创建参数（材质、透明、层级、尺寸默认值） | 只描述窗口，不描述业务 |
| `dockmodel.js` | Dock 的纯几何：布局、放大余量、落点、屏幕选择 | 纯函数，有单测 |
| `dockStartup.js` | Dock 首帧门禁：原生/内容双信号、超时放行、可见性校验与开机自查 | 防止冷启动卡在隐藏态 |
| `store.js` | settings.json 读写、默认值、字段归一化 | 纯逻辑，有单测 |
| `baskets.js` / `basketfiles.js` | 筐的数据模型 / 文件搬运管线（保护集、跨卷回退） | 纯逻辑，有单测 |
| `folderskins.js` | 弹窗里文件夹的外观：把 12 款 Kimicon 分给各文件夹（同窗口不重款、分过的不再变） | 纯逻辑，有单测；图片在 `assets/folders/`，账本存 `settings.folder_skins` |
| `popupPresentation.js` | 弹窗首帧、关闭超时与呈现版本（按入口区分待打开请求，过期结果不写回） | `createPopupPresentation(deps)` 工厂 |
| `mouseState.js` | 全局鼠标状态：原生助手报回来的 `held` / `overDesktop`（是否正拖着东西、是否停在桌面） | 由 `DeskBasketState.exe` 的 `mouse` 模式采样，物理像素转 DIP；桌面根窗口判定在原生助手里，这里只解析协议 |
| `zorder.js` / `windowLayer.js` | 置顶 / 桌面层摆放（SetWindowPos） | `zorder` 走原生助手的 `zorder` 模式，缺失时回退 PowerShell；`windowLayer` 负责按相对层级下沉 |
| `windowFrame.js` / `windowBehavior.js` | 去 Win11 DWM 边框 / 窗口行为模式（floating / normal / desktop） | 透明窗口的收边与层级语义 |
| `shellIcons.js` | 快捷方式解析、图标抽取（不带小箭头） | 有缓存 |
| `weather.js` | 天气取数（Open-Meteo）与城市解析 | 纯逻辑 + 网络 |
| `theme.js` | 深浅色判定（按壁纸亮度） | |
| `autostart.js` | 开机自启（注册表 / 启动文件夹） | |
| `filebrowse.js` / `recyclebin.js` / `specials.js` / `platform.js` | 目录列举 / 回收站 / 系统图标 / 平台差异与原生助手启动 | |
| `preload.js` | 渲染层的桥 | 只有它用 `contextBridge` |

**为什么要依赖注入**：`viz.js` / `preview.js` 需要 `settings`、`dockTargetGeometry()`、
`winFactory` 这些 main 里的东西。用 `createXxxController({ ... })` 显式传进去，模块自己不
去摸全局，测试和阅读都不会被隐式依赖绊住。

### 文件夹弹窗

- `popupPresentation.js` 管理首帧、关闭超时和呈现版本。`main.js` 按入口区分待打开请求，再次点击取消。目录异步列举，旧会话和过期导航的结果不再写入当前视图。
- 图钉状态随本次打开的载荷传递。默认固定时停用离开轮询，取消固定后恢复失焦与离开检测。菜单、预览、改名、拖放期间保护当前视图。
- `popupMotion.js` 用可反向的时间线驱动图标飞行与面板透明度。玻璃底色、文字与边缘高光由同一透明窗口绘制。Windows 仅在布局改变时更新窗口区域，留出面板上方的空白供其他应用接收点击与拖放。
- 渲染层从当前列表筛选拖出路径。主进程核对窗口、呈现版本和文件归属，复用缓存图标，将文件交给系统拖放。拖出结束后不清理原件。

## 三、渲染层

| 文件 | 页面 | 负责 |
|---|---|---|
| `dock.html/.js` | Dock 窗口 | 图标排布、悬停放大、拖放接收、右键菜单 |
| `popup.html/.js` | 文件夹弹窗 | 自动布局、网格、列表、扇形、搜索、多选拖放、空格预览、批量拖出 |
| `popupMotion.js` | ↑ | 图标飞行与面板透明度的可反向时间线 |
| `settings.html/.js` | 设置 | 所有设置项（含音乐律动的造型/配色/位置、性能面板） |
| `preview.html/.js` | 预览窗 | 图片/文本/音视频 + 音频频谱 |
| `menu.html` / `menu.js` / `menu-view.js` | 右键菜单 | 菜单窗与展开/收起视图（减弱动画时直接就位） |
| `rename.html/.js` | 行内改名窗 | 筐名与 Dock 显示名（磁盘文件名的改名在弹窗内完成） |
| `weather.html` / `weathercard.js` / `weather-icons.js` | 天气悬浮卡 | 当前气温、体感、湿度与未来 5 天，只读展示 |
| `viz.html` | 频谱绘制窗 | 只有一块 canvas |
| `viz.js` | ↑ | 数据平滑、重拍检测、淡入淡出、版式与渐变 |
| `viz-theme.js` | ↑ | 五套配色 + 深浅色适配（`window.VizTheme`） |
| `viz-painters.js` | ↑ | 五种画法：柱状/对称柱/点阵/电平块/曲线（`window.VizPainters`） |
| `viz-capture.html/.js` | 抓取窗（屏幕外） | 系统音频环回 → FFT → 按频率分组后推给主进程 |
| `common.css` | 共用 | 设计变量与公共样式 |

`viz.html` 里三个脚本的**顺序不能换**：`viz-theme.js` → `viz-painters.js` → `viz.js`，
后两个用前一个挂在 window 上的命名空间。

## 四、音乐律动的数据流

```
系统外放
  └─ Chromium 桌面环回（viz-capture.js，隐藏窗，每 40ms）
       └─ 8192 点 FFT → 40Hz–15kHz 对数分 64 段 → peak
            └─ IPC viz:bands → src/main/viz.js（校验发送方、记日志、转发）
                 └─ IPC viz:bands → 绘制窗 viz.js（平滑 → 画法 → canvas）
                      └─ 桌面层窗口（透明、鼠标穿透、不置顶）
```

- 低内存模式只保留音频抓取窗，收到非零频段才创建绘制窗；连续静音 5 秒销毁绘制窗；普通模式保留热绘制窗。专注模式停止两扇窗，退出恢复用户设置；
- 两扇窗都可能"看不见"（一个透明、一个在屏幕外），排查先看 `%APPDATA%\DeskBasket\viz.log`
  （apply / 桌面层放置 / 取流状态 / 首帧与每 250 帧峰值）；
- Windows 的窗口遮挡计算会误判桌面层窗口，启动时用
  `--disable-features=CalculateNativeWinOcclusion` 关掉；绘制窗另有 `backgroundThrottling:false`
  + 定时器兜底，避免 rAF 被掐后画面定格。

## 五、测试怎么盯住这些拆分

- `tests/ipc-symmetry.test.js` 扫的是 **`src/main/` 下所有 .js（除 preload.js）**，所以把 IPC
  拆到新模块不会漏检；新增通道照样会被比对。
- `dockmodel` / `store` / `baskets` 这些纯逻辑模块直接 `require` 测。
- `npm run test:integration` 验证隔离目录里的真实窗口与 IPC。系统拖出在 `startDrag` 入口检查文件清单，实际投递需用支持多选的目标应用复测。
- `npm run test:startup` 在 Windows 上检查 Dock 启动时序与原生合成结果。


## 六、可靠性与性能边界

- 文件落地管线串行排他创建目标。同盘普通文件使用硬链接后移除源名称；目录和跨盘文件复制、流式 SHA-256 校验后才移除源。符号链接/联接点不走递归复制删除。
- 主进程统一拒绝重叠的筐文件操作。异步预览重新获取当前筐，避免旧快照复活已移走的条目。
- 原生状态助手分别提供鼠标/前台全屏与 zorder 模式，保留 PowerShell 回退。源码在 src/native，构建脚本在 scripts/build-native.ps1，父进程退出或管道关闭后停止。
- 常用固定独立保存 pinned，显示层稳定置前，底层 items 手动顺序不变。
- 低内存模式将图标内存缓存控制在每层 128 项 / 8MB 内，弹窗图标用 IntersectionObserver 请求可视区域附近条目；弹窗与天气卡收起后闲置即销毁（`idle_release`，默认开）：低内存模式 5 秒 / 3 秒，普通模式 3 分钟 / 1 分钟。性能面板只计 Electron 进程，完整进程树基准另含原生/PowerShell 助手。
