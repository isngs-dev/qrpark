package ng.gsds.qrpark

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.Locale

/**
 * PASS-3: what the gate screens show for a pass (docs/api.md, "Scans: the
 * gates"; the C2 table of the PASS-3 plan). No Android here but the string
 * ids: every word is in strings.xml (PassRulesTest renders them from there).
 *
 * The rules above the others:
 * - Green "let in" only for the backend's PASS_IN; green "allow exit" only for
 *   PASS_OUT and PASS_OUT_FLAGGED (exit never traps a car: the backend has let
 *   it out and reported it; the amber note carries the report).
 * - DUPLICATE_EXIT is "Exit already recorded at hh:mm": green, never red.
 * - No connection, a 5xx, a 503, a refusal or a result this app does not
 *   know is grey "Cannot verify" — at entry "do not let in", at exit "do not
 *   let out" (ExitRules.kt) — and never green. No retry by itself.
 * - The booth never offers Take payment for a pass.
 * - An operator sees the five fields only: name, category, plate, vehicle
 *   type, valid until. The reply has no others to read.
 */

/** What an operator may see of a pass (the reply's `pass` object). */
data class PassSummary(
    val holderName: String,
    val customerCategory: String,
    val plate: String,
    val vehicleType: String,
    /** A Lagos date, "YYYY-MM-DD", or null. */
    val validUntil: String?,
)

/** The extra fields of a pass answer (docs/api.md). Each is null when the answer has none. */
data class PassExtra(
    val flag: String? = null,
    val alsoExpired: Boolean = false,
    val previousExitAt: String? = null,
    val previousExitGate: String? = null,
    val enteredAt: String? = null,
    val entryGate: String? = null,
    val insideSince: String? = null,
    val insideByYou: Boolean = false,
    val inside: Boolean? = null,
    val validUntil: String? = null,
    val validFrom: String? = null,
)

/** A string from strings.xml and its arguments. */
data class Words(val id: Int, val args: List<String> = emptyList())

enum class PassTone { GREEN, RED, GREY }

enum class PassKind {
    PASS_IN, PASS_INSIDE, PASS_EXPIRED, PASS_CANCELLED, NOT_A_PASS, NOT_FOUND, INVALID_QR,
    PASS_OUT, OUT_EXPIRED, OUT_NO_ENTRY, OUT_DUPLICATE, OUT_REPORTED,
    PASS_OK, CHECK_EXPIRED, CHECK_CANCELLED,
    BOOTH_PASS, CANNOT_VERIFY,
}

data class PassView(
    val tone: PassTone,
    val title: Words,
    /** The amber note (pending / pending_wash): only on a let-out that is reported. */
    val note: Words? = null,
    /** The plate in large type, to compare with the car. */
    val plate: Words? = null,
    val lines: List<Words> = emptyList(),
    val kind: PassKind,
)

/** The results that only a pass (or a ticket at the pass entry) gets: these go to PassRules, the rest to the ticket rules. */
fun isPassAnswer(reply: CheckReply): Boolean =
    reply is CheckReply.Result && (reply.result.startsWith("PASS_") || reply.result == "NOT_A_PASS")

private val LAGOS: ZoneId = ZoneId.of("Africa/Lagos")
private val DAY_SHOWN: DateTimeFormatter = DateTimeFormatter.ofPattern("dd MMM yyyy", Locale.UK)
private val CLOCK_SHOWN: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm", Locale.UK).withZone(LAGOS)

/** A Lagos date "2027-03-08" as "08 Mar 2027"; null if absent or unreadable. */
fun passDay(day: String?): String? = try {
    day?.let { DAY_SHOWN.format(LocalDate.parse(it)) }
} catch (_: DateTimeParseException) {
    null
}

/** The backend's UTC instant as a Lagos time of day, "16:33"; null if absent or unreadable. */
fun passClock(iso: String?): String? = try {
    iso?.let { CLOCK_SHOWN.format(Instant.parse(it)) }
} catch (_: DateTimeParseException) {
    null
}

private fun w(id: Int, vararg args: String) = Words(id, args.toList())

private fun plain(text: String?) = text?.takeIf { it.isNotBlank() }?.let { w(R.string.plain, it) }

private fun validUntil(day: String?) = passDay(day)?.let { w(R.string.valid_until, it) }

/** name · category · vehicle type · valid until (the plate is shown on its own, large). */
private fun fullLines(p: PassSummary?): List<Words> =
    listOfNotNull(plain(p?.holderName), plain(p?.customerCategory), plain(p?.vehicleType), validUntil(p?.validUntil))

