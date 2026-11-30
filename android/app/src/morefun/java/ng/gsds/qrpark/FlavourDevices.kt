package ng.gsds.qrpark

import android.app.Activity
import android.content.Context
import android.content.Intent
import ng.gsds.qrpark.morefun.MorefunDevice
import ng.gsds.qrpark.morefun.MorefunTicketPrinter

/**
 * The morefun build (MORE-1, Paystack's Morefun debug terminal): the YSDK
 * printer, but only once the terminal's print service has resolved and its
 * login succeeded (MorefunDevice). Until then, and on any other phone, the
 * app behaves as the standard build: Android printing. Scanning is CameraX
 * only, here as everywhere: there is no YSDK scanner.
 */
object FlavourDevices : DeviceExtras {
    override fun prepare(context: Context) = MorefunDevice.prepare(context)

    override fun printer(activity: Activity): TicketPrinter? =
        if (MorefunDevice.printerReady) MorefunTicketPrinter(activity) else null

    /** CameraX only: no YSDK scan call. */
    override fun scanIntent(context: Context): Intent? = null

    override fun printScreenClosed() = MorefunDevice.logout()

    /** Debug builds only: the last print's login, printImage and listener codes. Numbers, never a token. */
    override fun printDebugLine(): String? =
        if (BuildConfig.DEBUG) terminalDebugLine(MorefunDevice.lastLogin, MorefunDevice.lastStart, MorefunDevice.lastResult) else null
}
