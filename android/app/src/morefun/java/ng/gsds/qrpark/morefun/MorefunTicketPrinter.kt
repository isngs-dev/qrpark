package ng.gsds.qrpark.morefun

import android.app.Activity
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import com.morefun.yapi.device.printer.OnPrintListener
import ng.gsds.qrpark.PaperArt
import ng.gsds.qrpark.TicketPaper
import ng.gsds.qrpark.TicketPrinter
import ng.gsds.qrpark.terminalPrintOutcome
import ng.gsds.qrpark.ticketWidthDots
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The ticket on the YSDK printer of Paystack's Morefun debug terminal, behind
 * the app's TicketPrinter seam (MORE-1).
 *
 * It prints exactly the paper the ticket screen shows (PaperArt, the same
 * drawing as every other printer): rendered by the app as ONE image at the
 * paper's width and sent with printImage. The service therefore receives a
 * picture, never the token as text (printStr is not used, and the APK guard
 * refuses it). A reprint is the same paper again, the same QR; this class
 * never calls the backend.
 *
 * Login (PAD mode, workmode 0, only) happens on the first print; logout when
 * the ticket screen closes (MorefunDevice.logout). Every call runs on the SDK
 * thread, in order. SENT only when the login succeeded, printImage returned 0
 * and the listener's result is 0 (terminalPrintOutcome); out of paper (-1005),
 * busy (-1004) and every other code, or no result within 60 s, is FAILED.
 * Nothing is logged; an exception's text is dropped.
 */
class MorefunTicketPrinter(private val activity: Activity) : TicketPrinter {

    private val main = Handler(Looper.getMainLooper())

    override fun print(paper: TicketPaper, onOutcome: (TicketPrinter.Outcome) -> Unit) {
        val engine = MorefunDevice.engine() ?: return onOutcome(TicketPrinter.Outcome.NO_PRINTER)
        val image = PaperArt.render(activity, paper, ticketWidthDots(paperWidthDots()))
        MorefunDevice.clearLast()
        MorefunDevice.sdkThread.execute {
            var start: Int? = null
            var result: Int? = null
            try {
                if (MorefunDevice.loginOnSdkThread(engine)) {
                    val printer = engine.getMultipleAppPrinter()
                    if (printer != null) {
                        val done = CountDownLatch(1)
                        val listener = object : OnPrintListener.Stub() {
                            override fun onPrintResult(code: Int) {
                                result = code
                                done.countDown()
                            }
                        }
                        start = printer.printImage(image, listener, Bundle())
                        if (start == 0 && !done.await(CALLBACK_SECONDS, TimeUnit.SECONDS)) result = null
                    }
                }
            } catch (_: Throwable) {
                // A remote failure: the outcome below is FAILED.
            }
            MorefunDevice.lastStart = start
            MorefunDevice.lastResult = result
            val outcome = terminalPrintOutcome(MorefunDevice.lastLogin, start, result)
            main.post { onOutcome(outcome) }
        }
    }

    /**
     * The paper's printable width in dots, from the printer. The YSDK reports
     * no width (its manual has no such call), so this is null and
     * ticketWidthDots falls back to 384 dots (58 mm). The one place to change.
     */
    private fun paperWidthDots(): Int? = null

    private companion object {
        const val CALLBACK_SECONDS = 60L
    }
}
