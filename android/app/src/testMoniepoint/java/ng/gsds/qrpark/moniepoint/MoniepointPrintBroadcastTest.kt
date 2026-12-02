package ng.gsds.qrpark.moniepoint

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * MONI-1: the print payload and the send's rules (MoniepointPrintBroadcast,
 * the one class that builds and sends). The wire format is PaaP SDK 1.0.13's
 * only (known issue T32).
 */
class MoniepointPrintBroadcastTest {

    /** The first eight bytes of any PNG, then 0xFB 0xFF: Base64 with '/' and '=' padding in it. */
    private val sample = byteArrayOf(0x89.toByte(), 'P'.code.toByte(), 'N'.code.toByte(), 'G'.code.toByte(), 0x0d, 0x0a, 0x1a, 0x0a, 0xfb.toByte(), 0xff.toByte())

    @Test fun `fixture - one IMAGE item, byte for byte what PaaP SDK 1_0_13's Gson writes for these bytes`() {
        // Recorded from the SDK's own ReceiptItem(ReceiptItemType.IMAGE, value = b64) serialised by
        // a default Gson, as its PrinterServiceImpl.print does (.evidence/MONI-1.txt, section 1).
        // A plain string with "\\u003d": the six characters backslash-u-0-0-3-d, as Gson writes them.
        val fixture = "[{\"type\":\"IMAGE\",\"value\":\"iVBORw0KGgr7/w\\u003d\\u003d\",\"items\":[]}]"
        assertEquals("the length of the recorded Gson output", 66, fixture.length)
        assertEquals(fixture, MoniepointPrintBroadcast.payload(sample))
    }

    @Test fun `the payload is exactly one item, of type IMAGE, with no text item and no key`() {
        val json = MoniepointPrintBroadcast.payload(sample)
        assertEquals("one item", 1, Regex("""\{"type":""").findAll(json).count())
        assertEquals(1, Regex(""""type":"IMAGE"""").findAll(json).count())
        for (text in listOf("TITLE", "LABEL", "KEY_VALUE", "QR", "ITEMS", "SEPARATOR", "SPACING")) {
            assertFalse(text, json.contains("\"$text\""))
        }
        assertFalse("no key field (text) at all", json.contains("\"key\""))
    }

    @Test fun `no text of a token reaches the payload, even if its very bytes were the image`() {
        val token = "Yq3vN8x0aB4kLr7TzW2mPc9sHd6Ef1Gu"
        val json = MoniepointPrintBroadcast.payload(token.toByteArray())
        assertFalse(json.contains(token))
        // The builder takes image bytes only: no String, no ticket.
        val params = MoniepointPrintBroadcast::class.java.methods.single { it.name == "payload" }.parameterTypes.toList()
        assertEquals(listOf(ByteArray::class.java), params)
    }

    @Test fun `over the size cap nothing is sent`() {
        val calls = mutableListOf<String>()
        val big = "x".repeat(MoniepointPrintBroadcast.MAX_PAYLOAD_CHARS + 1)
        val r = MoniepointPrintBroadcast.deliver(big) { calls += it }
        assertEquals(MoniepointPrintBroadcast.Sent.TOO_LARGE, r.sent)
        assertEquals(emptyList<String>(), calls)
        val atCap = MoniepointPrintBroadcast.deliver("x".repeat(MoniepointPrintBroadcast.MAX_PAYLOAD_CHARS)) { calls += it }
        assertEquals(MoniepointPrintBroadcast.Sent.HANDED_OVER, atCap.sent)
        assertEquals(1, calls.size)
    }

    @Test fun `a broadcast that throws is FAILED, never handed over, and the size is still counted`() {
        val r = MoniepointPrintBroadcast.deliver("[]") { throw IllegalStateException("anything") }
        assertEquals(MoniepointPrintBroadcast.Sent.FAILED, r.sent)
        assertEquals(2, r.payloadChars)
        val ok = MoniepointPrintBroadcast.deliver("[]") { }
        assertEquals(MoniepointPrintBroadcast.Sent.HANDED_OVER, ok.sent)
    }

    @Test fun `the action and extras are 1_0_13's`() {
        assertEquals("com.teamapt.moniepointpos.ACTION_PRINT", MoniepointPrintBroadcast.ACTION)
        assertEquals("PRINT_DATA", MoniepointPrintBroadcast.EXTRA_PRINT_DATA)
        assertEquals("RECEIPT_IDENTIFIER", MoniepointPrintBroadcast.EXTRA_RECEIPT_IDENTIFIER)
        assertEquals("Moniepoint PaaP sdk", MoniepointPrintBroadcast.RECEIPT_IDENTIFIER)
        assertTrue(MoniepointPrintBroadcast.MAX_PAYLOAD_CHARS in 100_000..400_000)
    }
}
