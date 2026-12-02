package ng.gsds.qrpark.guard

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** GuardRules.kt: what the app's code may reference in the built APK (MINO-1). */
class GuardRulesTest {

    private val api = "com/nexgo/oaf/apiv3/"
    private fun inClass(name: String, vararg refs: Ref) = GuardRules.checkOwn(DexClass(name, refs.toSet()))
    private fun own(vararg refs: Ref) = inClass("ng/gsds/qrpark/TicketActivity", *refs)
    private fun adapter(vararg refs: Ref) = inClass("ng/gsds/qrpark/nexgo/NexgoTicketPrinter", *refs)
    private fun m(owner: String, member: String) = Ref(RefKind.METHOD, owner, member)

    @Test fun `the printer and scanner calls on the allow-list pass`() {
        val v = adapter(
            m("${api}APIProxy", "getDeviceEngine"),
            m("${api}DeviceEngine", "getPrinter"),
            m("${api}DeviceEngine", "getScanner"),
            m("${api}DeviceEngine", "getDeviceInfo"),
            Ref(RefKind.TYPE, "${api}DeviceInfo", ""),
            m("${api}device/printer/Printer", "initPrinter"),
            m("${api}device/printer/Printer", "appendImage"),
            m("${api}device/printer/Printer", "startPrint"),
            m("${api}device/scanner/Scanner", "initScanner"),
            m("${api}device/scanner/Scanner", "startScan"),
            Ref(RefKind.SUPER, "${api}device/printer/OnPrintListener", ""),
            Ref(RefKind.SUPER, "${api}device/scanner/OnScannerListener", ""),
            Ref(RefKind.FIELD, "${api}device/printer/AlignEnum", "CENTER"),
            Ref(RefKind.STRING, "com.xgd.possystemservice", ""),
        )
        assertEquals(emptyList<GuardRules.Violation>(), v)
    }

    @Test fun `card, PIN, EMV, key, system, exec and log references are named and refused, in any of our classes`() {
        val cases = mapOf(
            m("${api}DeviceEngine", "getCardReader") to "CARD",
            m("${api}device/reader/CardReader", "searchCard") to "CARD",
            m("${api}DeviceEngine", "getPinPad") to "PIN",
            m("${api}DeviceEngine", "getEmvHandler2") to "EMV",
            m("${api}emv/EmvHandler2", "emvProcess") to "EMV",
            m("${api}DeviceEngine", "getHSMDevice") to "KEY",
            m("${api}DeviceInfo", "getKsn") to "KEY",
            m("${api}DeviceEngine", "getPlatform") to "SYSTEM",
            m("${api}platform/Platform", "rebootDevice") to "SYSTEM",
            m("${api}DeviceEngine", "installApp") to "SYSTEM",
            m("${api}DeviceEngine", "setSystemClock") to "SYSTEM",
            m("${api}platform/Platform", "disableHomeButton") to "SYSTEM",
            m("android/os/PowerManager", "reboot") to "SYSTEM",
            m("android/provider/Settings\$Global", "putInt") to "SYSTEM",
            m("java/lang/Runtime", "exec") to "EXEC",
            m("java/lang/Class", "forName") to "EXEC",
            m("android/util/Log", "d") to "LOG",
        )
        for (where in listOf(::own, ::adapter)) {
            cases.forEach { (ref, category) ->
                val v = where(arrayOf(ref))
                assertEquals("$ref", 1, v.size)
                assertEquals("$ref", "FORBIDDEN $category", v.single().why)
            }
        }
    }

    @Test fun `the adapter package may not open a connection, the app's own client may`() {
        assertEquals("FORBIDDEN NETWORK", adapter(m("java/net/URL", "openConnection")).single().why)
        assertEquals(emptyList<GuardRules.Violation>(), inClass("ng/gsds/qrpark/BackendClient", m("java/net/URL", "openConnection")))
    }

    @Test fun `any other SDK member is refused even if no category names it`() {
        val v = adapter(m("${api}DeviceEngine", "getBeeper"), m("${api}device/printer/Printer", "cutPaper"), m("${api}DeviceInfo", "getSn"))
        assertEquals(3, v.size)
        assertTrue(v.all { it.why == "NOT ON THE SDK ALLOW-LIST" })
    }

