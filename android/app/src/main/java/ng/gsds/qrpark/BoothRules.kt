package ng.gsds.qrpark

import java.net.URI
import java.net.URISyntaxException
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.Locale

/**
 * What the booth shows (docs/01-flow.md section 2). No Android here, so the
 * rules run on the JVM (BoothRulesTest).
 *
 * The one rule above the others: "Paid" only on the backend's word - a ticket
 * the backend reports PAID, or a payment it reports SUCCESS with its ticket
 * PAID. No connection, a 5xx, an unknown status or a closed checkout is never
 * "Paid". Every amount is the backend's integer kobo, shown with naira().
 */

/** A ticket summary as the backend sends it (check, lookup, payment). Never a token. */
data class BoothTicket(
    val id: String,
    val ticketNumber: String,
    val categoryName: String,
    val feeKobo: Long,
    val issuedAt: String,
    /** UNPAID, PAID, VALIDATED or EXPIRED. */
    val state: String,
    val paymentMethod: String?,
    val paidAt: String?,
)

sealed interface BoothView {
    data class Paid(val ticket: BoothTicket) : BoothView {
        /** TRANSFER-1: "Paid by card" / "Paid by transfer" / "Paid in cash", from the server's paymentMethod. */
        val line: String
            get() = paidBy(ticket.paymentMethod) + (ticket.paidAt?.let { " (${lagosTime(it)})" } ?: "")
    }
    data class TakePayment(val ticket: BoothTicket) : BoothView {
        val button: String get() = "Take payment ${naira(ticket.feeKobo)}"
        val cashButton: String get() = "Confirm ${naira(ticket.feeKobo)} cash received"
    }
    data class AlreadyUsed(val ticket: BoothTicket?) : BoothView
    data class Expired(val ticket: BoothTicket?) : BoothView
    data object NotFound : BoothView
    data object NotOurs : BoothView

    /** Grey: nothing could be decided. Never Paid, never a payment button. */
    data class Problem(val message: String) : BoothView
}

/**
 * TRANSFER-1: how the ticket was paid, in the server's own word (the paying
 * payment's method). Only ever says HOW; "Paid" itself is decided elsewhere,
 * on the backend's state. An unknown or missing word says just "Paid".
 */
fun paidBy(method: String?): String = when (method) {
    "CASH" -> "Paid in cash"
    "CARD" -> "Paid by card"
    "TRANSFER" -> "Paid by transfer"
    "TERMINAL" -> "Paid on terminal"
    else -> "Paid"
}

/** A ticket from a lookup (or inside a reply), by the backend's state word. */
fun boothView(t: BoothTicket): BoothView = when (t.state) {
    "PAID" -> BoothView.Paid(t)
    "UNPAID" -> BoothView.TakePayment(t)
    "VALIDATED" -> BoothView.AlreadyUsed(t)
    "EXPIRED" -> BoothView.Expired(t)
    else -> BoothView.Problem("Cannot verify")
}

/** The answer to Check (POST /tickets/check). */
fun boothViewOfCheck(reply: CheckReply): BoothView = when (reply) {
    CheckReply.NoConnection -> BoothView.Problem("Cannot check — no connection")
    CheckReply.ServerError, CheckReply.SignInAgain -> BoothView.Problem("Cannot verify")
    is CheckReply.Refused -> BoothView.Problem(reply.message)
    is CheckReply.Result -> {
        val t = reply.ticket
        when (reply.result) {
            "ACTIVE" -> if (t != null && t.state == "PAID") BoothView.Paid(t) else BoothView.Problem("Cannot verify")
            "PAYMENT_REQUIRED" -> if (t != null && t.state == "UNPAID") BoothView.TakePayment(t) else BoothView.Problem("Cannot verify")
            "ALREADY_USED" -> BoothView.AlreadyUsed(t)
            "EXPIRED" -> BoothView.Expired(t)
            "NOT_FOUND" -> BoothView.NotFound
            "INVALID_QR" -> BoothView.NotOurs
            else -> BoothView.Problem("Cannot verify")
        }
    }
}

