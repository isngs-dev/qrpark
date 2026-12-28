package ng.gsds.qrpark

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * TERM-1 step 4: "Card on terminal" at the booth (TerminalRules.kt). The
 * customer pays in Paystack's app on the terminal; this app learns the result
 * from OUR backend only, however often it goes behind that app or is closed.
 */
class TerminalRulesTest {

    private fun ticket(state: String, method: String? = null) = BoothTicket(
        id = "6f1c2a90-6b1e-4c5d-9a7e-0b2c4d6e8f10", ticketNumber = "K7MP-3QZ9", categoryName = "Car",
        feeKobo = 50_000, issuedAt = "2026-12-23T13:05:00Z", state = state, paymentMethod = method,
        paidAt = if (state == "PAID") "2026-12-23T13:20:00Z" else null,
    )

    private fun info(sent: Boolean = true, delivered: Boolean = true, cancelIn: Int = 41, resendIn: Int = 0) =
        TerminalInfo(name = "Garki booth 1", sent = sent, delivered = delivered, cancelInSeconds = cancelIn, resendInSeconds = resendIn)

    private fun poll(status: String, t: BoothTicket? = ticket("UNPAID"), i: TerminalInfo = info()) =
        PollReply.Ok(status, t, "PAYSTACK_TERMINAL", i)

    private fun waiting(i: TerminalInfo) = (paymentView(poll("PENDING", i = i), 0) as CardView.OnTerminal).waiting

    // ------------------------------------------------ the button

    @Test
    fun `B1 the button is there only when the server offers it, and carries TEST or LIVE`() {
        assertEquals("Card on terminal · TEST", terminalButton(TerminalOffer(offered = true, mode = "test")))
        assertEquals("Card on terminal · LIVE", terminalButton(TerminalOffer(offered = true, mode = "live")))
        assertEquals("Card on terminal", terminalButton(TerminalOffer(offered = true, mode = null)))
        assertNull(terminalButton(TerminalOffer(offered = false, mode = "live")))
        assertNull("an older server, or no answer", terminalButton(null))
    }

    // ------------------------------------------------ Paid

    @Test
    fun `B2 Paid only on SUCCESS with the ticket PAID - never on delivered, no connection, or an unknown word`() {
        assertEquals(CardView.Paid(ticket("PAID", "TERMINAL")), paymentView(poll("SUCCESS", ticket("PAID", "TERMINAL")), 0))
        for (r in listOf(
            poll("PENDING", ticket("PAID")), poll("SUCCESS", ticket("UNPAID")), poll("SUCCESS", null), poll("success", ticket("PAID")),
            poll("APPROVED", ticket("PAID")), poll("", null), poll("DUPLICATE", ticket("PAID")), poll("ABANDONED", ticket("PAID")),
            PollReply.NoConnection, PollReply.ServerError, PollReply.NotFound, PollReply.SignInAgain,
        )) assertFalse(r.toString(), paymentView(r, 600_000) is CardView.Paid)
        assertEquals("Paid on terminal (23 Dec 2026 14:20)", BoothView.Paid(ticket("PAID", "TERMINAL")).line)
    }

    // ------------------------------------------------ the waiting screen

    @Test
    fun `B3 the waiting screen names the terminal and the amount, and says when it is paid and when not`() {
        val w = waiting(info())
        assertEquals("Waiting for the payment on the terminal…", w.title)
        assertEquals(
            "Sent to terminal Garki booth 1. Ask the customer to pay ₦500.00 on the Paystack screen. " +
                "If that screen is not showing, open the Paystack app on the terminal. Then come back here.\n" +
                "Not paid until this screen says Paid.",
            w.body,
        )
        assertEquals("If the terminal says approved, wait; do not take cash.", TERMINAL_WAIT_WARNING)
        assertFalse(w.sendAgainOffered || w.cancelOffered)
        assertTrue(keepsPolling(CardView.OnTerminal(w)))
    }

    @Test
    fun `B4 not received - said after 10 seconds, with Send again`() {
        val early = waiting(info(delivered = false, resendIn = 4))
        assertEquals("Waiting for the payment on the terminal…", early.title)
        assertFalse(early.sendAgainOffered)
        val late = waiting(info(delivered = false, resendIn = 0))
        assertEquals("The terminal has not received it.", late.title)
        assertTrue(late.sendAgainOffered)
        assertFalse(late.cancelOffered)
    }

