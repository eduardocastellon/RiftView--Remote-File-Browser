import AVFoundation
import CryptoKit
import ExpoModulesCore

// See modules/riftview-audio/index.ts.
//
// Playback runs through AVAudioEngine:  AVAudioPlayerNode → AVAudioUnitTimePitch → mixer.
// The time-pitch unit changes speed (rate 1/32…32) and pitch (±2400 cents,
// i.e. ±24 semitones) independently of each other.

/// Accepts "file:///…" URIs or plain paths.
private func fileURL(_ pathOrUri: String) -> URL {
  if pathOrUri.hasPrefix("file://"), let url = URL(string: pathOrUri) { return url }
  return URL(fileURLWithPath: pathOrUri)
}

private func hex<D: Sequence>(_ digest: D) -> String where D.Element == UInt8 {
  digest.map { String(format: "%02x", $0) }.joined()
}

private func unsupportedError(_ error: Error) -> Exception {
  Exception(
    name: "Unsupported",
    description: "This audio format can't be played on this phone. (\(error.localizedDescription))",
    code: "ERR_AUDIO_UNSUPPORTED"
  )
}

// MARK: - Metadata

/// Title, artist, album and the embedded cover art (written to a temporary file).
private func readMetadata(_ url: URL) async -> [String: Any] {
  var out: [String: Any] = [:]
  let asset = AVURLAsset(url: url)
  guard let items = try? await asset.load(.commonMetadata) else { return out }

  func string(_ id: AVMetadataIdentifier) async -> String? {
    guard let item = AVMetadataItem.metadataItems(from: items, filteredByIdentifier: id).first,
      let value = try? await item.load(.stringValue)
    else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  if let title = await string(.commonIdentifierTitle) { out["title"] = title }
  if let artist = await string(.commonIdentifierArtist) { out["artist"] = artist }
  if let album = await string(.commonIdentifierAlbumName) { out["album"] = album }

  if let item = AVMetadataItem.metadataItems(from: items, filteredByIdentifier: .commonIdentifierArtwork).first,
    let data = try? await item.load(.dataValue), !data.isEmpty
  {
    // Named after its content: the same cover is written once and cached by expo-image.
    let name = hex(SHA256.hash(data: data)).prefix(32)
    let dest = FileManager.default.temporaryDirectory.appendingPathComponent("riftview-artwork-\(name)")
    if FileManager.default.fileExists(atPath: dest.path) || (try? data.write(to: dest, options: .atomic)) != nil {
      out["artworkUri"] = dest.absoluteString
    }
  }
  return out
}

// MARK: - Player

private final class EnginePlayer {
  private let engine = AVAudioEngine()
  private let node = AVAudioPlayerNode()
  private let timePitch = AVAudioUnitTimePitch()
  private let file: AVAudioFile
  private let sampleRate: Double
  private let length: AVAudioFramePosition
  private let emit: (String, [String: Any]) -> Void

  /// File frame where the scheduled segment starts (node sample time 0).
  private var segmentStart: AVAudioFramePosition = 0
  /// Position while not playing.
  private var pausedAt: AVAudioFramePosition = 0
  private(set) var playing = false
  /// Bumped whenever segments are dropped, so their completion callbacks are ignored.
  private var generation = 0
  private var timer: Timer?
  private var observers: [NSObjectProtocol] = []

  var duration: Double { Double(length) / sampleRate }

  init(url: URL, emit: @escaping (String, [String: Any]) -> Void) throws {
    file = try AVAudioFile(forReading: url)
    sampleRate = file.processingFormat.sampleRate
    length = file.length
    self.emit = emit

    engine.attach(node)
    engine.attach(timePitch)
    engine.connect(node, to: timePitch, format: file.processingFormat)
    engine.connect(timePitch, to: engine.mainMixerNode, format: file.processingFormat)
    engine.prepare()

    let center = NotificationCenter.default
    let session = AVAudioSession.sharedInstance()
    // A call, an alarm, Siri…: pause (like other players; the user resumes).
    observers.append(
      center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: .main) {
        [weak self] note in
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          AVAudioSession.InterruptionType(rawValue: raw) == .began
        else { return }
        self?.pause()
      })
    // Headphones unplugged / Bluetooth gone: pause instead of playing out loud.
    observers.append(
      center.addObserver(forName: AVAudioSession.routeChangeNotification, object: session, queue: .main) {
        [weak self] note in
        guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
          AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable
        else { return }
        self?.pause()
      })
    // The output changed and the engine stopped itself: pause; play() restarts it.
    observers.append(
      center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) {
        [weak self] _ in self?.pause()
      })
  }

  private func currentFrame() -> AVAudioFramePosition {
    guard playing, let nodeTime = node.lastRenderTime, let playerTime = node.playerTime(forNodeTime: nodeTime)
    else { return playing ? segmentStart : pausedAt }
    return min(max(segmentStart + playerTime.sampleTime, 0), length)
  }

  var position: Double { Double(currentFrame()) / sampleRate }

  /// Drops whatever is scheduled and schedules the rest of the file from `frame`.
  private func schedule(from frame: AVAudioFramePosition) {
    generation += 1
    let current = generation
    node.stop()
    segmentStart = frame
    let remaining = length - frame
    guard remaining > 0 else { return }
    node.scheduleSegment(
      file, startingFrame: frame, frameCount: AVAudioFrameCount(remaining), at: nil,
      completionCallbackType: .dataPlayedBack
    ) { [weak self] _ in
      DispatchQueue.main.async {
        guard let self, self.generation == current, self.playing else { return }
        self.finished()
      }
    }
  }

  func play() throws {
    if playing { return }
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.playback, mode: .default)
    try session.setActive(true)
    if !engine.isRunning { try engine.start() }
    if pausedAt >= length { pausedAt = 0 }
    schedule(from: pausedAt)
    node.play()
    playing = true
    startTimer()
    emitStatus()
  }

  func pause() {
    guard playing else { return }
    pausedAt = currentFrame()
    playing = false
    generation += 1
    node.stop()
    stopTimer()
    emitStatus()
  }

  func seek(to seconds: Double) {
    let frame = min(max(AVAudioFramePosition(seconds * sampleRate), 0), length)
    if playing {
      schedule(from: frame)
      node.play()
    } else {
      pausedAt = frame
    }
    emitStatus()
  }

  func setRate(_ rate: Double) {
    timePitch.rate = Float(min(max(rate, 1.0 / 32.0), 32.0))
  }

  func setPitch(_ semitones: Double) {
    timePitch.pitch = Float(min(max(semitones, -24), 24) * 100)
  }

  /// Played to the end: back to the start, paused.
  private func finished() {
    playing = false
    generation += 1
    node.stop()
    pausedAt = 0
    stopTimer()
    emitStatus()
    emit("onAudioEnded", [:])
  }

  func unload() {
    generation += 1
    playing = false
    node.stop()
    engine.stop()
    stopTimer()
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    observers.removeAll()
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func startTimer() {
    stopTimer()
    let t = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in self?.emitStatus() }
    RunLoop.main.add(t, forMode: .common)  // keeps ticking while the user scrolls
    timer = t
  }

  private func stopTimer() {
    timer?.invalidate()
    timer = nil
  }

  private func emitStatus() {
    emit("onAudioStatus", ["position": position, "duration": duration, "playing": playing])
  }
}

