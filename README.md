# iPhone 群控网页控制台

用一台 Mac 接一批 iPhone（USB），员工在自己电脑的浏览器里登录，**只能看到、只能操作分给自己的手机**。支持实时画面（USB 采集 30 帧左右）、键鼠操作、多台同步群控、自动滑屏、动作录制回放、文字分发、快捷短语、把电脑上的图片视频存进手机相册等。

不需要越狱。底层用的都是开源组件：

| 组件 | 作用 | 来源 |
|---|---|---|
| [WebDriverAgent](https://github.com/appium/WebDriverAgent)（WDA） | 跑在手机上的控制端：点击、滑动、输入、打开 App | Appium 开源项目，本仓库带了一个小补丁（`wda-patch/`） |
| [go-ios](https://github.com/danielpaulus/go-ios) | 在 Mac 上和 iPhone 通信：USB 端口转发、读 App 列表、开发者模式 | 开源，`setup.sh` 自动下载官方发布包 |
| `capture/`（QKCapture） | 高帧率画面：用 macOS 自带的 iPhone 屏幕采集（QuickTime 录 iPhone 屏幕的同一条 USB 通道） | 本仓库 |
| `panel/`（控制台） | 网页、账号权限、群控、任务 | 本仓库，Node.js，无第三方依赖 |
| `qk-run.py`（看门狗） | 一键启动所有组件，挂了自动重启 | 本仓库 |

```
员工浏览器（在家用 Tailscale 等组网）
        │  网页：登录、画面、操作、上传文件
        ▼
Mac（控制台 panel/server.js + 看门狗 qk-run.py）
        │  USB：go-ios 端口转发 → 手机上的 WDA（控制）
        │  USB：QKCapture 屏幕采集（画面）
        ▼
iPhone × N
```

## 需要准备
- 一台 Mac（Apple 芯片），装好 **Xcode** 和 **Node.js**（18 以上）。
- **苹果开发者账号**：免费 Apple ID 可以测试（签名 7 天过期、每个 App 最多 3 台手机）；正式用建议付费账号（99 美元/年，签名 1 年，每年可登记 100 台 iPhone）。
- 手机用数据线接 Mac，建议用带独立供电的 USB 集线器。
- **系统版本注意**：Xcode 27 已经不支持往 iOS 16 及更早的手机上部署。有老手机的话，Mac 要停在能跑 **Xcode 26** 的系统上（macOS 15.6 最高能装 Xcode 26.3）。

## 安装（第一次）
```bash
git clone <本仓库地址> qunkong && cd qunkong
cp config.example.json config.json     # 填 team（开发者团队 ID）、wdaBundle（自己起一个唯一包名）、signIdentity（开发证书名称）
bash scripts/setup.sh                  # 下载 go-ios、下载 WDA 并打补丁、编译采集程序
```
- 团队 ID 和证书名称可以用 `security find-identity -v -p codesigning` 查看；Xcode → 设置 → 账户 里要先登录 Apple ID。
- 第一次运行采集程序时，Mac 会弹“QKCapture 想访问摄像头”，点允许（苹果把采集 iPhone 屏幕算作摄像头权限，不会开电脑的摄像头）。

## 接入一台手机
1. 手机插 USB，在手机上点“信任此电脑”。
2. 查 UDID：`./go-ios/ios list --details`
3. 打开开发者模式：`./go-ios/ios devmode enable --udid <UDID>`（手机会重启，重启后按提示点“打开”）。
4. 签名编译 WDA：`bash scripts/build-wda.sh <UDID>`（第一次在手机上要到 设置 → 通用 → VPN与设备管理 里信任开发者）。
5. 查高帧率采集的设备 ID：`./capture/qkcapture list`
6. 在 `panel/devices.json` 里加一条（格式见 `panel/devices.example.json`）。每台手机用不同的本地端口：wda 用 18100、18101……，mjpeg 用 19100、19101……，capture 用 9200、9201……

## 启动
```bash
nohup python3 -I qk-run.py > logs/qk-run.out 2>&1 &
```
看门狗会按 `devices.json` 拉起并看住：网页控制台（8800 端口）、每台手机的 USB 转发、WDA、高帧率采集。每 5 秒检查一次，挂了自动重启（实测控制端退出后约 11 秒恢复）。日志在 `logs/`，员工的每次操作记在 `logs/actions.log`。

打开 `http://<这台 Mac 的 IP>:8800`。第一次启动会从 `panel/users.example.json` 生成 `panel/users.json`，**马上用 admin 登录，在“管理”里改掉所有密码**。

## 功能
- **多屏墙**：左边每台手机一张缩略图，绿点表示在线；点卡片打开，勾选或 Ctrl+点选中多台；可按标签筛选。
- **大屏操作**：点击、拖动滑动（横向拖动不等松手就翻页）、按住长按、右键返回、滚轮滚动、方向键滑动、Esc 回桌面、直接打字输入（中文用输入框）。上一台/下一台：Ctrl+←→ 或 PageUp/PageDown。
- **同步群控**：打开开关后，大屏上的操作同时发给所有选中的手机。
- **按键**：返回、Home、多任务、锁屏、亮屏、音量、截图到电脑。
- **App**：读出手机上的 App 列表，打开或关闭，常用 App 一键打开。
- **剪贴板**：发到手机剪贴板、读取手机剪贴板（iOS 只允许前台 App 读写剪贴板，所以操作时手机会闪一下）。
- **文件 → 手机相册**：选文件或直接拖到手机画面上，文件先传到 Mac，再通过 USB 存进手机“照片”。可以每台都存，也可以按顺序分发。第一次手机会弹“允许添加到照片”。
- **快捷短语**（Alt+1~9）、**动作录制和回放**、**文字分发**、**自动滑屏**（间隔和位置都带随机）、**执行列表**。
- **管理页**（管理员）：给手机改名、打标签、看状态，管理账号，勾选每个员工分到哪些手机。

## 已知限制
- 操作延迟：点击约 0.5 秒，滑动约 0.8 秒。这是苹果自动化框架（XCTest）合成手势的固定开销，商业群控软件也在 1 秒左右。
- 画面：USB 采集最高 60 帧，默认限制在 30 帧（每人看一台约 2MB/s）。采集期间手机状态栏会显示 9:41，这是苹果录屏模式的正常现象。
- **不要在手机的多任务界面里划掉 WebDriverAgentRunner**，它就是控制端（划掉了看门狗会自动拉起，约十几秒）。
- 锁屏后有密码的手机要人工解锁；建议测试机把自动锁定设成“永不”。
- 控制台是 HTTP，只适合内网或 Tailscale 这类私有网络，不要直接暴露到公网。
- 还没做：安装 IPA。

## 目录
```
qk-run.py              看门狗（一键启动、自动恢复）
config.example.json    签名配置示例（复制为 config.json，不要上传）
panel/                 网页控制台（server.js、index.html、示例配置）
capture/               高帧率采集程序源码（Swift）
wda-patch/             给 WebDriverAgent 的补丁：/wda/qk/upload、/wda/qk/saveMedia
scripts/               安装和编译脚本
```

## 风险提醒
各内容平台都在打击群控和批量自动化操作，用户协议也普遍禁止。请自行评估账号风险，遵守平台规则和当地法律。
