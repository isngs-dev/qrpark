package ng.gsds.qrpark

import android.app.Dialog
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.InputType
import android.view.KeyEvent
import android.view.View
import android.widget.EditText
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.Lifecycle
import ng.gsds.qrpark.databinding.ActivityBoothBinding

/**
 * Booth mode (docs/01-flow.md section 2): scan (or Find by number), Check,
 * then "Paid" or "Take payment ₦N" -> Cash ("Confirm ₦N cash received", one
 * tap) or Card (Paystack's checkout in CheckoutSheet, inside the app; this
 * screen keeps polling behind it and waits for the backend's answer). Every decision about what is shown is in
 * BoothRules.kt; "Paid" only on the backend's word.
 *
 * TERM-1, "Card on terminal": the customer pays in Paystack's app, which may
 * cover this screen or outlive it (TerminalRules.kt): this screen asks the
 * backend again when it comes back, and when it is opened anew it asks for the
 * operator's open payment. TERM-2: a tap may open Paystack's app
 * (PaystackApp.kt); how it closed only chooses words here, never "Paid".
 *
 * Held in memory only, never stored or logged: the scanned text (cleared as
 * soon as it is sent), the checkout address, the payment being followed.
 * Stored (encrypted): the open payment attempt's key, by ticket id
 * (PaymentAttempts.kt).
 */
class BoothActivity : AppCompatActivity(), ScanScreen, ScanKeyScreen {

    private lateinit var binding: ActivityBoothBinding
    private lateinit var session: Session
    private lateinit var tap: PayTap
    override lateinit var scanKeys: ScannerKeys

    private val handler = Handler(Looper.getMainLooper())

    /** The ticket on screen (a summary: never a token). */
    private var ticket: BoothTicket? = null

    /** The online or terminal payment being followed, the checkout (memory only) and when the wait began (uptime). */
    private var cardPaymentId: String? = null
    private var checkoutUrl: String? = null
    private var waitStartedAt = 0L
    private var polling = false
    private val gate = PollGate()

    /** TERM-1: the followed payment is on the card terminal; what the server offers; the "cancel anyway" question. */
    private var onTerminal = false
    private var offer: TerminalOffer? = null
    private var forceQuestion: AlertDialog? = null

    /** TERM-2: how the last opening of Paystack's app went (words only). */
    private var back: Back? = null
    private val paystack = registerForActivityResult(PaystackApp.Contract) { back = it }

    /** The checkout sheet, while it is open. It has no say over the payment (CheckoutSheet.kt). */
    private var sheet: Dialog? = null
    private var busy = false

    private val poll = Runnable { pollOnce() }
    private val askAgain = Runnable { askOptions(resume = true) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityBoothBinding.inflate(layoutInflater)
        setContentView(binding.root)
        binding.root.padForSystemBars()
        session = Session(this)
        if (!session.isSignedIn) return openSignIn(ended = false)
        if (!session.mode.opensBooth) return openHome(session)
        tap = PayTap(session.payments)
        scanKeys = ScannerKeys(this)

        binding.whoWhere.text = getString(R.string.signed_in_as, session.name, session.gateName)
        binding.site.text = session.siteName
        binding.scanField.enterNeverSubmits()
        binding.cameraButton.visibility = if (scannerKind(this) == ScannerKind.CAMERA) View.VISIBLE else View.GONE

        binding.checkButton.setOnClickListener { check() }
        binding.cameraButton.setOnClickListener { startActivity(ticketScanIntent(this)) }
        binding.findButton.setOnClickListener { askSuffix() }
        binding.takePaymentButton.setOnClickListener { showMethods() }
        binding.cashButton.setOnClickListener { showConfirmCash() }
        binding.takeCashButton.setOnClickListener { showConfirmCash() }
        binding.confirmCashButton.setOnClickListener { confirmCash() }
        binding.cardButton.setOnClickListener { startCard() }
        binding.tryCardAgainButton.setOnClickListener { startCard() }
        binding.terminalButton.setOnClickListener { startTerminal() }
        binding.tryTerminalAgainButton.setOnClickListener { startTerminal() }
        binding.openPaystackButton.setOnClickListener { openPaystackAgain() }
        binding.sendAgainButton.setOnClickListener { sendAgain() }
        binding.openCheckoutButton.setOnClickListener { openCheckout() }
        binding.cancelPaymentButton.setOnClickListener { cancel(force = false) }
        binding.nextButton.setOnClickListener { next() }
        binding.signOutButton.setOnClickListener {
            stopPolling()
            closeSheet()
            BackendClient.logout(session) {}
            openSignIn(ended = false)
        }
        binding.scanField.requestFocus()
        // TERM-1: Android may have closed this app while Paystack's was in front.
        askOptions(resume = true)
    }

