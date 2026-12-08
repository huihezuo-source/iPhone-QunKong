#!/usr/bin/env python3
"""群控一键启动 + 看门狗。

按 panel/devices.json 里每台手机，拉起并看住四样东西，挂了就重启：
  1. WDA（xcodebuild test-without-building，在手机上跑控制端）
  2. USB 端口转发（go-ios forward：本机端口 -> 手机 8100 / 9100）
  3. 高帧率采集（QKCapture.app，USB 屏幕流）
  4. 网页控制台（panel/server.js）

devices.json 每台手机需要：udid、wda（如 http://127.0.0.1:18100）、mjpeg（如 http://127.0.0.1:19100）、
可选 capture（如 http://127.0.0.1:9200）和 captureId（qkcapture list 查到的采集设备 ID）。
签名参数在下面 TEAM / BUNDLE。用法：python3 ~/qunkong/qk-run.py
"""
import json
import os
import subprocess
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

HOME = Path(__file__).resolve().parent  # 项目根目录（本脚本所在目录）
PANEL = HOME / "panel"
LOGS = HOME / "logs"
IOS = HOME / "go-ios" / "ios"
CAPTURE_APP = HOME / "capture" / "QKCapture.app"
# 签名参数放在 config.json（不上传到仓库），格式见 config.example.json；也可以用环境变量 QK_TEAM / QK_BUNDLE 覆盖
try:
    _cfg = json.loads((HOME / "config.json").read_text())
except Exception:
    _cfg = {}
TEAM = os.environ.get("QK_TEAM", _cfg.get("team", ""))
BUNDLE = os.environ.get("QK_BUNDLE", _cfg.get("wdaBundle", ""))
if not TEAM or not BUNDLE:
    raise SystemExit("请先在 config.json 里填 team（苹果开发者团队 ID）和 wdaBundle（WDA 包名），参考 config.example.json")
CHECK_EVERY = 5

LOGS.mkdir(exist_ok=True)
procs = {}  # 名字 -> Popen
last_start = {}  # 名字 -> 上次启动时间，防止狂重启
fails = {}  # 设备 -> WDA 连续检查失败次数


def log(msg):
    line = time.strftime("%H:%M:%S ") + msg
    print(line, flush=True)
    with open(LOGS / "qk-run.log", "a") as f:
        f.write(line + "\n")


def alive_http(url, timeout=3):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status < 500
    except Exception:
        return False


def port_of(url):
    return urlparse(url).port


def start(name, cmd, cwd=None, cooldown=20):
    if time.time() - last_start.get(name, 0) < cooldown:
        return
    old = procs.get(name)
    if old and old.poll() is None:
        old.terminate()
        try:
            old.wait(5)
        except subprocess.TimeoutExpired:
            old.kill()
    out = open(LOGS / f"{name}.log", "a")
    procs[name] = subprocess.Popen(cmd, cwd=cwd, stdout=out, stderr=subprocess.STDOUT)
    last_start[name] = time.time()
    log(f"启动 {name}")


def free_port(port):
    # 端口被别的进程（比如上一个看门狗留下的转发）占着，就先关掉它
    r = subprocess.run(["lsof", "-ti", f"tcp:{port}", "-sTCP:LISTEN"], capture_output=True, text=True)
    for pid in r.stdout.split():
        if int(pid) != os.getpid():
            subprocess.run(["kill", pid])
    if r.stdout.strip():
        time.sleep(0.5)


def forward(nm, host_port, phone_port, udid, cooldown):
    if time.time() - last_start.get(nm, 0) < cooldown:
        return
    old = procs.get(nm)
    if old and old.poll() is None:
        old.terminate()
        try:
            old.wait(3)
        except subprocess.TimeoutExpired:
            old.kill()
    free_port(host_port)
    start(nm, [str(IOS), "forward", str(host_port), str(phone_port), "--udid", udid], cooldown=0)


def wda_running(udid):
    return subprocess.run(["pgrep", "-f", f"xcodebuild test-without-building.*id={udid}"], capture_output=True).returncode == 0


def start_wda(dev_id, udid):
    subprocess.run(["pkill", "-f", f"xcodebuild test-without-building.*id={udid}"])
    time.sleep(1)
    start(f"{dev_id}-wda", ["xcodebuild", "test-without-building", "-project", "WebDriverAgent.xcodeproj",
               "-scheme", "WebDriverAgentRunner", "-destination", f"id={udid}",
               "-derivedDataPath", str(HOME / "wda-dd"), f"DEVELOPMENT_TEAM={TEAM}",
               f"PRODUCT_BUNDLE_IDENTIFIER={BUNDLE}"],
          cwd=HOME / "WebDriverAgent", cooldown=0)
    fails[dev_id] = 0


