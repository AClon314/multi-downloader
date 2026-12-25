# 开发说明

> 使用说明看 [README.md](README.md)。这里只放实现、测试和踩过的坑。

## 文件

```
multi-download.user.js   交付脚本（单文件、无依赖、无外部资源）
test/server.py           本地测试服务器（确定性内容、Range、CORS、限速、Content-Disposition、/hang）
test/gm-shim.js          GM_* 垫片（自测用，非交付物；modern + legacy 两套）
test/harness.html        29 个自动化用例 + 结果面板
test/real.html           真机页（不加载垫片，只验证管理器注入 / 手动试）
test/run-harness.sh      一键跑垫片自测（modern + legacy）
docs/screenshot-*.png    浅色/深色截图
```

## 脚本结构（`multi-download.user.js`，单 IIFE）

| 区 | 内容 |
|---|---|
| 0 | 单例守卫（`window[NS]`，`@noframes` + top-frame 检查） |
| 1 | GM 适配：`GM.*`（TM4+/VM2.12+）与 `GM_*`（旧）统一成 `GMAPI`；键值存 `GM_setValue`，回落 localStorage |
| 2 | 工具：字节/时间格式化、`sanitizeName`、`applyTemplate`、`basenameFromUrl`、`parseContentDisposition` |
| 3 | `gmXhr()` 包装：同步句柄（TM）与 Promise（VM）统一成 `{promise, abort}` |
| 4 | 落盘：`saveBlobToDisk` / `saveTextFallback`（都带 `data-msdl-own` + `withHooksSuppressed`） |
| 5 | `STRATEGIES` 元数据（label/short/progress/memory/crossOrigin/good/bad/needsGesture/available）+ `FALLBACK_CHAIN` |
| 6 | `RUNNERS`：6 个方案执行器，统一 `ctx`（url/headers/onProgress/onMeta/onAbort/resolveName/signal） |
| 6.5 | 页面钩子 `HOOKS` + `hookDownload`（见下） |
| 7 | 任务模型：`createTask` / `startTask` / `tryFallback` / `abortTask` / `stallTask` / `queue` |
| 8 | 进度：`schedulePaint`（rAF，hidden 时 setTimeout）、`tickOnce` + `startTicker`（自续 setTimeout） |
| 9 | UI：Shadow DOM + adoptedStyleSheets（CSP 兜底 `<style>`）、`.root[data-theme]` 主题变量、`clickInfo` 点击接管、设置绑定 |
| 10 | 对外入口：`addUrls` / `download` / `window.__MSDL__` |
| 11 | `init()`：读设置 → `buildUI` → `startTicker` → 菜单 → 暴露 API |

- `@run-at document-start`：钩子同步安装（`HOOKS.install()` 在脚本末尾同步调用），UI 等 `DOMContentLoaded`。
- 需要 `@grant unsafeWindow`（Chrome 里安全模型下取页面真实 window 做 patch）。

## 方案 / 回退 / 看门狗

- `STRATEGIES[key].available()` 判断可用性；不可用的选项在 `<select>` 里 disabled。
- 失败（非中止）且 `settings.autoFallback` → `tryFallback` 按 `FALLBACK_CHAIN` 找下一个可用且 `!needsGesture` 的方案，最多 2 跳。
- **回退成功后自动改默认**：`tryFallback` 首次记 `t._autoFrom = 原方案`；`startTask` 成功时若 `t._autoFrom && t._autoFrom !== t.strategy` → `settings.strategy = t.strategy`、`kvSet('strategy')`、`ui.strategySelect.value = ...`、note 追加「（已设为默认方案）」。手动「换方案重试」/「重试」会清 `_autoFrom`。
- `needsGesture: true`（`fetch_to_file`）：`startTask(t, inGesture)` 必须在点击/按键的同步调用栈里启动；排队或脚本触发直接失败并提示。回退链会跳过它。
- 看门狗：`settings.stallMs`（默认 20000）。tick 里 `noGrowMs = now - (t._lastGrowAt || startedAt)`，`loaded===0 && noGrow > stallMs` 或 `noGrow > stallMs*3` → `stallTask(t)`（abort + 调 `_aborts`、置 `_stalled`），catch 里看到 `_stalled` 走回退/失败。`_lastGrowAt` 只在 `loaded` 真正变大时刷新（有的管理器会反复发 loaded=0 的进度）。
- 速度用 EMA（0.65 旧 + 0.35 新，400ms 采样）；ETA 仅在 `total>0 && speed>512` 时给。
- `fetch_blob` / `fetch_to_file` / `chunked_range` 的 fetch 分支用 `fetchAuto`：先 `credentials:'include'`，网络/CORS 报错且非 abort 再 `omit` 重试（`ACAO: *` 与 include 互斥）。
- 大文件提示阈值 `LARGE_FILE = 1.5 GiB`（仅内存型方案展示）。

