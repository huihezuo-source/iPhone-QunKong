#!/bin/bash
# 编译高帧率采集程序，并用 config.json 里的 signIdentity 签名（用开发者证书签，重新编译后摄像头权限不会丢）
set -e
cd "$(dirname "$0")/.."
SIGN=$(python3 -c "import json;print(json.load(open('config.json')).get('signIdentity',''))")
cd capture
swiftc -O -o qkcapture main.swift
rm -rf QKCapture.app && mkdir -p QKCapture.app/Contents/MacOS
cp qkcapture QKCapture.app/Contents/MacOS/QKCapture && cp Info.plist QKCapture.app/Contents/Info.plist
if [ -n "$SIGN" ]; then codesign -s "$SIGN" --force --deep QKCapture.app; else codesign -s - --force --deep QKCapture.app; echo "提示：没填 signIdentity，用了临时签名，每次重新编译都要重新允许摄像头权限"; fi
echo "已编译 capture/QKCapture.app"
