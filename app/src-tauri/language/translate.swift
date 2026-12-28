// Orchid's translator: a small program the app starts the first time a word is
// looked up. It reads requests on stdin and answers on stdout, one JSON object
// a line, using macOS's own translator, so nothing leaves the computer. A
// process of its own, as the translator's API is Swift only and what it loads
// goes once it ends: when Orchid closes its stdin, or after five quiet minutes.
import Foundation
import NaturalLanguage
import Translation

struct Request: Decodable {
  let id: Int
  let from: String
  let to: String
  /// Empty: get the translator ready for the pair, and answer once it is.
  let text: String
  /// The sentence `text`, a word, is in: its dictionary form is asked for too.
  let within: String?
}

/// What a word of a sentence became in its translation: where it is in the
/// sentence (UTF-16, as JavaScript counts), and the words that say it there.
struct Part: Encodable {
  let from: Int
  let to: Int
  let text: String
}

struct Reply: Encodable {
  let id: Int
  var text: String?
  /// A sentence's, where macOS can tell (26.4 on).
  var parts: [Part]?
  var lemma: String?
  /// "notInstalled", "unsupported", or what went wrong.
  var error: String?
}

/// One translation at a time each; words and sentences have their own, so a
/// word never waits for the sentence before it.
actor Lane {
  private var sessions: [String: TranslationSession] = [:]

  func translate(_ text: String, from: String, to: String) async throws -> String {
    try await asking(from: from, to: to) { try await $0.translate(text).targetText }
  }

  /// The sentence with each word marked as a link of its own: the translator
  /// carries the marks over to the words that came of it.
  @available(macOS 26.4, *)
  func sentence(_ text: String, from: String, to: String) async throws -> (String, [Part]) {
    let tokenizer = NLTokenizer(unit: .word)
    tokenizer.string = text
    tokenizer.setLanguage(NLLanguage(from))
    let words = tokenizer.tokens(for: text.startIndex..<text.endIndex)
    var marked = AttributedString()
    var at = text.startIndex
    for (i, word) in words.enumerated() {
      marked += AttributedString(text[at..<word.lowerBound])
      var link = AttributedString(text[word])
      link.link = URL(string: "word:\(i)")
      marked += link
      at = word.upperBound
    }
    marked += AttributedString(text[at...])
    let response = try await asking(from: from, to: to) { try await $0.translate(marked) }
    var said: [Int: [String]] = [:]
    if let target = response.attributedTargetText {
      for run in target.runs {
        guard let link = run.link, link.scheme == "word", let i = Int(link.absoluteString.dropFirst(5)) else { continue }
        let words = String(target[run.range].characters).trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters))
        if !words.isEmpty { said[i, default: []].append(words) }
      }
    }
    let parts = words.enumerated().compactMap { i, word -> Part? in
      // One in pieces is a construction ("at … o'clock"), not a meaning.
      guard let pieces = said[i], pieces.count == 1 else { return nil }
      let place = NSRange(word, in: text)
      return Part(from: place.location, to: place.location + place.length, text: pieces[0])
    }
    return (response.targetText, parts)
  }

  private func asking<T>(from: String, to: String, _ ask: (TranslationSession) async throws -> T) async throws -> T {
    let pair = "\(from)>\(to)"
    let session = sessions[pair] ?? TranslationSession(
      installedSource: Locale.Language(identifier: from), target: Locale.Language(identifier: to))
    sessions[pair] = session
    do {
      return try await ask(session)
    } catch {
      sessions[pair] = nil
      throw error
    }
  }
}

func lemma(of word: String, in sentence: String, language: String) -> String? {
  // Whole, and in either case: a word that starts its sentence is asked for without its capital.
  let whole = "\\b\(NSRegularExpression.escapedPattern(for: word))\\b"
  guard let at = sentence.range(of: whole, options: [.regularExpression, .caseInsensitive]) ?? sentence.range(of: word)
  else { return nil }
  let tagger = NLTagger(tagSchemes: [.lemma])
  tagger.string = sentence
  tagger.setLanguage(NLLanguage(language), range: sentence.startIndex..<sentence.endIndex)
  return tagger.tag(at: at.lowerBound, unit: .word, scheme: .lemma).0?.rawValue
}

actor Clock {
  private var last = ContinuousClock.now
  func touch() { last = .now }
  func quiet() -> Duration { ContinuousClock.now - last }
}

@main struct Translator {
  static let words = Lane()
  static let sentences = Lane()
  static let clock = Clock()
  static let writing = NSLock()

  static func send(_ reply: Reply) {
    guard var line = try? JSONEncoder().encode(reply) else { return }
    line.append(0x0A)
    writing.withLock { FileHandle.standardOutput.write(line) }
  }

  static func answer(_ ask: Request) async {
    var reply = Reply(id: ask.id)
    do {
      if ask.text.isEmpty {
        _ = try await words.translate("a", from: ask.from, to: ask.to)
        reply.text = ""
      } else {
        if let sentence = ask.within { reply.lemma = lemma(of: ask.text, in: sentence, language: ask.from) }
        if ask.within != nil {
          reply.text = try await words.translate(ask.text, from: ask.from, to: ask.to)
        } else if #available(macOS 26.4, *) {
          (reply.text, reply.parts) = try await sentences.sentence(ask.text, from: ask.from, to: ask.to)
        } else {
          reply.text = try await sentences.translate(ask.text, from: ask.from, to: ask.to)
        }
      }
    } catch TranslationError.notInstalled {
      reply.error = "notInstalled"
    } catch TranslationError.unsupportedLanguagePairing {
      reply.error = "unsupported"
    } catch TranslationError.unsupportedSourceLanguage {
      reply.error = "unsupported"
    } catch {
      reply.error = error.localizedDescription
    }
    send(reply)
    await clock.touch()
  }

  static func main() async {
    Task {
      while await clock.quiet() < .seconds(300) { try? await Task.sleep(for: .seconds(30)) }
      exit(0)
    }
    do {
      for try await line in FileHandle.standardInput.bytes.lines {
        guard let ask = try? JSONDecoder().decode(Request.self, from: Data(line.utf8)) else { continue }
        await clock.touch()
        Task { await answer(ask) }
      }
    } catch {}
    exit(0)
  }
}
