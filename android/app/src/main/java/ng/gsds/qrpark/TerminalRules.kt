package ng.gsds.qrpark

/**
 * TERM-1: "Card on terminal" at the booth (docs/01-flow.md section 2). Written
 * new; no Android here, so the rules run on the JVM (TerminalRulesTest).
 *
 * Our server sends the ticket's fee to the booth's own Paystack terminal and
 * the customer pays there, in Paystack's app, which may be in front of ours on
 * the same device. This app reads no card and takes no result as proof: it
 * knows only what OUR backend says. So it may be put behind, closed or
 * restarted at any moment and nothing is lost: the server is the memory
 * (GET /payments/options), and its clock counts the waits.
 *
 * TERM-2: when Paystack's app is on this device, a tap opens it
 * (PaystackApp.kt) for the request our server made, with the server's own
 * amount and reference, unchanged; nothing is pushed then. The push of the same
 * request ("Send to terminal") is the fallback.
 */

/** A terminal payment as the backend shows it. [delivered]: the terminal received it; it says nothing about the money. */
data class TerminalInfo(
    val name: String?,
    val sent: Boolean,
    val delivered: Boolean,
    val cancelInSeconds: Int,
    val resendInSeconds: Int,
    /** TERM-2: what Paystack's app is opened with, or null: it cannot be opened (any more) for this payment. */
    val open: OpenRequest? = null,
)

/** The server's own amount and Paystack's reference of the server's own request. Made only by [openRequestOf]. */
data class OpenRequest(val amountKobo: Int, val offlineReference: String)

private val OFFLINE_REFERENCE = Regex("[A-Za-z0-9_-]{1,100}")

/**
 * From the payment as the server answered it: both, exactly as they came, or
 * nothing at all. An amount that is missing, not a whole number or not above
 * zero, or a reference that is missing or odd, opens nothing.
 */
fun openRequestOf(amountKobo: Any?, offlineReference: String?): OpenRequest? {
    val amount = when (amountKobo) {
        is Int -> amountKobo
        is Long -> if (amountKobo in 1..Int.MAX_VALUE) amountKobo.toInt() else return null
        else -> return null
    }
    if (amount <= 0 || offlineReference == null || !OFFLINE_REFERENCE.matches(offlineReference)) return null
    return OpenRequest(amount, offlineReference)
}

/** What Paystack's app gets: these two fields and nothing else. Neither can hold a character that JSON would escape. */
fun transactionJson(r: OpenRequest): String = "{\"amount\":${r.amountKobo},\"offlineReference\":\"${r.offlineReference}\"}"

/** GET /payments/options: may this booth use its terminal now, and in which mode. */
data class TerminalOffer(
    val offered: Boolean,
    val mode: String?,
    /** TERM-2: this server can make a payment for the app to open. An older one cannot: it pushes. */
    val canOpen: Boolean = false,
)

/** The operator's own terminal payment that is open, or ended a few minutes ago. */
data class CurrentPayment(val id: String, val status: String, val ticket: BoothTicket?, val terminal: TerminalInfo?)

sealed interface OptionsReply {
    data class Ok(val terminal: TerminalOffer?, val current: CurrentPayment?) : OptionsReply

    /** 4xx: a server without card terminals, or a job without them. The booth works as before. */
    data object NotHere : OptionsReply
    data object SignInAgain : OptionsReply
    data object NoAnswer : OptionsReply
}

/** The button's text, or null: no button. The word TEST or LIVE is the server's. */
fun terminalButton(offer: TerminalOffer?): String? {
    if (offer?.offered != true) return null
    return when (offer.mode) {
        "test" -> "Card on terminal · TEST"
        "live" -> "Card on terminal · LIVE"
        else -> "Card on terminal"
    }
}

// ------------------------------------------------------------------ the waiting screen

const val TERMINAL_WAIT_WARNING = "If the terminal says approved, wait; do not take cash."
const val TERMINAL_FAILED = "The terminal payment failed. Choose again."
const val TERMINAL_ABANDONED =
    "Not confirmed as paid on the terminal. Clear the terminal's screen, then choose again. " +
        "If the customer did pay on it, do not take cash: check the ticket again in a few minutes."
const val TERMINAL_DUPLICATE =
    "This ticket was already paid; the money taken on the terminal is a duplicate. " +
        "Tell the administrator, who has it refunded."
const val TERMINAL_CANCELLED = "Terminal payment cancelled. Choose again."
const val TERMINAL_CANCELLED_FORCED =
    "Terminal payment cancelled without an answer from Paystack or the terminal. It is still checked for 24 hours. Choose again."
const val TERMINAL_CANNOT_CONFIRM =
    "Paystack or the card terminal could not be reached, so it cannot be confirmed that the customer has not paid. " +
        "Cancel anyway only if the terminal shows no approved payment and the customer did not pay on it. " +
        "This is recorded with your name."
