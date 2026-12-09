package ng.gsds.qrpark

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * PassRules.kt: what the gate screens show for a pass (the C2 table of the
 * PASS-3 plan). One test per row, each rendered from strings.xml exactly as
 * the screen draws it. And the rules above the rows: unknown or no answer is
 * never green; entry says "do not let in", exit "do not let out"; a duplicate
 * exit is not red; the booth never offers payment for a pass; only the five
 * fields reach the screen.
 */
class PassRulesTest {

    // ------------------------------------------------ rendering, from strings.xml

    private val strings: Map<String, String> by lazy {
        val xml = File("src/main/res/values/strings.xml").readText()
        Regex("""<string name="([\w.]+)">([\s\S]*?)</string>""").findAll(xml).associate { it.groupValues[1] to it.groupValues[2] }
    }

    private val names: Map<Int, String> by lazy {
        R.string::class.java.fields.associate { it.getInt(null) to it.name }
    }

    private fun text(w: Words): String {
        val name = names[w.id] ?: error("no string id ${w.id}")
        var s = strings[name] ?: error("strings.xml has no $name")
        w.args.forEachIndexed { i, a -> s = s.replace("%${i + 1}\$s", a) }
        assertFalse("$name: an argument was left unfilled: $s", Regex("%\\d\\\$s").containsMatchIn(s))
        return s
    }

    private fun title(v: PassView) = text(v.title)
    private fun lines(v: PassView) = v.lines.map(::text)
    private fun note(v: PassView) = v.note?.let(::text)
    private fun plate(v: PassView) = v.plate?.let(::text)

    // ------------------------------------------------ answers

    private val ada = PassSummary("Ada Obi", "Regular user", "ABC 123", "Car", "2027-03-08")

    private fun r(result: String, extra: PassExtra? = PassExtra(), pass: PassSummary? = ada) =
        CheckReply.Result(result = result, pass = pass, passExtra = extra)

    // ------------------------------------------------ entry rows

    @Test
    fun `PASS_IN - green, let in, the plate large to compare, name, category, vehicle, valid until`() {
        val v = passEntryView(r("PASS_IN"))
        assertEquals(PassKind.PASS_IN, v.kind)
        assertEquals(PassTone.GREEN, v.tone)
        assertEquals("Pass — let in", title(v))
        assertEquals("Compare the plate: ABC 123", plate(v))
        assertEquals(listOf("Ada Obi", "Regular user", "Car", "Valid until 08 Mar 2027"), lines(v))
        assertNull(v.note)
    }

    @Test
    fun `PASS_INSIDE - red, do not let in, since when and where, the admin-office line`() {
        val v = passEntryView(r("PASS_INSIDE", PassExtra(insideSince = "2026-12-09T08:05:00Z", entryGate = "Entry 1")))
        assertEquals(PassKind.PASS_INSIDE, v.kind)
        assertEquals(PassTone.RED, v.tone)
        assertEquals("Already inside — do not let in", title(v))
        assertEquals(listOf("Inside since 09:05 at Entry 1", "Send to the admin office, or issue a ticket.", "Ada Obi"), lines(v))
        assertEquals("Compare the plate: ABC 123", plate(v))
    }

    @Test
    fun `PASS_INSIDE by you - the went-through line only when the backend says insideByYou`() {
        val mine = passEntryView(r("PASS_INSIDE", PassExtra(insideSince = "2026-12-09T08:05:00Z", entryGate = "Entry 1", insideByYou = true)))
        assertEquals(PassTone.RED, mine.tone)
        assertTrue(lines(mine).contains("If your last attempt showed Cannot verify, it went through: the car is already recorded inside."))
        val other = passEntryView(r("PASS_INSIDE", PassExtra(insideSince = "2026-12-09T08:05:00Z", entryGate = "Entry 1", insideByYou = false)))
        assertFalse(lines(other).any { it.contains("went through") })
    }

