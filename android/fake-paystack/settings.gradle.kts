// TERM-2 step 3: a FAKE of Paystack's terminal app, for the emulator only.
// Its own Gradle build on purpose: android/settings.gradle.kts does not name
// it, so no build of our app can hold it, build it or copy it anywhere.
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "FAKE Paystack (test)"
