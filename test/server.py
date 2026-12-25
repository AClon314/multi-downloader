#!/usr/bin/env python3
"""本地测试服务器：为多方案下载器提供可验证的下载端点。

端点（全部 GET/HEAD，可选 Range）：
  /dl?size=<bytes>&ranges=1|0&cd=1|0&cors=1|0&name=<filename>&rate=<bytes/s>&type=<mime>
      size    文件字节数（默认 1 MiB）
      ranges  是否支持 Range/206（默认 1）
      cd      是否返回 Content-Disposition（默认 0）
      cors    是否返回 Access-Control-Allow-Origin: *（默认 0）
      rate    限速字节/秒，用于观察速度/ETA（默认 0 不限）
  /hash?size=<bytes>   返回该 size 文件的 sha256（十六进制），用于校验拼接正确性
  /404                 返回 404
  /redirect?size=..    302 到 /dl?...
  /userscript/*        直接服务仓库内文件（含 multi-download.user.js）
  /harness.html        测试页

文件内容按 offset 确定性生成（64 KiB 平铺块），因此任意 Range 拼接结果与整文件一致。
"""
import argparse
import hashlib
import json
import mimetypes
import os
import posixpath
import sys
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FLAKY = {}  # name -> 已失败的次数（flaky=1：第一次 404，之后正常，用于测"改名后重试"）
BLOCK = bytes(((i * 31 + (i >> 8) * 17 + 12345) & 0xFF) for i in range(65536))
BLOCK_LEN = len(BLOCK)


def slice_bytes(start, end):
    """[start, end] 闭区间，确定性内容"""
    n = end - start + 1
    if n <= 0:
        return b""
    off = start % BLOCK_LEN
    out = bytearray()
    while n > 0:
        take = min(n, BLOCK_LEN - off)
        out += BLOCK[off:off + take]
        n -= take
        off = 0
    return bytes(out)


def sha_of(size):
    h = hashlib.sha256()
    done = 0
    while done < size:
        take = min(BLOCK_LEN, size - done)
        h.update(BLOCK[:take])
        done += take
    return h.hexdigest()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "msdl-test/1.0"

    def log_message(self, fmt, *args):
        if os.environ.get("MSDL_QUIET"):
            return
        sys.stderr.write("[srv] " + (fmt % args) + "\n")

    # ---- helpers ---------------------------------------------------------
    def _q(self):
        parsed = urllib.parse.urlsplit(self.path)
        return parsed.path, urllib.parse.parse_qs(parsed.query)

    def _cors(self, q):
        if q.get("cors", ["0"])[0] == "1":
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET,HEAD,OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Range,Content-Type,X-Test")
            self.send_header("Access-Control-Expose-Headers", "Content-Disposition,Content-Length,Content-Range,Accept-Ranges,X-Test")
            self.send_header("Access-Control-Max-Age", "600")

    def do_OPTIONS(self):
        path, q = self._q()
        self.send_response(204)
        self._cors(q)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self):
        self._serve(body=False)

    def do_GET(self):
        self._serve(body=True)

    def _serve(self, body=True):
        path, q = self._q()
        if path == "/404":
            payload = b"not found"
            self.send_response(404)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            if body:
                self.wfile.write(payload)
            return

        if path == "/redirect":
            size = q.get("size", ["1048576"])[0]
            self.send_response(302)
            self.send_header("Location", "/dl?size=" + size + "&ranges=1&cd=1")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        if path == "/hang":
            # 发完头就不动：模拟"请求挂死、零进度回调"，用来测看门狗
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", "1048576")
            self.send_header("Content-Disposition", 'attachment; filename="hang.bin"')
            self.end_headers()
            if body:
                try:
                    for _ in range(600):
                        time.sleep(1)
                except (BrokenPipeError, ConnectionResetError):
                    pass
            return

        if path == "/hash":
            size = int(q.get("size", ["1048576"])[0])
            payload = sha_of(size).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            if body:
                self.wfile.write(payload)
            return

        if path.startswith("/userscript/"):
            return self._static(path[len("/userscript/"):], body)
        if path.startswith("/test/"):
            return self._static(path[1:], body)
        if path in ("/", "/index.html", "/harness.html"):
            return self._static("test/harness.html", body)

        if path == "/dl":
            return self._dl(q, body)

        # /f/<filename>?size=... —— 让 basenameFromUrl 能拿到真实文件名
        if path.startswith("/f/"):
            name = urllib.parse.unquote(path[3:]) or "sample.bin"
            q = dict(q)
            q["name"] = [name]
            return self._dl(q, body)

        self.send_error(404, "unknown path")

    def _static(self, rel, body):
        rel = posixpath.normpath(rel)
        full = os.path.join(ROOT, rel)
        if not full.startswith(ROOT) or not os.path.isfile(full):
            self.send_error(404, "no static " + rel)
            return
        with open(full, "rb") as f:
            data = f.read()
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if full.endswith(".js"):
            ctype = "application/javascript; charset=utf-8"
        if full.endswith(".html"):
            ctype = "text/html; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        if body:
            self.wfile.write(data)

    def _dl(self, q, body):
        size = max(0, int(q.get("size", ["1048576"])[0]))
        ranges = q.get("ranges", ["1"])[0] == "1"
        with_cd = q.get("cd", ["0"])[0] == "1"
        name = q.get("name", ["sample.bin"])[0]
        rate = int(q.get("rate", ["0"])[0])
        ctype = q.get("type", ["application/octet-stream"])[0]

        if q.get("flaky", ["0"])[0] == "1":
            key = name + ":" + str(size)
            if not FLAKY.get(key):
                FLAKY[key] = 1
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
        start, end = 0, size - 1
        partial = False
        rng = self.headers.get("Range")
        if ranges and rng and rng.startswith("bytes="):
            spec = rng[len("bytes="):].split(",")[0].strip()
            a, _, b = spec.partition("-")
            if a == "":  # suffix range
                n = int(b or 0)
                start = max(0, size - n)
                end = size - 1
            else:
                start = int(a)
                end = int(b) if b else size - 1
            end = min(end, size - 1)
            if start > end or start >= size:
                self.send_response(416)
                self.send_header("Content-Range", "bytes */%d" % size)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            partial = True

        length = end - start + 1
        self.send_response(206 if partial else 200)
        if partial:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes" if ranges else "none")
        self.send_header("Cache-Control", "no-store")
        if with_cd:
            self.send_header(
                "Content-Disposition", "attachment; filename=\"fallback.bin\"; filename*=UTF-8''" + urllib.parse.quote(name)
            )
        self._cors(q)
        self.end_headers()
        if not body or length == 0:
            return

        chunk = 256 * 1024
        off = start
        remaining = length
        t0 = time.time()
        sent = 0
        try:
            while remaining > 0:
                take = min(chunk, remaining)
                self.wfile.write(slice_bytes(off, off + take - 1))
                off += take
                remaining -= take
                sent += take
                if rate > 0:
                    # 粗粒度限速：按累计应耗时 sleep
                    want = sent / float(rate)
                    lag = want - (time.time() - t0)
                    if lag > 0:
                        time.sleep(min(lag, 0.5))
        except (BrokenPipeError, ConnectionResetError):
            pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=8765)
    args = ap.parse_args()
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    srv.daemon_threads = True
    print("serving %s on http://127.0.0.1:%d/  (root=%s)" % (ROOT, args.port, ROOT), flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
