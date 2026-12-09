// Token Ledger · macOS 菜单栏挂件
//
// 形态：菜单栏右侧一个图标 + 今日 token 数；点开是菜单（今日/费用/环比/打开看板/退出）。
// 数据来源：http://127.0.0.1:7789/api/mini.txt（key=value 纯文本，免 JSON 依赖）
// 编译：swiftc -O TokenLedgerWidget.swift -o TokenLedgerWidget   （CI 的 macos runner 上做，用户机器无需 Xcode）
//
// 为什么用菜单栏而不是 Windows 版的浮动卡片：
//   macOS 的用户习惯是「菜单栏常驻 + 点击展开」，浮动卡片容易挡工作区、也容易和
//   「始终置顶」的别的应用打架；NSMenu 实现面小、稳定性高。

import Cocoa

let DEFAULT_PORT = 7789

final class Mini {
    var tokens: Double = 0
    var input: Double = 0
    var cache: Double = 0
    var output: Double = 0
    var events: Double = 0
    var exact: Double = 0
    var est: Double = 0
    var delta: Double? = nil
    var date: String = ""
    var tools: String = ""
    var hours: String = ""
    var enabled: Bool = true
    var online: Bool = false
}

func fmtTokens(_ v: Double) -> String {
    if v >= 1_000_000_000 { return String(format: "%.2fB", v / 1_000_000_000) }
    if v >= 1_000_000 { return String(format: "%.1fM", v / 1_000_000) }
    if v >= 1_000 { return String(format: "%.0fK", v / 1_000) }
    return String(format: "%.0f", v)
}

func fmtMoney(_ v: Double) -> String {
    if v >= 100 { return String(format: "¥%.0f", v) }
    return String(format: "¥%.2f", v)
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    var statusItem: NSStatusItem? = nil
    var timer: Timer? = nil
    var port: Int = DEFAULT_PORT
    var mini = Mini()

    var base: String { return "http://127.0.0.1:\(port)" }

    func applicationDidFinishLaunching(_ n: Notification) {
        NSApp.setActivationPolicy(.accessory)

        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let btn = item.button {
            if let img = NSImage(systemSymbolName: "chart.bar.fill", accessibilityDescription: "Token Ledger") {
                img.isTemplate = true
                btn.image = img
            }
            btn.target = self
            btn.action = #selector(onClick(_:))
            btn.imagePosition = .imageLeading
        }
        statusItem = item

        refresh()

        let t = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            self?.refresh()
        }
        RunLoop.main.add(t, forMode: .common)
        timer = t
    }

    // ---------- 取数据 ----------
    func refresh() {
        guard let url = URL(string: "\(base)/api/mini.txt") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 5
        URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
            guard let self = self else { return }
            guard let data = data, let text = String(data: data, encoding: .utf8) else {
                DispatchQueue.main.async { self.apply(nil) }
                return
            }
            let m = Mini()
            m.online = true
            for line in text.split(separator: "\n") {
                let parts = line.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                guard parts.count == 2 else { continue }
                let k = String(parts[0]).trimmingCharacters(in: .whitespaces)
                let v = String(parts[1]).trimmingCharacters(in: .whitespaces)
                switch k {
                case "tokens": m.tokens = Double(v) ?? 0
                case "input": m.input = Double(v) ?? 0
                case "cache": m.cache = Double(v) ?? 0
                case "output": m.output = Double(v) ?? 0
                case "events": m.events = Double(v) ?? 0
                case "exact": m.exact = Double(v) ?? 0
                case "est": m.est = Double(v) ?? 0
                case "delta": m.delta = v.isEmpty ? nil : Double(v)
                case "date": m.date = v
                case "tools": m.tools = v
                case "hours": m.hours = v
                case "enabled": m.enabled = (v == "1")
                default: break
                }
            }
            DispatchQueue.main.async { self.apply(m) }
        }.resume()
    }

    func apply(_ m: Mini?) {
        guard let m = m else {
            mini.online = false
            updateButton()
            return
        }
        mini = m
        updateButton()
    }

    func updateButton() {
        guard let btn = statusItem?.button else { return }
        if !mini.online {
            btn.title = " 离线"
            btn.toolTip = "Token Ledger：本地服务未运行（双击应用启动）"
            return
        }
        if !mini.enabled {
            btn.title = ""
            btn.toolTip = "Token Ledger：挂件已在设置里停用"
            return
        }
        btn.title = " \(fmtTokens(mini.tokens))"
        btn.toolTip = "Token Ledger · 今日 \(fmtTokens(mini.tokens)) tokens · \(fmtMoney(mini.exact + mini.est))"
    }

    // ---------- 菜单 ----------
    @objc func onClick(_ sender: Any?) {
        let menu = NSMenu()

        let head = NSMenuItem(title: mini.online ? "Token Ledger" : "Token Ledger（服务未运行）", action: nil, keyEquivalent: "")
        head.isEnabled = false
        menu.addItem(head)
        menu.addItem(.separator())

        if mini.online {
            let t = NSMenuItem(title: "今日 token：\(fmtTokens(mini.tokens))", action: nil, keyEquivalent: "")
            t.isEnabled = false
            menu.addItem(t)

            let c = NSMenuItem(title: "今日费用：\(fmtMoney(mini.exact + mini.est))（精确 \(fmtMoney(mini.exact)) + 估算 \(fmtMoney(mini.est))）", action: nil, keyEquivalent: "")
            c.isEnabled = false
            menu.addItem(c)

            if let d = mini.delta {
                let sign = d >= 0 ? "↑" : "↓"
                let r = NSMenuItem(title: "较昨日 \(sign)\(String(format: "%.1f", abs(d * 100)))%", action: nil, keyEquivalent: "")
                r.isEnabled = false
                menu.addItem(r)
            }

            let e = NSMenuItem(title: "事件数：\(Int(mini.events))", action: nil, keyEquivalent: "")
            e.isEnabled = false
            menu.addItem(e)
        } else {
            let off = NSMenuItem(title: "本地服务未启动，双击「Token Ledger」应用即可启动", action: nil, keyEquivalent: "")
            off.isEnabled = false
            menu.addItem(off)
        }

        menu.addItem(.separator())
        let open = NSMenuItem(title: "打开看板", action: #selector(openDashboard), keyEquivalent: "")
        open.target = self
        menu.addItem(open)

        let ref = NSMenuItem(title: "立即刷新", action: #selector(doRefresh), keyEquivalent: "r")
        ref.target = self
        menu.addItem(ref)

        menu.addItem(.separator())
        let quit = NSMenuItem(title: "退出挂件", action: #selector(quit), keyEquivalent: "q")
        quit.target = self
        menu.addItem(quit)

        statusItem?.menu = menu
        statusItem?.button?.performClick(nil)
        // NSMenu 展示完要立刻摘掉，否则下次点击不会弹出
        statusItem?.menu = nil
    }

    @objc func openDashboard() {
        if let u = URL(string: base) { NSWorkspace.shared.open(u) }
    }

    @objc func doRefresh() { refresh() }

    @objc func quit() {
        NSApp.terminate(nil)
    }
}

// ---------- 入口 ----------
let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate

var port = DEFAULT_PORT
for (i, a) in CommandLine.arguments.enumerated() {
    if a == "--port", i + 1 < CommandLine.arguments.count {
        port = Int(CommandLine.arguments[i + 1]) ?? DEFAULT_PORT
    }
}
delegate.port = port
app.run()
