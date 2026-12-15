package io.github.hashick1812.chitalka

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * Окно Читалки: та же страница, что на Windows, только без сервера.
 * Книги разбирает engine.js, файлы лежат в папке приложения, озвучку ведёт TtsService.
 */
class MainActivity : ComponentActivity() {
    private lateinit var web: WebView
    private lateinit var frame: FrameLayout
    private val io = Executors.newSingleThreadExecutor()
    private var pageReady = false

    private val picker = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) importAndOpen(uri)
    }
    private val notifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    private val books: File get() = File(filesDir, "books").apply { mkdirs() }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        frame = FrameLayout(this)
        frame.setBackgroundColor(Color.parseColor("#FBFAF7"))
        web = WebView(this)
        frame.addView(web)
        setContentView(frame)
        // Android 15 рисует приложение под строкой состояния: отступаем на её высоту.
        ViewCompat.setOnApplyWindowInsetsListener(frame) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        applyColors("#FBFAF7", false)

        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/static/", WebViewAssetLoader.AssetsPathHandler(this))
            .addPathHandler("/fonts/") { path -> font(path) }
            .addPathHandler("/library/") { path -> libraryFile(path) }
            .build()
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.allowFileAccess = false
        web.settings.allowContentAccess = false
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == HOST) return false
                // Внешние ссылки из книг открываем в браузере.
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, url)) }
                return true
            }

            override fun onPageFinished(view: WebView, url: String) {
                pageReady = true
            }
        }
        web.addJavascriptInterface(Bridge(), "ChitalkaAndroid")

        val incoming = bookUri(intent)
        if (incoming != null && savedInstanceState == null) {
            io.execute {
                val name = runCatching { import(incoming) }.getOrNull()
                runOnUiThread { load(name) }
            }
        } else {
            load(null)
        }
    }

    private fun load(openName: String?) {
        val query = if (openName != null) "?open=" + Uri.encode(openName) else ""
        web.loadUrl("https://$HOST/static/reader.html$query")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        bookUri(intent)?.let { importAndOpen(it) }
    }

    private fun bookUri(intent: Intent?): Uri? {
        if (intent == null) return null
        return when (intent.action) {
            Intent.ACTION_VIEW -> intent.data
            Intent.ACTION_SEND -> if (Build.VERSION.SDK_INT >= 33) {
                intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_STREAM)
            }
            else -> null
        }
    }

    private fun importAndOpen(uri: Uri) {
        io.execute {
            val name = runCatching { import(uri) }.getOrElse {
                runOnUiThread { Toast.makeText(this, "Не удалось открыть файл: ${it.message}", Toast.LENGTH_LONG).show() }
                return@execute
            }
            runOnUiThread {
                if (pageReady) web.evaluateJavascript("window.chitalkaOpenFile(${JSONObject.quote(name)})", null)
                else load(name)
            }
        }
    }

    /** Копирует книгу в папку приложения: так она откроется и потом, когда ссылка на файл устареет. */
    private fun import(uri: Uri): String {
        val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: error("файл недоступен")
        var display = displayName(uri) ?: uri.lastPathSegment?.substringAfterLast('/') ?: "книга"
        display = display.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").take(120)
        if (!Regex("(?i)\\.(fb2|zip|epub|txt|docx|html?|md|markdown)$").containsMatchIn(display)) {
            display += guessExtension(bytes, contentResolver.getType(uri))
        }
        val digest = MessageDigest.getInstance("SHA-1").digest(bytes).joinToString("") { "%02x".format(it) }.take(8)
        val name = "$digest-$display"
        val file = File(books, name)
        if (!file.exists()) file.writeBytes(bytes)
        return name
    }

    private fun displayName(uri: Uri): String? = runCatching {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0) else null
        }
    }.getOrNull()

    private fun guessExtension(bytes: ByteArray, mime: String?): String {
        val head = String(bytes.copyOfRange(0, minOf(bytes.size, 2000)), Charsets.ISO_8859_1)
        return when {
            mime?.contains("epub") == true -> ".epub"
            mime?.contains("wordprocessingml") == true -> ".docx"
            head.contains("FictionBook", ignoreCase = true) -> ".fb2"
            bytes.size > 1 && bytes[0] == 'P'.code.toByte() && bytes[1] == 'K'.code.toByte() -> ".zip"
            head.contains("<html", ignoreCase = true) -> ".html"
            else -> ".txt"
        }
    }

    private fun libraryFile(path: String): WebResourceResponse? {
        val file = File(books, Uri.decode(path))
        if (!file.isFile || file.parentFile != books) return null
        return WebResourceResponse("application/octet-stream", null, FileInputStream(file))
    }

    private fun font(path: String): WebResourceResponse? {
        val name = FONTS[path] ?: return null
        return WebResourceResponse("font/ttf", null, assets.open("fonts/$name"))
    }

    private fun applyColors(background: String, dark: Boolean) {
        val color = runCatching { Color.parseColor(background) }.getOrDefault(Color.WHITE)
        frame.setBackgroundColor(color)
        WindowCompat.getInsetsController(window, frame).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }
    }

    private fun askNotifications() {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            notifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    /** Методы для страницы. Вызываются не из главного потока, поэтому всё важное — через runOnUiThread. */
    inner class Bridge {
        @JavascriptInterface
        fun pickFile() = runOnUiThread { picker.launch(arrayOf("*/*")) }

        @JavascriptInterface
        fun deleteBook(name: String) {
            val file = File(books, name)
            if (file.parentFile == books) file.delete()
        }

        @JavascriptInterface
        fun setTheme(background: String, dark: Boolean) = runOnUiThread { applyColors(background, dark) }

        @JavascriptInterface
        fun ttsVoices(): String = Speaker.voicesJson(applicationContext)

        @JavascriptInterface
        fun ttsStart(payload: String) {
            runOnUiThread {
                askNotifications()
                TtsService.start(this@MainActivity, payload)
            }
        }

        @JavascriptInterface
        fun ttsPause() = TtsService.command { it.pause() }

        @JavascriptInterface
        fun ttsResume() = TtsService.command { it.resume() }

        @JavascriptInterface
        fun ttsStop() = TtsService.command { it.stopAll() }

        @JavascriptInterface
        fun ttsStep(direction: Int) = TtsService.command { it.step(direction) }

        @JavascriptInterface
        fun ttsSetRate(rate: Float) {
            Speaker.rate = rate
            TtsService.command { it.applyRate() }
        }

        @JavascriptInterface
        fun ttsSetVoice(voice: String) {
            Speaker.voice = voice
            TtsService.command { it.applyVoice() }
        }

        @JavascriptInterface
        fun ttsSetSleep(minutes: Int) = TtsService.command { it.sleep(minutes) }

        @JavascriptInterface
        fun ttsStatus(): String = Speaker.statusJson()

        @JavascriptInterface
        fun ttsSavedBlock(key: String): Int =
            getSharedPreferences(TtsService.PREFS, MODE_PRIVATE).getInt("pos:$key", -1)
    }

    companion object {
        const val HOST = "appassets.androidplatform.net"
        private val FONTS = mapOf(
            "serif.ttf" to "PT_Serif-Web-Regular.ttf",
            "serif-bold.ttf" to "PT_Serif-Web-Bold.ttf",
            "serif-italic.ttf" to "PT_Serif-Web-Italic.ttf",
            "serif-bolditalic.ttf" to "PT_Serif-Web-BoldItalic.ttf",
            "sans.ttf" to "PT_Sans-Web-Regular.ttf",
            "sans-bold.ttf" to "PT_Sans-Web-Bold.ttf",
        )
    }
}
