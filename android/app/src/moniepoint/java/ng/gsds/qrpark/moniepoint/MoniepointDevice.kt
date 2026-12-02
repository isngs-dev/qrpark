package ng.gsds.qrpark.moniepoint

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import ng.gsds.qrpark.terminalReceiver

/**
 * MONI-1: whether this device is a Moniepoint P8 whose POS app takes print
 * broadcasts - found at run time, never from the model or a package name
 * (CLAUDE.md, Devices):
 *
 * the print action ([MoniepointPrintBroadcast.ACTION]) must be answered by a
 * broadcast receiver of exactly ONE package (terminalReceiver). None: not a
 * P8, and the app behaves as the standard build. Several: ambiguous, and the
 * same. Asked again at every print, so a POS app that appears or goes away is
 * seen at the next tap.
 *
 * No Moniepoint SDK: nothing is initialised, no terminal data is read, no
 * receiver is registered. Nothing is logged.
 */
object MoniepointDevice {

    /** The last print's figures, for the debug-only line: numbers only. */
    @Volatile var lastReceivers: Int? = null
        internal set
    @Volatile var lastPayloadChars: Int? = null
        internal set

    /** The package answering the print action, when exactly one does; else null. */
    fun receiverPackage(context: Context): String? {
        val packages = try {
            val pm = context.applicationContext.packageManager
            val intent = Intent(MoniepointPrintBroadcast.ACTION)
            val found = if (Build.VERSION.SDK_INT >= 33) {
                pm.queryBroadcastReceivers(intent, PackageManager.ResolveInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.queryBroadcastReceivers(intent, 0)
            }
            found.mapNotNull { it.activityInfo?.packageName }
        } catch (_: Throwable) {
            emptyList()
        }
        lastReceivers = packages.distinct().size
        return terminalReceiver(packages)
    }

    /** A new print: forget the last one's figures (the receiver count is set again at once). */
    internal fun clearLast() {
        lastPayloadChars = null
    }
}
