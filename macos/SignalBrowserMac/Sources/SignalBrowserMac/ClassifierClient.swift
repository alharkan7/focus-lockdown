import Foundation

struct FeedItem: Sendable, Decodable {
    let id: String
    let platform: String
    let text: String
}

struct Verdict: Sendable {
    let allow: Bool
    let topic: String
    let relevanceProb: Double
    let noiseProb: Double
    let signalScore: Double
    let persistable: Bool
}

protocol ClassifierClient: Sendable {
    func classify(item: FeedItem, rubric: CriteriaConfig) async throws -> Verdict
}

enum ClassifierError: Error, CustomStringConvertible {
    case httpError(String, Int, String)
    case malformedResponse(String)
    case noKeysConfigured

    var description: String {
        switch self {
        case let .httpError(provider, code, snippet):
            return "\(provider) HTTP \(code): \(snippet)"
        case let .malformedResponse(msg):
            return "Malformed response: \(msg)"
        case .noKeysConfigured:
            return "No API keys configured (TYPESAFE_API_KEY, OPENROUTER_API_KEY, GOOGLE_API_KEY)"
        }
    }
}

private func makeClassifierSession() -> URLSession {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = 15
    cfg.timeoutIntervalForResource = 20
    return URLSession(configuration: cfg)
}

private func decideVerdict(
    relevance: Double,
    noise: Double,
    signalScore: Double,
    topic: String,
    rubric: CriteriaConfig
) -> Verdict {
    let topicMatched = rubric.allowMatchingTopic && topic.lowercased() != "other"
    let allow: Bool
    if noise > rubric.maxNoise {
        allow = false
    } else if topicMatched && (relevance >= rubric.borderlineFloor || signalScore >= 0.15) {
        allow = true
    } else if relevance >= rubric.minRelevance {
        allow = true
    } else if signalScore >= rubric.minSignalScore {
        allow = true
    } else {
        allow = false
    }
    return Verdict(
        allow: allow,
        topic: topic,
        relevanceProb: relevance,
        noiseProb: noise,
        signalScore: signalScore,
        persistable: true
    )
}

private func parseLLMJsonVerdict(_ raw: String, rubric: CriteriaConfig) throws -> Verdict {
    var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if cleaned.hasPrefix("```json") { cleaned = String(cleaned.dropFirst(7)) }
    if cleaned.hasPrefix("```") { cleaned = String(cleaned.dropFirst(3)) }
    if cleaned.hasSuffix("```") { cleaned = String(cleaned.dropLast(3)) }
    cleaned = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)

    guard let data = cleaned.data(using: .utf8),
          let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw ClassifierError.malformedResponse(cleaned.prefix(160).description)
    }

    let rel = (obj["is_relevant"] as? NSNumber)?.doubleValue ?? 0.0
    let noise = (obj["is_noise"] as? NSNumber)?.doubleValue ?? 1.0
    let topic = (obj["topic"] as? String) ?? "Other"
    let sig = (obj["signal_score"] as? NSNumber)?.doubleValue ?? 0.0
    return decideVerdict(relevance: rel, noise: noise, signalScore: sig, topic: topic, rubric: rubric)
}

final class JevClassifierClient: ClassifierClient, @unchecked Sendable {
    private let apiKey: String
    private let escalator: ClassifierClient?
    private let session: URLSession

    init(apiKey: String, escalator: ClassifierClient? = nil) {
        self.apiKey = apiKey
        self.escalator = escalator
        self.session = makeClassifierSession()
    }

    func classify(item: FeedItem, rubric: CriteriaConfig) async throws -> Verdict {
        let platformLabel = item.platform == "yt" ? "YouTube" : "X"
        let payload: [String: Any] = [
            "model": rubric.jevModel,
            "state": "Platform: \(platformLabel) | Text: \(item.text)",
            "questions": [
                "is_relevant": [
                    "type": "noul",
                    "instructions": rubric.includeInstructions
                ],
                "is_noise": [
                    "type": "noul",
                    "instructions": rubric.excludeInstructions
                ],
                "topic": [
                    "type": "choice",
                    "criteria": rubric.topics
                ],
                "signal": [
                    "type": "score",
                    "criteria": rubric.signalCriteria
                ]
            ]
        ]

        var req = URLRequest(url: URL(string: "https://api.typesafe.ai/v1/systemone")!)
        req.httpMethod = "POST"
        req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)