const val TERMINAL_START_NO_CONNECTION =
    "Cannot reach the server. The payment may be on the terminal: do not take cash. " +
        "Tap Card on terminal again when the connection is back: no second payment is started."
const val TERMINAL_START_SERVER_ERROR =
    "The server had a problem. The payment may be on the terminal: do not take cash. " +
        "Tap Card on terminal again: no second payment is started."

data class TerminalWaiting(
    val title: String,
    val body: String,
    val sendAgainOffered: Boolean,
    val cancelOffered: Boolean,
    /** TERM-2: "Open Paystack again", and the push is called "Send to terminal". */
    val openAgainOffered: Boolean = false,
    val opensHere: Boolean = false,
)

// ------------------------------------------------------------------ TERM-2: Paystack's app on this device

/**
 * How the last opening of Paystack's app went, as far as this screen can know.
 * It chooses words and buttons and nothing else: NEVER whether it was paid.
 */
enum class Back {
    /** Android could not open it. */
    NOT_OPENED,

    /** It closed with another code than its own answer: cancelled, refused, or Back was pressed. */
    CLOSED,

    /** It gave its own answer (code 14). Paid, declined or anything else: only the server says. */
    ANSWERED,

    /** The same payment was then pushed ("Send to terminal"). */
    PUSHED,
}

/** Paystack's documented result code of a payment (custom apps, "Supported operations"). */
const val PAYSTACK_ANSWERED = 14

/** The code alone. What came with it is never looked at. */
fun backOf(resultCode: Int): Back = if (resultCode == PAYSTACK_ANSWERED) Back.ANSWERED else Back.CLOSED

/**
 * Start by opening (the server pushes nothing), or as before (it pushes)? Only
 * when the server can, and Paystack's app is here and can be opened.
 */
fun startsByOpening(offer: TerminalOffer?, paystackHere: Boolean): Boolean = offer?.canOpen == true && paystackHere

/**
 * What a tap opens Paystack's app with, or null: nothing is opened. Only an
 * open payment, as the server just answered it; at the start never one that the
 * terminal already received by a push ([starting]: a repeat of an old key).
 */
fun toOpen(status: String, terminal: TerminalInfo?, starting: Boolean): OpenRequest? =
    if (status != "PENDING" || (starting && terminal?.delivered == true)) null else terminal?.open

const val PAYSTACK_NOT_REACHED = "Cannot reach the server, so Paystack's app was not opened again. Still checking."
const val TERMINAL_SENT_NOW = "Sent to the terminal: the same payment, not a second one."
private const val NOT_PAID_UNTIL = "Not paid until this screen says Paid."

/** The waiting screen on a device that can open Paystack's app for this payment. */
private fun waitingHere(ticket: BoothTicket?, t: TerminalInfo, back: Back?): TerminalWaiting {
    val late = t.cancelInSeconds <= 0
    val maySend = t.resendInSeconds <= 0
    val amount = ticket?.let { " ${naira(it.feeKobo)}" }.orEmpty()
    val failed = back == Back.NOT_OPENED || back == Back.CLOSED
    return TerminalWaiting(
        title = when {
            back == Back.NOT_OPENED -> "Paystack's app did not open."
            back == Back.CLOSED -> "Paystack's app closed without an answer."
            late -> "Not confirmed yet — still checking"
            back == Back.ANSWERED -> "Checking with Paystack…"
            else -> "Waiting for the payment on the terminal…"
        },
        body = when {
            failed -> "Tap Open Paystack again, or Send to terminal. It is the same payment, not a second one."
            back == Back.ANSWERED -> "Paystack's app has closed. This screen is asking whether the payment was made."
            else -> "Ask the customer to pay$amount in Paystack's app."
        } + "\n" + NOT_PAID_UNTIL,
        sendAgainOffered = maySend && (failed || late),
        cancelOffered = late,
        // After Paystack's own answer the money may be on its way: not opened again until it is late.
        openAgainOffered = back != Back.ANSWERED || late,
        opensHere = true,
    )
}

/**
 * The same screen whatever is in front of it. Every wait is the server's count:
 * - not received 10 seconds after it was sent: said so, with Send again;
 * - 60 seconds after the start: Cancel, and Send again even if it was received
 *   (the terminal may have been restarted since). Send again is always the same
 *   payment, and the server asks Paystack first.
 *
 * TERM-2: [opensHere], this device can open Paystack's app for it: [waitingHere],
 * unless it was pushed after all.
 */
