package expo.modules.riftviewtls

import android.net.Uri
import android.os.Bundle
import android.util.Base64
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

// See modules/riftview-tls/index.ts and mobile_app_reqs.md §4, §9.

private const val READ_SLICE_SIZE = 4 * 1024 * 1024
private const val PROGRESS_INTERVAL_MS = 200L

class PinMismatchException :
  CodedException("ERR_PIN_MISMATCH", "The host's certificate doesn't match the one saved at pairing. Its identity changed.", null)

class RequestFailedException(cause: Throwable?) :
  CodedException("ERR_REQUEST_FAILED", cause?.localizedMessage ?: "Couldn't reach the host.", cause)

class CancelledException : CodedException("ERR_CANCELLED", "The request was cancelled.", null)

class FileException(message: String, cause: Throwable? = null) : CodedException("ERR_FILE", message, cause)

/**
 * expected == null: probe mode, accept any certificate and record its hash.
 * expected != null: accept only that hash. Replaces CA and hostname validation.
 */
private class PinningTrustManager(private val expected: ByteArray?) : X509TrustManager {
  @Volatile var seenPin: ByteArray? = null
  @Volatile var pinMismatch = false

  override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
    throw CertificateException("Client certificates aren't used")
  }

  override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
    val leaf = chain.firstOrNull() ?: throw CertificateException("No certificate")
    // getEncoded() on the public key is already the SubjectPublicKeyInfo DER.
    val pin = MessageDigest.getInstance("SHA-256").digest(leaf.publicKey.encoded)
    seenPin = pin
    if (expected != null && !MessageDigest.isEqual(expected, pin)) {
      pinMismatch = true
      throw CertificateException("Certificate pin mismatch")
    }
  }

  override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf()
}

/** timeoutMs is the idle/read timeout; callTimeoutMs = 0 means no overall limit (streams). */
private fun clientFor(trustManager: PinningTrustManager, timeoutMs: Long, callTimeoutMs: Long = timeoutMs): OkHttpClient {
  val ssl = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trustManager), null) }
  return OkHttpClient.Builder()
    .sslSocketFactory(ssl.socketFactory, trustManager)
    // We connect by IP and the cert names riftview.local; the pin is the identity check.
    .hostnameVerifier { _, _ -> true }
    .connectTimeout(minOf(timeoutMs, 30_000L), TimeUnit.MILLISECONDS)
    .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
    .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)
    .callTimeout(callTimeoutMs, TimeUnit.MILLISECONDS)
    .cache(null)
    .build()
}

private fun decodePin(pin: String): ByteArray {
  val expected = try {
    Base64.decode(pin, Base64.DEFAULT)
  } catch (e: IllegalArgumentException) {
    throw RequestFailedException(e)
  }
  if (expected.size != 32) throw RequestFailedException(null)
  return expected
}

/** Accepts "file:///…" URIs (what the pickers and expo-file-system give) or plain paths. */
private fun fileOf(pathOrUri: String): File =
  if (pathOrUri.startsWith("file://")) File(Uri.parse(pathOrUri).path ?: pathOrUri) else File(pathOrUri)

private fun ByteArray.toHex(): String = joinToString("") { "%02x".format(it) }

private fun Response.headerMap(): Map<String, String> =
  headers.associate { (name, value) -> name.lowercase() to value }

/** Running requests by the JS-chosen requestId, so `cancel(requestId)` can stop them. */
private class RequestRegistry {
  private val calls = ConcurrentHashMap<String, Call>()
  private val cancelled = ConcurrentHashMap.newKeySet<String>()

  /** Returns false if the request was already cancelled before it started. */
  fun register(id: String, call: Call): Boolean {
    calls[id] = call
    if (cancelled.contains(id)) {
      call.cancel()
      return false
    }
    return true
  }

  fun finish(id: String) {
    calls.remove(id)
    cancelled.remove(id)
  }

  fun cancel(id: String) {
    cancelled.add(id)
    calls[id]?.cancel()
  }

  fun isCancelled(id: String) = cancelled.contains(id)
}

class RiftviewTlsModule : Module() {
  private val requests = RequestRegistry()

  /** Open WebSockets (live folder updates) by the JS-chosen socketId. */
  private val sockets = ConcurrentHashMap<String, WebSocket>()

  private fun socketClosed(socketId: String, code: Int, reason: String, status: Int, pinMismatch: Boolean, error: String) {
    sockets.remove(socketId)
    sendEvent("onSocketClose", Bundle().apply {
      putString("socketId", socketId)
      putInt("code", code)
      putString("reason", reason)
      putInt("status", status)
      putBoolean("pinMismatch", pinMismatch)
      putString("error", error)
    })
  }

  private fun progress(requestId: String, bytes: Long, total: Long) {
    sendEvent("onTransferProgress", Bundle().apply {
      putString("requestId", requestId)
      putDouble("bytes", bytes.toDouble())
      putDouble("total", total.toDouble())
    })
  }