    override fun onResume() {
        super.onResume()
        if (!::tap.isInitialized) return
        // A camera scan, handed over in memory: it only fills the field.
        ScanHand.take()?.let { deliverScan(scanTarget, it) }
        // Back from behind another app: ask at once, not at the next tick (PollGate: never twice).
        if (cardPaymentId != null) startPolling()
        askPaystack()
    }

    override fun onPause() {
        super.onPause()
        if (::scanKeys.isInitialized) scanKeys.stop()
    }

    override fun onDestroy() {
        stopPolling()
        handler.removeCallbacks(askAgain)
        closeSheet()
        super.onDestroy()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean =
        (::scanKeys.isInitialized && scanKeys.dispatch(event)) || super.dispatchKeyEvent(event)

    // ------------------------------------------------------------ the scan field

    private val scanTarget = object : ScanTarget {
        override var text: String
            get() = binding.scanField.text?.toString().orEmpty()
            set(value) {
                binding.scanField.setText(value)
                binding.scanField.setSelection(value.length)
                binding.scanField.requestFocus()
            }

        /** A scan never calls it: the operator taps Check. */
        override fun submit() = check()
    }

    override fun scanField(): ScanTarget? = scanTarget.takeIf { binding.scanLayout.visibility == View.VISIBLE }

    // ------------------------------------------------------------ check and find

    private fun check() {
        if (busy || cardPaymentId != null) return
        val scanned = binding.scanField.text?.toString()?.trim().orEmpty()
        if (scanned.isEmpty()) return showTicket(null, BoothView.Problem(getString(R.string.nothing_to_check)))
        // The scanned text leaves the screen at once; only the backend's summary comes back.
        binding.scanField.text = null
        busy = true
        showTicket(null, BoothView.Problem(getString(R.string.checking)))
        BackendClient.check(session, scanned) { reply ->
            busy = false
            if (reply == CheckReply.SignInAgain) return@check openSignIn(ended = true)
            if (cardPaymentId != null) return@check // an open terminal payment took the screen meanwhile
            // PASS-3: a pass holder pays in the Admin Portal, never here: no Take payment.
            if (isPassAnswer(reply)) return@check showPassHolder(boothPassView(reply))
            val view = boothViewOfCheck(reply)
            showTicket((reply as? CheckReply.Result)?.ticket, view)
        }
    }

    private fun askSuffix() {
        if (busy || cardPaymentId != null) return
        val field = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            hint = getString(R.string.last_characters)
            enterNeverSubmits()
        }
        AlertDialog.Builder(this)
            .setTitle(R.string.find_by_number)
            .setView(field)
            .setPositiveButton(R.string.find) { _, _ -> find(field.text.toString().trim()) }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    private fun find(suffix: String) {
        if (suffix.replace("-", "").length < 3) return showTicket(null, BoothView.Problem(getString(R.string.at_least_three)))
        busy = true
        BackendClient.lookup(session, suffix) { reply ->
            busy = false
            when {
                reply.status == 401 -> openSignIn(ended = true)
                cardPaymentId != null -> Unit // an open terminal payment took the screen meanwhile
                reply.status == null -> showTicket(null, BoothView.Problem(getString(R.string.cannot_reach)))
                reply.status == 404 || reply.status == 400 -> showTicket(null, BoothView.Problem(getString(R.string.not_found)))
                !reply.ok -> showTicket(null, BoothView.Problem(reply.message))
                else -> {
                    val array = reply.array()
                    val found = (0 until (array?.length() ?: 0)).mapNotNull { i -> array!!.optJSONObject(i)?.let(BackendClient::summaryOf) }
                    if (found.isEmpty()) return@lookup showTicket(null, BoothView.Problem(getString(R.string.not_found)))
                    AlertDialog.Builder(this)
                        .setTitle(R.string.find_by_number)
                        .setItems(found.map { "${it.ticketNumber} · ${it.categoryName} · ${lagosTime(it.issuedAt)} · ${it.state}" }.toTypedArray()) { _, i ->
                            if (cardPaymentId == null) showTicket(found[i], boothView(found[i]))
                        }
                        .setNegativeButton(R.string.cancel, null)
                        .show()
                }
            }
        }
    }

    // ------------------------------------------------------------ what is shown

    private fun showTicket(t: BoothTicket?, view: BoothView) {
        showWhich(t ?: (view as? BoothView.TakePayment)?.ticket ?: (view as? BoothView.Paid)?.ticket)
        binding.resultCard.visibility = View.VISIBLE
        resetActions()
        when (view) {
            is BoothView.Paid -> banner(view.line, R.color.good)
            is BoothView.TakePayment -> {
                banner(getString(R.string.unpaid), R.color.bad)
                binding.takePaymentButton.text = view.button
                binding.takePaymentButton.visibility = View.VISIBLE
            }
            is BoothView.AlreadyUsed -> banner(getString(R.string.already_used), R.color.bad)
            is BoothView.Expired -> banner(getString(R.string.expired), R.color.bad)
            BoothView.NotFound -> banner(getString(R.string.ticket_not_found), R.color.bad)
            BoothView.NotOurs -> banner(getString(R.string.not_ours), R.color.bad)
            is BoothView.Problem -> banner(view.message, R.color.muted)
        }
    }

    private fun showWhich(t: BoothTicket?) {
        ticket = t
        binding.ticketLine.text = t?.let { "${it.ticketNumber} · ${it.categoryName}" } ?: ""
        binding.ticketDetail.text = t?.let { "${naira(it.feeKobo)} · ${lagosTime(it.issuedAt)}" } ?: ""
    }

    /** It opens by itself with this screen and would cover the payment. A scanner still types into the field. */
    private fun hideKeyboard() {
        WindowCompat.getInsetsController(window, binding.root).hide(WindowInsetsCompat.Type.ime())
    }

    /** A pass at the booth: grey, name and plate, and no payment button of any kind. */
    private fun showPassHolder(view: PassView) {
        ticket = null
        binding.resultCard.visibility = View.VISIBLE
        resetActions()
        binding.takePaymentButton.visibility = View.GONE
        banner(words(view.title), passToneColour(view.tone))
        binding.ticketLine.text = view.plate?.let { words(it) }.orEmpty()
        binding.ticketDetail.text = view.lines.joinToString(" · ") { words(it) }
    }

    private fun banner(text: String, colour: Int, keepMessage: Boolean = false) {
        binding.banner.text = text
        binding.banner.setBackgroundColor(ContextCompat.getColor(this, colour))
        if (!keepMessage) binding.message.text = ""
    }

    private fun resetActions() {
        binding.takePaymentButton.visibility = View.GONE
        hideMethods()
        binding.confirmCashButton.visibility = View.GONE
        binding.cardPanel.visibility = View.GONE
        binding.againRow.visibility = View.GONE
        binding.nextButton.visibility = View.VISIBLE
        binding.scanLayout.visibility = View.VISIBLE
    }

    private fun showMethods() {
        binding.takePaymentButton.visibility = View.GONE
        binding.methodRow.visibility = View.VISIBLE
        showOffer()
        askOptions(resume = false) // the admin may have switched it on or off since
    }

    private fun hideMethods() {
        binding.methodRow.visibility = View.GONE
        binding.terminalButton.visibility = View.GONE
    }

    /** "Card on terminal" beside the other ways to pay, only while the server offers it. */
    private fun showOffer() {
        val label = terminalButton(offer)
        binding.terminalButton.text = label
        binding.terminalButton.visibility = if (label != null && binding.methodRow.visibility == View.VISIBLE) View.VISIBLE else View.GONE
        binding.tryTerminalAgainButton.text = label
        binding.tryTerminalAgainButton.visibility = if (label != null) View.VISIBLE else View.GONE
    }

    private fun showConfirmCash() {
        val t = ticket ?: return
        hideMethods()
        binding.againRow.visibility = View.GONE
        binding.confirmCashButton.text = BoothView.TakePayment(t).cashButton
        binding.confirmCashButton.visibility = View.VISIBLE
    }

    private fun next() {
        if (cardPaymentId != null) return
        ticket = null
        binding.resultCard.visibility = View.GONE
        binding.scanField.text = null
        binding.scanField.requestFocus()
    }

    // ------------------------------------------------------------ cash

    /** One tap is the confirmation. A double tap sends once (PayTap); a retry sends the same key. */
    private fun confirmCash() {
        val t = ticket ?: return
        val attempt = tap.tap(session.username, t.id, PayMethod.CASH) ?: return
        binding.confirmCashButton.isEnabled = false
        binding.message.setText(R.string.confirming_cash)
        BackendClient.cash(session, attempt) { reply, outcome ->
            tap.answered(attempt, outcome)
            binding.confirmCashButton.isEnabled = true
            if (reply == PayReply.SignInAgain) return@cash openSignIn(ended = true)
            if (reply is PayReply.Refused && reply.pendingPaymentId != null) return@cash follow(reply.pendingPaymentId, null, resumed = true)
            val view = cashView(reply)
            if (view is BoothView.Paid) {
                showTicket(view.ticket, view)
            } else {
                // Not paid: the button stays for a retry (same key), and the reason is said plainly.
                binding.message.text = (view as? BoothView.Problem)?.message ?: ""
            }
        }
    }

    // ------------------------------------------------------------ card

    private fun startCard() {
        val t = ticket ?: return
        val attempt = tap.tap(session.username, t.id, PayMethod.CARD) ?: return
        onTerminal = false
        hideMethods()
        binding.againRow.visibility = View.GONE
        binding.message.setText(R.string.starting_card)
        BackendClient.startCard(session, attempt) { reply, outcome ->
            tap.answered(attempt, outcome)
            when (reply) {
                PayReply.SignInAgain -> openSignIn(ended = true)
                is PayReply.Ok -> {
                    val id = reply.paymentId
                    if (id == null) {
                        binding.message.text = SERVER_ERROR_MESSAGE.substringBefore(" No ticket")
                    } else {
                        follow(id, reply.checkoutUrl, resumed = false)
                        showTransferWarning(reply.provider)
                    }
                }
                is PayReply.Refused ->
                    if (reply.pendingPaymentId != null) follow(reply.pendingPaymentId, null, resumed = true)
                    else showAgain(reply.message)
                PayReply.NoConnection -> showAgain(PAY_NO_CONNECTION.replace("the cash is not taken twice", "no second payment is started"))
                PayReply.ServerError -> showAgain(PAY_SERVER_ERROR.replace("the cash is not taken twice", "no second payment is started"))
            }
        }
    }

    // ------------------------------------------------------------ card on terminal (TERM-1)

    /** This device can open Paystack's app for a payment this server made. Asked each time: an app can be removed. */
    private fun opensHere() = startsByOpening(offer, PaystackApp.isHere(this))

    /**
     * Our server makes the payment for this booth's terminal; then this tap opens Paystack's app for it, or, when it
     * is not on this device, the server has pushed it. The same key on a retry: never a second payment.
     */
    private fun startTerminal() {
        val t = ticket ?: return
        val attempt = tap.tap(session.username, t.id, PayMethod.TERMINAL) ?: return
        onTerminal = true
        hideMethods()
        binding.againRow.visibility = View.GONE
        binding.nextButton.visibility = View.GONE
        val opening = opensHere()
        back = null
        binding.message.setText(if (opening) R.string.starting_on_terminal else R.string.sending_to_terminal)
        BackendClient.startTerminal(session, attempt, opening) { reply, outcome ->
            tap.answered(attempt, outcome)
            binding.nextButton.visibility = View.VISIBLE
            when (reply) {
                PayReply.SignInAgain -> openSignIn(ended = true)
                is PayReply.Ok ->
                    if (reply.paymentId == null) showAgain(TERMINAL_START_SERVER_ERROR)
                    else {
                        follow(reply.paymentId, null, resumed = false, terminal = true)
                        if (opening) openPaystack(toOpen(reply.status, reply.terminal, starting = true))
                        // The start already answers with the payment as a poll does: shown now, and asked again at once.
                        show(reply.paymentId, PollReply.Ok(reply.status, reply.ticket, reply.provider, reply.terminal))
                    }
                is PayReply.Refused ->
                    if (reply.pendingPaymentId != null) follow(reply.pendingPaymentId, null, resumed = true, terminal = true)
                    else showAgain(reply.message)
                PayReply.NoConnection -> showAgain(TERMINAL_START_NO_CONNECTION)
                PayReply.ServerError -> showAgain(TERMINAL_START_SERVER_ERROR)
            }
        }
    }

    /**
     * TERM-2: Paystack's app, for one tap and one answer of our server. Not while this screen is behind another one
     * (the tap is long over then): the button stays.
     */
    private fun openPaystack(request: OpenRequest?) {
        if (!lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return
        back = if (request != null && PaystackApp.open(paystack, request)) null else Back.NOT_OPENED
    }

    /** The SAME payment in Paystack's app again. The server is asked first: one that was paid or has ended opens nothing. */
    private fun openPaystackAgain() {
        val id = cardPaymentId ?: return
        if (busy) return
        busy = true
        binding.openPaystackButton.isEnabled = false
        binding.message.setText(R.string.checking_payment)
        BackendClient.checkTerminal(session, id) { reply ->
            busy = false
            binding.openPaystackButton.isEnabled = true
            if (reply == PollReply.SignInAgain) return@checkTerminal openSignIn(ended = true)
            if (cardPaymentId != id) return@checkTerminal
            binding.message.text = ""
            if (reply !is PollReply.Ok) return@checkTerminal run { binding.message.text = PAYSTACK_NOT_REACHED }
            if (reply.status == "PENDING") openPaystack(toOpen(reply.status, reply.terminal, starting = false))
            show(id, reply)
        }
    }

    /**
     * TERM-2: back in this app with a terminal payment open: the server asks Paystack now instead of at its next
     * tick. It opens nothing. No answer here changes nothing: the poll goes on.
     */
    private fun askPaystack() {
        val id = cardPaymentId ?: return
        if (!onTerminal) return
        BackendClient.checkTerminal(session, id) { reply ->
            if (isDestroyed || cardPaymentId != id) return@checkTerminal
            if (reply == PollReply.SignInAgain) return@checkTerminal openSignIn(ended = true)
            if (reply is PollReply.Ok) show(id, reply)
        }
    }

    /** The SAME payment to the terminal once more. The server asks Paystack first, and may answer that it has ended. */
    private fun sendAgain() {
        val id = cardPaymentId ?: return
        if (busy) return
        busy = true
        binding.sendAgainButton.isEnabled = false
        binding.message.setText(R.string.sending_again)
        BackendClient.resendTerminal(session, id) { reply ->
            busy = false
            binding.sendAgainButton.isEnabled = true
            if (reply == ResendReply.SignInAgain) return@resendTerminal openSignIn(ended = true)
            if (cardPaymentId != id) return@resendTerminal
            binding.message.text = resendMessage(reply, opensHere()).orEmpty()
            if (reply is ResendReply.Ok) {
                back = Back.PUSHED
                show(id, reply.payment)
            }
        }
    }

    /**
     * What the server offers here, and (when this screen has just been opened)
     * the operator's own terminal payment, open or just ended. Without an
     * answer it is asked again: an open payment must be found.
     */
    private fun askOptions(resume: Boolean) {
        handler.removeCallbacks(askAgain)
        BackendClient.options(session) { reply ->
            if (isDestroyed) return@options
            if (reply == OptionsReply.SignInAgain) return@options openSignIn(ended = true)
            if (reply is OptionsReply.Ok) {
                offer = reply.terminal
                showOffer()
                if (resume) resume(reply.current)
            }
            if (reply == OptionsReply.NoAnswer && resume) handler.postDelayed(askAgain, POLL_EVERY_MS)
        }
    }

    private fun resume(current: CurrentPayment?) {
        // A payment tapped meanwhile finds the open one by itself (409 names it).
        if (cardPaymentId != null || tap.inFlight) return
        val untouched = ticket == null && !busy && binding.resultCard.visibility != View.VISIBLE
        when (val r = resumeOf(current, seenEnded)) {
            is Resume.Follow -> {
                // Android may have closed this app behind Paystack's: how that one closed is still told, before this answer.
                val told = back
                follow(r.paymentId, null, resumed = true, terminal = true)
                back = told
                show(r.paymentId, PollReply.Ok("PENDING", current?.ticket, null, current?.terminal))
                askPaystack()
            }
            is Resume.Paid -> if (untouched) {
                seenEnded = current?.id
                hideKeyboard()
                showTicket(r.ticket, BoothView.Paid(r.ticket))
            }
            is Resume.Ended -> if (untouched) {
                seenEnded = current?.id
                hideKeyboard()
                showEnded(r.ticket, r.message, r.again)
            }
            Resume.Nothing -> Unit
        }
    }

    // ------------------------------------------------------------ follow a payment (online or terminal)

    /** Follow one payment until the backend says how it ended. */
    private fun follow(paymentId: String, url: String?, resumed: Boolean, terminal: Boolean = false) {
        cardPaymentId = paymentId
        onTerminal = terminal
        back = null
        hideKeyboard()
        binding.resultCard.visibility = View.VISIBLE
        binding.terminalWarning.visibility = View.GONE
        binding.terminalText.visibility = View.GONE
        binding.openPaystackButton.visibility = View.GONE
        binding.sendAgainButton.visibility = View.GONE
        checkoutUrl = checkoutToOpen(url)
        waitStartedAt = SystemClock.elapsedRealtime()
        binding.scanLayout.visibility = View.GONE
        binding.takePaymentButton.visibility = View.GONE
        hideMethods()
        binding.confirmCashButton.visibility = View.GONE
        binding.againRow.visibility = View.GONE
        binding.nextButton.visibility = View.GONE
        binding.cardPanel.visibility = View.VISIBLE
        binding.cancelPaymentButton.visibility = View.GONE
        binding.openCheckoutButton.visibility = if (checkoutUrl != null) View.VISIBLE else View.GONE
        binding.waitingText.text = CardView.Waiting(false, false).text
        binding.transferWarning.visibility = View.GONE
        binding.message.text = if (resumed) getString(R.string.resuming_card) else ""
        if (!resumed && !terminal) openCheckout()
        startPolling()
    }

    /**
     * The gateway's checkout (Paystack, or Monnify's card-or-transfer page), inside the app (CheckoutSheet). Only an address that
     * passes checkoutToOpen() is opened; the sheet checks it again. The booth
     * keeps polling behind the sheet; the sheet decides nothing.
     */
    private fun openCheckout() {
        val url = checkoutToOpen(checkoutUrl) ?: return run { binding.message.setText(R.string.checkout_not_opened) }
        if (sheet?.isShowing == true) return
        sheet = CheckoutSheet.open(this, url) { sheet = null }
    }

    /** The payment reached a resting state (or the screen is going): the sheet goes. */
    private fun closeSheet() {
        forceQuestion?.dismiss()
        forceQuestion = null
        sheet?.dismiss()
        sheet = null
    }

    private fun startPolling() {
        polling = true
        handler.removeCallbacks(poll)
        handler.post(poll)
    }

    private fun stopPolling() {
        polling = false
        handler.removeCallbacks(poll)
    }

    private fun pollOnce() {
        val id = cardPaymentId ?: return stopPolling()
        if (!gate.begin()) return
        BackendClient.payment(session, id) { reply ->
            gate.answered()
            if (!polling) return@payment
            // Another payment is followed by now: its first question waited for this answer.
            if (cardPaymentId != id) return@payment startPolling()
            if (reply == PollReply.SignInAgain) return@payment openSignIn(ended = true)
            if (reply is PollReply.NotFound) {
                endCard(getString(if (onTerminal) R.string.terminal_elsewhere else R.string.card_elsewhere), offerAgain = false)
                return@payment
            }
            val view = show(id, reply)
            if (keepsPolling(view) && polling) {
                handler.removeCallbacks(poll)
                handler.postDelayed(poll, POLL_EVERY_MS)
            }
        }
    }

    /** One answer about the followed payment, on the screen. */
    private fun show(id: String, reply: PollReply): CardView {
        val view = paymentView(reply, SystemClock.elapsedRealtime() - waitStartedAt, back, opensHere())
        if (reply is PollReply.Ok) {
            // The open payment may be the other kind than the button that found it (409): the answer says which.
            onTerminal = reply.terminal != null
            showTransferWarning(reply.provider)
        }
        when (view) {
            is CardView.Waiting -> {
                binding.waitingText.text = view.text
                binding.cancelPaymentButton.visibility = if (view.cancelOffered) View.VISIBLE else View.GONE
                clearPollProblem()
            }
            is CardView.OnTerminal -> {
                // The payment's own ticket (it may be another one than was just scanned).
                (reply as? PollReply.Ok)?.ticket?.let(::showWhich)
                banner(getString(R.string.unpaid), R.color.bad, keepMessage = true)
                binding.waitingText.text = view.waiting.title
                binding.terminalText.text = view.waiting.body
                binding.terminalText.visibility = View.VISIBLE
                binding.terminalWarning.text = TERMINAL_WAIT_WARNING
                binding.terminalWarning.visibility = View.VISIBLE
                binding.openPaystackButton.visibility = if (view.waiting.openAgainOffered) View.VISIBLE else View.GONE
                binding.sendAgainButton.setText(if (view.waiting.opensHere) R.string.send_to_terminal else R.string.send_again)
                binding.sendAgainButton.visibility = if (view.waiting.sendAgainOffered) View.VISIBLE else View.GONE
                binding.cancelPaymentButton.visibility = if (view.waiting.cancelOffered) View.VISIBLE else View.GONE
                clearPollProblem()
            }
            is CardView.Paid -> showPaid(view.ticket)
            is CardView.Ended -> {
                if (onTerminal) seenEnded = id
                val t = (reply as? PollReply.Ok)?.ticket?.takeIf { onTerminal }
                endCard(view.message, offerAgain = view.again)
                if (t != null) showEnded(t, view.message, view.again)
            }
            is CardView.Problem -> binding.message.text = view.message
        }
        return view
    }

    /** A poll answered: an earlier "cannot reach" no longer stands. */
    private fun clearPollProblem() {
        val shown = binding.message.text.toString()
        if (shown == POLL_NO_CONNECTION || shown == POLL_SERVER_ERROR) binding.message.text = ""
    }

    private fun showPaid(t: BoothTicket) {
        if (onTerminal) seenEnded = cardPaymentId
        stopPolling()
        closeSheet()
        cardPaymentId = null
        showTicket(t, BoothView.Paid(t))
    }

    /** A terminal payment that ended without paying this ticket: the ticket as it is now, why, and the ways to pay. */
    private fun showEnded(t: BoothTicket, message: String, again: Boolean) {
        showTicket(t, boothView(t))
        if (!again) return run { binding.message.text = message }
        // An expired or used ticket is refused by its own view; only an unpaid one is offered again.
        if (t.state != "UNPAID") return run { binding.message.text = message }
        binding.takePaymentButton.visibility = View.GONE
        showAgain(message)
    }

    /** TRANSFER-1: the decided warning, while a Monnify payment (card or transfer) waits. */
    private fun showTransferWarning(provider: String?) {
        binding.transferWarning.text = TRANSFER_WAIT_WARNING
        binding.transferWarning.visibility = if (showsTransferWarning(provider)) View.VISIBLE else View.GONE
    }

    private fun endCard(message: String, offerAgain: Boolean) {
        stopPolling()
        closeSheet()
        cardPaymentId = null
        checkoutUrl = null
        binding.cardPanel.visibility = View.GONE
        binding.scanLayout.visibility = View.VISIBLE
        binding.nextButton.visibility = View.VISIBLE
        if (offerAgain) showAgain(message) else binding.message.text = message
    }

    /** After an online or terminal payment ended without paying: a way to pay again (a NEW attempt) or Take cash. */
    private fun showAgain(message: String) {
        binding.message.text = message
        showOffer()
        binding.tryCardAgainButton.setText(if (onTerminal) R.string.pay_online else R.string.try_card_again)
        binding.againRow.visibility = if (ticket != null) View.VISIBLE else View.GONE
    }

    // ------------------------------------------------------------ cancel

    private fun cancel(force: Boolean) {
        val id = cardPaymentId ?: return
        if (busy) return
        busy = true
        binding.cancelPaymentButton.isEnabled = false
        binding.message.setText(R.string.cancelling)
        BackendClient.cancelPayment(session, id, force) { reply ->
            busy = false
            binding.cancelPaymentButton.isEnabled = true
            if (reply == CancelReply.SignInAgain) return@cancelPayment openSignIn(ended = true)
            // A poll saw it end while this was on its way: that is on the screen already.
            if (cardPaymentId != id) return@cancelPayment
            when (val view = cancelView(reply, onTerminal)) {
                is CancelView.Ended -> {
                    if (onTerminal) seenEnded = id
                    endCard(view.message, offerAgain = true)
                }
                is CancelView.Paid -> showPaid(view.ticket)
                is CancelView.StillWaiting -> binding.message.text = view.message
                is CancelView.ConfirmForce -> {
                    binding.message.text = view.warning
                    if (isFinishing || isDestroyed) return@cancelPayment
                    forceQuestion = AlertDialog.Builder(this)
                        .setTitle(R.string.cannot_confirm_title)
                        .setMessage(view.warning)
                        .setPositiveButton(R.string.cancel_anyway) { _, _ -> if (cardPaymentId == id) cancel(force = true) }
                        .setNegativeButton(R.string.keep_waiting, null)
                        .show()
                }
            }
        }
    }

    companion object {
        /** TERM-1: the ended terminal payment this run of the app has already shown (its id only, in memory only). */
        private var seenEnded: String? = null
    }
}
