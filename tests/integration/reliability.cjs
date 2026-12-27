'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { app, BaseWindow, BrowserWindow, screen } = require('electron');
const root = process.env.DESKBASKET_TEST_ROOT || path.resolve(__dirname, '../..');
const outputDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'deskbasket-integration-'));
fs.writeFileSync(path.join(require('node:os').tmpdir(),'deskbasket-integration-latest.txt'),outputDir);
const fixture = path.join(outputDir, 'integration-data-' + Date.now());
fs.mkdirSync(fixture, {recursive:true});
const log=path.join(outputDir,'integration-events.log');fs.writeFileSync(log,'');
console.log=console.error=(...args)=>fs.appendFileSync(log,args.map(String).join(' ')+'\n');
app.setName('DeskBasket-Reliability-Integration');app.setPath('userData',path.join(fixture,'electron'));app.on('window-all-closed',()=>{});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));const output=[];
function pass(name,evidence={}){output.push({name,evidence,ok:true});console.log('PASS',name,JSON.stringify(evidence));}
async function until(fn,label,ms=12000){for(let n=0;n<ms/100;n++){const out=await fn();if(out)return out;await sleep(100);}throw Error('timeout: '+label);}
async function ready(win){await until(()=>win.webContents.executeJavaScript('Boolean(window.deskbasket)').catch(()=>false),'preload');await sleep(400);}
app.whenReady().then(async()=>{
 const desktop=path.join(fixture,'desktop'),bdir=path.join(fixture,'baskets'),dir=path.join(bdir,'资料');
 const shortcutFolder = path.join(desktop, '项目文件夹');
 for(const d of [desktop,dir,shortcutFolder])fs.mkdirSync(d,{recursive:true});app.setPath('desktop',desktop);
 fs.writeFileSync(path.join(dir,'课件00.pdf'),'existing-item');
 const uploadFile = path.join(shortcutFolder, '上传样本.txt');
 fs.writeFileSync(uploadFile, 'local-only');
 const secondFile = path.join(shortcutFolder, '上传样本2.txt');
 fs.writeFileSync(secondFile, 'second');
 fs.writeFileSync(path.join(shortcutFolder, '其他.txt'), 'exclude');
 fs.writeFileSync(path.join(desktop,'ignore.tmp'),'skip');
 fs.writeFileSync(path.join(desktop,'single.png'),'image');
 const store=require(path.join(root,'src/main/store'));store.__setRootForTests(path.join(fixture,'config'));
 const samples = Number(process.env.DESKBASKET_BENCH_ITEMS);
 const items = [path.join(dir,'课件00.pdf')];
 if (samples) {
   assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 5000);
   while (items.length < samples) {
     const file = path.join(dir, 'item' + items.length + '.txt');
     fs.writeFileSync(file, 'sample');
     items.push(file);
   }
 }
 store.saveSettings({dock_auto_hide:false,dock_hotkey:'',music_viz:false,focus_fullscreen:false,low_memory:true,autostart:false,shortcuts_dir:desktop,basket_dir:bdir,dock_specials:[],dock_items:[shortcutFolder],baskets:[{id:'test',name:'资料',dir,items},{id:'other',name:'待收',dir:path.join(bdir,'待收'),items:[]}]});
 require(path.join(root,'src/main/main'));
 const dock=await until(()=>BrowserWindow.getAllWindows().find(w=>w.getTitle()==='DeskBasket Dock'),'dock');await ready(dock);
 const call=(code)=>dock.webContents.executeJavaScript(code);
 const clickBasket = async (id = 'test') => {
   const node = 'nodes.find(node => node.key === ' + JSON.stringify('basket:' + id) + ')';
   await until(() => call('Boolean(' + node + ')'), 'Dock 文件筐已经绘制');
   return call('(() => { const node = ' + node + '; const anchor = folderAnchor(node); node.el.click(); return anchor; })()');
 };
 if (samples) {
   await benchmarkPopup(clickBasket, samples);
   return app.exit(0);
 }
 const errors=[]; const hook=w=>w.webContents.on('console-message',(_,details)=>{if(details.level==='error')errors.push(details.message);});BrowserWindow.getAllWindows().forEach(hook);app.on('browser-window-created',(_,w)=>hook(w));
 assert.equal(await call('typeof window.deskbasket.openOrganizer'), 'undefined');
 pass('Dock 已移除一键整理入口');
 const pinA=path.join(dir,'课件00.pdf'),pinB=path.join(dir,'常用.txt');fs.writeFileSync(pinB,'pin');await call('window.deskbasket.addPathsToBasket("test",'+JSON.stringify([pinB])+')');
 let v=await call('window.deskbasket.pinItems("test",'+JSON.stringify([pinB])+',true)');assert.equal(v.entries[0].path,pinB);assert.equal(store.loadSettings().baskets.find(b=>b.id==='test').pinned[0],pinB);pass('常用固定排序与磁盘持久化');
 const dockBounds = dock.getContentBounds();
 // 点击前就开始逐帧采样，避免跨进程轮询错过 420ms 的弹跳。
 await call(`window.hopSample = new Promise(resolve => {
   let refreshed = false;
   const watch = () => {
     const node = nodes.find(node => node.key === 'basket:test');
     if (node?.hopAt) {
       if (!refreshed) {
         refreshed = true;
         render(); // 固定排序刷新必须保留这次弹跳
       } else {
         const transform = getComputedStyle(node.el).transform;
         if (transform !== 'none' && new DOMMatrixReadOnly(transform).m42 <= -HOP_LIFT * 0.6)
           return resolve(folderAnchor(node));
       }
     }
     requestAnimationFrame(watch);
   };
   requestAnimationFrame(watch);
 }); true`);
 const icon = await clickBasket();
 const hopAnchor = await call('Promise.race([hopSample, new Promise(resolve => setTimeout(() => resolve(null), 3000))])');
 assert.ok(hopAnchor, '文件筐图标出现与应用图标相同的向上弹跳');
 assert.deepEqual(hopAnchor, icon, '图标在空中时仍应使用原始位置作为面板接合点');
 pass('文件筐图标向上弹跳，面板接合点保持稳定');
 let popup=await until(()=>BrowserWindow.getAllWindows().find(w=>w.getTitle()==='DeskBasket · 资料'),'popup');await ready(popup);await sleep(600);assert.equal(await popup.webContents.executeJavaScript('document.querySelectorAll(".pin-badge").length'),1);await popup.webContents.capturePage().then(image=>fs.writeFileSync(path.join(outputDir,'pinned.png'),image.toPNG()));pass('生产弹窗显示固定星标');
 const popupFrame = code => popup.webContents.executeJavaScript(code);
 const isPinned = () => popupFrame('el("btnKeep").getAttribute("aria-pressed") === "true"');
 async function unpin() {
   assert.equal(await isPinned(), true);
   await popupFrame('el("btnKeep").click()');
   await until(async () => !await isPinned(), '恢复自动收起');
 }
 async function checkDrag(file, expected = [file]) {
   const original = popup.webContents.startDrag;
   let drag;
   try {
     // 仅拦截最后一步系统拖放，测试不触碰真实桌面或上传到外部网站。
     popup.webContents.startDrag = data => { drag = data; };
     await unpin();
     await popupFrame(`(() => {
       const cell = [...stack.children].find(node => node.dataset.path === ${JSON.stringify(file)});
       cell.dispatchEvent(new PointerEvent('pointerdown', {button:0, buttons:1, bubbles:true}));
       document.dispatchEvent(new PointerEvent('pointermove', {clientX:innerWidth/2, clientY:panelTop()-6, buttons:1, bubbles:true}));
     })()`);
     await until(() => drag, '系统拖出文件');
     assert.deepEqual(drag.files ?? [drag.file], expected);
     assert.equal(drag.icon.isEmpty(), false);
     assert.equal(await isPinned(), true);
     assert.ok(expected.every(item => fs.existsSync(item)));
   } finally {
     if (!popup.isDestroyed()) popup.webContents.startDrag = original;
   }
 }
 const pickLayout = async mode => {
   await popupFrame('el("btnLayout").click()');
   const menu = await until(() => BrowserWindow.getAllWindows().find(w =>
     w.isVisible() && w.webContents.getURL().includes('/menu.html')), '布局菜单');
   await menu.webContents.executeJavaScript('rows.find(r => r.key === ' + JSON.stringify(mode) + ').el.click()');
   await until(() => popupFrame('layout === ' + JSON.stringify(mode)), '应用布局');
   assert.equal(await popupFrame("localStorage.getItem('basket-layout:' + sourceKey)"), mode);
 };
 assert.equal(await popupFrame('fan && stack.children[0].offsetTop > stack.children[1].offsetTop'), true);
 await pickLayout('grid');
 assert.equal(await popupFrame('columnCount()'), 2);
 await pickLayout('auto');
 assert.equal(await popupFrame('fan'), true);
 pass('小筐从底部展开，布局菜单可切换并按筐记忆');
 assert.deepEqual(await popupFrame(`(() => {
   const original = view;
   view = { ...view, entries: Array.from({ length: 120 }, (_, i) =>
     ({name: '讲义第' + i + '章.PDF', path: 'sample-' + i})) };
   render();
   const columns = columnCount();
   stack.scrollTop = stack.scrollHeight;
   const offset = stack.scrollTop;
   const key = (key, ctrlKey = false) => document.activeElement.dispatchEvent(
     new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true }));
   key('f', true);
   query.value = '11章 pdf';
   query.dispatchEvent(new Event('input'));
   const count = stack.childElementCount;
   key('ArrowDown');
   key('a', true);
   const paths = selectedEntries().map(e => e.path);
   key('Escape');
   const restored = !searching && stack.scrollTop === offset && offset > 0 && stack.childElementCount === 120;
   view = original;
   render();
   return [columns >= 4, count, paths, restored];
 })()`), [true, 2, ['sample-11', 'sample-111'], true]);
 pass('大筐自动展开网格，搜索只选匹配项，退出后恢复滚动位置');
 const popupBounds = popup.getContentBounds();
 const anchorX = await popupFrame("parseFloat(frame.style.getPropertyValue('--origin-x'))");
 const expectedBottom = Math.round(dockBounds.y + icon.top + 2);
 assert.ok(Math.abs(popupBounds.y + popupBounds.height - expectedBottom) <= 2,
   '面板底边在原生窗口取整后仍贴住图标');
 assert.equal(popupBounds.x + anchorX, dockBounds.x + icon.centerX);
 assert.ok(await call('openFolderKey === "basket:test"'));
 const resized = await popupFrame('window.deskbasket.resizePopup(presentationId, frame.clientWidth, frame.clientHeight - 24)');
 assert.ok(resized?.attached);
 const resizedBounds = popup.getContentBounds();
 assert.ok(Math.abs(resizedBounds.y + resizedBounds.height - expectedBottom) <= 2);
 assert.equal(resizedBounds.height, popupBounds.height - 24);
 await popupFrame('window.deskbasket.resizePopup(presentationId, ' + popupBounds.width + ', ' + popupBounds.height + ')');
 pass('从 Dock 图标实际位置展开，改高度时底边保持接合');
 const closeStart = popupFrame(`new Promise(resolve => {
   const deadline = performance.now() + 500;
   const watch = () => {
     const animation = frame.getAnimations().find(item => item.playState === 'running' && item.playbackRate < 0);
     if (animation && animation.currentTime < POPUP_OPEN_MS) {
       window.closingAnimation = animation;
       window.iconFlight = document.querySelector('.popup-flight')?.getAnimations()[0];
       resolve(Boolean(window.iconFlight) && getComputedStyle(frame).transform === 'none');
     } else if (performance.now() < deadline) requestAnimationFrame(watch);
     else resolve(false);
   };
   requestAnimationFrame(watch);
 })`);
 assert.equal(await popupFrame('el("btnClose").click(); Boolean(closingMotion && frame.getAnimations().length)'), true,
   '关闭按钮在返回主进程的回执前就开始退场');
 assert.equal(await closeStart, true, '关闭应开始实际过渡');
 assert.equal(popup.isVisible(), true, '过渡开始时原生窗口仍显示');
 const reverse = popupFrame(`new Promise(resolve => {
   const animation = window.closingAnimation;
   const deadline = performance.now() + 500;
   const watch = () => {
     if (animation.playbackRate > 0) {
       const icon = document.querySelector('.popup-flight')?.getAnimations()[0];
       resolve(icon === window.iconFlight && icon.playbackRate > 0 && getComputedStyle(frame).transform === 'none');
     }
     else if (performance.now() < deadline) requestAnimationFrame(watch);
     else resolve(false);
   };
   requestAnimationFrame(watch);
 })`);
 await clickBasket();
 assert.equal(await reverse, true, '快速点回沿同一条动画时间线折返');
 await sleep(380);
 assert.equal(popup.isVisible(), true, '旧退场完成回调不能收掉重新打开的窗口');
 assert.equal(await popupFrame("getComputedStyle(document.querySelector('.popup-frame')).opacity"), '1');
 assert.equal(await popupFrame("document.querySelectorAll('.popup-flight, .popup-flight-source').length"), 0);
 pass('面板位置固定，图标退场途中沿原轨道折返，结束后清场');
 await clickBasket('other');
 await until(async () => popup.isVisible() && await popupFrame('sourceKey === "basket:other"'), '换到另一个筐');
 assert.equal(await call('openFolderKey'), 'basket:other');
 await clickBasket();
 await until(async () => popup.isVisible() && await popupFrame('sourceKey === "basket:test"'), '回到原筐');
 assert.equal(await call('openFolderKey'), 'basket:test');
 pass('换筐复用原生窗口并重新锚定');
 let renamed=await popup.webContents.executeJavaScript('window.deskbasket.renameItem("test",'+JSON.stringify(pinB)+',"常用改名.txt")');assert.equal(renamed.ok,true);assert.equal(store.loadSettings().baskets.find(b=>b.id==='test').pinned[0],renamed.path);pass('固定文件重命名后标记跟随');
 v=await popup.webContents.executeJavaScript('window.deskbasket.pinItems("test",'+JSON.stringify([renamed.path])+',false)');assert.equal(v.entries[0].path,pinA);pass('取消固定恢复原手动顺序');
 await popup.webContents.executeJavaScript('reloadHome()');await popup.webContents.executeJavaScript('document.dispatchEvent(new KeyboardEvent("keydown",{key:"a",ctrlKey:true,bubbles:true}));if(selectedEntries().length<2)throw Error("全选失败");selectRange(0,1);if(selectedEntries().length!==2)throw Error("Shift选择失败");');pass('真实渲染层Ctrl+A和Shift多选仍按路径工作');
 await popup.webContents.executeJavaScript('selection=new Set(['+JSON.stringify(renamed.path)+']);moveOutSelection()');assert.equal(fs.existsSync(renamed.path),false);const movedBack=path.join(desktop,'常用改名.txt');assert.equal(fs.readFileSync(movedBack,'utf8'),'pin');pass('真实渲染层右键移出按字符串路径执行');await call('window.deskbasket.addPathsToBasket("test",'+JSON.stringify([movedBack])+')');

 await popupFrame('reloadHome()');
 await checkDrag(renamed.path);
 pass('从文件筐拖出时固定窗口并保留原件');
 await popupFrame('selectRange(0,1)');
 await checkDrag(renamed.path, [pinA, renamed.path]);
 pass('从选中项拖出整个选区，按弹窗顺序传递');
 await popupFrame('el("btnClose").click()');await sleep(6000);assert.equal(popup.isDestroyed(),true);pass('低内存模式关闭5秒后释放弹窗');
 await call('window.deskbasket.toggleFolder({kind:"basket",id:"test"},60)');popup=await until(()=>BrowserWindow.getAllWindows().find(w=>w.getTitle()==='DeskBasket · 资料'),'cold reopen');await ready(popup);assert.ok(await popup.webContents.executeJavaScript('document.querySelectorAll(".cell").length')>=2);pass('释放后冷开正常');await popupFrame('el("btnClose").click()');
 await until(() => !popup.isVisible(), '正常结束退场');
 await call('window.deskbasket.updateSettings({accent_mode:"acrylic",reduce_motion:false})');
 let nativeShapes = 0;
 const applyShape = popup.setShape.bind(popup);
 popup.setShape = region => { nativeShapes += 1; applyShape(region); };
 await clickBasket();
 await until(() => popup.isVisible(), '磨砂展开复用原窗口');
 await until(() => popupFrame("!document.body.classList.contains('popup-moving')"), '开场动画结束');
 if (process.platform === 'win32') {
   assert.ok(popup.__popupShape?.y > 0, '透明区让给下方网页');
   assert.equal(popup.__popupShape.y, await popupFrame('panelTop()'));
 }
 assert.equal(BaseWindow.getAllWindows().some(w => w.getTitle() === 'DeskBasket · 磨砂底层'), false);
 await popup.webContents.capturePage().then(image => fs.writeFileSync(path.join(outputDir, 'folder-acrylic-open.png'), image.toPNG()));
 const hiddenAt = new Promise(resolve => popup.once('hide', () => resolve(Date.now())));
 const escAt = await popupFrame(`(() => {
   const startedAt = Date.now();
   document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
   if (!closingMotion || !frame.getAnimations().length) throw Error("Esc 退场未立即开始");
   return startedAt;
 })()`);
 await until(() => !popup.isVisible(), '磨砂收回');
 const closeMs = (await hiddenAt) - escAt;
 assert.equal(nativeShapes, 0, '开合期间不再逐帧修改窗口轮廓');
 assert.equal(await call('openFolderKey'), null);
 pass('磨砂配色使用同一个窗口，Esc 当场启动退场', { closeMs });

 const browse = require(path.join(root, 'src/main/filebrowse'));
 const listEntries = browse.listEntries;
 let resume;
 try {
   browse.listEntries = () => new Promise(resolve => { resume = resolve; });
   const toggleDir = () => call('window.deskbasket.toggleFolder({ kind:"dir", path:' + JSON.stringify(shortcutFolder) + '},60)');
   const slowOpen = toggleDir();
   await until(() => resume, '慢目录开始加载');
   assert.deepEqual(await toggleDir(), { open:false });
   resume({ entries:[], error:null });
   assert.deepEqual(await slowOpen, { open:false });
   assert.equal(popup.isVisible(), false);
   pass('再次点击取消慢目录，迟到的结果不再打开弹窗');
 } finally {
   browse.listEntries = listEntries;
 }

 await call(`nodes.find(node => node.key === ${JSON.stringify('p:' + shortcutFolder)}).el.click()`);
 await until(() => call(`Boolean(nodes.find(node => node.key === ${JSON.stringify('p:' + shortcutFolder)})?.hopAt)`), '目录快捷入口弹跳');
 await until(() => popup.isVisible() && popup.getTitle() === 'DeskBasket · 项目文件夹', '目录快捷入口打开');
 await until(() => popupFrame('view?.kind === "dir" && !document.body.classList.contains("popup-moving")'), '目录展开');
 await checkDrag(uploadFile);
 pass('从普通目录拖出也固定窗口并保留原件');
 await popupFrame(`toggleSearch(true); query.value = '上传样本'; query.dispatchEvent(new Event('input'));
   moveCursor(0); document.dispatchEvent(new KeyboardEvent('keydown',{key:'a',ctrlKey:true,bubbles:true}));`);
 await checkDrag(uploadFile, [uploadFile, secondFile]);
 await popupFrame('toggleSearch(false);selectRange(0,1)');
 const outside = await popupFrame('currentEntries()[2].path');
 await checkDrag(outside);
 pass('普通目录全选只拖出搜索匹配项，拖动选区外的文件只传单项');
 await popupFrame('el("btnClose").click()');
 await until(() => !popup.isVisible(), '关闭目录快捷入口');
 pass('Dock 上的目录快捷入口也复用弹跳反馈');

 await call('window.deskbasket.updateSettings({accent_mode:"acrylic",reduce_motion:true})');
 await until(() => call('motionOff()'), 'Dock 应用减少动态效果');
 await clickBasket();
 popup = await until(() => BrowserWindow.getAllWindows().find(w => w.getTitle() === 'DeskBasket · 资料' && w.isVisible()), '磨砂弹窗');
 assert.equal(await call('nodes.find(node => node.key === "basket:test")?.hopAt'), 0);
 assert.deepEqual(await popupFrame(`(() => {
   const frame = document.querySelector('.popup-frame');
   return [document.body.classList.contains('glass'), frame.getAnimations().length, getComputedStyle(frame).opacity];
 })()`), [true, 0, '1']);
 await popupFrame('el("btnClose").click()');
 await until(() => !popup.isVisible(), '减少动效直接关闭');
 await call('window.deskbasket.updateSettings({accent_mode:"off",reduce_motion:false})');
 pass('磨砂弹窗服从减弱动画设置');
 const mouse = require(path.join(root, 'src/main/mouseState'));
 const originalPoll = mouse.poll;
 const originalCursor = screen.getCursorScreenPoint;
 await clickBasket();
 await until(() => popup.isVisible(), '失焦回归打开弹窗');
 try {
   screen.getCursorScreenPoint = () => ({ x: -10000, y: -10000 });
   mouse.poll = () => ({ active: true, known: true, held: false, at: Date.now() });
   const revision = await popupFrame('presentationId');
   assert.equal(await call('window.deskbasket.togglePopupKeepOpen(' + revision + ')'), false);
   assert.equal(await popupFrame('api.togglePopupKeepOpen(presentationId - 1)'), false);
   await popupFrame('el("btnFind").click(); query.value="课件"; query.dispatchEvent(new Event("input")); moveCursor(0)');
   popup.emit('blur');
   await sleep(1300);
   assert.equal(popup.isVisible(), true);
   assert.ok(!popup.__popupShape, '进入全高搜索后恢复整个窗口的点击区域');
   assert.equal(await isPinned(), true);
   assert.deepEqual(await popupFrame('[presentationId, query.value, selectedEntries().map(e=>e.path)]'), [revision, "课件", [pinA]]);
   pass('默认固定，失焦和光标离开后保留搜索和选择，拒绝其他窗口或旧页面更改');
   await unpin();
   mouse.poll = () => ({ active: true, known: true, held: true, at: Date.now() });
   popup.emit('blur');
   await sleep(280);
   assert.equal(popup.isVisible(), true, '长按拖拽期间保留弹窗落点');
   mouse.poll = () => ({ active: true, known: true, held: false, at: Date.now() });
   const blurHiddenAt = new Promise(resolve => popup.once('hide', () => resolve(Date.now())));
   const blurredAt = Date.now();
   popup.emit('blur');
   await until(() => !popup.isVisible(), '拿到松键采样后失焦收起');
   pass('失焦收起等待新的松键状态，拖拽期间保持打开', { closeMs: (await blurHiddenAt) - blurredAt });
 } finally {
   mouse.poll = originalPoll;
   screen.getCursorScreenPoint = originalCursor;
 }
 await call('window.deskbasket.openSettings()');const settings=await until(()=>BrowserWindow.getAllWindows().find(w=>w.getTitle().includes('设置')),'settings');await ready(settings);assert.equal(await settings.webContents.executeJavaScript('Boolean(document.getElementById("focusManual")&&document.getElementById("lowMemory"))'),true);
 await settings.webContents.executeJavaScript('window.deskbasket.updateSettings({focus_manual:true})');await sleep(300);assert.equal(dock.isVisible(),false);assert.equal((await call('window.deskbasket.getState()')).focus.active,true);pass('手动专注隐藏Dock且状态可见');
 await settings.webContents.executeJavaScript('window.deskbasket.updateSettings({focus_manual:false})');await sleep(300);assert.equal(dock.isVisible(),true);pass('退出专注恢复Dock');
 settings.close();await call('window.deskbasket.updateSettings({focus_fullscreen:true})');
 mouse.poll=()=>({known:true,fullscreen:true,held:false,overDesktop:false});
 await until(async()=> (await call('window.deskbasket.getState()')).focus.active,'controlled fullscreen focus');assert.equal(dock.isVisible(),false);pass('受控全屏报告进入专注（锁屏环境，非真人前台全屏验证）');
 mouse.poll=()=>({known:true,fullscreen:false,held:false,overDesktop:false});await until(async()=> !(await call('window.deskbasket.getState()')).focus.active,'controlled fullscreen exit');assert.equal(dock.isVisible(),true);pass('受控退出全屏报告恢复Dock');await call('window.deskbasket.updateSettings({focus_fullscreen:false})');mouse.poll=originalPoll;
 await call('window.deskbasket.updateSettings({focus_fullscreen:false,music_viz:true})');const cap=await until(()=>BrowserWindow.getAllWindows().find(w=>w.getTitle().includes('律动授权')),'capture');await ready(cap);await cap.webContents.executeJavaScript('if(typeof stopAll==="function")stopAll(false);window.deskbasket.vizBands(Array(64).fill(90))');const draw=await until(()=>BrowserWindow.getAllWindows().find(w=>w.getTitle()==='DeskBasket 律动'),'sound draw');await ready(draw);pass('律动收到非零频段后按需创建绘制窗口');await cap.webContents.executeJavaScript('window.deskbasket.vizBands(Array(64).fill(0))');await sleep(5800);assert.equal(draw.isDestroyed(),true);pass('静音5秒回收律动绘制窗口');await cap.webContents.executeJavaScript('window.deskbasket.vizBands(Array(64).fill(90))');await until(()=>BrowserWindow.getAllWindows().find(w=>w.getTitle()==='DeskBasket 律动'),'sound resumes');pass('再次收到声音数据可重建律动窗口');await call('window.deskbasket.updateSettings({music_viz:false})');
 pass('专注设置页无渲染错误',{errors});assert.deepEqual(errors,[]);
 await sleep(6500);const metrics=app.getAppMetrics();pass('空闲进程与内存快照',{processes:metrics.map(m=>({pid:m.pid,type:m.type,memory:m.memory})),windows:BrowserWindow.getAllWindows().map(w=>w.getTitle())});
 fs.writeFileSync(path.join(outputDir,'integration-results.json'),JSON.stringify(output,null,2));require(path.join(root,'src/main/mouseState')).stop();require(path.join(root,'src/main/zorder')).stop();app.exit(0);
}).catch(error=>{console.log('FAIL',error.stack);fs.writeFileSync(path.join(outputDir,'integration-results.json'),JSON.stringify({output,error:error.stack},null,2));app.exit(1);});