    @Test fun `a vendor class name in a string is refused (reflection by name)`() {
        val v = own(Ref(RefKind.STRING, "com.nexgo.oaf.apiv3.platform.PlatformImpl", ""))
        assertEquals("FORBIDDEN vendor name in a string", v.single().why)
    }

    @Test fun `a library class may not touch the SDK`() {
        val v = GuardRules.checkLibrary(DexClass("androidx/x/Y", setOf(m("${api}APIProxy", "getDeviceEngine"))))
        assertEquals("LIBRARY TOUCHES THE SDK", v.single().why)
    }

    @Test fun `only the app's own permissions are allowed, in every build`() {
        val id = "ng.gsds.qrpark"
        assertEquals(emptyList<String>(), GuardRules.permissionViolations(
            listOf("android.permission.INTERNET", "android.permission.CAMERA", "$id.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION"), id))
        assertEquals(
            listOf("PERMISSION NOT ALLOWED IN THE standard BUILD: android.permission.READ_LOGS"),
            GuardRules.permissionViolations(listOf("android.permission.INTERNET", "android.permission.READ_LOGS"), id),
        )
    }

    // ------------------------------------------------ MORE-1: the Morefun YSDK, and vendors kept apart

    private val mf = "com/morefun/yapi/"
    private fun mfAdapter(vararg refs: Ref) =
        GuardRules.checkOwn(DexClass("ng/gsds/qrpark/morefun/MorefunTicketPrinter", refs.toSet()), flavor = "morefun")

    @Test fun `morefun - the login, print-image and listener calls on the allow-list pass in the morefun build`() {
        val v = mfAdapter(
            m("${mf}engine/DeviceServiceEngine\$Stub", "asInterface"),
            m("${mf}engine/DeviceServiceEngine", "login"),
            m("${mf}engine/DeviceServiceEngine", "logout"),
            m("${mf}engine/DeviceServiceEngine", "getDevInfo"),
            m("${mf}engine/DeviceServiceEngine", "getMultipleAppPrinter"),
            m("${mf}device/printer/MultipleAppPrinter", "printImage"),
            Ref(RefKind.SUPER, "${mf}device/printer/OnPrintListener\$Stub", ""),
            m("${mf}device/printer/OnPrintListener\$Stub", "<init>"),
            Ref(RefKind.TYPE, "${mf}device/printer/OnPrintListener", ""),
            Ref(RefKind.FIELD, "${mf}device/printer/PrinterConfig", "COMMON_GRAYLEVEL"),
            Ref(RefKind.STRING, "com.morefun.ysdk.service", ""),
        )
        assertEquals(emptyList<GuardRules.Violation>(), v)
    }

    @Test fun `morefun - card, PIN, PED, DUKPT, HSM, EMV, modem, serial, install, network, Wi-Fi probe, log recorder and scanner are named and refused`() {
        val e = "${mf}engine/DeviceServiceEngine"
        val cases = mapOf(
            m(e, "getIccCardReader") to "CARD",
            m("${mf}device/reader/mag/MagCardReader", "searchCard") to "CARD",
            m("${mf}card/cpu/CPUCardHandler", "exchangeCmd") to "CARD",
            m(e, "getPinPad") to "PIN",
            // The package itself, not only the engine call (added after the G1 proof showed this rule unguarded).
            m("${mf}device/pinpad/PinPad", "inputOnlinePin") to "PIN",
            m("${mf}device/ped/IPed", "x") to "PIN",
            m(e, "getDukpt") to "KEY",
            m("${mf}device/hsm/Hsm", "x") to "KEY",
            m(e, "getEmvHandler") to "EMV",
            m("${mf}emv/EmvHandler", "x") to "EMV",
            m(e, "getModemDriver") to "NETWORK",
            m("${mf}network/NetWorkHandler", "x") to "NETWORK",
            m("${mf}device/wifiprobe/WifiProbe", "x") to "NETWORK",
            m(e, "getSerialPortDriver") to "SERIAL",
            m(e, "installApp") to "SYSTEM",
            m(e, "uninstallApp") to "SYSTEM",
            m(e, "setSystemClock") to "SYSTEM",
            m(e, "getLogRecorder") to "LOG",
            m("${mf}device/logrecorder/LogRecorder", "x") to "LOG",
            m(e, "getInnerScanner") to "SCANNER",
            m("${mf}device/scanner/InnerScanner", "startScan") to "SCANNER",
        )
        cases.forEach { (ref, category) ->
            val v = mfAdapter(ref)
            assertEquals("$ref", 1, v.size)
            assertEquals("$ref", "FORBIDDEN $category", v.single().why)
        }
    }

