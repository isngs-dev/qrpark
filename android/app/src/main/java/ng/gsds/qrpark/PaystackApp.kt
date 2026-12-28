package ng.gsds.qrpark

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContract

/**
 * TERM-2: the only file that knows Paystack's terminal app. It opens it for a
 * payment request OUR SERVER made (https://paystack.com/docs/terminal/custom-apps/,
 * "Building an intent" and "Accept payment"; written new, Paystack's sample is
 * not copied). When and with what: TerminalRules.kt.
 *
 * What goes out: the server's amount and the request's reference (OpenRequest),
 * nothing else. What comes back: the result code only. The answer's contents
 * are never read, so no card data and no "paid" from the device can enter here.
 */
object PaystackApp {
    private const val PACKAGE = "com.paystack.pos"
    private const val EXTRA_TRANSACT = "com.paystack.pos.TRANSACT"

    private fun intent() = Intent(Intent.ACTION_VIEW).setPackage(PACKAGE)

    /** Installed, enabled and able to take it. Needs the manifest's queries entry on Android 11 and later. */
    fun isHere(context: Context): Boolean = intent().resolveActivity(context.packageManager) != null

    /** False: Android would not open it. */
    fun open(launcher: ActivityResultLauncher<OpenRequest>, request: OpenRequest): Boolean = try {
        launcher.launch(request)
        true
    } catch (_: ActivityNotFoundException) {
        false
    } catch (_: SecurityException) {
        false
    }

    object Contract : ActivityResultContract<OpenRequest, Back>() {
        override fun createIntent(context: Context, input: OpenRequest): Intent = intent().putExtra(EXTRA_TRANSACT, transactionJson(input))

        /** [intent] is deliberately not looked at. */
        override fun parseResult(resultCode: Int, intent: Intent?): Back = backOf(resultCode)
    }
}