def connected_udids():
    try:
        out = subprocess.run([str(IOS), "list", "--details"], capture_output=True, text=True, timeout=10).stdout
        for line in out.splitlines():
            if line.startswith("{") and "deviceList" in line:
                return {d["Udid"] for d in json.loads(line)["deviceList"] if d.get("ConnectionType") == "USB"}
    except Exception:
        pass
    return set()


def capture_running(capture_id):
    r = subprocess.run(["pgrep", "-f", f"QKCapture.*{capture_id}"], capture_output=True)
    return r.returncode == 0


def check_device(dev_id, dev, usb):
    udid = dev.get("udid")
    if not udid:
        return
    if udid not in usb:
        log(f"{dev_id}：USB 上没看到手机，跳过（检查数据线）")
        return
    wda_port, mjpeg_port = port_of(dev["wda"]), port_of(dev["mjpeg"])

    # 2. USB 端口转发：进程没了就重起（起之前清掉占端口的旧进程）
    restarted = False
    for nm, host_port, phone_port in ((f"{dev_id}-fwd-wda", wda_port, 8100), (f"{dev_id}-fwd-mjpeg", mjpeg_port, 9100)):
        p = procs.get(nm)
        if not p or p.poll() is not None:
            forward(nm, host_port, phone_port, udid, cooldown=5)
            restarted = True
    if restarted:
        time.sleep(1)

    # 1. WDA：控制端进程没在跑（被划掉、崩了、上个看门狗留下的也算），马上重启
    nm = f"{dev_id}-wda"
    if not wda_running(udid):
        if time.time() - last_start.get(nm, 0) > 15:
            log(f"{dev_id}：控制端没在运行，马上启动")
            start_wda(dev_id, udid)
        return
    if alive_http(dev["wda"] + "/status", timeout=5):
        fails[dev_id] = 0
    else:
        fails[dev_id] = fails.get(dev_id, 0) + 1
        # 控制端在跑但连不上：多半是手机重连后转发失效，先重启转发（很便宜）
        for fnm, host_port, phone_port in ((f"{dev_id}-fwd-wda", wda_port, 8100), (f"{dev_id}-fwd-mjpeg", mjpeg_port, 9100)):
            forward(fnm, host_port, phone_port, udid, cooldown=8)
        time.sleep(2)
        if alive_http(dev["wda"] + "/status", timeout=5):
            fails[dev_id] = 0
            log(f"{dev_id}：重启转发后恢复")
            return
        # 连续 6 次（约 40 秒）都不通，并且离上次启动超过 90 秒（刚启动可能在等解锁），才重启控制端
        if fails[dev_id] >= 6 and time.time() - last_start.get(nm, 0) > 90:
            log(f"{dev_id}：控制端卡住，重启")
            start_wda(dev_id, udid)

    # 3. 高帧率采集（可选）
    if dev.get("capture") and dev.get("captureId") and not capture_running(dev["captureId"]):
        nm = f"{dev_id}-capture"
        if time.time() - last_start.get(nm, 0) >= 20:
            logf = str(LOGS / f"{nm}.log")
            subprocess.run(["open", "-n", str(CAPTURE_APP), "--stdout", logf, "--stderr", logf, "--args",
                            "serve", dev["captureId"], str(port_of(dev["capture"])), "0.4", "0.5"])
            last_start[nm] = time.time()
            log(f"启动 {nm}")


def main():
    log("群控看门狗开始运行")
    while True:
        # 4. 网页控制台
        if not alive_http("http://127.0.0.1:8800/"):
            start("panel", ["node", "server.js"], cwd=PANEL, cooldown=10)
        try:
            devices = json.loads((PANEL / "devices.json").read_text())
        except Exception as e:
            log(f"devices.json 读不了：{e}")
            devices = {}
        usb = connected_udids()
        for dev_id, dev in devices.items():
            try:
                check_device(dev_id, dev, usb)
            except Exception as e:
                log(f"{dev_id} 检查出错：{e}")
        time.sleep(CHECK_EVERY)


if __name__ == "__main__":
    main()
