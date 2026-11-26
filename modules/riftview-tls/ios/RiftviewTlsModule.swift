import CryptoKit
import ExpoModulesCore
import Foundation
import Security

// See modules/riftview-tls/index.ts and mobile_app_reqs.md §4, §9.

/// Fixed DER header that turns a raw 65-byte P-256 point into SubjectPublicKeyInfo.
private let p256SpkiHeader = Data([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
])

/// Files are read in slices of this size (hashing).
private let readSliceSize = 4 * 1024 * 1024

/// Progress events are sent at most this often per transfer.
private let progressInterval: TimeInterval = 0.2

/// SHA-256 of the leaf certificate's SubjectPublicKeyInfo.
private func spkiHash(_ trust: SecTrust) -> Data? {
  guard
    let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
    let leaf = chain.first,
    let key = SecCertificateCopyKey(leaf),
    let raw = SecKeyCopyExternalRepresentation(key, nil) as Data?
  else { return nil }
  // iOS returns the raw EC point (04 || X || Y), not SPKI. The host uses P-256.
  guard raw.count == 65, raw.first == 0x04 else { return nil }
  return Data(SHA256.hash(data: p256SpkiHeader + raw))
}

private func constantTimeEqual(_ a: Data, _ b: Data) -> Bool {
  guard a.count == b.count else { return false }
  var diff: UInt8 = 0
  for i in 0..<a.count { diff |= a[a.startIndex + i] ^ b[b.startIndex + i] }
  return diff == 0
}

private func hex<D: Sequence>(_ digest: D) -> String where D.Element == UInt8 {
  digest.map { String(format: "%02x", $0) }.joined()
}

/// Accepts "file:///…" URIs (what the pickers and expo-file-system give) or plain paths.
private func fileURL(_ pathOrUri: String) -> URL {
  if pathOrUri.hasPrefix("file://"), let url = URL(string: pathOrUri) { return url }
  return URL(fileURLWithPath: pathOrUri)
}

// MARK: - Errors

private func pinMismatchError() -> Exception {
  Exception(
    name: "PinMismatch",
    description: "The host's certificate doesn't match the one saved at pairing. Its identity changed.",
    code: "ERR_PIN_MISMATCH"
  )
}

private func requestFailedError(_ error: Error?) -> Exception {
  Exception(
    name: "RequestFailed",
    description: error?.localizedDescription ?? "Couldn't reach the host.",
    code: "ERR_REQUEST_FAILED"
  )
}

private func cancelledError() -> Exception {
  Exception(name: "Cancelled", description: "The request was cancelled.", code: "ERR_CANCELLED")
}

private func fileError(_ message: String) -> Exception {
  Exception(name: "FileError", description: message, code: "ERR_FILE")
}

// MARK: - Cancellation

/// Running requests by the JS-chosen requestId, so `cancel(requestId)` can stop them.
private final class RequestRegistry: @unchecked Sendable {
  private let lock = NSLock()
  private var tasks: [String: URLSessionTask] = [:]
  private var cancelled: Set<String> = []

  /// Returns false if the request was already cancelled before it started.
  func register(_ id: String, _ task: URLSessionTask) -> Bool {
    lock.lock(); defer { lock.unlock() }
    if cancelled.contains(id) { return false }
    tasks[id] = task
    return true
  }

  func finish(_ id: String) {
    lock.lock(); defer { lock.unlock() }
    tasks[id] = nil
    cancelled.remove(id)
  }

  func cancel(_ id: String) {
    lock.lock()
    let task = tasks[id]
    cancelled.insert(id)
    lock.unlock()
    task?.cancel()
  }

  func isCancelled(_ id: String) -> Bool {
    lock.lock(); defer { lock.unlock() }
    return cancelled.contains(id)
  }
}

// MARK: - Session delegate

