package ng.gsds.qrpark

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Rules checked on the source itself:
 * - nothing is logged (no tokens, bodies or headers can reach a log);
 * - cleartext is allowed only in the debug source set, to the emulator host;
 * - the ticket token is never written to disk or into an Intent;
 * - backups are off;
 * - no device model names in code.
 */
class SourceRulesTest {

    private val logging = Regex(
        """\bLog\s*\.\s*[a-zA-Z]+\s*\(|android\.util\.Log\b|(?<![.\w]|fun )print(ln)?\s*\(|printStackTrace|System\s*\.\s*(out|err)|\bTimber\b|Logger\.getLogger""",
    )

    @Test
    fun `no main source file logs anything`() {
        val offenders = mainSources().flatMap { f ->
            stripComments(f.readText()).lines().mapIndexedNotNull { i, line -> if (logging.containsMatchIn(line)) "${f.name}:${i + 1}" else null }
        }
        assertEquals(emptyList<String>(), offenders)
        assertTrue("the scan found the sources", mainSources().size >= 10)
    }

    @Test
    fun `the logging scan catches the usual calls`() {
        for (line in listOf("print(token)", "Log.d(TAG, token)", "android.util.Log.w(\"x\", e)", "println(body)", "e.printStackTrace()", "System.out.println(x)", "Log . i (t, m)")) {
            assertTrue(line, logging.containsMatchIn(line))
        }
        // A method of our own called print (the printer adapter) is not stdout.
        for (line in listOf("printer.print(paper) { }", "override fun print(paper: TicketPaper)")) {
            assertTrue(line, !logging.containsMatchIn(line))
        }
    }

    // ------------------------------------------------ cleartext

    private val mainManifest = File("src/main/AndroidManifest.xml").readText()
    private val mainConfig = File("src/main/res/xml/network_security_config.xml").readText()
    private val debugConfig = File("src/debug/res/xml/network_security_config.xml").readText()

    @Test
    fun `the main (release) manifest and network config allow no cleartext`() {
        assertFalse(mainManifest.contains("usesCleartextTraffic"))
        assertTrue(mainManifest.contains("android:networkSecurityConfig=\"@xml/network_security_config\""))
        val config = stripXmlComments(mainConfig)
        assertTrue(config.contains("<base-config cleartextTrafficPermitted=\"false\""))
        assertFalse(config.contains("cleartextTrafficPermitted=\"true\""))
        assertFalse(config.contains("domain-config"))
        assertFalse("no release override with cleartext", File("src/release").exists() && File("src/release").walkTopDown().any { it.isFile && it.readText().contains("cleartextTrafficPermitted=\"true\"") })
    }

