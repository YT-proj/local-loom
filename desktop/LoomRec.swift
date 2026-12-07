// loom-rec: native screen recorder for Local Loom (ScreenCaptureKit, macOS 13+).
// Records one display plus system sound to a .mov, leaves out Local Loom's own windows,
// and logs mouse clicks for automatic zooms. Camera and microphone stay in the browser.
//
//   loom-rec status                  -> {"permission":true}
//   loom-rec request                 -> asks macOS for Screen Recording permission
//   loom-rec displays                -> {"displays":[{"id":1,"name":"Built-in","width":3024,"height":1964,"main":true}]}
//   loom-rec record --out f.mov [--display id|cursor] [--no-audio]
//       stdin:  pause | resume | stop      (one per line)
//       stdout: {"event":"started","epoch":<ms of first frame>,"width":..,"height":..}
//               {"event":"click","t":<recording seconds>,"x":0..1,"y":0..1}
//               {"event":"stopped","seconds":..}
//               {"event":"error","message":".."}

import AppKit
import AVFoundation
import CoreMedia
import Foundation
import ScreenCaptureKit

let out = FileHandle.standardOutput
let outLock = NSLock()
func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
    outLock.lock()
    out.write(data)
    out.write(Data("\n".utf8))
    outLock.unlock()
}
func die(_ msg: String) -> Never {
    emit(["event": "error", "message": msg])
    exit(1)
}

func displayName(_ id: CGDirectDisplayID) -> String {
    for s in NSScreen.screens {
        if let n = s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber, n.uint32Value == id {
            return s.localizedName
        }
    }
    return "Display"
}

func pixelSize(_ id: CGDirectDisplayID, fallback: (Int, Int)) -> (Int, Int) {
    if let mode = CGDisplayCopyDisplayMode(id) { return (mode.pixelWidth, mode.pixelHeight) }
    return fallback
}

// Mouse position in global top-left coordinates (points).
func mouseTopLeft() -> CGPoint {
    let p = NSEvent.mouseLocation
    let mainH = CGDisplayBounds(CGMainDisplayID()).height
    return CGPoint(x: p.x, y: mainH - p.y)
}

func shouldHide(_ w: SCWindow) -> Bool {
    let title = w.title ?? ""
    if title.contains("Local Loom") { return true }
    // Chrome's floating controls window shows the page address as its title.
    let app = w.owningApplication?.bundleIdentifier ?? ""
    if app.contains("chrome") || app.contains("Chrome") {
        if title.contains("localhost:") || title.contains("127.0.0.1:") { return true }
    }
    return false
}

final class Recorder: NSObject, SCStreamOutput, SCStreamDelegate {
    let url: URL
    let display: SCDisplay
    let withAudio: Bool
    var stream: SCStream?
    var writer: AVAssetWriter!
    var videoIn: AVAssetWriterInput!
    var audioIn: AVAssetWriterInput?
    let q = DispatchQueue(label: "loom.rec.samples")
    var started = false
    var sessionStart = CMTime.invalid
    var lastPTS = CMTime.invalid
    var paused = false
    var pausedAt = CMTime.invalid
    var needOffset = false
    var offset = CMTime.zero
    var hidden: Set<CGWindowID> = []
    var width = 0
    var height = 0
    var stopping = false

    init(url: URL, display: SCDisplay, withAudio: Bool) {
        self.url = url
        self.display = display
        self.withAudio = withAudio
    }

