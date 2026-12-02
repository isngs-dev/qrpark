package ng.gsds.qrpark.moniepoint

import android.content.Context
import android.content.Intent
import java.util.Base64

/**
 * MONI-1: the ONE place that builds the print payload for Moniepoint's P8
 * terminal and sends it. Switching to the PaaP SDK later (option A) means
 * replacing this class, and only this class.
 *
 * Option B (decided 2026-12-02): the app contains no Moniepoint SDK code,
 * because the SDK's initialize() copies the terminal's data, the agent PIN
 * included, from the POS app into the calling app's own storage, whatever its
 * flags say. This class sends the same broadcast the SDK's
 * printerService.print() sends.
 *
 * THE WIRE FORMAT IS COPIED FROM PaaP SDK 1.0.13 ONLY (com.moniepoint:paap.sdk,
 * read from its AAR; known issue T32). In 1.0.13, PrinterServiceImpl.print:
 *   - serialises the List<ReceiptItem> with a default Gson;
 *   - sends a broadcast with action ACTION_PRINT and two String extras,
 *     PRINT_DATA (that JSON) and RECEIPT_IDENTIFIER ("Moniepoint PaaP sdk");
 *   - returns nothing: no success, no error, no out-of-paper.
 * ReceiptItem's fields are, in order: type (enum ReceiptItemType), key,
 * value, items (List<RowItem>, default empty). None carries @SerializedName.
 * A default Gson drops the null key, writes the empty list as [] and escapes
 * '=' as =. So one IMAGE item is, byte for byte:
 *   [{"type":"IMAGE","value":"<Base64 of the PNG>","items":[]}]
 * (pinned by a fixture test, MoniepointPrintBroadcastTest). A later SDK
 * version may change any of this.
 *
 * The ticket travels as ONE image: the paper the ticket screen shows, drawn
 * by PaperArt and encoded as PNG by the caller. This class takes PNG bytes
 * only, never a ticket or a token, so no text of the token can reach the
 * service. Nothing is logged; an exception's text is dropped.
 */
object MoniepointPrintBroadcast {

    /** The print action (1.0.13: PrinterServiceImpl.PRINT_INTENT_ACTION). */
    const val ACTION = "com.teamapt.moniepointpos.ACTION_PRINT"

    /** 1.0.13: PrinterServiceImpl.PRINT_DATA and RECEIPT_IDENTIFIER, and the identifier's value. */
    const val EXTRA_PRINT_DATA = "PRINT_DATA"
    const val EXTRA_RECEIPT_IDENTIFIER = "RECEIPT_IDENTIFIER"
    const val RECEIPT_IDENTIFIER = "Moniepoint PaaP sdk"

    /**
     * The largest payload we send, in characters (ASCII, so also bytes). The
     * broadcast crosses one binder transaction (about 1 MB per process,
     * shared); a larger one fails, or is dropped by the receiver. Over this,
     * nothing is sent and the print is FAILED.
     */
    const val MAX_PAYLOAD_CHARS = 200_000

    /** One IMAGE item, exactly as PaaP SDK 1.0.13's Gson writes it (see the class comment). */
    fun payload(png: ByteArray): String {
        val base64 = Base64.getEncoder().encodeToString(png).replace("=", "\\u003d")
        return "[{\"type\":\"IMAGE\",\"value\":\"$base64\",\"items\":[]}]"
    }

    enum class Sent { HANDED_OVER, TOO_LARGE, FAILED }

    /** What one send did, and the payload's size (for the debug-only line: numbers only). */
    data class Result(val sent: Sent, val payloadChars: Int)

    /**
     * Sends [png] to [receiverPackage], the one package that answered [ACTION]
     * (MoniepointDevice). HANDED_OVER means only that Android accepted the
     * broadcast: the terminal never says whether it printed.
     */
    fun send(context: Context, receiverPackage: String, png: ByteArray): Result =
        deliver(payload(png)) { json ->
            context.sendBroadcast(
                Intent(ACTION)
                    .setPackage(receiverPackage)
                    .putExtra(EXTRA_PRINT_DATA, json)
                    .putExtra(EXTRA_RECEIPT_IDENTIFIER, RECEIPT_IDENTIFIER),
            )
        }

    /**
     * The send's rules, apart from Android so they can be tested: over
     * [MAX_PAYLOAD_CHARS] nothing is sent (TOO_LARGE); a [broadcast] that
     * throws is FAILED; one that returns is HANDED_OVER.
     */
    internal fun deliver(json: String, broadcast: (String) -> Unit): Result {
        if (json.length > MAX_PAYLOAD_CHARS) return Result(Sent.TOO_LARGE, json.length)
        val sent = try {
            broadcast(json)
            Sent.HANDED_OVER
        } catch (_: Throwable) {
            Sent.FAILED
        }
        return Result(sent, json.length)
    }
}
