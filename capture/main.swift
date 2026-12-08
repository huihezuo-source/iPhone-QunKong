// iPhone 高帧率画面采集（USB）
// 原理：macOS 自带的 iPhone 屏幕采集（QuickTime 录 iPhone 屏幕用的同一条 USB 视频通道），
// 打开 CoreMediaIO 的“允许屏幕采集设备”开关后，插着 USB 的 iPhone 会变成一个视频采集设备。
// 本程序把画面缩小、压成 JPEG，用 MJPEG 流在 HTTP 上发出去，浏览器 <img> 直接能看。
//
// 用法：qkcapture list
//       qkcapture serve <设备uniqueID或名字关键字> <端口> [缩放=0.4] [JPEG质量=0.5]
import AVFoundation
import CoreImage
import CoreMediaIO
import Foundation
import Network

setvbuf(stdout, nil, _IOLBF, 0)

func allowScreenCaptureDevices() {
    var prop = CMIOObjectPropertyAddress(
        mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
        mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
        mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
    var allow: UInt32 = 1
    CMIOObjectSetPropertyData(CMIOObjectID(kCMIOObjectSystemObject), &prop, 0, nil,
                              UInt32(MemoryLayout<UInt32>.size), &allow)
}

func iPhoneDevices() -> [AVCaptureDevice] {
    AVCaptureDevice.DiscoverySession(deviceTypes: [.external], mediaType: .muxed, position: .unspecified).devices
}

func waitForDevices(seconds: Double) -> [AVCaptureDevice] {
    let end = Date().addingTimeInterval(seconds)
    var list: [AVCaptureDevice] = []
    while Date() < end {
        list = iPhoneDevices()
        if !list.isEmpty { break }
        RunLoop.current.run(until: Date().addingTimeInterval(0.3))
    }
    // 多等一会儿，让其他手机也出现
    RunLoop.current.run(until: Date().addingTimeInterval(1.0))
    return iPhoneDevices()
}

final class Streamer: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    let scale: CGFloat, quality: CGFloat
    let ci = CIContext(options: [.useSoftwareRenderer: false])
    let lock = NSLock()
    var latest: Data?
    var lastSent = Date.distantPast
    var minGap: TimeInterval = 1.0 / 30 // 最高帧率上限，省带宽和 CPU
    var lastPixel: CVPixelBuffer? // 最新一帧原图，给缩略图用（只存引用，不压缩，几乎不费 CPU）
    var frameNo = 0
    var clients: [NWConnection] = []
    var stat = (frames: 0, since: Date())

    init(scale: CGFloat, quality: CGFloat) { self.scale = scale; self.quality = quality }

    func captureOutput(_ output: AVCaptureOutput, didOutput sb: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let px = CMSampleBufferGetImageBuffer(sb) else { return }
        lock.lock(); lastPixel = px; let watching = !clients.isEmpty; lock.unlock()
        if !watching { return } // 没人看就不压画面，省 CPU
        let now = Date(); if now.timeIntervalSince(lastSent) < minGap { return }; lastSent = now
        var img = CIImage(cvPixelBuffer: px)
        if scale < 0.999 { img = img.transformed(by: CGAffineTransform(scaleX: scale, y: scale)) }
        guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
              let jpg = ci.jpegRepresentation(of: img, colorSpace: cs,
                  options: [CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): quality])
        else { return }
        lock.lock(); latest = jpg; frameNo += 1; let cl = clients; lock.unlock()
        let head = "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: \(jpg.count)\r\n\r\n".data(using: .utf8)!
        for c in cl { c.send(content: head + jpg + "\r\n".data(using: .utf8)!, completion: .contentProcessed { [weak self] err in
            if err != nil { c.cancel(); self?.lock.lock(); self?.clients.removeAll { $0 === c }; self?.lock.unlock() } }) }
        stat.frames += 1
        let dt = Date().timeIntervalSince(stat.since)
        if dt >= 5 {
            let w = CVPixelBufferGetWidth(px), h = CVPixelBufferGetHeight(px)
            print(String(format: "采集 %.1f 帧/秒，原始 %dx%d，每帧 %d KB，观看人数 %d",
                         Double(stat.frames) / dt, w, h, jpg.count / 1024, cl.count))
            stat = (0, Date())
        }
    }

    // 缩略图：按需把最新一帧压成小 JPEG（多屏墙用，1–2 秒取一次）
    func snapshot(scale sc: CGFloat) -> Data? {
        lock.lock(); let px = lastPixel; lock.unlock()
        guard let px else { return nil }
        let img = CIImage(cvPixelBuffer: px).transformed(by: CGAffineTransform(scaleX: sc, y: sc))
        guard let cs = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        return ci.jpegRepresentation(of: img, colorSpace: cs,
            options: [CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.5])
    }

    func serve(port: UInt16) throws {
        let listener = try NWListener(using: .tcp, on: NWEndpoint.Port(rawValue: port)!)
        listener.newConnectionHandler = { [weak self] conn in
            guard let self else { return }
            conn.start(queue: .global())
            conn.receive(minimumIncompleteLength: 1, maximumLength: 8192) { data, _, _, _ in
                let req = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                let path = req.split(separator: " ").dropFirst().first.map(String.init) ?? "/"
                if path.hasPrefix("/snap") {
                    // /snap?s=0.22 返回一张缩略图
                    var sc: CGFloat = 0.22
                    if let q = path.split(separator: "=").last, let v = Double(q), v > 0.05, v <= 1 { sc = CGFloat(v) }
                    let body = self.snapshot(scale: sc) ?? Data()
                    let code = body.isEmpty ? "503 Service Unavailable" : "200 OK"
                    let h = "HTTP/1.1 \(code)\r\nContent-Type: image/jpeg\r\nContent-Length: \(body.count)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
                    conn.send(content: h.data(using: .utf8)! + body, completion: .contentProcessed { _ in conn.cancel() })
                    return
                }
                let hdr = "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=frame\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n"
                conn.send(content: hdr.data(using: .utf8), completion: .contentProcessed { _ in })
                self.lock.lock(); self.clients.append(conn); self.lock.unlock()
            }
            conn.stateUpdateHandler = { st in
                switch st {
                case .failed, .cancelled:
                    self.lock.lock(); self.clients.removeAll { $0 === conn }; self.lock.unlock()
                default: break
                }
            }
        }
        listener.start(queue: .global())
    }
}

