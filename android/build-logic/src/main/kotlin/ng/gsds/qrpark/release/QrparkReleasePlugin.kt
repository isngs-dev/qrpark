package ng.gsds.qrpark.release

import org.gradle.api.GradleException
import org.gradle.api.Plugin
import org.gradle.api.Project
import java.io.File

/**
 * Wires the release rules into the app build:
 *
 *   plugins { id("qrpark.release") }
 *   val release = the<QrparkReleaseExtension>().apply { baseVersion = "0.4.0" }
 *
 * Every rule lives in ReleaseRules.kt, where it is tested. This file only
 * reads properties and git, and registers three tasks:
 *
 *   checkReleaseConfig  runs before every release build; fails with the full
 *                       list of what is wrong (address, git, signing)
 *   debugApk            assembleDebug, then the APK copied to the private
 *                       APK folder outside the repo (qrpark.apkDir) as
 *                       qrpark-<version>-debug.apk with a .sha256. Nothing
 *                       there is ever deleted, moved or overwritten.
 *   releaseApk          the same for the signed release (Sprint 4c): it meets
 *                       checkReleaseConfig first, so it cannot be built with
 *                       an http address or without signing
 *   nexgoDebugApk,      MINO-1: the same for the nexgo flavour, named
 *   nexgoReleaseApk     qrpark-<version>-nexgo-<kind>.apk; they work only when
 *                       the Nexgo SDK is set (nexgo.aar). debugApk and
 *                       releaseApk build the standard flavour, as before.
 *   morefunDebugApk,    MORE-1: the same for the morefun flavour
 *   morefunReleaseApk   (morefun.jar), qrpark-<version>-morefun-<kind>.apk.
 *
 * Every APK task waits for the APK guard of its variant (qrpark.apkguard), so
 * no published APK skipped it.
 *
 * Copied from eparking 359c0c1 android/build-logic/.../EparkingReleasePlugin.kt
 * and adapted: names, debugApk and releaseApk in place of vendorApk; MINO-1
 * added the flavours back (standard, nexgo).
 */
class QrparkReleasePlugin : Plugin<Project> {
    override fun apply(project: Project) {
        val ext = project.extensions.create("qrparkRelease", QrparkReleaseExtension::class.java, project)

        val check = project.tasks.register("checkReleaseConfig") { task ->
            task.group = "qrpark"
            task.description = "Refuses a release build without an https address, git history or signing properties."
            task.doLast {
                val problems = listOfNotNull(releaseAddressProblem(ext.apiBaseUrl), gitProblem(ext.commitCount, ext.shallow)) +
                    signingProblems(ext.signingProperties()) { File(it).isFile }
                if (problems.isNotEmpty()) {
                    throw GradleException(
                        "This release build cannot be made:\n" + problems.joinToString("\n") { "  - $it" },
                    )
                }
            }
        }
        // Release tasks only: a debug build never meets this check.
        project.tasks.matching { isReleasePreBuild(it.name) }.configureEach { it.dependsOn(check) }

        registerApkTask(project, ext, "debugApk", "debug", STANDARD)
        registerApkTask(project, ext, "releaseApk", "release", STANDARD)
        for (flavor in VENDOR_FLAVORS) {
            registerApkTask(project, ext, "${flavor}DebugApk", "debug", flavor)
            registerApkTask(project, ext, "${flavor}ReleaseApk", "release", flavor)
        }
    }