    func start() async throws {
        let (pw, ph) = pixelSize(display.displayID, fallback: (display.width * 2, display.height * 2))
        // H.264 tops out near 4K; scale bigger displays down, keep even sizes.
        let scale = min(1.0, 3840.0 / Double(max(pw, ph)))
        width = Int((Double(pw) * scale) / 2) * 2
        height = Int((Double(ph) * scale) / 2) * 2

        try? FileManager.default.removeItem(at: url)
        writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        writer.movieFragmentInterval = CMTime(seconds: 2, preferredTimescale: 600) // a crash leaves a playable file
        let bitrate = min(25_000_000, max(6_000_000, Int(Double(width * height) * 30 * 0.1)))
        videoIn = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: bitrate,
                AVVideoExpectedSourceFrameRateKey: 30,
                AVVideoMaxKeyFrameIntervalKey: 60,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
            ],
        ])
        videoIn.expectsMediaDataInRealTime = true
        writer.add(videoIn)
        if withAudio {
            let a = AVAssetWriterInput(mediaType: .audio, outputSettings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 48000,
                AVNumberOfChannelsKey: 2,
                AVEncoderBitRateKey: 160_000,
            ])
            a.expectsMediaDataInRealTime = true
            writer.add(a)
            audioIn = a
        }

        let cfg = SCStreamConfiguration()
        cfg.width = width
        cfg.height = height
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: 30)
        cfg.queueDepth = 6
        cfg.showsCursor = true
        cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        cfg.colorSpaceName = CGColorSpace.sRGB
        if withAudio {
            cfg.capturesAudio = true
            cfg.sampleRate = 48000
            cfg.channelCount = 2
            cfg.excludesCurrentProcessAudio = true
        }
        let filter = try await makeFilter()
        let s = SCStream(filter: filter, configuration: cfg, delegate: self)
        try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: q)
        if withAudio { try s.addStreamOutput(self, type: .audio, sampleHandlerQueue: q) }
        stream = s
        try await s.startCapture()
    }

    func makeFilter() async throws -> SCContentFilter {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let hide = content.windows.filter(shouldHide)
        hidden = Set(hide.map { $0.windowID })
        return SCContentFilter(display: display, excludingWindows: hide)
    }

    // Windows come and go (the floating controls open after the start), so check now and then.
    func refreshFilter() async {
        guard let s = stream, !stopping,
              let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) else { return }
        let hide = content.windows.filter(shouldHide)
        let ids = Set(hide.map { $0.windowID })
        if ids == hidden { return }
        hidden = ids
        try? await s.updateContentFilter(SCContentFilter(display: display, excludingWindows: hide))
    }

    func retimed(_ sb: CMSampleBuffer) -> CMSampleBuffer? {
        if offset == .zero { return sb }
        var count: CMItemCount = 0
        CMSampleBufferGetSampleTimingInfoArray(sb, entryCount: 0, arrayToFill: nil, entriesNeededOut: &count)
        var info = [CMSampleTimingInfo](repeating: CMSampleTimingInfo(), count: count)
        CMSampleBufferGetSampleTimingInfoArray(sb, entryCount: count, arrayToFill: &info, entriesNeededOut: &count)
        for i in 0..<count {
            info[i].presentationTimeStamp = CMTimeSubtract(info[i].presentationTimeStamp, offset)
            if info[i].decodeTimeStamp.isValid { info[i].decodeTimeStamp = CMTimeSubtract(info[i].decodeTimeStamp, offset) }
        }
        var outBuf: CMSampleBuffer?
        CMSampleBufferCreateCopyWithNewTiming(allocator: nil, sampleBuffer: sb, sampleTimingEntryCount: count,
                                              sampleTimingArray: &info, sampleBufferOut: &outBuf)
        return outBuf
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard sb.isValid, !stopping else { return }
        if type == .screen {
            guard let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
                  let raw = atts.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete else { return }
        }
        let pts = sb.presentationTimeStamp
        if !started {
            guard type == .screen else { return }
            writer.startWriting()
            writer.startSession(atSourceTime: pts)
            sessionStart = pts
            started = true
            // Wall-clock time of this frame, so the browser's camera and microphone can be lined up.
            let lag = CMTimeGetSeconds(CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), pts))
            let epoch = (Date().timeIntervalSince1970 - max(0, lag)) * 1000
            emit(["event": "started", "epoch": epoch, "width": width, "height": height])
        }
        if CMTimeCompare(pts, sessionStart) < 0 { return }
        lastPTS = CMTimeMaximum(lastPTS.isValid ? lastPTS : pts, pts)
        if paused { return }
        if needOffset {
            offset = CMTimeAdd(offset, CMTimeSubtract(pts, pausedAt))
            needOffset = false
        }
        guard let buf = retimed(sb) else { return }
        if type == .screen {
            if videoIn.isReadyForMoreMediaData { videoIn.append(buf) }
        } else if let a = audioIn, a.isReadyForMoreMediaData {
            a.append(buf)
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        emit(["event": "error", "message": error.localizedDescription])
        finish()
    }

    // Seconds into the recording right now (pauses removed).
    func recordingSeconds() -> Double? {
        guard started, !paused else { return nil }
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        return CMTimeGetSeconds(CMTimeSubtract(CMTimeSubtract(now, sessionStart), offset))
    }

    func pause() {
        q.async {
            guard self.started, !self.paused else { return }
            self.paused = true
            self.pausedAt = CMClockGetTime(CMClockGetHostTimeClock())
        }
    }

    func resume() {
        q.async {
            guard self.paused else { return }
            self.paused = false
            self.needOffset = true
        }
    }

    func finish() {
        q.async {
            if self.stopping { return }
            self.stopping = true
            let s = self.stream
            Task {
                try? await s?.stopCapture()
                self.q.async {
                    guard self.started else {
                        emit(["event": "error", "message": "No screen frames were captured"])
                        exit(1)
                    }
                    self.videoIn.markAsFinished()
                    self.audioIn?.markAsFinished()
                    let secs = self.lastPTS.isValid ? CMTimeGetSeconds(CMTimeSubtract(CMTimeSubtract(self.lastPTS, self.sessionStart), self.offset)) : 0
                    self.writer.finishWriting {
                        if self.writer.status == .failed {
                            emit(["event": "error", "message": self.writer.error?.localizedDescription ?? "Could not save the recording"])
                            exit(1)
                        }
                        emit(["event": "stopped", "seconds": secs])
                        exit(0)
                    }
                }
            }
        }
    }
}