let args = CommandLine.arguments
allowScreenCaptureDevices()

if args.count >= 2 && args[1] == "list" {
    for d in waitForDevices(seconds: 6) {
        print("\(d.uniqueID)\t\(d.localizedName)\t\(d.modelID)")
    }
    exit(0)
}

guard args.count >= 4, args[1] == "serve", let port = UInt16(args[3]) else {
    print("用法：qkcapture list | qkcapture serve <设备ID或名字> <端口> [缩放] [质量]"); exit(2)
}
let key = args[2]
let scale = CGFloat(Double(args.count > 4 ? args[4] : "0.4") ?? 0.4)
let quality = CGFloat(Double(args.count > 5 ? args[5] : "0.5") ?? 0.5)

let devices = waitForDevices(seconds: 8)
guard let dev = devices.first(where: { $0.uniqueID == key || $0.localizedName.localizedCaseInsensitiveContains(key) }) else {
    print("没找到设备 \(key)，现有：\(devices.map { "\($0.uniqueID) \($0.localizedName)" })"); exit(1)
}

print("摄像头权限状态（0未定 1受限 2拒绝 3允许）：\(AVCaptureDevice.authorizationStatus(for: .video).rawValue)")
if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined {
    let sem = DispatchSemaphore(value: 0)
    AVCaptureDevice.requestAccess(for: .video) { ok in print("申请权限结果：\(ok)"); sem.signal() }
    sem.wait()
}
let session = AVCaptureSession()
let input = try AVCaptureDeviceInput(device: dev)
session.addInput(input)
// 选帧率最高的格式（iPhone 一般 30 或 60）
var best: (AVCaptureDevice.Format, Double)?
for f in dev.formats {
    let fr = f.videoSupportedFrameRateRanges.map { $0.maxFrameRate }.max() ?? 0
    let d = CMVideoFormatDescriptionGetDimensions(f.formatDescription)
    print("可用格式 \(d.width)x\(d.height) 最高 \(fr) 帧")
    if best == nil || fr > best!.1 { best = (f, fr) }
}
if let (f, fr) = best, fr > 0 {
    try? dev.lockForConfiguration()
    dev.activeFormat = f
    dev.activeVideoMinFrameDuration = CMTime(value: 1, timescale: CMTimeScale(fr))
    dev.unlockForConfiguration()
    print("用最高帧率 \(fr)")
}
let out = AVCaptureVideoDataOutput()
out.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
out.alwaysDiscardsLateVideoFrames = true
let streamer = Streamer(scale: scale, quality: quality)
if args.count > 6, let f = Double(args[6]), f > 0 { streamer.minGap = 1.0 / f }
out.setSampleBufferDelegate(streamer, queue: DispatchQueue(label: "frames"))
session.addOutput(out)
try streamer.serve(port: port)
session.startRunning()
print("开始采集 \(dev.localizedName)（\(dev.uniqueID)），画面流 http://0.0.0.0:\(port)/")
RunLoop.main.run()
