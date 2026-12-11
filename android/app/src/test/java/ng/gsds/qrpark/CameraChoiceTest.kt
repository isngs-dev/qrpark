package ng.gsds.qrpark

import androidx.camera.core.CameraSelector.LENS_FACING_BACK
import androidx.camera.core.CameraSelector.LENS_FACING_EXTERNAL
import androidx.camera.core.CameraSelector.LENS_FACING_FRONT
import androidx.camera.core.CameraSelector.LENS_FACING_UNKNOWN
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * MONI-2: the scan screen binds a camera the device lists (a test terminal had no
 * back camera, and DEFAULT_BACK_CAMERA threw there). Back first, so phones,
 * the other terminals keep the camera they had.
 */
class CameraChoiceTest {

    @Test
    fun `a back camera present - the back camera, wherever it is listed`() {
        assertEquals(CameraChoice(CameraPick.BACK, 0), chooseCamera(listOf(LENS_FACING_BACK, LENS_FACING_FRONT)))
        assertEquals(CameraChoice(CameraPick.BACK, 1), chooseCamera(listOf(LENS_FACING_FRONT, LENS_FACING_BACK)))
        assertEquals(CameraChoice(CameraPick.BACK, 2), chooseCamera(listOf(LENS_FACING_EXTERNAL, LENS_FACING_FRONT, LENS_FACING_BACK)))
    }

    @Test
    fun `only a front camera - the front camera`() {
        assertEquals(CameraChoice(CameraPick.FRONT, 0), chooseCamera(listOf(LENS_FACING_FRONT)))
        assertEquals(CameraChoice(CameraPick.FRONT, 1), chooseCamera(listOf(LENS_FACING_EXTERNAL, LENS_FACING_FRONT)))
    }

    @Test
    fun `only an external camera - that camera, by its place in the list`() {
        assertEquals(CameraChoice(CameraPick.OTHER, 0), chooseCamera(listOf(LENS_FACING_EXTERNAL)))
        assertEquals(CameraChoice(CameraPick.OTHER, 1), chooseCamera(listOf(LENS_FACING_UNKNOWN, LENS_FACING_EXTERNAL)))
        // A lens CameraX cannot name is still a camera: used last.
        assertEquals(CameraChoice(CameraPick.OTHER, 0), chooseCamera(listOf(LENS_FACING_UNKNOWN)))
    }

    @Test
    fun `no camera - none, and the screen says so`() {
        assertEquals(CameraPick.NONE, chooseCamera(emptyList()).pick)
        val strings = File("src/main/res/values/strings.xml").readText()
        assertTrue(strings.contains("""<string name="no_camera">This device has no camera."""))
    }

    @Test
    fun `the failure line names the count and each facing, words only`() {
        assertEquals("0 cameras", cameraSummary(emptyList()))
        assertEquals("1 camera: front", cameraSummary(listOf(LENS_FACING_FRONT)))
        assertEquals("3 cameras: back, external, unknown", cameraSummary(listOf(LENS_FACING_BACK, LENS_FACING_EXTERNAL, LENS_FACING_UNKNOWN)))
    }

    @Test
    fun `ScanActivity binds the chosen camera, never DEFAULT_BACK_CAMERA unconditionally`() {
        val scan = stripComments(File("src/main/java/ng/gsds/qrpark/ScanActivity.kt").readText())
        assertTrue(scan.contains("val choice = chooseCamera(facings)"))
        assertTrue(scan.contains("CameraPick.BACK -> CameraSelector.DEFAULT_BACK_CAMERA"))
        assertTrue(scan.contains("provider.bindToLifecycle(this, selector, preview, analysis)"))
        assertFalse(scan.contains("bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA"))
        assertTrue(scan.contains("cameraFailure = \"\${e.javaClass.simpleName}; \${cameraSummary(facings)}\""))
    }
}
