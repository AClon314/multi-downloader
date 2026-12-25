// ==UserScript==
// @name         多方案下载器 · Multi-Strategy Downloader
// @name:en      Multi-Strategy Downloader
// @namespace    https://github.com/userscript/multi-downloader
// @version      1.1.3
// @description  多方案下载（GM_download / GM_xmlhttpRequest / fetch+Blob / File System Access / Range 分片 / 原生）+ 点击/页面函数钩子接管（a.click / window.open / form / Blob），支持重命名（模板 + 实时编辑）与实时进度（百分比、已下载/总量、速度、ETA）
// @description:en  Multi-strategy downloader with rename + live progress (percent, bytes, speed, ETA).
// @author       you
// @match        *://*/*
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_notification
// @grant        GM_info
// @grant        unsafeWindow
// @connect      *
// @run-at       document-start
// @noframes
// ==/UserScript==

/* eslint-disable no-empty */
(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // 0. 单例守卫（SPA 重复注入 / 多用户脚本同时加载）
  // ---------------------------------------------------------------------------
  const NS = '__MSDL_v1__';
  if (window.top !== window.self) return;
  if (window[NS]) return;

  const VERSION = '1.1.3';
  const KB = 1024;
  const LARGE_FILE = 1500 * KB * KB; // 缓冲类方案的友好提醒阈值
  const STALL_MS = 20000; // 默认看门狗：运行中 >20s 字节零增长 → 判定挂死，中止并回退（settings.stallMs 可调）

  // ---------------------------------------------------------------------------
  // 1. GM API 适配层（Tampermonkey / Violentmonkey / Userscripts 都能跑）
  //    TM 4+ 与 VM 2.12+ 同时提供 GM.* 与 GM_*；旧的只给 GM_*
  // ---------------------------------------------------------------------------
  const GMAPI = (function () {
    const mod = typeof GM !== 'undefined' && GM ? GM : null;
    const g = typeof globalThis !== 'undefined' ? globalThis : window;
    const pick = (legacy, modern) => {
      if (mod && typeof mod[modern] === 'function') return mod[modern].bind(mod);
      if (typeof g[legacy] === 'function') return g[legacy].bind(g);
      return null;
    };
    let info = null;
    try {
      info = (mod && mod.info) || (typeof GM_info !== 'undefined' ? GM_info : null);
    } catch (_) {}
    const api = {
      mod,
      info,
      download: pick('GM_download', 'download'),
      xhr: pick('GM_xmlhttpRequest', 'xmlHttpRequest'),
      registerMenu: pick('GM_registerMenuCommand', 'registerMenuCommand'),
      getValue: pick('GM_getValue', 'getValue'),
      setValue: pick('GM_setValue', 'setValue'),
      notification: pick('GM_notification', 'notification'),
    };
    Object.defineProperty(api, 'hasDownload', { get: () => !!api.download });
    Object.defineProperty(api, 'hasXhr', { get: () => !!api.xhr });
    return api;
  })();

  const managerName = (() => {
    try {
      const s = GMAPI.info && GMAPI.info.script;
      if (GMAPI.info && GMAPI.info.scriptHandler) return GMAPI.info.scriptHandler;
      return s ? 'userscript manager' : 'unknown';
    } catch (_) {
      return 'unknown';
    }
  })();

  // ---- 简单键值存储（GM_setValue 优先，回落 localStorage） -------------------
  const LS_KEY = 'msdl.settings.v1';
  const lsStore = {
    get(k, d) {
      try {
        const raw = localStorage.getItem(LS_KEY);
        const o = raw ? JSON.parse(raw) : {};
        return k in o ? o[k] : d;
      } catch (_) {
        return d;
      }
    },
    set(k, v) {
      try {
        const raw = localStorage.getItem(LS_KEY);
        const o = raw ? JSON.parse(raw) : {};
        o[k] = v;
        localStorage.setItem(LS_KEY, JSON.stringify(o));
      } catch (_) {}
    },
  };
  async function kvGet(key, fallback) {
    if (!GMAPI.getValue) return lsStore.get(key, fallback);
    try {
      const v = GMAPI.getValue(key, fallback);
      return v && typeof v.then === 'function' ? await v : v;
    } catch (_) {
      return fallback;
    }
  }
  async function kvSet(key, value) {
    lsStore.set(key, value); // 同步镜像：钩子在 document-start 触发时还读不到 GM 异步值
    if (!GMAPI.setValue) return;
    try {
      const r = GMAPI.setValue(key, value);
      if (r && typeof r.then === 'function') await r;
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // 2. 文本/字节/文件名工具
  // ---------------------------------------------------------------------------
  function fmtBytes(n) {
    if (n == null || !isFinite(n) || n < 0) return '—';
    if (n < KB) return n + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n, i = -1;
    do { v /= KB; i++; } while (v >= KB && i < units.length - 1);
    return (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)) + ' ' + units[i];
  }
  function fmtSpeed(n) {
    return !n || !isFinite(n) || n <= 0 ? '—' : fmtBytes(n) + '/s';
  }
  function fmtEta(sec) {
    if (sec == null || !isFinite(sec) || sec < 0) return '—';
    if (sec < 1) return '<1s';
    const p = (x) => String(Math.floor(x)).padStart(2, '0');
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
    return h ? h + ':' + p(m) + ':' + p(s) : p(m) + ':' + p(s);
  }
  function pct(loaded, total) {
    if (!total || total <= 0) return null;
    return Math.max(0, Math.min(100, (loaded / total) * 100));
  }

  const ILLEGAL_CHARS = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;
  const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

  function splitName(name) {
    const s = String(name || '');
    const i = s.lastIndexOf('.');
    if (i <= 0 || i === s.length - 1) return { base: s, ext: '' };
    return { base: s.slice(0, i), ext: s.slice(i) };
  }

  /** 通用于 Windows/macOS/Linux 的安全文件名 */
  function sanitizeName(name, fallback) {
    let n = String(name == null ? '' : name)
      .replace(/[\r\n\t]+/g, ' ')
      .replace(ILLEGAL_CHARS, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[.\s]+/, '')
      .replace(/[.\s]+$/, '');
    if (!n) n = fallback || 'download';
    if (WIN_RESERVED.test(n) || WIN_RESERVED.test(splitName(n).base)) n = '_' + n;
    if (n.length > 180) {
      const { base, ext } = splitName(n);
      n = base.slice(0, Math.max(1, 180 - ext.length)) + ext;
    }
    return n;
  }

  function basenameFromUrl(u) {
    try {
      const url = new URL(u, location.href);
      if (url.protocol === 'data:' || url.protocol === 'blob:') return 'download';
      let seg = url.pathname.split('/').filter(Boolean).pop();
      if (seg) {
        try { seg = decodeURIComponent(seg); } catch (_) {}
      }
      if (!seg) seg = url.hostname || 'download';
      return sanitizeName(seg, 'download');
    } catch (_) {
      return 'download';
    }
  }

  function parseContentDisposition(cd) {
    if (!cd) return null;
    let m = /filename\*\s*=\s*([^']*)'[^']*'([^;]*)/i.exec(cd);
    if (m) {
      let v = m[2].trim().replace(/^"(.*)"$/, '$1');
      try { return sanitizeName(decodeURIComponent(v), null); } catch (_) { return sanitizeName(v, null); }
    }
    m = /filename\s*=\s*"([^"]*)"/i.exec(cd) || /filename\s*=\s*([^;]+)/i.exec(cd);
    if (m) {
      let v = m[1].trim();
      // 常见乱码兜底：latin1 解出来的 UTF-8 字节序列
      try {
        if (/[ÃÂ][\x80-\xbf]/.test(v)) v = decodeURIComponent(escape(v));
      } catch (_) {}
      return sanitizeName(v, null);
    }
    return null;
  }

  function getHeader(rawHeaders, name) {
    if (!rawHeaders) return null;
    const re = new RegExp('^' + name.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&') + '\\s*:\\s*(.*)$', 'im');
    const m = re.exec(String(rawHeaders));
    return m ? m[1].trim() : null;
  }

  /** 文件名模板：{name}{ext}{orig}{host}{title}{date}{time}{ts}{index}{total}{strategy} */
  function applyTemplate(tpl, ctx) {
    const orig = ctx.orig || 'download';
    const { base, ext } = splitName(orig);
    const now = new Date();
    const p2 = (x) => String(x).padStart(2, '0');
    const vars = {
      name: base,
      ext: ext,
      orig: orig,
      host: (() => { try { return new URL(ctx.url, location.href).hostname.replace(/^www\./, ''); } catch (_) { return 'file'; } })(),
      title: sanitizeName(document.title || '', 'page'),
      date: '' + now.getFullYear() + p2(now.getMonth() + 1) + p2(now.getDate()),
      time: p2(now.getHours()) + p2(now.getMinutes()) + p2(now.getSeconds()),
      ts: String(Date.now()),
      index: String(ctx.index == null ? 1 : ctx.index),
      total: String(ctx.totalItems == null ? 1 : ctx.totalItems),
      strategy: String(ctx.strategy || ''),
      url: String(ctx.url || ''),
    };
    let out = String(tpl == null || tpl === '' ? '{name}{ext}' : tpl).replace(/\{(\w+)\}/g, (m, k) =>
      Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : m
    );
    // 模板展开后可能出现 "a..bin" 之类，交给 sanitize 收尾
    out = out.replace(/\.{2,}/g, '.');
    return sanitizeName(out, 'download');
  }

  // ---------------------------------------------------------------------------
  // 3. 通用 GM 请求包装（TM 的同步句柄 + VM 的 Promise 句柄统一成 {promise, abort}）
  // ---------------------------------------------------------------------------
  function gmXhr(details) {
    const d = Object.assign({ method: 'GET', responseType: 'arraybuffer', timeout: 0 }, details);
    let handle = null;
    let settled = false;
    const promise = new Promise((resolve, reject) => {
      if (!GMAPI.hasXhr) {
        reject(new Error('当前环境不支持 GM_xmlhttpRequest'));
        return;
      }
      const settle = (fn, v) => { if (!settled) { settled = true; fn(v); } };
      let ret;
      try {
        ret = GMAPI.xhr(
          Object.assign({}, d, {
            onprogress: (e) => { try { d.onprogress && d.onprogress(e); } catch (_) {} },
            onload: (r) => { try { d.onload && d.onload(r); } catch (_) {} settle(resolve, r); },
            onerror: (e) => {
              try { d.onerror && d.onerror(e); } catch (_) {}
              settle(reject, new Error('GM_xmlhttpRequest 网络错误' + (e && e.error ? '：' + e.error : '')));
            },
            ontimeout: () => settle(reject, new Error('GM_xmlhttpRequest 超时')),
            onabort: () => settle(reject, new Error('已中止')),
          })
        );
      } catch (e) {
        settle(reject, e);
        return;
      }
      // VM 返回带 abort 的 Promise；TM 4 返回 Promise；旧实现返回同步句柄
      if (ret && typeof ret.abort === 'function') {
        handle = ret;
        if (typeof ret.then === 'function') ret.catch(() => {});
      } else if (ret && typeof ret.then === 'function') {
        ret.catch(() => {});
        handle = { abort() { try { ret.then((r) => r && r.abort && r.abort(), () => {}); } catch (_) {} } };
      }
    });
    return {
      promise,
      abort() {
        if (settled) return;
        try { handle && handle.abort && handle.abort(); } catch (_) {}
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 4. 落盘工具
  // ---------------------------------------------------------------------------
  const savedUrls = new Set();
  const OWN_ATTR = 'msdlOwn'; // 标记脚本自己创建的 <a>，钩子看到它会直接放行
  function saveBlobToDisk(blob, filename) {
    withHooksSuppressed(() => {
      const url = URL.createObjectURL(blob);
      savedUrls.add(url);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      a.style.display = 'none';
      a.dataset[OWN_ATTR] = '1';
      (document.body || document.documentElement).appendChild(a);
      a.click();
      a.remove();
      // 留足时间给浏览器读取 blob，避免大文件 "失败 - 已删除"
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} savedUrls.delete(url); }, 5 * 60 * 1000);
    });
  }

  function saveTextFallback(url, filename) {
    withHooksSuppressed(() => {
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      a.dataset[OWN_ATTR] = '1';
      (document.body || document.documentElement).appendChild(a);
      a.click();
      a.remove();
    });
  }

  // ---------------------------------------------------------------------------
  // 5. 方案注册表 + 能力矩阵（UI 里也用来生成"方案说明"）
  // ---------------------------------------------------------------------------
  /**
   * progress: 'fine' 细粒度字节进度 / 'coarse' 由管理器上报 / 'none' 无
   * memory:   'disk' 直接落盘 / 'low' 流式写盘 / 'ram' 整文件进内存
   */
  const STRATEGIES = {
    gm_download: {
      label: 'GM_download（推荐，直接落盘）',
      short: 'GM_download',
      progress: 'coarse',
      memory: 'disk',
      crossOrigin: true,
      extraHeaders: 'part',
      rename: true,
      code: 'st_gm_download',
      available: () => GMAPI.hasDownload,
      good: '大文件、跨域资源、想直接存进下载目录。',
      bad: '拿不到文件内容（不能先处理再保存）；名字只能在开始前定；blob:/data: 地址不可用。',
    },
    gm_xhr_blob: {
      label: 'GM_xmlhttpRequest（绕跨域，先存内存）',
      short: 'GM_xhr',
      progress: 'fine',
      memory: 'ram',
      crossOrigin: true,
      extraHeaders: true,
      rename: true,
      code: 'st_gm_xhr_blob',
      available: () => GMAPI.hasXhr,
      good: '要精确进度、要读响应头里的文件名、保存前要改内容；1 GB 以内的文件。',
      bad: '整个文件先放内存，太大容易卡；不能断点续传。',
    },
    fetch_blob: {
      label: 'fetch（先存内存，需服务器允许跨域）',
      short: 'fetch',
      progress: 'fine',
      memory: 'ram',
      crossOrigin: false,
      extraHeaders: true,
      rename: true,
      code: 'st_fetch_blob',
      available: () => typeof window.fetch === 'function',
      good: '同源地址，或服务器允许跨域的地址；要带页面登录态；要在浏览器里先处理数据。',
      bad: '服务器没开 CORS 就失败；也要先放内存。',
    },
    fetch_to_file: {
      label: '流式写盘（Chrome 另存为）',
      short: '流式写盘',
      progress: 'fine',
      memory: 'low',
      crossOrigin: false,
      extraHeaders: true,
      rename: true,
      needsGesture: true,
      code: 'st_fetch_to_file',
      available: () => typeof window.showSaveFilePicker === 'function' && window.isSecureContext,
      good: '超大文件不占内存；自己选保存位置。',
      bad: '只有 Chrome/Edge（https 或 localhost）；点按钮必须立刻开始，不能排队。',
    },
    chunked_range: {
      label: '分片并发（Range，多连接）',
      short: '分片并发',
      progress: 'fine',
      memory: 'ram',
      crossOrigin: true,
      extraHeaders: true,
      rename: true,
      code: 'st_chunked_range',
      available: () => GMAPI.hasXhr || typeof window.fetch === 'function',
      good: '服务器支持 Range、且单连接被限速时更快。',
      bad: '服务器不支持 Range 就报错；多连接可能被限流；拼接仍占内存。',
    },
    native: {
      label: '浏览器原生下载（<a download>）',
      short: '原生下载',
      progress: 'none',
      memory: 'disk',
      crossOrigin: false,
      extraHeaders: false,
      rename: '仅同源生效',
      code: 'st_native',
      available: () => 'download' in document.createElement('a'),
      good: '同源直链兜底；想用浏览器自带的续传和重试。',
      bad: '没有进度；跨域时文件名无效，会直接在页面打开。',
    },
  };

  const FALLBACK_CHAIN = {
    gm_download: ['gm_xhr_blob', 'fetch_blob', 'native'],
    gm_xhr_blob: ['fetch_blob', 'gm_download'],
    fetch_blob: ['gm_xhr_blob', 'gm_download'],
    fetch_to_file: ['fetch_blob', 'gm_download'],
    chunked_range: ['gm_xhr_blob', 'gm_download'],
    native: ['gm_download', 'gm_xhr_blob'],
  };

  /** 名字是否要等到保存那一刻才用（GM_download / 原生下载在发起时就把名字交给浏览器了） */
  function canRenameLater(strategy) {
    return strategy !== 'gm_download' && strategy !== 'native';
  }

  function strategyAvailable(key) {
    const s = STRATEGIES[key];
    if (!s) return false;
    try { return !!s.available(); } catch (_) { return false; }
  }

  // ---------------------------------------------------------------------------
  // 6. 下载执行器：每个 runner 拿同一个 ctx，返回 Promise
  //    ctx = { url, headers, task, signal, onProgress(loaded,total), onMeta({}), onAbort(fn), resolveName() }
  // ---------------------------------------------------------------------------
  /**
   * fetch 的 CORS 凭据回退：公开 CDN 通常返回 `Access-Control-Allow-Origin: *`，
   * 而 * 与 credentials:'include' 互斥（浏览器直接给 Failed to fetch）。
   * 所以先带凭据请求，遇到网络/CORS 错误再用 omit 重试一次。
   */
  async function fetchAuto(url, init) {
    const base = Object.assign({ cache: 'no-store' }, init || {});
    try {
      return await fetch(url, Object.assign({}, base, { credentials: 'include' }));
    } catch (e) {
      if (base.signal && base.signal.aborted) throw e;
      if (/abort/i.test(String(e && e.name))) throw e;
      return await fetch(url, Object.assign({}, base, { credentials: 'omit' }));
    }
  }

  async function readStreamToBlob(resp, ctx) {
    if (!resp.body || typeof resp.body.getReader !== 'function') {
      const ab = await resp.arrayBuffer();
      ctx.onProgress(ab.byteLength, ab.byteLength);
      return new Blob([ab]);
    }
    const reader = resp.body.getReader();
    const parts = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      parts.push(value);
      loaded += value.byteLength;
      ctx.onProgress(loaded, ctx.task.total);
    }
    return new Blob(parts);
  }

  async function st_gm_download(ctx) {
    if (!GMAPI.hasDownload) throw new Error('当前管理器不支持 GM_download，请换方案');
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (fn, v) => { if (!done) { done = true; fn(v); } };
      let handle = null;
      const details = {
        url: ctx.url,
        // name 只是交给管理器/浏览器的"建议文件名"：脚本不碰文件内容，
        // 最终名由管理器怎么下决定（chrome.downloads 的 filename 会生效；
        // 走页面 <a download> 的 native 模式时，跨域或服务器给了 Content-Disposition 可能会被盖掉）
        name: ctx.startName,
        saveAs: false,
        conflictAction: 'uniquify',
        headers: ctx.headers || undefined,
        onprogress: (p) => {
          if (p && typeof p.loaded === 'number') ctx.onProgress(p.loaded, p.total > 0 ? p.total : 0);
        },
        onload: () => finish(resolve, { saved: true, note: '已交给下载管理器' }),
        onerror: (e) => {
          const why = (e && (e.error || e.details || e.message)) || 'unknown';
          finish(reject, new Error('GM_download 失败：' + why));
        },
        ontimeout: () => finish(reject, new Error('GM_download 超时')),
      };
      try {
        const ret = GMAPI.download(details);
        if (ret && typeof ret.then === 'function') {
          ret.catch(() => {});
          handle = { abort: () => ret.then((r) => r && r.abort && r.abort(), () => {}) };
        } else if (ret && typeof ret.abort === 'function') {
          handle = ret;
        }
      } catch (e) {
        finish(reject, e);
      }
      ctx.onAbort(() => { try { handle && handle.abort && handle.abort(); } catch (_) {} finish(reject, new Error('已中止')); });
    });
  }

  async function st_gm_xhr_blob(ctx) {
    if (!GMAPI.hasXhr) throw new Error('当前管理器不支持 GM_xmlhttpRequest');
    const req = gmXhr({
      url: ctx.url,
      headers: ctx.headers || undefined,
      responseType: 'arraybuffer',
      onprogress: (e) => ctx.onProgress(e.loaded, e.total > 0 ? e.total : 0),
    });
    ctx.onAbort(() => req.abort());
    const r = await req.promise;
    if (r.status && r.status >= 400) throw new Error('HTTP ' + r.status);
    const cd = getHeader(r.responseHeaders, 'content-disposition');
    const ct = getHeader(r.responseHeaders, 'content-type') || 'application/octet-stream';
    const buf = r.response;
    if (!buf) throw new Error('响应体为空');
    const size = buf.byteLength != null ? buf.byteLength : 0;
    ctx.onMeta({ total: size, contentDisposition: cd, contentType: ct });
    ctx.onProgress(size >= 0 ? Math.max(ctx.task.loaded, size) : ctx.task.loaded, size || 0);
    saveBlobToDisk(new Blob([buf], { type: ct.split(';')[0] }), ctx.resolveName());
    return { saved: true, note: 'Blob 已保存' };
  }

  async function st_fetch_blob(ctx) {
    if (typeof fetch !== 'function') throw new Error('当前环境没有 fetch');
    const resp = await fetchAuto(ctx.url, {
      method: 'GET',
      headers: ctx.headers || undefined,
      signal: ctx.signal,
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status + ' ' + resp.statusText);
    const len = Number(resp.headers.get('content-length') || 0);
    const ct = resp.headers.get('content-type') || 'application/octet-stream';
    ctx.onMeta({ total: len, contentDisposition: resp.headers.get('content-disposition'), contentType: ct });
    const blob = await readStreamToBlob(resp, ctx);
    const out = new Blob([blob], { type: ct.split(';')[0] });
    ctx.onProgress(out.size, out.size);
    saveBlobToDisk(out, ctx.resolveName());
    return { saved: true, note: 'Blob 已保存' };
  }

  async function st_fetch_to_file(ctx) {
    if (typeof window.showSaveFilePicker !== 'function') {
      throw new Error('浏览器不支持 File System Access（需 Chromium + https/localhost）');
    }
    if (!ctx.handle) {
      // 必须在用户手势窗口内弹出；排队/延迟启动时无法拿到授权
      const pick = window.showSaveFilePicker({
        suggestedName: ctx.resolveName(),
        types: [filePickerType(ctx.resolveName())],
      });
      ctx.onAbort(() => {});
      ctx.handle = await pick;
    }
    const resp = await fetchAuto(ctx.url, {
      method: 'GET',
      headers: ctx.headers || undefined,
      signal: ctx.signal,
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status + ' ' + resp.statusText);
    const len = Number(resp.headers.get('content-length') || 0);
    ctx.onMeta({ total: len });

    const writable = await ctx.handle.createWritable();
    let loaded = 0;
    try {
      if (!resp.body || typeof resp.body.getReader !== 'function') {
        const ab = await resp.arrayBuffer();
        await writable.write(ab);
        loaded = ab.byteLength;
        ctx.onProgress(loaded, loaded);
      } else {
        const reader = resp.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          await writable.write(value);
          loaded += value.byteLength;
          ctx.onProgress(loaded, ctx.task.total);
        }
      }
      await writable.close();
    } catch (e) {
      try { await writable.abort(); } catch (_) {}
      throw e;
    }
    return { saved: true, note: '已流式写入 ' + (ctx.handle.name || '所选文件') };
  }

  function filePickerType(name) {
    const { ext } = splitName(name);
    if (!ext) return { description: '所有文件', accept: { 'application/octet-stream': [] } };
    const mime = {
      '.bin': 'application/octet-stream', '.zip': 'application/zip', '.pdf': 'application/pdf',
      '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
      '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
      '.webp': 'image/webp', '.apk': 'application/vnd.android.package-archive',
    }[ext.toLowerCase()] || 'application/octet-stream';
    return { description: ext.slice(1).toUpperCase() + ' 文件', accept: { [mime]: [ext] } };
  }

  async function st_chunked_range(ctx) {
    const headers = Object.assign({}, ctx.headers || {});
    // 1) 探测：能否 206 + 总大小
    let total = ctx.task.total || 0;
    let acceptRanges = false;
    const useXhr = GMAPI.hasXhr;
    try {
      if (useXhr) {
        const probe = gmXhr({ url: ctx.url, headers: Object.assign({}, headers, { Range: 'bytes=0-0' }), responseType: 'arraybuffer' });
        ctx.onAbort(() => probe.abort());
        const r = await probe.promise;
        const cr = getHeader(r.responseHeaders, 'content-range');
        acceptRanges = r.status === 206 && !!cr;
        if (cr) {
          const m = /\/(\d+)\s*$/.exec(cr);
          if (m) total = Number(m[1]);
        }
        if (!total) {
          const cl = getHeader(r.responseHeaders, 'content-length');
          if (r.status === 200 && cl) total = Number(cl);
        }
      } else {
        const r = await fetchAuto(ctx.url, { headers: Object.assign({}, headers, { Range: 'bytes=0-0' }) });
        const cr = r.headers.get('content-range');
        acceptRanges = r.status === 206 && !!cr;
        if (cr) {
          const m = /\/(\d+)\s*$/.exec(cr);
          if (m) total = Number(m[1]);
        } else if (!total) {
          total = Number(r.headers.get('content-length') || 0);
        }
        try { await r.body && r.body.cancel && r.body.cancel(); } catch (_) {}
      }
    } catch (e) {
      throw new Error('Range 探测失败：' + e.message);
    }
    if (!acceptRanges) throw new Error('服务器不支持 Range（无 206），请换方案');
    if (!total || total <= 0) throw new Error('无法确定文件大小');
    ctx.onMeta({ total });
    if (total < 256 * KB) throw new Error('文件太小，分片无意义，请换方案');

    const n = Math.max(1, Math.min(8, ctx.concurrency || 4));
    const chunkSize = Math.ceil(total / n);
    const parts = new Array(n);
    const loadedPer = new Array(n).fill(0);
    const sum = () => loadedPer.reduce((a, b) => a + b, 0);

    const jobs = [];
    for (let i = 0; i < n; i++) {
      const start = i * chunkSize;
      const end = Math.min(total - 1, start + chunkSize - 1);
      if (start > end) continue;
      const h = Object.assign({}, headers, { Range: 'bytes=' + start + '-' + end });
      const onProg = (ev) => {
        loadedPer[i] = Math.min(chunkSize, ev.loaded || 0);
        ctx.onProgress(Math.min(total, sum()), total);
      };
      if (useXhr) {
        const req = gmXhr({ url: ctx.url, headers: h, responseType: 'arraybuffer', onprogress: onProg });
        ctx.onAbort(() => req.abort());
        jobs.push(
          req.promise.then((r) => {
            if (r.status !== 206 && r.status !== 200) throw new Error('分片 ' + i + ' HTTP ' + r.status);
            parts[i] = new Uint8Array(r.response);
            loadedPer[i] = parts[i].byteLength;
            ctx.onProgress(Math.min(total, sum()), total);
          })
        );
      } else {
        jobs.push(
          (async () => {
            const r = await fetchAuto(ctx.url, { headers: h, signal: ctx.signal });
            if (!r.ok && r.status !== 206) throw new Error('分片 ' + i + ' HTTP ' + r.status);
            const buf = new Uint8Array(await r.arrayBuffer());
            parts[i] = buf;
            loadedPer[i] = buf.byteLength;
            ctx.onProgress(Math.min(total, sum()), total);
          })()
        );
      }
    }
    await Promise.all(jobs);
    const blob = new Blob(parts.filter(Boolean));
    ctx.onProgress(blob.size, Math.max(blob.size, total));
    saveBlobToDisk(blob, ctx.resolveName());
    return { saved: true, note: n + ' 路分片合并完成' };
  }

  async function st_native(ctx) {
    if (!('download' in document.createElement('a'))) throw new Error('浏览器不支持 a[download]');
    saveTextFallback(ctx.url, ctx.resolveName());
    // 给浏览器 1.2s 交接时间，然后按"未知进度"结束
    await new Promise((r) => setTimeout(r, 1200));
    return { saved: true, note: '已交给浏览器下载管理器（无进度回调）' };
  }

  const RUNNERS = {
    gm_download: st_gm_download,
    gm_xhr_blob: st_gm_xhr_blob,
    fetch_blob: st_fetch_blob,
    fetch_to_file: st_fetch_to_file,
    chunked_range: st_chunked_range,
    native: st_native,
  };


  // ---------------------------------------------------------------------------
  // 6.5 页面下载钩子（monkey patch）
  //   挂载点：a.click() / window.open() / form.submit()·requestSubmit()（GET）/
  //          URL.createObjectURL·revokeObjectURL（记 Blob）/ fetch·XHR（仅记录）
  //   需在页面世界生效（Tampermonkey 或管理器注入模式=page）；隔离世界下自动降级成 DOM 点击接管。
  //   不拦 location.href / iframe.src / showSaveFilePicker：前两者是原生导航行为，补丁会破坏路由或报错。
  // ---------------------------------------------------------------------------
  const FILE_EXT = /\.(7z|zip|rar|tar|gz|tgz|bz2|xz|zst|exe|msi|msix|dmg|pkg|deb|rpm|apk|apks|aab|ipa|iso|img|bin|elf|pdf|epub|mobi|azw3?|djvu|docx?|xlsx?|pptx?|odt|ods|odp|csv|tsv|txt|md|json|xml|ya?ml|toml|ini|sql|db|mp4|mkv|avi|mov|wmv|flv|webm|m4v|mpe?g|ts|m3u8|mp3|flac|wav|m4a|aac|ogg|opus|wma|ape|jpg|jpeg|png|gif|webp|avif|bmp|tiff?|ico|psd|ai|sketch|fig|svg|ttf|otf|woff2?|torrent|jar|war|crx|xpi|vsix|whl|nupkg|pcap|dll|so|dylib)$/i;

  /** 地址像不像"下载"：download 属性 / blob:、data: / http(s) 路径以文件扩展名结尾 */
  function looksLikeDownload(url, hasDownload) {
    if (!url) return false;
    if (hasDownload) return true;
    let u;
    try { u = new URL(url, location.href); } catch (_) { return false; }
    if (u.protocol === 'blob:' || u.protocol === 'data:') return true;
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return FILE_EXT.test(u.pathname);
  }

  const HOOKS = (function () {
    const pageWin = (() => {
      try { return (typeof unsafeWindow !== 'undefined' && unsafeWindow) || window; } catch (_) { return window; }
    })();
    const state = {
      installed: false,
      world: pageWin === window ? 'window' : 'unsafeWindow',
      counts: { aClick: 0, windowOpen: 0, form: 0, blob: 0, blobSave: 0, fetch: 0, xhr: 0 },
      recent: [],
      blobs: new Map(),
      suppress: 0,
    };

    function rememberBlob(url, blob) {
      try {
        state.blobs.set(url, blob);
        while (state.blobs.size > 32) state.blobs.delete(state.blobs.keys().next().value);
      } catch (_) {}
    }
    function takeBlob(url) { try { return state.blobs.get(url) || null; } catch (_) { return null; } }

    function record(method, url) {
      try {
        const abs = new URL(String(url), location.href).href;
        if (/^(data|blob|about|javascript|chrome|moz-extension|chrome-extension):/i.test(abs)) return;
        state.recent.push({ t: Date.now(), method: String(method || 'GET').toUpperCase(), url: abs });
        if (state.recent.length > 100) state.recent.splice(0, state.recent.length - 100);
      } catch (_) {}
    }

    function fetchUrl(input) {
      try {
        if (typeof input === 'string') return input;
        if (input && typeof input.url === 'string') return input.url;
        return String(input == null ? '' : input);
      } catch (_) { return ''; }
    }

    function install() {
      if (state.installed) return;
      state.installed = true;
      const P = pageWin;

      // (1) a.click() —— 覆盖所有"动态建 a 再 click"的下载（含 blob:/data:）
      try {
        const proto = P.HTMLAnchorElement && P.HTMLAnchorElement.prototype;
        if (proto && typeof proto.click === 'function') {
          const orig = proto.click;
          proto.click = function () {
            if (state.suppress === 0 && settings.hooks && !(this.dataset && this.dataset[OWN_ATTR])) {
              try {
                const href = this.href || this.getAttribute('href') || '';
                const hasDownload = this.hasAttribute('download');
                if (href && looksLikeDownload(href, hasDownload)) {
                  const dn = this.getAttribute('download');
                  if (hookDownload({ url: href, name: dn || undefined, blob: takeBlob(href), via: 'a.click' })) {
                    state.counts.aClick++;
                    return;
                  }
                }
              } catch (_) {}
            }
            return orig.apply(this, arguments);
          };
        }
      } catch (_) {}

      // (2) window.open(url) —— 跨域下载最常见入口；接管时返回 null
      try {
        if (typeof P.open === 'function') {
          const origOpen = P.open;
          P.open = function (url) {
            if (state.suppress === 0 && settings.hooks && url) {
              try {
                const abs = new URL(String(url), P.document.baseURI).href;
                if (looksLikeDownload(abs, false)) {
                  if (hookDownload({ url: abs, blob: takeBlob(abs), via: 'window.open' })) {
                    state.counts.windowOpen++;
                    return null;
                  }
                }
              } catch (_) {}
            }
            return origOpen.apply(P, arguments);
          };
        }
      } catch (_) {}

      // (3) form.submit() / requestSubmit()：GET 表单拼成 URL 接管；POST 表单放行（不重放 body）
      const formUrl = (form, submitter) => {
        try {
          const method = String(form.getAttribute('method') || 'get').toUpperCase();
          if (method !== 'GET') return null;
          const action = form.getAttribute('action') || P.location.href;
          const u = new URL(action, P.document.baseURI);
          const fd = new FormData(form);
          if (submitter && submitter.name) fd.append(submitter.name, submitter.value || '');
          for (const kv of fd) if (typeof kv[1] === 'string') u.searchParams.append(kv[0], kv[1]);
          return u.href;
        } catch (_) { return null; }
      };
      const patchSubmit = (name, hasSubmitter) => {
        const proto = P.HTMLFormElement && P.HTMLFormElement.prototype;
        if (!proto || typeof proto[name] !== 'function') return;
        const orig = proto[name];
        proto[name] = function (submitter) {
          if (state.suppress === 0 && settings.hooks) {
            const u = formUrl(this, hasSubmitter ? submitter : null);
            if (u && looksLikeDownload(u, false) && hookDownload({ url: u, via: 'form.' + name })) {
              state.counts.form++;
              return;
            }
          }
          return orig.apply(this, arguments);
        };
      };
      patchSubmit('submit', false);
      patchSubmit('requestSubmit', true);

      // (4) URL.createObjectURL / revokeObjectURL：记住 blob URL → Blob（改名/直存用）
      try {
        if (P.URL && typeof P.URL.createObjectURL === 'function') {
          const oc = P.URL.createObjectURL;
          P.URL.createObjectURL = function (obj) {
            const url = oc.call(P.URL, obj);
            try {
              if (obj && typeof obj.size === 'number' && typeof obj.type === 'string' && typeof obj.slice === 'function') {
                rememberBlob(url, obj);
                state.counts.blob++;
              }
            } catch (_) {}
            return url;
          };
          const orv = P.URL.revokeObjectURL;
          if (typeof orv === 'function') {
            P.URL.revokeObjectURL = function (url) {
              try { state.blobs.delete(url); } catch (_) {}
              return orv.call(P.URL, url);
            };
          }
        }
      } catch (_) {}

      // (5) fetch / XHR：只记录地址（不碰响应，避免破坏页面；面板「找本页下载」或 __MSDL__.hooks.status() 可查）
      try {
        if (typeof P.fetch === 'function') {
          const of = P.fetch;
          P.fetch = function (input, init) {
            try { record((init && init.method) || (input && input.method) || 'GET', fetchUrl(input)); state.counts.fetch++; } catch (_) {}
            return of.apply(P, arguments);
          };
        }
      } catch (_) {}
      try {
        const xp = P.XMLHttpRequest && P.XMLHttpRequest.prototype;
        if (xp && typeof xp.open === 'function') {
          const xo = xp.open;
          xp.open = function (method, url) {
            try { record(method, url); state.counts.xhr++; } catch (_) {}
            return xo.apply(this, arguments);
          };
        }
      } catch (_) {}
    }

    return { pageWin, state, install, rememberBlob, takeBlob, record };
  })();

  /** 钩子内部动作（自己落盘/设置等）临时绕过 patch，避免自己拦自己 */
  function withHooksSuppressed(fn) {
    HOOKS.state.suppress++;
    try { return fn(); } finally { HOOKS.state.suppress--; }
  }

  /** 页面钩子汇总：返回 true = 已接管，调用方应吞掉原动作；失败返回 false 放行，绝不吞下载 */
  function hookDownload(info) {
    if (!settings.hooks) return false;
    try {
      const url = info.url || '';
      const blob = info.blob || null;
      let strategy = settings.strategy;
      if (!blob && /^blob:/i.test(url) && strategy !== 'fetch_blob') {
        // 没记到 Blob 的 blob: URL：只有 fetch 能读（GM_download / GM_xhr 都不支持 blob:）
        strategy = 'fetch_blob';
      }
      const t = createTask({ url, name: info.name, blob, via: info.via, strategy });
      if (blob) HOOKS.state.counts.blobSave++;
      // 钩子由页面脚本触发，通常无用户手势
      startTask(t, false);
      toast('已接管下载：' + (t.name || '') + '（' + info.via + '）');
      return true;
    } catch (_) {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // 7. 任务模型
  // ---------------------------------------------------------------------------
  let taskSeq = 0;
  const tasks = [];
  const settings = {
    strategy: 'gm_download',
    template: '{name}{ext}',
    concurrency: 4,
    takeoverClick: true, // 普通左键点下载类链接直接接管（无需 Alt）
    takeoverMedia: false, // img/video/audio 上直接点也接管
    hooks: true, // 页面下载函数钩子（a.click / window.open / form / blob）
    autoFallback: true,
    headers: '',
    theme: 'auto', // auto | light | dark
    stallMs: STALL_MS,
  };

  function createTask(opts) {
    const url = String(opts.url || '').trim();
    const blob = opts.blob || null;
    if (!url && !blob) throw new Error('缺少 URL');
    const strategy = STRATEGIES[opts.strategy] ? opts.strategy : settings.strategy;
    // 原名优先级：显式传入（download 属性 / alt）> Content-Disposition > URL 末段
    // 注意：名字最终一律走模板（{name}{ext}.zip 之类才不会被 download 属性顶掉）；
    // 想完全自己定名，就在任务卡片里改文件名（customName 会绕过模板）。
    const orig = sanitizeName(
      opts.name || parseContentDisposition(opts.contentDisposition) || (url ? basenameFromUrl(url) : 'download'),
      'download'
    );
    const name = applyTemplate(opts.template != null ? opts.template : settings.template, {
      url, orig, strategy, index: opts.index, totalItems: opts.totalItems,
    });
    const t = {
      id: ++taskSeq,
      url,
      blob,
      via: opts.via || '',
      strategy,
      template: opts.template != null ? opts.template : settings.template,
      origName: orig,
      name,
      startName: name,
      status: 'queued',
      loaded: 0,
      total: opts.total || 0,
      speed: 0,
      eta: null,
      error: null,
      note: '',
      createdAt: Date.now(),
      startedAt: 0,
      endedAt: 0,
      _lastB: 0,
      _lastT: 0,
      _aborts: [],
      _ctrl: typeof AbortController === 'function' ? new AbortController() : null,
      handle: null,
    };
    t.done = new Promise((resolve) => { t._resolve = resolve; });
    tasks.push(t);
    renderTasks();
    return t;
  }

  function taskView(t) {
    return {
      id: t.id, url: t.url, name: t.name, strategy: t.strategy, status: t.status, via: t.via || '',
      loaded: t.loaded, total: t.total, speed: Math.round(t.speed || 0),
      eta: t.eta == null ? null : Math.round(t.eta), error: t.error, note: t.note,
      percent: pct(t.loaded, t.total),
    };
  }

  /** 看门狗：长时间零进度 → 中止该任务（让 catch 走"超时→回退/失败"分支） */
  function stallTask(t) {
    try { if (ui) ui.summary.dataset.stall = String((+ui.summary.dataset.stall || 0) + 1); } catch (_) {}
    if (t._stalled) return;
    t._stalled = true;
    try { t._ctrl && t._ctrl.abort(); } catch (_) {}
    for (const fn of t._aborts) { try { fn(); } catch (_) {} }
    t._aborts = [];
  }

  function queue() {
    const running = tasks.filter((t) => t.status === 'running').length;
    const limit = 3;
    if (running >= limit) return;
    for (const t of tasks) {
      if (t.status === 'queued') {
        startTask(t, false);
        return;
      }
    }
  }

  async function startTask(t, inGesture) {
    if (t.status === 'running') return;
    const strategy = t.strategy;
    const runner = RUNNERS[strategy];
    const finishQueued = (r) => {
      t.status = t.status === 'aborted' ? 'aborted' : 'error';
      t._resolve(r);
    };
    if (!runner) {
      fail(t, '未知下载方案：' + strategy);
      return finishQueued({ ok: false, error: t.error, task: taskView(t) });
    }
    if (!strategyAvailable(strategy)) {
      fail(t, STRATEGIES[strategy].label + ' 在当前浏览器/管理器不可用');
      return finishQueued({ ok: false, error: t.error, task: taskView(t) });
    }
    if (STRATEGIES[strategy].needsGesture && !inGesture) {
      fail(t, STRATEGIES[strategy].label + ' 需要用户手势窗口内立即启动（请在页面里直接点「添加并下载」，不要排队或脚本触发）');
      return finishQueued({ ok: false, error: t.error, task: taskView(t) });
    }

    t.status = 'running';
    t.error = null;
    t.note = '';
    t.loaded = 0;
    t.total = t.total || 0;
    t.speed = 0;
    t.eta = null;
    t.startedAt = Date.now();
    t.endedAt = 0;
    t._lastB = 0;
    t._lastT = performance.now();
    t._lastEventAt = Date.now();
    t._lastGrowAt = Date.now();
    t._stalled = false;
    t._aborts = [];
    t._ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    // GM_download / 原生下载一发起就把名字交给浏览器了，所以每次启动都取"当前"名字
    // （任务卡片里改过名、失败后点重试，都要用最新的名字）
    t.startName = sanitizeName(t.name, 'download');
    renderTasks();

    const ctx = {
      url: t.url,
      headers: parseHeaders(settings.headers),
      task: t,
      strategy,
      concurrency: Number(settings.concurrency) || 4,
      startName: t.startName,
      signal: t._ctrl ? t._ctrl.signal : undefined,
      handle: t.handle,
      onAbort(fn) { t._aborts.push(fn); },
      onProgress(loaded, total) {
        t._lastEventAt = Date.now();
        if (typeof loaded === 'number' && loaded >= 0) {
          if (loaded > t.loaded) t._lastGrowAt = Date.now();
          t.loaded = loaded;
        }
        if (total && total > 0) t.total = total;
        // GM_download 的 loaded 可能超过 total（重定向/压缩），保持百分比封顶
        if (t.total && t.loaded > t.total * 1.0001 && strategy !== 'gm_download') t.loaded = Math.min(t.loaded, t.total);
        schedulePaint(t);
      },
      onMeta(meta) {
        if (!meta) return;
        t._lastEventAt = Date.now();
        if (meta.total && meta.total > 0) t.total = meta.total;
        if (meta.contentDisposition && !t._userNamed) {
          const cdName = parseContentDisposition(meta.contentDisposition);
          if (cdName) {
            // 用户没手动改过名字时，采用服务器给的文件名
            t.origName = cdName;
            if (!t.customName) t.name = applyTemplate(t.template, { url: t.url, orig: cdName, strategy, index: t.id, totalItems: tasks.length });
            t.startName = t.name;
          }
        }
        renderTasks();
      },
      resolveName() {
        return sanitizeName(t.name, 'download');
      },
    };

    try {
      let res;
      if (t.blob) {
        // 钩子从 URL.createObjectURL 拿到的 Blob：不联网，直接按当前文件名（含改名）落盘。
        // 注意：页面世界（unsafeWindow）里的 Blob 在沙盒世界直接 createObjectURL 可能得到无效 URL，
        // 所以先 arrayBuffer() 复制到本世界再存（Blob 本身就是内存/临时文件，代价可控）。
        let blob = t.blob;
        t.total = blob.size || 0;
        try {
          if (typeof blob.arrayBuffer === 'function') {
            const ab = await blob.arrayBuffer();
            blob = new Blob([ab], { type: blob.type || 'application/octet-stream' });
            t.total = ab.byteLength;
          }
        } catch (_) {}
        t.loaded = t.total;
        t._lastB = t.loaded;
        t._lastT = performance.now();
        schedulePaint(t);
        await new Promise((r) => setTimeout(r, 0));
        saveBlobToDisk(blob, ctx.resolveName());
        res = { saved: true, note: '已保存页面里的 Blob' };
      } else {
        res = await runner(ctx);
      }
      if (!res || !res.saved) throw new Error('下载未完成');
      t.status = 'done';
      t.note = (res.note || '') + (t.via ? ' · 来自 ' + t.via : '');
      // 自动回退成功 → 把能用的方案设为默认（同步下拉框 + GM_setValue 持久化）
      if (t._autoFrom && t._autoFrom !== t.strategy) {
        settings.strategy = t.strategy;
        kvSet('strategy', t.strategy);
        if (ui) ui.strategySelect.value = t.strategy;
        t.note += '（已设为默认方案）';
      }
      t._autoFrom = '';
      t.endedAt = Date.now();
      if (!t.total) t.total = t.loaded;
      t.loaded = Math.max(t.loaded, t.total || 0);
      t.speed = 0;
      t.eta = 0;
      notify(t, true);
      paintTask(t);
      queue();
      t._resolve({ ok: true, task: taskView(t) });
    } catch (e) {
      const msg = (e && e.message) || String(e);
      if (t._stalled) {
        const sm = Math.max(0.2, (Number(settings.stallMs) || STALL_MS) / 1000) + ' 秒无任何进度/回调，已中止' + (settings.autoFallback ? '并换方案' : '');
        if (settings.autoFallback && tryFallback(t, sm)) {
          // 已切换
        } else {
          t._stalled = false;
          fail(t, sm);
          t._resolve({ ok: false, error: sm, task: taskView(t) });
          queue();
        }
      } else if (/已中止|aborted|AbortError/.test(msg)) {
        t.status = 'aborted';
        t.error = '已中止';
        t._resolve({ ok: false, aborted: true, error: t.error });
        paintTask(t);
        queue();
      } else if (settings.autoFallback && tryFallback(t, msg)) {
        // tryFallback 已经接替后续流程
      } else {
        fail(t, msg);
        t._resolve({ ok: false, error: msg, task: taskView(t) });
        queue();
      }
    }
  }

  function fail(t, msg) {
    t.status = 'error';
    t.error = msg;
    t.endedAt = Date.now();
    t.speed = 0;
    renderTasks();
    notify(t, false);
  }

  /** 失败后按回退链换方案重试（最多 2 跳；跳过依赖用户手势的方案） */
  function tryFallback(t, msg) {
    t._fallbacks = t._fallbacks || 0;
    if (t._fallbacks >= 2) return false;
    const chain = FALLBACK_CHAIN[t.strategy] || [];
    const next = chain.find((s) => strategyAvailable(s) && s !== t.strategy && !STRATEGIES[s].needsGesture);
    if (!next) return false;
    t._fallbacks++;
    t.status = 'queued';
    t.error = null;
    if (!t._autoFrom) t._autoFrom = t.strategy; // 记住原始方案：成功后把能用的方案设为默认
    t.note = STRATEGIES[t.strategy].short + ' 失败（' + msg + '），换 ' + STRATEGIES[next].short + ' 再试';
    t.strategy = next;
    setTimeout(() => startTask(t, false), 0);
    renderTasks();
    return true;
  }

  function abortTask(t) {
    if (t.status !== 'running' && t.status !== 'queued') return;
    const isQueued = t.status === 'queued';
    t.status = 'aborted';
    t.error = '已中止';
    if (isQueued) {
      paintTask(t);
      t._resolve({ ok: false, aborted: true, error: '已中止', task: taskView(t) });
      return;
    }
    try { t._ctrl && t._ctrl.abort(); } catch (_) {}
    for (const fn of t._aborts) { try { fn(); } catch (_) {} }
    t._aborts = [];
    paintTask(t);
    t._resolve({ ok: false, aborted: true, error: '已中止', task: taskView(t) });
    queue();
  }

  function parseHeaders(raw) {
    const out = {};
    if (!raw) return undefined;
    for (const line of String(raw).split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i > 0) {
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim();
        if (k) out[k] = v;
      }
    }
    return Object.keys(out).length ? out : undefined;
  }

  function notify(t, ok) {
    if (!GMAPI.notification) return;
    try {
      GMAPI.notification({
        title: ok ? '下载完成' : '下载失败',
        text: t.name + (ok ? (t.total ? ' · ' + fmtBytes(t.total) : '') : ' · ' + (t.error || '')),
        timeout: 4000,
      });
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // 8. 进度节流绘制
  // ---------------------------------------------------------------------------
  let paintScheduled = false;
  const pendingPaint = new Set();
  function schedulePaint(t) {
    pendingPaint.add(t);
    if (paintScheduled) return;
    paintScheduled = true;
    const flush = () => {
      paintScheduled = false;
      for (const task of pendingPaint) paintTask(task);
      pendingPaint.clear();
      updateSummary();
    };
    // 后台标签页 rAF 会停；有的管理器沙箱里顶层 setInterval 也不跑 → 统一用可自续的 setTimeout
    if (document.hidden || typeof window.requestAnimationFrame !== 'function') setTimeout(flush, 60);
    else window.requestAnimationFrame(flush);
  }

  // 速度 / ETA 采样 + 看门狗（与绘制解耦，避免事件稀疏时数字抖动）
  // 注意：用自续 setTimeout 而非顶层 setInterval —— 实测 Tampermonkey MV3 沙箱里
  // 脚本顶层注册的 setInterval 回调不触发（setTimeout 正常）。
  let tickerStarted = false;
  function startTicker() {
    if (tickerStarted) return;
    tickerStarted = true;
    const loop = () => {
      try { tickOnce(); } catch (_) {}
      setTimeout(loop, 400);
    };
    setTimeout(loop, 300);
  }

  function tickOnce() {
    const now = performance.now();
    let dirty = false;
    for (const t of tasks) {
      if (t.status !== 'running') continue;
      // 看门狗：以"字节真的在涨"为准（有的管理器会反复发 loaded=0 的进度事件）
      const stallMs = Math.max(200, Number(settings.stallMs) || STALL_MS);
      const noGrowMs = Date.now() - (t._lastGrowAt || t.startedAt);
      if ((t.loaded === 0 && noGrowMs > stallMs) || noGrowMs > stallMs * 3) {
        stallTask(t);
        continue;
      }
      const dt = (now - t._lastT) / 1000;
      if (dt < 0.4) continue;
      const inst = Math.max(0, (t.loaded - t._lastB) / dt);
      t.speed = t.speed ? t.speed * 0.65 + inst * 0.35 : inst;
      t._lastB = t.loaded;
      t._lastT = now;
      t.eta = t.total > 0 && t.speed > 512 ? Math.max(0, (t.total - t.loaded) / t.speed) : null;
      dirty = true;
      paintTask(t);
    }
    if (dirty) updateSummary();
  }

  // ---------------------------------------------------------------------------
  // 9. UI（Shadow DOM，避免站点 CSS 污染；样式用 adoptedStyleSheets 绕开部分 CSP）
  // ---------------------------------------------------------------------------
  let ui = null;

  const CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; }

  /* ---- 主题变量（浅色为默认，深色由 .root[data-theme=dark] 覆盖） ---- */
  .root {
    color-scheme: light;
    --bg: #ffffff;
    --fg: #1f2329;
    --card: #fafbfc;
    --border: rgba(128, 128, 128, .2);
    --border-strong: rgba(128, 128, 128, .35);
    --input-bg: #ffffff;
    --input-border: #d5d8dd;
    --muted: #6b7280;
    --muted-2: #9aa1ad;
    --btn-bg: #f2f4f7;
    --btn-bg-hover: #e8ebf0;
    --accent: #1f6ae6;
    --accent-hover: #1b5ed1;
    --accent-fg: #ffffff;
    --link: #1b56d6;
    --tag-bg: #e8efff;
    --tag-fg: #1b56d6;
    --ok-bg: #e3f8ec;
    --ok-fg: #0f7a35;
    --err-bg: #ffecec;
    --err-fg: #c62828;
    --idle-bg: #f1f2f4;
    --bar: rgba(128, 128, 128, .22);
    --bar-fill: linear-gradient(90deg, #2b7cff, #4d9bff);
    --bar-err: #ff7875;
    --panel-shadow: 0 18px 48px rgba(0, 0, 0, .28), 0 0 0 1px rgba(0, 0, 0, .06);
    --launcher-shadow: 0 6px 18px rgba(0, 0, 0, .28);
    --toast-bg: #1f2329;
    --toast-fg: #ffffff;
  }
  .root[data-theme='dark'] {
    color-scheme: dark;
    --bg: #1e2127;
    --fg: #e6e8eb;
    --card: #262a31;
    --border: rgba(255, 255, 255, .1);
    --border-strong: rgba(255, 255, 255, .18);
    --input-bg: #171a1f;
    --input-border: #363c46;
    --muted: #9aa1ad;
    --muted-2: #7b828e;
    --btn-bg: #32373f;
    --btn-bg-hover: #3c424b;
    --accent: #4d9bff;
    --accent-hover: #6bb0ff;
    --accent-fg: #0d1117;
    --link: #82b9ff;
    --tag-bg: #1d3357;
    --tag-fg: #9dc6ff;
    --ok-bg: #14351f;
    --ok-fg: #6ee7a0;
    --err-bg: #3d1a1a;
    --err-fg: #ff9d9d;
    --idle-bg: #2b2f36;
    --bar: rgba(255, 255, 255, .14);
    --bar-fill: linear-gradient(90deg, #2b7cff, #6bb0ff);
    --bar-err: #ff7875;
    --panel-shadow: 0 18px 48px rgba(0, 0, 0, .62), 0 0 0 1px rgba(255, 255, 255, .08);
    --launcher-shadow: 0 6px 18px rgba(0, 0, 0, .5);
    --toast-bg: #3c424b;
    --toast-fg: #ffffff;
  }

  .launcher {
    position: fixed; right: 18px; bottom: 18px; z-index: 2147483001;
    width: 44px; height: 44px; border-radius: 50%; border: none; cursor: pointer;
    background: linear-gradient(145deg, #2b7cff, #1b56d6); color: #fff; font-size: 20px;
    box-shadow: var(--launcher-shadow); display: flex; align-items: center; justify-content: center;
    font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", sans-serif;
    transition: transform .15s ease, box-shadow .15s ease;
  }
  .launcher:hover { transform: translateY(-2px) scale(1.05); }
  .launcher .badge {
    position: absolute; top: -4px; right: -4px; min-width: 18px; height: 18px; padding: 0 4px;
    border-radius: 9px; background: #ff4d4f; color: #fff; font-size: 11px; line-height: 18px;
    font-weight: 600; display: none;
  }
  .launcher.has-active .badge { display: block; }
  .panel {
    position: fixed; right: 18px; bottom: 74px; z-index: 2147483000;
    width: 480px; max-width: calc(100vw - 36px); max-height: min(78vh, 720px);
    display: none; flex-direction: column; overflow: hidden;
    background: var(--bg); color: var(--fg); border-radius: 14px;
    box-shadow: var(--panel-shadow);
    font: 13px/1.5 system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  .panel.open { display: flex; }
  .head { display: flex; align-items: center; gap: 8px; padding: 12px 14px 10px; border-bottom: 1px solid var(--border); }
  .head h1 { font-size: 14px; font-weight: 650; margin: 0; flex: 1; color: var(--fg); }
  .head .ver { font-size: 11px; opacity: .55; font-weight: 400; }
  .body { padding: 12px 14px; overflow: auto; display: flex; flex-direction: column; gap: 10px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  label.field { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--muted); }
  .input, .textarea, .select {
    width: 100%; border: 1px solid var(--input-border); border-radius: 8px; padding: 6px 8px;
    font: inherit; font-size: 12px; background: var(--input-bg); color: var(--fg); outline: none;
  }
  .select option { background: var(--input-bg); color: var(--fg); }
  .input::placeholder, .textarea::placeholder { color: var(--muted-2); }
  .input:focus, .textarea:focus, .select:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(43, 124, 255, .18); }
  .textarea { min-height: 54px; resize: vertical; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 11.5px; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .btn {
    border: 1px solid transparent; background: var(--btn-bg); color: var(--fg); border-radius: 8px;
    padding: 5px 10px; font: inherit; font-size: 12px; cursor: pointer; white-space: nowrap;
  }
  .btn:hover { background: var(--btn-bg-hover); }
  .btn.primary { background: var(--accent); color: var(--accent-fg); }
  .btn.primary:hover { background: var(--accent-hover); }
  .btn.ghost { background: transparent; border-color: var(--border-strong); color: var(--fg); }
  .btn.ghost:hover { background: var(--btn-bg); }
  .btn.tiny { padding: 2px 7px; font-size: 11px; }
  .btn:disabled { opacity: .45; cursor: not-allowed; }
  .hint { font-size: 11px; color: var(--muted); }
  .tasks { display: flex; flex-direction: column; gap: 8px; }
  .empty { padding: 18px 8px; text-align: center; color: var(--muted-2); font-size: 12px; }
  .row-task { border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; background: var(--card); color: var(--fg); }
  .task-top { display: flex; gap: 6px; align-items: center; }
  .task-name { flex: 1; min-width: 0; }
  .task-name .input { padding: 4px 6px; font-size: 12px; }
  .tag { font-size: 10px; padding: 1px 6px; border-radius: 999px; background: var(--tag-bg); color: var(--tag-fg); white-space: nowrap; }
  .tag.done { background: var(--ok-bg); color: var(--ok-fg); }
  .tag.error { background: var(--err-bg); color: var(--err-fg); }
  .tag.aborted, .tag.queued { background: var(--idle-bg); color: var(--muted); }
  .tag.running { background: var(--tag-bg); color: var(--tag-fg); }
  .bar { height: 6px; border-radius: 4px; background: var(--bar); overflow: hidden; margin: 7px 0 5px; position: relative; }
  .bar > i { display: block; height: 100%; width: 0%; background: var(--bar-fill); transition: width .18s linear; }
  .bar.indet > i { width: 35% !important; animation: indet 1.1s ease-in-out infinite; }
  @keyframes indet { 0% { margin-left: -35%; } 100% { margin-left: 100%; } }
  .bar.err > i { background: var(--bar-err); }
  .stat { display: flex; gap: 10px; align-items: baseline; font-variant-numeric: tabular-nums; font-size: 11.5px; flex-wrap: wrap; }
  .stat b { font-weight: 650; font-size: 12.5px; }
  .stat .sep { opacity: .35; }
  .mono { font-family: ui-monospace, Menlo, Consolas, monospace; }
  .task-actions { display: flex; gap: 4px; margin-top: 6px; flex-wrap: wrap; }
  .msg { font-size: 11px; margin-top: 5px; color: var(--err-fg); word-break: break-word; }
  .msg.ok { color: var(--ok-fg); }
  details.help { border-top: 1px dashed var(--border-strong); padding-top: 8px; }
  details.help summary { cursor: pointer; font-size: 12px; color: var(--link); }
  details.help .desc { font-size: 11.5px; color: var(--muted); margin: 6px 0 0; }
  details.help .item { margin: 8px 0 0; padding-left: 8px; border-left: 2px solid var(--border-strong); }
  details.help .item h4 { margin: 0 0 2px; font-size: 11.5px; color: var(--fg); }
  details.help .item p { margin: 2px 0; }
  .bad { color: var(--err-fg); }
  .good { color: var(--ok-fg); }
  .foot { display: flex; gap: 8px; align-items: center; padding: 8px 14px; border-top: 1px solid var(--border); }
  .foot .summary { flex: 1; font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .dragover { outline: 2px dashed var(--accent); outline-offset: -6px; }
  .toast {
    position: fixed; right: 18px; bottom: 130px; z-index: 2147483002;
    background: var(--toast-bg); color: var(--toast-fg); padding: 8px 12px; border-radius: 8px;
    font: 12px system-ui, -apple-system, "PingFang SC", sans-serif;
    box-shadow: 0 8px 24px rgba(0, 0, 0, .35); opacity: .97; max-width: 380px;
  }
  `;

  function el(tag, props, children) {
    const n = document.createElement(tag);
    if (props) {
      for (const k in props) {
        const v = props[k];
        if (k === 'class') n.className = v;
        else if (k === 'style') n.style.cssText = v;
        else if (k === 'text') n.textContent = v;
        else if (k === 'html') n.innerHTML = v;
        else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2).toLowerCase(), v);
        else if (v != null) n.setAttribute(k, v);
      }
    }
    if (children) for (const c of [].concat(children)) { if (c) n.appendChild(c); }
    return n;
  }

  function buildUI() {
    const host = document.createElement('div');
    host.id = 'msdl-host';
    host.style.cssText = 'all: initial;';
    (document.documentElement || document.body).appendChild(host);
    const root = host.attachShadow({ mode: 'open' });

    // 优先 constructable stylesheet：不受 style-src CSP 限制
    let styled = false;
    try {
      if ('adoptedStyleSheets' in root && typeof CSSStyleSheet === 'function') {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(CSS);
        root.adoptedStyleSheets = [sheet];
        styled = true;
      }
    } catch (_) {}
    if (!styled) root.appendChild(el('style', { text: CSS }));

    const launcher = el('button', { class: 'launcher', title: '多方案下载器', text: '⤓' }, [
      el('span', { class: 'badge', text: '0' }),
    ]);
    const badge = launcher.querySelector('.badge');

    const strategySelect = el('select', { class: 'select', title: '下载方案' });
    for (const k of Object.keys(STRATEGIES)) {
      const s = STRATEGIES[k];
      const opt = el('option', { value: k, text: s.label });
      if (!strategyAvailable(k)) {
        opt.disabled = true;
        opt.textContent = s.label + '（不可用）';
      }
      strategySelect.appendChild(opt);
    }
    const tplInput = el('input', { class: 'input mono', type: 'text', placeholder: '{name}{ext}' });
    const concurrencySelect = el('select', { class: 'select' });
    for (const n of [1, 2, 3, 4, 6, 8]) concurrencySelect.appendChild(el('option', { value: String(n), text: n + ' 路' }));
    const headerInput = el('input', { class: 'input mono', type: 'text', placeholder: 'X-Token: abc（可选，每行一个）' });
    const urlArea = el('textarea', { class: 'textarea', placeholder: '粘贴下载地址，一行一个；也可以把链接拖到面板上' });
    const takeoverBox = el('input', { type: 'checkbox' });
    const mediaBox = el('input', { type: 'checkbox' });
    const hooksBox = el('input', { type: 'checkbox' });
    const autoFallbackBox = el('input', { type: 'checkbox' });

    const addBtn = el('button', { class: 'btn primary', text: '开始下载' });
    const scanBtn = el('button', { class: 'btn', text: '找本页下载', title: '把当前页面里像文件的链接和图片/视频地址填进上面的输入框' });
    const pasteBtn = el('button', { class: 'btn', text: '读剪贴板' });
    const clearBtn = el('button', { class: 'btn ghost', text: '清空已完成' });

    const tasksBox = el('div', { class: 'tasks' });
    const summary = el('div', { class: 'summary', text: '' });
    const themeBtn = el('button', { class: 'btn tiny ghost', text: '🌓', title: '主题：自动 / 浅色 / 深色', onclick: () => cycleTheme() });

    const help = el('details', { class: 'help' }, [
      el('summary', { text: '方案怎么选' }),
      el(
        'div',
        {},
        Object.keys(STRATEGIES).map((k) => {
          const st = STRATEGIES[k];
          return el('div', { class: 'item' }, [
            el('h4', { text: st.label }),
            el('p', { class: 'desc' }, [el('span', { class: 'good', text: '✔ ' }), document.createTextNode(st.good)]),
            el('p', { class: 'desc' }, [el('span', { class: 'bad', text: '✘ ' }), document.createTextNode(st.bad)]),
          ]);
        })
      ),
    ]);

    const helpTakeover = el('details', { class: 'help' }, [
      el('summary', { text: '「点击下载就接管」和「网页脚本下载」有什么区别' }),
      el('div', {}, [
        el('p', { class: 'desc' }, [document.createTextNode('「点击下载就接管」：你自己去点页面上的下载链接时，脚本接过来下。只要浏览器能点，哪个管理器都能用。')]),
        el('p', { class: 'desc' }, [document.createTextNode('「网页脚本下载」：网页 JS 自己触发的下载（window.open、a.click、表单提交、Blob），平时会绕过面板直接弹浏览器下载，勾上就也交给面板。它要改写页面里的函数，所以需要脚本跑在页面环境 —— Tampermonkey 可以，Violentmonkey 默认不行（不勾也不影响点击下载）。')]),
        el('p', { class: 'desc' }, [document.createTextNode('补充：Ctrl/Shift+点击不拦；Alt+点击可以临时强制接管任意链接或图片。')]),
      ]),
    ]);

    const panel = el('div', { class: 'panel' }, [
      el('div', { class: 'head' }, [
        el('h1', {}, [document.createTextNode('多方案下载器 '), el('span', { class: 'ver', text: 'v' + VERSION + ' · ' + managerName })]),
        themeBtn,
        el('button', { class: 'btn tiny ghost', text: '✕', title: '关闭', onclick: () => togglePanel(false) }),
      ]),
      el('div', { class: 'body' }, [
        el('div', { class: 'grid' }, [
          el('label', { class: 'field' }, [document.createTextNode('下载方案'), strategySelect]),
          el('label', { class: 'field' }, [document.createTextNode('文件名模板'), tplInput]),
          el('label', { class: 'field' }, [document.createTextNode('分片连接数（仅"分片并发"用）'), concurrencySelect]),
          el('label', { class: 'field' }, [document.createTextNode('额外请求头')]), headerInput],
        ),
        el('div', { class: 'row', style: 'gap:6px 12px' }, [
          el('label', { class: 'hint', style: 'display:flex;gap:5px;align-items:center;cursor:pointer', title: '点下载类链接（有 download 属性、blob:/data:、.zip/.exe/.pdf 等）时直接接管，不用按 Alt。Ctrl/Shift+点击不拦。' }, [takeoverBox, document.createTextNode('点击下载就接管')]),
          el('label', { class: 'hint', style: 'display:flex;gap:5px;align-items:center;cursor:pointer', title: '直接点图片或视频也当下载接管（默认不勾，避免影响看图、播视频）。' }, [mediaBox, document.createTextNode('图片/视频也接管')]),
          el('label', { class: 'hint', style: 'display:flex;gap:5px;align-items:center;cursor:pointer', title: '接管网页 JS 自己触发的下载：window.open、a.click、表单提交、Blob。需要脚本跑在页面里，Tampermonkey 可以，Violentmonkey 默认不行。' }, [hooksBox, document.createTextNode('网页脚本下载')]),
          el('label', { class: 'hint', style: 'display:flex;gap:5px;align-items:center;cursor:pointer', title: '当前方案失败时自动试别的方案；哪个成功了就把它设为默认。' }, [autoFallbackBox, document.createTextNode('失败自动换方案')]),
        ]),
        urlArea,
        el('div', { class: 'row' }, [addBtn, scanBtn, pasteBtn, el('span', { class: 'hint', text: '模板可用：{name} {ext} {orig} {host} {date} {time} {index}' })]),
        tasksBox,
        help,
        helpTakeover,
      ]),
      el('div', { class: 'foot' }, [summary, clearBtn]),
    ]);

    // 所有节点挂在同一个 .root 里：主题变量集中在这一层，避免逐条覆盖样式
    const wrap = el('div', { class: 'root', 'data-theme': 'light' });
    wrap.appendChild(launcher);
    wrap.appendChild(panel);
    root.appendChild(wrap);

    ui = {
      host, root: wrap, panel, launcher, badge, tasksBox, summary, themeBtn,
      strategySelect, tplInput, concurrencySelect, headerInput, urlArea,
      takeoverBox, mediaBox, hooksBox, autoFallbackBox,
    };

    // ---- 事件绑定 ----
    launcher.addEventListener('click', () => togglePanel());
    strategySelect.addEventListener('change', () => {
      settings.strategy = strategySelect.value;
      kvSet('strategy', settings.strategy);
    });
    tplInput.addEventListener('change', () => {
      settings.template = tplInput.value || '{name}{ext}';
      kvSet('template', settings.template);
    });
    concurrencySelect.addEventListener('change', () => {
      settings.concurrency = Number(concurrencySelect.value) || 4;
      kvSet('concurrency', settings.concurrency);
    });
    headerInput.addEventListener('change', () => {
      settings.headers = headerInput.value;
      kvSet('headers', settings.headers);
    });
    takeoverBox.addEventListener('change', () => {
      settings.takeoverClick = takeoverBox.checked;
      kvSet('takeoverClick', settings.takeoverClick);
    });
    mediaBox.addEventListener('change', () => {
      settings.takeoverMedia = mediaBox.checked;
      kvSet('takeoverMedia', settings.takeoverMedia);
    });
    hooksBox.addEventListener('change', () => {
      settings.hooks = hooksBox.checked;
      kvSet('hooks', settings.hooks);
    });
    autoFallbackBox.addEventListener('change', () => {
      settings.autoFallback = autoFallbackBox.checked;
      kvSet('autoFallback', settings.autoFallback);
    });

    addBtn.addEventListener('click', () => {
      const urls = urlArea.value.split(/\s+/).map((s) => s.trim()).filter(Boolean);
      if (!urls.length) { urlArea.focus(); return; }
      addUrls(urls, 'gesture');
      urlArea.value = '';
    });
    urlArea.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') addBtn.click();
    });
    pasteBtn.addEventListener('click', async () => {
      try {
        const txt = await navigator.clipboard.readText();
        if (txt) urlArea.value = urlArea.value ? urlArea.value + '\n' + txt : txt;
      } catch (e) {
        urlArea.focus();
        toast('浏览器不让读剪贴板，请手动粘贴');
      }
    });
    scanBtn.addEventListener('click', () => {
      const found = collectMediaUrls();
      if (!found.length) { toast('这页没找到像下载的链接或图片/视频'); return; }
      urlArea.value = found.join('\n');
      toast('找到 ' + found.length + ' 个地址，已填入输入框');
    });
    clearBtn.addEventListener('click', () => {
      for (let i = tasks.length - 1; i >= 0; i--) {
        const t = tasks[i];
        if (t.status === 'done' || t.status === 'error' || t.status === 'aborted') tasks.splice(i, 1);
      }
      renderTasks();
    });

    panel.addEventListener('dragover', (e) => { e.preventDefault(); panel.classList.add('dragover'); });
    panel.addEventListener('dragleave', () => panel.classList.remove('dragover'));
    panel.addEventListener('drop', (e) => {
      e.preventDefault();
      panel.classList.remove('dragover');
      const dt = e.dataTransfer;
      if (!dt) return;
      const urls = [];
      const uri = dt.getData('text/uri-list') || dt.getData('text/plain');
      if (uri) urls.push(...uri.split(/\s+/));
      if (dt.files && dt.files.length) {
        for (const f of dt.files) urls.push(f.name);
      }
      const clean = urls.map((s) => s.trim()).filter((s) => /^(https?:|blob:|data:)/i.test(s));
      if (!clean.length) return;
      urlArea.value = clean.join('\n');
      addUrls(clean, 'gesture');
    });

    // 点击接管（window 捕获阶段：早于页面自己的 click/document 监听，且可用 stopPropagation 阻断页面处理器）
    window.addEventListener(
      'click',
      (e) => {
        if (e.button !== 0) return;
        if (HOOKS.state.suppress > 0) return; // 脚本自己落盘的 <a> 点击
        if (e.ctrlKey || e.metaKey || e.shiftKey) return; // 让浏览器开新标签/新窗口
        if (ui && e.composedPath && e.composedPath().includes(ui.host)) return; // 面板自己的点击
        const hit = clickInfo(e);
        if (!hit) return;
        let take = false;
        if (e.altKey) take = true; // Alt+点击：任意链接 / 媒体都接管
        else if (hit.isAnchor) take = settings.takeoverClick && looksLikeDownload(hit.url, hit.hasDownload);
        else if (hit.isMedia) take = settings.takeoverMedia;
        if (!take) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
        addUrls([hit.url], 'gesture', hit.name ? { name: hit.name } : undefined);
      },
      true
    );

    togglePanel(false);
    applySettingsToUI();
  }

  function applySettingsToUI() {
    if (!ui) return;
    ui.strategySelect.value = settings.strategy;
    if (!ui.strategySelect.value) {
      settings.strategy = 'gm_download';
      ui.strategySelect.value = 'gm_download';
    }
    ui.tplInput.value = settings.template;
    ui.concurrencySelect.value = String(settings.concurrency);
    ui.headerInput.value = settings.headers || '';
    ui.takeoverBox.checked = !!settings.takeoverClick;
    ui.mediaBox.checked = !!settings.takeoverMedia;
    ui.hooksBox.checked = !!settings.hooks;
    ui.autoFallbackBox.checked = !!settings.autoFallback;
    applyTheme();
  }

  // ---------------------------------------------------------------------------
  // 9.1 主题：auto 跟随系统，可强制 light / dark（写进 .root[data-theme]）
  // ---------------------------------------------------------------------------
  const darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function effectiveTheme() {
    if (settings.theme === 'dark' || settings.theme === 'light') return settings.theme;
    return darkQuery && darkQuery.matches ? 'dark' : 'light';
  }
  function applyTheme() {
    if (!ui) return;
    const t = effectiveTheme();
    ui.root.dataset.theme = t;
    ui.themeBtn.textContent = settings.theme === 'auto' ? (t === 'dark' ? '🌙' : '☀️') : t === 'dark' ? '🌙' : '☀️';
    ui.themeBtn.title = '主题：' + ({ auto: '自动（跟随系统）', light: '浅色', dark: '深色' }[settings.theme] || '自动') + ' · 点击切换';
  }
  function cycleTheme() {
    const order = ['auto', 'light', 'dark'];
    settings.theme = order[(order.indexOf(settings.theme) + 1) % order.length];
    applyTheme();
    kvSet('theme', settings.theme);
    toast('主题：' + ({ auto: '自动（跟随系统）', light: '浅色', dark: '深色' }[settings.theme]));
  }
  if (darkQuery) {
    const onScheme = () => { if (settings.theme === 'auto') applyTheme(); };
    if (darkQuery.addEventListener) darkQuery.addEventListener('change', onScheme);
    else if (darkQuery.addListener) darkQuery.addListener(onScheme);
  }

  function togglePanel(force) {
    if (!ui) return;
    const open = force == null ? !ui.panel.classList.contains('open') : !!force;
    ui.panel.classList.toggle('open', open);
    if (open) {
      renderTasks();
      updateSummary();
      setTimeout(() => ui.urlArea.focus(), 30);
    }
  }

  function toast(text) {
    if (!ui) return;
    const t = el('div', { class: 'toast', text });
    ui.root.appendChild(t);
    setTimeout(() => t.remove(), 2400);
  }

  /** 从点击事件向上找最近的链接 / 媒体，返回 {url, isAnchor, isMedia, hasDownload, name} */
  function clickInfo(e) {
    let n = e.target;
    let anchor = null, media = null;
    while (n && n.nodeType === 1) {
      if (!anchor && n.tagName === 'A' && (n.getAttribute('href') != null)) anchor = n;
      if (!media && (n.tagName === 'IMG' || n.tagName === 'VIDEO' || n.tagName === 'AUDIO')) media = n;
      if (anchor && media) break;
      n = n.parentElement;
    }
    if (anchor) {
      if (anchor.dataset && anchor.dataset[OWN_ATTR]) return null; // 脚本/管理器内部落盘的动画锚点
      const url = anchor.href || anchor.getAttribute('href') || '';
      if (!url) return null;
      const dn = anchor.getAttribute('download');
      const alt = (media && (media.getAttribute('alt') || media.getAttribute('title'))) || anchor.title || '';
      return { url, isAnchor: true, isMedia: !!media, hasDownload: dn != null, name: dn || alt || undefined };
    }
    if (media) {
      let url = '';
      if (media.tagName === 'IMG') url = media.currentSrc || media.src || '';
      else url = media.currentSrc || media.src || media.getAttribute('src') || '';
      if (!url) {
        const src = media.querySelector && media.querySelector('source[src]');
        if (src) url = src.src || '';
      }
      if (!url) return null;
      return { url, isAnchor: false, isMedia: true, hasDownload: false, name: media.getAttribute('alt') || undefined };
    }
    return null;
  }

  const MEDIA_EXT = /\.(zip|rar|7z|tar|gz|bz2|xz|tgz|pdf|epub|mobi|azw3?|djvu|docx?|xlsx?|pptx?|csv|tsv|txt|md|json|xml|ya?ml|apk|ipa|exe|msi|dmg|iso|img|bin|jar|crx|mp4|mkv|avi|mov|flv|webm|ts|m3u8|mp3|flac|wav|m4a|aac|ogg|opus|wma|jpg|jpeg|png|gif|webp|avif|bmp|svg|tiff?|psd|ai|sketch|fig|torrent)$/i;

  function collectMediaUrls() {
    const out = new Set();
    const push = (u) => {
      if (!u) return;
      try { u = new URL(u, location.href).href; } catch (_) { return; }
      if (!/^(https?:|blob:|data:)/i.test(u)) return;
      if (u.startsWith('data:') && u.length > 2000) return;
      out.add(u);
    };
    for (const a of document.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      if (MEDIA_EXT.test(href.split('?')[0]) || a.hasAttribute('download')) push(a.href);
    }
    for (const n of document.querySelectorAll('video[src],audio[src],source[src],img[src]')) push(n.currentSrc || n.src);
    return [...out].slice(0, 200);
  }

  // ---- 任务渲染 -------------------------------------------------------------
  function renderTasks() {
    if (!ui) return;
    const box = ui.tasksBox;
    box.textContent = '';
    if (!tasks.length) {
      box.appendChild(el('div', { class: 'empty', text: '还没有任务。粘贴直链后点"添加并下载"，或 Alt+点击页面上的链接。' }));
      updateSummary();
      return;
    }
    for (const t of tasks) box.appendChild(taskRow(t));
    updateSummary();
  }

  function taskRow(t) {
    const nameInput = el('input', { class: 'input', type: 'text', value: t.name, title: '文件名：直接改。一般方案在保存时用最新名字；GM_download / 原生下载在开始时就定名，改完要重试才生效' });
    nameInput.addEventListener('input', () => {
      t.name = nameInput.value;
      t.customName = true;
      t._userNamed = true;
      if (t.status === 'running' && !canRenameLater(t.strategy)) {
        t.note = STRATEGIES[t.strategy].short + ' 发起时就把名字交给浏览器了，新名字要「重试」才生效';
        paintTask(t);
      }
    });
    nameInput.addEventListener('blur', () => {
      t.name = nameInput.value = sanitizeName(nameInput.value, t.origName);
    });
    const tag = el('span', { class: 'tag' + (t.status === 'running' ? ' running' : '') });
    const bar = el('div', { class: 'bar' }, [el('i')]);
    const stat = el('div', { class: 'stat' });
    const msg = el('div', { class: 'msg' });
    const actions = el('div', { class: 'task-actions' });

    const row = el('div', { class: 'row-task' }, [
      el('div', { class: 'task-top' }, [nameInput, tag]),
      bar,
      stat,
      msg,
      actions,
    ]);
    t._el = { row, nameInput, tag, bar, barFill: bar.querySelector('i'), stat, msg, actions };
    paintTask(t, true);
    return row;
  }

  const STATUS_TEXT = { queued: '排队中', running: '下载中', done: '已完成', error: '失败', aborted: '已中止' };

  function paintTask(t, rebuildActions) {
    const e = t._el;
    if (!e) return;
    const p = pct(t.loaded, t.total);
    e.tag.className = 'tag ' + t.status;
    e.tag.textContent = STATUS_TEXT[t.status] || t.status;
    if (document.activeElement !== e.nameInput && e.nameInput.value !== t.name) e.nameInput.value = t.name;

    // 进度条
    e.bar.className = 'bar' + (t.status === 'error' ? ' err' : '') + (p == null && t.status === 'running' ? ' indet' : '');
    if (p != null) e.barFill.style.width = p.toFixed(2) + '%';
    else if (t.status === 'done') e.barFill.style.width = '100%';
    else e.barFill.style.width = '0%';

    // 统计行：百分比 (已下载/总共) · 速度 · ETA
    const parts = [];
    parts.push(el('b', { text: p == null ? (t.status === 'running' ? '…' : '—') : p.toFixed(1) + '%' }));
    parts.push(el('span', { class: 'mono', text: fmtBytes(t.loaded) + ' / ' + (t.total ? fmtBytes(t.total) : '未知') }));
    if (t.status === 'running') {
      parts.push(el('span', { class: 'sep', text: '·' }));
      parts.push(el('span', { class: 'mono', text: fmtSpeed(t.speed) }));
      parts.push(el('span', { class: 'sep', text: '·' }));
      parts.push(el('span', { class: 'mono', text: 'ETA ' + fmtEta(t.eta) }));
    } else if (t.status === 'done' && t.startedAt && t.endedAt) {
      const dur = (t.endedAt - t.startedAt) / 1000;
      parts.push(el('span', { class: 'sep', text: '·' }));
      parts.push(el('span', { class: 'mono', text: '用时 ' + fmtEta(dur) + (t.total ? ' · 均速 ' + fmtSpeed(t.total / Math.max(dur, 0.001)) : '') }));
    }
    e.stat.textContent = '';
    for (const x of parts) e.stat.appendChild(x);

    // 提示/错误
    inBlock:
    {
      if (t.status === 'error') {
        e.msg.className = 'msg';
        e.msg.textContent = (t.error || '失败') + (t.total > LARGE_FILE && STRATEGIES[t.strategy] && STRATEGIES[t.strategy].memory === 'ram' ? '（文件较大，建议改用 GM_download）' : '');
        break inBlock;
      }
      if (t.status === 'done' && t.note) {
        e.msg.className = 'msg ok';
        e.msg.textContent = t.note;
        break inBlock;
      }
      if (t.note) {
        e.msg.className = 'msg';
        e.msg.textContent = t.note;
        break inBlock;
      }
      if (t.total > LARGE_FILE && STRATEGIES[t.strategy] && STRATEGIES[t.strategy].memory === 'ram' && t.status === 'running') {
        e.msg.className = 'msg';
        e.msg.textContent = '提示：' + STRATEGIES[t.strategy].short + ' 会把整个文件装进内存，大文件建议用 GM_download';
        break inBlock;
      }
      e.msg.textContent = '';
    }

    // 动作按钮
    if (rebuildActions || e.actions.dataset.key !== t.status + '|' + t.strategy + '|' + t.id) {
      e.actions.dataset.key = t.status + '|' + t.strategy + '|' + t.id;
      e.actions.textContent = '';
      const btn = (text, fn, cls) => el('button', { class: 'btn tiny' + (cls ? ' ' + cls : ''), text, onclick: fn });
      e.actions.appendChild(btn(STRATEGIES[t.strategy] ? STRATEGIES[t.strategy].short : t.strategy, () => {}, 'ghost'));
      if (t.status === 'running' || t.status === 'queued') {
        e.actions.appendChild(btn('中止', () => abortTask(t)));
      } else {
        e.actions.appendChild(btn('重试', () => {
          t.status = 'queued';
          t.loaded = 0;
          t.error = null;
          t._fallbacks = 0;
          t._autoFrom = '';
          renderTasks();
          startTask(t, 'gesture');
        }));
        e.actions.appendChild(btn('换方案重试', () => { pickStrategyFor(t); }));
      }
      e.actions.appendChild(btn('复制 URL', () => {
        navigator.clipboard && navigator.clipboard.writeText(t.url).catch(() => {});
        toast('已复制：' + t.url.slice(0, 60));
      }));
    }
  }

  function pickStrategyFor(t) {
    if (!ui) return;
    const box = el('div', { class: 'row', style: 'gap:4px;margin-top:4px;flex-wrap:wrap' });
    for (const k of Object.keys(STRATEGIES)) {
      if (!strategyAvailable(k)) continue;
      box.appendChild(
        el('button', {
          class: 'btn tiny' + (k === t.strategy ? ' primary' : ''),
          text: STRATEGIES[k].short,
          onclick: () => {
            t.strategy = k;
            t.status = 'queued';
            t.loaded = 0;
            t.total = 0;
            t.error = null;
            t.note = '';
            t._fallbacks = 2; // 手动选择后不再自动回退
            t._autoFrom = '';
            renderTasks();
            startTask(t, 'gesture');
          },
        })
      );
    }
    t._el.actions.appendChild(box);
  }

  function updateSummary() {
    if (!ui) return;
    const running = tasks.filter((t) => t.status === 'running');
    const done = tasks.filter((t) => t.status === 'done');
    const failed = tasks.filter((t) => t.status === 'error');
    const totalBytes = done.reduce((a, t) => a + (t.total || 0), 0);
    const speed = running.reduce((a, t) => a + (t.speed || 0), 0);
    if (ui.badge) {
      const n = running.length;
      ui.launcher.classList.toggle('has-active', n > 0);
      ui.badge.textContent = String(n);
    }
    ui.summary.textContent = tasks.length
      ? '共 ' + tasks.length + ' 个 · 进行中 ' + running.length + ' · 完成 ' + done.length + (failed.length ? ' · 失败 ' + failed.length : '') +
        (totalBytes ? ' · 已保存 ' + fmtBytes(totalBytes) : '') +
        (speed > 0 ? ' · 合计 ' + fmtSpeed(speed) : '')
      : '';
  }

  // ---------------------------------------------------------------------------
  // 10. 对外下载入口
  // ---------------------------------------------------------------------------
  function addUrls(urls, source, extra) {
    const created = [];
    const list = urls.slice(0, 200);
    list.forEach((u, i) => {
      try {
        const t = createTask(Object.assign({ url: u, index: i + 1, totalItems: list.length }, extra || {}));
        created.push(t);
      } catch (e) {
        toast('跳过：' + u + '（' + e.message + '）');
      }
    });
    if (!created.length) return [];
    togglePanel(true);
    // 用户手势只在「点击/按键」的同步调用栈里有效；排队/跨 tick 启动会丢掉它
    const inGesture = source === 'gesture';
    created.forEach((t) => startTask(t, inGesture));
    return created;
  }

  /** 统一 API：window.__MSDL__.download({url, name, strategy, template}) */
  async function download(opts) {
    const o = typeof opts === 'string' ? { url: opts } : opts || {};
    const t = createTask(o);
    startTask(t, !!o.immediate);
    return o.wait === false ? taskView(t) : t.done;
  }

  // ---------------------------------------------------------------------------
  // 11. 启动
  // ---------------------------------------------------------------------------
  async function init() {
    try {
      const stored = {
        strategy: await kvGet('strategy', settings.strategy),
        template: await kvGet('template', settings.template),
        concurrency: await kvGet('concurrency', settings.concurrency),
        takeoverClick: await kvGet('takeoverClick', await kvGet('altClick', settings.takeoverClick)),
        takeoverMedia: await kvGet('takeoverMedia', settings.takeoverMedia),
        hooks: await kvGet('hooks', settings.hooks),
        autoFallback: await kvGet('autoFallback', settings.autoFallback),
        headers: await kvGet('headers', settings.headers),
        theme: await kvGet('theme', settings.theme),
        stallMs: await kvGet('stallMs', settings.stallMs),
      };
      Object.assign(settings, stored);
      if (!STRATEGIES[settings.strategy] || !strategyAvailable(settings.strategy)) {
        settings.strategy = Object.keys(STRATEGIES).find(strategyAvailable) || 'gm_download';
      }
    } catch (_) {}

    buildUI();
    startTicker();

    if (GMAPI.registerMenu) {
      try {
        GMAPI.registerMenu('打开下载面板', () => togglePanel(true));
        GMAPI.registerMenu('下载剪贴板里的地址', async () => {
          try {
            const txt = await navigator.clipboard.readText();
            if (txt) addUrls(txt.split(/\s+/).filter(Boolean), 'gesture');
          } catch (e) { toast('剪贴板读取被拒绝'); }
        });
        GMAPI.registerMenu('切换主题（自动/浅色/深色）', () => cycleTheme());
        GMAPI.registerMenu('切「点击下载就接管」（当前：' + (settings.takeoverClick ? '开' : '关') + '）', () => {
          settings.takeoverClick = !settings.takeoverClick;
          kvSet('takeoverClick', settings.takeoverClick);
          if (ui) applySettingsToUI();
          toast('点击下载就接管：' + (settings.takeoverClick ? '开' : '关'));
        });
        GMAPI.registerMenu('切「网页脚本下载」（当前：' + (settings.hooks ? '开' : '关') + '）', () => {
          settings.hooks = !settings.hooks;
          kvSet('hooks', settings.hooks);
          if (ui) applySettingsToUI();
          toast('网页脚本下载：' + (settings.hooks ? '开' : '关'));
        });
      } catch (_) {}
    }

    // 公开 API（测试/其他脚本可编程调用）
    window.__MSDL__ = {
      version: VERSION,
      manager: managerName,
      strategies: () =>
        Object.keys(STRATEGIES).map((k) => ({
          key: k, label: STRATEGIES[k].label, available: strategyAvailable(k),
          progress: STRATEGIES[k].progress, memory: STRATEGIES[k].memory, crossOrigin: STRATEGIES[k].crossOrigin,
        })),
      download,
      add: (urls, opts) => addUrls([].concat(urls), 'api', opts),
      tasks: () => tasks.map(taskView),
      abort: (id) => { const t = tasks.find((x) => x.id === id); if (t) abortTask(t); },
      clear: () => { tasks.length = 0; renderTasks(); },
      openPanel: () => togglePanel(true),
      closePanel: () => togglePanel(false),
      hooks: {
        status: () => ({
          installed: HOOKS.state.installed,
          world: HOOKS.state.world,
          enabled: !!settings.hooks,
          counts: Object.assign({}, HOOKS.state.counts),
          recent: HOOKS.state.recent.slice(-30),
          blobs: HOOKS.state.blobs.size,
        }),
      },
      setTheme: (t) => { settings.theme = ['auto', 'light', 'dark'].includes(t) ? t : 'auto'; applyTheme(); kvSet('theme', settings.theme); return settings.theme; },
      currentTheme: () => (ui ? ui.root.dataset.theme : effectiveTheme()),
      settings,
      utils: { sanitizeName, applyTemplate, fmtBytes, fmtSpeed, fmtEta, parseContentDisposition, basenameFromUrl, splitName },
      _ui: () => ui,
    };
    try { window[NS] = window.__MSDL__; } catch (_) {}
  }

  function whenReady(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }

  // 钩子必须同步挂上（document-start），早于页面脚本缓存原生引用；UI/设置等 DOM 就绪后再建
  try {
    // 此时 GM_getValue 可能是异步的，先读 localStorage 镜像（页面一开始就触发的下载也能用对模板/开关）
    for (const k of ['template', 'strategy', 'hooks', 'takeoverClick', 'takeoverMedia', 'autoFallback', 'stallMs', 'theme']) {
      const v = lsStore.get(k, undefined);
      if (v !== undefined && typeof v === typeof settings[k]) settings[k] = v;
    }
  } catch (_) {}
  try { HOOKS.install(); } catch (_) {}
  whenReady(init);
})();
