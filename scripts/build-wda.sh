#!/bin/bash
# 给一台手机签名编译 WDA（第一次接入新手机时运行；手机要插 USB、解锁、打开开发者模式）
# 用法：bash scripts/build-wda.sh <手机UDID>
set -e
cd "$(dirname "$0")/.."
UDID=${1:?用法：bash scripts/build-wda.sh <手机UDID>}
TEAM=$(python3 -c "import json;print(json.load(open('config.json'))['team'])")
BUNDLE=$(python3 -c "import json;print(json.load(open('config.json'))['wdaBundle'])")
ROOT=$(pwd)
cd WebDriverAgent
xcodebuild build-for-testing -project WebDriverAgent.xcodeproj -scheme WebDriverAgentRunner \
  -destination "id=$UDID" -derivedDataPath "$ROOT/wda-dd" \
  -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
  DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_STYLE=Automatic PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE" | grep -E "error:|SUCCEEDED|FAILED"