// ------------------------------------------------------------------ cash

/** What came back from POST /payments/cash or /payments/card (the start). */
sealed interface PayReply {
    data class Ok(
        val status: String,
        val ticket: BoothTicket?,
        val paymentId: String? = null,
        val checkoutUrl: String? = null,
        /** TRANSFER-1: PAYSTACK or MONNIFY (display only: the transfer warning). */
        val provider: String? = null,
        /** TERM-1: set for a card terminal payment. */
        val terminal: TerminalInfo? = null,
    ) : PayReply

    /** 4xx (and 502): [pendingPaymentId] when an online payment for this ticket or operator is in progress. */
    data class Refused(val code: Int, val message: String, val pendingPaymentId: String?) : PayReply
    data object SignInAgain : PayReply
    data object NoConnection : PayReply
    data object ServerError : PayReply
}

const val PAY_NO_CONNECTION =
    "Cannot reach the server. Not confirmed. Tap again when the connection is back: the cash is not taken twice."
const val PAY_SERVER_ERROR = "The server had a problem. Not confirmed. Tap again: the cash is not taken twice."

/** Cash: Paid only when the backend answered SUCCESS and the ticket it returned is PAID. */
fun cashView(reply: PayReply): BoothView = when (reply) {
    is PayReply.Ok ->
        if (reply.status == "SUCCESS" && reply.ticket != null && reply.ticket.state == "PAID") BoothView.Paid(reply.ticket)
        else BoothView.Problem("Cannot verify. Check the ticket again.")
    is PayReply.Refused -> BoothView.Problem(reply.message)
    PayReply.SignInAgain -> BoothView.Problem("Your session has ended. Sign in again.")
    PayReply.NoConnection -> BoothView.Problem(PAY_NO_CONNECTION)
    PayReply.ServerError -> BoothView.Problem(PAY_SERVER_ERROR)
}

// ------------------------------------------------------------------ card

/** GET /payments/:id every [POLL_EVERY_MS] while the online payment waits. */
const val POLL_EVERY_MS = 2_500L

/** Cancel payment is offered after this long (the backend enforces 60 s too and says when). */
const val CANCEL_AFTER_MS = 60_000L

/** "Not confirmed yet" after this long. */
const val NOT_CONFIRMED_AFTER_MS = 60_000L

sealed interface PollReply {
    data class Ok(val status: String, val ticket: BoothTicket?, val provider: String? = null, val terminal: TerminalInfo? = null) : PollReply
    data object SignInAgain : PollReply
    data object NotFound : PollReply
    data object NoConnection : PollReply
    data object ServerError : PollReply
}

// TRANSFER-1: "Pay online" is the server's gateway (Paystack card, or Monnify card or transfer), so the texts name neither.
const val CARD_FAILED = "The online payment failed. Choose again: online or cash."
const val CARD_ABANDONED = "The online payment was not completed. Choose again: online or cash."
const val CARD_DUPLICATE = "This ticket was already paid; this online payment is a duplicate. It is refunded in the gateway's dashboard."
const val CARD_CANCELLED = "Online payment cancelled. Choose again: online or cash."
const val CARD_CANCELLED_FORCED = "Online payment cancelled (the gateway could not be reached). Choose again: online or cash."

/** TRANSFER-1: shown while a Monnify payment waits (the customer may be paying by transfer). Decided text. */
const val TRANSFER_WAIT_WARNING = "If the customer has already sent the transfer, wait; do not take cash."

/** The transfer warning is for a Monnify payment only (Paystack's checkout offers no transfer). */
fun showsTransferWarning(provider: String?): Boolean = provider == "MONNIFY"
const val POLL_NO_CONNECTION = "Cannot reach the server. Not confirmed yet; still checking."
const val POLL_SERVER_ERROR = "The server had a problem. Not confirmed yet; still checking."
const val POLL_NOT_FOUND = "This payment is not one of yours. Check the ticket again."

