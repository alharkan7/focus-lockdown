import Foundation
import WebKit

@MainActor
final class SignalBridge: NSObject, WKScriptMessageHandler {
    private let cache: VerdictCache
    private let classifier: ClassifierClient
    private let rubric: CriteriaConfig
    private let onStatsUpdate: (Int, Int) -> Void

    private var seenAllowed: Set<String> = []
    private var seenHidden: Set<String> = []
    private var inflight: Set<String> = []

    init(
        cache: VerdictCache,
        classifier: ClassifierClient,
        rubric: CriteriaConfig,
        onStatsUpdate: @escaping (Int, Int) -> Void
    ) {
        self.cache = cache
        self.classifier = classifier
        self.rubric = rubric
        self.onStatsUpdate = onStatsUpdate
        super.init()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "signalBridge",
              let webView = message.webView,
              let rawArray = message.body as? [[String: Any]] else {
            return
        }

        let items: [FeedItem] = rawArray.compactMap { dict in
            guard let id = dict["id"] as? String,
                  let platform = dict["platform"] as? String,
                  let text = dict["text"] as? String else {
                return nil
            }
            return FeedItem(id: id, platform: platform, text: text)
        }
        guard !items.isEmpty else { return }

        // 1. Instant SQLite cache lookup
        let cached = cache.getBatch(ids: items.map { $0.id })
        var immediateVerdicts: [(String, Bool, String)] = []
        var misses: [FeedItem] = []

        for item in items {
            if let hit = cached[item.id] {
                immediateVerdicts.append((item.id, hit.allow, hit.topic))
                recordStat(id: item.id, allow: hit.allow)
            } else if !inflight.contains(item.id) {
                inflight.insert(item.id)
                misses.append(item)
            }
        }

        if !immediateVerdicts.isEmpty {
            pushVerdicts(immediateVerdicts, to: webView)
        }
        guard !misses.isEmpty else { return }

        // 2. Concurrent classification of cache misses (bounded concurrency)
        let classifier = self.classifier
        let rubric = self.rubric
        let cache = self.cache

        Task { [weak self, weak webView] in
            await withTaskGroup(of: (FeedItem, Verdict).self) { group in
                var iterator = misses.makeIterator()
                let maxConcurrency = 6

                for _ in 0..<maxConcurrency {
                    if let next = iterator.next() {
                        group.addTask {
                            let verdict = await Self.classifyAndPersist(
                                item: next,
                                classifier: classifier,
                                rubric: rubric,
                                cache: cache
                            )
                            return (next, verdict)
                        }
                    }
                }

                while let (item, verdict) = await group.next() {
                    if let self, let webView {
                        self.inflight.remove(item.id)
                        self.recordStat(id: item.id, allow: verdict.allow)
                        self.pushVerdicts([(item.id, verdict.allow, verdict.topic)], to: webView)
                    }

                    if let next = iterator.next() {
                        group.addTask {
                            let v = await Self.classifyAndPersist(
                                item: next,
                                classifier: classifier,
                                rubric: rubric,
                                cache: cache
                            )
                            return (next, v)
                        }
                    }
                }
            }
        }
    }

    private nonisolated static func classifyAndPersist(
        item: FeedItem,
        classifier: ClassifierClient,
        rubric: CriteriaConfig,
        cache: VerdictCache
    ) async -> Verdict {
        let verdict = (try? await classifier.classify(item: item, rubric: rubric))
            ?? Verdict(allow: false, topic: "Error", relevanceProb: 0, noiseProb: 1, signalScore: 0, persistable: false)
        if verdict.persistable {
            cache.put(CachedVerdict(
                itemId: item.id,
                platform: item.platform,
                allow: verdict.allow,
                topic: verdict.topic,
                relevanceProb: verdict.relevanceProb
            ))
        }
        return verdict
    }

    private func recordStat(id: String, allow: Bool) {
        if allow {
            seenHidden.remove(id)
            seenAllowed.insert(id)
        } else {
            seenAllowed.remove(id)
            seenHidden.insert(id)
        }
        onStatsUpdate(seenAllowed.count, seenHidden.count)
    }

    private func pushVerdicts(_ verdicts: [(String, Bool, String)], to webView: WKWebView) {
        let payload: [[String: Any]] = verdicts.map { ["id": $0.0, "allow": $0.1, "topic": $0.2] }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.__applyVerdicts && window.__applyVerdicts(\(json));")
    }
}
