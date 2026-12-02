package ng.gsds.qrpark

import android.app.Activity
import android.content.Context
import android.content.Intent
import ng.gsds.qrpark.moniepoint.MoniepointDevice
import ng.gsds.qrpark.moniepoint.MoniepointTicketPrinter

/**
 * The moniepoint build (MONI-1, Moniepoint's P8 debug terminal): the
 * terminal's printer through its print broadcast, but only when exactly one
 * package answers the print action (MoniepointDevice). Otherwise, and on any
 * other phone, the app behaves as the standard build: Android printing.
 * Scanning is CameraX only. No Moniepoint SDK code (option B).
 */
object FlavourDevices : DeviceExtras {
    /** Nothing to start: the receiver is looked up at each print. */
    override fun prepare(context: Context) = Unit

    override fun printer(activity: Activity): TicketPrinter? =
        if (MoniepointDevice.receiverPackage(activity) != null) MoniepointTicketPrinter(activity) else null

    /** CameraX only. */
    override fun scanIntent(context: Context): Intent? = null

    /** No session to end. */
    override fun printScreenClosed() = Unit

    /** Debug builds only: receivers found and payload size. Numbers, never a token, a package or the payload. */
    override fun printDebugLine(): String? =
        if (BuildConfig.DEBUG) broadcastDebugLine(MoniepointDevice.lastReceivers, MoniepointDevice.lastPayloadChars) else null
}
