// Local Loom menu bar app: keeps the local server running, adds global shortcuts
// and shows the recording timer in the menu bar. Recording and editing still
// happen in Chrome; this app just drives it.

import AppKit
import Carbon.HIToolbox

let port = 4317
let base = "http://localhost:\(port)"
let loginAgentLabel = "local.loom.menubar"

struct RemoteState: Decodable {
    var clients = 0
    var recording = false
    var paused = false
    var elapsed = 0.0
}

final class LoomApp: NSObject, NSApplicationDelegate, NSMenuDelegate {
    static var shared: LoomApp!

    let root: String
    var status: NSStatusItem!
    var server: Process?
    var state = RemoteState()
    var serverUp = false
    var hotKeyRefs: [EventHotKeyRef?] = []
    var hotKeysOK = true
    var logHandle: FileHandle?

    override init() {
        root = Bundle.main.object(forInfoDictionaryKey: "LoomRoot") as? String ?? ""
        super.init()
    }

    // MARK: Lifecycle

    func applicationDidFinishLaunching(_ notification: Notification) {
        LoomApp.shared = self
        status = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        let menu = NSMenu()
        menu.delegate = self
        status.menu = menu
        updateButton()
        registerHotKeys()
        ensureServer(then: nil)
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.poll() }
    }

    func applicationWillTerminate(_ notification: Notification) {
        server?.terminate()
    }

    // MARK: Server

    func findTool(_ name: String) -> String? {
        for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
            let p = "\(dir)/\(name)"
            if FileManager.default.isExecutableFile(atPath: p) { return p }
        }
        // Fall back to the login shell's PATH (nvm, asdf and friends).
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-lc", "command -v \(name)"]
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return nil }
        p.waitUntilExit()
        let s = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return s.isEmpty ? nil : s
    }

    func request(_ path: String, method: String = "GET", body: [String: Any]? = nil,
                 done: @escaping (Data?, Int) -> Void) {
        var req = URLRequest(url: URL(string: base + path)!)
        req.httpMethod = method
        req.timeoutInterval = 2
        if let body = body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        URLSession.shared.dataTask(with: req) { data, resp, _ in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            DispatchQueue.main.async { done(data, code) }
        }.resume()
    }

    func ensureServer(then: (() -> Void)?) {
        request("/api/info") { _, code in
            if code == 200 {
                self.serverUp = true
                then?()
                return
            }
            self.startServer()
            self.waitForServer(tries: 40, then: then)
        }
    }

    func waitForServer(tries: Int, then: (() -> Void)?) {
        request("/api/info") { _, code in
            if code == 200 {
                self.serverUp = true
                then?()
            } else if tries > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.waitForServer(tries: tries - 1, then: then) }
            } else {
                self.alert("Local Loom could not start",
                           "See the log at ~/Library/Logs/Local Loom.log. Node.js and ffmpeg (brew install ffmpeg) are required.")
            }
        }
    }

    func startServer() {
        if let s = server, s.isRunning { return }
        guard let node = findTool("node") else {
            alert("Node.js not found", "Install Node.js from https://nodejs.org, then reopen Local Loom.")
            return
        }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = [root + "/server.js"]
        p.currentDirectoryURL = URL(fileURLWithPath: root)
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:" + (env["PATH"] ?? "")
        env["PORT"] = String(port)
        if let ff = findTool("ffmpeg") { env["FFMPEG"] = ff }
        if let fp = findTool("ffprobe") { env["FFPROBE"] = fp }
        p.environment = env
        let logURL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Local Loom.log")
        if !FileManager.default.fileExists(atPath: logURL.path) {
            FileManager.default.createFile(atPath: logURL.path, contents: nil)
        }
        if let h = try? FileHandle(forWritingTo: logURL) {
            h.seekToEndOfFile()
            logHandle = h
            p.standardOutput = h
            p.standardError = h
        }
        p.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async { self?.serverUp = false }
        }
        do {
            try p.run()
            server = p
        } catch {
            alert("Local Loom could not start", error.localizedDescription)
        }
    }

    // MARK: State

    func poll() {
        request("/api/remote/state") { data, code in
            let was = self.state.recording
            if code == 200, let d = data, let s = try? JSONDecoder().decode(RemoteState.self, from: d) {
                self.state = s
                self.serverUp = true
            } else {
                self.state = RemoteState()
                self.serverUp = false
            }
            // Recording just finished: bring Chrome forward to show the editor.
            if was && !self.state.recording { self.focusChrome(fallbackOpen: false) }
            self.updateButton()
        }
    }

    func updateButton() {
        guard let button = status.button else { return }
        let symbol: String
        if state.recording { symbol = state.paused ? "pause.circle.fill" : "record.circle.fill" }
        else { symbol = "record.circle" }
        let img = NSImage(systemSymbolName: symbol, accessibilityDescription: "Local Loom")
        img?.isTemplate = !state.recording
        button.image = img
        button.contentTintColor = state.recording ? (state.paused ? .systemOrange : .systemRed) : nil
        button.imagePosition = .imageLeading
        if state.recording {
            let t = Int(state.elapsed)
            button.attributedTitle = NSAttributedString(
                string: String(format: " %d:%02d", t / 60, t % 60),
                attributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 12.5, weight: .medium)])
        } else {
            button.title = ""
        }
        button.toolTip = state.recording ? "Recording: ⌥⇧L to finish, ⌥⇧P to pause" : "Local Loom: ⌥⇧L to record"
    }

    // MARK: Menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        @discardableResult func item(_ title: String, _ action: Selector?, key: String = "", mods: NSEvent.ModifierFlags = [.option, .shift]) -> NSMenuItem {
            let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
            i.keyEquivalentModifierMask = mods
            i.target = self
            menu.addItem(i)
            return i
        }
        if state.recording {
            let t = Int(state.elapsed)
            let head = NSMenuItem(title: String(format: "%@ %d:%02d", state.paused ? "Paused" : "Recording", t / 60, t % 60), action: nil, keyEquivalent: "")
            head.isEnabled = false
            menu.addItem(head)
            item("Finish Recording", #selector(primaryAction), key: "l")
            item(state.paused ? "Resume" : "Pause", #selector(pauseAction), key: "p")
        } else {
            item("New Recording", #selector(primaryAction), key: "l")
        }
        menu.addItem(.separator())
        item("Open Library", #selector(openLibrary)).isEnabled = !state.recording
        item("Show Recordings in Finder", #selector(showFolder))
        menu.addItem(.separator())
        let login = item("Open at Login", #selector(toggleLogin))
        login.state = loginEnabled ? .on : .off
        if !hotKeysOK {
            let warn = NSMenuItem(title: "Shortcuts unavailable (in use by another app)", action: nil, keyEquivalent: "")
            warn.isEnabled = false
            menu.addItem(warn)
        }
        if !serverUp {
            let warn = NSMenuItem(title: "Server not running", action: nil, keyEquivalent: "")
            warn.isEnabled = false
            menu.addItem(warn)
        }
        menu.addItem(.separator())
        item("Quit Local Loom", #selector(quit), key: "q", mods: .command)
    }

    // MARK: Actions

    /// ⌥⇧L: open the recorder; press again while it is showing to start; while recording, finish.
    @objc func primaryAction() {
        if state.recording {
            command("finish") { _ in }
            return
        }
        ensureServer {
            self.command("record") { delivered in
                if delivered { self.focusChrome(fallbackOpen: true) }
                else { self.openInChrome("#/record") }
            }
        }
    }

    @objc func pauseAction() {
        if state.recording { command("pause") { _ in } }
    }

    @objc func openLibrary() {
        ensureServer {
            self.command("library") { delivered in
                if delivered { self.focusChrome(fallbackOpen: true) }
                else { self.openInChrome("#/") }
            }
        }
    }

    @objc func showFolder() {
        let lib = URL(fileURLWithPath: root).appendingPathComponent("library")
        try? FileManager.default.createDirectory(at: lib, withIntermediateDirectories: true)
        NSWorkspace.shared.open(lib)
    }

    @objc func quit() {
        if state.recording {
            let a = NSAlert()
            a.messageText = "A recording is in progress"
            a.informativeText = "Finish it first, or quit anyway (the browser keeps recording, but shortcuts will stop working)."
            a.addButton(withTitle: "Cancel")
            a.addButton(withTitle: "Quit Anyway")
            NSApp.activate(ignoringOtherApps: true)
            if a.runModal() == .alertFirstButtonReturn { return }
        }
        NSApp.terminate(nil)
    }

    func command(_ cmd: String, done: @escaping (Bool) -> Void) {
        request("/api/remote/command", method: "POST", body: ["cmd": cmd]) { data, code in
            var delivered = false
            if code == 200, let d = data,
               let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
                delivered = j["delivered"] as? Bool ?? false
            }
            done(delivered)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.poll() }
        }
    }

    func openInChrome(_ hash: String) {
        let url = "\(base)/\(hash)"
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        // A dedicated app-style window, without tabs or address bar.
        p.arguments = ["-na", "Google Chrome", "--args", "--app=\(url)"]
        p.terminationHandler = { proc in
            if proc.terminationStatus != 0 {
                DispatchQueue.main.async { NSWorkspace.shared.open(URL(string: url)!) }
            }
        }
        try? p.run()
    }

    /// Bring the Chrome window showing Local Loom to the front.
    func focusChrome(fallbackOpen: Bool) {
        let src = """
        tell application "Google Chrome"
          repeat with w in windows
            set i to 0
            repeat with t in tabs of w
              set i to i + 1
              if URL of t starts with "\(base)" or URL of t starts with "http://127.0.0.1:\(port)" then
                set active tab index of w to i
                set index of w to 1
                activate
                return true
              end if
            end repeat
          end repeat
        end tell
        return false
        """
        var err: NSDictionary?
        let result = NSAppleScript(source: src)?.executeAndReturnError(&err)
        if err != nil || result?.booleanValue != true {
            if fallbackOpen && err == nil { openInChrome("#/record") }
            else if let chrome = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome") {
                NSWorkspace.shared.openApplication(at: chrome, configuration: NSWorkspace.OpenConfiguration())
            }
        }
    }

    func alert(_ title: String, _ text: String) {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = text
        NSApp.activate(ignoringOtherApps: true)
        a.runModal()
    }

    // MARK: Open at login (a per-user LaunchAgent)

    var loginPlist: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents/\(loginAgentLabel).plist")
    }

    var loginEnabled: Bool { FileManager.default.fileExists(atPath: loginPlist.path) }

    @objc func toggleLogin() {
        if loginEnabled {
            try? FileManager.default.removeItem(at: loginPlist)
            return
        }
        let plist: [String: Any] = [
            "Label": loginAgentLabel,
            "ProgramArguments": ["/usr/bin/open", "-a", Bundle.main.bundlePath],
            "RunAtLoad": true,
        ]
        try? FileManager.default.createDirectory(at: loginPlist.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let data = try? PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0) {
            try? data.write(to: loginPlist)
        }
    }

    // MARK: Global shortcuts (Carbon hot keys need no Accessibility permission)

    func registerHotKeys() {
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, event, _ -> OSStatus in
            var hk = EventHotKeyID()
            GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                              nil, MemoryLayout<EventHotKeyID>.size, nil, &hk)
            DispatchQueue.main.async {
                if hk.id == 1 { LoomApp.shared.primaryAction() }
                if hk.id == 2 { LoomApp.shared.pauseAction() }
            }
            return noErr
        }, 1, &spec, nil, nil)
        let mods = UInt32(optionKey | shiftKey)
        for (id, code) in [(UInt32(1), kVK_ANSI_L), (UInt32(2), kVK_ANSI_P)] {
            var ref: EventHotKeyRef?
            let st = RegisterEventHotKey(UInt32(code), mods, EventHotKeyID(signature: OSType(0x4C4F4F4D), id: id),
                                         GetApplicationEventTarget(), 0, &ref)
            if st != noErr { hotKeysOK = false }
            hotKeyRefs.append(ref)
        }
        FileHandle.standardError.write("hotkeys registered: \(hotKeysOK)\n".data(using: .utf8)!)
    }
}

let app = NSApplication.shared
let delegate = LoomApp()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