func arg(_ name: String) -> String? {
    let a = CommandLine.arguments
    guard let i = a.firstIndex(of: name), i + 1 < a.count else { return nil }
    return a[i + 1]
}

func record() async {
    guard let outPath = arg("--out") else { die("Usage: loom-rec record --out file.mov") }
    guard CGPreflightScreenCaptureAccess() else { die("Screen Recording permission is needed") }
    let content: SCShareableContent
    do {
        content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    } catch {
        die("Screen Recording permission is needed (\(error.localizedDescription))")
    }
    let want = arg("--display") ?? "cursor"
    var display: SCDisplay?
    if want == "cursor" {
        let m = mouseTopLeft()
        display = content.displays.first { CGDisplayBounds($0.displayID).contains(m) }
    } else if let id = UInt32(want) {
        display = content.displays.first { $0.displayID == id }
    }
    guard let d = display ?? content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
        die("No display found")
    }
    let rec = Recorder(url: URL(fileURLWithPath: outPath), display: d, withAudio: !CommandLine.arguments.contains("--no-audio"))
    do {
        try await rec.start()
    } catch {
        die("Could not start recording: \(error.localizedDescription)")
    }

    // Clicks, for automatic zooms. Mouse monitoring needs no extra permission.
    let bounds = CGDisplayBounds(d.displayID)
    DispatchQueue.main.async {
        NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown]) { _ in
            let p = mouseTopLeft()
            guard bounds.contains(p), let t = rec.recordingSeconds() else { return }
            emit(["event": "click", "t": (t * 1000).rounded() / 1000,
                  "x": Double((p.x - bounds.minX) / bounds.width), "y": Double((p.y - bounds.minY) / bounds.height)])
        }
        Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { _ in Task { await rec.refreshFilter() } }
    }

    // Commands on stdin. End of input means the server went away: save and stop.
    Thread.detachNewThread {
        while let line = readLine() {
            switch line.trimmingCharacters(in: .whitespaces) {
            case "pause": rec.pause()
            case "resume": rec.resume()
            case "stop": rec.finish(); return
            default: break
            }
        }
        rec.finish()
    }
}

let cmd = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""
switch cmd {
case "status":
    emit(["permission": CGPreflightScreenCaptureAccess()])
case "request":
    emit(["permission": CGRequestScreenCaptureAccess()])
case "displays":
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            let list: [[String: Any]] = content.displays.map { d in
                let (w, h) = pixelSize(d.displayID, fallback: (d.width, d.height))
                return ["id": d.displayID, "name": displayName(d.displayID), "width": w, "height": h, "main": d.displayID == CGMainDisplayID()]
            }
            emit(["displays": list])
            exit(0)
        } catch {
            die("Screen Recording permission is needed (\(error.localizedDescription))")
        }
    }
    RunLoop.main.run()
case "record":
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    Task { await record() }
    app.run()
default:
    die("Usage: loom-rec status | request | displays | record --out file.mov [--display id|cursor] [--no-audio]")
}
exit(0)