    @Test
    fun `B5 after 60 seconds of the SERVER's count - not confirmed yet, Cancel, and Send again even if it was received`() {
        // This device's own count says nothing: a restart loses it.
        assertFalse((paymentView(poll("PENDING", i = info(cancelIn = 1)), waitedMs = 600_000) as CardView.OnTerminal).waiting.cancelOffered)
        val w = (paymentView(poll("PENDING", i = info(cancelIn = 0)), waitedMs = 0) as CardView.OnTerminal).waiting
        assertEquals("Not confirmed yet — still checking", w.title)
        assertTrue(w.cancelOffered)
        assertTrue(w.sendAgainOffered)
        assertFalse("just sent again", waiting(info(cancelIn = 0, resendIn = 7)).sendAgainOffered)
    }

    @Test
    fun `B6 a payment that never reached the terminal is said so, and is never sent again`() {
        val w = waiting(info(sent = false, delivered = false, cancelIn = 0))
        assertEquals("Not sent to the terminal yet.", w.title)
        assertFalse(w.body, w.body.contains("Ask the customer to pay"))
        assertFalse(w.sendAgainOffered)
        assertTrue(w.cancelOffered)
    }

    @Test
    fun `B7 how it ends - a new choice, but none for a duplicate`() {
        assertEquals(CardView.Ended(TERMINAL_FAILED), paymentView(poll("FAILED"), 0))
        assertEquals(CardView.Ended(TERMINAL_ABANDONED), paymentView(poll("ABANDONED"), 0))
        assertEquals(CardView.Ended(TERMINAL_DUPLICATE, again = false), paymentView(poll("DUPLICATE", ticket("PAID", "CASH")), 0))
        assertTrue(TERMINAL_ABANDONED.contains("do not take cash"))
        assertTrue(TERMINAL_DUPLICATE.contains("already paid") && TERMINAL_DUPLICATE.contains("Tell the administrator"))
        // Pay online keeps its own texts and its own count.
        assertEquals(CardView.Ended(CARD_ABANDONED), paymentView(PollReply.Ok("ABANDONED", null, "PAYSTACK"), 0))
        assertEquals(CardView.Waiting(true, true), paymentView(PollReply.Ok("PENDING", null, "PAYSTACK"), 60_000))
    }

    // ------------------------------------------------ start

    @Test
    fun `B8 no answer to the start - it may be on the terminal, so no cash, and the same tap again starts no second payment`() {
        assertTrue(TERMINAL_START_NO_CONNECTION.contains("may be on the terminal"))
        assertTrue(TERMINAL_START_NO_CONNECTION.contains("do not take cash"))
        assertTrue(TERMINAL_START_NO_CONNECTION.contains("no second payment"))
        // The key: kept with no answer, new after an answer that ended the attempt.
        assertEquals(PayOutcome.NoConnection, classifyPay(null, false))
        assertEquals(PayOutcome.Done, classifyPay(503, namesPayment = true))
        // 502 and 503 of this route say themselves that nothing was sent: the server's own words are shown, and nothing is followed.
        for (code in listOf(502, 503)) assertEquals(PayReply.Refused(code, "Nothing was sent", null), terminalStartReply(code, "Nothing was sent", null))
        assertEquals(PayReply.Refused(409, "busy", "p1"), terminalStartReply(409, "busy", "p1"))
        assertEquals(PayReply.ServerError, terminalStartReply(500, "x", null))
        assertEquals(PayReply.SignInAgain, terminalStartReply(401, "x", null))
        assertEquals(PayReply.NoConnection, terminalStartReply(null, "", null))
    }

    // ------------------------------------------------ Send again

