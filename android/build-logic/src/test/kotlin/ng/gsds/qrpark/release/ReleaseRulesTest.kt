package ng.gsds.qrpark.release

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// Copied from eparking 359c0c1 android/build-logic/.../ReleaseRulesTest.kt and
// adapted: names, the debug APK name; the previous-APK rule was replaced by
// option C (2026-11-30, APKs are never deleted).
class ReleaseRulesTest {

    // ------------------------------------------------ the HTTPS guard

    @Test
    fun `an https address may go into a release build`() {
        assertNull(releaseAddressProblem("https://qrpark-test-api.onrender.com"))
        assertNull(releaseAddressProblem("https://api.example.ng:8443"))
    }

    @Test
    fun `a cleartext address is refused for release - including the emulator default`() {
        for (url in listOf(DEFAULT_API_BASE_URL, "http://qrpark-test-api.onrender.com", "HTTP://x.example")) {
            val problem = releaseAddressProblem(url)
            assertNotNull(url, problem)
            assertTrue("names the address: $problem", problem!!.contains(url))
            assertTrue("says what is required: $problem", problem.contains("https://"))
        }
    }

    @Test
    fun `anything that is not a plain https address is refused`() {
        for (url in listOf("", "   ", "https://", "https:// space.example", "ftp://x.example", "qrpark.example", "https://x.example/ ")) {
            assertNotNull("'$url'", releaseAddressProblem(url))
        }
    }

    // ------------------------------------------------ version numbering

    @Test
    fun `versionCode is the commit count, so it rises with every commit`() {
        assertEquals(437, versionCodeFor(437))
        assertTrue(versionCodeFor(438) > versionCodeFor(437))
    }

    @Test
    fun `versionName is readable and names the build and the commit`() {
        assertEquals("0.4.0-b437-1e1b858", versionNameFor("0.4.0", 437, "1e1b858", dirty = false))
        assertEquals("0.1.0-b438-1e1b858-dirty", versionNameFor("0.1.0", 437, "1e1b858", dirty = true))
    }

    @Test
    fun `a dirty build is higher than every build before it, and the next commit installs over it`() {
        assertEquals(438, versionCodeFor(437, dirty = true))
        assertTrue(versionCodeFor(437, dirty = true) > versionCodeFor(437))
        assertTrue(versionCodeFor(438) >= versionCodeFor(437, dirty = true))
    }

    @Test
    fun `a shallow clone or no git cannot number a release`() {
        assertNotNull(gitProblem(commitCount = 1, shallow = true))
        assertNotNull(gitProblem(commitCount = null, shallow = false))
        assertNotNull(gitProblem(commitCount = 0, shallow = false))
        assertNull(gitProblem(commitCount = 437, shallow = false))
    }

    // ------------------------------------------------ signing

    private val complete = mapOf(
        SigningKeys.STORE_FILE to "C:/keys/qrpark-test.jks",
        SigningKeys.STORE_PASSWORD to "x-store-pw",
        SigningKeys.KEY_ALIAS to "qrpark-test",
        SigningKeys.KEY_PASSWORD to "x-key-pw",
    )

    @Test
    fun `complete signing properties with an existing keystore are fine`() {
        assertEquals(emptyList<String>(), signingProblems(complete) { true })
    }

    @Test
    fun `each missing or blank property is named - and no value is ever printed`() {
        for (key in SigningKeys.ALL) {
            for (bad in listOf(null, "", "  ")) {
                val problems = signingProblems(complete + (key to bad)) { true }
                assertEquals("$key=$bad", 1, problems.size)
                assertTrue(problems[0], problems[0].contains(key))
            }
        }
        assertEquals(4, signingProblems(emptyMap()) { true }.size)
        val text = signingProblems(complete) { false }.joinToString()
        assertTrue("never a password: $text", !text.contains("-pw"))
    }

    @Test
    fun `a keystore path that does not exist is a problem, named by its property`() {
        val problems = signingProblems(complete) { false }
        assertEquals(1, problems.size)
        assertTrue(problems[0].contains(SigningKeys.STORE_FILE))
        assertTrue(problems[0].contains("C:/keys/qrpark-test.jks"))
    }

    // ------------------------------------------------ the APK