## 点击接管（DOM 层，任何管理器/隔离世界都有效）

`buildUI` 里 `window.addEventListener('click', handler, true)`（window 捕获，早于页面自己的 handler，可 `stopPropagation`）：

1. `e.button !== 0`、`HOOKS.state.suppress > 0`（脚本自己落盘）、`Ctrl/Cmd/Shift` → 放行。
2. `composedPath()` 含 `ui.host` → 面板内点击忽略。
3. `clickInfo(e)` 向上找最近的 `<a>`/`img`/`video`/`audio`；带 `data-msdl-own` 的 `<a>` 直接返回 null。
4. 判定：`Alt` → 任意链接/媒体都接管；普通左键 → 链接需 `looksLikeDownload(url, hasDownload)` 且 `settings.takeoverClick`；媒体需 `settings.takeoverMedia`。
5. 接管：`preventDefault` + `stopPropagation` + `addUrls([url], 'gesture', {name})`。

`looksLikeDownload`：`hasDownload` / `blob:` / `data:` / http(s) 路径以 `FILE_EXT` 结尾（列表在代码里，含 zip/exe/pdf/mp4/图片/字体/包等）。

## 页面钩子（monkey patch，需要页面世界）

`const pageWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) || window;`，在 `pageWin` 上同步 patch（保留原生引用）：

| 位置 | 行为 |
|---|---|
| `HTMLAnchorElement.prototype.click` | `looksLikeDownload(href, hasDownload)` → `hookDownload({url, name: download 属性, blob: 记到的 Blob, via:'a.click'})` 成功则 return，不调原生 |
| `window.open` | 解析成绝对 URL 后同上；成功返回 `null`（不弹窗） |
| `HTMLFormElement.prototype.submit` / `requestSubmit` | 仅 GET：`new FormData` 拼进 `action` 的 searchParams（含 submitter）；`looksLikeDownload` 成立才接管，POST 一律放行 |
| `URL.createObjectURL` / `revokeObjectURL` | 记 `blob URL → Blob`（Map，上限 32，LRU 淘汰最旧）；不改返回值 |
| `fetch` / `XMLHttpRequest.prototype.open` | 仅 `record()` 进 `HOOKS.state.recent`（上限 100，跳过 data/blob/about/js/chrome-extension） |

- `hookDownload(info)`：`settings.hooks` 关闭 → false；`/^blob:/` 且没拿到 Blob → 强制 `fetch_blob`；有 Blob 走本地直存；`createTask({url, name, via, blob, strategy})` + `startTask(t, false)` + toast；**任何异常 return false 让页面原动作继续**。
- 自己不被自己拦的两道保护：`HOOKS.state.suppress` 计数（`withHooksSuppressed`）与 `<a>` 上的 `data-msdl-own`。
- 不拦 `location.href` / `iframe.src` / `showSaveFilePicker`（原生导航/与内置方案冲突），POST 表单不重放 body。`@noframes` 所以 iframe 内的脚本不装钩子。
- 任务 `via` 字段 → `taskView.via`，成功 note 追加 ` · 来自 <via>`，Blob 直存 note `已保存页面里的 Blob`。

## 主题 / 样式

- 颜色全在 `.root` 的 CSS 变量里（浅色默认，`.root[data-theme='dark']` 覆盖）；组件只用 `var(--fg/--card/--accent/--link/--muted/--ok-fg/--err-fg/…)`。**不要在组件规则里写死颜色**（同优先级后写覆盖，之前就因此出现过深色白字）。
- `color-scheme: light|dark` 放在 `.root[data-theme]`，原生下拉/滚动条跟随。
- `effectiveTheme()`：`settings.theme` 为 `auto` 时看 `matchMedia('(prefers-color-scheme: dark)')` 并监听变化。
- 对比度用例（harness）要求 11 个关键元素 ≥ 4.5，改颜色后跑一遍。

