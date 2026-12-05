package fr.scodocprime.app.ui.edt

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.viewmodel.compose.viewModel
import fr.scodocprime.app.edt.IsoWeek
import fr.scodocprime.app.edt.Target
import fr.scodocprime.app.edt.savedGroupOrNull
import fr.scodocprime.app.ui.MainViewModel
import fr.scodocprime.app.ui.Route

/** Onglet EDT : ton groupe enregistré, ou le choix du groupe. */
@Composable
fun EdtTab(vm: MainViewModel) {
    val evm: EdtViewModel = viewModel(key = "edt-own")
    val prefs = evm.prefs
    var picking by remember { mutableStateOf(prefs.edtDept == null || prefs.edtGroup == null) }
    val hasSaved = prefs.edtDept != null && prefs.edtGroup != null

    LaunchedEffect(picking) {
        val d = prefs.edtDept
        val g = prefs.edtGroup
        if (!picking && d != null && g != null) evm.bind(d, Target.Group(g), null)
    }
    // Groupe enregistré disparu de l'arbre flopEDT (nouvelle année…) : on redemande.
    val index = evm.meta.index
    LaunchedEffect(index) {
        val t = evm.target
        if (index != null && t is Target.Group && t.key == prefs.edtGroup && savedGroupOrNull(index, t.key) == null) picking = true
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { evm.refreshOnResume() }
    val tick = vm.edtRefreshTick
    LaunchedEffect(tick) { if (tick > 0) evm.refresh() }
    BackHandler(enabled = picking && hasSaved) { picking = false }

    EdtSurface {
        if (picking) {
            GroupPicker(
                client = evm.client,
                initialDept = prefs.edtDept,
                onPick = { d, k -> evm.openGroup(d, k); picking = false },
                onCancel = if (hasSaved) ({ picking = false }) else null,
            )
        } else {
            TimetableView(
                evm,
                onChangeTarget = { picking = true },
                onOpenTimetable = { t, w -> evm.dept?.let { vm.open(Route.EdtTimetable(it, t, w)) } },
                onOpenLister = { t -> evm.dept?.let { vm.open(Route.EdtLister(it, t)) } },
                onSearch = { vm.open(Route.EdtSearch) },
            )
        }
    }
}

/** Emploi du temps d'une autre cible (prof, salle, module, autre groupe), ouvert depuis une fiche cours. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun EdtTimetableScreen(vm: MainViewModel, dept: String, target: Target, week: IsoWeek?) {
    val evm: EdtViewModel = viewModel(key = "edt-$dept-$target-${week?.year}-${week?.week}")
    LaunchedEffect(dept, target) { evm.bind(dept, target, week) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { evm.refreshOnResume() }
    EdtScaffold(vm, "Emploi du temps") {
        TimetableView(
            evm,
            onChangeTarget = null,
            onOpenTimetable = { t, w -> vm.open(Route.EdtTimetable(dept, t, w)) },
            onOpenLister = { t -> vm.open(Route.EdtLister(dept, t)) },
            onSearch = { vm.open(Route.EdtSearch) },
        )
    }
}

/** Liste des prochains cours d'une cible. */
@Composable
fun EdtListerScreen(vm: MainViewModel, dept: String, target: Target) {
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val client = remember { EdtViewModel.sharedClient(ctx) }
    EdtScaffold(vm, "Prochains cours") {
        EdtLister(
            client, dept, target,
            onWeek = { vm.open(Route.EdtTimetable(dept, target, null)) },
            onTimetable = { t, w -> vm.open(Route.EdtTimetable(dept, t, w)) },
            onLister = { t -> vm.open(Route.EdtLister(dept, t)) },
        )
    }
}

/** Recherche (prof, module, salle). */
@Composable
fun EdtSearchScreen(vm: MainViewModel) {
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val client = remember { EdtViewModel.sharedClient(ctx) }
    val prefs = remember { fr.scodocprime.app.data.Prefs(ctx) }
    EdtScaffold(vm, "Chercher") {
        EdtSearch(client, prefs.edtDept) { d, t -> vm.open(Route.EdtTimetable(d, t, null)) }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun EdtScaffold(vm: MainViewModel, title: String, content: @Composable () -> Unit) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = { IconButton(onClick = { vm.back() }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Retour") } },
            )
        },
    ) { pad ->
        EdtSurface(Modifier.padding(pad)) { content() }
    }
}
