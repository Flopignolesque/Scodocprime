package fr.scodocprime.app.ui.edt

import android.app.Application
import android.content.Context
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import fr.scodocprime.app.data.Prefs
import fr.scodocprime.app.edt.Course
import fr.scodocprime.app.edt.DayMenu
import fr.scodocprime.app.edt.DayRef
import fr.scodocprime.app.edt.Filter
import fr.scodocprime.app.edt.FlopClient
import fr.scodocprime.app.edt.FlopError
import fr.scodocprime.app.edt.GroupIndex
import fr.scodocprime.app.edt.GroupKey
import fr.scodocprime.app.edt.HttpFetcher
import fr.scodocprime.app.edt.IsoWeek
import fr.scodocprime.app.edt.Target
import fr.scodocprime.app.edt.Tutor
import fr.scodocprime.app.edt.addWeeks
import fr.scodocprime.app.edt.dateOf
import fr.scodocprime.app.edt.defaultDay
import fr.scodocprime.app.edt.displayWeekFor
import fr.scodocprime.app.edt.filterCourses
import fr.scodocprime.app.edt.weekDays
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import java.io.File
import java.time.LocalDate

enum class LoadStatus { Loading, Ready, Error }

data class MetaState(val status: LoadStatus = LoadStatus.Loading, val index: GroupIndex? = null, val tutors: Map<String, Tutor> = emptyMap())

data class WeekState(val status: LoadStatus = LoadStatus.Loading, val courses: List<Course> = emptyList(), val offlineSince: Long? = null)

/** Un emploi du temps affiché (le sien, ou celui d'un·e prof / salle / module / autre groupe). */
class EdtViewModel(app: Application) : AndroidViewModel(app) {
    val client = sharedClient(app)
    val prefs = Prefs(app)

    var dept by mutableStateOf<String?>(null)
        private set
    var target by mutableStateOf<Target?>(null)
        private set
    var meta by mutableStateOf(MetaState())
        private set
    var week by mutableStateOf(displayWeekFor(LocalDate.now()))
        private set
    var day by mutableStateOf(DayRef.M)
    var data by mutableStateOf(WeekState())
        private set
    var menu by mutableStateOf<List<DayMenu>>(emptyList())
        private set

    /** Sens de l'animation : 1 = suivant, -1 = précédent. */
    var dir by mutableIntStateOf(0)

    private var pendingDay: DayRef? = null
    private var weekJob: Job? = null
    private var loadedAt = 0L

    /** Cours de la semaine qui concernent la cible. */
    val courses: List<Course> by derivedStateOf {
        val t = target ?: return@derivedStateOf emptyList()
        if (data.status != LoadStatus.Ready) return@derivedStateOf emptyList()
        val f = when (t) {
            is Target.Group -> meta.index?.let { Filter.Group(t.key, it) } ?: return@derivedStateOf emptyList()
            is Target.Tutor -> Filter.Tutor(t.id)
            is Target.Room -> Filter.Room(t.id)
            is Target.Module -> Filter.Module(t.id)
        }
        filterCourses(data.courses, f)
    }

    val days: List<DayRef> by derivedStateOf { weekDays(courses) }

    fun bind(dept: String, target: Target, week: IsoWeek?) {
        if (this.dept == dept && this.target == target) return
        val deptChanged = this.dept != dept
        this.dept = dept
        this.target = target
        if (deptChanged || meta.status == LoadStatus.Error) loadMeta()
        goWeek(week ?: displayWeekFor(LocalDate.now()))
        loadMenu()
    }

    fun openGroup(dept: String, key: GroupKey) {
        prefs.edtDept = dept
        prefs.edtGroup = key
        bind(dept, Target.Group(key), null)
    }

    private fun loadMeta() {
        val d = dept ?: return
        meta = MetaState(LoadStatus.Loading)
        viewModelScope.launch {
            meta = try {
                val index = client.groupIndex(d)
                val tutors = try { client.tutors(d) } catch (e: FlopError) { emptyList() }
                MetaState(LoadStatus.Ready, index, tutors.associateBy { it.username })
            } catch (e: FlopError) {
                MetaState(LoadStatus.Error)
            }
        }
    }

    private fun loadMenu() {
        if (!prefs.edtShowMenu) {
            menu = emptyList()
            return
        }
        viewModelScope.launch { menu = client.crousMenu() }
    }

    fun goWeek(w: IsoWeek, nextDay: DayRef? = null) {
        val a = dateOf(w, DayRef.M)
        val b = dateOf(week, DayRef.M)
        dir = a.compareTo(b).coerceIn(-1, 1)
        week = w
        pendingDay = nextDay
        load(w, silent = false)
    }

    /** Glissement d'un jour ; au bord de la semaine, on passe à la semaine voisine. */
    fun swipeDay(step: Int) {
        val i = days.indexOf(day) + step
        if (i in days.indices) {
            dir = step
            day = days[i]
        } else {
            goWeek(addWeeks(week, step), if (step > 0) DayRef.M else DayRef.F)
        }
    }

    private fun load(w: IsoWeek, silent: Boolean) {
        val d = dept ?: return
        weekJob?.cancel()
        if (!silent) data = WeekState(LoadStatus.Loading)
        weekJob = viewModelScope.launch {
            try {
                val list = client.courses(d, w)
                data = WeekState(LoadStatus.Ready, list, client.offlineSince(client.scheduledCoursesPath(d, w)))
                loadedAt = System.currentTimeMillis()
                if (!silent) {
                    val next = pendingDay
                    pendingDay = null
                    day = next?.takeIf { it in days } ?: defaultDay(w, days, LocalDate.now())
                }
            } catch (e: FlopError) {
                if (!silent || data.status != LoadStatus.Ready) data = WeekState(LoadStatus.Error)
            }
        }
    }

    fun retry() {
        if (meta.status == LoadStatus.Error) loadMeta()
        load(week, silent = false)
    }

    /** Bouton Actualiser : tout recharger (arbre des groupes, semaine affichée, menu). */
    fun refresh() {
        if (dept == null) return
        loadMeta()
        load(week, silent = data.status == LoadStatus.Ready)
        if (prefs.edtShowMenu) loadMenu()
    }

    /** Au retour dans l'appli : recharge en douce si les données ont plus de 5 min. */
    fun refreshOnResume() {
        if (dept == null) return
        if (meta.status == LoadStatus.Error) loadMeta()
        if (data.status == LoadStatus.Error) load(week, silent = false)
        else if (System.currentTimeMillis() - loadedAt > FlopClient.CACHE_TTL_MS) load(week, silent = true)
        if (menu.isEmpty() && prefs.edtShowMenu) loadMenu()
    }

    companion object {
        @Volatile private var shared: FlopClient? = null

        /** Un seul client (et donc un seul cache) pour tous les emplois du temps. */
        fun sharedClient(ctx: Context): FlopClient = shared ?: synchronized(this) {
            shared ?: FlopClient(HttpFetcher, File(ctx.applicationContext.cacheDir, "edt")).also { shared = it }
        }
    }
}
