package com.ryeshulas.notes

import android.content.Context
import android.content.Intent
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.util.Locale
import kotlin.concurrent.thread

/**
 * Turns a recorded voice memo into text with the phone's own speech recognition.
 *
 * The recording (WebM/Opus, M4A…) is decoded to 16 kHz mono PCM and fed to Android's SpeechRecognizer
 * through a pipe (EXTRA_AUDIO_SOURCE, Android 13+). A "segmented session" keeps it listening through
 * pauses until the end of the recording. The on-device recognizer is used when the phone has one
 * (private, works offline); otherwise the phone's default speech service.
 */
object Transcriber {
    private const val RATE = 16000
    private val main = Handler(Looper.getMainLooper())

    fun run(ctx: Context, file: File, status: (String) -> Unit, done: (JSONObject) -> Unit) {
        if (Build.VERSION.SDK_INT < 33) { done(err("This needs Android 13 or newer.")); return }
        thread(name = "transcribe-decode") {
            val pcm = try { decodeToMono16k(file) } catch (e: Exception) { null }
            file.delete()
            if (pcm == null || pcm.isEmpty()) { done(err("Couldn't read the recording.")); return@thread }
            main.post { start(ctx, pcm, onDevice = true, status = status, done = done) }
        }
    }

    private fun err(msg: String) = JSONObject().put("error", msg)

    private fun start(ctx: Context, pcm: ByteArray, onDevice: Boolean, status: (String) -> Unit, done: (JSONObject) -> Unit) {
        val useOnDevice = onDevice && Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(ctx)
        if (!useOnDevice && !SpeechRecognizer.isRecognitionAvailable(ctx)) {
            done(err("This phone has no speech recognition service.")); return
        }
        val rec = if (useOnDevice) SpeechRecognizer.createOnDeviceSpeechRecognizer(ctx) else SpeechRecognizer.createSpeechRecognizer(ctx)
        val pipe = ParcelFileDescriptor.createPipe()
        val read = pipe[0]
        val write = pipe[1]
        val text = StringBuilder()
        var finished = false
        val seconds = pcm.size / (RATE * 2)
        lateinit var watchdog: Runnable

        fun complete(error: String?) {
            if (finished) return
            finished = true
            main.removeCallbacks(watchdog)
            finish(rec, read, text, done, error)
        }
        // Never wait forever: about twice the recording's length plus a minute.
        watchdog = Runnable { complete(null) }

        rec.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) {}
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onPartialResults(partialResults: Bundle?) {}
            override fun onEvent(eventType: Int, params: Bundle?) {}

            override fun onSegmentResults(segmentResults: Bundle) = add(segmentResults)
            override fun onEndOfSegmentedSession() = complete(null)
            override fun onResults(results: Bundle?) { if (results != null) add(results); complete(null) }

            private fun add(b: Bundle) {
                val best = b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
                if (best.isNotEmpty()) { if (text.isNotEmpty()) text.append(' '); text.append(best) }
                status("working")
            }

