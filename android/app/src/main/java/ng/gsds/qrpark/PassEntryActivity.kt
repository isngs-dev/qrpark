package ng.gsds.qrpark

import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import ng.gsds.qrpark.databinding.ActivityPassEntryBinding

/**
 * PASS-3: Pass entry, opened from the entry screen's "Scan pass". The exit
 * screen's pieces: the masked scan field (wedge, camera or the device's own scanner;
 * a scan only fills it, Enter never submits), Record entry and Check (one
 * request at a time, never retried by itself), the answer in large type and
 * colour, the plate to compare, and Next.
 *
 * Every decision about what is shown is in PassRules.kt: green "Pass — let
 * in" only for the backend's PASS_IN; grey "Cannot verify — do not let in"
 * on no connection, a refusal, 503 or 5xx. No sound, no torch. The scanned
 * text is held in memory only and never shown, stored or logged.
 */
class PassEntryActivity : AppCompatActivity(), ScanScreen, ScanKeyScreen {

    private lateinit var binding: ActivityPassEntryBinding
    private lateinit var session: Session
    override lateinit var scanKeys: ScannerKeys
    private val flow = PassEntryFlow()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityPassEntryBinding.inflate(layoutInflater)
        setContentView(binding.root)
        binding.root.padForSystemBars()
        session = Session(this)
        if (!session.isSignedIn) return openSignIn(ended = false)
        if (!session.mode.opensEntry) return openHome(session)
        scanKeys = ScannerKeys(this)

        binding.whoWhere.text = getString(R.string.signed_in_as, session.name, session.gateName)
        binding.site.text = session.siteName
        binding.scanField.enterNeverSubmits()
        binding.cameraButton.visibility = if (scannerKind(this) == ScannerKind.CAMERA) View.VISIBLE else View.GONE

        binding.recordButton.setOnClickListener { record() }
        binding.checkButton.setOnClickListener { check() }
        binding.cameraButton.setOnClickListener { startActivity(ticketScanIntent(this)) }
        binding.nextButton.setOnClickListener { next() }
        binding.backButton.setOnClickListener { finish() }
        binding.scanField.requestFocus()
    }

    override fun onResume() {
        super.onResume()
        if (!::scanKeys.isInitialized) return
        ScanHand.take()?.let { deliverScan(scanTarget, it) }
    }

    override fun onPause() {
        super.onPause()
        if (::scanKeys.isInitialized) scanKeys.stop()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean =
        (::scanKeys.isInitialized && scanKeys.dispatch(event)) || super.dispatchKeyEvent(event)

    private val scanTarget = object : ScanTarget {
        override var text: String
            get() = binding.scanField.text?.toString().orEmpty()
            set(value) {
                binding.scanField.setText(value)
                binding.scanField.setSelection(value.length)
                binding.scanField.requestFocus()
            }

        /** A scan never calls it: the operator taps Record entry. */
        override fun submit() = record()
    }

    override fun scanField(): ScanTarget? = scanTarget

    private fun scanned(): String = binding.scanField.text?.toString()?.trim().orEmpty()

    /** One request at a time; never retried by itself. */
    private fun record() {
        val text = scanned()
        if (text.isEmpty()) return run { binding.detail.setText(R.string.nothing_to_scan) }
        if (!flow.tapRecord(text)) return
        busy(true)
        BackendClient.entry(session, text) { reply ->
            busy(false)
            if (reply == CheckReply.SignInAgain) return@entry openSignIn(ended = true)
            show(flow.onReply(reply))
        }
    }

    /** Read-only. A pass gets the pass words; a ticket the ticket's (CheckView.kt). */
    private fun check() {
        val text = scanned()
        if (text.isEmpty()) return run { binding.detail.setText(R.string.nothing_to_scan) }
        if (!flow.tapCheck(text)) return
        busy(true)
        BackendClient.check(session, text) { reply ->
            busy(false)
            flow.onCheckReply()
            if (reply == CheckReply.SignInAgain) return@check openSignIn(ended = true)
            if (isPassAnswer(reply) || reply !is CheckReply.Result) {
                val view = if (reply is CheckReply.Result) passCheckView(reply) else passEntryView(reply)
                showPass(view, binding.banner, binding.note, binding.plate, binding.detail)
            } else {
                val view = checkView(reply)
                binding.banner.text = view.title
                binding.banner.setBackgroundColor(
                    ContextCompat.getColor(
                        this,
                        when (view.tone) {
                            Tone.GOOD -> R.color.good
                            Tone.BAD -> R.color.bad
                            Tone.GREY -> R.color.muted
                        },
                    ),
                )
                binding.banner.visibility = View.VISIBLE
                binding.detail.text = view.detail.orEmpty()
            }
            binding.nextButton.visibility = View.VISIBLE
        }
    }

    private fun show(view: PassView) {
        showPass(view, binding.banner, binding.note, binding.plate, binding.detail)
        // After "Cannot verify" the (masked) scan stays for Record entry again; otherwise it goes.
        if (!flow.keepsField(view)) binding.scanField.text = null
        binding.nextButton.visibility = View.VISIBLE
    }

    private fun busy(on: Boolean) {
        binding.recordButton.isEnabled = !on
        binding.checkButton.isEnabled = !on
        if (on) {
            binding.banner.visibility = View.GONE
            hidePassExtras(binding.note, binding.plate)
            binding.detail.setText(R.string.checking)
        }
    }

    /** Next: clear the screen and refocus the field. */
    private fun next() {
        flow.next()
        binding.scanField.text = null
        binding.banner.visibility = View.GONE
        hidePassExtras(binding.note, binding.plate)
        binding.detail.text = ""
        binding.nextButton.visibility = View.GONE
        binding.scanField.requestFocus()
    }
}
