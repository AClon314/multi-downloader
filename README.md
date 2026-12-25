# 多方案下载器 · Multi-Strategy Downloader

一个单文件油猴脚本（Tampermonkey / Violentmonkey 均可）：**同一份 UI、六种下载方案可切换**，支持**重命名**（模板 + 行内实时改名）、**实时进度**（百分比 / 已下载-总量 / 速度 / ETA）与**自动接管**（点击链接 / `window.open` / `a.click` / GET form / Blob），失败自动换方案。

**浅色 / 深色**双主题（默认跟随系统，也可在面板里锁定）。

| 浅色 | 深色 |
|---|---|
| ![浅色](docs/screenshot-progress.png) | ![深色](docs/screenshot-dark.png) |

---

## 1. 安装

| 方式 | 做法 |
|---|---|
| 本地文件 | 油猴面板 → 新建脚本 → 粘贴 `multi-download.user.js` 全部内容 → 保存 |
| 从 URL 安装 | 起一个静态服务，浏览器打开 `.../multi-download.user.js`，管理器会自动弹安装页 |
| 直接装 | 把 `.user.js` 拖进浏览器窗口 |

首次使用：页面右下角出现蓝色 **⤓** 按钮 → 点开面板。

> **Violentmonkey MV3 必看**：Chrome 138+ 需要在 `chrome://extensions` → 暴力猴「详情」里打开 **允许运行用户脚本**，否则脚本装得上但不会注入。

## 2. 六种下载方案

面板里选「下载方案」，或每个任务失败后用「换方案重试」逐个试。

| key | 方案 | 进度粒度 | 内存 | 跨域 | 改名 | 需要手势 |
|---|---|---|---|---|---|---|
| `gm_download` | **GM_download**（扩展原生下载，默认） | 管理器上报（粗） | 直接落盘 | ✅ 绕 CORS | 发起时定名 | 否 |
| `gm_xhr_blob` | **GM_xmlhttpRequest → Blob** | 逐块（细） | 整文件进内存 | ✅ 绕 CORS | ✅ 保存时可变 | 否 |
| `fetch_blob` | **fetch + ReadableStream → Blob** | 逐块（细） | 整文件进内存 | ❌ 需 CORS | ✅ 保存时可变 | 否 |
| `fetch_to_file` | **File System Access 流式写盘** | 逐块（细） | 恒定（流式） | ❌ 需 CORS | ✅ 系统另存为 | **是** |
| `chunked_range` | **Range 分片多连接**（N 路并发拼装） | 分片求和（细） | 整文件进内存 | ✅（走 GM_xhr） | ✅ | 否 |
| `native` | **原生 `<a download>` / 浏览器下载** | 无 | 直接落盘 | ⚠️ 跨域失效 | ⚠️ 仅同源 | 是（实践上） |

### 适用 / 不适用

**GM_download（默认）**
- ✔ 大文件（几百 MB~GB）、跨域资源、想落到系统下载目录、要交给浏览器/管理器统一排队、要 `saveAs` 弹窗。
- ✘ 拿不到原始字节（不能解包/解密后再存）；文件名只能在**发起时**一次性确定（之后再改无效）；文件名不能带目录；部分管理器限制并发、个别版本 `onprogress` 的 `total` 为 0；`blob:`/`data:` URL 无效。

**GM_xmlhttpRequest → Blob**
- ✔ 需要**精确进度**、需要读响应头（`Content-Disposition` / `Content-Length`）推文件名、保存前要做一次字节级加工、中小文件（建议 < 1 GB）。
- ✘ 整文件进内存，大文件会 OOM/卡顿，且字节要在扩展与页面间再拷一份；不支持断点续传。

**fetch + ReadableStream → Blob**
- ✔ 同源文件、开放 CORS 的 CDN/对象存储、要带页面登录态、要在浏览器里流式加工后再落盘。进度最细腻。
- ✘ 受 CORS 限制（没 `Access-Control-Allow-Origin` 直接 `Failed to fetch`，且读不到 `Content-Disposition` 等非安全响应头）；仍需攒成 Blob 才能触发保存，大文件吃内存。

> 小技巧：脚本对 fetch 做了**凭据回退** —— 先 `credentials:'include'`，遇到网络/CORS 错误再 `omit` 重试，这样公开 CDN 的 `Access-Control-Allow-Origin: *` 也能用（`*` 与带凭据互斥）。

