import AppKit
import Foundation
import Network
import WebKit

@MainActor
final class SignalBrowserAppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow!
    private var tabControl: NSSegmentedControl!
    private var statsLabel: NSTextField!
    private var containerView: NSView!

    private var xWebView: WKWebView!
    private var ytWebView: WKWebView!
    private var activeTab = 0 // 0 = X, 1 = YouTube

    private var bridge: SignalBridge!
    private var injectScriptSource: String = ""

    private let xHomeURL = URL(string: "https://x.com/home")!
    private let ytHomeURL = URL(string: "https://www.youtube.com/")!

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMenus()
        if let iconURL = Bundle.main.url(forResource: "AppIcon", withExtension: "icns"),
           let iconImage = NSImage(contentsOf: iconURL) {
            NSApp.applicationIconImage = iconImage
        }

        let rubric = CriteriaConfig.loadBundled()
        let cache = VerdictCache()
        cache.syncConfigHash(rubric.configHash)
        let classifier: ClassifierClient
        do {
            classifier = try ResilientClassifierClient.create(rubric: rubric)
        } catch {
            showFatalAlert("Missing Classifier Keys", "\(error)\nRun `python3 macos/sync_mac.py build` with .env present.")
            NSApp.terminate(nil)
            return
        }

        let activeTopics = rubric.topics.keys.filter { $0.lowercased() != "other" }.sorted()
        let topicsJsonData = (try? JSONSerialization.data(withJSONObject: activeTopics)) ?? Data("[]".utf8)
        let topicsJson = String(data: topicsJsonData, encoding: .utf8) ?? "[]"
        let preamble = """
        window.__SB_SHOW_BADGE = \(rubric.showTopicBadge ? "true" : "false");
        window.__SB_TOPICS = \(topicsJson);
        """
        injectScriptSource = preamble + "\n" + loadInjectScript()

        bridge = SignalBridge(cache: cache, classifier: classifier, rubric: rubric) { [weak self] allowed, hidden in
            self?.statsLabel?.stringValue = "Signal: \(allowed)  ·  Filtered: \(hidden)"
        }

        buildWindow()
        setupWebViews()
        selectTab(0)

        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)

        if CommandLine.arguments.contains("--import-chrome-cookies") {
            Task { @MainActor in
                await self.importChromeCookiesInteractive(autoPrompted: false)
            }
        } else {
            Task { @MainActor in
                await self.promptChromeImportIfLoggedOut()
            }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    private func buildWindow() {
        let frame = NSRect(x: 0, y: 0, width: 1220, height: 840)
        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "SignalBrowser"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        window.center()
        window.minSize = NSSize(width: 720, height: 520)

        let root = NSView(frame: frame)
        root.translatesAutoresizingMaskIntoConstraints = false
        window.contentView = root

        // Single ultra-slim unified titlebar (36pt tall, integrated with traffic lights)
        let bar = NSView()
        bar.translatesAutoresizingMaskIntoConstraints = false
        bar.wantsLayer = true
        bar.layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor

        let symConfig = NSImage.SymbolConfiguration(pointSize: 11.5, weight: .medium)
        func makeNavButton(_ symbol: String, _ desc: String, _ action: Selector) -> NSButton {
            let img = NSImage(systemSymbolName: symbol, accessibilityDescription: desc)!
                .withSymbolConfiguration(symConfig)!
            let btn = NSButton(image: img, target: self, action: action)
            btn.bezelStyle = .texturedRounded
            btn.controlSize = .small
            btn.isBordered = false
            btn.translatesAutoresizingMaskIntoConstraints = false
            return btn
        }

        let backBtn = makeNavButton("chevron.left", "Back", #selector(goBack))
        let fwdBtn = makeNavButton("chevron.right", "Forward", #selector(goForward))
        let reloadBtn = makeNavButton("arrow.clockwise", "Reload", #selector(reloadActive))
        let homeBtn = makeNavButton("house", "Home", #selector(goHome))

        tabControl = NSSegmentedControl(labels: ["X", "YouTube"], trackingMode: .selectOne, target: self, action: #selector(tabChanged))
        tabControl.selectedSegment = 0
        tabControl.segmentStyle = .texturedRounded
        tabControl.controlSize = .small
        tabControl.translatesAutoresizingMaskIntoConstraints = false

        statsLabel = NSTextField(labelWithString: "Signal: 0  ·  Filtered: 0")
        statsLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        statsLabel.textColor = .secondaryLabelColor
        statsLabel.translatesAutoresizingMaskIntoConstraints = false

        let divider = NSBox()
        divider.boxType = .separator
        divider.translatesAutoresizingMaskIntoConstraints = false

        containerView = NSView()
        containerView.translatesAutoresizingMaskIntoConstraints = false

        bar.addSubview(backBtn)
        bar.addSubview(fwdBtn)
        bar.addSubview(reloadBtn)
        bar.addSubview(homeBtn)
        bar.addSubview(tabControl)
        bar.addSubview(statsLabel)

        root.addSubview(bar)
        root.addSubview(divider)
        root.addSubview(containerView)

        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: root.topAnchor),
            bar.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            bar.heightAnchor.constraint(equalToConstant: 36),

            // Start right after macOS traffic lights (~76pt)
            backBtn.leadingAnchor.constraint(equalTo: bar.leadingAnchor, constant: 78),
            backBtn.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
            backBtn.widthAnchor.constraint(equalToConstant: 24),
            backBtn.heightAnchor.constraint(equalToConstant: 24),

            fwdBtn.leadingAnchor.constraint(equalTo: backBtn.trailingAnchor, constant: 2),
            fwdBtn.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
            fwdBtn.widthAnchor.constraint(equalToConstant: 24),
            fwdBtn.heightAnchor.constraint(equalToConstant: 24),

            reloadBtn.leadingAnchor.constraint(equalTo: fwdBtn.trailingAnchor, constant: 4),
            reloadBtn.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
            reloadBtn.widthAnchor.constraint(equalToConstant: 24),
            reloadBtn.heightAnchor.constraint(equalToConstant: 24),

            homeBtn.leadingAnchor.constraint(equalTo: reloadBtn.trailingAnchor, constant: 2),
            homeBtn.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
            homeBtn.widthAnchor.constraint(equalToConstant: 24),
            homeBtn.heightAnchor.constraint(equalToConstant: 24),

            tabControl.centerXAnchor.constraint(equalTo: bar.centerXAnchor),
            tabControl.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
            tabControl.widthAnchor.constraint(equalToConstant: 180),

            statsLabel.trailingAnchor.constraint(equalTo: bar.trailingAnchor, constant: -14),
            statsLabel.centerYAnchor.constraint(equalTo: bar.centerYAnchor),

            divider.topAnchor.constraint(equalTo: bar.bottomAnchor),
            divider.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            divider.trailingAnchor.constraint(equalTo: root.trailingAnchor),

            containerView.topAnchor.constraint(equalTo: divider.bottomAnchor),
            containerView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            containerView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            containerView.bottomAnchor.constraint(equalTo: root.bottomAnchor)
        ])
    }

    private func setupWebViews() {
        let dataStore = WKWebsiteDataStore.default()

        // Wire WKWebsiteDataStore to our authenticated local SignalDaemon HTTP CONNECT proxy
        let env = ProcessInfo.processInfo.environment
        let disableProxy = env["SIGNAL_DISABLE_PROXY"] == "1"
        let proxyPort = UInt16(env["SIGNAL_PROXY_PORT"] ?? "") ?? GeneratedSecrets.proxyPort
        let proxyToken = env["SIGNAL_PROXY_TOKEN"] ?? GeneratedSecrets.proxyToken

        if !disableProxy && !proxyToken.isEmpty {
            let endpoint = NWEndpoint.hostPort(
                host: NWEndpoint.Host("127.0.0.1"),
                port: NWEndpoint.Port(rawValue: proxyPort)!
            )
            let proxyConfig = ProxyConfiguration(httpCONNECTProxy: endpoint)
            proxyConfig.applyCredential(username: "signalbrowser", password: proxyToken)
            dataStore.proxyConfigurations = [proxyConfig]
        }

        xWebView = makeWebView(dataStore: dataStore)
        ytWebView = makeWebView(dataStore: dataStore)

        for wv in [xWebView!, ytWebView!] {
            wv.translatesAutoresizingMaskIntoConstraints = false
            containerView.addSubview(wv)
            NSLayoutConstraint.activate([
                wv.topAnchor.constraint(equalTo: containerView.topAnchor),
                wv.bottomAnchor.constraint(equalTo: containerView.bottomAnchor),
                wv.leadingAnchor.constraint(equalTo: containerView.leadingAnchor),
                wv.trailingAnchor.constraint(equalTo: containerView.trailingAnchor)
            ])
        }

        // Compile WebKit native content-blocker rules for YouTube/X ad networks before loading feeds
        installAdBlockRules { [weak self] in
            guard let self else { return }
            self.xWebView.load(URLRequest(url: self.xHomeURL))
            self.ytWebView.load(URLRequest(url: self.ytHomeURL))
        }
    }

    private func installAdBlockRules(completion: @escaping @MainActor @Sendable () -> Void) {
        let rulesJSON = """
        [
          {
            "trigger": { "url-filter": "^https?://([^/]+\\\\.)?(doubleclick\\\\.net|googlesyndication\\\\.com|googleadservices\\\\.com|adservice\\\\.google\\\\.com|ads\\\\.youtube\\\\.com)/" },
            "action": { "type": "block" }
          },
          {
            "trigger": { "url-filter": "^https?://([^/]+\\\\.)?youtube\\\\.com/(api/stats/ads|pagead/|ptracking|get_midroll_info|youtubei/v1/log_event)" },
            "action": { "type": "block" }
          },
          {
            "trigger": { "url-filter": "^https?://([^/]+\\\\.)?(x|twitter)\\\\.com/i/api/1\\\\.1/promoted_content/" },
            "action": { "type": "block" }
          }
        ]
        """
        WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: "com.focus.signalbrowser.adblock.v1",
            encodedContentRuleList: rulesJSON
        ) { [weak self] ruleList, error in
            if let error {
                fputs("[SignalBrowser] Adblock rule compile warning: \(error)\n", stderr)
            }
            Task { @MainActor in
                if let self, let ruleList {
                    self.xWebView.configuration.userContentController.add(ruleList)
                    self.ytWebView.configuration.userContentController.add(ruleList)
                }
                completion()
            }
        }
    }

    private func makeWebView(dataStore: WKWebsiteDataStore) -> WKWebView {
        let ucc = WKUserContentController()
        ucc.add(bridge, name: "signalBridge")
        if !injectScriptSource.isEmpty {
            let script = WKUserScript(source: injectScriptSource, injectionTime: .atDocumentStart, forMainFrameOnly: true)
            ucc.addUserScript(script)
        }

        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = dataStore
        cfg.userContentController = ucc
        cfg.defaultWebpagePreferences.allowsContentJavaScript = true
        cfg.mediaTypesRequiringUserActionForPlayback = []

        let wv = WKWebView(frame: .zero, configuration: cfg)
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.isInspectable = false // Prevent bypassing filter via Safari Web Inspector
        wv.customUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
        return wv
    }

    private var activeWebView: WKWebView {
        activeTab == 0 ? xWebView : ytWebView
    }

    private func selectTab(_ index: Int) {
        activeTab = index
        tabControl.selectedSegment = index
        xWebView.isHidden = (index != 0)
        ytWebView.isHidden = (index != 1)
    }

    @objc private func tabChanged() {
        selectTab(tabControl.selectedSegment)
    }

    @objc private func selectXTab() { selectTab(0) }
    @objc private func selectYTTab() { selectTab(1) }
    @objc private func goBack() { activeWebView.goBack() }
    @objc private func goForward() { activeWebView.goForward() }
    @objc private func reloadActive() { activeWebView.reload() }
    @objc private func goHome() {
        activeWebView.load(URLRequest(url: activeTab == 0 ? xHomeURL : ytHomeURL))
    }

    @objc private func importFromChromeMenuAction() {
        Task { @MainActor in
            await importChromeCookiesInteractive(autoPrompted: false)
        }
    }

    private func promptChromeImportIfLoggedOut() async {
        let existing = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        let hasX = existing.contains { ($0.domain.hasSuffix("x.com") || $0.domain.hasSuffix("twitter.com")) && $0.name == "auth_token" }
        let hasYT = existing.contains { ($0.domain.hasSuffix("youtube.com") || $0.domain.hasSuffix("google.com")) && ($0.name == "SID" || $0.name == "__Secure-3PSID" || $0.name == "LOGIN_INFO") }
        if hasX && hasYT { return }

        guard let profiles = try? ChromeCookieImporter.discoverProfiles(),
              profiles.contains(where: { $0.hasXAuth || $0.hasYTAuth }) else {
            return
        }

        let alert = NSAlert()
        alert.messageText = "Import X & YouTube Logins from Chrome?"
        alert.informativeText = "SignalBrowser can copy your existing X and YouTube session cookies from Chrome into its local WebKit storage so you stay logged in automatically.\n\nmacOS will ask once for permission to read 'Chrome Safe Storage' from your Keychain."
        alert.addButton(withTitle: "Import from Chrome")
        alert.addButton(withTitle: "Not Now")
        if alert.runModal() == .alertFirstButtonReturn {
            await importChromeCookiesInteractive(autoPrompted: true)
        }
    }

    private func importChromeCookiesInteractive(autoPrompted: Bool) async {
        do {
            let profiles = try ChromeCookieImporter.discoverProfiles()
            let chosen: ChromeProfileCandidate
            if profiles.count == 1 {
                chosen = profiles[0]
            } else {
                guard let picked = pickChromeProfile(profiles) else { return }
                chosen = picked
            }

            let cookies = try ChromeCookieImporter.extractCookies(from: chosen)
            let count = await ChromeCookieImporter.installIntoWebKit(cookies: cookies, dataStore: WKWebsiteDataStore.default())

            // Reload both tabs so the newly installed session cookies take effect immediately
            xWebView.load(URLRequest(url: xHomeURL))
            ytWebView.load(URLRequest(url: ytHomeURL))

            let done = NSAlert()
            done.messageText = "Chrome Logins Imported"
            done.informativeText = "Imported \(count) X & YouTube cookies from Chrome profile '\(chosen.displayName)'. Both tabs have been reloaded."
            done.runModal()
        } catch {
            if !autoPrompted || !(error is ChromeImportError) {
                showFatalAlert("Chrome Cookie Import Failed", error.localizedDescription)
            } else {
                let alert = NSAlert()
                alert.alertStyle = .warning
                alert.messageText = "Could Not Import Chrome Cookies"
                alert.informativeText = error.localizedDescription
                alert.runModal()
            }
        }
    }

    private func pickChromeProfile(_ profiles: [ChromeProfileCandidate]) -> ChromeProfileCandidate? {
        let alert = NSAlert()
        alert.messageText = "Choose Chrome Profile"
        alert.informativeText = "Select the Chrome profile containing your X and YouTube logins:"
        let popup = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 320, height: 26), pullsDown: false)
        for p in profiles {
            let xTag = p.hasXAuth ? "X ✓" : "X —"
            let ytTag = p.hasYTAuth ? "YT ✓" : "YT —"
            popup.addItem(withTitle: "\(p.displayName)  [\(xTag), \(ytTag)]")
        }
        alert.accessoryView = popup
        alert.addButton(withTitle: "Import")
        alert.addButton(withTitle: "Cancel")
        guard alert.runModal() == .alertFirstButtonReturn else { return nil }
        let idx = max(0, min(popup.indexOfSelectedItem, profiles.count - 1))
        return profiles[idx]
    }

    // MARK: - WKNavigationDelegate (Strict Domain Fence)

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
        guard navigationAction.targetFrame?.isMainFrame ?? true else {
            decisionHandler(.allow)
            return
        }
        let url = navigationAction.request.url
        if DomainFence.isAllowedInsideWebView(url) {
            decisionHandler(.allow)
            return
        }
        if DomainFence.isBlockedDistractionPath(url) || DomainFence.isTotalBan(url) {
            decisionHandler(.cancel)
            return
        }
        // Hand non-blocked external links (e.g. arXiv, GitHub) to default browser (still policed by URLBlocklist + DNS)
        if let url, ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if !injectScriptSource.isEmpty {
            webView.evaluateJavaScript(injectScriptSource)
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if DomainFence.isAllowedInsideWebView(url) {
                webView.load(URLRequest(url: url))
            } else if !DomainFence.isBlockedDistractionPath(url) && !DomainFence.isTotalBan(url) {
                NSWorkspace.shared.open(url)
            }
        }
        return nil
    }

    private func loadInjectScript() -> String {
        let candidates: [URL?] = [
            Bundle.main.url(forResource: "inject", withExtension: "js"),
            Bundle.main.url(forResource: "inject", withExtension: "js", subdirectory: "Resources"),
            Bundle.module.url(forResource: "inject", withExtension: "js", subdirectory: "Resources")
        ]
        for url in candidates.compactMap({ $0 }) {
            if let text = try? String(contentsOf: url, encoding: .utf8) {
                return text
            }
        }
        return ""
    }

    private func setupMenus() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Import Logins from Chrome…", action: #selector(importFromChromeMenuAction), keyEquivalent: "I")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "Quit SignalBrowser", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu

        let navItem = NSMenuItem()
        mainMenu.addItem(navItem)
        let navMenu = NSMenu(title: "Navigate")
        navMenu.addItem(withTitle: "X Tab", action: #selector(selectXTab), keyEquivalent: "1")
        navMenu.addItem(withTitle: "YouTube Tab", action: #selector(selectYTTab), keyEquivalent: "2")
        navMenu.addItem(withTitle: "Reload", action: #selector(reloadActive), keyEquivalent: "r")
        navMenu.addItem(withTitle: "Back", action: #selector(goBack), keyEquivalent: "[")
        navMenu.addItem(withTitle: "Forward", action: #selector(goForward), keyEquivalent: "]")
        navItem.submenu = navMenu

        NSApp.mainMenu = mainMenu
    }

    private func showFatalAlert(_ title: String, _ message: String) {
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = title
        alert.informativeText = message
        alert.runModal()
    }
}

// MARK: - Entry Point (supports --self-test-classifier for headless verification)

@main
enum SignalBrowserEntry {
    static func main() {
        if CommandLine.arguments.contains("--self-test-classifier") {
            let sem = DispatchSemaphore(value: 0)
            final class ExitBox: @unchecked Sendable { var code: Int32 = 0 }
            let exitBox = ExitBox()
            Task.detached {
                do {
                    let rubric = CriteriaConfig.loadBundled()
                    let client = try ResilientClassifierClient.create(rubric: rubric)
                    let samples = [
                        ("SIGNAL", FeedItem(id: "test:1", platform: "x", text: "Deep dive on KV-cache quantization and paged attention latency tradeoffs on H100s.")),
                        ("NOISE", FeedItem(id: "test:2", platform: "x", text: "OMG you won't believe what this celebrity just said in this viral clapback thread!!"))
                    ]
                    for (label, item) in samples {
                        let t0 = Date()
                        let v = try await client.classify(item: item, rubric: rubric)
                        let ms = Int(Date().timeIntervalSince(t0) * 1000)
                        print("[\(label)] (\(ms)ms) allow=\(v.allow) topic=\(v.topic) rel=\(String(format: "%.2f", v.relevanceProb)) noise=\(String(format: "%.2f", v.noiseProb)) sig=\(String(format: "%.2f", v.signalScore))")
                    }
                } catch {
                    fputs("Self-test failed: \(error)\n", stderr)
                    exitBox.code = 1
                }
                sem.signal()
            }
            sem.wait()
            exit(exitBox.code)
        }

        MainActor.assumeIsolated {
            let app = NSApplication.shared
            let delegate = SignalBrowserAppDelegate()
            app.delegate = delegate
            app.run()
        }
    }
}