sealed interface CardView {
    data class Waiting(val notConfirmedYet: Boolean, val cancelOffered: Boolean) : CardView {
        val text: String get() = if (notConfirmedYet) "Not confirmed yet — still checking" else "Waiting for the payment to be confirmed…"
    }
    /** TERM-1: waiting for the customer at the card terminal (TerminalRules.kt). */
    data class OnTerminal(val waiting: TerminalWaiting) : CardView
    data class Paid(val ticket: BoothTicket) : CardView

    /** [again]: offer the ways to pay once more (not for a ticket that is already paid). */
    data class Ended(val message: String, val again: Boolean = true) : CardView
    data class Problem(val message: String, val keepPolling: Boolean) : CardView
}

/** [waitedMs]: how long this screen has been waiting (the device's own uptime clock; never sent anywhere). */
fun cardView(reply: PollReply, waitedMs: Long): CardView = when (reply) {
    is PollReply.Ok -> when (reply.status) {
        "PENDING" -> CardView.Waiting(waitedMs >= NOT_CONFIRMED_AFTER_MS, waitedMs >= CANCEL_AFTER_MS)
        "SUCCESS" ->
            if (reply.ticket != null && reply.ticket.state == "PAID") CardView.Paid(reply.ticket)
            else CardView.Problem(POLL_SERVER_ERROR, keepPolling = true)
        "FAILED" -> CardView.Ended(CARD_FAILED)
        "ABANDONED" -> CardView.Ended(CARD_ABANDONED)
        "DUPLICATE" -> CardView.Ended(CARD_DUPLICATE)
        else -> CardView.Problem(POLL_SERVER_ERROR, keepPolling = true)
    }
    PollReply.NotFound -> CardView.Problem(POLL_NOT_FOUND, keepPolling = false)
    PollReply.NoConnection -> CardView.Problem(POLL_NO_CONNECTION, keepPolling = true)
    PollReply.ServerError -> CardView.Problem(POLL_SERVER_ERROR, keepPolling = true)
    // The screen goes to sign-in; the payment is looked up again after it.
    PollReply.SignInAgain -> CardView.Problem("Your session has ended. Sign in again.", keepPolling = false)
}

fun keepsPolling(view: CardView): Boolean = when (view) {
    is CardView.Waiting, is CardView.OnTerminal -> true
    is CardView.Problem -> view.keepPolling
    is CardView.Paid, is CardView.Ended -> false
}

// ------------------------------------------------------------------ cancel

sealed interface CancelReply {
    data class Ok(val outcome: String, val forced: Boolean, val paymentStatus: String, val ticket: BoothTicket?) : CancelReply

    /** 409 before the 60 s: the backend's allowedAt (UTC). */
    data class TooEarly(val allowedAt: String?) : CancelReply

    /** 503: the gateway could not be reached; the operator may confirm a forced cancel. */
    data object CannotConfirm : CancelReply
    data class Refused(val message: String) : CancelReply
    data object SignInAgain : CancelReply
    data object NoConnection : CancelReply
    data object ServerError : CancelReply
}

const val CANNOT_CONFIRM_WARNING =
    "The payment gateway could not be reached, so it cannot be confirmed that the customer has not paid. " +
        "Cancel anyway only if the customer did not pay online."
const val CANCEL_NO_CONNECTION = "Cannot reach the server. The payment is not cancelled; still checking."
const val CANCEL_SERVER_ERROR = "The server had a problem. The payment is not cancelled; still checking."

sealed interface CancelView {
    data class Ended(val message: String) : CancelView
    data class Paid(val ticket: BoothTicket) : CancelView

    /** Not cancelled; the payment keeps waiting (and polling). */
    data class StillWaiting(val message: String) : CancelView

    /** The warning, then a confirm step that sends force:true. */
    data class ConfirmForce(val warning: String) : CancelView
}

private val CLOCK: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm:ss", Locale.UK).withZone(ZoneId.of("Africa/Lagos"))

