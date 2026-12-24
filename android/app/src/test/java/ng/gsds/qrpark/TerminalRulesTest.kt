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
    fun `B16 no card data, no other app - it opens no payment app, reads no result, and sends no amount or terminal`() {
        val files = listOf("BoothActivity.kt", "TerminalRules.kt", "BackendClient.kt").associateWith(::code)
        val forbidden = Regex("""startActivityForResult|registerForActivityResult|onActivityResult|getLaunchIntentForPackage|sendBroadcast|registerReceiver|bindService|(?i:\bpan\b|\bcvv\b|\bpin\b|cardNumber|IsoDep|NfcAdapter)""")
        for ((name, src) in files) assertFalse(name, forbidden.containsMatchIn(src))
        val client = files.getValue("BackendClient.kt")
        assertEquals("two fields go out with a payment", 1, Regex("""put\("ticketId", attempt\.ticketId\)\.put\("idempotencyKey", attempt\.key\)""").findAll(client).count())
        assertFalse(Regex("""put\("(amount\w*|terminal\w*|mode)"""").containsMatchIn(client))
        assertEquals("Paystack's own codes are never read", false, Regex("""offline|request_?code|gatewayReference""", RegexOption.IGNORE_CASE).containsMatchIn(client))
    }

    @Test
    fun `B17 nothing new is stored on the device - the server is the memory`() {
        assertEquals(12, SecureStore.Slot.values().size)
        val rules = code("TerminalRules.kt")
        assertFalse(Regex("""^import android""", RegexOption.MULTILINE).containsMatchIn(rules))
        assertFalse(code("BoothActivity.kt").contains("onSaveInstanceState"))
    }

    private fun code(name: String) = File("src/main/java/ng/gsds/qrpark/$name").readText()
        .replace(Regex("""/\*[\s\S]*?\*/"""), "").replace(Regex("""(?m)//.*$"""), "")
}