        let (data, resp) = try await session.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let body = String(data: data, encoding: .utf8) ?? ""
            throw ClassifierError.httpError("Jev", status, String(body.prefix(200)))
        }

        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let answers = root["answers"] as? [String: Any] else {
            throw ClassifierError.malformedResponse("Missing answers object from Jev")
        }

        let rel = ((answers["is_relevant"] as? [String: Any])?["noul"] as? NSNumber)?.doubleValue ?? 0.0
        let noise = ((answers["is_noise"] as? [String: Any])?["noul"] as? NSNumber)?.doubleValue ?? 1.0
        let topic = ((answers["topic"] as? [String: Any])?["choice"] as? String) ?? "Other"
        let sig = ((answers["signal"] as? [String: Any])?["score"] as? NSNumber)?.doubleValue ?? 0.0

        let isBorderline = rel >= rubric.borderlineFloor && rel < rubric.minRelevance && noise <= rubric.maxNoise
        if isBorderline, rubric.escalateBorderline, let escalator {
            return try await escalator.classify(item: item, rubric: rubric)
        }
        return decideVerdict(relevance: rel, noise: noise, signalScore: sig, topic: topic, rubric: rubric)
    }
}

final class OpenRouterClassifierClient: ClassifierClient, @unchecked Sendable {
    private let apiKey: String
    private let session: URLSession

    init(apiKey: String) {
        self.apiKey = apiKey
        self.session = makeClassifierSession()
    }

    func classify(item: FeedItem, rubric: CriteriaConfig) async throws -> Verdict {
        let platformLabel = item.platform == "yt" ? "YouTube" : "X"
        let topicsList = rubric.topics.keys.sorted().joined(separator: ", ")
        let systemPrompt = """
        You are a strict feed signal classifier. Return ONLY a JSON object with keys:
        - "is_relevant": number from 0.0 to 1.0 (matches: \(rubric.includeInstructions))
        - "is_noise": number from 0.0 to 1.0 (matches: \(rubric.excludeInstructions))
        - "topic": one of [\(topicsList)]
        - "signal_score": number from 0.0 (low filler) to 2.0 (deep technical insight)
        """

        let payload: [String: Any] = [
            "model": rubric.openrouterModel,
            "temperature": 0.0,
            "response_format": ["type": "json_object"],
            "messages": [
                ["role": "system", "content": systemPrompt],
                ["role": "user", "content": "Platform: \(platformLabel)\nText: \(item.text)"]
            ]
        ]

        var req = URLRequest(url: URL(string: "https://openrouter.ai/api/v1/chat/completions")!)
        req.httpMethod = "POST"
        req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("https://signalbrowser.local", forHTTPHeaderField: "HTTP-Referer")
        req.setValue("SignalBrowserMac", forHTTPHeaderField: "X-Title")
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)

        let (data, resp) = try await session.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let body = String(data: data, encoding: .utf8) ?? ""
            throw ClassifierError.httpError("OpenRouter", status, String(body.prefix(200)))
        }

        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let choices = root["choices"] as? [[String: Any]],
              let message = choices.first?["message"] as? [String: Any],
              let content = message["content"] as? String else {
            throw ClassifierError.malformedResponse("Missing OpenRouter choice content")
        }
        return try parseLLMJsonVerdict(content, rubric: rubric)
    }
}

final class GeminiFlashClassifierClient: ClassifierClient, @unchecked Sendable {
    private let apiKey: String
    private let session: URLSession

    init(apiKey: String) {
        self.apiKey = apiKey
        self.session = makeClassifierSession()
    }