private fun nameLine(p: PassSummary?) = listOfNotNull(plain(p?.holderName))

private fun plateOf(p: PassSummary?) = p?.plate?.takeIf { it.isNotBlank() }?.let { w(R.string.compare_plate, it) }

private fun grey(title: Int, vararg lines: Words) = PassView(PassTone.GREY, w(title), lines = lines.toList(), kind = PassKind.CANNOT_VERIFY)

// ------------------------------------------------------------------ entry

/** The answer to Record entry (POST /scans/entry). */
fun passEntryView(reply: CheckReply): PassView = when (reply) {
    CheckReply.NoConnection -> grey(R.string.cannot_verify_entry_no_connection, w(R.string.do_not_let_in))
    CheckReply.ServerError, CheckReply.SignInAgain -> grey(R.string.cannot_verify_entry, w(R.string.do_not_let_in))
    is CheckReply.Refused -> PassView(PassTone.GREY, w(R.string.plain, reply.message), lines = listOf(w(R.string.do_not_let_in)), kind = PassKind.CANNOT_VERIFY)
    is CheckReply.Result -> {
        val p = reply.pass
        val x = reply.passExtra ?: PassExtra()
        when (reply.result) {
            "PASS_IN" -> PassView(PassTone.GREEN, w(R.string.pass_in), plate = plateOf(p), lines = fullLines(p), kind = PassKind.PASS_IN)
            "PASS_INSIDE" -> {
                val since = passClock(x.insideSince)
                PassView(
                    PassTone.RED, w(R.string.pass_inside), plate = plateOf(p),
                    lines = listOfNotNull(
                        since?.let { w(R.string.inside_since, it, x.entryGate ?: "?") },
                        if (x.insideByYou) w(R.string.inside_went_through) else null,
                        w(R.string.send_to_office),
                    ) + nameLine(p),
                    kind = PassKind.PASS_INSIDE,
                )
            }
            "PASS_EXPIRED" -> PassView(
                PassTone.RED, w(R.string.pass_expired_entry), plate = plateOf(p),
                lines = listOfNotNull(
                    validUntil(x.validUntil ?: p?.validUntil),
                    passDay(x.validFrom)?.let { w(R.string.valid_from, it) },
                    w(R.string.send_to_office),
                ) + nameLine(p),
                kind = PassKind.PASS_EXPIRED,
            )
            "PASS_CANCELLED" -> PassView(PassTone.RED, w(R.string.pass_cancelled_entry), plate = plateOf(p), lines = listOf(w(R.string.send_to_office)) + nameLine(p), kind = PassKind.PASS_CANCELLED)
            "NOT_A_PASS" -> PassView(PassTone.GREY, w(R.string.not_a_pass), lines = listOf(w(R.string.nothing_recorded)), kind = PassKind.NOT_A_PASS)
            "NOT_FOUND" -> PassView(PassTone.RED, w(R.string.pass_not_found_entry), kind = PassKind.NOT_FOUND)
            "INVALID_QR" -> PassView(PassTone.RED, w(R.string.not_our_pass_entry), kind = PassKind.INVALID_QR)
            else -> grey(R.string.cannot_verify_entry, w(R.string.do_not_let_in))
        }
    }
}

// ------------------------------------------------------------------ exit

/**
 * The answer to Validate for a pass (POST /scans/exit). Only called for a pass
 * answer (isPassAnswer); every other answer, no connection included, stays
 * with exitView (ExitRules.kt: grey "Cannot verify", "do not let out").
 */
/** The backend's alsoExpired on a no-entry or second exit: the operator is told the pass has expired too. */
private fun alsoExpired(x: PassExtra, p: PassSummary?): List<Words> =
    if (!x.alsoExpired) emptyList()
    else listOf(passDay(p?.validUntil)?.let { w(R.string.out_also_expired, it) } ?: w(R.string.out_also_expired_no_date))

