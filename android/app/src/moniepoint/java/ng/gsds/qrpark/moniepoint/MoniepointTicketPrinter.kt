package ng.gsds.qrpark.moniepoint

import android.app.Activity
import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import ng.gsds.qrpark.PaperArt
import ng.gsds.qrpark.TicketPaper
import ng.gsds.qrpark.TicketPrinter
import ng.gsds.qrpark.ticketWidthDots
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors

/**
 * The ticket on Moniepoint's P8 terminal, behind the app's TicketPrinter seam
 * (MONI-1, option B: no Moniepoint SDK in the app).
 *
 * It prints exactly the paper the ticket screen shows (PaperArt, the same
 * drawing as every other printer), rendered as ONE image at the paper's width,
 * encoded as PNG, and handed to MoniepointPrintBroadcast - the one class that
 * builds the payload and sends it. The terminal therefore receives a picture,
 * never the token as text. A reprint is the same paper again, the same QR;
 * this class never calls the backend.
 *
 * The terminal reports no result. So the outcome is HANDED_OVER ("Sent to the
 * printer", never "printed") when Android accepted the broadcast, FAILED when
 * it did not or the image was too large, and NO_PRINTER when the receiver has
 * gone. Nothing is logged; an exception's text is dropped.
 */
class MoniepointTicketPrinter(private val activity: Activity) : TicketPrinter {

    private val main = Handler(Looper.getMainLooper())

    override fun print(paper: TicketPaper, onOutcome: (TicketPrinter.Outcome) -> Unit) {
        MoniepointDevice.clearLast()
        val receiver = MoniepointDevice.receiverPackage(activity) ?: return onOutcome(TicketPrinter.Outcome.NO_PRINTER)
        val image = PaperArt.render(activity, paper, ticketWidthDots(paperWidthDots()))
        val app = activity.applicationContext
        worker.execute {
            val outcome = try {
                val png = ByteArrayOutputStream().also { image.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
                val result = MoniepointPrintBroadcast.send(app, receiver, png)
                MoniepointDevice.lastPayloadChars = result.payloadChars
                when (result.sent) {
                    MoniepointPrintBroadcast.Sent.HANDED_OVER -> TicketPrinter.Outcome.HANDED_OVER
                    MoniepointPrintBroadcast.Sent.TOO_LARGE, MoniepointPrintBroadcast.Sent.FAILED -> TicketPrinter.Outcome.FAILED
                }
            } catch (_: Throwable) {
                TicketPrinter.Outcome.FAILED
            }
            main.post { onOutcome(outcome) }
        }
    }

    /**
     * The paper's printable width in dots. The print broadcast reports no
     * width and the P8's paper is not yet measured (known issue T29), so this
     * is null and ticketWidthDots falls back to 384 dots (58 mm). The one
     * place to change.
     */
    private fun paperWidthDots(): Int? = null

    private companion object {
        /** PNG encoding and the send, off the main thread, one at a time. */
        val worker = Executors.newSingleThreadExecutor()
    }
}
