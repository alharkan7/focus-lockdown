import CryptoKit
import Foundation

struct CriteriaConfig: Sendable {
    let provider: String
    let fallbackProvider: String
    let jevModel: String
    let openrouterModel: String
    let geminiModel: String
    let minRelevance: Double
    let borderlineFloor: Double
    let maxNoise: Double
    let minSignalScore: Double
    let allowMatchingTopic: Bool
    let escalateBorderline: Bool
    let showTopicBadge: Bool
    let topics: [String: String]
    let signalCriteria: [String]
    let includeInstructions: String
    let excludeInstructions: String
    let configHash: String

    static func loadBundled() -> CriteriaConfig {
        let candidateURLs: [URL?] = [
            Bundle.main.url(forResource: "criteria", withExtension: "json"),
            Bundle.main.url(forResource: "criteria", withExtension: "json", subdirectory: "Resources"),
            Bundle.module.url(forResource: "criteria", withExtension: "json", subdirectory: "Resources")
        ]

        for maybeURL in candidateURLs {
            if let url = maybeURL,
               let data = try? Data(contentsOf: url),
               let parsed = parse(data: data) {
                return parsed
            }
        }
        return .defaultConfig
    }

    static func parse(data: Data) -> CriteriaConfig? {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        let digest = SHA256.hash(data: data)
        let hash = digest.map { String(format: "%02x", $0) }.joined().prefix(16)
        let thresholds = root["thresholds"] as? [String: Any] ?? [:]

        var topicsMap: [String: String] = [:]
        if let dict = root["topics"] as? [String: String] {
            topicsMap = dict
        } else if let arr = root["topics"] as? [String] {
            for t in arr where !t.isEmpty {
                topicsMap[t] = t
            }
        }
        if topicsMap.isEmpty {
            topicsMap = defaultConfig.topics
        }

        let signalList = (root["signal_criteria"] as? [String]).flatMap { $0.isEmpty ? nil : $0 }
            ?? defaultConfig.signalCriteria

        return CriteriaConfig(
            provider: (root["provider"] as? String) ?? "jev",
            fallbackProvider: (root["fallback_provider"] as? String) ?? "openrouter",
            jevModel: (root["jev_model"] as? String) ?? "jev-latest",
            openrouterModel: (root["openrouter_model"] as? String) ?? "google/gemini-3.8-flash",
            geminiModel: (root["gemini_model"] as? String) ?? "gemini-3.8-flash",
            minRelevance: (thresholds["min_relevance"] as? NSNumber)?.doubleValue ?? 0.20,
            borderlineFloor: (thresholds["borderline_floor"] as? NSNumber)?.doubleValue ?? 0.10,
            maxNoise: (thresholds["max_noise"] as? NSNumber)?.doubleValue ?? 0.55,
            minSignalScore: (thresholds["min_signal_score"] as? NSNumber)?.doubleValue ?? 0.40,
            allowMatchingTopic: (thresholds["allow_matching_topic"] as? Bool) ?? true,
            escalateBorderline: (thresholds["escalate_borderline"] as? Bool) ?? false,
            showTopicBadge: (root["show_topic_badge"] as? Bool) ?? false,
            topics: topicsMap,
            signalCriteria: signalList,
            includeInstructions: (root["include_instructions"] as? String)
                ?? defaultConfig.includeInstructions,
            excludeInstructions: (root["exclude_instructions"] as? String)
                ?? defaultConfig.excludeInstructions,
            configHash: String(hash)
        )
    }

    static let defaultConfig = CriteriaConfig(
        provider: "jev",
        fallbackProvider: "openrouter",
        jevModel: "jev-latest",
        openrouterModel: "google/gemini-3.8-flash",
        geminiModel: "gemini-3.8-flash",
        minRelevance: 0.20,
        borderlineFloor: 0.10,
        maxNoise: 0.55,
        minSignalScore: 0.40,
        allowMatchingTopic: true,
        escalateBorderline: false,
        showTopicBadge: false,
        topics: [
            "AI": "Artificial intelligence, LLMs, machine learning, agents, neural networks, AI tools or demos",
            "Science": "Physics, biology, chemistry, mathematics, neuroscience, scientific discoveries",
            "Research": "Academic papers, preprints, benchmarks, experiments, technical explainers",
            "Tech": "Software engineering, coding, systems, startups, developer tools, hardware, tech news",
            "Other": "Everything else outside AI, science, research, and technology"
        ],
        signalCriteria: [
            "Low signal, superficial filler, clickbait, meme, or spam",
            "Medium signal, interesting update, useful link, commentary, or practical demo",
            "High signal, deep technical insight, original research, or thorough engineering breakdown"
        ],
        includeInstructions: "AI, machine learning, science, research, software engineering, developer tools, tech news, or educational content",
        excludeInstructions: "Drama, politics, ragebait, celebrity gossip, mindless memes, clickbait, or shallow engagement farming",
        configHash: "default"
    )
}