    @Test
    fun `PASS_EXPIRED at entry - red, do not let in, the last valid day, the admin-office line`() {
        val v = passEntryView(r("PASS_EXPIRED", PassExtra(validUntil = "2026-12-08"), ada.copy(validUntil = "2026-12-08")))
        assertEquals(PassKind.PASS_EXPIRED, v.kind)
        assertEquals(PassTone.RED, v.tone)
        assertEquals("Pass expired — do not let in", title(v))
        assertEquals(listOf("Valid until 08 Dec 2026", "Send to the admin office, or issue a ticket.", "Ada Obi"), lines(v))
    }

    @Test
    fun `PASS_EXPIRED at entry before a future period - valid from, too`() {
        val v = passEntryView(r("PASS_EXPIRED", PassExtra(validUntil = "2026-12-01", validFrom = "2026-12-20")))
        assertEquals(listOf("Valid until 01 Dec 2026", "Valid from 20 Dec 2026", "Send to the admin office, or issue a ticket.", "Ada Obi"), lines(v))
    }

    @Test
    fun `PASS_CANCELLED at entry - red, do not let in`() {
        val v = passEntryView(r("PASS_CANCELLED"))
        assertEquals(PassKind.PASS_CANCELLED, v.kind)
        assertEquals(PassTone.RED, v.tone)
        assertEquals("Pass cancelled — do not let in", title(v))
        assertEquals(listOf("Send to the admin office, or issue a ticket.", "Ada Obi"), lines(v))
    }

    @Test
    fun `NOT_A_PASS - grey, a parking ticket, nothing to record`() {
        val v = passEntryView(CheckReply.Result(result = "NOT_A_PASS"))
        assertEquals(PassKind.NOT_A_PASS, v.kind)
        assertEquals(PassTone.GREY, v.tone)
        assertEquals("This is a parking ticket, not a pass", title(v))
        assertEquals(listOf("Nothing to record here."), lines(v))
    }

    @Test
    fun `NOT_FOUND and INVALID_QR at entry - red, do not let in`() {
        val nf = passEntryView(CheckReply.Result(result = "NOT_FOUND"))
        assertEquals(PassTone.RED, nf.tone)
        assertEquals("Pass not found — do not let in", title(nf))
        val bad = passEntryView(CheckReply.Result(result = "INVALID_QR"))
        assertEquals(PassTone.RED, bad.tone)
        assertEquals("Not one of our passes — do not let in", title(bad))
    }

    // ------------------------------------------------ exit rows

    @Test
    fun `PASS_OUT - green, allow exit, plate large, name, category, vehicle, valid until`() {
        val v = passExitView(r("PASS_OUT", PassExtra(enteredAt = "2026-12-09T08:05:00Z", entryGate = "Entry 1")))
        assertEquals(PassKind.PASS_OUT, v.kind)
        assertEquals(PassTone.GREEN, v.tone)
        assertEquals("Pass — allow exit", title(v))
        assertEquals("Compare the plate: ABC 123", plate(v))
        assertEquals(listOf("Ada Obi", "Regular user", "Car", "Valid until 08 Mar 2027"), lines(v))
        assertNull(v.note)
    }

    @Test
    fun `PASS_OUT_FLAGGED EXPIRED - green allow exit with the amber note naming the day`() {
        val v = passExitView(r("PASS_OUT_FLAGGED", PassExtra(flag = "EXPIRED"), ada.copy(validUntil = "2026-12-08")))
        assertEquals(PassKind.OUT_EXPIRED, v.kind)
        assertEquals(PassTone.GREEN, v.tone)
        assertEquals("Pass — allow exit", title(v))
        assertEquals("Pass expired 08 Dec 2026 — let out, reported to the admin.", note(v))
        assertEquals(listOf("Ada Obi"), lines(v))
    }