/// Pins the certificate and collects the response: into memory, or (downloads)
/// streamed into a file. expectedPin == nil is probe mode (accept any, record it).
private final class TransferDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  let expectedPin: Data?
  private(set) var seenPin: Data?
  private(set) var pinMismatch = false

  /// Downloads: 200 replaces this file, 206 appends to it. Other statuses leave it alone.
  let destination: URL?
  private var fileHandle: FileHandle?
  private(set) var bytesWritten: Int64 = 0
  private(set) var writeError: Error?

  private(set) var response: HTTPURLResponse?
  private(set) var body = Data()

  var onProgress: ((Int64, Int64) -> Void)?
  var onComplete: ((Error?) -> Void)?
  private var lastProgress = Date.distantPast

  init(expectedPin: Data?, destination: URL? = nil) {
    self.expectedPin = expectedPin
    self.destination = destination
  }

  func urlSession(
    _ session: URLSession,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    guard
      challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
      let trust = challenge.protectionSpace.serverTrust,
      let pin = spkiHash(trust)
    else {
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    seenPin = pin
    if let expected = expectedPin, !constantTimeEqual(expected, pin) {
      pinMismatch = true
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    // Pin (or probe) replaces CA and hostname validation: we connect by IP.
    completionHandler(.useCredential, URLCredential(trust: trust))
  }

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    let http = response as? HTTPURLResponse
    self.response = http
    if let destination, let status = http?.statusCode, status == 200 || status == 206 {
      do {
        let fm = FileManager.default
        try fm.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
        if !fm.fileExists(atPath: destination.path) {
          fm.createFile(atPath: destination.path, contents: nil)
        }
        let handle = try FileHandle(forWritingTo: destination)
        if status == 206 {
          try handle.seekToEnd()
        } else {
          try handle.truncate(atOffset: 0) // whole file: start over
        }
        fileHandle = handle
      } catch {
        writeError = error
        completionHandler(.cancel)
        return
      }
    }
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let handle = fileHandle else {
      body.append(data)
      return
    }
    do {
      try handle.write(contentsOf: data)
    } catch {
      writeError = error
      dataTask.cancel()
      return
    }
    bytesWritten += Int64(data.count)
    reportProgress(bytesWritten, dataTask.countOfBytesExpectedToReceive)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didSendBodyData bytesSent: Int64,
    totalBytesSent: Int64,
    totalBytesExpectedToSend: Int64
  ) {
    reportProgress(totalBytesSent, totalBytesExpectedToSend)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    try? fileHandle?.close()
    fileHandle = nil
    onComplete?(error)
  }

  private func reportProgress(_ done: Int64, _ total: Int64) {
    let now = Date()
    guard now.timeIntervalSince(lastProgress) >= progressInterval else { return }
    lastProgress = now
    onProgress?(done, total)
  }
}

private func makeSession(_ delegate: TransferDelegate, timeoutMs: Double) -> URLSession {
  let config = URLSessionConfiguration.ephemeral
  // Idle time between packets, so long streams are fine as long as data flows.
  config.timeoutIntervalForRequest = timeoutMs / 1000
  config.requestCachePolicy = .reloadIgnoringLocalCacheData
  config.urlCache = nil
  config.httpCookieStorage = nil
  return URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
}

private func headerDict(_ http: HTTPURLResponse) -> [String: String] {
  var out: [String: String] = [:]
  for (key, value) in http.allHeaderFields {
    out[String(describing: key).lowercased()] = String(describing: value)
  }
  return out
}

private func decodePin(_ pin: String) -> Data? {
  guard let data = Data(base64Encoded: pin), data.count == 32 else { return nil }
  return data
}

// MARK: - WebSocket (live folder updates, GET /api/events)