**File System Access 流式写盘**
- ✔ 超大文件（GB 级）、想要原生「另存为」体验、希望下载过程中能看到磁盘上的文件在长大、内存恒定。
- ✘ 只有 Chromium + 安全上下文（https / localhost）；**必须在用户手势里同步弹窗**（排队/脚本触发直接失败，脚本会给出明确提示）；Firefox/Safari 没有；用户点取消即中止。

**Range 分片多连接**
- ✔ 服务器支持 `Accept-Ranges`（对象存储、nginx、多数静态站）、单连接被限速、10 MB~1 GB 想压满带宽。
- ✘ 不支持 Range（返回 200）直接不可用；多连接放大服务端负载，部分站点会 429/封 IP；结果仍在内存拼装；签名 URL 若把 Range 纳入签名会 403。

**原生 `<a download>`**
- ✔ 同源直链、想用浏览器自带的断点续传/失败重试/分块下载、脚本被判「多余」时的兜底。
- ✘ **完全没有进度回调**（面板显示不确定进度）；跨域时 `download` 属性被忽略，会直接跳转打开文件；不能加自定义请求头。

失败时按 `FALLBACK_CHAIN` 自动换方案（最多 2 跳，跳过需要手势的方案），面板上会写清「方案 A 失败（原因），自动切换 B」。

## 3. 重命名

- **模板变量**：`{name}` `{ext}` `{orig}` `{host}` `{title}` `{date}`(YYYYMMDD) `{time}`(HHmmss) `{ts}` `{index}` `{total}` `{strategy}` `{url}`
  - 例：`batch-{index}of{total}-{name}{ext}` → `batch-1of2-sample.bin`
  - 例：`{date}-{name}{ext}` → `20251203-report.pdf`
- **来源优先级**：手动填的 `name` > `Content-Disposition`（含 RFC 5987 `filename*=UTF-8''…`，并对常见 latin1 乱码兜底）> URL 路径末段 > `download`。
- **安全清洗**（跨平台）：`\ / : * ? " < > |` 与控制字符 → `_`；去首尾空格与点；Windows 保留名（`CON`/`PRN`/`AUX`/`NUL`/`COM1`…）加前缀 `_`；超长按 180 字符截断并保留扩展名。
- **行内改名**：任务卡片里的文件名输入框随时可编辑。缓冲类方案（Blob/FS Access）在**落盘那一刻**才取名 → 下载途中改名也生效；`GM_download` 只能发起时定名。

## 4. 进度信息

每个任务卡片实时刷新：

```
[文件名输入框]                                    已完成
████████████████████████████████████████  100%
100.0%   6.00 MB / 6.00 MB   ·   1.05 MB/s   ·   ETA 00:02
```

- **百分比**：`loaded/total`，`total` 未知时进度条转为「不确定」动画并显示 `…`
- **已下载 / 总共**：自动 B/KB/MB/GB 格式化
- **速度**：每 400 ms 采样并做 EMA（`0.65·旧 + 0.35·瞬时`），避免事件稀疏时数字乱跳
- **ETA**：`(total-loaded)/speed`，只有在 `total` 已知且速度 > 512 B/s 时才显示，否则 `—`
- 完成后显示 `用时 mm:ss · 均速 …`；总览栏显示任务数、进行中、已完成、失败、已保存总量、合计速度

## 4.1 主题（浅色 / 深色）

- 面板标题栏的 ☀️/🌙 按钮循环切换：**自动（跟随系统）→ 浅色 → 深色**，选择持久化；油猴菜单里也有「切换主题」。
- 实现方式：所有颜色收在一层 CSS 变量里（`.root` 定义浅色，`.root[data-theme=dark]` 覆盖），组件只引用 `var(--fg)` / `var(--card)` / `var(--accent)`…，因此**不会再出现"某条规则写死浅色背景、深色模式下白底白字"**。
- 同时设置 `color-scheme: light|dark`，让原生 `<select>` 下拉、滚动条也跟着变深。
- 关键元素对比度实测（WCAG AA 阈值 4.5）：浅色 4.9~15.8，深色 5.7~14.2；`test/harness.html` 里有一条回归用例把它钉住。

## 5. 触发方式

- **面板粘贴**：一行一个 URL，支持批量；`{index}`/`{total}` 会自动编号
- **Alt + 点击**页面上的链接 / 图片 / 音视频（可关）
- **扫页面媒体**：把页面里像文件的 `<a>`、`video/audio/source/img` 地址一次性填进输入框
- **拖拽**：把链接拖到面板上
- **菜单命令**（油猴菜单）：打开面板 / 从剪贴板添加 / 开关 Alt+点击接管
- **编程 API**：`window.__MSDL__.download({url, name, strategy, template})`（管理器把脚本跑在隔离世界时页面看不到，见 §7）