    /**
     * [taskName]: assemble<Kind>, then the APK and its .sha256 written to the
     * private APK folder outside the repo (qrpark.apkDir). Never deletes,
     * moves or overwrites anything there: a byte-identical file of the same
     * name is left as it is; a different one stops the task. The release one
     * runs checkReleaseConfig first (through preReleaseBuild).
     */
    private fun registerApkTask(project: Project, ext: QrparkReleaseExtension, taskName: String, kind: String, flavor: String) {
        project.tasks.register(taskName) { task ->
            task.group = "qrpark"
            task.description = "Builds the $flavor $kind APK, named by version, build number and commit, with a SHA-256 file."
            // Matched lazily: without the Nexgo SDK the nexgo variants do not exist.
            task.dependsOn(project.tasks.matching { it.name == assembleTask(kind, flavor) })
            task.dependsOn(project.tasks.matching { it.name == "guard${variantName(kind, flavor)}Apk" })
            task.doLast {
                if (project.tasks.findByName(assembleTask(kind, flavor)) == null) {
                    throw GradleException("The $flavor build does not exist here: set its SDK path (nexgo.aar or morefun.jar) in local.properties (android/BUILDING.md).")
                }
                val built = project.layout.buildDirectory.file(builtApkPath(kind, flavor)).get().asFile
                if (!built.isFile) throw GradleException("No $flavor $kind APK at $built")
                val name = publishedApkName(ext.versionName, kind, flavor, java.time.Instant.now())
                val outDir = File(ext.apkDir).canonicalFile
                apkDirProblem(outDir.path, project.rootDir.parentFile.canonicalPath)?.let { throw GradleException(it) }
                outDir.mkdirs()
                val apkBytes = built.readBytes()
                val shaBytes = sha256Line(apkBytes, name).toByteArray()
                val apk = File(outDir, name)
                val sha = File(outDir, "$name.sha256")
                val decisions = listOf(apk to apkBytes, sha to shaBytes).map { (file, bytes) ->
                    Triple(file, bytes, writeDecision(file.takeIf { it.isFile }?.readBytes(), bytes))
                }
                decisions.firstOrNull { it.third == WriteDecision.REFUSE }?.let { (file, _, _) ->
                    throw GradleException(
                        "Not overwritten: $file already exists with different content. Nothing was deleted, " +
                            "moved or replaced. Rename or move it yourself, or commit and build again.",
                    )
                }
                for ((file, bytes, decision) in decisions) {
                    if (decision == WriteDecision.WRITE) {
                        // CREATE_NEW: fails rather than replace a file that appeared meanwhile.
                        java.nio.file.Files.write(file.toPath(), bytes, java.nio.file.StandardOpenOption.CREATE_NEW)
                    }
                }
                val apkNote = if (decisions[0].third == WriteDecision.ALREADY_THERE) "  (already there, identical: nothing written)" else ""
                println("${kind.replaceFirstChar { it.uppercase() }} APK: $apk$apkNote")
                println("Checksum:   ${apk.path}.sha256")
            }
        }
    }
}

open class QrparkReleaseExtension(private val project: Project) {
    /** The app's own version, before the build and commit are added. */
    var baseVersion: String = "0.0.0"

    /** -Pqrpark.apiBaseUrl=..., or the emulator's address for dev builds. */
    val apiBaseUrl: String
        get() = (project.findProperty("qrpark.apiBaseUrl") as String?)?.trim()?.takeIf { it.isNotEmpty() }
            ?: DEFAULT_API_BASE_URL

    val commitCount: Int? by lazy { git("rev-list", "--count", "HEAD")?.toIntOrNull() }
    val shallow: Boolean by lazy { git("rev-parse", "--is-shallow-repository") == "true" }
    private val shortSha: String by lazy { git("rev-parse", "--short=7", "HEAD") ?: "nogit" }
    private val dirty: Boolean by lazy { !git("status", "--porcelain").isNullOrEmpty() }

    /** A debug build outside git still builds, as 1. A release build is refused by the check. */
    val versionCode: Int
        get() = commitCount?.takeIf { it > 0 }?.let { versionCodeFor(it, dirty) } ?: 1

    val versionName: String
        get() = versionNameFor(baseVersion, commitCount ?: 0, shortSha, dirty)

    /**
     * Where APK tasks write: -Pqrpark.apkDir, else qrpark.apkDir in
     * android/local.properties, else defaultApkDir (C:\\Dev\\private-apks on
     * Windows, ~/private-apks elsewhere).
     */
    val apkDir: String
        get() = (project.findProperty("qrpark.apkDir") as String?)?.trim()?.takeIf { it.isNotEmpty() }
            ?: localProperty("qrpark.apkDir")
            ?: defaultApkDir(System.getProperty("os.name"), System.getProperty("user.home"))

    private fun localProperty(key: String): String? {
        val file = project.rootProject.file("local.properties")
        if (!file.isFile) return null
        val props = java.util.Properties()
        file.reader().use { props.load(it) }
        return props.getProperty(key)?.trim()?.takeIf { it.isNotEmpty() }
    }

    /** The four properties as set, by name. Values are only ever handed to AGP. */
    fun signingProperties(): Map<String, String?> =
        SigningKeys.ALL.associateWith { (project.findProperty(it) as String?)?.trim() }

    /** True when all four are set and the keystore exists. */
    fun hasSigning(): Boolean = signingProblems(signingProperties()) { File(it).isFile }.isEmpty()

    private fun git(vararg args: String): String? = try {
        val process = ProcessBuilder(listOf("git") + args)
            .directory(project.rootDir)
            .redirectErrorStream(true)
            .start()
        val out = process.inputStream.bufferedReader().readText().trim()
        if (process.waitFor() == 0) out else null
    } catch (e: Exception) {
        null
    }
}
