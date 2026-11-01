#!/usr/bin/env bash
# 布局探针：自起 headless Edge（独立 user-data-dir），跑完只按自己的 profile 精确杀进程。
# 绝不 taskkill /IM msedge.exe —— 那会把用户自己开的 Edge 一起关掉。
set -u
NODE="C:/Users/12576/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe"
EDGE="/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
[ -x "$EDGE" ] || EDGE="/c/Program Files/Microsoft/Edge/Application/msedge.exe"
BASE="C:/Users/12576/AppData/Local/Temp/po-probe"
PROFILE="$BASE/profile"
SHOTS="$BASE/shots"
rm -rf "$BASE"; mkdir -p "$PROFILE" "$SHOTS"
cp test/layout-probe.html "$BASE/layout-probe.html" || exit 1

"$EDGE" --headless=new --disable-gpu --no-first-run --no-default-browser-check \
  --remote-debugging-port=9222 --user-data-dir="$PROFILE" \
  "file:///$BASE/layout-probe.html" >/dev/null 2>&1 &
EDGE_PID=$!

kill_probe() {
  powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { \$_.CommandLine -like '*po-probe/profile*' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force -ErrorAction SilentlyContinue }" >/dev/null 2>&1
}
trap kill_probe EXIT

for i in $(seq 1 40); do
  if curl -s --noproxy '*' http://127.0.0.1:9222/json/version >/dev/null 2>&1; then break; fi
  sleep 0.25
done
curl -s --noproxy '*' http://127.0.0.1:9222/json/version >/dev/null 2>&1 || { echo "CDP 没起来"; exit 1; }

"$NODE" test/cdp-probe.mjs "file:///$BASE/layout-probe.html" "$SHOTS"
STATUS=$?
echo "probe exit=$STATUS (edge pid $EDGE_PID)"
exit $STATUS