    @Test
    fun `PASS_OUT_FLAGGED NO_OPEN_ENTRY - green allow exit, amber no entry scan on record`() {
        val v = passExitView(r("PASS_OUT_FLAGGED", PassExtra(flag = "NO_OPEN_ENTRY")))
        assertEquals(PassKind.OUT_NO_ENTRY, v.kind)
        assertEquals(PassTone.GREEN, v.tone)
        assertEquals("Pass — allow exit", title(v))
        assertEquals("No entry scan on record — let out, reported to the admin.", note(v))
    }

    @Test
    fun `PASS_OUT_FLAGGED DUPLICATE_EXIT - exit already recorded at hh-mm, at the gate, let out - never red`() {
        val v = passExitView(r("PASS_OUT_FLAGGED", PassExtra(flag = "DUPLICATE_EXIT", previousExitAt = "2026-12-09T15:33:00Z", previousExitGate = "Exit 1")))
        assertEquals(PassKind.OUT_DUPLICATE, v.kind)
        assertNotEquals(PassTone.RED, v.tone)
        assertEquals(PassTone.GREEN, v.tone)
        assertEquals("Exit already recorded at 16:33", title(v))
        assertEquals("At Exit 1 — let out.", note(v))
        assertEquals(listOf("Ada Obi"), lines(v))
        assertEquals("Compare the plate: ABC 123", plate(v))
    }

    @Test
    fun `alsoExpired - a no-entry or second exit of an expired pass says it has expired too, still let out`() {
        val noEntry = passExitView(r("PASS_OUT_FLAGGED", PassExtra(flag = "NO_OPEN_ENTRY", alsoExpired = true), ada.copy(validUntil = "2026-12-08")))
        assertEquals(PassTone.GREEN, noEntry.tone)
        assertEquals("No entry scan on record — let out, reported to the admin.", note(noEntry))
        assertEquals(listOf("Pass expired 08 Dec 2026 too.", "Ada Obi"), lines(noEntry))
        val dup = passExitView(r("PASS_OUT_FLAGGED", PassExtra(flag = "DUPLICATE_EXIT", previousExitAt = "2026-12-09T15:33:00Z", previousExitGate = "Exit 1", alsoExpired = true), ada.copy(validUntil = "2026-12-08")))
        assertNotEquals(PassTone.RED, dup.tone)
        assertEquals(listOf("Pass expired 08 Dec 2026 too.", "Ada Obi"), lines(dup))
        assertEquals(listOf("Ada Obi"), lines(passExitView(r("PASS_OUT_FLAGGED", PassExtra(flag = "NO_OPEN_ENTRY", alsoExpired = false)))))
    }

    @Test
    fun `PASS_OUT_FLAGGED with a flag this app does not know - still let out (the backend has), reported`() {
        val v = passExitView(r("PASS_OUT_FLAGGED", PassExtra(flag = "SOMETHING_NEW")))
        assertEquals(PassTone.GREEN, v.tone)
        assertEquals("Let out, reported to the admin.", note(v))
    }

    // ------------------------------------------------ check rows

    @Test
    fun `PASS_OK inside - green, valid today, inside since when at which gate`() {
        val v = passCheckView(r("PASS_OK", PassExtra(inside = true, insideSince = "2026-12-09T08:05:00Z", entryGate = "Entry 1")))
        assertEquals(PassKind.PASS_OK, v.kind)
        assertEquals(PassTone.GREEN, v.tone)
        assertEquals("Pass — valid today", title(v))
        assertEquals(listOf("Inside since 09:05 at Entry 1", "Ada Obi", "Regular user", "Car", "Valid until 08 Mar 2027"), lines(v))
    }

    @Test
    fun `PASS_OK outside - green, valid today, outside`() {
        val v = passCheckView(r("PASS_OK", PassExtra(inside = false)))
        assertEquals(listOf("Outside", "Ada Obi", "Regular user", "Car", "Valid until 08 Mar 2027"), lines(v))
    }