  /** Runs a pinned call, mapping failures to the module's error codes. */
  private fun <T> runCall(
    requestId: String,
    client: OkHttpClient,
    trustManager: PinningTrustManager,
    request: Request,
    handle: (Call, Response) -> T,
  ): T {
    val call = client.newCall(request)
    try {
      if (!requests.register(requestId, call)) throw CancelledException()
      call.execute().use { response -> return handle(call, response) }
    } catch (e: CodedException) {
      throw e
    } catch (e: Exception) {
      if (requests.isCancelled(requestId)) throw CancelledException()
      if (trustManager.pinMismatch) throw PinMismatchException()
      throw RequestFailedException(e)
    } finally {
      requests.finish(requestId)
      client.connectionPool.evictAll()
    }
  }

  override fun definition() = ModuleDefinition {
    Name("RiftviewTls")

    Events("onTransferProgress", "onSocketOpen", "onSocketMessage", "onSocketClose")

    // Opens a WebSocket pinned like request(). Results arrive as events:
    // onSocketOpen, onSocketMessage { text }, and exactly one onSocketClose
    // { code, reason, status (HTTP status if the upgrade was refused), pinMismatch, error }.
    Function("openSocket") { socketId: String, url: String, headers: Map<String, String>, pin: String ->
      val expected = try {
        decodePin(pin)
      } catch (e: CodedException) {
        socketClosed(socketId, 1006, "", 0, false, "Invalid pin.")
        return@Function
      }
      val trustManager = PinningTrustManager(expected)
      // No read or call timeout: quiet folders send nothing for a long time.
      // OkHttp's own pings (no pong = failure) notice a dead connection.
      val client = clientFor(trustManager, timeoutMs = 15_000L, callTimeoutMs = 0).newBuilder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(30, TimeUnit.SECONDS)
        .build()
      val builder = try {
        Request.Builder().url(url)
      } catch (e: IllegalArgumentException) {
        socketClosed(socketId, 1006, "", 0, false, "Invalid address.")
        return@Function
      }
      headers.forEach { (name, value) -> builder.header(name, value) }

      val ended = AtomicBoolean(false)
      fun end(code: Int, reason: String, status: Int, error: String) {
        if (!ended.compareAndSet(false, true)) return
        client.dispatcher.executorService.shutdown()
        client.connectionPool.evictAll()
        socketClosed(socketId, code, reason, status, trustManager.pinMismatch, error)
      }

      val socket = client.newWebSocket(builder.build(), object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          sendEvent("onSocketOpen", Bundle().apply { putString("socketId", socketId) })
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
          sendEvent("onSocketMessage", Bundle().apply {
            putString("socketId", socketId)
            putString("text", text)
          })
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
          webSocket.close(code, null)
          end(code, reason, 101, "")
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          end(code, reason, 101, "")
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          end(1006, "", response?.code ?: 0, t.localizedMessage ?: "")
        }
      })
      sockets[socketId] = socket
      // It may already have failed (before it was stored): don't keep it.
      if (ended.get()) sockets.remove(socketId)
    }

    Function("socketSend") { socketId: String, text: String ->
      sockets[socketId]?.send(text)
    }

    Function("socketClose") { socketId: String ->
      sockets[socketId]?.close(1000, null)
    }

    // Async functions run off the main thread, so blocking execute() is fine.
    AsyncFunction("probePin") { host: String, port: Int, timeoutMs: Double ->
      val trustManager = PinningTrustManager(expected = null)
      val client = clientFor(trustManager, timeoutMs.toLong())
      val request = Request.Builder().url("https://$host:$port/api/health").build()
      var failure: Throwable? = null
      try {
        client.newCall(request).execute().close()
      } catch (e: Exception) {
        failure = e
      } finally {
        client.connectionPool.evictAll()
      }
      // Captured during the handshake, so it's available even if HTTP failed afterwards.
      val pin = trustManager.seenPin ?: throw RequestFailedException(failure)
      Base64.encodeToString(pin, Base64.NO_WRAP)
    }

    AsyncFunction("request") { requestId: String, method: String, url: String, headers: Map<String, String>, body: String?, pin: String, timeoutMs: Double ->
      val trustManager = PinningTrustManager(decodePin(pin))
      val client = clientFor(trustManager, timeoutMs.toLong())
      val contentType = headers.entries.firstOrNull { it.key.equals("content-type", true) }?.value
      val requestBody = body?.toRequestBody(contentType?.toMediaTypeOrNull())
      val builder = Request.Builder().url(url).method(method, requestBody)
      headers.forEach { (name, value) -> builder.header(name, value) }

      runCall(requestId, client, trustManager, builder.build()) { _, response ->
        mapOf(
          "status" to response.code,
          "headers" to response.headerMap(),
          "body" to (response.body?.string() ?: ""),
          "bytesWritten" to 0.0,
          "incomplete" to false,
        )
      }
    }

    // Streams the response body into destPath: 200 replaces the file, 206 appends.
    // Send Range / If-Range in `headers` to resume.
    AsyncFunction("download") { requestId: String, url: String, headers: Map<String, String>, pin: String, destPath: String, timeoutMs: Double ->
      val trustManager = PinningTrustManager(decodePin(pin))
      // No overall time limit: big files take as long as they take while data flows.
      val client = clientFor(trustManager, timeoutMs.toLong(), callTimeoutMs = 0)
      val builder = Request.Builder().url(url).get()
      headers.forEach { (name, value) -> builder.header(name, value) }
      val dest = fileOf(destPath)

      runCall(requestId, client, trustManager, builder.build()) { call, response ->
        val status = response.code
        var bytesWritten = 0L
        var incomplete = false
        var errorBody = ""
        if (status == 200 || status == 206) {
          val total = response.body?.contentLength() ?: -1L
          dest.parentFile?.mkdirs()
          try {
            FileOutputStream(dest, status == 206).use { out ->
              val source = response.body?.byteStream() ?: throw IOException("Empty response")
              val buffer = ByteArray(64 * 1024)
              var lastProgress = 0L
              while (true) {
                val n = try {
                  source.read(buffer)
                } catch (e: IOException) {
                  if (requests.isCancelled(requestId) || call.isCanceled()) throw CancelledException()
                  // Cut short (e.g. the file was edited on the host): JS resumes.
                  incomplete = true
                  break
                }
                if (n < 0) break
                out.write(buffer, 0, n)
                bytesWritten += n
                val now = System.currentTimeMillis()
                if (now - lastProgress >= PROGRESS_INTERVAL_MS) {
                  lastProgress = now
                  progress(requestId, bytesWritten, total)
                }
              }
            }
          } catch (e: CodedException) {
            throw e
          } catch (e: IOException) {
            throw FileException("Couldn't save the file: ${e.localizedMessage}", e)
          }
        } else {
          errorBody = response.body?.string() ?: ""
        }
        mapOf(
          "status" to status,
          "headers" to response.headerMap(),
          "body" to errorBody,
          "bytesWritten" to bytesWritten.toDouble(),
          "incomplete" to incomplete,
        )
      }
    }

    // Reads one slice of a local file, hashes it and PUTs it with X-Chunk-SHA256.
    AsyncFunction("uploadChunk") { requestId: String, url: String, headers: Map<String, String>, pin: String, filePath: String, offset: Double, length: Double, timeoutMs: Double ->
      val bytes = ByteArray(length.toInt())
      try {
        RandomAccessFile(fileOf(filePath), "r").use { file ->
          if (file.length() < offset.toLong() + length.toLong()) {
            throw FileException("The file changed while it was being uploaded.")
          }
          file.seek(offset.toLong())
          file.readFully(bytes)
        }
      } catch (e: CodedException) {
        throw e
      } catch (e: IOException) {
        throw FileException("Couldn't read the file to upload: ${e.localizedMessage}", e)
      }
      val chunkHash = MessageDigest.getInstance("SHA-256").digest(bytes).toHex()

      val trustManager = PinningTrustManager(decodePin(pin))
      val client = clientFor(trustManager, timeoutMs.toLong())
      val builder = Request.Builder()
        .url(url)
        .put(bytes.toRequestBody("application/octet-stream".toMediaTypeOrNull()))
      headers.forEach { (name, value) -> builder.header(name, value) }
      builder.header("X-Chunk-SHA256", chunkHash)

      runCall(requestId, client, trustManager, builder.build()) { _, response ->
        mapOf(
          "status" to response.code,
          "headers" to response.headerMap(),
          "body" to (response.body?.string() ?: ""),
          "bytesWritten" to 0.0,
          "incomplete" to false,
        )
      }
    }

    // SHA-256 (lowercase hex) and size of a local file, read in 4 MiB slices.
    AsyncFunction("hashFile") { requestId: String, path: String ->
      try {
        val digest = MessageDigest.getInstance("SHA-256")
        var size = 0L
        var lastProgress = 0L
        FileInputStream(fileOf(path)).use { input ->
          val buffer = ByteArray(READ_SLICE_SIZE)
          while (true) {
            if (requests.isCancelled(requestId)) throw CancelledException()
            val n = input.read(buffer)
            if (n < 0) break
            digest.update(buffer, 0, n)
            size += n
            val now = System.currentTimeMillis()
            if (now - lastProgress >= PROGRESS_INTERVAL_MS) {
              lastProgress = now
              progress(requestId, size, -1)
            }
          }
        }
        mapOf("sha256" to digest.digest().toHex(), "size" to size.toDouble())
      } catch (e: CodedException) {
        throw e
      } catch (e: IOException) {
        throw FileException("Couldn't read the file: ${e.localizedMessage}", e)
      } finally {
        requests.finish(requestId)
      }
    }

    // Stops a running request, download, upload chunk or hash. The host notices
    // the closed connection and stops its work too.
    Function("cancel") { requestId: String ->
      requests.cancel(requestId)
    }
  }
}
