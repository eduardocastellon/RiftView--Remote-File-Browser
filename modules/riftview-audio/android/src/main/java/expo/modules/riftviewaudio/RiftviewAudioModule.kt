package expo.modules.riftviewaudio

import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.security.MessageDigest
import kotlin.math.pow

// See modules/riftview-audio/index.ts.
//
// Playback runs through Media3 ExoPlayer; PlaybackParameters(speed, pitch)
// changes speed and pitch independently of each other.

private const val STATUS_INTERVAL_MS = 250L

class UnsupportedAudioException(cause: Throwable?) :
  CodedException(
    "ERR_AUDIO_UNSUPPORTED",
    "This audio format can't be played on this phone." + (cause?.localizedMessage?.let { " ($it)" } ?: ""),
    cause,
  )

/** Accepts "file:///…" URIs or plain paths. */
private fun pathOf(pathOrUri: String): String =
  if (pathOrUri.startsWith("file://")) Uri.parse(pathOrUri).path ?: pathOrUri else pathOrUri

class RiftviewAudioModule : Module() {
  private var player: ExoPlayer? = null
  private var pendingLoad: Promise? = null
  private var rate = 1f
  private var semitones = 0.0
  private val handler = Handler(Looper.getMainLooper())
  private val ticker =
    object : Runnable {
      override fun run() {
        emitStatus()
        handler.postDelayed(this, STATUS_INTERVAL_MS)
      }
    }

  override fun definition() = ModuleDefinition {
    Name("RiftviewAudio")

    Events("onAudioStatus", "onAudioEnded")

    AsyncFunction("getMetadata") { uri: String -> readMetadata(pathOf(uri)) }

    AsyncFunction("load") { uri: String, promise: Promise ->
      release()
      val context = appContext.reactContext ?: throw UnsupportedAudioException(null)
      val p =
        ExoPlayer.Builder(context)
          // Takes audio focus (pauses for calls and other apps) and pauses when
          // headphones are unplugged.
          .setAudioAttributes(
            AudioAttributes.Builder()
              .setUsage(C.USAGE_MEDIA)
              .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
              .build(),
            true,
          )
          .setHandleAudioBecomingNoisy(true)
          .build()
      p.addListener(
        object : Player.Listener {
          override fun onPlaybackStateChanged(state: Int) {
            when (state) {
              Player.STATE_READY ->
                pendingLoad?.let {
                  pendingLoad = null
                  it.resolve(Bundle().apply { putDouble("duration", durationOf(p)) })
                }
              Player.STATE_ENDED -> {
                // Played to the end: back to the start, paused.
                p.pause()
                p.seekTo(0)
                emitStatus()
                sendEvent("onAudioEnded", Bundle())
              }
              else -> {}
            }
          }

          override fun onIsPlayingChanged(isPlaying: Boolean) {
            handler.removeCallbacks(ticker)
            if (isPlaying) handler.post(ticker) else emitStatus()
          }

          override fun onPlayerError(error: PlaybackException) {
            pendingLoad?.let {
              pendingLoad = null
              it.reject(UnsupportedAudioException(error))
            }
            handler.removeCallbacks(ticker)
            emitStatus()
          }
        }
      )
      p.playbackParameters = PlaybackParameters(rate, pitchFactor())
      p.setMediaItem(MediaItem.fromUri(Uri.fromFile(File(pathOf(uri)))))
      pendingLoad = promise
      player = p
      p.prepare()
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("play") { player?.play() }.runOnQueue(Queues.MAIN)

    AsyncFunction("pause") { player?.pause() }.runOnQueue(Queues.MAIN)

    AsyncFunction("seekTo") { seconds: Double ->
      player?.let {
        it.seekTo((seconds * 1000).toLong().coerceAtLeast(0))
        emitStatus()
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("setRate") { value: Double ->
      rate = value.coerceIn(1.0 / 32, 32.0).toFloat()
      player?.playbackParameters = PlaybackParameters(rate, pitchFactor())
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("setPitch") { value: Double ->
      semitones = value.coerceIn(-24.0, 24.0)
      player?.playbackParameters = PlaybackParameters(rate, pitchFactor())
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("unload") { release() }.runOnQueue(Queues.MAIN)

    OnDestroy { handler.post { release() } }
  }

  /** Semitones → frequency factor (12 semitones = an octave = ×2). */
  private fun pitchFactor(): Float = 2.0.pow(semitones / 12.0).toFloat()

  private fun durationOf(p: ExoPlayer): Double = if (p.duration == C.TIME_UNSET) 0.0 else p.duration / 1000.0

  private fun emitStatus() {
    val p = player ?: return
    sendEvent(
      "onAudioStatus",
      Bundle().apply {
        putDouble("position", p.currentPosition / 1000.0)
        putDouble("duration", durationOf(p))
        putBoolean("playing", p.isPlaying)
      },
    )
  }

  private fun release() {
    handler.removeCallbacks(ticker)
    pendingLoad?.reject(UnsupportedAudioException(null))
    pendingLoad = null
    player?.release()
    player = null
  }

  /** Title, artist, album and the embedded cover art (written to the cache folder). */
  private fun readMetadata(path: String): Bundle {
    val out = Bundle()
    val retriever = MediaMetadataRetriever()
    try {
      retriever.setDataSource(path)
      fun put(key: String, id: Int) {
        retriever.extractMetadata(id)?.trim()?.takeIf { it.isNotEmpty() }?.let { out.putString(key, it) }
      }
      put("title", MediaMetadataRetriever.METADATA_KEY_TITLE)
      put("artist", MediaMetadataRetriever.METADATA_KEY_ARTIST)
      put("album", MediaMetadataRetriever.METADATA_KEY_ALBUM)
      val picture = retriever.embeddedPicture
      val cacheDir = appContext.reactContext?.cacheDir
      if (picture != null && picture.isNotEmpty() && cacheDir != null) {
        // Named after its content: the same cover is written once and cached by expo-image.
        val name = MessageDigest.getInstance("SHA-256").digest(picture).joinToString("") { "%02x".format(it) }.take(32)
        val dest = File(cacheDir, "riftview-artwork-$name")
        if (!dest.exists()) dest.writeBytes(picture)
        out.putString("artworkUri", Uri.fromFile(dest).toString())
      }
    } catch (_: Exception) {
      // Unreadable or no metadata: the player shows the file name and the placeholder.
    } finally {
      try {
        retriever.release()
      } catch (_: Exception) {}
    }
    return out
  }
}
