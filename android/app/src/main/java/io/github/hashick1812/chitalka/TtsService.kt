package io.github.hashick1812.chitalka

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.media.app.NotificationCompat.MediaStyle
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

/** Общее состояние озвучки: его читает страница, даже когда службы ещё нет. */
object Speaker {
    @Volatile var key = ""
    @Volatile var state = "stopped"
    @Volatile var block = -1
    @Volatile var sleepAt = 0L
    @Volatile var rate = 1f
    @Volatile var voice = ""
    private var lister: TextToSpeech? = null
    @Volatile private var voicesCache = "[]"

    fun statusJson(): String = JSONObject()
        .put("key", key)
        .put("state", state)
        .put("block", block)
        .put("sleepLeft", if (sleepAt > 0) maxOf(0L, sleepAt - System.currentTimeMillis()) else 0L)
        .toString()

    /** Список голосов. Движок речи запускается не сразу: страница переспросит через пару секунд. */
    fun voicesJson(context: Context): String {
        if (lister == null) {
            Handler(Looper.getMainLooper()).post {
                if (lister != null) return@post
                var engine: TextToSpeech? = null
                engine = TextToSpeech(context.applicationContext) { status ->
                    if (status == TextToSpeech.SUCCESS) {
                        voicesCache = describe(engine?.voices.orEmpty())
                    }
                }
                lister = engine
            }
        }
        return voicesCache
    }

    fun describe(voices: Collection<android.speech.tts.Voice>): String {
        val list = JSONArray()
        voices.filter { !it.features.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED) }
            .sortedWith(compareBy({ it.locale.language != "ru" }, { it.isNetworkConnectionRequired }, { it.name }))
            .forEach { voice ->
                val where = if (voice.isNetworkConnectionRequired) "нужен интернет" else "на телефоне"
                list.put(
                    JSONObject()
                        .put("id", voice.name)
                        .put("name", "${voice.locale.displayName} — ${voice.name.substringAfterLast("-x-").substringBefore("-")} ($where)")
                        .put("lang", voice.locale.toLanguageTag())
                )
            }
        return list.toString()
    }
}

/**
 * Читает книгу вслух в фоне: с выключенным экраном, с кнопками в уведомлении и на наушниках.
 * Текст приходит со страницы целиком (абзацы с номерами блоков), дальше страница службе не нужна.
 */
class TtsService : Service() {
    private lateinit var tts: TextToSpeech
    private var ttsReady = false
    private lateinit var session: MediaSessionCompat
    private lateinit var audio: AudioManager
    private var focusRequest: AudioFocusRequest? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private val main = Handler(Looper.getMainLooper())

    private var title = ""
    private var chunks: List<Pair<Int, String>> = emptyList()
    private var index = 0
    private var queuedUpTo = -1
    private var resumeOnFocus = false
    private val sleepTask = Runnable { sleepAtEnd() }

