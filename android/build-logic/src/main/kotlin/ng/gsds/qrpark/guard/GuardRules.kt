package ng.gsds.qrpark.guard

/**
 * What the app's code may and may not refer to, checked on the built APK
 * (MINO-1, MORE-1; CLAUDE.md "Nexgo devices" and "Paystack's Morefun debug
 * terminal").
 *
 *  - Each vendor's SDK only through that vendor's allow-list ([Vendor.allowed]),
 *    and only in that vendor's own build: a Nexgo reference in the morefun
 *    build, or a Morefun one in the nexgo build, fails; the standard build
 *    may reference no vendor at all.
 *  - FORBIDDEN in our code, by category, so the report says why: each
 *    vendor's card, PIN, EMV, key, system, network, log and scanner parts,
 *    and in plain Android: system control, process exec, dynamic code and
 *    reflection, and logging.
 *  - The vendor adapter packages also may not open a network connection: the
 *    app's own HTTPS client lives elsewhere.
 *  - Library classes (AndroidX, CameraX, zxing, Kotlin) never touch a vendor SDK.
 *  - Permissions: exactly the app's own set, in every build.
 *
 * MONI-1 (option B): the moniepoint build holds NO Moniepoint SDK code at all
 * (empty allow-list, and no Moniepoint class may sit in any APK); it sends the
 * terminal's print broadcast itself. Its only vendor string is that action.
 *
 * Adapted from C:\Dev\qrpark-n86-probe build-logic/.../GuardRules.kt (N86-1).
 */
object GuardRules {

    data class Forbidden(val category: String, val owner: String, val member: String? = null) {
        fun matches(r: Ref) = r.kind != RefKind.STRING &&
            (if (owner.endsWith("/")) r.owner.startsWith(owner) else r.owner == owner) &&
            (member == null || r.member == member)
    }

    /** One vendor: the build flavour it belongs to, its packages, what our code may use, what is named forbidden. */
    class Vendor(
        val flavor: String,
        val prefixes: List<String>,
        /** owner -> members our code may use ("" = the type itself, "*" = any member). */
        val allowed: Map<String, Set<String>>,
        /** Strings our code may hold that name this vendor (presence checks, the service action). */
        val allowedStrings: Set<String>,
        val forbidden: List<Forbidden>,
        /** Our adapters for this vendor: stricter, no network either. */
        val adapterPackage: String,
        /**
         * A call our adapter is known to make ("owner.member"): if the scan does
         * not see it, the scan is blind. A vendor SDK call, or (MONI-1, no SDK)
         * a plain Android call made from [adapterPackage].
         */
        val knownCall: String,
        /** Permissions this build alone may add to the app's own set (MONI-1). */
        val extraPermissions: Set<String> = emptySet(),
        /** False when even this vendor's own build may hold none of its classes (MONI-1, option B). */
        val classesAllowedInApk: Boolean = true,
    )

    // ------------------------------------------------ Nexgo (MINO-1)

    private const val NX = "com/nexgo/oaf/apiv3/"

    private fun nexgoEngine(category: String, vararg members: String) =
        members.map { Forbidden(category, "${NX}DeviceEngine", it) }