/// One pinned WebSocket. Reports the end exactly once, whichever callback sees it first.
private final class SocketDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  let expectedPin: Data
  private(set) var pinMismatch = false
  var onOpen: (() -> Void)?
  var onEnd: ((_ code: Int, _ reason: String, _ error: Error?) -> Void)?
  private let lock = NSLock()
  private var ended = false

  init(expectedPin: Data) {
    self.expectedPin = expectedPin
  }

  func urlSession(
    _ session: URLSession,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    guard
      challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
      let trust = challenge.protectionSpace.serverTrust,
      let pin = spkiHash(trust)
    else {
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    if !constantTimeEqual(expectedPin, pin) {
      pinMismatch = true
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    completionHandler(.useCredential, URLCredential(trust: trust))
  }

  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?
  ) {
    onOpen?()
  }

  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?
  ) {
    end(code: closeCode.rawValue, reason: reason.flatMap { String(data: $0, encoding: .utf8) } ?? "", error: nil)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let ws = task as? URLSessionWebSocketTask
    let code = ws?.closeCode.rawValue ?? 0
    let reason = ws?.closeReason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
    // 0 = no close frame (network dropped, upgrade refused): report 1006 "abnormal".
    end(code: code == 0 ? 1006 : code, reason: reason, error: error)
  }

  private func end(code: Int, reason: String, error: Error?) {
    lock.lock()
    let first = !ended
    ended = true
    lock.unlock()
    if first { onEnd?(code, reason, error) }
  }
}

/// Open sockets by the JS-chosen socketId.
private final class SocketRegistry: @unchecked Sendable {
  private let lock = NSLock()
  private var tasks: [String: URLSessionWebSocketTask] = [:]

  func add(_ id: String, _ task: URLSessionWebSocketTask) {
    lock.lock(); defer { lock.unlock() }
    tasks[id] = task
  }

  func get(_ id: String) -> URLSessionWebSocketTask? {
    lock.lock(); defer { lock.unlock() }
    return tasks[id]
  }

  func remove(_ id: String) {
    lock.lock(); defer { lock.unlock() }
    tasks[id] = nil
  }
}

/// Our own ping, so a dead connection (e.g. after a network switch) is noticed.
private let socketPingInterval: TimeInterval = 30

// MARK: - Module

public class RiftviewTlsModule: Module {
  private let registry = RequestRegistry()
  private let sockets = SocketRegistry()