    @Test
    fun `PASS_EXPIRED at check - red, pass expired, valid until`() {
        val v = passCheckView(r("PASS_EXPIRED", PassExtra(validUntil = "2026-12-08")))
        assertEquals(PassKind.CHECK_EXPIRED, v.kind)
        assertEquals(PassTone.RED, v.tone)
        assertEquals("Pass expired", title(v))
        assertEquals(listOf("Valid until 08 Dec 2026", "Ada Obi"), lines(v))
    }

    @Test
    fun `PASS_CANCELLED at check - red`() {
        val v = passCheckView(r("PASS_CANCELLED"))
        assertEquals(PassTone.RED, v.tone)
        assertEquals("Pass cancelled", title(v))
    }

    // ------------------------------------------------ booth row

    @Test
    fun `booth - PASS_OK, PASS_EXPIRED, PASS_CANCELLED are grey pass holder, no payment here`() {
        for (result in listOf("PASS_OK", "PASS_EXPIRED", "PASS_CANCELLED")) {
            val v = boothPassView(r(result))
            assertEquals(result, PassKind.BOOTH_PASS, v.kind)
            assertEquals(result, PassTone.GREY, v.tone)
            assertEquals("Pass holder — no payment here", title(v))
            assertEquals("Compare the plate: ABC 123", plate(v))
            assertEquals(listOf("Ada Obi"), lines(v))
        }
    }

    @Test
    fun `the booth never offers Take payment for a pass - the pass branch comes first and hides every payment control`() {
        // The old ticket mapping gives a pass answer no TakePayment either (it is a Problem).
        for (result in listOf("PASS_OK", "PASS_EXPIRED", "PASS_CANCELLED", "PASS_SOMETHING")) {
            assertFalse(result, boothViewOfCheck(r(result)) is BoothView.TakePayment)
        }
        val booth = File("src/main/java/ng/gsds/qrpark/BoothActivity.kt").readText()
        val check = Regex("""private fun check\(\)[\s\S]*?\n    }""").find(booth)?.value.orEmpty()
        assertTrue("the booth's check routes a pass before the ticket mapping",
            check.indexOf("if (isPassAnswer(reply)) return@check showPassHolder(boothPassView(reply))") in 1 until check.indexOf("boothViewOfCheck(reply)"))
        val holder = Regex("""private fun showPassHolder\(view: PassView\) \{[\s\S]*?\n    }""").find(booth)?.value.orEmpty()
        assertTrue(holder.contains("ticket = null"))
        assertTrue(holder.contains("resetActions()"))
        assertTrue(holder.contains("binding.takePaymentButton.visibility = View.GONE"))
        assertFalse("nothing in the pass branch shows a payment control", Regex("""(takePayment|methodRow|confirmCash|cardPanel)\w*\.visibility = View\.VISIBLE""").containsMatchIn(holder))
    }

    // ------------------------------------------------ never green without an answer

    @Test
    fun `entry - no connection, 5xx, refusal or an unknown result is grey, do not let in, never green`() {
        val cases = listOf(
            CheckReply.NoConnection to "Cannot verify — no connection",
            CheckReply.ServerError to "Cannot verify — do not let in",
            CheckReply.SignInAgain to "Cannot verify — do not let in",
            CheckReply.Refused("This account's location is not an entry gate") to "This account's location is not an entry gate",
            CheckReply.Result(result = "PASS_SOMETHING_NEW") to "Cannot verify — do not let in",
            CheckReply.Result(result = "VALID") to "Cannot verify — do not let in",
            CheckReply.Result(result = "") to "Cannot verify — do not let in",
        )
        for ((reply, expected) in cases) {
            val v = passEntryView(reply)
            assertEquals("$reply", PassTone.GREY, v.tone)
            assertEquals("$reply", PassKind.CANNOT_VERIFY, v.kind)
            assertEquals("$reply", expected, title(v))
            assertEquals("$reply", listOf("Do not let the vehicle in on this screen. Tap Record entry again when the connection is back."), lines(v))
        }
    }

