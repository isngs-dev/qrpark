// The same versions as android/build.gradle.kts. No dependency at all.
plugins {
    id("com.android.application") version "8.7.3"
    id("org.jetbrains.kotlin.android") version "2.0.21"
}

android {
    namespace = "ng.gsds.fakepaystack"
    compileSdk = 35
    defaultConfig {
        // Paystack's own package name: that is what our app opens.
        applicationId = "com.paystack.pos"
        minSdk = 29
        targetSdk = 35
        versionCode = 1
        versionName = "FAKE"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

// Debug only: there is no release of a fake.
androidComponents {
    beforeVariants(selector().withBuildType("release")) { it.enable = false }
}
