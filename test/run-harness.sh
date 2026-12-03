#!/usr/bin/env bash
# 一条命令跑完脚本自测（需要 agent-browser + Chrome）
#
#   ./test/run-harness.sh            # 跑 modern + legacy 两种垫片模式
#   ./test/run-harness.sh modern     # 只跑一种
#
# 结束码 0 = 全绿；非 0 = 有失败（并把失败行打出来）
set -uo pipefail
cd "$(dirname "$0")/.."
PORT="${PORT:-8765}"
SESSION="${SESSION:-msdl-selftest}"
MODE_ARG="${1:-all}"

cleanup() {
  # 只杀我们起的测试服务（按端口找 pid，避免 pkill -f 误杀自己）
  local pid
  pid=$(ss -ltnp 2>/dev/null | awk -v p=":$PORT" '$4 ~ p {print $0}' | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
  [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null
}
trap cleanup EXIT

MSDL_QUIET=1 setsid nohup python3 test/server.py --port "$PORT" >/tmp/msdl-selftest-server.log 2>&1 < /dev/null &
sleep 1.2

fail=0
run_mode() {
  local mode="$1" url="http://127.0.0.1:$PORT/harness.html?run=1"
  [ "$mode" = legacy ] && url="$url&legacy=1"
  agent-browser --session "$SESSION" open "$url" --headed >/dev/null 2>&1
  # 等 __DONE__
  for _ in $(seq 1 60); do
    sleep 1
    if [ "$(agent-browser --session "$SESSION" eval 'String(window.__DONE__)' 2>/dev/null | tail -1)" = '"true"' ]; then break; fi
  done
  local out
  out=$(agent-browser --session "$SESSION" eval 'document.querySelector("#results").textContent' 2>/dev/null | tail -1)
  echo "── mode=$mode"
  echo "$out" | sed 's/\\n/\n/g' | sed 's/^"/    /; s/"$//'
  if echo "$out" | grep -q '❌'; then fail=1; fi
}

if [ "$MODE_ARG" = all ] || [ "$MODE_ARG" = modern ]; then run_mode modern; fi
if [ "$MODE_ARG" = all ] || [ "$MODE_ARG" = legacy ]; then run_mode legacy; fi

if [ "$fail" = 0 ]; then echo "── 全部通过 ✅"; else echo "── 有失败 ❌"; fi
exit "$fail"