            override fun onError(error: Int) {
                if (finished) return
                // The on-device recognizer may lack the language, or not take audio from a file:
                // try the phone's regular speech service before giving up.
                if (useOnDevice && text.isEmpty() && error != SpeechRecognizer.ERROR_NO_MATCH && error != SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
                    finished = true
                    main.removeCallbacks(watchdog)
                    try { rec.destroy() } catch (_: Exception) {}
                    try { read.close() } catch (_: Exception) {}
                    if (error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE && Build.VERSION.SDK_INT >= 33) {
                        // Ask the phone to fetch the offline model for next time.
                        try {
                            status("download")
                            val dl = SpeechRecognizer.createOnDeviceSpeechRecognizer(ctx)
                            dl.triggerModelDownload(intent(null))
                            main.postDelayed({ try { dl.destroy() } catch (_: Exception) {} }, 5000)
                        } catch (_: Exception) {}
                    }
                    start(ctx, pcm, onDevice = false, status = status, done = done)
                    return
                }
                complete(if (text.isNotEmpty() || error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) null else describe(error))
            }
        })

        try {
            rec.startListening(intent(read))
        } catch (e: Exception) {
            complete(e.message ?: "couldn't start speech recognition")
            return
        }
        main.postDelayed(watchdog, (seconds * 2 + 60) * 1000L)

        // Feed the audio. The pipe blocks while the recognizer catches up.
        thread(name = "transcribe-feed") {
            try {
                FileOutputStream(write.fileDescriptor).use { out ->
                    var i = 0
                    val step = RATE * 2 / 5 // 0.2 s
                    while (i < pcm.size && !finished) {
                        val n = minOf(step, pcm.size - i)
                        out.write(pcm, i, n)
                        i += n
                    }
                }
            } catch (_: Exception) {
            } finally {
                try { write.close() } catch (_: Exception) {}
            }
        }
    }

    private fun intent(source: ParcelFileDescriptor?) = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
        putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        if (source != null) {
            putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, source)
            putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
            putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
            putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, RATE)
            putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_AUDIO_SOURCE)
        }
        if (Build.VERSION.SDK_INT >= 34) {
            // Punctuation and capitals where the recognizer can add them.
            putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING, RecognizerIntent.FORMATTING_OPTIMIZE_QUALITY)
        }
    }

    private fun finish(rec: SpeechRecognizer, read: ParcelFileDescriptor, text: StringBuilder, done: (JSONObject) -> Unit, error: String?) {
        try { rec.destroy() } catch (_: Exception) {}
        try { read.close() } catch (_: Exception) {}
        done(if (text.isNotEmpty()) JSONObject().put("text", text.toString()) else if (error != null) err(error) else JSONObject().put("text", ""))
    }

    private fun describe(code: Int) = when (code) {
        SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT, SpeechRecognizer.ERROR_SERVER, SpeechRecognizer.ERROR_SERVER_DISCONNECTED ->
            "the speech service needs an internet connection"
        SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> "the phone's language isn't available for speech recognition"
        SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "speech recognition is busy; try again in a moment"
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "the speech service doesn't have permission"
        SpeechRecognizer.ERROR_TOO_MANY_REQUESTS -> "too many requests; try again later"
        else -> "speech recognition failed (code $code)"
    }

    /** Decode any audio file Android can read into 16-bit, 16 kHz, mono PCM. */
    private fun decodeToMono16k(file: File): ByteArray {
        val ex = MediaExtractor()
        ex.setDataSource(file.path)
        var track = -1
        for (k in 0 until ex.trackCount) {
            if (ex.getTrackFormat(k).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true) { track = k; break }
        }
        require(track >= 0) { "no audio" }
        ex.selectTrack(track)
        val fmt = ex.getTrackFormat(track)
        val codec = MediaCodec.createDecoderByType(fmt.getString(MediaFormat.KEY_MIME)!!)
        codec.configure(fmt, null, null, 0)
        codec.start()
        var rate = fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        var channels = fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
        val out = ByteArrayOutputStream()
        val info = MediaCodec.BufferInfo()
        var inputDone = false
        var outputDone = false
        // Resampling state (linear interpolation from the source rate to 16 kHz).
        var pos = 0.0
        var prev = 0f
        var haveSrc = false
        while (!outputDone) {
            if (!inputDone) {
                val inIdx = codec.dequeueInputBuffer(10000)
                if (inIdx >= 0) {
                    val buf = codec.getInputBuffer(inIdx)!!
                    val n = ex.readSampleData(buf, 0)
                    if (n < 0) {
                        codec.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                        inputDone = true
                    } else {
                        codec.queueInputBuffer(inIdx, 0, n, ex.sampleTime, 0)
                        ex.advance()
                    }
                }
            }
            val outIdx = codec.dequeueOutputBuffer(info, 10000)
            when {
                outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                    val of = codec.outputFormat
                    rate = of.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                    channels = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                }
                outIdx >= 0 -> {
                    val buf = codec.getOutputBuffer(outIdx)!!
                    buf.position(info.offset)
                    buf.limit(info.offset + info.size)
                    val shorts = buf.order(java.nio.ByteOrder.nativeOrder()).asShortBuffer()
                    val frames = shorts.remaining() / channels
                    val step = rate.toDouble() / RATE
                    for (f in 0 until frames) {
                        var sum = 0f
                        for (c in 0 until channels) sum += shorts.get(f * channels + c)
                        val cur = sum / channels
                        if (!haveSrc) { prev = cur; haveSrc = true }
                        // Emit every output sample that falls between the previous and current input sample.
                        while (pos <= 1.0) {
                            val v = (prev + (cur - prev) * pos).toInt().coerceIn(-32768, 32767)
                            out.write(v and 0xff); out.write((v shr 8) and 0xff)
                            pos += step
                        }
                        pos -= 1.0
                        prev = cur
                    }
                    codec.releaseOutputBuffer(outIdx, false)
                    if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) outputDone = true
                }
            }
        }
        codec.stop(); codec.release(); ex.release()
        return out.toByteArray()
    }
}