    @Test
    fun `exit - no connection and 5xx stay with the ticket rule, grey, do not let out - an unknown pass result is grey too`() {
        for (reply in listOf(CheckReply.NoConnection, CheckReply.ServerError, CheckReply.Refused("x"))) {
            assertFalse("$reply is not a pass answer", isPassAnswer(reply))
            val v = exitView(reply)
            assertEquals(ExitTone.GREY, v.tone)
            assertTrue(v.lines.contains(DO_NOT_LET_OUT))
        }
        val unknown = passExitView(r("PASS_SOMETHING_NEW"))
        assertEquals(PassTone.GREY, unknown.tone)
        assertEquals("Cannot verify — do not let out", title(unknown))
        assertEquals(listOf("Do not let the vehicle out on this screen. Tap Validate again when the connection is back."), lines(unknown))
        assertEquals(PassTone.GREY, passExitView(CheckReply.NoConnection).tone)
    }

    @Test
    fun `green only for PASS_IN, PASS_OUT, PASS_OUT_FLAGGED and PASS_OK - every other answer on every screen is not green`() {
        val all = listOf("PASS_IN", "PASS_INSIDE", "PASS_EXPIRED", "PASS_CANCELLED", "NOT_A_PASS", "NOT_FOUND", "INVALID_QR", "PASS_OUT",
            "PASS_OUT_FLAGGED", "PASS_OK", "PASS_NEEDS_NEW_APP", "VALID", "ACTIVE", "X")
        for (result in all) {
            val reply = r(result, PassExtra(flag = "NO_OPEN_ENTRY"))
            assertEquals("entry $result", result == "PASS_IN", passEntryView(reply).tone == PassTone.GREEN)
            assertEquals("exit $result", result == "PASS_OUT" || result == "PASS_OUT_FLAGGED", passExitView(reply).tone == PassTone.GREEN)
            assertEquals("check $result", result == "PASS_OK", passCheckView(reply).tone == PassTone.GREEN)
            assertFalse("booth $result", boothPassView(reply).tone == PassTone.GREEN)
        }
    }

    @Test
    fun `which answers go to PassRules - PASS_ results and NOT_A_PASS - ticket answers stay with the ticket rules`() {
        for (p in listOf("PASS_IN", "PASS_OUT_FLAGGED", "PASS_OK", "PASS_NEEDS_NEW_APP", "NOT_A_PASS")) assertTrue(p, isPassAnswer(CheckReply.Result(result = p)))
        for (t in listOf("VALID", "ACTIVE", "ALREADY_USED", "EXPIRED", "PAYMENT_REQUIRED", "NOT_FOUND", "INVALID_QR", "")) assertFalse(t, isPassAnswer(CheckReply.Result(result = t)))
    }

    // ------------------------------------------------ the entry screen's flow

    @Test
    fun `the entry flow - one request at a time, no retry by itself, the field kept only after Cannot verify`() {
        val flow = PassEntryFlow()
        assertFalse("nothing scanned", flow.tapRecord(" "))
        assertTrue(flow.tapRecord("x".repeat(43)))
        assertFalse("a second tap while one is in flight", flow.tapRecord("x".repeat(43)))
        assertFalse(flow.tapCheck("x".repeat(43)))
        assertNull(flow.pendingRetry)
        val grey = flow.onReply(CheckReply.NoConnection)
        assertTrue(flow.keepsField(grey))
        assertTrue(flow.tapRecord("x".repeat(43)))
        val green = flow.onReply(r("PASS_IN"))
        assertFalse(flow.keepsField(green))
        assertNull(flow.pendingRetry)
    }

    // ------------------------------------------------ the five fields, dates and words