设置（方案、模板、分片数、额外请求头、Alt+接管、自动回退）持久化在 `GM_setValue`（无则 localStorage）。

## 5.1 点击接管 & 页面下载函数钩子（v1.1.0）

### 点击接管（DOM 层，任何管理器/隔离世界都有效）

| 操作 | 行为 |
|---|---|
| **普通左键点下载类链接** | 直接接管，**不需要按 Alt**（有 `download` 属性 / `blob:`、`data:` / 路径以 `.zip .exe .pdf .mp4 …` 等结尾） |
| Ctrl / Cmd / Shift + 点击 | 放行给浏览器（开新标签、新窗口） |
| Alt + 点击任意链接 / 图片 / 视频 | 一律接管（作为"临时强制接管"保留） |
| 点图片/视频本体 | 默认放行；勾选「媒体也直接接管」后裸点也接管（默认不勾，避免把正常的看图/播放点坏） |
| 面板内点击 | 忽略（`composedPath()` 含面板宿主） |

`clickInfo()` 向上找最近的 `<a>` 或 `img/video/audio`，文件名取 `download` 属性 → `alt`/`title` → URL 末段，再套模板。

### 页面函数钩子（monkey patch，需页面世界生效）

`@run-at document-start` + `unsafeWindow`，在页面脚本缓存原生引用之前打补丁：

| 钩子 | 行为 |
|---|---|
| `HTMLAnchorElement.prototype.click` | 动态建 `<a>` 再 `.click()` 的下载（含 blob URL）→ 丢进多方案管道 |
| `window.open(url)` | URL 像下载（扩展名 / blob: / data:）→ 接管并**返回 `null`**（不弹窗）；普通网页 URL 原样放行 |
| `HTMLFormElement.prototype.submit` / `requestSubmit` | **GET** 表单拼成带参 URL 接管；**POST** 表单放行（不重放 body） |
| `URL.createObjectURL` / `revokeObjectURL` | 记 `blob URL → Blob`（LRU 32），`a.click` 拦截时直接**Blob 直存**、不联网、可改名 |
| `fetch` / `XMLHttpRequest.prototype.open` | **只记录**（最近 100 条，`__MSDL__.hooks.status().recent`），不碰响应 |
| 不拦 | `location.href` / `iframe.src`（原生导航，补丁会破坏路由）/ `showSaveFilePicker`（与内置 FS 方案冲突）/ POST 表单 / iframe 内脚本（`@noframes`） |

- 自己落盘的 `<a>` 带 `data-msdl-own`，且落盘期间 `withHooksSuppressed()` 计数 > 0 → 钩子不拦自己。
- 接管失败（创建任务抛错）返回 `false` → 放行原动作，**绝不吞掉页面的下载**。
- 每个任务卡片会标注来源，如 `Blob 直存（钩子） · 钩子: window.open`。
- 开关：面板「点击即接管下载 / 媒体也直接接管 / 拦截页面下载函数」，或油猴菜单，或 `__MSDL__.settings`。

### 隔离世界 vs 页面世界（实测）

- **Tampermonkey 5.5.1（MV3 + 允许用户脚本）**：脚本主体跑在隔离沙箱（`window.__MSDL__` 页面看不到、`document.visibilityState` 共享），但 `unsafeWindow` 是页面真实 window —— 在上面打的原型补丁**确实落到页面世界**：页面里 `String(window.open)` / `String(HTMLAnchorElement.prototype.click)` / `String(URL.createObjectURL)` 都变成了我们的函数，`window.open('…/x.exe')` 真被杀掉了。
- **Violentmonkey 2.50.0（MV3）**：设定「注入模式 = page」后实测仍是隔离世界（`__MSDL__` 对页面不可见），页面原型是否被 `unsafeWindow` 代理到需按版本确认；隔离世界下 DOM 层的点击接管照常工作，函数钩子自动降级（不生效也不报错）。
- 想让 `__MSDL__` 对页面可见用于调试：TM 用 `@grant none` 路线（本脚本需要 GM_* 所以不会）；VM 目前没有该模式。

### 看门狗（防止管理器挂死）

实测 TM 里 `GM_download` 有时既不 `onload` 也不 `onerror`（请求被卡住，永远是 `0 B / 未知`）。看门狗：任何运行中任务若 **20 s 内字节零增长**（`settings.stallMs` 可调）→ 强制中止并走回退链；卡在非零进度则 60 s 判死。任务栏会显示 `20 秒无任何进度/回调，已中止并换方案`。