    @Test
    fun `the APK is named by version, build number, commit and kind`() {
        assertEquals(
            "qrpark-0.4.0-b6-bfb3724-debug.apk",
            apkFileName(versionNameFor("0.4.0", 6, "bfb3724", false), "debug"),
        )
        assertEquals(
            "qrpark-0.4.0-b7-bfb3724-dirty-debug.apk",
            apkFileName(versionNameFor("0.4.0", 6, "bfb3724", true), "debug"),
        )
    }

    // ------------------------------------------------ option C (2026-11-30): APKs are never deleted
    //
    // These replace three tests of the old previous-APK rule (deleted with it):
    //  - "a new debug APK deletes the previous debug APK and its sha256, nothing else"
    //      was: previousApks(folder, "debug", keep) == [the b6 debug APK and its .sha256]
    //  - "the release APK is named like the debug one, and a new one deletes only the previous release APK"
    //      was: the name, and previousApks(folder, "release", keep) == [the b8 release APK and its .sha256]
    //  - "a standard APK never deletes a nexgo APK, and a nexgo APK never deletes a standard one"
    //      was: previousApks per flavour picked only that flavour's previous APK
    // The new rule deletes nothing at all, so the tests now pin: never overwrite,
    // a name per kind and flavour, a time stamp for uncommitted builds, and the
    // folder outside the repo.

    @Test
    fun `an APK is written beside the earlier ones - nothing is ever deleted, moved or overwritten`() {
        val apk = byteArrayOf(1, 2, 3)
        assertEquals("no file of that name: write it", WriteDecision.WRITE, writeDecision(null, apk))
        assertEquals("the same bytes are already there: write nothing", WriteDecision.ALREADY_THERE, writeDecision(byteArrayOf(1, 2, 3), apk))
        assertEquals("a different file has that name: refuse, never overwrite", WriteDecision.REFUSE, writeDecision(byteArrayOf(9), apk))
        assertEquals("an empty file is still a different file", WriteDecision.REFUSE, writeDecision(ByteArray(0), apk))
    }

    @Test
    fun `the release APK is named like the debug one`() {
        assertEquals("qrpark-0.4.0-b9-abc1234-release.apk", apkFileName(versionNameFor("0.4.0", 9, "abc1234", false), "release"))
        assertEquals(
            "qrpark-0.4.0-b9-abc1234-release.apk",
            publishedApkName(versionNameFor("0.4.0", 9, "abc1234", false), "release", nowUtc = java.time.Instant.parse("2026-11-30T17:36:59Z")),
        )
    }

    @Test
    fun `every kind and flavour has its own name, so no build can ever stand in for another`() {
        val v = versionNameFor("0.4.0", 9, "abc1234", false)
        val now = java.time.Instant.parse("2026-11-30T17:36:00Z")
        val names = listOf("standard", "nexgo", "morefun").flatMap { f -> listOf("debug", "release").map { k -> publishedApkName(v, k, f, now) } }
        assertEquals(6, names.toSet().size)
        assertEquals(
            listOf(
                "qrpark-0.4.0-b9-abc1234-debug.apk", "qrpark-0.4.0-b9-abc1234-release.apk",
                "qrpark-0.4.0-b9-abc1234-nexgo-debug.apk", "qrpark-0.4.0-b9-abc1234-nexgo-release.apk",
                "qrpark-0.4.0-b9-abc1234-morefun-debug.apk", "qrpark-0.4.0-b9-abc1234-morefun-release.apk",
            ),
            names,
        )
    }

    @Test
    fun `an uncommitted build carries the UTC minute it was built, a committed one the plain name`() {
        val dirty = versionNameFor("0.4.0", 29, "8389b8b", true)
        assertEquals("0.4.0-b30-8389b8b-dirty", dirty)
        val at1836 = java.time.Instant.parse("2026-11-30T18:36:42Z")
        assertEquals("qrpark-0.4.0-b30-8389b8b-dirty-20261130T1836-morefun-debug.apk", publishedApkName(dirty, "debug", "morefun", at1836))
        assertEquals("qrpark-0.4.0-b30-8389b8b-dirty-20261130T1836-debug.apk", publishedApkName(dirty, "debug", nowUtc = at1836))
        // UTC, whatever the machine's zone: 19:36 in Lagos is 18:36 UTC.
        val lagos = java.time.ZonedDateTime.parse("2026-11-30T19:36:00+01:00[Africa/Lagos]").toInstant()
        assertEquals("qrpark-0.4.0-b30-8389b8b-dirty-20261130T1836-debug.apk", publishedApkName(dirty, "debug", nowUtc = lagos))
        // Two uncommitted builds a minute apart never share a name.
        assertTrue(publishedApkName(dirty, "debug", nowUtc = at1836) != publishedApkName(dirty, "debug", nowUtc = at1836.plusSeconds(60)))
        // A committed build keeps the plain name.
        assertEquals("qrpark-0.4.0-b29-8389b8b-morefun-debug.apk", publishedApkName(versionNameFor("0.4.0", 29, "8389b8b", false), "debug", "morefun", at1836))
    }