    @Test fun `morefun - any other YSDK member is refused, including printing text (printStr) and the beeper`() {
        val v = mfAdapter(m("${mf}device/printer/MultipleAppPrinter", "printStr"), m("${mf}engine/DeviceServiceEngine", "getBeeper"))
        assertEquals(2, v.size)
        assertTrue(v.all { it.why == "NOT ON THE SDK ALLOW-LIST" })
    }

    @Test fun `vendors stay apart - our code may use only its own build's vendor, and the standard build none`() {
        val nexgoCall = m("${api}APIProxy", "getDeviceEngine")
        val morefunCall = m("${mf}engine/DeviceServiceEngine", "login")
        fun check(flavor: String, ref: Ref) = GuardRules.checkOwn(DexClass("ng/gsds/qrpark/X", setOf(ref)), flavor)
        assertEquals("ANOTHER VENDOR'S SDK (nexgo) IN THE morefun BUILD", check("morefun", nexgoCall).single().why)
        assertEquals("ANOTHER VENDOR'S SDK (morefun) IN THE nexgo BUILD", check("nexgo", morefunCall).single().why)
        assertEquals("ANOTHER VENDOR'S SDK (nexgo) IN THE standard BUILD", check("standard", nexgoCall).single().why)
        assertEquals("ANOTHER VENDOR'S SDK (morefun) IN THE standard BUILD", check("standard", morefunCall).single().why)
        assertEquals(emptyList<GuardRules.Violation>(), check("morefun", morefunCall))
        assertEquals(emptyList<GuardRules.Violation>(), check("nexgo", nexgoCall))
    }

    @Test fun `vendors stay apart - an APK may hold only its own vendor's classes, the standard APK none`() {
        val nexgoClass = "com/nexgo/oaf/apiv3/APIProxy"
        val morefunClass = "com/morefun/yapi/engine/DeviceServiceEngine"
        assertTrue(GuardRules.vendorClassViolation(morefunClass, "standard")!!.startsWith("STANDARD APK HOLDS A VENDOR CLASS"))
        assertTrue(GuardRules.vendorClassViolation(nexgoClass, "standard")!!.startsWith("STANDARD APK HOLDS A VENDOR CLASS"))
        assertEquals("THE nexgo APK HOLDS ANOTHER VENDOR'S CLASS (morefun): $morefunClass", GuardRules.vendorClassViolation(morefunClass, "nexgo"))
        assertEquals("THE morefun APK HOLDS ANOTHER VENDOR'S CLASS (nexgo): $nexgoClass", GuardRules.vendorClassViolation(nexgoClass, "morefun"))
        assertEquals(null, GuardRules.vendorClassViolation(morefunClass, "morefun"))
        assertEquals(null, GuardRules.vendorClassViolation(nexgoClass, "nexgo"))
        assertEquals(null, GuardRules.vendorClassViolation("androidx/core/X", "standard"))
    }

    @Test fun `vendors stay apart - a service name is allowed as a string only in its own vendor's build`() {
        fun strings(flavor: String, s: String) =
            GuardRules.checkOwn(DexClass("ng/gsds/qrpark/X", setOf(Ref(RefKind.STRING, s, ""))), flavor)
        assertEquals(emptyList<GuardRules.Violation>(), strings("morefun", "com.morefun.ysdk.service"))
        assertEquals("FORBIDDEN vendor name in a string", strings("nexgo", "com.morefun.ysdk.service").single().why)
        assertEquals("FORBIDDEN vendor name in a string", strings("morefun", "com.xgd.possystemservice").single().why)
        assertEquals("FORBIDDEN vendor name in a string", strings("standard", "com.morefun.ysdk.service").single().why)
    }