    val NEXGO = Vendor(
        flavor = "nexgo",
        prefixes = listOf("com/nexgo/", "com/xgd/", "com/xinguodu/", "com/srt/", "com/example/libtr34/"),
        allowed = mapOf(
            "${NX}APIProxy" to setOf("getDeviceEngine"),
            "${NX}DeviceEngine" to setOf("", "getDeviceInfo", "getPrinter", "getScanner"),
            "${NX}DeviceInfo" to setOf(""),
            "${NX}device/printer/Printer" to setOf("", "initPrinter", "getStatus", "appendImage", "feedPaper", "startPrint"),
            "${NX}device/printer/OnPrintListener" to setOf("", "onPrintResult"),
            "${NX}device/printer/AlignEnum" to setOf("*"),
            "${NX}device/scanner/Scanner" to setOf("", "initScanner", "startScan", "stopScan"),
            "${NX}device/scanner/ScannerCfgEntity" to setOf("", "<init>", "setUsedFrontCcd", "setBulkMode", "setAutoFocus"),
            "${NX}device/scanner/OnScannerListener" to setOf("", "onInitResult", "onScannerResult"),
            "${NX}SdkResult" to setOf("*"),
        ),
        allowedStrings = setOf("com.xgd.possystemservice"),
        forbidden = buildList {
            add(Forbidden("CARD", "${NX}card/"))
            add(Forbidden("CARD", "${NX}device/reader/"))
            addAll(nexgoEngine("CARD",
                "getCardReader", "getCPUCardHandler", "getM1CardHandler", "getMemoryCardHandler",
                "getDesfireHandler", "getUltralightCCardHandler", "getRf15693CardHandler",
                "getUltralightEV1CardHandler", "getUltralightCardHandler", "getNTAGCardHandler",
                "getM1PlusCardHandler", "getCardEmulationHandler", "getMifareSamCardHandler"))
            add(Forbidden("PIN", "${NX}device/pinpad/"))
            add(Forbidden("PIN", "${NX}device/extpinpad/"))
            add(Forbidden("PIN", "${NX}device/numberkeyborad/"))
            addAll(nexgoEngine("PIN", "getPinPad", "getExtPinPad", "getNumberKeyborad"))
            add(Forbidden("EMV", "${NX}emv/"))
            addAll(nexgoEngine("EMV", "getEmvHandler", "getEmvHandler2"))
            add(Forbidden("KEY", "${NX}hsm/"))
            add(Forbidden("KEY", "com/example/libtr34/"))
            add(Forbidden("KEY", "${NX}DeviceInfo", "getKsn"))
            addAll(nexgoEngine("KEY", "getHSMDevice"))
            add(Forbidden("SYSTEM", "${NX}platform/"))
            addAll(nexgoEngine("SYSTEM", "getPlatform", "installApp", "uninstallApp", "setSystemClock"))
            add(Forbidden("SYSTEM", "com/xgd/smartpos/manager/"))
        },
        adapterPackage = "ng/gsds/qrpark/nexgo/",
        knownCall = "${NX}APIProxy.getDeviceEngine",
    )

    // ------------------------------------------------ Morefun YSDK (MORE-1)

    private const val MF = "com/morefun/yapi/"
    private const val MF_ENGINE = "${MF}engine/DeviceServiceEngine"

    private fun morefunEngine(category: String, vararg members: String) =
        members.map { Forbidden(category, MF_ENGINE, it) }