    @Test
    fun `only the five fields - the summary has no other, and no view line carries a phone, email or token`() {
        assertEquals(listOf("customerCategory", "holderName", "plate", "validUntil", "vehicleType"),
            PassSummary::class.java.declaredFields.map { it.name }.filter { !it.startsWith("$") }.sorted())
        val client = File("src/main/java/ng/gsds/qrpark/BackendClient.kt").readText()
        val passOf = Regex("""fun passOf\(json: JSONObject\)[\s\S]*?\n    }""").find(client)?.value.orEmpty()
        assertTrue(passOf.isNotEmpty())
        assertFalse(Regex("""phone|email|receipt|token|passId|"id"""", RegexOption.IGNORE_CASE).containsMatchIn(passOf))
    }

    @Test
    fun `dates and times are Lagos - the end date as given, the time in Lagos (UTC+1)`() {
        assertEquals("08 Mar 2027", passDay("2027-03-08"))
        assertNull(passDay("8 March"))
        assertNull(passDay(null))
        assertEquals("00:30", passClock("2026-12-08T23:30:00Z"))
        assertNull(passClock("yesterday"))
    }

    @Test
    fun `every word the pass screens use is in strings xml, and the pass rules hold no sentence of their own`() {
        val rules = File("src/main/java/ng/gsds/qrpark/PassRules.kt").readText()
            .replace(Regex("""/\*[\s\S]*?\*/"""), "").replace(Regex("""//.*"""), "")
        val literals = Regex(""""([^"\\]*)"""").findAll(rules).map { it.groupValues[1] }
            .filter { Regex("""[a-z] [a-z]""").containsMatchIn(it) }.toList()
        assertEquals("sentences in PassRules.kt instead of strings.xml", emptyList<String>(), literals)
        val used = Regex("""R\.string\.(\w+)""").findAll(rules).map { it.groupValues[1] }.toSet()
        assertTrue(used.size >= 30)
        for (name in used) assertTrue("strings.xml has $name", strings.containsKey(name))
        for (f in listOf("PassEntryActivity.kt", "PassScreen.kt")) {
            val src = File("src/main/java/ng/gsds/qrpark/$f").readText().replace(Regex("""/\*[\s\S]*?\*/"""), "").replace(Regex("""//.*"""), "")
            val words = Regex(""""([^"\\]*)"""").findAll(src).map { it.groupValues[1] }.filter { Regex("""[A-Za-z]{3,} [a-z]""").containsMatchIn(it) }.toList()
            assertEquals("$f has sentences of its own", emptyList<String>(), words)
        }
    }

    @Test
    fun `the pass entry screen - masked scan field, no sound, no torch, no log`() {
        val layout = File("src/main/res/layout/activity_pass_entry.xml").readText()
        val field = Regex("""<[\w.]+ScanTextField\b[^>]*android:id="@\+id/scanField"[\s\S]*?/>""").find(layout)?.value.orEmpty()
        assertTrue(field.contains("textPassword"))
        assertTrue(field.contains("android:importantForAutofill=\"no\""))
        for (f in listOf("PassEntryActivity.kt", "PassScreen.kt", "PassRules.kt")) {
            val src = File("src/main/java/ng/gsds/qrpark/$f").readText()
            assertFalse("$f: sound, vibration or torch",
                Regex("""ToneGenerator|MediaPlayer|SoundPool|Vibrator|VibrationEffect|setTorchMode|enableTorch|FLASH_MODE""").containsMatchIn(src))
        }
        assertTrue("the entry screen opens Pass entry", File("src/main/java/ng/gsds/qrpark/EntryActivity.kt").readText()
            .contains("binding.passButton.setOnClickListener { openPassEntry() }"))
    }

    @Test
    fun `the gates call the PASS-3 endpoints - exit, check and entry - and never the old ticket ones`() {
        val client = File("src/main/java/ng/gsds/qrpark/BackendClient.kt").readText()
        assertTrue(client.contains("""authed(session, "POST", "/scans/check""""))
        assertTrue(client.contains("""authed(session, "POST", "/scans/exit""""))
        assertTrue(client.contains("""authed(session, "POST", "/scans/entry""""))
        assertFalse(client.contains("/tickets/validate"))
        assertFalse(client.contains("/tickets/check"))
    }
}