    @Test fun `morefun - the adapter package may not log or open a connection`() {
        assertEquals("FORBIDDEN LOG", mfAdapter(m("android/util/Log", "d")).single().why)
        assertEquals("FORBIDDEN NETWORK", mfAdapter(m("java/net/URL", "openConnection")).single().why)
    }

    // ------------------------------------------------ MONI-1: Moniepoint P8, option B (no SDK code)

    private val mp = "com/moniepoint/paap/"
    private fun mpAdapter(vararg refs: Ref) =
        GuardRules.checkOwn(DexClass("ng/gsds/qrpark/moniepoint/MoniepointPrintBroadcast", refs.toSet()), flavor = "moniepoint")

    @Test fun `moniepoint - the adapter's own broadcast and the print action pass`() {
        assertEquals(emptyList<GuardRules.Violation>(), mpAdapter(
            m("android/content/Context", "sendBroadcast"),
            m("android/content/pm/PackageManager", "queryBroadcastReceivers"),
            Ref(RefKind.STRING, "com.teamapt.moniepointpos.ACTION_PRINT", ""),
            Ref(RefKind.STRING, "PRINT_DATA", ""),
        ))
    }

    @Test fun `moniepoint - every PaaP SDK reference is refused, the dangerous parts by name (option B)`() {
        val cases = mapOf(
            m("${mp}cardpayment/CardPaymentServiceImpl", "makeCardPayment") to "FORBIDDEN CARD",
            m("${mp}payment/PaymentService", "makePayment") to "FORBIDDEN PAYMENT",
            m("${mp}postransfers/TransferService", "listen") to "FORBIDDEN TRANSFER",
            m("${mp}nfc/NfcReaderService", "readNfcData") to "FORBIDDEN NFC",
            m("${mp}terminaldata/TerminalDataService", "getTerminalInfo") to "FORBIDDEN TERMINAL_DATA",
            m("${mp}io/api/PaapApiService", "getCardPaymentTransactions") to "FORBIDDEN NETWORK",
            m("${mp}MoniepointPaapSdk\$Companion", "initialize") to "FORBIDDEN SDK (MONI-1 option B: no Moniepoint SDK code)",
            m("${mp}receiptprinting/PrinterService", "print") to "FORBIDDEN SDK (MONI-1 option B: no Moniepoint SDK code)",
            Ref(RefKind.FIELD, "${mp}receiptprinting/models/ReceiptItemType", "IMAGE") to "FORBIDDEN SDK (MONI-1 option B: no Moniepoint SDK code)",
        )
        cases.forEach { (ref, why) -> assertEquals("$ref", why, mpAdapter(ref).single().why) }
    }

    @Test fun `moniepoint - no Moniepoint class may sit in any APK, its own included, and none of another vendor's`() {
        val sdk = "com/moniepoint/paap/receiptprinting/models/ReceiptItem"
        assertEquals("THE moniepoint APK HOLDS AN SDK CLASS, AND MAY HOLD NONE: $sdk", GuardRules.vendorClassViolation(sdk, "moniepoint"))
        assertTrue(GuardRules.vendorClassViolation(sdk, "standard")!!.startsWith("STANDARD APK HOLDS A VENDOR CLASS"))
        assertEquals("THE nexgo APK HOLDS ANOTHER VENDOR'S CLASS (moniepoint): $sdk", GuardRules.vendorClassViolation(sdk, "nexgo"))
        assertEquals("THE morefun APK HOLDS ANOTHER VENDOR'S CLASS (moniepoint): $sdk", GuardRules.vendorClassViolation(sdk, "morefun"))
        assertEquals("THE moniepoint APK HOLDS ANOTHER VENDOR'S CLASS (morefun): com/morefun/yapi/engine/DeviceServiceEngine",
            GuardRules.vendorClassViolation("com/morefun/yapi/engine/DeviceServiceEngine", "moniepoint"))
        assertEquals("ANOTHER VENDOR'S SDK (nexgo) IN THE moniepoint BUILD",
            mpAdapter(m("com/nexgo/oaf/apiv3/APIProxy", "getDeviceEngine")).single().why)
    }