// 设置 DESKBASKET_BENCH_ITEMS 后复用本测试的隔离桌面、生产窗口和点击入口。
async function benchmarkPopup(click, count) {
  const timer = setTimeout(() => app.exit(2), 60000);
  await click();
  const win = await until(() => BrowserWindow.getAllWindows().find(w =>
    w.getTitle() === 'DeskBasket · 资料' && w.isVisible()), '首次显示');
  const run = code => win.webContents.executeJavaScript(code);
  const eventTime = event => new Promise(resolve => win.once(event, () => resolve(performance.now())));
  await sleep(700);
  const rounds = [];
  for (let i = 0; i < 11; i++) {
    const hidden = eventTime('hide');
    const start = performance.now();
    await run('el("btnClose").click()');
    const close = (await hidden) - start;
    await sleep(80);
    const shown = eventTime('show');
    const wall = Date.now();
    const before = performance.now();
    await click();
    const open = (await shown) - before;
    const first = await run(`new Promise(resolve => requestAnimationFrame(function sample() {
      if (Number(getComputedStyle(frame).opacity) > 0) resolve(Date.now());
      else requestAnimationFrame(sample);
    }))`);
    assert.equal(await run('el("grid").children.length'), count);
    rounds.push({ open, first: first - wall, close });
    await sleep(600);
  }
  let hides = 0;
  win.on('hide', () => hides++);
  await run(`window.probe = { gaps: [], scaled: 0 };
    requestAnimationFrame(function check(t) {
      if (probe.t) probe.gaps.push(t - probe.t);
      probe.t = t;
      if (getComputedStyle(frame).transform !== 'none') probe.scaled++;
      requestAnimationFrame(check);
    }); true`);
  for (let i = 0; i < 12; i++) {
    await click();
    await sleep(42 + i % 3 * 10);
    await click();
    await sleep(60 + i % 4 * 12);
  }
  await sleep(400);
  const stress = await run(`({ ...probe, opacity: getComputedStyle(frame).opacity,
    leftovers: document.querySelectorAll('.popup-flight,.popup-flight-source').length })`);
  const result = { count, rounds, stress: { ...stress, hides, visible: win.isVisible() } };
  fs.writeFileSync(path.join(outputDir, 'benchmark.json'), JSON.stringify(result));
  clearTimeout(timer);
}