    @Test
    fun `B9 Send again - the same payment, an answer that it ended is shown as any other, a refusal only as words`() {
        assertEquals(TERMINAL_SENT_AGAIN, resendMessage(ResendReply.Ok(poll("PENDING"))))
        assertTrue(TERMINAL_SENT_AGAIN.contains("same payment"))
        assertNull("the poll view says it", resendMessage(ResendReply.Ok(poll("SUCCESS", ticket("PAID", "TERMINAL")))))
        assertEquals("It was sent less than 10 seconds ago.", resendMessage(ResendReply.Refused("It was sent less than 10 seconds ago.")))
        assertTrue(resendMessage(ResendReply.NoConnection)!!.contains("still checking"))
        assertTrue(resendMessage(ResendReply.ServerError)!!.contains("still checking"))
    }

    // ------------------------------------------------ Cancel

    @Test
    fun `B10 Cancel - busy changes nothing, no answer asks with the terminal's own warning, forced says it is still checked`() {
        val busy = "The card terminal is still busy. Cancel it on the terminal first, then cancel here."
        assertEquals(CancelView.StillWaiting(busy), cancelView(CancelReply.Refused(busy), onTerminal = true))
        assertEquals(CancelView.ConfirmForce(TERMINAL_CANNOT_CONFIRM), cancelView(CancelReply.CannotConfirm, onTerminal = true))
        assertTrue(TERMINAL_CANNOT_CONFIRM.contains("cannot be confirmed"))
        assertTrue(TERMINAL_CANNOT_CONFIRM.contains("only if the terminal shows no approved payment"))
        assertTrue(TERMINAL_CANNOT_CONFIRM.contains("recorded with your name"))
        assertEquals(CancelView.Ended(TERMINAL_CANCELLED), cancelView(CancelReply.Ok("CANCELLED", false, "ABANDONED", null), onTerminal = true))
        assertEquals(CancelView.Ended(TERMINAL_CANCELLED_FORCED), cancelView(CancelReply.Ok("CANCELLED", true, "ABANDONED", null), onTerminal = true))
        assertTrue(TERMINAL_CANCELLED_FORCED.contains("still checked for 24 hours"))
        assertEquals(CancelView.Paid(ticket("PAID", "TERMINAL")), cancelView(CancelReply.Ok("ALREADY_PAID", false, "SUCCESS", ticket("PAID", "TERMINAL")), onTerminal = true))
        assertEquals(CancelView.Ended(TERMINAL_ABANDONED), cancelView(CancelReply.Ok("ALREADY_ENDED", false, "ABANDONED", null), onTerminal = true))
        assertEquals(CancelView.Ended(TERMINAL_FAILED), cancelView(CancelReply.Ok("FAILED", false, "FAILED", null), onTerminal = true))
        assertFalse(cancelView(CancelReply.NoConnection, onTerminal = true) is CancelView.Ended)
        // Pay online keeps its texts, also when the terminal button found it open: the server's answer says which kind it is.
        assertTrue(code("BoothActivity.kt").contains("onTerminal = reply.terminal != null"))
        assertEquals(CancelView.ConfirmForce(CANNOT_CONFIRM_WARNING), cancelView(CancelReply.CannotConfirm))
    }

    // ------------------------------------------------ back from behind Paystack's app, or restarted

    private fun current(status: String, t: BoothTicket?) = CurrentPayment("p1", status, t, info())

    @Test
    fun `B11 after a restart an open payment is followed, whatever was seen before`() {
        assertEquals(Resume.Follow("p1"), resumeOf(current("PENDING", ticket("UNPAID")), seen = null))
        assertEquals(Resume.Follow("p1"), resumeOf(current("PENDING", null), seen = "p1"))
    }

    @Test
    fun `B12 after a restart a payment that ended is shown once - Paid, or not paid with a new choice`() {
        val paid = ticket("PAID", "TERMINAL")
        assertEquals(Resume.Paid(paid), resumeOf(current("SUCCESS", paid), null))
        assertEquals(Resume.Ended(ticket("UNPAID"), TERMINAL_ABANDONED), resumeOf(current("ABANDONED", ticket("UNPAID")), null))
        assertEquals(Resume.Ended(ticket("UNPAID"), TERMINAL_FAILED), resumeOf(current("FAILED", ticket("UNPAID")), null))
        assertEquals(Resume.Ended(ticket("PAID", "CASH"), TERMINAL_DUPLICATE, again = false), resumeOf(current("DUPLICATE", ticket("PAID", "CASH")), null))
        assertEquals("already seen on this screen", Resume.Nothing, resumeOf(current("SUCCESS", paid), seen = "p1"))
    }