    val MOREFUN = Vendor(
        flavor = "morefun",
        prefixes = listOf("com/morefun/"),
        allowed = mapOf(
            // The four engine calls, and the AIDL glue that binding needs.
            MF_ENGINE to setOf("", "login", "logout", "getDevInfo", "getMultipleAppPrinter"),
            "$MF_ENGINE\$Stub" to setOf("asInterface"),
            "${MF}device/printer/MultipleAppPrinter" to setOf("", "printImage"),
            // The print result callback: the interface, and the AIDL base class our listener extends.
            "${MF}device/printer/OnPrintListener" to setOf("", "onPrintResult"),
            "${MF}device/printer/OnPrintListener\$Stub" to setOf("", "<init>"),
            "${MF}device/printer/PrinterConfig" to setOf("*"),
        ),
        allowedStrings = setOf("com.morefun.ysdk.service"),
        forbidden = buildList {
            add(Forbidden("CARD", "${MF}card/"))
            add(Forbidden("CARD", "${MF}device/reader/"))
            addAll(morefunEngine("CARD",
                "getMagCardReader", "getIccCardReader", "getCPUCardHandler", "getM1CardHandler",
                "getM0Ev1CardHandler", "getM0CCardHandler", "getNTagCardHandler", "getSL4442CardHandler",
                "getIndustryCardHandler", "getCPUTypeAHandler", "getEmulateCardHandler", "getAT24CxxCard",
                "getCpuCard", "getCpuRFCard", "getFelica", "getM1Card", "getMFULCCard", "getMFULEV1Card",
                "getNTAG215Card", "getPSAM", "getSLE4442Card"))
            add(Forbidden("PIN", "${MF}device/pinpad/"))
            add(Forbidden("PIN", "${MF}device/ped/"))
            addAll(morefunEngine("PIN", "getPinPad", "getPed", "getSecureAreaHandler"))
            add(Forbidden("EMV", "${MF}emv/"))
            addAll(morefunEngine("EMV", "getEmvHandler", "getEmvRupayService"))
            add(Forbidden("KEY", "${MF}device/dukpt/"))
            add(Forbidden("KEY", "${MF}device/hsm/"))
            add(Forbidden("KEY", "${MF}device/tpm/"))
            addAll(morefunEngine("KEY", "getDukpt", "getHsmDevice", "getTpmManager", "getEncryptSn", "authDevice"))
            add(Forbidden("NETWORK", "${MF}network/"))
            add(Forbidden("NETWORK", "${MF}device/modem/"))
            add(Forbidden("NETWORK", "${MF}device/wifiprobe/"))
            addAll(morefunEngine("NETWORK", "getNetWorkHandler", "getModemDriver"))
            add(Forbidden("SERIAL", "${MF}device/serialport/"))
            addAll(morefunEngine("SERIAL", "getSerialPortDriver", "getSerialPort"))
            add(Forbidden("LOG", "${MF}device/logrecorder/"))
            addAll(morefunEngine("LOG", "getLogRecorder"))
            add(Forbidden("SCANNER", "${MF}device/scanner/"))
            addAll(morefunEngine("SCANNER", "getInnerScanner"))
            addAll(morefunEngine("SYSTEM", "installApp", "uninstallApp", "setSystemClock", "setIMEStatus", "setProperties", "readFile"))
            add(Forbidden("SYSTEM", "${MF}device/cashbox/"))
            addAll(morefunEngine("SYSTEM", "getCashBoxDriver"))
        },
        adapterPackage = "ng/gsds/qrpark/morefun/",
        knownCall = "$MF_ENGINE.login",
    )

    // ------------------------------------------------ Moniepoint P8 (MONI-1, option B)

    private const val MP = "com/moniepoint/paap/"

    /** The terminal's print action: the one Moniepoint string our code may hold, in the moniepoint build only. */
    const val MONIEPOINT_PRINT_ACTION = "com.teamapt.moniepointpos.ACTION_PRINT"

    /** The permission the moniepoint build alone declares (its protection level is unknown: T27). */
    const val MONIEPOINT_SHARE_DATA = "com.teamapt.moniepointpos.SHARE_DATA"

    val MONIEPOINT = Vendor(
        flavor = "moniepoint",
        prefixes = listOf("com/moniepoint/", "com/teamapt/"),
        // Option B: no PaaP SDK member at all. Switching to the SDK (option A)
        // would list its printing calls here.
        allowed = emptyMap(),
        allowedStrings = setOf(MONIEPOINT_PRINT_ACTION),
        forbidden = listOf(
            Forbidden("CARD", "${MP}cardpayment/"),
            Forbidden("PAYMENT", "${MP}payment/"),
            Forbidden("TRANSFER", "${MP}postransfers/"),
            Forbidden("NFC", "${MP}nfc/"),
            Forbidden("TERMINAL_DATA", "${MP}terminaldata/"),
            Forbidden("NETWORK", "${MP}io/"),
            // Everything else in the SDK, initialize included: it copies the
            // terminal's data, agent PIN included, into the app's own storage.
            Forbidden("SDK (MONI-1 option B: no Moniepoint SDK code)", "com/moniepoint/"),
        ),
        adapterPackage = "ng/gsds/qrpark/moniepoint/",
        knownCall = "android/content/Context.sendBroadcast",
        extraPermissions = setOf(MONIEPOINT_SHARE_DATA),
        classesAllowedInApk = false,
    )

