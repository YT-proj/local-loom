// loom-ai: on-device speech-to-text and chapter wording for Local Loom.
// Uses Apple's SpeechTranscriber and Foundation Models (macOS 26+). Nothing leaves the Mac.
//
//   loom-ai status                      -> {"speech":true,"writer":"available"}
//   loom-ai transcribe <audio> [locale] -> {"locale":"en_GB","words":[[0.0,0.24,"Hello"],...]}
//   loom-ai write < {"hint":"..","sections":[{"text":".."}]}
//                                       -> {"title":"..","subtitle":"..","sections":[{"title":"..","why":".."}]}
// Errors: exit 1 with {"error":"..."} on stdout.

import AVFoundation
import Foundation
import FoundationModels
import Speech

func emit(_ obj: Any) {
    let data = (try? JSONSerialization.data(withJSONObject: obj, options: [])) ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

func fail(_ msg: String) -> Never {
    emit(["error": msg])
    exit(1)
}

func writerStatus() -> String {
    switch SystemLanguageModel.default.availability {
    case .available: return "available"
    case .unavailable(let reason):
        switch reason {
        case .deviceNotEligible: return "This Mac does not support Apple Intelligence"
        case .appleIntelligenceNotEnabled: return "Apple Intelligence is turned off in System Settings"
        case .modelNotReady: return "Apple Intelligence is still downloading"
        @unknown default: return "Apple Intelligence is unavailable"
        }
    }
}

func transcribe(path: String, localeId: String?) async throws {
    let wanted = localeId.map { Locale(identifier: $0) } ?? Locale.current
    var found = await SpeechTranscriber.supportedLocale(equivalentTo: wanted)
    if found == nil { found = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "en-US")) }
    guard let locale = found else {
        fail("Speech recognition does not support this language")
    }
    let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [],
                                        attributeOptions: [.audioTimeRange])
    if let req = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
        try await req.downloadAndInstall()
    }
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    let collect = Task { () -> [[Any]] in
        var words: [[Any]] = []
        for try await result in transcriber.results {
            for run in result.text.runs {
                let text = String(result.text[run.range].characters).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty, let r = run.audioTimeRange else { continue }
                let t0 = (r.start.seconds * 1000).rounded() / 1000
                let t1 = ((r.start.seconds + r.duration.seconds) * 1000).rounded() / 1000
                words.append([t0, t1, text])
            }
        }
        return words
    }
    if let last = try await analyzer.analyzeSequence(from: file) {
        try await analyzer.finalizeAndFinish(through: last)
    } else {
        await analyzer.cancelAndFinishNow()
    }
    emit(["locale": locale.identifier, "words": try await collect.value])
}

func cardSchema() throws -> GenerationSchema {
    let root = DynamicGenerationSchema(name: "Card", properties: [
        .init(name: "title", description: "A short chapter title in title case, 2 to 5 words, no trailing punctuation",
              schema: DynamicGenerationSchema(type: String.self)),
        .init(name: "why", description: "One short sentence, at most 12 words, telling the viewer why this part matters to them",
              schema: DynamicGenerationSchema(type: String.self)),
    ])
    return try GenerationSchema(root: root, dependencies: [])
}

func write() async throws {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let obj = try JSONSerialization.jsonObject(with: input) as? [String: Any],
          let sections = obj["sections"] as? [[String: Any]] else { fail("Bad input") }
    let hint = (obj["hint"] as? String) ?? ""
    let status = writerStatus()
    guard status == "available" else { fail(status) }

    let schema = try cardSchema()
    let instructions = """
    You write on-screen chapter cards for short screen-recording tutorials made for colleagues. \
    Use plain, specific words taken from what the speaker actually covers. Never invent features. \
    British spelling.
    """
    var out: [[String: String]] = []
    var titles: [String] = []
    for (i, s) in sections.enumerated() {
        let text = String(((s["text"] as? String) ?? "").prefix(1500))
        var card = ["title": "", "why": ""]
        if !text.isEmpty {
            do {
                // A fresh session per section keeps each request inside the model's small context.
                let session = LanguageModelSession(instructions: instructions)
                let prompt = "This is part \(i + 1) of \(sections.count)\(hint.isEmpty ? "" : " of a video called \"\(hint)\""). What the speaker says in this part:\n\(text)"
                let r = try await session.respond(to: prompt, schema: schema)
                card["title"] = try r.content.value(String.self, forProperty: "title")
                card["why"] = try r.content.value(String.self, forProperty: "why")
            } catch {
                // Leave blank; the app fills in a rule-based title.
            }
        }
        titles.append(card["title"] ?? "")
        out.append(card)
    }

    var title = ""
    var subtitle = ""
    do {
        let root = DynamicGenerationSchema(name: "Title", properties: [
            .init(name: "title", description: "The video's title, 2 to 6 words, title case, no trailing punctuation",
                  schema: DynamicGenerationSchema(type: String.self)),
            .init(name: "subtitle", description: "One short line, at most 10 words, saying what the viewer will learn",
                  schema: DynamicGenerationSchema(type: String.self)),
        ])
        let session = LanguageModelSession(instructions: instructions)
        let intro = sections.prefix(3).compactMap { $0["text"] as? String }.joined(separator: " ").prefix(1200)
        let prompt = "Chapters: \(titles.filter { !$0.isEmpty }.joined(separator: "; ")).\(hint.isEmpty ? "" : " Working title: \(hint).")\nOpening words: \(intro)"
        let r = try await session.respond(to: prompt, schema: try GenerationSchema(root: root, dependencies: []))
        title = try r.content.value(String.self, forProperty: "title")
        subtitle = try r.content.value(String.self, forProperty: "subtitle")
    } catch {}
    emit(["title": title, "subtitle": subtitle, "sections": out])
}

@main
struct LoomAI {
    static func main() async {
        let args = CommandLine.arguments
        do {
            switch args.count > 1 ? args[1] : "" {
            case "status":
                emit(["speech": SpeechTranscriber.isAvailable, "writer": writerStatus()])
            case "transcribe":
                guard args.count > 2 else { fail("Usage: loom-ai transcribe <audio> [locale]") }
                try await transcribe(path: args[2], localeId: args.count > 3 ? args[3] : nil)
            case "write":
                try await write()
            default:
                fail("Usage: loom-ai status | transcribe <audio> [locale] | write")
            }
        } catch {
            fail(error.localizedDescription)
        }
    }
}
