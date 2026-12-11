package ng.gsds.qrpark

import androidx.camera.core.CameraSelector

/**
 * MONI-2: which camera the scan screen binds.
 *
 * A test terminal had no back camera (or did not list one), and binding
 * CameraSelector.DEFAULT_BACK_CAMERA threw IllegalArgumentException there.
 * So the camera is chosen from the cameras the device actually lists, by
 * what each one is, never by the device's model: back first (phones and
 * the other terminals keep exactly the camera they had), else front, else any other
 * (external, or a lens CameraX cannot name).
 */
enum class CameraPick {
    /** CameraSelector.DEFAULT_BACK_CAMERA, as before MONI-2. */
    BACK,

    /** CameraSelector.DEFAULT_FRONT_CAMERA. */
    FRONT,

    /** The listed camera at [CameraChoice.index]: external or unknown. */
    OTHER,

    /** The device lists no camera at all. */
    NONE,
}

data class CameraChoice(val pick: CameraPick, val index: Int = -1)

/** [facings]: each listed camera's CameraInfo.getLensFacing(), in the order listed. */
fun chooseCamera(facings: List<Int>): CameraChoice = when {
    facings.isEmpty() -> CameraChoice(CameraPick.NONE)
    facings.contains(CameraSelector.LENS_FACING_BACK) -> CameraChoice(CameraPick.BACK, facings.indexOf(CameraSelector.LENS_FACING_BACK))
    facings.contains(CameraSelector.LENS_FACING_FRONT) -> CameraChoice(CameraPick.FRONT, facings.indexOf(CameraSelector.LENS_FACING_FRONT))
    facings.contains(CameraSelector.LENS_FACING_EXTERNAL) -> CameraChoice(CameraPick.OTHER, facings.indexOf(CameraSelector.LENS_FACING_EXTERNAL))
    else -> CameraChoice(CameraPick.OTHER, 0)
}

/** One lens facing in plain words. */
fun facingWord(facing: Int): String = when (facing) {
    CameraSelector.LENS_FACING_BACK -> "back"
    CameraSelector.LENS_FACING_FRONT -> "front"
    CameraSelector.LENS_FACING_EXTERNAL -> "external"
    else -> "unknown"
}

/**
 * The cameras the device lists, for the failure line: a count and each
 * facing, numbers and words only, e.g. "1 camera: front". Never a camera id
 * or anything scanned.
 */
fun cameraSummary(facings: List<Int>): String = when (facings.size) {
    0 -> "0 cameras"
    1 -> "1 camera: ${facingWord(facings[0])}"
    else -> "${facings.size} cameras: ${facings.joinToString(", ") { facingWord(it) }}"
}