## 6. 测试

三层，全部可自动化（`agent-browser` 实操验证过）：

```bash
./test/run-harness.sh          # modern + legacy 两种垫片模式，28 用例 ×2
```

### 6.1 纯函数 + GM 垫片（`test/harness.html` + `test/gm-shim.js`）

- `test/server.py`：可验证的下载端点。文件内容按 offset 确定性生成（64 KiB 平铺块），所以**任意 Range 拼接结果与整文件一致**；`/hash?size=N` 给出期望 sha256。可模拟：支持/不支持 Range、有无 CORS、有无 `Content-Disposition`、限速、302、404、跨域（`127.0.0.2` 与 `127.0.0.1` 不同源）。
- `test/gm-shim.js`：用页面能力模拟 `GM_download` / `GM_xmlhttpRequest` / 菜单 / 存储，并拦截 `<a download>` 取证（文件名 + 字节数 + sha256），可选阻止真实存盘。`?legacy=1` 只暴露 `GM_*` 全局，用来覆盖旧管理器的分支。
- 28 个用例覆盖：文件名清洗、模板、CD 解析、方案矩阵、五种方案真实下载、Range 拒绝 + 自动回退、404、CORS 成功/失败、进度-速度-ETA-百分比采样（限速 6 MiB@3 MiB/s）、中途中止不落盘、native 改名、`fetch_to_file` 无手势时的可读报错、批量 `{index}/{total}`、**浅色/深色下 11 个关键元素的文字对比度 ≥ 4.5**、点击接管（裸左键 / Ctrl 放行 / 媒体开关）、钩子（a.click+Blob 直存 / 普通文件 URL / window.open 跨域 / GET form / fetch·XHR 记录 / 关开关放行）、看门狗（`/hang` 零进度 → 数秒内自动中止）。

### 6.2 真实油猴（Violentmonkey MV3 v2.50.0）

Chrome 137+ 已禁止 `--load-extension`（`--load-extension is not allowed in Google Chrome, ignoring.`），改用 CDP 的 `Extensions.loadUnpacked`：

```bash
google-chrome --user-data-dir=/tmp/prof --enable-unsafe-extension-debugging --remote-debugging-port=9444 &
# 用任意 CDP 客户端连 browser 端点，执行：
#   Extensions.loadUnpacked { path: "<violentmonkey-mv3 解包目录>" }  → 返回扩展 id
# 然后 chrome://extensions/?id=<id> 打开「允许运行用户脚本」，再访问 *.user.js 走安装页
agent-browser --session vmt --cdp 9444 open chrome://extensions
```

实测结果（`test/real.html`，全程真实用户点击）：

| 场景 | 结果 |
|---|---|
| GM_download 1 MiB | 完成，落盘 `/home/n/download/vm-sample.bin`，sha256 与服务器一致 |
| GM_xmlhttpRequest 跨域（`127.0.0.2`，**无** CORS 头） | 完成，`xorigin-gmxhr.bin` 字节完全一致 —— 真管理器确实绕过了 CORS（垫片做不到） |
| fetch 跨域无 CORS → 自动换方案 | 先失败并显示原因，自动切到 GM_xhr 后完成，`fallback-demo.bin` 哈希一致 |
| Range 分片 4 路 × 6 MiB | 完成，`chunked-slow.bin` 哈希与整文件一致 |
| 实时进度（8 MiB @ 1 MB/s） | `下载中 · 90.6% · 7.25 MB / 8.00 MB · 1.05 MB/s · ETA <1s`，完成后 `用时 00:07 · 均速 1.03 MB/s` |

### 6.3 真实 Tampermonkey 5.5.1（MV3）实测

从 Chrome 应用商店下载 CRX（解包后 `Extensions.loadUnpacked`），`chrome://extensions` 打开「允许运行用户脚本」，在 TM 控制台新建脚本写入代码（Ctrl+S）。`test/real.html` 上实测（全新 profile，全部真实落盘到 `~/download`）：