    val VENDORS = listOf(NEXGO, MOREFUN, MONIEPOINT)

    /** Kept for the MINO-1 tests: the Nexgo package prefixes and adapter package. */
    val VENDOR_PREFIXES get() = VENDORS.flatMap { it.prefixes }
    const val ADAPTER_PACKAGE = "ng/gsds/qrpark/nexgo/"

    fun vendorOf(name: String): Vendor? = VENDORS.firstOrNull { v -> v.prefixes.any { name.startsWith(it) } }

    fun isVendor(name: String) = vendorOf(name) != null

    // ------------------------------------------------ plain Android, in all our code

    val FORBIDDEN_ANDROID: List<Forbidden> = buildList {
        add(Forbidden("SYSTEM", "android/content/pm/PackageInstaller"))
        add(Forbidden("SYSTEM", "android/app/admin/"))
        add(Forbidden("SYSTEM", "android/os/PowerManager", "reboot"))
        add(Forbidden("SYSTEM", "android/app/AlarmManager", "setTime"))
        add(Forbidden("SYSTEM", "android/app/AlarmManager", "setTimeZone"))
        add(Forbidden("SYSTEM", "android/os/SystemClock", "setCurrentTimeMillis"))
        for (table in listOf("Global", "Secure", "System")) {
            add(Forbidden("SYSTEM", "android/provider/Settings\$$table", "putInt"))
            add(Forbidden("SYSTEM", "android/provider/Settings\$$table", "putString"))
        }
        add(Forbidden("EXEC", "java/lang/Runtime", "exec"))
        add(Forbidden("EXEC", "java/lang/ProcessBuilder"))
        add(Forbidden("EXEC", "dalvik/system/"))
        add(Forbidden("EXEC", "java/lang/Class", "forName"))
        add(Forbidden("EXEC", "java/lang/ClassLoader", "loadClass"))
        add(Forbidden("EXEC", "java/lang/reflect/"))
        add(Forbidden("EXEC", "java/lang/System", "loadLibrary"))
        add(Forbidden("EXEC", "java/lang/System", "load"))
        add(Forbidden("LOG", "android/util/Log"))
    }

    /** Every named rule: each vendor's, then plain Android's. */
    val FORBIDDEN: List<Forbidden> get() = VENDORS.flatMap { it.forbidden } + FORBIDDEN_ANDROID

    /** Extra, for the vendor adapter packages only: they never open a connection. */
    val FORBIDDEN_IN_ADAPTER: List<Forbidden> = listOf(
        Forbidden("NETWORK", "java/net/"),
        Forbidden("NETWORK", "javax/net/"),
        Forbidden("NETWORK", "android/net/"),
    )

    data class Violation(val inClass: String, val ref: Ref, val why: String) {
        override fun toString() =
            "$why: $inClass -> ${ref.kind} ${if (ref.kind == RefKind.STRING) "(a vendor name)" else ref.owner}" +
                if (ref.member.isEmpty()) "" else "." + ref.member
    }

    private fun allowedBy(v: Vendor, r: Ref): Boolean {
        val members = v.allowed[r.owner] ?: return false
        return "*" in members || r.member in members ||
            (r.kind == RefKind.TYPE || r.kind == RefKind.SUPER) && "" in members
    }

    private fun vendorString(s: String, flavor: String): Boolean {
        val own = VENDORS.firstOrNull { it.flavor == flavor }
        if (own != null && s in own.allowedStrings) return false
        return VENDOR_PREFIXES.any { p -> s.contains(p) || s.contains(p.replace('/', '.')) }
    }