fun cancelView(reply: CancelReply, onTerminal: Boolean = false): CancelView = when (reply) {
    is CancelReply.Ok -> when (reply.outcome) {
        "CANCELLED" -> CancelView.Ended(
            if (onTerminal) (if (reply.forced) TERMINAL_CANCELLED_FORCED else TERMINAL_CANCELLED)
            else (if (reply.forced) CARD_CANCELLED_FORCED else CARD_CANCELLED),
        )
        "ALREADY_PAID" ->
            if (reply.ticket != null && reply.ticket.state == "PAID") CancelView.Paid(reply.ticket)
            else CancelView.StillWaiting("The gateway reports this payment paid. Checking the ticket…")
        "FAILED" -> CancelView.Ended(if (onTerminal) TERMINAL_FAILED else CARD_FAILED)
        "ALREADY_ENDED" -> CancelView.Ended(
            if (reply.paymentStatus == "FAILED") (if (onTerminal) TERMINAL_FAILED else CARD_FAILED)
            else (if (onTerminal) TERMINAL_ABANDONED else CARD_ABANDONED),
        )
        else -> CancelView.StillWaiting(CANCEL_SERVER_ERROR)
    }
    is CancelReply.TooEarly -> CancelView.StillWaiting(
        reply.allowedAt?.let {
            try {
                "Cancel is allowed from ${CLOCK.format(Instant.parse(it))}."
            } catch (_: DateTimeParseException) {
                null
            }
        } ?: "Cancel is not allowed yet.",
    )
    CancelReply.CannotConfirm -> CancelView.ConfirmForce(if (onTerminal) TERMINAL_CANNOT_CONFIRM else CANNOT_CONFIRM_WARNING)
    is CancelReply.Refused -> CancelView.StillWaiting(reply.message)
    CancelReply.SignInAgain -> CancelView.StillWaiting("Your session has ended. Sign in again.")
    CancelReply.NoConnection -> CancelView.StillWaiting(CANCEL_NO_CONNECTION)
    CancelReply.ServerError -> CancelView.StillWaiting(CANCEL_SERVER_ERROR)
}

// ------------------------------------------------------------------ checkout

/**
 * The Paystack checkout opens in the system browser only when its address is
 * https on a Paystack host (paystack.com or a subdomain), port 443, with no
 * user part. Anything else is not opened. The address is held in memory
 * only: never stored, never logged.
 */
fun isPaystackCheckout(url: String): Boolean {
    val uri = try {
        URI(url)
    } catch (_: URISyntaxException) {
        return false
    }
    val host = uri.host ?: return false
    return uri.scheme == "https" &&
        uri.rawUserInfo == null &&
        (uri.port == -1 || uri.port == 443) &&
        (host == "paystack.com" || host.endsWith(".paystack.com"))
}

/** PAY-2: Monnify's sandbox checkout host, from its docs' checkoutUrl example. The live host is not documented: none is allowed. */
const val MONNIFY_SANDBOX_CHECKOUT_HOST = "sandbox.sdk.monnify.com"

/**
 * PAY-2: the checkout the booth may open, whichever gateway the server uses:
 * https, port 443 (or none), no user part, and EXACTLY a Paystack host
 * (paystack.com or a subdomain) or Monnify's sandbox checkout host. The host
 * is read from the raw string, because java.net.URI rejects the '|' in
 * Monnify's links (".../checkout/MNFY|...|..."). Strict, like
 * isPaystackCheckout: lower-case only, and any whitespace or backslash is
 * refused outright. Anything else is not opened, and the address is never
 * shown, stored or logged.
 */
fun isApprovedCheckout(url: String): Boolean {
    if (url.any { it.isWhitespace() || it == '\\' }) return false
    val authority = Regex("^https://([^/?#]*)(?:[/?#]|$)").find(url)?.groupValues?.get(1) ?: return false
    if ('@' in authority) return false
    val hostPort = Regex("^([a-z0-9.-]+)(?::([0-9]+))?$").matchEntire(authority) ?: return false
    val port = hostPort.groupValues[2]
    if (port.isNotEmpty() && port != "443") return false
    val host = hostPort.groupValues[1]
    return host == "paystack.com" || host.endsWith(".paystack.com") || host == MONNIFY_SANDBOX_CHECKOUT_HOST
}

fun checkoutToOpen(url: String?): String? = url?.takeIf(::isApprovedCheckout)
