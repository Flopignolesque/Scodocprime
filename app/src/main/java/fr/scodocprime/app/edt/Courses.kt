package fr.scodocprime.app.edt

import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalDate

const val DEFAULT_DURATION = 90

data class CourseGroup(val key: GroupKey, val promo: String, val name: String, val structural: Boolean)

data class Course(
    val id: Long,
    val dept: String,
    val week: IsoWeek,
    val day: DayRef,
    val date: LocalDate,
    val start: Int,
    val end: Int,
    val moduleAbbrev: String,
    val moduleName: String,
    val type: String,
    val tutors: List<String>,
    val room: String?,
    val groups: List<CourseGroup>,
    val graded: Boolean,
)

val courseOrder: Comparator<Course> = compareBy({ it.date }, { it.start }, { it.id })

/** Contraintes du département : type de cours → durée en minutes. */
fun parseConstraints(json: String): Map<String, Int> {
    val o = JSONObject(json)
    return o.keys().asSequence().mapNotNull { k -> o.optJSONObject(k)?.let { v -> if (v.has("duration")) k to v.getInt("duration") else null } }.toMap()
}

private fun JSONObject.strOrNull(k: String): String? = if (!has(k) || isNull(k)) null else getString(k).takeIf { it.isNotEmpty() }

fun normalizeCourses(json: String, dept: String, week: IsoWeek, durations: Map<String, Int>): List<Course> {
    val arr = JSONArray(json)
    val out = ArrayList<Course>(arr.length())
    for (i in 0 until arr.length()) {
        val r = arr.getJSONObject(i)
        val c = r.getJSONObject("course")
        val day = dayRefOf(r.getString("day")) ?: continue
        val type = c.optString("type", "")
        if (!r.has("start_time") || r.isNull("start_time")) continue
        val start = r.getInt("start_time")
        val tutors = LinkedHashSet<String>()
        r.strOrNull("tutor")?.let { tutors += it }
        c.optJSONArray("supp_tutor")?.let { s -> for (j in 0 until s.length()) s.optJSONObject(j)?.strOrNull("username")?.let { tutors += it } }
        val module = if (c.isNull("module")) null else c.optJSONObject("module")
        val room = if (r.isNull("room")) null else r.optJSONObject("room")?.strOrNull("name")
        val groups = c.optJSONArray("groups") ?: JSONArray()
        out += Course(
            id = r.getLong("id"),
            dept = dept,
            week = week,
            day = day,
            date = dateOf(week, day),
            start = start,
            end = start + (durations[type] ?: DEFAULT_DURATION),
            moduleAbbrev = module?.optString("abbrev", "") ?: "",
            moduleName = module?.optString("name", "") ?: "",
            type = type,
            tutors = tutors.toList(),
            room = room,
            groups = (0 until groups.length()).map {
                val g = groups.getJSONObject(it)
                CourseGroup(groupKey(g.getString("train_prog"), g.getString("name")), g.getString("train_prog"), g.getString("name"), g.optBoolean("is_structural"))
            },
            graded = c.optBoolean("is_graded"),
        )
    }
    return out.sortedWith(courseOrder)
}

sealed interface Filter {
    data class Group(val key: GroupKey, val index: GroupIndex) : Filter
    data class Tutor(val username: String) : Filter
    data class Room(val name: String) : Filter
    data class Module(val abbrev: String) : Filter
}

fun roomMatches(courseRoom: String?, name: String): Boolean {
    if (courseRoom == null) return false
    return courseRoom == name || name in courseRoom.split('+')
}

fun filterCourses(courses: List<Course>, f: Filter): List<Course> = when (f) {
    is Filter.Group -> relevantGroupKeys(f.index, f.key).let { keys -> courses.filter { c -> c.groups.any { it.key in keys } } }
    is Filter.Tutor -> courses.filter { f.username in it.tutors }
    is Filter.Room -> courses.filter { roomMatches(it.room, f.name) }
    is Filter.Module -> courses.filter { it.moduleAbbrev == f.abbrev }
}

data class Placed(val course: Course, val col: Int, val cols: Int)

/** Place côte à côte les cours d'une même journée qui se chevauchent. */
fun layoutDay(courses: List<Course>): List<Placed> {
    val sorted = courses.sortedWith(compareBy<Course> { it.start }.thenByDescending { it.end })
    val out = mutableListOf<Placed>()
    var cluster = mutableListOf<Int>() // index dans out
    var clusterEnd = -1
    var colEnds = mutableListOf<Int>()
    fun flush() {
        for (i in cluster) out[i] = out[i].copy(cols = colEnds.size)
        cluster = mutableListOf(); colEnds = mutableListOf()
    }
    for (c in sorted) {
        if (c.start >= clusterEnd) { flush(); clusterEnd = -1 }
        var col = colEnds.indexOfFirst { it <= c.start }
        if (col == -1) { col = colEnds.size; colEnds += c.end } else colEnds[col] = c.end
        cluster += out.size
        out += Placed(c, col, 1)
        clusterEnd = maxOf(clusterEnd, c.end)
    }
    flush()
    return out
}

private val EXAM = Regex("^exam", RegexOption.IGNORE_CASE)
private val CM_TD_TP = Regex("""^(CM|TD|TP)\d*$""", RegexOption.IGNORE_CASE)

fun courseTypeLabel(type: String): String {
    if (EXAM.containsMatchIn(type)) return "Examen"
    return CM_TD_TP.matchEntire(type)?.groupValues?.get(1)?.uppercase() ?: type
}

/** Examens et séances notées, affichés en rouge. */
fun isExam(c: Course): Boolean = c.graded || EXAM.containsMatchIn(c.type)
