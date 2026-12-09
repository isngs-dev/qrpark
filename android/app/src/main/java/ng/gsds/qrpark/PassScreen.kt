package ng.gsds.qrpark

import android.content.Context
import android.view.View
import android.widget.TextView
import androidx.core.content.ContextCompat

/**
 * PASS-3: draws a PassView (PassRules.kt) on a gate screen: the banner in the
 * answer's colour, the amber note (pending on pending_wash) when the let-out
 * is reported, the plate in large type, and the lines. Nothing is decided
 * here; every word comes from strings.xml.
 */
fun Context.words(w: Words): String = getString(w.id, *w.args.toTypedArray())

fun passToneColour(tone: PassTone): Int = when (tone) {
    PassTone.GREEN -> R.color.good
    PassTone.RED -> R.color.bad
    PassTone.GREY -> R.color.muted
}

fun Context.showPass(view: PassView, banner: TextView, note: TextView, plate: TextView, detail: TextView) {
    banner.text = words(view.title)
    banner.setBackgroundColor(ContextCompat.getColor(this, passToneColour(view.tone)))
    banner.visibility = View.VISIBLE
    if (view.note != null) {
        note.text = words(view.note)
        note.visibility = View.VISIBLE
    } else {
        note.visibility = View.GONE
    }
    if (view.plate != null) {
        plate.text = words(view.plate)
        plate.visibility = View.VISIBLE
    } else {
        plate.visibility = View.GONE
    }
    detail.text = view.lines.joinToString("\n") { words(it) }
}

/** Clears what showPass drew (Next, or a new request). */
fun hidePassExtras(note: TextView, plate: TextView) {
    note.visibility = View.GONE
    plate.visibility = View.GONE
}
