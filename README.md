# 多方案下载器（油猴脚本）

让下载走一个统一面板：六种下载方式随便换、文件名能改、进度/速度/剩余时间实时看，下载失败自动换方案。

![进度](docs/screenshot-progress.png)

支持 Tampermonkey、Violentmonkey（其他支持 GM_download / GM_xmlhttpRequest 的管理器也大多可用）。

## 安装

- **直接装**：把 `multi-download.user.js` 拖进浏览器窗口，或打开
  <https://raw.githubusercontent.com/AClon314/multi-downloader/main/multi-download.user.js>
- **手动**：油猴面板 → 新建脚本 → 粘贴整个 `multi-download.user.js` → 保存
- Chrome + Violentmonkey 首次要在 `chrome://extensions` → 暴力猴「详情」里打开 **允许运行用户脚本**

装好后页面右下角会出现蓝色 **⤓** 按钮。

## 开始用

1. 点 **⤓**（或油猴菜单「打开下载面板」）
2. 把下载地址粘进输入框（一行一个），点 **开始下载**；也可以直接点页面上的下载链接
3. 任务卡片上能看进度、改文件名、切换方案、中止/重试

![深色](docs/screenshot-dark.png)

### 三种把下载交给面板的方式

| 怎么做 | 效果 |
|---|---|
| **点页面上的下载链接** | 自动接管，不用按 Alt。只接管像文件的链接（有 `download` 属性、`blob:` / `data:`、路径以 `.zip .exe .pdf .mp4` 等结尾） |
| **「页面里的图片/视频」或「网页脚本发的下载」** | 见下面两条开关 |
| **粘贴 / 拖动 / 剪贴板 / 找本页下载** | 面板输入框支持批量；「找本页下载」会把页面里像文件的链接和图片/视频填进来；也支持把链接拖到面板 |

`Ctrl / Cmd / Shift + 点击` 不会被拦（照常开新标签）。`Alt + 点击` 可以强制接管任意链接或图片。

### 面板上那四个勾选项

| 选项 | 作用 |
|---|---|
| **点击下载就接管** | 左键点下载链接直接由面板接管（就是上面说的，不用按 Alt） |
| **图片/视频也接管** | 直接点图片或视频也当下载。默认关：否则看大图、播视频都会被当成下载 |
| **网页脚本下载** | 接管网页 JS 自己发起的下载：`window.open`、`a.click()`、表单提交、Blob。需要脚本能改写页面函数 → **Tampermonkey 可以；Violentmonkey 默认不行**（不勾也不影响点击下载） |
| **失败自动换方案** | 当前方案失败时按顺序试其他方案；**哪个成功了，就把它记成默认方案**（下拉框同步、设置里保存） |

面板底部两个折叠说明有更详细的「方案怎么选」和「两种接管的区别」。

### 改名

- **模板对所有来源的名字都生效**：页面 `download` 属性、服务器 `Content-Disposition`、链接/媒体地址末段（没设模板时等于原名）。例如模板 `{name}{ext}.zip`：原名 `report.pdf` → `report.pdf.zip`，原名 `note.txt` → `note.txt.zip`。
- 只想给这一个任务定死名字：直接改任务卡片上的文件名框（保存那一刻生效，不再套模板）。或者把模板设成 `{orig}`。
- **`GM_download` 和「浏览器原生下载」不一样**：它们在**开始那一刻**就把名字交给浏览器了，之后再改卡片里的文件名要按「重试」才生效（面板会提示）。另外 `GM_download` 的 `name` 只是"建议文件名"——脚本不碰文件内容，最终叫什么由管理器的下载方式决定：Chrome 下载 API 会采纳；如果管理器走页面 `<a download>` 的兜底方式（比如 Violentmonkey 默认没给浏览器下载权限），跨域链接或服务器 `Content-Disposition` 可能把名字盖掉。
- 文件名模板可用变量：

  | 变量 | 含义 |
  |---|---|
  | `{name}` | 原文件名（不含扩展名） |
  | `{ext}` | 扩展名（含点） |
  | `{orig}` | 原文件名（含扩展名） |
  | `{host}` | 域名 |
  | `{title}` | 网页标题 |
  | `{date}` / `{time}` / `{ts}` | 日期 / 时间 / 时间戳 |
  | `{index}` / `{total}` | 第几个 / 共几个（批量时） |

  例：`{date}-{name}{ext}` → `20251203-report.pdf`；`batch-{index}of{total}-{name}{ext}` → `batch-1of2-sample.bin`
- 服务器在 `Content-Disposition` 里给了文件名时会自动采用（除非你手动改过）
- 非法字符、Windows 保留名、超长文件名会自动处理

### 选哪个方案

默认 **GM_download** 就行。不行或不合用时换：

| 情况 | 用这个 |
|---|---|
| 大文件、跨域、想直接进下载目录 | **GM_download** |
| 要精确进度、要读响应头文件名、保存前要改内容（1 GB 以内） | **GM_xmlhttpRequest** |
| 同源或允许跨域的地址、要带页面登录态 | **fetch** |
| 超大文件、不想占内存（只限 Chrome/Edge + https/localhost） | **流式写盘** |
| 服务器支持 Range 且单线程被限速 | **分片并发** |
| 想要浏览器自带的续传、或当兜底 | **浏览器原生下载**（没有进度条） |

- 失败的方案可以点「换方案重试」手动挑；或者开着「失败自动换方案」自动试
- 下载卡住不动超过 20 秒（没有任何进度）会自动中止并换方案
- 整文件放内存的方案遇到大文件（> 1.5 GB）面板会提醒改用 GM_download

### 进度条

`百分比 · 已下载/总共 · 速度 · ETA`，完成后显示用时与均速。总量未知时显示不确定进度条。后台标签页也会继续刷新。

### 其它

- **主题**：默认跟随系统，标题栏 ☀️/🌙 按钮或菜单可切「自动 / 浅色 / 深色」
- **菜单命令**：打开面板、下载剪贴板里的地址、切主题、开关两种接管
- **设置**（方案、模板、分片数、请求头、开关、主题）保存在 `GM_setValue`，没有就存 `localStorage`

## 给脚本调用（可选）

```js
__MSDL__.download({ url, name, strategy, template })   // 返回 Promise<{ok, task}>
__MSDL__.tasks()          // 当前任务列表
__MSDL__.abort(id)        // 中止
__MSDL__.setTheme('dark') // 'auto' | 'light' | 'dark'
__MSDL__.hooks.status()   // 钩子状态 + 最近请求
```

> Violentmonkey 等把脚本放在隔离环境的管理器里，页面里的 `__MSDL__` 看不到，用面板即可。

## 限制

- `location.href`、`iframe.src`、`showSaveFilePicker`、POST 表单不会拦（拦了容易弄坏页面）
- POST 表单触发的下载走浏览器原流程，不进面板
- 「网页脚本下载」需要页面环境（Tampermonkey 可以；Violentmonkey 不行）
- `流式写盘` 只有 Chrome/Edge 且非 https/localhost 不可用；必须点按钮后立刻开始
- `GM_download` 名字不生效时：多半是管理器没用浏览器下载 API（见上「改名」一节），改用 `GM_xmlhttpRequest` / `fetch` / `流式写盘` 就一定是你要的名字

## 开发

代码结构、测试方法与已知坑见 [AGENTS.md](AGENTS.md)。
