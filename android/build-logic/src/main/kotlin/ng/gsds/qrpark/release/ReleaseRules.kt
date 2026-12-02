package ng.gsds.qrpark.release

/**
 * The release rules, as pure functions so they are tested without running an
 * Android build. The plugin only wires them in.
 *
 * Copied from eparking 359c0c1 android/build-logic/.../ReleaseRules.kt and
 * adapted: package and property names (qrpark.*), one app with no flavours,
 * the APK name, and a debug APK task (Sprint 4a: debug builds only).
 */

/** The emulator's view of the host machine. Dev builds keep it as the default. */
const val DEFAULT_API_BASE_URL = "http://10.0.2.2:3000"

/** Why this address may not go into a release build, or null if it may. */
fun releaseAddressProblem(url: String): String? {
    val required = "A release build needs an https:// server address"
    val host = url.removePrefix("https://")
    return when {
        // Case-sensitive on purpose: the scheme is written exactly as the
        // network security config and the Android URL stack expect.
        !url.startsWith("https://") -> "$required, but got \"$url\". Pass -Pqrpark.apiBaseUrl=https://..."
        host.isEmpty() || url.any { it.isWhitespace() } -> "$required with a host and no spaces, but got \"$url\"."
        else -> null
    }
}

/**
 * versionCode from the number of commits on HEAD.
 *
 * A build with uncommitted changes is the NEXT commit in progress, so it is
 * numbered as that commit (count + 1): higher than every build made before
 * it, so it installs over any of them. The commit that follows numbers the
 * same and installs over it too (Android accepts an equal versionCode).
 */
fun versionCodeFor(commitCount: Int, dirty: Boolean = false): Int {
    require(commitCount > 0) { "commit count must be positive, was $commitCount" }
    return if (dirty) commitCount + 1 else commitCount
}

/** e.g. 0.4.0-b437-1e1b858; a dirty build of that commit is 0.4.0-b438-1e1b858-dirty. */
fun versionNameFor(base: String, commitCount: Int, shortSha: String, dirty: Boolean): String =
    "$base-b${if (commitCount > 0) versionCodeFor(commitCount, dirty) else commitCount}-$shortSha" +
        if (dirty) "-dirty" else ""

/** Why the git state cannot number a release build, or null. */
fun gitProblem(commitCount: Int?, shallow: Boolean): String? = when {
    commitCount == null || commitCount < 1 ->
        "A release build is numbered from git history, and none was found. Build from a git checkout."
    // A shallow clone counts only the commits it fetched, so versionCode would
    // go BACKWARDS and a device would refuse the update.
    shallow -> "This is a shallow clone, so the commit count ($commitCount) is not the real one. Run: git fetch --unshallow"
    else -> null
}

/** The four signing properties, read from the user's own gradle.properties. */
object SigningKeys {
    const val STORE_FILE = "qrpark.signing.storeFile"
    const val STORE_PASSWORD = "qrpark.signing.storePassword"
    const val KEY_ALIAS = "qrpark.signing.keyAlias"
    const val KEY_PASSWORD = "qrpark.signing.keyPassword"
    val ALL = listOf(STORE_FILE, STORE_PASSWORD, KEY_ALIAS, KEY_PASSWORD)
}

/** Everything wrong with the signing setup, by property name - never by value. */
fun signingProblems(props: Map<String, String?>, fileExists: (String) -> Boolean): List<String> {
    val problems = mutableListOf<String>()
    for (key in SigningKeys.ALL) {
        if (props[key].isNullOrBlank()) {
            problems += "$key is not set. Add it to your own ~/.gradle/gradle.properties (never to the repo)."
        }
    }
    // The path is not a secret; the passwords are, and are never printed.
    val store = props[SigningKeys.STORE_FILE]
    if (!store.isNullOrBlank() && !fileExists(store)) {
        problems += "${SigningKeys.STORE_FILE} points at \"$store\", which does not exist."
    }
    return problems
}

/** e.g. qrpark-0.4.0-b6-bfb3724-debug.apk. [kind] is "debug" or "release". */
fun apkFileName(versionName: String, kind: String, flavor: String = STANDARD): String =
    "qrpark-$versionName-${apkTag(kind, flavor)}.apk"

/** MINO-1: the app's build flavours. `standard` is every phone; the others add a vendor's adapters. */
const val STANDARD = "standard"
val VENDOR_FLAVORS = listOf("nexgo", "morefun", "moniepoint")