fun passExitView(reply: CheckReply): PassView {
    val r = reply as? CheckReply.Result ?: return grey(R.string.plain_cannot_verify_exit, w(R.string.do_not_let_out))
    val p = r.pass
    val x = r.passExtra ?: PassExtra()
    return when (r.result) {
        "PASS_OUT" -> PassView(PassTone.GREEN, w(R.string.pass_out), plate = plateOf(p), lines = fullLines(p), kind = PassKind.PASS_OUT)
        "PASS_OUT_FLAGGED" -> when (x.flag) {
            "DUPLICATE_EXIT" -> PassView(
                PassTone.GREEN,
                passClock(x.previousExitAt)?.let { w(R.string.out_duplicate, it) } ?: w(R.string.out_duplicate_unknown),
                note = x.previousExitGate?.let { w(R.string.out_duplicate_line, it) } ?: w(R.string.out_duplicate_line_no_gate),
                plate = plateOf(p), lines = alsoExpired(x, p) + nameLine(p), kind = PassKind.OUT_DUPLICATE,
            )
            "EXPIRED" -> PassView(
                PassTone.GREEN, w(R.string.pass_out),
                note = passDay(p?.validUntil)?.let { w(R.string.out_expired_note, it) } ?: w(R.string.out_expired_note_no_date),
                plate = plateOf(p), lines = nameLine(p), kind = PassKind.OUT_EXPIRED,
            )
            "NO_OPEN_ENTRY" -> PassView(PassTone.GREEN, w(R.string.pass_out), note = w(R.string.out_no_entry_note), plate = plateOf(p), lines = alsoExpired(x, p) + nameLine(p), kind = PassKind.OUT_NO_ENTRY)
            // The backend let it out and reported it; a flag this app does not know still lets out.
            else -> PassView(PassTone.GREEN, w(R.string.pass_out), note = w(R.string.out_reported_note), plate = plateOf(p), lines = nameLine(p), kind = PassKind.OUT_REPORTED)
        }
        else -> grey(R.string.plain_cannot_verify_exit, w(R.string.do_not_let_out))
    }
}

// ------------------------------------------------------------------ check and booth

/** The answer to Check for a pass (POST /scans/check), in every mode but the booth. Read-only. */
fun passCheckView(reply: CheckReply): PassView {
    val r = reply as? CheckReply.Result ?: return grey(R.string.plain_cannot_verify)
    val p = r.pass
    val x = r.passExtra ?: PassExtra()
    return when (r.result) {
        "PASS_OK" -> PassView(
            PassTone.GREEN, w(R.string.pass_ok), plate = plateOf(p),
            lines = listOfNotNull(
                if (x.inside == true) passClock(x.insideSince)?.let { w(R.string.inside_since, it, x.entryGate ?: "?") } else w(R.string.pass_outside),
            ) + fullLines(p),
            kind = PassKind.PASS_OK,
        )
        "PASS_EXPIRED" -> PassView(
            PassTone.RED, w(R.string.pass_expired_check), plate = plateOf(p),
            lines = listOfNotNull(validUntil(x.validUntil ?: p?.validUntil), passDay(x.validFrom)?.let { w(R.string.valid_from, it) }) + nameLine(p),
            kind = PassKind.CHECK_EXPIRED,
        )
        "PASS_CANCELLED" -> PassView(PassTone.RED, w(R.string.pass_cancelled_check), plate = plateOf(p), lines = nameLine(p), kind = PassKind.CHECK_CANCELLED)
        else -> grey(R.string.plain_cannot_verify)
    }
}

/** The booth's Check of a pass: never a payment. Grey, name and plate, nothing to take. */
fun boothPassView(reply: CheckReply): PassView {
    val r = reply as? CheckReply.Result ?: return grey(R.string.plain_cannot_verify)
    return when (r.result) {
        "PASS_OK", "PASS_EXPIRED", "PASS_CANCELLED" ->
            PassView(PassTone.GREY, w(R.string.pass_holder_booth), plate = plateOf(r.pass), lines = nameLine(r.pass), kind = PassKind.BOOTH_PASS)
        else -> grey(R.string.plain_cannot_verify)
    }
}

// ------------------------------------------------------------------ the entry screen's requests

/**
 * The pass entry screen's requests (Record entry or Check): one at a time,
 * never a retry by itself. After grey "Cannot verify" the operator taps Record
 * entry again; the backend answers PASS_INSIDE with insideByYou if the first
 * one went through.
 */
class PassEntryFlow {
    var inFlight = false
        private set

    /** Always null: no automatic retry. Kept so a test can say so. */
    val pendingRetry: String? = null

    fun tapRecord(scanned: String): Boolean = start(scanned)

    fun tapCheck(scanned: String): Boolean = start(scanned)

    private fun start(scanned: String): Boolean {
        if (inFlight || scanned.isBlank()) return false
        inFlight = true
        return true
    }

    fun onReply(reply: CheckReply): PassView {
        inFlight = false
        return passEntryView(reply)
    }

    fun onCheckReply() {
        inFlight = false
    }

    /** The (masked) scan stays in the field only after "Cannot verify", for Record entry again. */
    fun keepsField(view: PassView): Boolean = view.kind == PassKind.CANNOT_VERIFY

    fun next() {
        inFlight = false
    }
}