    @Test
    fun `cleartext in debug is the emulator host only`() {
        val config = stripXmlComments(debugConfig)
        assertTrue(config.contains("<base-config cleartextTrafficPermitted=\"false\""))
        val domains = Regex("""<domain[^>]*>([^<]*)</domain>""").findAll(config).map { it.groupValues[1].trim() }.toList()
        assertEquals(listOf("10.0.2.2"), domains)
        assertEquals(1, Regex("""cleartextTrafficPermitted="true"""").findAll(config).count())
    }

    @Test
    fun `backups are off`() {
        assertTrue(mainManifest.contains("android:allowBackup=\"false\""))
    }

    // ------------------------------------------------ the token stays in memory

    @Test
    fun `the ticket token is never put in an Intent, saved state or storage`() {
        val code = mainSources().associate { it.name to stripComments(it.readText()) }
        val intentToken = Regex("""(putExtra|putString|bundleOf|putSerializable|putParcelable)\s*\([^)]*(?i:token|ticket\b|IssuedTicket)""")
        val bad = code.filter { (_, src) -> intentToken.containsMatchIn(src) && !src.contains("class SecureStore") }.keys
        assertEquals(emptySet<String>(), bad)
        // Only the encrypted store touches disk, and it has no slot for a ticket.
        val disk = Regex("""getSharedPreferences|openFileOutput|FileOutputStream|\.writeText\(|\.writeBytes\(""")
        val touching = code.filter { (_, src) -> disk.containsMatchIn(src) }.keys
        assertEquals(setOf("SecureStore.kt", "TicketPrint.kt"), touching)
        // TicketPrint writes the PDF to the print system's descriptor, not a file of ours.
        assertTrue(code.getValue("TicketPrint.kt").contains("FileOutputStream(destination.fileDescriptor)"))
        assertEquals(
            listOf("ACCESS", "ATTEMPT", "DEVICE_ID", "GATE_CODE", "GATE_KIND", "GATE_NAME", "NAME", "PAY_ATTEMPT", "REFRESH", "ROLE", "SITE_NAME", "USERNAME"),
            SecureStore.Slot.values().map { it.name }.sorted(),
        )
    }

    @Test
    fun `the camera hands its scan over in memory, never in an Intent or a result`() {
        val scan = stripComments(java.io.File("src/main/java/ng/gsds/qrpark/ScanActivity.kt").readText())
        assertFalse("ScanActivity puts nothing in an Intent", Regex("""putExtra|putExtras|setData|Bundle\(""").containsMatchIn(scan))
        assertFalse("ScanActivity returns no data", Regex("""setResult\s*\([^)]*,""").containsMatchIn(scan))
        assertTrue("it hands over through ScanHand", scan.contains("ScanHand.put("))
        val booth = stripComments(java.io.File("src/main/java/ng/gsds/qrpark/BoothActivity.kt").readText())
        assertFalse("the booth reads no scan from an Intent", Regex("""getStringExtra|getExtras|\.data\b|getParcelable""").containsMatchIn(booth))
        assertFalse("the booth puts nothing scanned in an Intent", Regex("""putExtra\s*\([^)]*(?i:scan|token|code|checkout|url)""").containsMatchIn(booth))
    }

    @Test
    fun `the scan field never shows what was scanned (a token) - booth, exit and the entry Check`() {
        for (name in listOf("activity_booth.xml", "activity_exit.xml", "activity_check.xml")) {
            val layout = java.io.File("src/main/res/layout/$name").readText()
            val field = Regex("""<[\w.]+(ScanTextField|TextInputEditText)\b[^>]*android:id="@\+id/scanField"[\s\S]*?/>""").find(layout)?.value.orEmpty()
            assertTrue("$name: no scanField", field.isNotEmpty())
            assertTrue("$name: $field", field.contains("textPassword"))
            assertTrue("$name: $field", field.contains("android:importantForAutofill=\"no\""))
        }
    }

    @Test
    fun `the checkout address is opened only through the Paystack check, and never stored`() {
        val booth = stripComments(java.io.File("src/main/java/ng/gsds/qrpark/BoothActivity.kt").readText())
        assertTrue(booth.contains("checkoutToOpen("))
        // Sprint 4b fix: inside the app, in CheckoutSheet; no browser hand-off.
        assertTrue(booth.contains("CheckoutSheet.open("))
        assertFalse(Regex("""Uri\.parse\(|ACTION_VIEW""").containsMatchIn(booth))
        assertFalse(SecureStore.Slot.values().any { it.name.contains("URL") || it.name.contains("CHECKOUT") || it.name.contains("TOKEN") })
    }

    @Test
    fun `no device model names or serial numbers in code`() {
        val models = Regex("""(?i)\b(M960|MF960|morefun|nexgo|AF910|P1000|sunmi|pax\b|ingenico|verifone|Build\.(MODEL|SERIAL|getSerial))""")
        val bad = mainSources().filter { models.containsMatchIn(it.readText()) }.map { it.name }
        assertEquals(emptyList<String>(), bad)
    }

    // ------------------------------------------------ MINO-1: the flavour sources too

    private fun flavourSources() = appSources().filter { !it.path.replace('\\', '/').contains("src/main/") }

    @Test
    fun `no flavour source file logs anything either (the Nexgo print and scan paths included)`() {
        val files = flavourSources()
        val offenders = files.flatMap { f ->
            stripComments(f.readText()).lines().mapIndexedNotNull { i, line -> if (logging.containsMatchIn(line)) "${f.name}:${i + 1}" else null }
        }
        assertEquals(emptyList<String>(), offenders)
        assertTrue("the scan found the standard build's sources", files.any { it.name == "FlavourDevices.kt" })
    }

    @Test
    fun `no flavour puts a token in an Intent or storage, or a read or an exception's text anywhere but the hand-over`() {
        val intentToken = Regex("""(putExtra|putString|bundleOf|putSerializable|putParcelable)\s*\([^)]*(?i:token|ticket\b|IssuedTicket|data\b|text\b)""")
        val disk = Regex("""getSharedPreferences|openFileOutput|FileOutputStream|\.writeText\(|\.writeBytes\(""")
        val exceptionText = Regex("""\.(message|localizedMessage|stackTrace)\b|printStackTrace""")
        // MONI-1 changed this test: MoniepointPrintBroadcast.kt is excused from
        // intentToken only, because its job is the one putExtra of the print
        // payload (the ticket image, built from PNG bytes), checked exactly in
        // the next test. It is still checked for disk and exception text.
        val bad = flavourSources().filter { f ->
            val src = stripComments(f.readText())
            (intentToken.containsMatchIn(src) && f.name != "MoniepointPrintBroadcast.kt") || disk.containsMatchIn(src) || exceptionText.containsMatchIn(src)
        }.map { it.name }
        assertEquals(emptyList<String>(), bad)
    }

    @Test
    fun `MONI-1 - the print broadcast's extras are exactly the image payload and the fixed identifier`() {
        val src = stripComments(File("src/moniepoint/java/ng/gsds/qrpark/moniepoint/MoniepointPrintBroadcast.kt").readText())
        val extras = Regex("""putExtra\(([^)]*)\)""").findAll(src).map { it.groupValues[1].trim() }.toList()
        assertEquals(listOf("EXTRA_PRINT_DATA, json", "EXTRA_RECEIPT_IDENTIFIER, RECEIPT_IDENTIFIER"), extras)
        assertTrue("json is the payload of the PNG bytes only", src.contains("deliver(payload(png)) { json ->"))
        assertTrue("the payload builder takes bytes only", src.contains("fun payload(png: ByteArray): String"))
        assertTrue("sent to the one package found by the action", src.contains(".setPackage(receiverPackage)"))
        val device = stripComments(File("src/moniepoint/java/ng/gsds/qrpark/moniepoint/MoniepointDevice.kt").readText())
        assertTrue("the receiver is found by its action, not a package", device.contains("queryBroadcastReceivers(intent"))
        val flavour = flavourSources().filter { it.path.replace('\\', '/').contains("src/moniepoint/") }
        assertTrue(flavour.size >= 4)
        val noSdk = Regex("""com\.moniepoint|MoniepointPaapSdk|ReceiptItem|"com\.teamapt\.moniepointpos"|terminal-provider|registerReceiver|getSharedPreferences""")
        assertEquals("no SDK, no hard-coded host package, no terminal data, no receiver, no storage", emptyList<String>(),
            flavour.filter { noSdk.containsMatchIn(stripComments(it.readText())) }.map { it.name })
    }

    @Test
    fun `MONI-1 - the broadcast debug line is for debug builds only, and built from numbers`() {
        val flavour = stripComments(File("src/moniepoint/java/ng/gsds/qrpark/FlavourDevices.kt").readText())
        assertTrue(flavour.contains("if (BuildConfig.DEBUG) broadcastDebugLine(MoniepointDevice.lastReceivers, MoniepointDevice.lastPayloadChars) else null"))
        val device = stripComments(File("src/moniepoint/java/ng/gsds/qrpark/moniepoint/MoniepointDevice.kt").readText())
        assertTrue(device.contains("@Volatile var lastReceivers: Int?"))
        assertTrue(device.contains("@Volatile var lastPayloadChars: Int?"))
    }

    @Test
    fun `no flavour names a device model or reads the model or serial (each build finds its device by capability)`() {
        // MORE-1 changed this test. Was: one regex for every flavour,
        //   (?i)\b(M960|MF960|morefun|mino|N86|N5|AF910|P1000|sunmi|pax\b|ingenico|verifone)\b|Build\.(...)|getModel\(|\.model\b
        // which forbade "morefun" even in src/morefun, whose code must import com.morefun.yapi.
        // Now: model names are forbidden in EVERY flavour (the vendor names are
        // no longer in this list), and each vendor's own names are allowed in its
        // own flavour only (the next test).
        val models = Regex("""(?i)\b(M960|MF960|mino|N86|N5|AF910|P1000|sunmi|pax\b|ingenico|verifone)\b|Build\.(MODEL|SERIAL|getSerial|DEVICE|PRODUCT)|getModel\(|\.model\b""")
        val bad = flavourSources().filter { models.containsMatchIn(stripComments(it.readText())) }.map { it.name }
        assertEquals(emptyList<String>(), bad)
        assertTrue("the scan found the morefun sources", flavourSources().any { it.name == "MorefunDevice.kt" })
    }

    @Test
    fun `each vendor's names appear only in its own flavour, and in no other (and never in the standard build)`() {
        val vendorNames = mapOf(
            "nexgo" to Regex("""(?i)\bnexgo\b|com\.nexgo|com\.xgd|\bNexgo[A-Z]"""),
            "morefun" to Regex("""(?i)\bmorefun\b|com\.morefun|\bMorefun[A-Z]"""),
            "moniepoint" to Regex("""(?i)\bmoniepoint\b|com\.moniepoint|com\.teamapt|\bMoniepoint[A-Z]"""),
        )
        val bad = flavourSources().flatMap { f ->
            val flavour = f.path.replace('\\', '/').substringAfter("src/").substringBefore('/')
            val code = stripComments(f.readText())
            vendorNames.filterKeys { it != flavour }.filterValues { it.containsMatchIn(code) }.keys.map { "${f.name} ($flavour) names $it" }
        }
        assertEquals(emptyList<String>(), bad)
    }

    @Test
    fun `MORE-1 - the YSDK login is PAD mode only, with a plain business id, and the session ends with the ticket screen`() {
        val device = stripComments(File("src/morefun/java/ng/gsds/qrpark/morefun/MorefunDevice.kt").readText())
        assertTrue(device.contains("const val WORKMODE_PAD = 0"))
        assertTrue("login sends PAD mode, and only PAD mode", device.contains("putInt(WORKMODE_FIELD, WORKMODE_PAD)"))
        assertEquals("exactly one work mode is ever set", 1, Regex("""putInt\(\s*WORKMODE_FIELD""").findAll(device).count())
        assertFalse("payment mode (1) is never set", Regex("""WORKMODE_\w*\s*=\s*1\b|putInt\([^)]*,\s*1\s*\)""").containsMatchIn(device))
        assertTrue(device.contains("const val LOGIN_BUSINESS_ID = \"00000000\""))
        assertFalse("no 'key' in the business id's name", Regex("""(?i)const val \w*key\w* = "0+"""").containsMatchIn(device))
        assertTrue(device.contains("e.login(Bundle().apply { putInt(WORKMODE_FIELD, WORKMODE_PAD) }, LOGIN_BUSINESS_ID)"))
        assertTrue("the service is found by its action, not a package", device.contains("resolveService(intent"))
        val flavour = stripComments(File("src/morefun/java/ng/gsds/qrpark/FlavourDevices.kt").readText())
        assertTrue(flavour.contains("override fun printScreenClosed() = MorefunDevice.logout()"))
        val ticket = stripComments(File("src/main/java/ng/gsds/qrpark/TicketActivity.kt").readText())
        assertTrue("the ticket screen ends the session when it closes", Regex("""override fun onDestroy\(\)[\s\S]*?FlavourDevices\.printScreenClosed\(\)""").containsMatchIn(ticket))
    }

    @Test
    fun `MORE-1 - the return-code line is for debug builds only, in both places that could show it`() {
        val ticket = stripComments(File("src/main/java/ng/gsds/qrpark/TicketActivity.kt").readText())
        assertTrue(ticket.contains("if (BuildConfig.DEBUG) FlavourDevices.printDebugLine()"))
        assertEquals("printDebugLine is read in one place only", 1, Regex("""printDebugLine\(\)""").findAll(ticket).count())
        val flavour = stripComments(File("src/morefun/java/ng/gsds/qrpark/FlavourDevices.kt").readText())
        assertTrue(flavour.contains("if (BuildConfig.DEBUG) terminalDebugLine("))
    }

    private fun stripXmlComments(xml: String) = xml.replace(Regex("""<!--[\s\S]*?-->"""), "")
}