/**
 * The variant's part of an APK name: the standard build keeps the names it
 * always had ("debug", "release"); a vendor build is named for its flavour
 * ("nexgo-debug").
 */
fun apkTag(kind: String, flavor: String = STANDARD): String = if (flavor == STANDARD) kind else "$flavor-$kind"

// ------------------------------------------------ where APKs go (option C, 2026-11-30)
//
// APKs are NEVER deleted, moved or overwritten (CLAUDE.md, "APKs are never
// deleted"). Every APK task writes to one private folder outside the repo,
// so `gradle clean` never touches them either (android/BUILDING.md, "Where
// APKs go").

/** The APK folder when `qrpark.apkDir` is not set: C:\Dev\private-apks on Windows, ~/private-apks elsewhere (CI). */
fun defaultApkDir(osName: String, userHome: String): String =
    if (osName.startsWith("Windows")) "C:\\Dev\\private-apks" else "${userHome.trimEnd('/', '\\')}/private-apks"

/**
 * Null when [apkDir] may hold the APKs; else why not. A folder inside the
 * repository ([repoRoot]) is refused: the APKs embed vendor SDKs and must
 * never be committed. Both should be canonical paths; the check ignores the
 * slash style and, as Windows does, letter case.
 */
fun apkDirProblem(apkDir: String, repoRoot: String): String? {
    fun norm(p: String) = p.replace('\\', '/').trimEnd('/').lowercase()
    val dir = norm(apkDir)
    val repo = norm(repoRoot)
    return if (dir == repo || dir.startsWith("$repo/")) {
        "qrpark.apkDir ($apkDir) is inside the repository. APKs are kept outside it (android/BUILDING.md, \"Where APKs go\")."
    } else {
        null
    }
}

private val STAMP: java.time.format.DateTimeFormatter =
    java.time.format.DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmm").withZone(java.time.ZoneOffset.UTC)

/**
 * The published file name. A committed build keeps the plain name
 * ([apkFileName]); an uncommitted one (its version name ends in -dirty)
 * carries the UTC minute it was built, so two uncommitted builds never share
 * a name: qrpark-0.4.0-b30-8389b8b-dirty-20261130T1836-morefun-debug.apk.
 */
fun publishedApkName(versionName: String, kind: String, flavor: String = STANDARD, nowUtc: java.time.Instant): String =
    if (versionName.endsWith("-dirty")) {
        "qrpark-$versionName-${STAMP.format(nowUtc)}-${apkTag(kind, flavor)}.apk"
    } else {
        apkFileName(versionName, kind, flavor)
    }

enum class WriteDecision {
    /** No file of that name: write it. */
    WRITE,

    /** A byte-identical file is already there: write nothing. */
    ALREADY_THERE,

    /** A different file has that name: refuse. Never overwrite. */
    REFUSE,
}

/** What to do about a file of the target name: [existing] is its bytes, or null when there is none. */
fun writeDecision(existing: ByteArray?, new: ByteArray): WriteDecision = when {
    existing == null -> WriteDecision.WRITE
    existing.contentEquals(new) -> WriteDecision.ALREADY_THERE
    else -> WriteDecision.REFUSE
}

/** The task that builds an APK of [kind] ("debug" or "release") in [flavor]. */
fun assembleTask(kind: String, flavor: String = STANDARD): String = "assemble" + variantName(kind, flavor)

/** "StandardDebug", "NexgoRelease": the variant as AGP names its tasks. */
fun variantName(kind: String, flavor: String = STANDARD): String =
    flavor.replaceFirstChar { it.uppercase() } + kind.replaceFirstChar { it.uppercase() }

/** Where AGP writes that APK, under the build directory. */
fun builtApkPath(kind: String, flavor: String = STANDARD): String = "outputs/apk/$flavor/$kind/app-$flavor-$kind.apk"

/** preReleaseBuild: meets checkReleaseConfig. No debug task does. */
fun isReleasePreBuild(taskName: String): Boolean =
    taskName.startsWith("pre") && taskName.endsWith("ReleaseBuild")

/** The line `sha256sum -c` reads: "<hex>  <file name>". */
fun sha256Line(bytes: ByteArray, fileName: String): String {
    val digest = java.security.MessageDigest.getInstance("SHA-256").digest(bytes)
    return digest.joinToString("") { "%02x".format(it) } + "  " + fileName + "\n"
}