    /**
     * Checks one of OUR classes in the [flavor] build ("standard", "nexgo",
     * "morefun"). The default is the nexgo build, as the MINO-1 tests assume.
     */
    fun checkOwn(c: DexClass, flavor: String = "nexgo"): List<Violation> = c.refs.mapNotNull { r ->
        val inAdapter = VENDORS.any { c.name.startsWith(it.adapterPackage) }
        val named = FORBIDDEN.firstOrNull { it.matches(r) }
            ?: if (inAdapter) FORBIDDEN_IN_ADAPTER.firstOrNull { it.matches(r) } else null
        val vendor = if (r.kind == RefKind.STRING) null else vendorOf(r.owner)
        when {
            named != null -> Violation(c.name, r, "FORBIDDEN ${named.category}")
            r.kind == RefKind.STRING && vendorString(r.owner, flavor) -> Violation(c.name, r, "FORBIDDEN vendor name in a string")
            vendor != null && vendor.flavor != flavor -> Violation(c.name, r, "ANOTHER VENDOR'S SDK (${vendor.flavor}) IN THE $flavor BUILD")
            vendor != null && !allowedBy(vendor, r) -> Violation(c.name, r, "NOT ON THE SDK ALLOW-LIST")
            else -> null
        }
    }

    /** Checks a library class (neither ours nor a vendor's): no vendor reference at all. */
    fun checkLibrary(c: DexClass): List<Violation> = c.refs.mapNotNull { r ->
        if (r.kind != RefKind.STRING && isVendor(r.owner)) Violation(c.name, r, "LIBRARY TOUCHES THE SDK") else null
    }

    /** A vendor class found in the APK: only the build's own vendor's may be there. Null when it may. */
    fun vendorClassViolation(className: String, flavor: String): String? {
        val v = vendorOf(className) ?: return null
        return when {
            flavor == "standard" -> "STANDARD APK HOLDS A VENDOR CLASS: $className"
            v.flavor != flavor -> "THE $flavor APK HOLDS ANOTHER VENDOR'S CLASS (${v.flavor}): $className"
            !v.classesAllowedInApk -> "THE $flavor APK HOLDS AN SDK CLASS, AND MAY HOLD NONE: $className"
            else -> null
        }
    }

    /**
     * The app's permissions: in every build the network, the camera and
     * AndroidX's own receiver permission; plus, in a vendor's build only, that
     * vendor's [Vendor.extraPermissions] (MONI-1: SHARE_DATA, moniepoint only).
     */
    fun permissionViolations(permissions: List<String>, applicationId: String, flavor: String = "standard"): List<String> {
        val allowed = setOf(
            "android.permission.INTERNET",
            "android.permission.CAMERA",
            "$applicationId.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION",
        ) + VENDORS.filter { it.flavor == flavor }.flatMap { it.extraPermissions }
        return permissions.filter { it !in allowed }.map { "PERMISSION NOT ALLOWED IN THE $flavor BUILD: $it" }
    }

    /**
     * MONI-1, every build: the built APK's <application> element, as printed
     * by `aapt2 dump xmltree --file AndroidManifest.xml`, must name the app's
     * network security config (cleartext off) and must not turn cleartext on.
     * The attribute lines are the "A:" lines straight after "E: application",
     * e.g. `A: http://schemas.android.com/apk/res/android:usesCleartextTraffic(0x010104ec)=false`.
     */
    fun manifestViolations(xmltree: String): List<String> {
        val lines = xmltree.lines()
        val start = lines.indexOfFirst { it.trim().startsWith("E: application") }
        if (start < 0) return listOf("MANIFEST: no <application> element found (the check is blind)")
        val attrs = lines.drop(start + 1).takeWhile { it.trim().startsWith("A: ") }.map { it.trim() }
        fun attr(name: String) = attrs.firstOrNull { it.contains("/android:$name(") }
        val out = mutableListOf<String>()
        val cleartext = attr("usesCleartextTraffic")
        if (cleartext != null && !cleartext.endsWith(")=false")) {
            out += "MANIFEST: usesCleartextTraffic is not false: ${cleartext.substringAfter("android:")}"
        }
        if (attr("networkSecurityConfig") == null) out += "MANIFEST: no networkSecurityConfig on <application>"
        return out
    }
}