  /// Reads messages one after another until the socket ends.
  private func receive(_ socketId: String, _ task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      // A failure means the socket ended; SocketDelegate reports that.
      guard case .success(let message) = result else { return }
      switch message {
      case .string(let text):
        self?.sendEvent("onSocketMessage", ["socketId": socketId, "text": text])
      case .data(let data):
        if let text = String(data: data, encoding: .utf8) {
          self?.sendEvent("onSocketMessage", ["socketId": socketId, "text": text])
        }
      @unknown default:
        break
      }
      self?.receive(socketId, task)
    }
  }

  /// Runs one pinned request and resolves with { status, headers, body, bytesWritten }.
  private func run(
    requestId: String,
    request: URLRequest,
    uploadData: Data? = nil,
    pin: Data,
    destination: URL? = nil,
    timeoutMs: Double,
    promise: Promise
  ) {
    let delegate = TransferDelegate(expectedPin: pin, destination: destination)
    let session = makeSession(delegate, timeoutMs: timeoutMs)
    let task: URLSessionTask = uploadData.map { session.uploadTask(with: request, from: $0) }
      ?? session.dataTask(with: request)

    delegate.onProgress = { [weak self] done, total in
      self?.sendEvent("onTransferProgress", [
        "requestId": requestId,
        "bytes": Double(done),
        "total": Double(max(total, -1)),
      ])
    }
    delegate.onComplete = { [registry] error in
      defer {
        session.finishTasksAndInvalidate()
        registry.finish(requestId)
      }
      if registry.isCancelled(requestId) {
        promise.reject(cancelledError())
        return
      }
      if delegate.pinMismatch {
        promise.reject(pinMismatchError())
        return
      }
      if let writeError = delegate.writeError {
        promise.reject(fileError("Couldn't save the file: \(writeError.localizedDescription)"))
        return
      }
      guard let http = delegate.response else {
        promise.reject(requestFailedError(error))
        return
      }
      promise.resolve([
        "status": http.statusCode,
        "headers": headerDict(http),
        "body": String(data: delegate.body, encoding: .utf8) ?? "",
        "bytesWritten": Double(delegate.bytesWritten),
        // A download cut short (e.g. the file was edited on the host) ends with an error
        // after some bytes; JS compares bytesWritten with Content-Length and resumes.
        "incomplete": error != nil,
      ])
    }

    guard registry.register(requestId, task) else {
      session.invalidateAndCancel()
      promise.reject(cancelledError())
      return
    }
    task.resume()
  }

  public func definition() -> ModuleDefinition {
    Name("RiftviewTls")

    Events("onTransferProgress", "onSocketOpen", "onSocketMessage", "onSocketClose")

    // Opens a WebSocket pinned like request(). Results arrive as events:
    // onSocketOpen, onSocketMessage { text }, and exactly one onSocketClose
    // { code, reason, status (HTTP status if the upgrade was refused), pinMismatch, error }.
    Function("openSocket") { (socketId: String, urlString: String, headers: [String: String], pin: String) in
      guard let url = URL(string: urlString), let expected = decodePin(pin) else {
        self.sendEvent("onSocketClose", [
          "socketId": socketId, "code": 1006, "reason": "", "status": 0, "pinMismatch": false,
          "error": "Invalid address or pin.",
        ])
        return
      }
      var request = URLRequest(url: url)
      for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }

      let delegate = SocketDelegate(expectedPin: expected)
      let config = URLSessionConfiguration.ephemeral
      // Quiet folders send nothing for a long time; liveness comes from our pings instead.
      config.timeoutIntervalForRequest = 24 * 3600
      config.urlCache = nil
      config.httpCookieStorage = nil
      let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
      let task = session.webSocketTask(with: request)

      let pinger = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
      pinger.schedule(deadline: .now() + socketPingInterval, repeating: socketPingInterval)
      pinger.setEventHandler { [weak task] in
        task?.sendPing { error in
          if error != nil { task?.cancel() } // no pong: ends with code 1006
        }
      }

      delegate.onOpen = { [weak self] in
        self?.sendEvent("onSocketOpen", ["socketId": socketId])
        self?.receive(socketId, task)
      }
      delegate.onEnd = { [weak self, weak delegate] code, reason, error in
        pinger.cancel()
        session.finishTasksAndInvalidate()
        self?.sockets.remove(socketId)
        self?.sendEvent("onSocketClose", [
          "socketId": socketId,
          "code": code,
          "reason": reason,
          "status": (task.response as? HTTPURLResponse)?.statusCode ?? 0,
          "pinMismatch": delegate?.pinMismatch ?? false,
          "error": error?.localizedDescription ?? "",
        ])
      }

      self.sockets.add(socketId, task)
      task.resume()
      pinger.resume()
    }

    Function("socketSend") { (socketId: String, text: String) in
      // A failed send means the socket is ending; onSocketClose follows.
      self.sockets.get(socketId)?.send(.string(text)) { _ in }
    }

    Function("socketClose") { (socketId: String) in
      self.sockets.get(socketId)?.cancel(with: .normalClosure, reason: nil)
    }

    AsyncFunction("probePin") { (host: String, port: Int, timeoutMs: Double, promise: Promise) in
      guard let url = URL(string: "https://\(host):\(port)/api/health") else {
        promise.reject(requestFailedError(nil))
        return
      }
      let delegate = TransferDelegate(expectedPin: nil)
      let session = makeSession(delegate, timeoutMs: timeoutMs)
      delegate.onComplete = { error in
        session.finishTasksAndInvalidate()
        // The pin is captured during the TLS handshake, so it's available even
        // if the HTTP part failed afterwards.
        if let pin = delegate.seenPin {
          promise.resolve(pin.base64EncodedString())
        } else {
          promise.reject(requestFailedError(error))
        }
      }
      session.dataTask(with: url).resume()
    }

    AsyncFunction("request") {
      (requestId: String, method: String, urlString: String, headers: [String: String], body: String?,
       pin: String, timeoutMs: Double, promise: Promise) in
      guard let url = URL(string: urlString), let expected = decodePin(pin) else {
        promise.reject(requestFailedError(nil))
        return
      }
      var request = URLRequest(url: url)
      request.httpMethod = method
      for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
      if let body { request.httpBody = body.data(using: .utf8) }
      self.run(requestId: requestId, request: request, pin: expected, timeoutMs: timeoutMs, promise: promise)
    }

    // Streams the response body into destPath: 200 replaces the file, 206 appends.
    // Send Range / If-Range in `headers` to resume.
    AsyncFunction("download") {
      (requestId: String, urlString: String, headers: [String: String], pin: String, destPath: String,
       timeoutMs: Double, promise: Promise) in
      guard let url = URL(string: urlString), let expected = decodePin(pin) else {
        promise.reject(requestFailedError(nil))
        return
      }
      var request = URLRequest(url: url)
      request.httpMethod = "GET"
      for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
      self.run(
        requestId: requestId, request: request, pin: expected, destination: fileURL(destPath),
        timeoutMs: timeoutMs, promise: promise)
    }

    // Reads one slice of a local file, hashes it and PUTs it with X-Chunk-SHA256.
    AsyncFunction("uploadChunk") {
      (requestId: String, urlString: String, headers: [String: String], pin: String, filePath: String,
       offset: Double, length: Double, timeoutMs: Double, promise: Promise) in
      guard let url = URL(string: urlString), let expected = decodePin(pin) else {
        promise.reject(requestFailedError(nil))
        return
      }
      let data: Data
      do {
        let handle = try FileHandle(forReadingFrom: fileURL(filePath))
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(offset))
        data = try handle.read(upToCount: Int(length)) ?? Data()
      } catch {
        promise.reject(fileError("Couldn't read the file to upload: \(error.localizedDescription)"))
        return
      }
      guard data.count == Int(length) else {
        promise.reject(fileError("The file changed while it was being uploaded."))
        return
      }
      var request = URLRequest(url: url)
      request.httpMethod = "PUT"
      for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
      request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
      request.setValue(hex(SHA256.hash(data: data)), forHTTPHeaderField: "X-Chunk-SHA256")
      self.run(
        requestId: requestId, request: request, uploadData: data, pin: expected, timeoutMs: timeoutMs,
        promise: promise)
    }

    // SHA-256 (lowercase hex) and size of a local file, read in 4 MiB slices.
    AsyncFunction("hashFile") { (requestId: String, path: String) -> [String: Any] in
      defer { self.registry.finish(requestId) }
      let handle: FileHandle
      do {
        handle = try FileHandle(forReadingFrom: fileURL(path))
      } catch {
        throw fileError("Couldn't open the file: \(error.localizedDescription)")
      }
      defer { try? handle.close() }
      var hasher = SHA256()
      var size: Int64 = 0
      var lastProgress = Date.distantPast
      while true {
        if self.registry.isCancelled(requestId) { throw cancelledError() }
        let slice: Data
        do {
          slice = try handle.read(upToCount: readSliceSize) ?? Data()
        } catch {
          throw fileError("Couldn't read the file: \(error.localizedDescription)")
        }
        if slice.isEmpty { break }
        hasher.update(data: slice)
        size += Int64(slice.count)
        if Date().timeIntervalSince(lastProgress) >= progressInterval {
          lastProgress = Date()
          self.sendEvent("onTransferProgress", ["requestId": requestId, "bytes": Double(size), "total": -1.0])
        }
      }
      return ["sha256": hex(hasher.finalize()), "size": Double(size)]
    }

    // Stops a running request, download, upload chunk or hash. The host notices
    // the closed connection and stops its work too.
    Function("cancel") { (requestId: String) in
      self.registry.cancel(requestId)
    }
  }
}