    @Test
    fun `the APK folder must lie outside the repo`() {
        val repo = "C:\\Dev\\qrpark"
        assertNull(apkDirProblem("C:\\Dev\\private-apks", repo))
        assertNull("a sibling whose name starts like the repo is outside it", apkDirProblem("C:\\Dev\\qrpark-apks", repo))
        assertNotNull(apkDirProblem("C:\\Dev\\qrpark\\android\\app\\build\\apk", repo))
        assertNotNull("the repo itself", apkDirProblem("C:\\Dev\\qrpark", repo))
        assertNotNull("slash style and letter case do not hide it", apkDirProblem("c:/dev/QRPARK/apks/", repo))
        assertNotNull(apkDirProblem("/home/runner/work/qrpark/qrpark/apks", "/home/runner/work/qrpark/qrpark"))
        assertNull(apkDirProblem("/home/runner/private-apks", "/home/runner/work/qrpark/qrpark"))
    }

    @Test
    fun `without qrpark apkDir the APKs go to C Dev private-apks on Windows, and to the home folder elsewhere`() {
        assertEquals("C:\\Dev\\private-apks", defaultApkDir("Windows 11", "C:\\Users\\someone"))
        assertEquals("/home/runner/private-apks", defaultApkDir("Linux", "/home/runner"))
        assertEquals("/home/runner/private-apks", defaultApkDir("Linux", "/home/runner/"))
    }

    @Test
    fun `each APK task builds its own kind`() {
        // MINO-1: with flavours, the standard build is the "standard" variant.
        // Was: assembleDebug / assembleRelease, outputs/apk/<kind>/app-<kind>.apk.
        assertEquals("assembleStandardDebug", assembleTask("debug"))
        assertEquals("assembleStandardRelease", assembleTask("release"))
        assertEquals("outputs/apk/standard/release/app-standard-release.apk", builtApkPath("release"))
        assertEquals("outputs/apk/standard/debug/app-standard-debug.apk", builtApkPath("debug"))
    }

    @Test
    fun `the nexgo APK tasks build the nexgo variants, under their own names`() {
        assertEquals("assembleNexgoDebug", assembleTask("debug", "nexgo"))
        assertEquals("assembleNexgoRelease", assembleTask("release", "nexgo"))
        assertEquals("outputs/apk/nexgo/debug/app-nexgo-debug.apk", builtApkPath("debug", "nexgo"))
        assertEquals("qrpark-0.4.0-b9-abc1234-nexgo-debug.apk", apkFileName(versionNameFor("0.4.0", 9, "abc1234", false), "debug", "nexgo"))
        // MORE-1: the morefun flavour, the same way.
        assertEquals("assembleMorefunDebug", assembleTask("debug", "morefun"))
        assertEquals("outputs/apk/morefun/debug/app-morefun-debug.apk", builtApkPath("debug", "morefun"))
        assertEquals("qrpark-0.4.0-b9-abc1234-morefun-debug.apk", apkFileName(versionNameFor("0.4.0", 9, "abc1234", false), "debug", "morefun"))
        // The standard names are unchanged.
        assertEquals("qrpark-0.4.0-b9-abc1234-debug.apk", apkFileName(versionNameFor("0.4.0", 9, "abc1234", false), "debug"))
    }

    @Test
    fun `the release build meets the release check, the debug build does not`() {
        assertTrue(isReleasePreBuild("preReleaseBuild"))
        assertTrue(!isReleasePreBuild("preDebugBuild"))
        // MINO-1: the flavoured release builds meet it too; their debug builds do not.
        assertTrue(isReleasePreBuild("preStandardReleaseBuild"))
        assertTrue(isReleasePreBuild("preNexgoReleaseBuild"))
        assertTrue(!isReleasePreBuild("preNexgoDebugBuild"))
    }

    @Test
    fun `the checksum line is what sha256sum -c reads`() {
        // sha256("abc")
        assertEquals(
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  x.apk\n",
            sha256Line("abc".toByteArray(), "x.apk"),
        )
    }
}