    @Test
    fun `B13 nothing is shown for what is settled another way, is over, or is not clear`() {
        for (c in listOf(
            null, current("ABANDONED", ticket("PAID", "CASH")), current("SUCCESS", ticket("VALIDATED")), current("ABANDONED", ticket("EXPIRED")),
            current("SUCCESS", ticket("UNPAID")), current("SUCCESS", null), current("NEW_WORD", ticket("PAID")),
        )) assertEquals(c.toString(), Resume.Nothing, resumeOf(c, null))
    }

    @Test
    fun `B14 coming back asks at once and never twice at the same time`() {
        val gate = PollGate()
        assertTrue(gate.begin())
        assertFalse("one is on its way", gate.begin())
        gate.answered()
        assertTrue(gate.begin())
        val booth = code("BoothActivity.kt")
        val resume = Regex("""override fun onResume\(\)[\s\S]*?\n    \}""").find(booth)!!.value
        assertTrue(resume, resume.contains("if (cardPaymentId != null) startPolling()"))
        assertTrue(booth.contains("if (!gate.begin()) return"))
        assertFalse("pausing never stops or ends a payment", Regex("""override fun onPause\(\)[\s\S]*?\n    \}""").find(booth)!!.value.contains("olling"))
    }

    @Test
    fun `B15 an ended session on return asks for sign-in, for the poll, Send again and Cancel, the start screen then asks for the open payment`() {
        val booth = code("BoothActivity.kt")
        for (r in listOf("PollReply.SignInAgain", "CancelReply.SignInAgain", "ResendReply.SignInAgain", "OptionsReply.SignInAgain")) {
            assertTrue(r, Regex(Regex.escape(r) + """\)? *(->|\)|return).{0,60}openSignIn\(ended = true\)""").containsMatchIn(booth))
        }
        val create = Regex("""override fun onCreate[\s\S]*?\n    \}""").find(booth)!!.value
        assertTrue(create.contains("askOptions(resume = true)"))
    }

    // ------------------------------------------------ what the app never does

