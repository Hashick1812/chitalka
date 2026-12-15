plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Страница чтения и шрифты общие с Windows-версией: берём их из src/, а не копируем в репозиторий.
val webAssets = layout.buildDirectory.dir("generated/webassets")
val copyWeb = tasks.register<Copy>("copyWeb") {
    into(webAssets)
    from("../../src/chitalka/web")
    from("../../src/knigovert/assets/fonts") {
        include("PT_*.ttf", "PT-OFL.txt")
        into("fonts")
    }
}

android {
    namespace = "io.github.hashick1812.chitalka"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.hashick1812.chitalka"
        minSdk = 26
        targetSdk = 35
        versionCode = 2
        versionName = "1.1.0"
    }

    // Подпись выпуска: ключ приходит из секретов GitHub. Без него собирается отладочная версия.
    val keystore = System.getenv("CHITALKA_KEYSTORE")
    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = file(keystore)
                storePassword = System.getenv("CHITALKA_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("CHITALKA_KEY_ALIAS")
                keyPassword = System.getenv("CHITALKA_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (keystore != null) signingConfigs.getByName("release") else signingConfigs.getByName("debug")
        }
    }

    sourceSets["main"].assets.srcDir(webAssets)

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    lint {
        checkReleaseBuilds = false
        abortOnError = false
    }
}

tasks.named("preBuild") { dependsOn(copyWeb) }

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.media:media:1.7.0")
}
