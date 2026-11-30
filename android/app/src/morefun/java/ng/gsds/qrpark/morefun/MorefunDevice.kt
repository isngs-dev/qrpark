package ng.gsds.qrpark.morefun

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.content.pm.PackageManager
import com.morefun.yapi.engine.DeviceServiceEngine
import ng.gsds.qrpark.terminalLoginOk
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Whether this device's YSDK print service answers - found at run time, never
 * from the model or a package name (CLAUDE.md, Devices; MORE-1):
 *
 * 1. The service action [SERVICE_ACTION] must resolve (PackageManager
 *    resolveService). On any other phone it does not, no YSDK class is
 *    touched, and the app behaves as the standard build.
 * 2. We bind to whichever package answers that action, log in in PAD mode
 *    (workmode 0) - never payment mode - and ask for the multiple-app
 *    printer. Login 0 or 2 and a printer: ready. Then we log out again; the
 *    ticket screen logs in when it prints and out when it closes.
 *
 * Only DeviceServiceEngine login, logout, getDevInfo and getMultipleAppPrinter
 * are used (the APK guard's allow-list). Every engine call runs on [sdkThread],
 * in order, never on the main thread. Nothing is logged; an exception's text
 * is dropped.
 */
object MorefunDevice {

    /** The YSDK service's action, as its manual declares it. */
    const val SERVICE_ACTION = "com.morefun.ysdk.service"

    /** login's bundle field for the work mode, and PAD mode, the only mode we use (1 is payment mode: never). */
    private const val WORKMODE_FIELD = "workmode"
    const val WORKMODE_PAD = 0

    /** Reserved label required by login; PAD mode uses no keys. */
    const val LOGIN_BUSINESS_ID = "00000000"

    private enum class State { UNKNOWN, CHECKING, READY, ABSENT }

    @Volatile private var state = State.UNKNOWN
    @Volatile private var engine: DeviceServiceEngine? = null
    @Volatile private var loggedIn = false

    /** The last print's three answers, for the debug-only line on the ticket screen. */
    @Volatile var lastLogin: Int? = null
        private set
    @Volatile var lastStart: Int? = null
        internal set
    @Volatile var lastResult: Int? = null
        internal set

    /** The one thread every YSDK call runs on, in order. */
    val sdkThread: ExecutorService = Executors.newSingleThreadExecutor()

    val printerReady get() = state == State.READY && engine != null

    fun engine(): DeviceServiceEngine? = if (state == State.READY) engine else null

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            val e = try {
                binder?.let { DeviceServiceEngine.Stub.asInterface(it) }
            } catch (_: Throwable) {
                null
            }
            if (e == null) {
                state = State.ABSENT
                return
            }
            sdkThread.execute {
                val ready = try {
                    val ok = loginOnSdkThread(e)
                    val printer = ok && e.getMultipleAppPrinter() != null && e.getDevInfo() != null
                    logoutOnSdkThread(e)
                    printer
                } catch (_: Throwable) {
                    false
                }
                engine = e
                state = if (ready) State.READY else State.ABSENT
            }
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            // The service went away: back to the standard behaviour until it is found again.
            engine = null
            loggedIn = false
            state = State.UNKNOWN
        }
    }

    /** Called on the main thread. Idempotent: the first call decides, later ones return at once. */
    fun prepare(context: Context) {
        if (state != State.UNKNOWN) return
        state = State.CHECKING
        val app = context.applicationContext
        val intent = Intent(SERVICE_ACTION)
        val resolved = try {
            if (Build.VERSION.SDK_INT >= 33) {
                app.packageManager.resolveService(intent, PackageManager.ResolveInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                app.packageManager.resolveService(intent, 0)
            }
        } catch (_: Throwable) {
            null
        }
        val pkg = resolved?.serviceInfo?.packageName
        if (pkg == null) {
            state = State.ABSENT
            return
        }
        val bound = try {
            app.bindService(intent.setPackage(pkg), connection, Context.BIND_AUTO_CREATE)
        } catch (_: Throwable) {
            false
        }
        if (!bound) state = State.ABSENT
    }

    /** On [sdkThread] only. Logs in in PAD mode unless already in; true when signed in. */
    internal fun loginOnSdkThread(e: DeviceServiceEngine): Boolean {
        if (loggedIn) return true
        val code = try {
            e.login(Bundle().apply { putInt(WORKMODE_FIELD, WORKMODE_PAD) }, LOGIN_BUSINESS_ID)
        } catch (_: Throwable) {
            null
        }
        lastLogin = code
        loggedIn = terminalLoginOk(code)
        return loggedIn
    }

    private fun logoutOnSdkThread(e: DeviceServiceEngine) {
        if (!loggedIn) return
        try {
            e.logout()
        } catch (_: Throwable) {
        }
        loggedIn = false
    }

    /** The ticket screen closed: log out, after any print still queued on the SDK thread. */
    fun logout() {
        val e = engine ?: return
        sdkThread.execute { logoutOnSdkThread(e) }
    }

    /** A new print: forget the last one's answers. */
    internal fun clearLast() {
        lastLogin = null
        lastStart = null
        lastResult = null
    }
}
