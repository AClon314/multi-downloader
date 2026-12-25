/**
 * GM_* 垫片（仅测试用，不是交付物）
 *
 * 目的：在没有油猴管理器时，用页面能力模拟 Tampermonkey/Violentmonkey 的 GM API，
 * 让 multi-download.user.js 能在普通页面里被自动化测试（agent-browser / 人工点击）。
 *
 * 模式：
 *   ?legacy=1  → 只提供 GM_download / GM_xmlhttpRequest / ... 老式全局函数（模拟旧管理器）
 *   默认        → 提供 GM.* 对象 + GM.info（模拟 TM 4+/VM 2.12+ 的现代入口）
 *
 * 记录：window.__SHIM__.saved 里记录每次"落盘"（文件名 / 字节数 / sha256），
 *       并对页面里的 <a download> 点击做拦截取证（可开关真实下载）。
 *
 * 已知局限（因此它只是测试垫片）：
 *   - GM_download / GM_xmlhttpRequest 走页面 XHR，受 CORS 限制（真管理器不受）
 *   - 不模拟并发限制、saveAs 弹窗、native 下载模式的续传
 */
(function () {
  'use strict';
  const params = new URLSearchParams(location.search);
  const mode = params.get('legacy') === '1' ? 'legacy' : 'modern';

  const S = (window.__SHIM__ = {
    mode,
    saved: [],
    menus: [],
    notes: [],
    progress: [],
    errors: [],
    blockReal: true, // true: 拦截 <a download> 不让 Chrome 真的存盘（便于批量测试）
    savedCount() { return this.saved.length },
    reset() { this.saved.length = 0; this.progress.length = 0; this.notes.length = 0; this.errors.length = 0; },
    lastSaved() { return this.saved[this.saved.length - 1] || null },
  });

  function hex(buf) {
    const u = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < u.length; i++) s += u[i].toString(16).padStart(2, '0');
    return s;
  }
  async function digest(blob) {
    const ab = await blob.arrayBuffer();
    let sha = null;
    try { sha = hex(await crypto.subtle.digest('SHA-256', ab)) } catch (_) {}
    return { size: ab.byteLength, sha256: sha };
  }

  // ---- 拦截 <a download>：记录文件名 + 内容哈希，可选阻止真实存盘 -------
  document.addEventListener(
    'click',
    (e) => {
      const a = e.target && e.target.closest ? e.target.closest('a[download]') : null;
      if (!a || !a.href) return;
      if (a.dataset.shimRec === '1') {
        if (S.blockReal) e.preventDefault();
        return;
      }
      const rec = { name: a.download || 'unnamed', size: null, sha256: null, via: 'anchor', url: a.href.slice(0, 120), t: Date.now() };
      S.saved.push(rec);
      if (S.blockReal) e.preventDefault();
      (async () => {
        try {
          const blob = await (await fetch(a.href)).blob();
          Object.assign(rec, await digest(blob));
        } catch (err) {
          rec.error = String(err);
        }
        rec.done = true;
      })();
    },
    true
  );

  // ---- GM_download ------------------------------------------------------
  function gmDownload(details) {
    const d = typeof details === 'string' ? { url: details } : details;
    let xhr = new XMLHttpRequest();
    let aborted = false;
    const p = new Promise((resolve, reject) => {
      xhr.open('GET', d.url, true);
      xhr.responseType = 'blob';
      if (d.headers) for (const k in d.headers) { try { xhr.setRequestHeader(k, d.headers[k]) } catch (_) {} }
      xhr.onprogress = (e) => {
        const p2 = { loaded: e.loaded, total: e.lengthComputable ? e.total : 0, t: Date.now() };
        S.progress.push(p2);
        d.onprogress && d.onprogress({ loaded: p2.loaded, total: p2.total, readyState: xhr.readyState });
      };
      xhr.onload = async () => {
        if (xhr.status >= 400) {
          const err = { error: 'http_' + xhr.status };
          d.onerror && d.onerror(err);
          reject(new Error('http ' + xhr.status));
          return;
        }
        const blob = xhr.response;
        const rec = { name: d.name || 'download', size: null, sha256: null, via: 'GM_download', url: String(d.url).slice(0, 120), t: Date.now() };
        S.saved.push(rec);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = d.name || 'download';
        a.dataset.shimRec = '1';
        a.dataset.msdlOwn = '1'; // 让脚本的 a.click 钩子放行（模拟管理器内部下载）
        document.body.appendChild(a);
        a.click();
        a.remove();
        try { Object.assign(rec, await digest(blob)) } catch (_) {}
        rec.done = true;
        d.onload && d.onload({ status: xhr.status, responseHeaders: xhr.getAllResponseHeaders(), finalUrl: xhr.responseURL });
        resolve({ abort: () => { try { xhr.abort() } catch (_) {} } });
      };
      xhr.onerror = () => {
        d.onerror && d.onerror({ error: 'network' });
        S.errors.push('GM_download network');
        reject(new Error('network'));
      };
      xhr.onabort = () => {
        aborted = true;
        d.onabort && d.onabort();
        reject(new Error('aborted'));
      };
      xhr.send();
    });
    p.abort = () => { try { xhr.abort() } catch (_) {} };
    return p;
  }

  // ---- GM_xmlhttpRequest ------------------------------------------------
  function gmXhr(details) {
    const d = details || {};
    const xhr = new XMLHttpRequest();
    const p = new Promise((resolve, reject) => {
      xhr.open(d.method || 'GET', d.url, true);
      if (d.responseType) xhr.responseType = d.responseType;
      if (d.headers) for (const k in d.headers) { try { xhr.setRequestHeader(k, d.headers[k]) } catch (_) {} }
      xhr.onprogress = (e) => {
        const p2 = { loaded: e.loaded, total: e.lengthComputable ? e.total : 0, t: Date.now() };
        S.progress.push(p2);
        d.onprogress && d.onprogress({ loaded: p2.loaded, total: p2.total, readyState: xhr.readyState });
      };
      xhr.onload = () => {
        const r = {
          status: xhr.status,
          statusText: xhr.statusText,
          responseHeaders: xhr.getAllResponseHeaders(),
          response: xhr.response,
          finalUrl: xhr.responseURL,
          readyState: 4,
        };
        d.onload && d.onload(r);
        resolve(r);
      };
      xhr.onerror = () => {
        d.onerror && d.onerror({ error: 'network' });
        reject(new Error('network'));
      };
      xhr.onabort = () => {
        d.onabort && d.onabort();
        reject(new Error('aborted'));
      };
      xhr.send(d.data == null ? null : d.data);
    });
    p.abort = () => { try { xhr.abort() } catch (_) {} };
    return p;
  }

  // ---- 存储 / 菜单 / 通知 ----------------------------------------------
  const KV = 'msdl.shim.kv.v1';
  function kvAll() { try { return JSON.parse(localStorage.getItem(KV) || '{}') } catch (_) { return {} } }
  function gmGetValue(k, d) { const o = kvAll(); return k in o ? o[k] : d }
  function gmSetValue(k, v) { const o = kvAll(); o[k] = v; localStorage.setItem(KV, JSON.stringify(o)) }
  function registerMenu(name, fn) { S.menus.push(name); return S.menus.length }
  function notify(o) { S.notes.push(o) }

  const GM_INFO = {
    scriptHandler: 'GM-Shim',
    version: '0.9.0',
    script: { name: '多方案下载器 · Multi-Strategy Downloader', version: '1.0.0', namespace: 'shim' },
    downloadMode: 'browser',
  };

  if (mode === 'modern') {
    window.GM = {
      info: GM_INFO,
      download: gmDownload,
      xmlHttpRequest: gmXhr,
      registerMenuCommand: registerMenu,
      getValue: gmGetValue,
      setValue: gmSetValue,
      notification: notify,
    };
    // 真管理器（TM/VM）同时暴露老式全局；这里只给 GM.* 以单独覆盖现代分支
  } else {
    window.GM_info = GM_INFO;
    window.GM_download = gmDownload;
    window.GM_xmlhttpRequest = gmXhr;
    window.GM_registerMenuCommand = registerMenu;
    window.GM_getValue = gmGetValue;
    window.GM_setValue = gmSetValue;
    window.GM_notification = notify;
  }
})();
