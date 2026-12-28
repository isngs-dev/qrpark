package ng.gsds.fakepaystack

import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * TERM-2 step 3: a FAKE of Paystack's terminal app, to test how OUR app behaves
 * around it. Emulator only. It takes no card and no money: a button tells the
 * test's fake Paystack (never the real one) that a request was paid, and another
 * chooses what goes back to the app that opened it. It proves nothing about how
 * Paystack's real app behaves.
 */
class FakeActivity : Activity() {
    private lateinit var result: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Never on a real terminal, where this package name is Paystack's own.
        if (Build.HARDWARE !in setOf("ranchu", "goldfish")) return finish()
        val sent = intent.getStringExtra(TRANSACT)
        // One line for each opening, so that a test can count them.
        if (savedInstanceState == null) Log.i("FakePaystack", "OPENED extras=${intent.extras?.keySet()?.sorted()} data=${intent.data} TRANSACT=$sent")
        val asked = runCatching { JSONObject(sent!!) }.getOrNull()
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            fitsSystemWindows = true
            setPadding(48, 48, 48, 48)
        }
        fun text(value: String, size: Float) = TextView(this).apply { text = value; textSize = size }.also { column.addView(it) }
        text("FAKE Paystack (test, no money)", 22f)
        text("Received: ${sent ?: "nothing"}", 16f)
        result = text("", 16f)
        fun button(label: String, act: () -> Unit) = column.addView(Button(this).apply { text = label; isAllCaps = false; setOnClickListener { act() } })
        val reference = asked?.optString("offlineReference").orEmpty()
        val amount = asked?.optInt("amount") ?: 0
        button("Pay, answer 14") { pay("full", reference, amount) { answer(14, "success", reference, amount) } }
        button("LIE: answer 14, nothing paid") { answer(14, "success", reference, amount) }
        button("Pay, known 20 s later, answer 14") { pay("late", reference, amount) { answer(14, "success", reference, amount) } }
        button("Pay, no answer") { pay("full", reference, amount) { result.text = "Paid. Nothing answered." } }
        button("Pay half, answer 14") { pay("part", reference, amount) { answer(14, "success", reference, amount) } }
        button("Pay ₦100 too much, answer 14") { pay("over", reference, amount) { answer(14, "success", reference, amount) } }
        button("Decline, answer 13") { answer(13, "failed", reference, amount) }
        button("Refuse, answer 12") { answer(12, "invalid", reference, amount) }
        setContentView(column)
    }

    private fun answer(code: Int, status: String, reference: String, amount: Int) {
        val said = JSONObject().put("status", status).put("offlineReference", reference).put("amount", amount).put("message", "FAKE")
        setResult(code, Intent().putExtra(TRANSACT, said.toString()))
        finish()
    }

    private fun pay(how: String, reference: String, amount: Int, then: () -> Unit) {
        thread {
            val said = runCatching {
                (URL("http://10.0.2.2:3101/apppay/$how/$reference/$amount").openConnection() as HttpURLConnection).run { inputStream.bufferedReader().readText() }
            }.getOrElse { "no answer" }
            runOnUiThread { if (said == "\"paid\"") then() else result.text = "The fake Paystack refused: $said" }
        }
    }

    private companion object {
        const val TRANSACT = "com.paystack.pos.TRANSACT"
    }
}
