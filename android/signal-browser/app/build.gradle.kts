import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

fun loadRootEnv(): Map<String, String> {
    val envFile = listOf(rootProject.file("../../.env"), rootProject.file("../.env")).firstOrNull { it.exists() }
        ?: rootProject.file("../../.env")
    val result = mutableMapOf<String, String>()
    if (envFile.exists()) {
        envFile.readLines().forEach { raw ->
            val line = raw.trim()
            if (line.isNotEmpty() && !line.startsWith("#") && line.contains("=")) {
                val idx = line.indexOf('=')
                val k = line.substring(0, idx).trim()
                val v = line.substring(idx + 1).trim().removeSurrounding("\"").removeSurrounding("'")
                result[k] = v
            }
        }
    }
    return result
}

val rootEnv = loadRootEnv()
fun envValue(key: String): String =
    (rootEnv[key] ?: System.getenv(key) ?: "").replace("\\", "\\\\").replace("\"", "\\\"")

android {
    namespace = "com.focus.signalbrowser"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.focus.signalbrowser"
        minSdk = 28
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"

        buildConfigField("String", "TYPESAFE_API_KEY", "\"${envValue("TYPESAFE_API_KEY")}\"")
        buildConfigField("String", "OPENROUTER_API_KEY", "\"${envValue("OPENROUTER_API_KEY")}\"")
        buildConfigField("String", "GOOGLE_API_KEY", "\"${envValue("GOOGLE_API_KEY")}\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            signingConfig = signingConfigs.getByName("debug")
        }
        debug {
            isMinifyEnabled = false
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