    private val noisy = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) pause() // выдернули наушники
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        audio = getSystemService(AUDIO_SERVICE) as AudioManager
        session = MediaSessionCompat(this, "Chitalka").apply {
            setCallback(object : MediaSessionCompat.Callback() {
                override fun onPlay() = resume()
                override fun onPause() = pause()
                override fun onSkipToNext() = step(1)
                override fun onSkipToPrevious() = step(-1)
                override fun onStop() = stopAll()
            })
            isActive = true
        }
        ContextCompat.registerReceiver(
            this, noisy, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY), ContextCompat.RECEIVER_NOT_EXPORTED
        )
        tts = TextToSpeech(this) { status ->
            ttsReady = status == TextToSpeech.SUCCESS
            if (!ttsReady) {
                Toast.makeText(this, "На телефоне нет синтеза речи. Установите «Синтезатор речи Google».", Toast.LENGTH_LONG).show()
                stopAll()
                return@TextToSpeech
            }
            val lang = tts.setLanguage(Locale("ru", "RU"))
            if (lang == TextToSpeech.LANG_MISSING_DATA || lang == TextToSpeech.LANG_NOT_SUPPORTED) {
                Toast.makeText(this, "Нет русского голоса: скачайте его в настройках «Синтез речи».", Toast.LENGTH_LONG).show()
                runCatching { startActivity(Intent("com.android.settings.TTS_SETTINGS").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            }
            tts.setAudioAttributes(
                AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
            )
            tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(id: String) { main.post { started(id) } }
                override fun onDone(id: String) { main.post { finished(id) } }
                @Deprecated("старый вариант onError")
                override fun onError(id: String) { main.post { finished(id) } }
                override fun onError(id: String, code: Int) { main.post { finished(id) } }
            })
            applyVoice(restart = false)
            if (Speaker.state == "playing") speakFrom(index)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> pending?.let { begin(it); pending = null }
            ACTION_TOGGLE -> if (Speaker.state == "playing") pause() else resume()
            ACTION_NEXT -> step(1)
            ACTION_PREV -> step(-1)
            ACTION_STOP -> stopAll()
        }
        return START_NOT_STICKY
    }

    private fun begin(payload: String) {
        val data = JSONObject(payload)
        Speaker.key = data.optString("key")
        title = data.optString("title", "Читалка")
        Speaker.rate = data.optDouble("rate", 1.0).toFloat()
        Speaker.voice = data.optString("voice", "")
        val items = data.getJSONArray("items")
        val list = ArrayList<Pair<Int, String>>()
        val limit = minOf(TextToSpeech.getMaxSpeechInputLength(), 3000)
        for (i in 0 until items.length()) {
            val item = items.getJSONArray(i)
            split(item.getString(1), limit).forEach { list.add(item.getInt(0) to it) }
        }
        chunks = list
        index = 0
        Speaker.state = "playing"
        Speaker.block = chunks.firstOrNull()?.first ?: -1
        goForeground()
        if (ttsReady) {
            applyVoice(restart = false)
            speakFrom(0)
        }
    }

    /** Длинный абзац режем по предложениям: у движка речи есть предел длины фразы. */
    private fun split(text: String, limit: Int): List<String> {
        if (text.length <= limit) return listOf(text)
        val parts = ArrayList<String>()
        var rest = text
        while (rest.length > limit) {
            val cut = rest.lastIndexOfAny(charArrayOf('.', '!', '?', '…', ';'), limit).takeIf { it > limit / 3 }
                ?: rest.lastIndexOf(' ', limit).takeIf { it > 0 } ?: limit
            parts.add(rest.substring(0, cut + 1).trim())
            rest = rest.substring(cut + 1)
        }
        if (rest.isNotBlank()) parts.add(rest.trim())
        return parts
    }

    private fun speakFrom(position: Int) {
        if (!ttsReady) return
        if (position >= chunks.size) { finishBook(); return }
        index = position
        if (!requestFocus()) { pause(); return }
        holdWakeLock(true)
        tts.setSpeechRate(Speaker.rate)
        speak(position, TextToSpeech.QUEUE_FLUSH)
        if (position + 1 < chunks.size) speak(position + 1, TextToSpeech.QUEUE_ADD)
        queuedUpTo = minOf(position + 1, chunks.size - 1)
        Speaker.block = chunks[position].first
        update()
    }

    private fun speak(position: Int, mode: Int) {
        tts.speak(chunks[position].second, mode, Bundle(), "u$position")
    }

    private fun started(id: String) {
        val position = id.removePrefix("u").toIntOrNull() ?: return
        if (Speaker.state != "playing") return
        index = position
        val block = chunks.getOrNull(position)?.first ?: return
        if (block != Speaker.block) {
            Speaker.block = block
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putInt("pos:${Speaker.key}", block).apply()
            update()
        }
        // Следующую фразу держим в очереди заранее, чтобы между абзацами не было пауз.
        if (queuedUpTo <= position && position + 1 < chunks.size) {
            speak(position + 1, TextToSpeech.QUEUE_ADD)
            queuedUpTo = position + 1
        }
    }

    private fun finished(id: String) {
        val position = id.removePrefix("u").toIntOrNull() ?: return
        if (Speaker.state == "playing" && position == chunks.size - 1) finishBook()
    }

    private fun finishBook() {
        Speaker.state = "paused"
        holdWakeLock(false)
        update()
    }

    fun pause() {
        if (Speaker.state != "playing") return
        Speaker.state = "paused"
        if (ttsReady) tts.stop()
        holdWakeLock(false)
        update()
    }

    fun resume() {
        if (Speaker.state == "stopped" || chunks.isEmpty()) return
        Speaker.state = "playing"
        speakFrom(index.coerceIn(0, chunks.size - 1))
    }

    fun step(direction: Int) {
        if (chunks.isEmpty()) return
        val current = chunks[index].first
        var position = index
        if (direction > 0) {
            while (position < chunks.size - 1 && chunks[position].first == current) position++
        } else {
            while (position > 0 && chunks[position - 1].first == current) position--
            if (position == index && position > 0) {
                position--
                val previous = chunks[position].first
                while (position > 0 && chunks[position - 1].first == previous) position--
            }
        }
        index = position
        Speaker.block = chunks[position].first
        if (Speaker.state == "playing") speakFrom(position) else update()
    }

    fun applyRate() {
        if (Speaker.state == "playing") speakFrom(index)
    }

    fun applyVoice(restart: Boolean = true) {
        if (!ttsReady) return
        val chosen = tts.voices?.firstOrNull { it.name == Speaker.voice }
        if (chosen != null) tts.voice = chosen else tts.setLanguage(Locale("ru", "RU"))
        if (restart && Speaker.state == "playing") speakFrom(index)
    }

    fun sleep(minutes: Int) {
        main.removeCallbacks(sleepTask)
        Speaker.sleepAt = if (minutes > 0) System.currentTimeMillis() + minutes * 60_000L else 0L
        if (minutes > 0) main.postDelayed(sleepTask, minutes * 60_000L)
        update()
    }

    private fun sleepAtEnd() {
        Speaker.sleepAt = 0L
        pause()
    }

    fun stopAll() {
        Speaker.state = "stopped"
        Speaker.sleepAt = 0L
        main.removeCallbacks(sleepTask)
        if (ttsReady) tts.stop()
        holdWakeLock(false)
        abandonFocus()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    // --- Звук ---

    private fun requestFocus(): Boolean {
        val request = focusRequest ?: AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setOnAudioFocusChangeListener { change ->
                when (change) {
                    AudioManager.AUDIOFOCUS_LOSS -> { resumeOnFocus = false; pause() }
                    AudioManager.AUDIOFOCUS_LOSS_TRANSIENT, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                        // Звонок или навигатор: после него продолжаем сами.
                        if (Speaker.state == "playing") { resumeOnFocus = true; pause() }
                    }
                    AudioManager.AUDIOFOCUS_GAIN -> if (resumeOnFocus) { resumeOnFocus = false; resume() }
                }
            }
            .build().also { focusRequest = it }
        return audio.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
    }

    private fun abandonFocus() {
        focusRequest?.let { audio.abandonAudioFocusRequest(it) }
    }

    private fun holdWakeLock(hold: Boolean) {
        if (hold) {
            if (wakeLock == null) {
                wakeLock = (getSystemService(POWER_SERVICE) as PowerManager)
                    .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Chitalka:tts").apply { setReferenceCounted(false) }
            }
            wakeLock?.acquire(3 * 60 * 60 * 1000L)
        } else {
            wakeLock?.takeIf { it.isHeld }?.release()
        }
    }

    // --- Уведомление и кнопки ---

    private fun goForeground() {
        val manager = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "Озвучка книги", NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(false) }
        )
        val type = if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK else 0
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(), type)
    }

    private fun update() {
        val playing = Speaker.state == "playing"
        session.setPlaybackState(
            PlaybackStateCompat.Builder()
                .setActions(
                    PlaybackStateCompat.ACTION_PLAY or PlaybackStateCompat.ACTION_PAUSE or PlaybackStateCompat.ACTION_PLAY_PAUSE or
                        PlaybackStateCompat.ACTION_SKIP_TO_NEXT or PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS or PlaybackStateCompat.ACTION_STOP
                )
                .setState(if (playing) PlaybackStateCompat.STATE_PLAYING else PlaybackStateCompat.STATE_PAUSED, index.toLong(), Speaker.rate)
                .build()
        )
        if (Speaker.state == "stopped") return
        (getSystemService(NOTIFICATION_SERVICE) as NotificationManager).notify(NOTIFICATION_ID, notification())
    }

    private fun action(name: String, code: Int): PendingIntent = PendingIntent.getService(
        this, code, Intent(this, TtsService::class.java).setAction(name), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )

    private fun notification(): Notification {
        val playing = Speaker.state == "playing"
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE
        )
        val text = chunks.getOrNull(index)?.second?.take(90) ?: ""
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(playing)
            .setSilent(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .addAction(android.R.drawable.ic_media_previous, "Назад", action(ACTION_PREV, 1))
            .addAction(
                if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
                if (playing) "Пауза" else "Слушать",
                action(ACTION_TOGGLE, 2)
            )
            .addAction(android.R.drawable.ic_media_next, "Дальше", action(ACTION_NEXT, 3))
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Закрыть", action(ACTION_STOP, 4))
            .setStyle(MediaStyle().setMediaSession(session.sessionToken).setShowActionsInCompactView(0, 1, 2))
            .build()
    }

    override fun onDestroy() {
        if (Speaker.state != "stopped") Speaker.state = "stopped"
        main.removeCallbacks(sleepTask)
        runCatching { unregisterReceiver(noisy) }
        if (::tts.isInitialized) tts.shutdown()
        session.release()
        holdWakeLock(false)
        abandonFocus()
        instance = null
        super.onDestroy()
    }

    companion object {
        const val PREFS = "chitalka"
        private const val CHANNEL = "playback"
        private const val NOTIFICATION_ID = 7
        private const val ACTION_START = "start"
        private const val ACTION_TOGGLE = "toggle"
        private const val ACTION_NEXT = "next"
        private const val ACTION_PREV = "prev"
        private const val ACTION_STOP = "stop"
        private val main = Handler(Looper.getMainLooper())

        @Volatile private var instance: TtsService? = null
        // Текст книги большой: через Intent его не передать, держим здесь до запуска службы.
        @Volatile private var pending: String? = null

        fun start(context: Context, payload: String) {
            pending = payload
            ContextCompat.startForegroundService(context, Intent(context, TtsService::class.java).setAction(ACTION_START))
        }

        fun command(block: (TtsService) -> Unit) {
            main.post { instance?.let(block) }
        }
    }
}
