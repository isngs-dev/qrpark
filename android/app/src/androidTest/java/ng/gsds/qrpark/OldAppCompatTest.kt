package ng.gsds.qrpark

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.json.JSONObject

/**
 * TRANSFER-1, condition 5: an app already installed (built before TRANSFER-1,
 * the Moniepoint b32 APK included) reads the server's new answers. Run on a
 * device, against the app's own parser (BackendClient), because org.json and
 * Handler are stubs in JVM unit tests.
 *
 * First run against the parser exactly as committed (bc01b9e), before any
 * TRANSFER-1 change to the app; kept afterwards so the parser stays
 * compatible.
 */
@RunWith(AndroidJUnit4::class)
class OldAppCompatTest {

    private fun ticketJson(state: String, paymentMethod: String?) = JSONObject()
        .put("id", "6f1c2a8e-0000-4000-8000-000000000001")
        .put("ticketNumber", "K7MP-3QZ9")
        .put("categoryName", "Car")
        .put("feeKobo", 50_000)
        .put("issuedAt", "2026-12-09T08:00:00.000Z")
        .put("validUntil", "2026-12-09T23:00:00.000Z")
        .put("state", state)
        .put("paymentStatus", if (state == "UNPAID") "UNPAID" else "PAID")
        .put("validationStatus", "NOT_VALIDATED")
        .put("paidAt", if (paymentMethod == null) JSONObject.NULL else "2026-12-09T09:15:00.000Z")
        .put("paymentMethod", paymentMethod ?: JSONObject.NULL)

    /** The app's private check-reply parser, called as the app calls it. */
    private fun parseCheck(status: Int, body: String): CheckReply {
        val m = BackendClient::class.java.getDeclaredMethod("checkReplyOf", BackendClient.Reply::class.java)
        m.isAccessible = true
        return m.invoke(BackendClient, BackendClient.Reply(status, body)) as CheckReply
    }

    @Test
    fun ticketCheckWithPaymentMethodTransferParsesAndShowsPaid() {
        val body = JSONObject().put("result", "ACTIVE").put("scannedAt", "2026-12-09T09:20:00.000Z")
            .put("ticket", ticketJson("PAID", "TRANSFER")).toString()
        val reply = parseCheck(200, body)
        assertTrue("parsed as a result", reply is CheckReply.Result)
        reply as CheckReply.Result
        assertEquals("ACTIVE", reply.result)
        assertNotNull("ticket parsed", reply.ticket)
        assertEquals("TRANSFER", reply.ticket!!.paymentMethod)
        assertEquals("PAID", reply.ticket!!.state)
        val view = boothViewOfCheck(reply)
        assertTrue("the booth shows Paid", view is BoothView.Paid)
        // The old app (bc01b9e) showed "Paid (transfer, <time>)"; TRANSFER-1 shows "Paid by transfer (<time>)".
        // Either way it is Paid, on the backend's state.
        assertTrue((view as BoothView.Paid).line, view.line.startsWith("Paid"))
        assertEquals(paidBy("TRANSFER"), view.line.substringBefore(" ("))
    }

    @Test
    fun ticketCheckWithPaymentMethodOnlineParses() {
        // ONLINE is a payment's method before Monnify confirms it; a ticket
        // summary never carries it, but an old app must not break if it did.
        for ((state, result) in listOf("PAID" to "ACTIVE", "UNPAID" to "PAYMENT_REQUIRED")) {
            val body = JSONObject().put("result", result).put("ticket", ticketJson(state, "ONLINE")).toString()
            val reply = parseCheck(200, body)
            assertTrue("$state parsed", reply is CheckReply.Result)
            assertEquals("ONLINE", (reply as CheckReply.Result).ticket!!.paymentMethod)
        }
    }

    @Test
    fun exitValidateAnswersParseWithTheNewMethods() {
        for (method in listOf("TRANSFER", "ONLINE", "CARD", "CASH")) {
            val body = JSONObject().put("result", "VALID").put("ticket", ticketJson("PAID", method)).toString()
            val reply = parseCheck(200, body) as CheckReply.Result
            assertEquals(method, "VALID", reply.result)
            assertEquals(method, method, reply.ticket!!.paymentMethod)
        }
    }

    @Test
    fun paymentViewWithMethodOnlineOrTransferKeepsItsTicket() {
        // The payment view (start, poll, cancel) carries "method"; the app
        // reads only status, id, authorizationUrl and the ticket.
        for (method in listOf("ONLINE", "TRANSFER")) {
            val view = JSONObject().put("id", "p1").put("method", method).put("provider", "MONNIFY")
                .put("status", if (method == "ONLINE") "PENDING" else "SUCCESS")
                .put("attentionReason", JSONObject.NULL)
                .put("ticket", ticketJson(if (method == "ONLINE") "UNPAID" else "PAID", if (method == "ONLINE") null else method))
            val ticket = BackendClient.summaryOf(view.getJSONObject("ticket"))
            assertNotNull(method, ticket)
        }
    }
}
