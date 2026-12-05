package fr.scodocprime.app.edt

import org.json.JSONArray
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CoursesTest {
    private val w48 = IsoWeek(2026, 48)
    private val consRT = parseConstraints(fixture("constraints-RT.json"))
    private val rt = normalizeCourses(fixture("sc-RT-2026-48.json"), "RT", w48, consRT)
    private val rtIndex = buildGroupIndex(fixture("tree-RT.json"), null)

    @Test
    fun normalizesEveryCourseWithDurationFromConstraints() {
        assertEquals(115, rt.size)
        val c = rt.first { it.id == 640980L }
        assertEquals(DayRef.TU, c.day); assertEquals(480, c.start); assertEquals(720, c.end)
        assertEquals("R101", c.moduleAbbrev); assertEquals("E104", c.room); assertEquals(listOf("SA"), c.tutors); assertEquals("TP240", c.type)
        assertEquals(24, c.date.dayOfMonth)
        assertEquals(CourseGroup("BUT1|1E", "BUT1", "1E", true), c.groups[0])
    }

    @Test
    fun sortedByDateThenStart() {
        for (i in 1 until rt.size) {
            val a = rt[i - 1]; val b = rt[i]
            assertTrue(a.date < b.date || (a.date == b.date && a.start <= b.start))
        }
    }

    @Test
    fun unknownTypeFallsBackTo90MinNullRoomAndTutorAreHandled() {
        val raw = JSONArray(fixture("sc-RT-2026-48.json")).getJSONObject(0)
        raw.getJSONObject("course").put("type", "ZZZ")
        raw.put("room", org.json.JSONObject.NULL)
        raw.put("tutor", org.json.JSONObject.NULL)
        raw.getJSONObject("course").put("module", org.json.JSONObject.NULL)
        val c = normalizeCourses(JSONArray().put(raw).toString(), "RT", w48, consRT).single()
        assertEquals(90, c.end - c.start)
        assertNull(c.room)
        assertEquals(emptyList(), c.tutors)
        assertEquals("", c.moduleAbbrev)
    }

    @Test
    fun supplementaryTutorsAreAppended() {
        val gim = normalizeCourses(fixture("sc-GIM-2026-48.json"), "GIM", w48, parseConstraints(fixture("constraints-GIM.json")))
        assertEquals(listOf("DCO", "MPH"), gim.first { it.moduleAbbrev == "DEPT5" }.tutors)
    }

    @Test
    fun groupFilterOwnGroupAndAncestorsNotSiblings() {
        val mine = filterCourses(rt, Filter.Group("BUT1|1E", rtIndex))
        assertTrue(mine.any { it.id == 640980L })
        val allowed = setOf("BUT1|1E", "BUT1|1G3", "BUT1|BUT1")
        assertTrue(mine.all { c -> c.groups.any { it.key in allowed } })
        assertTrue(mine.any { c -> c.groups.any { it.key == "BUT1|1G3" } })
        assertFalse(mine.any { c -> c.groups.all { it.key == "BUT1|1A" } })
    }

    @Test
    fun roomFilterMatchesCombinedRooms() {
        val c = rt[0].copy(room = "B112+B113")
        assertEquals(1, filterCourses(listOf(c), Filter.Room("B113")).size)
        assertEquals(1, filterCourses(listOf(c), Filter.Room("B112+B113")).size)
        assertEquals(0, filterCourses(listOf(c), Filter.Room("B11")).size)
    }

    @Test
    fun tutorAndModuleFilters() {
        assertTrue(filterCourses(rt, Filter.Tutor("SA")).all { "SA" in it.tutors })
        assertTrue(filterCourses(rt, Filter.Module("R101")).isNotEmpty())
    }

    @Test
    fun layoutDayPlacesOverlappingCoursesSideBySide() {
        val base = rt[0]
        val placed = layoutDay(listOf(base.copy(id = 1, start = 480, end = 570), base.copy(id = 2, start = 540, end = 630), base.copy(id = 3, start = 855, end = 945)))
        fun by(id: Long) = placed.first { it.course.id == id }.let { listOf(it.col, it.cols) }
        assertEquals(listOf(0, 2), by(1))
        assertEquals(listOf(1, 2), by(2))
        assertEquals(listOf(0, 1), by(3))
    }

    @Test
    fun courseTypeLabels() {
        assertEquals("TP", courseTypeLabel("TP240"))
        assertEquals("TD", courseTypeLabel("TD"))
        assertEquals("CM", courseTypeLabel("CM60"))
        assertEquals("Examen", courseTypeLabel("Examen"))
        assertEquals("Examen", courseTypeLabel("Exam45"))
        assertEquals("Examen", courseTypeLabel("ExamTP240"))
        assertEquals("X90", courseTypeLabel("X90"))
    }

    @Test
    fun isExamGradedCoursesAndExamTypes() {
        assertTrue(isExam(rt[0].copy(graded = true, type = "TD")))
        assertTrue(isExam(rt[0].copy(graded = false, type = "Exam45")))
        assertTrue(isExam(rt[0].copy(graded = false, type = "ExamTP240")))
        assertFalse(isExam(rt[0].copy(graded = false, type = "TP240")))
    }

    @Test
    fun skipsCourseWithoutStartTimeInsteadOfFailingTheWeek() {
        val arr = org.json.JSONArray(fixture("sc-RT-2026-48.json"))
        arr.getJSONObject(0).remove("start_time")
        arr.getJSONObject(1).put("start_time", org.json.JSONObject.NULL)
        val list = normalizeCourses(arr.toString(), "RT", w48, consRT)
        assertEquals(113, list.size)
    }
}