// MARK: - Module

public class RiftviewAudioModule: Module {
  private var player: EnginePlayer?

  public func definition() -> ModuleDefinition {
    Name("RiftviewAudio")

    Events("onAudioStatus", "onAudioEnded")

    AsyncFunction("getMetadata") { (uri: String) async -> [String: Any] in
      await readMetadata(fileURL(uri))
    }

    AsyncFunction("load") { (uri: String) throws -> [String: Any] in
      self.player?.unload()
      self.player = nil
      do {
        let p = try EnginePlayer(url: fileURL(uri)) { [weak self] name, body in
          self?.sendEvent(name, body)
        }
        self.player = p
        return ["duration": p.duration]
      } catch {
        throw unsupportedError(error)
      }
    }.runOnQueue(.main)

    AsyncFunction("play") {
      try self.player?.play()
    }.runOnQueue(.main)

    AsyncFunction("pause") {
      self.player?.pause()
    }.runOnQueue(.main)

    AsyncFunction("seekTo") { (seconds: Double) in
      self.player?.seek(to: seconds)
    }.runOnQueue(.main)

    AsyncFunction("setRate") { (rate: Double) in
      self.player?.setRate(rate)
    }.runOnQueue(.main)

    AsyncFunction("setPitch") { (semitones: Double) in
      self.player?.setPitch(semitones)
    }.runOnQueue(.main)

    AsyncFunction("unload") {
      self.player?.unload()
      self.player = nil
    }.runOnQueue(.main)

    OnDestroy {
      let p = self.player
      self.player = nil
      DispatchQueue.main.async { p?.unload() }
    }
  }
}