fun terminalWaiting(ticket: BoothTicket?, t: TerminalInfo, back: Back? = null, opensHere: Boolean = false): TerminalWaiting {
    if (opensHere && t.sent && t.open != null && back != Back.PUSHED) return waitingHere(ticket, t, back)
    val late = t.cancelInSeconds <= 0
    val maySend = t.sent && t.resendInSeconds <= 0
    if (!t.sent) {
        return TerminalWaiting("Not sent to the terminal yet.", "If this stays, cancel it and start again.", sendAgainOffered = false, cancelOffered = late)
    }
    val name = t.name?.let { " $it" }.orEmpty()
    val amount = ticket?.let { " ${naira(it.feeKobo)}" }.orEmpty()
    return TerminalWaiting(
        title = when {
            !t.delivered && maySend -> "The terminal has not received it."
            late -> "Not confirmed yet — still checking"
            else -> "Waiting for the payment on the terminal…"
        },
        body = "Sent to terminal$name. Ask the customer to pay$amount on the Paystack screen. " +
            "If that screen is not showing, open the Paystack app on the terminal. Then come back here.\n" +
            "Not paid until this screen says Paid.",
        sendAgainOffered = maySend && (!t.delivered || late),
        cancelOffered = late,
    )
}

/** Every payment the booth follows: a terminal payment by the server's counts, any other as before (cardView). */
fun paymentView(reply: PollReply, waitedMs: Long, back: Back? = null, opensHere: Boolean = false): CardView {
    val terminal = (reply as? PollReply.Ok)?.terminal ?: return cardView(reply, waitedMs)
    return when (reply.status) {
        "PENDING" -> CardView.OnTerminal(terminalWaiting(reply.ticket, terminal, back, opensHere))
        "FAILED" -> CardView.Ended(TERMINAL_FAILED)
        "ABANDONED" -> CardView.Ended(TERMINAL_ABANDONED)
        "DUPLICATE" -> CardView.Ended(TERMINAL_DUPLICATE, again = false)
        // SUCCESS with its ticket PAID, or an answer that is not clear: the one rule there is.
        else -> cardView(reply, waitedMs)
    }
}

// ------------------------------------------------------------------ start and Send again

/**
 * A start that did not make a payment to follow. 502 and 503 of this route mean
 * that nothing was sent, in the server's own words (docs/api.md): shown, and
 * nothing is followed. A push without an answer is a 201, not an error.
 */
fun terminalStartReply(status: Int?, message: String, pendingPaymentId: String?): PayReply = when {
    status == null -> PayReply.NoConnection
    status == 401 -> PayReply.SignInAgain
    status in 400..499 || status == 502 || status == 503 -> PayReply.Refused(status, message, pendingPaymentId)
    else -> PayReply.ServerError
}

sealed interface ResendReply {
    /** The payment as it is now: sent again, or found to have ended. */
    data class Ok(val payment: PollReply.Ok) : ResendReply
    data class Refused(val message: String) : ResendReply
    data object SignInAgain : ResendReply
    data object NoConnection : ResendReply
    data object ServerError : ResendReply
}

const val TERMINAL_SENT_AGAIN = "Sent to the terminal again: the same payment, not a second one."

/** What to say after Send again, or null when the payment has ended and its own view says it. */
fun resendMessage(reply: ResendReply, opensHere: Boolean = false): String? = when (reply) {
    is ResendReply.Ok -> if (reply.payment.status != "PENDING") null else if (opensHere) TERMINAL_SENT_NOW else TERMINAL_SENT_AGAIN
    is ResendReply.Refused -> reply.message
    ResendReply.SignInAgain -> null
    ResendReply.NoConnection -> "Cannot reach the server. It may not have been sent again; still checking."
    ResendReply.ServerError -> "The server had a problem. It may not have been sent again; still checking."
}

// ------------------------------------------------------------------ back from behind Paystack's app

sealed interface Resume {
    data class Follow(val paymentId: String) : Resume
    data class Paid(val ticket: BoothTicket) : Resume
    data class Ended(val ticket: BoothTicket, val message: String, val again: Boolean = true) : Resume
    data object Nothing : Resume
}

/**
 * What a newly opened booth screen shows of the operator's last terminal
 * payment: an open one is always followed; one that ended is shown once
 * ([seen]: already shown by this run of the app), and only while the ticket
 * still stands as that payment left it.
 */
fun resumeOf(current: CurrentPayment?, seen: String?): Resume {
    if (current == null) return Resume.Nothing
    if (current.status == "PENDING") return Resume.Follow(current.id)
    val ticket = current.ticket
    if (current.id == seen || ticket == null) return Resume.Nothing
    return when {
        current.status == "SUCCESS" && ticket.state == "PAID" -> Resume.Paid(ticket)
        current.status == "DUPLICATE" && ticket.state == "PAID" -> Resume.Ended(ticket, TERMINAL_DUPLICATE, again = false)
        current.status == "FAILED" && ticket.state == "UNPAID" -> Resume.Ended(ticket, TERMINAL_FAILED)
        current.status == "ABANDONED" && ticket.state == "UNPAID" -> Resume.Ended(ticket, TERMINAL_ABANDONED)
        else -> Resume.Nothing
    }
}

/** One question about the payment at a time: coming back asks at once, but never beside one already on its way. */
class PollGate {
    private var inFlight = false

    fun begin(): Boolean {
        if (inFlight) return false
        inFlight = true
        return true
    }

    fun answered() {
        inFlight = false
    }
}