## 文案约定

- 说话给人听：不用「monkey patch」「DOM」「隔离世界」这类词做按钮文案。开关名 = 动作结果（「点击下载就接管」「图片/视频也接管」「网页脚本下载」「失败自动换方案」）。
- 「点击下载就接管」= 用户点链接时接管（DOM 层，所有管理器有效）；「网页脚本下载」= 接管 JS 调 `window.open`/`a.click`/表单/Blob（需页面环境）。两处帮助折叠里各有一段解释这个区别，改文案时保持。
- 策略的 `good` / `bad` 都是一句话、逗号/分号分句；`label` 带上代价或前提（如「推荐，直接落盘」「Chrome 另存为」）。`why`、`resume` 字段已删除（没处用）。

## 文件名模板

- `createTask`：原名优先级 `opts.name`（download 属性 / alt）> `Content-Disposition` > URL 末段，**之后一律套 `applyTemplate(template, {orig})`**；`opts.name` 不是最终名，v1.1.2 之前它绕过模板，导致开着 `{name}{ext}.zip` 时点链接/钩子下载没改到名。
- 唯一绕过模板的是任务卡片里手改名字（`t.customName` / `_userNamed`）——那是用户最终决定。
- **`startName` 每次 `startTask` 都从 `t.name` 重算**（卡片里改过名 / 失败后点重试都取最新名字）。`gm_download` / `native` 是"发起时定名"（`canRenameLater(strategy) === false`），运行中改卡片文件名只能等重试生效，卡片 note 会给提示；其余方案在 `save` 那一刻 `resolveName()` 取名。
- `GM_download` 的 `name` 只是给管理器的建议名：脚本不碰字节，管理器用 `chrome.downloads.download({filename})` 时生效；走 native 兜底（VM 默认无 downloads 权限）时等于页面 `<a download>`，跨域或 `Content-Disposition` 会盖掉。`gmDownload` 的 `onload` 触发 ≠ 磁盘一定按 `name` 存好（harness 的 shim 只是模拟，别当真实语义）。
- 钩子在 `document-start` 同步装，那时 `GM_getValue` 可能还没回来：`kvSet` 会把设置镜像到 localStorage（`lsStore`），启动时先读镜像里的 template/strategy/hooks/takeover*/autoFallback/stallMs/theme，`init()` 再以 GM 值为准覆盖。
- toast / note 用全角冒号括注，如 `已接管下载：name.exe（window.open）`。

## 测试

### 跑

```bash
./test/run-harness.sh            # modern + legacy 两种垫片模式，29 用例 ×2
./test/run-harness.sh modern     # 只跑一种
```

脚本自己起 `test/server.py`（默认 8765）并清理；需要 `agent-browser` + Chrome。

### `test/server.py` 端点

| 端点 | 用途 |
|---|---|
| `/f/<name>?size=…` | 具名文件；`size` 字节，内容按 offset 确定性生成（64 KiB 平铺块，任意 Range 拼接 = 整文件） |
| `/dl?size=…` | 匿名（basename 为 `dl`），可配参数 |
| 参数 | `ranges=0` 禁用 Range；`cd=1` 返回 `Content-Disposition`（RFC 5987 + 中文）；`cors=1` 返回 ACAO `*` + expose；`rate=<B/s>` 限速；`type=<mime>` |
| `/hash?size=N` | 该大小文件的 sha256（断言用） |
| `/hang` | 发完头就不发 body（测看门狗） |
| `flaky=1` | 同名同大小第一次 404、之后 200（测「改名后重试」） |
| `/404`、`/redirect`、`/userscript/*`、`/test/*` | — |
| 跨域 | 用 `127.0.0.2:8765` 当另一源（`0.0.0.0` 绑定） |

### `test/gm-shim.js`