| 场景 | 结果 |
|---|---|
| 钩子是否打进页面世界 | `String(window.open)` / `HTMLAnchorElement.prototype.click` / `URL.createObjectURL` 均为被 patch 版本 |
| `window.open('http://…/tm-open.exe')`（跨域） | 返回 `null` 被接管；`GM_download` 1 s 内失败 → 自动换 `GM_xhr`；`tm-open.exe` 65536 B，sha256 与服务器一致 |
| `URL.createObjectURL(blob)` + `a.click()` | 「Blob 直存（钩子） · 钩子: a.click」；`tm2-blob.bin` 3000 B 哈希一致（`tm3` 2048 B 亦一致） |
| 普通左键点击下载链接（无 Alt，真实鼠标） | 页面不跳转、被 preventDefault、任务创建；`GM_download` 卡 20 s → 看门狗 → `GM_xhr` → `tm2-plain.bin` 生成状态 done |
| GET `form.submit()` | 接管并带表单参数；同上经看门狗回退 GM_xhr 后保存 20480 B，sha256 一致 |
| 跨域 `GM_xmlhttpRequest` | TM 会打开 `chrome-extension://…/ask.html` 让用户点「允许」；自动化里没人点 → 20 s 后失败（不是脚本 bug） |

### 6.4 端到端落盘校验

把 `<a download>` 拦截关掉（`__SHIM__.blockReal = false`）后，用 `sha256sum` 对比服务器 `/hash` 输出，确认文件名（含中文）、字节数、内容三者都对。

## 7. 已知限制 / 踩坑记录

0. **Tampermonkey MV3 沙箱里脚本顶层注册的 `setInterval` 回调不会触发**（`setTimeout` 正常，实测 `data-*` 打点 3 s 仍是 `null`）。所以速度/ETA 采样与看门狗改成了"自续 `setTimeout` 链"，并从 `init()` 里启动；另外后台标签页 `requestAnimationFrame` 会暂停，隐藏时绘制回退成 `setTimeout(60ms)`。
0. **跨世界 Blob**：TM 沙箱（隔离世界）拿页面世界 `new Blob()` 去做 `URL.createObjectURL`，生成的文件点 `a.click()` 后**不会落盘**（任务显示成功、磁盘没文件）。修法：Blob 直存前先 `await blob.arrayBuffer()` 复制到本世界再建 Blob（实测修复，哈希一致）。
0. **Chrome 会拦截同站点连续自动下载**（会弹"允许下载多个文件"提示，自动化里看不到）；勾「始终允许」或人工点一次即可。
0. **TM 跨域 `GM_xmlhttpRequest` 会弹权限确认页** `chrome-extension://<id>/ask.html?aid=…`（即使写了 `@connect *`）。

1. **Violentmonkey MV3 把用户脚本跑在隔离世界**（CDP execution context 名为「暴力猴」，`type: isolated`）：面板 DOM 正常，但 `window.__MSDL__` 与 `GM_*` 对页面脚本不可见。所以 `test/real.html` 用「面板宿主节点是否存在」判断注入，而不是 `window.__MSDL__`。要在页面世界用 API，可在 VM 设置里把「注入模式」改成 `page`。
2. **VM MV3 默认没有 `downloads` 权限**，`GM_download` 走 `downloadMode: 'native'`（页面锚点方式，实测能存盘）。想走浏览器下载 API 需在 VM 设置里勾「使用浏览器下载 API」——该操作会触发 `chrome.permissions.request` 的系统级弹窗，无头自动化下点不了，需人工确认。
3. Chrome 138+ 的 `userScripts` API 需要**每个扩展**单独打开「允许运行用户脚本」，否则脚本装得上、不注入。
4. `credentials:'include'` 与 `Access-Control-Allow-Origin: *` 互斥 → 脚本内置 `omit` 回退。
5. `showSaveFilePicker` / `a[download]` 依赖用户手势：排队或脚本触发的任务会失败，脚本会明确提示「需要用户手势窗口内立即启动」。
6. 大文件 + 缓冲类方案会在面板上给出「建议改用 GM_download」的提示（阈值 1.5 GB）。
7. **深色模式白底白字的典型成因**：`@media (prefers-color-scheme: dark)` 块写在基础规则**之前**，同优先级下后面的 `.row-task { background:#fafbfc }` 会把深色覆盖掉（文字色继承深色面板的浅色 → 白底白字）。v1.0.1 的修法是"深色只覆盖变量、组件统一引用变量"，从结构上避免顺序问题（`test/harness.html` 自身也踩过同一个坑，已按"媒体查询放样式表末尾"修正）。

## 8. 文件

```
multi-download.user.js      交付脚本（单文件，无依赖，1655 行）
test/server.py              测试服务器（确定性内容 / Range / CORS / 限速 / CD）
test/gm-shim.js             GM API 垫片（自测用，非交付物）
test/harness.html           28 个自动化用例 + 结果面板
test/real.html              真机页（无垫片，验证管理器注入）
test/run-harness.sh         一键跑自测
docs/screenshot-*.png       运行截图
```
