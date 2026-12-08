#!/bin/bash
# 一次性准备：下载 go-ios、下载 WebDriverAgent 并打上群控补丁、编译高帧率采集程序。
# 用法：在项目根目录运行  bash scripts/setup.sh
set -e
cd "$(dirname "$0")/.."
ROOT=$(pwd)

if [ ! -f config.json ]; then
  echo "先复制 config.example.json 为 config.json，填好 team、wdaBundle、signIdentity 再运行"; exit 1
fi

# 1. go-ios（开源 iPhone 工具，官方发布包，核对哈希）
if [ ! -x go-ios/ios ]; then
  echo "下载 go-ios v1.3.2 ..."
  curl -L --fail -o go-ios-mac.zip https://github.com/danielpaulus/go-ios/releases/download/v1.3.2/go-ios-mac.zip
  echo "100f225bfdd039081bcbdaf45029df3e67032673f3e0ca1fa3c050898c230c57  go-ios-mac.zip" | shasum -a 256 -c -
  unzip -o -q go-ios-mac.zip -d go-ios && rm go-ios-mac.zip
  xattr -dr com.apple.quarantine go-ios 2>/dev/null || true
fi

# 2. WebDriverAgent（手机上的控制端），打上群控补丁：分块上传文件、存进相册
if [ ! -d WebDriverAgent ]; then
  echo "下载 WebDriverAgent v16.15.3 ..."
  git clone -q --depth 1 --branch v16.15.3 https://github.com/appium/WebDriverAgent.git
  (cd WebDriverAgent && git apply "$ROOT/wda-patch/qunkong-wda.patch")
  echo "已打补丁"
fi

# 3. 高帧率采集程序 QKCapture.app
bash scripts/build-capture.sh

mkdir -p logs uploads
echo "准备完成。接下来：插上手机，运行  bash scripts/build-wda.sh <手机UDID>"