- `?legacy=1` 只给 `GM_download/GM_xmlhttpRequest/…` 全局；默认给 `GM.*`（模拟 TM4+/VM）。
- `window.__SHIM__.saved` 记录每次落盘：`{name, size, sha256, via, done, promise}`；`document` 捕获阶段监听 `<a download>` 点击取证；`blockReal`（默认 true）时 preventDefault 不真存盘；`__SHIM__.progress` 记 GM 进度回调；`menus/notes/errors` 记录。
- `gmDownload` 的 `<a>` 带 `data-shim-rec` + `data-msdl-own`（模拟管理器内部下载，脚本钩子放行）。
- 已知不模拟：真跨域豁免（垫片内 XHR 是页面级，受 CORS 约束）、并发限制、saveAs。

### harness 用例分组（29）

- 工具（文件名清洗、模板/来源解析）、方案矩阵
- 五种方案真实下载 + Range 拒绝报错 + 自动回退 + **回退后下拉框同步与 `GM_setValue` 持久化**
- 404、CORS 成功/失败、进度-速度-ETA-百分比采样（6 MiB@3 MiB/s）、中途中止不落盘
- native 改名、`fetch_to_file` 无手势提示、`gm_download` 进度事件、批量 `{index}/{total}`
- 点击接管：裸左键接管 / Ctrl 放行 / 媒体开关（合成 `MouseEvent` + 守卫监听判断是否放行）
- 页面钩子：`a.click`+`createObjectURL(Blob)`、无 download 属性的文件 URL、`window.open` 跨域、GET form 带参、fetch/XHR 记录、关开关后放行
- 看门狗：`/hang` 零进度 → 数秒内中止失败
- 主题：浅色/深色 11 个关键元素对比度 ≥ 4.5

新增用例：在 `test/harness.html` 里 `test('名字', async () => {…})`，断言用 `assert/assertEq/assertNE`，用 `S_saved()`（`__SHIM__.saved`）和 `tasks()` 查询；注意并发完成顺序不保证，按名字集合断言。写完跑 `run-harness.sh`。

### 真机（真实管理器）

Chrome 137+ 已禁用 `--load-extension`（`--load-extension is not allowed in Google Chrome, ignoring.`）。用 CDP `Extensions.loadUnpacked`：

```bash
# 1) 解包扩展：TM 从商店下 CRX 去头解 zip；VM 下 GitHub release zip
google-chrome --user-data-dir=<dir> --no-first-run --no-default-browser-check \
  --enable-unsafe-extension-debugging --remote-debugging-port=9445 &
# 2) 任意 CDP 客户端连浏览器 ws（/json/version），调用：
#      Extensions.loadUnpacked {path:"<解包目录>"}   → 返回扩展 id
# 3) chrome://extensions/?id=<id> → 打开「允许运行用户脚本」开关（Chrome 138+ 必须）
# 4) 装脚本
#    TM：chrome-extension://<id>/options.html → 左上 "+"（新建脚本）→ 在 CodeMirror 里
#        document.querySelector('.CodeMirror').CodeMirror.setValue(code)
#        + 在 cm.focus() 后对 document.activeElement dispatch ctrl+s keydown
#        （注意：TM 会保留多个编辑器 tab，务必操作当前可见的那个 .CodeMirror）
#    VM：打开 .user.js URL → 确认页点「安装」，或 dashboard「通过地址安装」
```

- 用 `agent-browser --session <s> --cdp <port> open/snapshot/click/eval/screenshot` 驱动，`--session` 跨命令保持连接。
- 调试可读信息画到 DOM（如 `document.documentElement.setAttribute(...)` / `ui.summary.dataset`），再用 `agent-browser eval` 读；隔离世界里的 `window` 页面看不到。
- 下载目录：这台机器 Chrome 默认 `/home/n/download -> /media/n/data/download`（另一文件系统，`find / -xdev` 搜不到，直接 `ls` 那个目录）。
- 测试完记得 `trash` 掉下载目录里的 `tm-*` / `tm2-*` 测试文件，关掉测试用 Chrome 和 `test/server.py`（按端口找 pid 杀，别 `pkill -f` 伤到自己）。

### 实测记录

