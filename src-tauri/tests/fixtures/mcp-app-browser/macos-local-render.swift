import AppKit
import WebKit

enum LoadMode: String {
    case html, file, scheme
}

enum StoreMode: String {
    case ephemeral, isolatedPersistent

    @MainActor
    func makeStore() -> WKWebsiteDataStore {
        switch self {
        case .ephemeral: return .nonPersistent()
        case .isolatedPersistent: return WKWebsiteDataStore(forIdentifier: UUID())
        }
    }
}

let localSchemeURL = URL(string: "pragent-fixture://local/document")!

@MainActor
final class LocalScheme: NSObject, WKURLSchemeHandler {
    let body: Data
    private(set) var requested = false

    init(page: String) {
        body = Data(page.utf8)
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard task.request.url == localSchemeURL, task.request.httpMethod == "GET" else {
            task.didFailWithError(URLError(.unsupportedURL))
            return
        }
        requested = true
        task.didReceive(URLResponse(
            url: localSchemeURL,
            mimeType: "text/html",
            expectedContentLength: body.count,
            textEncodingName: "UTF-8"
        ))
        task.didReceive(body)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}
}

@MainActor
final class Fixture: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    let mode: LoadMode
    let storeMode: StoreMode
    let localFile: URL
    let page: String
    let localScheme: LocalScheme
    var window: NSWindow?
    var view: WKWebView?
    var pageStarted = false
    var pageCommitted = false
    var pageFinished = false
    var scriptExecuted = false
    var error: NSError?
    var result = "not-started"

    init(mode: LoadMode, storeMode: StoreMode, localFile: URL, page: String) {
        self.mode = mode
        self.storeMode = storeMode
        self.localFile = localFile
        self.page = page
        localScheme = LocalScheme(page: page)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = storeMode.makeStore()
        if mode == .scheme {
            config.setURLSchemeHandler(localScheme, forURLScheme: "pragent-fixture")
        }
        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 240), configuration: config)
        webView.navigationDelegate = self
        let display = NSWindow(
            contentRect: webView.frame,
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        display.contentView = webView
        display.orderFront(nil)
        window = display
        view = webView
        DispatchQueue.main.asyncAfter(deadline: .now() + 7) { [weak self] in
            self?.finish("deadline")
        }
        switch mode {
        case .html:
            webView.loadHTMLString(page, baseURL: nil)
        case .file:
            webView.loadFileURL(localFile, allowingReadAccessTo: localFile)
        case .scheme:
            webView.load(URLRequest(url: localSchemeURL))
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor action: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard action.targetFrame?.isMainFrame == true, let url = action.request.url else {
            decisionHandler(.cancel)
            return
        }
        let allowed: Bool
        switch mode {
        case .html: allowed = url.absoluteString == "about:blank" || url.scheme == "data"
        case .file: allowed = url.isFileURL && url.standardizedFileURL.path == localFile.standardizedFileURL.path
        case .scheme: allowed = url == localSchemeURL
        }
        decisionHandler(allowed ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        pageStarted = true
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        pageCommitted = true
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageFinished = true
        webView.evaluateJavaScript("document.title") { [weak self] value, error in
            guard let self else { return }
            self.error = error as NSError?
            self.scriptExecuted = value as? String == "fixture-executed"
            self.finish(self.scriptExecuted ? "rendered" : "script-not-executed")
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        self.error = error as NSError
        finish("provisional-failure")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        self.error = error as NSError
        finish("navigation-failure")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        finish("content-process-terminated")
    }

    func finish(_ value: String) {
        guard result == "not-started" else { return }
        result = value
        NSApp.stop(nil)
        if let event = NSEvent.otherEvent(
            with: .applicationDefined, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: 0, context: nil, subtype: 0, data1: 0, data2: 0
        ) {
            NSApp.postEvent(event, atStart: false)
        }
    }
}

@main
struct LocalRenderProbe {
    @MainActor
    static func main() throws {
        guard CommandLine.arguments.count == 3,
              let mode = LoadMode(rawValue: CommandLine.arguments[1]),
              let storeMode = StoreMode(rawValue: CommandLine.arguments[2]) else {
            exit(64)
        }
        guard let localFile = Bundle.main.url(forResource: "local", withExtension: "html") else {
            exit(65)
        }
        let page = try String(contentsOf: localFile, encoding: .utf8)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let fixture = Fixture(mode: mode, storeMode: storeMode, localFile: localFile, page: page)
        app.delegate = fixture
        app.run()
        let report: [String: Any] = [
            "mode": mode.rawValue,
            "storeMode": storeMode.rawValue,
            "result": fixture.result,
            "pageStarted": fixture.pageStarted,
            "pageCommitted": fixture.pageCommitted,
            "pageFinished": fixture.pageFinished,
            "scriptExecuted": fixture.scriptExecuted,
            "schemeRequested": fixture.localScheme.requested,
            "errorDomain": fixture.error?.domain as Any? ?? NSNull(),
            "errorCode": fixture.error?.code as Any? ?? NSNull(),
        ]
        FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]))
        FileHandle.standardOutput.write(Data([0x0a]))
    }
}