    @Test fun `moniepoint - the print action is allowed as a string only in its own build, the host package and provider never`() {
        fun strings(flavor: String, s: String) =
            GuardRules.checkOwn(DexClass("ng/gsds/qrpark/X", setOf(Ref(RefKind.STRING, s, ""))), flavor)
        for (other in listOf("standard", "nexgo", "morefun")) {
            assertEquals(other, "FORBIDDEN vendor name in a string", strings(other, "com.teamapt.moniepointpos.ACTION_PRINT").single().why)
        }
        assertEquals("a hard-coded host package", "FORBIDDEN vendor name in a string", strings("moniepoint", "com.teamapt.moniepointpos").single().why)
        assertEquals("the terminal-data provider", "FORBIDDEN vendor name in a string",
            strings("moniepoint", "content://com.teamapt.moniepointpos.terminal-provider/terminal_params").single().why)
    }

    @Test fun `moniepoint - SHARE_DATA is allowed in the moniepoint build only, every other build keeps INTERNET and CAMERA only`() {
        val id = "ng.gsds.qrpark"
        val base = listOf("android.permission.INTERNET", "android.permission.CAMERA", "$id.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION")
        val share = "com.teamapt.moniepointpos.SHARE_DATA"
        assertEquals(emptyList<String>(), GuardRules.permissionViolations(base + share, id, "moniepoint"))
        for (other in listOf("standard", "nexgo", "morefun")) {
            assertEquals(listOf("PERMISSION NOT ALLOWED IN THE $other BUILD: $share"), GuardRules.permissionViolations(base + share, id, other))
            assertEquals(listOf("PERMISSION NOT ALLOWED IN THE $other BUILD: android.permission.ACCESS_NETWORK_STATE"),
                GuardRules.permissionViolations(base + "android.permission.ACCESS_NETWORK_STATE", id, other))
        }
        assertEquals("the SDK's network-state permission is not wanted in option B either",
            listOf("PERMISSION NOT ALLOWED IN THE moniepoint BUILD: android.permission.ACCESS_NETWORK_STATE"),
            GuardRules.permissionViolations(base + share + "android.permission.ACCESS_NETWORK_STATE", id, "moniepoint"))
    }

    private fun application(vararg attrs: String) = (listOf(
        "N: android=http://schemas.android.com/apk/res/android (line=2)",
        "  E: manifest (line=2)",
        "      E: application (line=29)",
    ) + attrs.map { "        A: http://schemas.android.com/apk/res/android:$it" } + listOf(
        "          E: activity (line=41)",
        "            A: http://schemas.android.com/apk/res/android:usesCleartextTraffic(0x010104ec)=true",
    )).joinToString("\n")

    @Test fun `every build - the manifest must name the network security config and never turn cleartext on`() {
        val nsc = "networkSecurityConfig(0x01010527)=@0x7f120001"
        assertEquals(emptyList<String>(), GuardRules.manifestViolations(application("allowBackup(0x01010280)=false", nsc)))
        assertEquals(emptyList<String>(), GuardRules.manifestViolations(application("usesCleartextTraffic(0x010104ec)=false", nsc)))
        assertEquals(listOf("MANIFEST: usesCleartextTraffic is not false: usesCleartextTraffic(0x010104ec)=true"),
            GuardRules.manifestViolations(application("usesCleartextTraffic(0x010104ec)=true", nsc)))
        assertEquals(listOf("MANIFEST: no networkSecurityConfig on <application>"),
            GuardRules.manifestViolations(application("allowBackup(0x01010280)=false")))
        assertEquals(listOf("MANIFEST: no <application> element found (the check is blind)"), GuardRules.manifestViolations("E: manifest"))
    }
}