- **Tampermonkey 5.5.1（MV3，新 profile）**：页面里 `String(window.open)` / `String(HTMLAnchorElement.prototype.click)` / `String(URL.createObjectURL)` 都是被 patch 的版本 → 钩子确实作用到页面世界。
  - `window.open('http://127.0.0.2:8765/f/x.exe')` 返回 `null`，任务创建；`GM_download` 1s 内失败自动换 `GM_xhr`，落盘 sha256 与 `/hash` 一致。
  - `createObjectURL(blob)` + `a.click()` → 「已保存页面里的 Blob · 来自 a.click」，2048/3000 B 哈希一致。
  - 裸左键点下载链接（真实鼠标）→ preventDefault + 任务；`GM_download` 卡死 20s → 看门狗 → `GM_xhr` → 落盘。
  - GET form.submit → 带参 URL 接管 → 同样看门狗换 `GM_xhr` → 20480 B 哈希一致。
- **Violentmonkey 2.50.0（MV3）**：脚本在隔离世界（CDP context 名「暴力猴」，`__MSDL__` 页面不可见）；设「注入模式 = page」实测仍是隔离世界。DOM 点击接管照常；页面钩子不生效（`unsafeWindow` 是否代理到页面原型未验证，按版本可能不同）。
- **垫片自测**：`29/29` × modern/legacy。

## 踩坑记录

1. **TM MV3 沙箱里脚本顶层注册的 `setInterval` 回调不触发**（`setTimeout` 正常）。所以 ticker/看门狗用自续 `setTimeout` 链并从 `init()` 启动。`requestAnimationFrame` 在 `document.hidden`（后台/被遮挡）时暂停 → `schedulePaint` 在 hidden 时改 `setTimeout(60)`。
2. **跨世界 Blob**：TM 沙箱（隔离世界）直接对页面世界创建的 `Blob` 调 `URL.createObjectURL` 得到的 URL，点 `a.click()` 后任务显示成功但磁盘没文件。修法：Blob 直存前 `await blob.arrayBuffer()` 在本世界重建 `Blob`（`startTask` 的 `t.blob` 分支）。
3. **`GM_download` 挂死**：TM 里有时既不 `onload` 也不 `onerror`（面板永远 `0 B / 未知`）→ 看门狗按「字节零增长」超时后回退。`_lastGrowAt` 只在 loaded 变大时刷新，防止 loaded=0 的进度事件续命。
4. **跨域 GM_xhr 在 TM 会弹权限确认页** `chrome-extension://<id>/ask.html?aid=…`（即使 `@connect *`），没人点就一直挂着 → 看门狗超时后走别的方案。真人用户点一次「允许」即可。
5. **Chrome 会拦截同站点连续自动下载**（多文件下载提示）。自动化里没点，表现为第三个文件 panel 显示完成但磁盘没有；真人会看到提示点允许。harness 里 `blockReal` 默认拦住真实存储。
6. **`credentials:'include'` 与 `Access-Control-Allow-Origin: *` 互斥** → `fetchAuto` 的 omit 回退。
7. **同优先级后写覆盖**：深色媒体查询写在基础规则前，被后面的 `.row-task{background:#fafbfc}` 覆盖 → 白底白字。改成 CSS 变量后不存在这个问题；测试页自身也踩过，媒体查询放样式表末尾。
8. **`a[download]` / `showSaveFilePicker` 依赖用户手势**：排队或脚本触发会失败（`fetch_to_file` 已在 `startTask` 前拦截并提示「需要用户手势」）。`startTask` 对 `needsGesture` 方案要求 `inGesture`。
9. Chrome 137+ `--load-extension` 被忽略；`Extensions.loadUnpacked` 需 `--enable-unsafe-extension-debugging`（browser 级 CDP）。
10. 这台机器的 `/tmp` 会被清（测试用的解包目录、profile、脚本放 `~/.cache` 更稳）；`/home/n/download` 是软链到 `/media/n/data/download`。
11. CDP 对 `chrome://extensions` 页可以 `Runtime.evaluate`（agent-browser `open`/`click`/`snapshot` 走 a11y 都能用）。
12. 测试脚本不要 `pkill -f "<包含该字符串的命令>"`，会杀掉自己；按端口找 pid。

## 提交

- 提交信息中文，首行 `type(scope): 摘要`；尾注带 `Co-authored-by: {PI_MODEL}@{PI_PROVIDER} <noreply@{PI_PROVIDER}>`（PI_MODEL/PI_PROVIDER 环境变量）。
- 版本号在 `@version` 与 `VERSION` 两处同步；改 UI 文案/行为后跑一次 `./test/run-harness.sh`，再 `git push origin main`。