    func classify(item: FeedItem, rubric: CriteriaConfig) async throws -> Verdict {
        let platformLabel = item.platform == "yt" ? "YouTube" : "X"
        let topicsList = rubric.topics.keys.sorted().joined(separator: ", ")
        let prompt = """
        Classify this \(platformLabel) feed item. Return ONLY JSON with:
        {"is_relevant": 0.0-1.0, "is_noise": 0.0-1.0, "topic": one of [\(topicsList)], "signal_score": 0.0-2.0}
        Include criteria: \(rubric.includeInstructions)
        Exclude criteria: \(rubric.excludeInstructions)
        Item text: \(item.text)
        """

        let payload: [String: Any] = [
            "contents": [
                ["parts": [["text": prompt]]]
            ],
            "generationConfig": [
                "temperature": 0.0,
                "responseMimeType": "application/json"
            ]
        ]

        let urlStr = "https://generativelanguage.googleapis.com/v1beta/models/\(rubric.geminiModel):generateContent?key=\(apiKey)"
        var req = URLRequest(url: URL(string: urlStr)!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)

        let (data, resp) = try await session.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let body = String(data: data, encoding: .utf8) ?? ""
            throw ClassifierError.httpError("Gemini", status, String(body.prefix(200)))
        }

        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let candidates = root["candidates"] as? [[String: Any]],
              let content = candidates.first?["content"] as? [String: Any],
              let parts = content["parts"] as? [[String: Any]],
              let text = parts.first?["text"] as? String else {
            throw ClassifierError.malformedResponse("Missing Gemini candidate text")
        }
        return try parseLLMJsonVerdict(text, rubric: rubric)
    }
}

final class ResilientClassifierClient: ClassifierClient, Sendable {
    private let primary: ClassifierClient
    private let fallback: ClassifierClient?

    init(primary: ClassifierClient, fallback: ClassifierClient?) {
        self.primary = primary
        self.fallback = fallback
    }

    func classify(item: FeedItem, rubric: CriteriaConfig) async throws -> Verdict {
        do {
            return try await primary.classify(item: item, rubric: rubric)
        } catch {
            fputs("[SignalClassifier] Primary failed for \(item.id): \(error)\n", stderr)
            if let fallback {
                do {
                    return try await fallback.classify(item: item, rubric: rubric)
                } catch {
                    fputs("[SignalClassifier] Fallback failed for \(item.id): \(error)\n", stderr)
                }
            }
            return Verdict(allow: false, topic: "Error", relevanceProb: 0.0, noiseProb: 1.0, signalScore: 0.0, persistable: false)
        }
    }

    static func create(rubric: CriteriaConfig) throws -> ResilientClassifierClient {
        let env = ProcessInfo.processInfo.environment
        let typesafeKey = GeneratedSecrets.typesafeApiKey.isEmpty ? (env["TYPESAFE_API_KEY"] ?? "") : GeneratedSecrets.typesafeApiKey
        let openrouterKey = GeneratedSecrets.openrouterApiKey.isEmpty ? (env["OPENROUTER_API_KEY"] ?? "") : GeneratedSecrets.openrouterApiKey
        let googleKey = GeneratedSecrets.googleApiKey.isEmpty ? (env["GOOGLE_API_KEY"] ?? "") : GeneratedSecrets.googleApiKey

        let openRouter: ClassifierClient? = openrouterKey.isEmpty ? nil : OpenRouterClassifierClient(apiKey: openrouterKey)
        let gemini: ClassifierClient? = googleKey.isEmpty ? nil : GeminiFlashClassifierClient(apiKey: googleKey)
        let escalator = openRouter ?? gemini
        let jev: ClassifierClient? = typesafeKey.isEmpty ? nil : JevClassifierClient(apiKey: typesafeKey, escalator: escalator)

        func resolve(_ name: String) -> ClassifierClient? {
            switch name.lowercased() {
            case "jev": return jev
            case "openrouter": return openRouter
            case "gemini", "gemini-flash": return gemini
            default: return nil
            }
        }

        guard let primary = resolve(rubric.provider) ?? jev ?? openRouter ?? gemini else {
            throw ClassifierError.noKeysConfigured
        }
        let fallbackCandidate = resolve(rubric.fallbackProvider)
        let fallback: ClassifierClient?
        if let fb = fallbackCandidate, (fb as AnyObject) !== (primary as AnyObject) {
            fallback = fb
        } else {
            fallback = [openRouter, gemini, jev].compactMap { $0 }.first { ($0 as AnyObject) !== (primary as AnyObject) }
        }
        return ResilientClassifierClient(primary: primary, fallback: fallback)
    }
}