    @Test
    fun `B16 no card data - it sends no amount or terminal to our server, and only PaystackApp opens another app`() {
        val files = listOf("BoothActivity.kt", "TerminalRules.kt", "BackendClient.kt").associateWith(::code)
        val forbidden = Regex("""startActivityForResult|onActivityResult|getLaunchIntentForPackage|sendBroadcast|registerReceiver|bindService|(?i:\bpan\b|\bcvv\b|\bpin\b|cardNumber|IsoDep|NfcAdapter)""")
        for ((name, src) in files) assertFalse(name, forbidden.containsMatchIn(src))
        val client = files.getValue("BackendClient.kt")
        assertEquals("two fields go out with a payment", 1, Regex("""put\("ticketId", attempt\.ticketId\)\.put\("idempotencyKey", attempt\.key\)""").findAll(client).count())
        assertFalse(Regex("""put\("(amount\w*|terminal\w*|mode|offline\w*)"""").containsMatchIn(client))
        assertEquals("and one word when this app opens Paystack's", listOf("\"via\", \"app\""), Regex("""body\.put\(([^)]*)\)""").findAll(client).map { it.groupValues[1] }.toList())
        assertFalse("Paystack's request code is never read", Regex("""request_?code|gatewayReference""", RegexOption.IGNORE_CASE).containsMatchIn(client))
    }

    @Test
    fun `B17 nothing new is stored on the device - the server is the memory`() {
        assertEquals(12, SecureStore.Slot.values().size)
        val rules = code("TerminalRules.kt")
        assertFalse(Regex("""^import android""", RegexOption.MULTILINE).containsMatchIn(rules))
        assertFalse(code("BoothActivity.kt").contains("onSaveInstanceState"))
    }

    // ------------------------------------------------ TERM-2: Paystack's app on this device

    private val request = OpenRequest(50_000, "4634337895939")
    private fun here(cancelIn: Int = 41, resendIn: Int = 0, open: OpenRequest? = request, delivered: Boolean = false) =
        TerminalInfo("Garki booth 1", sent = true, delivered = delivered, cancelInSeconds = cancelIn, resendInSeconds = resendIn, open = open)
    private fun waitingAfter(back: Back?, i: TerminalInfo = here()) =
        (paymentView(poll("PENDING", i = i), 0, back, opensHere = true) as CardView.OnTerminal).waiting

    @Test
    fun `P1 Paystack's app gets exactly the server's amount and reference, and nothing else`() {
        assertEquals(request, openRequestOf(50_000, "4634337895939"))
        assertEquals(request, openRequestOf(50_000L, "4634337895939"))
        assertEquals("""{"amount":50000,"offlineReference":"4634337895939"}""", transactionJson(request))
        val client = code("BackendClient.kt")
        assertTrue("the payment's own two fields, as they came", client.contains("""openRequestOf(payment.opt("amountKobo"), json.optStringOrNull("offlineReference"))"""))
        // Nobody else makes a request, and nobody changes one.
        val made = sources().associate { it.name to Regex("""OpenRequest\((?!amountKobo|val )[^)]|\.copy\(""").findAll(strip(it.readText())).count() }.filterValues { it > 0 }
        assertEquals(mapOf("TerminalRules.kt" to 1), made)
    }

    @Test
    fun `P2 no amount or no reference, or an odd one, opens nothing`() {
        for (amount in listOf(null, 0, -1, 50_000.0, "50000", 0L, Int.MAX_VALUE + 1L, true)) assertNull("$amount", openRequestOf(amount, "4634337895939"))
        for (ref in listOf(null, "", " ", "12 34", "a\"b", "a\\b", "x\n", "1".repeat(101))) assertNull("$ref", openRequestOf(50_000, ref))
        assertNull(toOpen("PENDING", here(open = null), starting = true))
        assertNull(toOpen("PENDING", null, starting = false))
    }

    @Test
    fun `P3 it starts by opening only when the server can and Paystack's app is here - else the server pushes, as before`() {
        val offer = TerminalOffer(offered = true, mode = "test", canOpen = true)
        assertTrue(startsByOpening(offer, paystackHere = true))
        assertFalse("not installed", startsByOpening(offer, paystackHere = false))
        assertFalse("an older server", startsByOpening(TerminalOffer(true, "test"), paystackHere = true))
        assertFalse(startsByOpening(null, paystackHere = true))
        val booth = code("BoothActivity.kt")
        assertTrue(booth.contains("BackendClient.startTerminal(session, attempt, opening)"))
        assertTrue(booth.contains("if (opening) openPaystack(toOpen(reply.status, reply.terminal, starting = true))"))
        assertTrue(code("BackendClient.kt").contains("""if (opening) body.put("via", "app")"""))
    }

    @Test
    fun `P4 only an open payment is opened - never one that ended, nor at the start one the terminal already has`() {
        assertEquals(request, toOpen("PENDING", here(), starting = true))
        for (s in listOf("SUCCESS", "ABANDONED", "FAILED", "DUPLICATE", "", "pending")) assertNull(s, toOpen(s, here(), starting = false))
        assertNull(toOpen("PENDING", here(delivered = true), starting = true))
        assertEquals("a tap on Open Paystack again", request, toOpen("PENDING", here(delivered = true), starting = false))
    }

    @Test
    fun `P5 code 14 is an answer, NOT proof - with the server PENDING the screen waits, whatever came back`() {
        assertEquals(Back.ANSWERED, backOf(14))
        for (c in listOf(0, -1, 1, 12, 13, 15, 200)) assertEquals("$c", Back.CLOSED, backOf(c))
        for (b in Back.values().toList() + null) for (ticketState in listOf("UNPAID", "PAID")) {
            val v = paymentView(poll("PENDING", ticket(ticketState), here()), 0, b, opensHere = true)
            assertTrue("$b", v is CardView.OnTerminal && v.waiting.body.contains("Not paid until this screen says Paid."))
        }
        // And the other way round: the server's SUCCESS is Paid, however Paystack's app closed.
        for (b in Back.values()) assertTrue(paymentView(poll("SUCCESS", ticket("PAID", "TERMINAL"), here()), 0, b, true) is CardView.Paid)
    }

    @Test
    fun `P6 it answered and the server still waits - checking, no cash, and not opened again before it is late`() {
        val w = waitingAfter(Back.ANSWERED)
        assertEquals("Checking with Paystack…", w.title)
        assertFalse(w.openAgainOffered || w.sendAgainOffered || w.cancelOffered)
        val late = waitingAfter(Back.ANSWERED, here(cancelIn = 0))
        assertEquals("Not confirmed yet — still checking", late.title)
        assertTrue(late.openAgainOffered && late.sendAgainOffered && late.cancelOffered)
        assertEquals("If the terminal says approved, wait; do not take cash.", TERMINAL_WAIT_WARNING)
    }

    @Test
    fun `P7 it did not open, or closed without an answer - said so, with both ways on, the push after the server's 10 seconds`() {
        for ((b, title) in listOf(Back.NOT_OPENED to "Paystack's app did not open.", Back.CLOSED to "Paystack's app closed without an answer.")) {
            val soon = waitingAfter(b, here(resendIn = 6))
            assertEquals(title, soon.title)
            assertTrue(soon.openAgainOffered)
            assertFalse(soon.sendAgainOffered)
            val w = waitingAfter(b)
            assertTrue(w.openAgainOffered && w.sendAgainOffered && w.opensHere)
            assertFalse(w.cancelOffered)
            assertTrue(w.body.contains("the same payment, not a second one"))
        }
    }

    @Test
    fun `P8 opened and nothing heard, or this app was restarted - waiting, with Open Paystack again`() {
        val w = waitingAfter(null)
        assertEquals("Waiting for the payment on the terminal…", w.title)
        assertTrue(w.body, w.body.contains("Ask the customer to pay ₦500.00 in Paystack's app."))
        assertTrue(w.openAgainOffered)
        assertFalse(w.sendAgainOffered)
        // Nothing to open it with any more (the payment window is over), pushed after all, or no Paystack app here: the push's own screen.
        for (v in listOf(waitingAfter(null, here(open = null)), waitingAfter(Back.PUSHED),
            (paymentView(poll("PENDING", i = here()), 0, null, opensHere = false) as CardView.OnTerminal).waiting)) {
            assertEquals("The terminal has not received it.", v.title)
            assertTrue(v.sendAgainOffered)
            assertFalse(v.openAgainOffered || v.opensHere)
        }
        assertEquals(TERMINAL_SENT_NOW, resendMessage(ResendReply.Ok(poll("PENDING")), opensHere = true))
    }

    @Test
    fun `P9 opened on a tap only - coming back, polling, asking and restarting open nothing`() {
        val booth = code("BoothActivity.kt")
        fun body(name: String) = Regex("""fun $name\([\s\S]*?\n    \}""").find(booth)!!.value
        for (name in listOf("onCreate", "onResume", "askPaystack", "pollOnce", "resume", "follow", "show", "sendAgain", "askOptions")) {
            val opens = Regex("""openPaystack(Again)?\(|PaystackApp\.open|paystack\.launch""").findAll(body(name).replace("setOnClickListener { openPaystackAgain() }", "")).count()
            assertEquals(name, 0, opens)
        }
        assertEquals("one place launches it", 1, Regex("""PaystackApp\.open\(""").findAll(booth).count())
        assertEquals("the start's tap and Open Paystack again", 2, Regex("""(?<!fun )openPaystack\(""").findAll(booth).count())
        assertEquals("only its button", 1, Regex("""(?<!fun )openPaystackAgain\(""").findAll(booth).count())
        assertTrue("not from behind another screen", body("openPaystack").contains("isAtLeast(Lifecycle.State.RESUMED)) return"))
        assertTrue("the server is asked first", body("openPaystackAgain").indexOf("BackendClient.checkTerminal(") in 0 until body("openPaystackAgain").indexOf("openPaystack(toOpen("))
    }

    @Test
    fun `P10 coming back asks the server to ask Paystack, and so does a restart with an open payment`() {
        val booth = code("BoothActivity.kt")
        val onResume = Regex("""override fun onResume\(\)[\s\S]*?\n    \}""").find(booth)!!.value
        assertTrue(onResume.contains("askPaystack()"))
        val resume = Regex("""private fun resume\([\s\S]*?\n    \}""").find(booth)!!.value
        assertTrue(resume.contains("askPaystack()"))
        val ask = Regex("""private fun askPaystack\([\s\S]*?\n    \}""").find(booth)!!.value
        assertTrue(ask, ask.contains("if (!onTerminal) return") && ask.contains("BackendClient.checkTerminal(session, id)"))
        assertTrue("an answer about another payment is dropped", ask.contains("cardPaymentId != id"))
    }

    @Test
    fun `P11 one file knows Paystack's app - its result's contents are never read, and its other operations are not used`() {
        val knows = sources().filter { strip(it.readText()).contains("com.paystack") }.map { it.name }
        assertEquals(listOf("PaystackApp.kt"), knows)
        val app = code("PaystackApp.kt")
        assertEquals(setOf("\"com.paystack.pos\"", "\"com.paystack.pos.TRANSACT\""), Regex("\"com[^\"]*\"").findAll(app).map { it.value }.toSet())
        assertEquals(listOf("EXTRA_TRANSACT, transactionJson(input"), Regex("""putExtra\(([^)]*)\)""").findAll(app).map { it.groupValues[1] }.toList())
        assertTrue(app.contains("override fun parseResult(resultCode: Int, intent: Intent?): Back = backOf(resultCode)"))
        assertFalse(Regex("""get\w*Extra|\.extras|\.data\b|PARAMETERS|SETTINGS|JSONObject""").containsMatchIn(app))
        // The reference: in memory, from the answer to the opening. Never stored, never shown.
        val holds = sources().filter { strip(it.readText()).contains("offlineReference") }.map { it.name }.toSet()
        assertEquals(setOf("TerminalRules.kt", "BackendClient.kt"), holds)
        assertFalse(code("SecureStore.kt").contains("OpenRequest"))
        for (b in Back.values().toList() + null) for (i in listOf(here(), here(cancelIn = 0))) assertFalse(waitingAfter(b, i).toString().contains("4634337895939"))
    }

    @Test
    fun `P12 the manifest - one queries entry for Paystack's app, no new permission, the booth stays closed to other apps`() {
        val m = File("src/main/AndroidManifest.xml").readText().replace(Regex("<!--[\\s\\S]*?-->"), "")
        assertEquals(listOf("com.paystack.pos"), Regex("""<package android:name="([^"]*)"""").findAll(Regex("""<queries>[\s\S]*?</queries>""").find(m)!!.value).map { it.groupValues[1] }.toList())
        assertEquals(listOf("android.permission.INTERNET", "android.permission.CAMERA"), Regex("""<uses-permission android:name="([^"]*)"""").findAll(m).map { it.groupValues[1] }.toList())
        assertTrue(Regex("""android:name="\.BoothActivity" android:exported="false"""").containsMatchIn(m))
    }

    @Test
    fun `P13 the fake Paystack app is no part of this build - a Gradle build of its own, emulator only, no way to private-apks`() {
        for (f in listOf("../settings.gradle.kts", "../build.gradle.kts", "build.gradle.kts")) assertFalse(f, Regex("fake", RegexOption.IGNORE_CASE).containsMatchIn(File(f).readText()))
        val fake = File("../fake-paystack")
        assertTrue(File(fake, "settings.gradle.kts").isFile)
        assertFalse(Regex("""includeBuild|apkDir|private-apks|qrpark\.release|Copy""").containsMatchIn(File(fake, "build.gradle.kts").readText() + File(fake, "settings.gradle.kts").readText()))
        assertTrue(File(fake, "src/main/java/ng/gsds/fakepaystack/FakeActivity.kt").readText().contains("""if (Build.HARDWARE !in setOf("ranchu", "goldfish")) return finish()"""))
    }

    private fun sources() = File("src").walkTopDown().filter { it.extension == "kt" && !Regex("""src[/\\](test|androidTest)""").containsMatchIn(it.path) }.toList()
    private fun strip(src: String) = src.replace(Regex("""/\*[\s\S]*?\*/"""), "").replace(Regex("""(?m)//.*$"""), "")

    private fun code(name: String) = File("src/main/java/ng/gsds/qrpark/$name").readText()
        .replace(Regex("""/\*[\s\S]*?\*/"""), "").replace(Regex("""(?m)//.*$"""), "")
}
