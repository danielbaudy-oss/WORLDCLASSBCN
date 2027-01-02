// ========================================
// Admin Module - Supabase version (Full Rewrite)
// ========================================

// --- State ---
var adminProfile = null;
var viewMode = 'monthly'; // 'monthly' or 'weekly'
var monthOffset = 0;      // 0 = current month, -1 = last month, etc.
var weekOffset = 0;       // 0 = current week, -1 = last week, etc.
var currentYear = new Date().getFullYear();
var currentMonth = new Date().getMonth();

// Track which sections have been loaded
var sectionsLoaded = {};

// Cached data for current load
var cachedTeachers = null;
var cachedAdmins = null;
var cachedPunches = null;
var cachedAllPunches = null;   // includes PREP; cachedPunches is the IN/OUT subset
var punchLoadPromise = null;   // de-dupes concurrent loads (see getYearPunches)
var punchLoadKey = null;       // 'from|to' of the latest requested punch window
var punchCacheKey = null;      // 'from|to' of the window held in cachedAllPunches
var cachedHolidays = null;
var cachedPaidHours = null;
var cachedSchoolHolidays = null;
var cachedJornadaSegments = null; // { profile_id: [rows sorted by valid_from] } (see getJornadaSegments)
var jornadaLoadPromise = null;
var cachedYearSettings = {};      // { year: { profile_id: profile_year_settings row } } (see getYearSettings)
var yearSettingsPromises = {};    // { year: in-flight load }

// ========================================
// TASK 2.1: INIT, NAVIGATION, TABS
// ========================================

async function initAdmin() {
  adminProfile = await requireAdminAccess();
  if (!adminProfile) return;

  // Dev role switcher (localhost only, test account only)
  initDevRoleSwitcher(adminProfile);

  // Set admin info in sidebar
  document.getElementById('adminName').textContent = (adminProfile.name || 'Admin').split(' ')[0];
  document.getElementById('adminEmail').textContent = adminProfile.email || '--';

  // Show freeze/Atlas only to the privileged super-admin (Rocío)
  if (hasSuperAdminAccess(adminProfile)) {
    var freezeBtn = document.getElementById('freezeTabBtn');
    if (freezeBtn) freezeBtn.style.display = '';
    // Show Atlas Analytics nav
    var atlasNav = document.getElementById('navAtlas');
    if (atlasNav) atlasNav.style.display = '';
  }

  // Year closing: runs the pending closing, if any, before the first data load
  await ensureYearsClosed();

  // Load initial data
  await loadData();
}

// ========================================
// AUTOMATIC YEAR CLOSING
// ========================================
// The database closes a year by itself when it ends (table year_closings, function
// close_due_years()): every profile's settings of that year are saved in profile_year_settings and
// the people whose contract started during that year get the full-year allocation in profiles.
// It runs every hour inside the database, with nobody logged in. Opening the admin panel runs the
// same check (RPC ensure_years_closed, admins only), so a closing that failed is retried here and
// its error is shown on the page.

// Text from the database (names, error messages) goes into innerHTML only through this.
function escHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function showYearCloseAlert(text, detail) {
  var el = document.getElementById('yearCloseAlert');
  if (!el) return;
  el.innerHTML = '<div class="warning-box-title">⚠️ Cierre de año</div>' +
    '<div class="warning-box-text">' + escHtml(text) +
    (detail ? '<br><span style="font-size:12px">Detalle: ' + escHtml(detail) + '</span>' : '') + '</div>';
  el.style.display = '';
}

async function ensureYearsClosed() {
  try {
    var res = await db.rpc('ensure_years_closed');
    if (res.error) throw res.error;
    var st = res.data || {};
    if (st.initialised === false) {
      showYearCloseAlert('El cierre automático de año no está inicializado, así que ningún año se cerrará solo. Avisa a Daniel.');
    }
    if (st.closed_now && st.closed_now.length) {
      showToast('Año ' + st.closed_now.join(', ') + ' cerrado: sus ajustes quedaron guardados', 'success');
    }
  } catch (err) {
    console.error('Error en el cierre de año', err);
    showYearCloseAlert('El cierre automático de año no se ha podido comprobar o completar. No se ha perdido ningún dato: ' +
      'se reintenta cada hora y cada vez que se abre este panel. Si este aviso sigue apareciendo, avisa a Daniel.',
      (err && err.message) || String(err));
  }
}

// Labels for the "Cierre de año" card (Archivo Anual).
var YEAR_CLOSE_FIELDS = [
  ['annual_days', 'Vacaciones', ''], ['personal_days', 'D.R. Empleado', ''], ['school_days', 'D.R. Empresa', ''],
  ['med_appt_hours', 'Visita médica', 'h'], ['unpaid_days', 'Permiso no retribuido', ''],
  ['prep_time_yearly', 'Horas no lectivas', 'h']
];
var YEAR_CLOSE_SOURCES = {
  cron: 'automático', admin: 'al abrir el panel de administración',
  profile_update: 'al modificar un perfil', manual: 'manual'
};
var YEAR_CLOSE_REASONS = {
  inactive: 'inactivo', contract_end: 'con fecha de baja',
  changed: 'ajustes modificados antes del cierre', created_after: 'perfil creado después de fin de año'
};

// Archivo Anual > "Cierre de año": every closed year, when and how it was closed, how many
// profiles were saved, whose allocation went back to a full year (before -> after) and who was
// left as is for a manual look.
async function loadYearClosings() {
  var el = document.getElementById('yearClosingsList');
  if (!el) return;
  var res = await db.from('year_closings').select('*').order('year', { ascending: false });
  if (res.error) {
    console.error('Error loading year closings', res.error);
    el.innerHTML = '<div class="form-hint" style="color:#b91c1c">No se pudo cargar el historial de cierres.</div>';
    return;
  }
  var rows = res.data || [];
  var lastYear = new Date().getFullYear() - 1;
  var fmtDate = function(ts) {
    return new Date(ts).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
  };
  var html = '';
  if (!rows.some(function(c) { return c.year >= lastYear; })) {
    html += '<div class="warning-box" style="margin-bottom:12px"><div class="warning-box-text">El año ' + lastYear +
      ' está pendiente de cierre. Se cierra solo; si este aviso sigue apareciendo, avisa a Daniel.</div></div>';
  }
  rows.forEach(function(c) {
    var d = c.details || {};
    var reset = d.reset || [];
    var review = d.review || [];
    html += '<div style="padding:12px 0;border-bottom:1px solid #e0e7ff">' +
      '<div style="font-weight:700;color:var(--primary)">Año ' + escHtml(c.year) + ' · cerrado el ' + escHtml(fmtDate(c.closed_at)) +
        ' (' + escHtml(YEAR_CLOSE_SOURCES[c.source] || c.source) + ')</div>' +
      '<div class="form-hint">' + escHtml(c.profiles_saved) + ' perfiles guardados · ' +
        (c.reset_at ? escHtml(c.profiles_reset) + ' con asignación devuelta a año completo'
                    : 'asignaciones de año completo pendientes') + '</div>';
    reset.forEach(function(p) {
      var before = p.before || {}, after = p.after || {};
      var parts = [];
      YEAR_CLOSE_FIELDS.forEach(function(f) {
        if (Number(before[f[0]]) === Number(after[f[0]])) return;
        parts.push(f[1] + ' ' + escHtml(before[f[0]]) + f[2] + ' → ' + escHtml(after[f[0]]) + f[2]);
      });
      html += '<div style="font-size:13px;margin-top:6px"><strong>' + escHtml(p.name) + '</strong>: ' + parts.join(' · ') + '</div>';
    });
    if (review.length) {
      html += '<div style="font-size:13px;margin-top:6px;color:#92400e">Sin cambios, revisar a mano si hace falta: ' +
        review.map(function(p) { return escHtml(p.name) + ' (' + escHtml(YEAR_CLOSE_REASONS[p.reason] || p.reason) + ')'; }).join(', ') + '</div>';
    }
    html += '</div>';
  });
  if (!rows.length) html += '<div class="form-hint">Todavía no hay ningún año cerrado.</div>';
  el.innerHTML = html;
}

async function loadData(forceRefresh) {
  // Clear caches on refresh
  if (forceRefresh) {
    cachedTeachers = null;
    cachedAdmins = null;
    cachedPunches = null;
    cachedHolidays = null;
    cachedPaidHours = null;
    cachedSchoolHolidays = null;
    cachedJornadaSegments = null;
    cachedYearSettings = {};
  }
  updateMonthDisplay();
  updateWeekDisplay();
  await Promise.all([
    loadStatsGrid(),
    loadTeachersTable(),
    loadAdminWorkersTable(),
    loadPendingProfiles()
  ]);
}

// Refresh admin views after Atlas (chat widget) changes punch/holiday data.
// Only refresh what's already been loaded to avoid unnecessary queries.
window.onAtlasDataChanged = function() {
  if (sectionsLoaded['teachers']) loadData(true);
  if (sectionsLoaded['holidays'] && typeof loadHolidayData === 'function') {
    cachedHolidays = null;
    loadHolidayData();
  }
};

// --- Sidebar Navigation ---
function showSection(section) {
  document.querySelectorAll('.content-section').forEach(function(s) { s.classList.remove('active'); });
  document.querySelectorAll('.nav-item').forEach(function(n) { n.classList.remove('active'); });

  var sectionEl = document.getElementById('section-' + section);
  if (sectionEl) sectionEl.classList.add('active');

  var navEl = document.querySelector('.nav-item[data-section="' + section + '"]');
  if (navEl) navEl.classList.add('active');

  // Load section data on first visit
  if (!sectionsLoaded[section]) {
    sectionsLoaded[section] = true;
    if (section === 'teachers') loadData();
    else if (section === 'holidays') {
      if (typeof loadHolidayData === 'function') loadHolidayData();
    }
    else if (section === 'archive') {
      if (typeof loadArchivoAnual === 'function') loadArchivoAnual();
    }
    else if (section === 'atlas') {
      if (typeof loadAtlasStats === 'function') loadAtlasStats();
    }
    else if (section === 'settings') {
      if (typeof loadSettings === 'function') loadSettings();
    }
  }

  // Close mobile sidebar
  document.getElementById('sidebar').classList.remove('open');
}

// --- Tab Switching (Horas de Empleados tabs) ---
function switchTab(btn, tabId) {
  // Deactivate all tabs and tab contents within the teachers section
  var tabBar = btn.parentElement;
  tabBar.querySelectorAll('.tab').forEach(function(t) { t.classList.remove('active'); });
  btn.classList.add('active');

  // Hide all tab-content siblings
  var section = document.getElementById('section-teachers');
  section.querySelectorAll('.tab-content').forEach(function(tc) { tc.classList.remove('active'); });
  var target = document.getElementById(tabId);
  if (target) target.classList.add('active');

  // Load tab-specific data
  if (tabId === 'teachersListTab') loadTeachersTable();
  else if (tabId === 'adminsListTab') loadAdminWorkersTable();
  else if (tabId === 'paidHoursTab' && typeof loadPaidHoursTab === 'function') loadPaidHoursTab();
  else if (tabId === 'freezeTab' && typeof loadFreezeTab === 'function') loadFreezeTab();
}

// --- Sub-tab Switching (Vacaciones sub-tabs) ---
function switchSubTab(btn, subtabId) {
  var tabBar = btn.parentElement;
  tabBar.querySelectorAll('.sub-tab').forEach(function(t) { t.classList.remove('active'); });
  btn.classList.add('active');

  document.querySelectorAll('.sub-tab-content').forEach(function(tc) { tc.classList.remove('active'); });
  var target = document.getElementById(subtabId);
  if (target) target.classList.add('active');

  // Load sub-tab data
  if (subtabId === 'solicitudesContent' && typeof loadPendingRequests === 'function') loadPendingRequests();
  else if (subtabId === 'resumenContent' && typeof loadHolidayOverview === 'function') loadHolidayOverview();
  else if (subtabId === 'calendarViewContent' && typeof loadHolidayCalendar === 'function') loadHolidayCalendar();
  else if (subtabId === 'drEmpresaContent' && typeof loadDREmpresa === 'function') loadDREmpresa();
  else if (subtabId === 'festivosContent' && typeof loadFestivos === 'function') loadFestivos();
}

// --- Inner Tab Switching (Solicitudes: Pendientes / Aprobadas) ---
function switchInnerTab(btn, innertabId) {
  var tabBar = btn.parentElement;
  tabBar.querySelectorAll('.tab').forEach(function(t) { t.classList.remove('active'); });
  btn.classList.add('active');

  document.querySelectorAll('.inner-tab-content').forEach(function(tc) { tc.classList.remove('active'); });
  var target = document.getElementById(innertabId);
  if (target) target.classList.add('active');

  if (innertabId === 'pendientesContent' && typeof loadPendingRequests === 'function') loadPendingRequests();
  else if (innertabId === 'aprobadasContent' && typeof loadApprovedRequests === 'function') loadApprovedRequests();
}

// --- Mobile Sidebar Toggle ---
function toggleSidebar() {
  document.getElementById('sidebar').classList.toggle('open');
}

// --- Navigate to Teacher page ---
function goToTeacher() {
  window.location.href = 'teacher.html';
}

// --- Modal System ---
// opts.anchorTop: pin the modal to the top (header stays put while content height changes).
function openModal(title, bodyHtml, wide, opts) {
  document.getElementById('modalTitle').textContent = title;
  document.getElementById('modalBody').innerHTML = bodyHtml;
  var container = document.getElementById('modalContainer');
  if (wide) {
    container.style.maxWidth = '900px';
  } else {
    container.style.maxWidth = '600px';
  }
  var overlay = document.getElementById('modalOverlay');
  var anchorTop = !!(opts && opts.anchorTop);
  // Reset scroll only when switching into top-anchored mode, so month re-renders keep their position
  if (anchorTop && !overlay.classList.contains('modal-overlay--top')) overlay.scrollTop = 0;
  overlay.classList.toggle('modal-overlay--top', anchorTop);
  overlay.classList.add('active');
}

function closeModal() {
  var overlay = document.getElementById('modalOverlay');
  overlay.classList.remove('active');
  overlay.classList.remove('modal-overlay--top');
}

// Close modal on backdrop click
document.addEventListener('click', function(e) {
  var overlay = document.getElementById('modalOverlay');
  if (e.target === overlay) closeModal();
});


// ========================================
// TASK 2.2: STATE MANAGEMENT & NAVIGATION
// ========================================

function setHoursViewMode(mode) {
  viewMode = mode;
  // When switching to weekly: from a PAST month, jump to that month's first week; from the
  // CURRENT month, stay on the current week.
  if (mode === 'weekly') weekOffset = monthOffset === 0 ? 0 : weekOffsetForFirstWeekOfMonth(monthOffset);

  // Update all toggle buttons across both tabs
  document.querySelectorAll('.toggle-btn').forEach(function(btn) {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });

  // Show/hide month and week selectors
  var showMonth = mode === 'monthly';
  ['monthSelector', 'adminMonthSelector'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.style.display = showMonth ? '' : 'none';
  });
  ['weekSelector', 'adminWeekSelector'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.style.display = showMonth ? 'none' : '';
  });

  // Update period column headers
  var headerText = mode === 'monthly' ? 'Horas Mes' : 'Horas Semana';
  var teacherHeader = document.getElementById('teacherPeriodHeader');
  var adminHeader = document.getElementById('adminPeriodHeader');
  if (teacherHeader) teacherHeader.textContent = headerText;
  if (adminHeader) adminHeader.textContent = headerText;

  // Progress column: annual progress in monthly view, weekly progress in weekly view
  var progressHeaderText = mode === 'weekly' ? 'Progreso Semanal' : 'Progreso Anual';
  var teacherProgressHeader = document.getElementById('teacherProgressHeader');
  var adminProgressHeader = document.getElementById('adminProgressHeader');
  if (teacherProgressHeader) teacherProgressHeader.textContent = progressHeaderText;
  if (adminProgressHeader) adminProgressHeader.textContent = progressHeaderText;

  updateMonthDisplay();
  updateWeekDisplay();

  // Reload data
  cachedPunches = null;
  Promise.all([loadStatsGrid(), loadTeachersTable(), loadAdminWorkersTable()]);
}

function changeMonth(delta) {
  // Don't allow going to future months
  if (delta > 0 && monthOffset >= 0) return;
  monthOffset += delta;
  if (monthOffset > 0) monthOffset = 0;
  updateMonthDisplay();
  cachedPunches = null;
  Promise.all([loadStatsGrid(), loadTeachersTable(), loadAdminWorkersTable()]);
}

function changeWeek(delta) {
  if (delta > 0 && weekOffset >= 0) return;
  weekOffset += delta;
  if (weekOffset > 0) weekOffset = 0;
  updateWeekDisplay();
  cachedPunches = null;
  Promise.all([loadStatsGrid(), loadTeachersTable(), loadAdminWorkersTable()]);
}

function updateMonthDisplay() {
  var range = getMonthRange();
  var monthNames = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
    'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  var label = monthNames[range.month] + ' de ' + range.year;
  var badge = monthOffset === 0 ? ' <span class="actual-badge">ACTUAL</span>' : '';

  ['monthDisplay', 'adminMonthDisplay'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = label + badge;
  });

  // Disable next button when at current month
  ['nextMonthBtn', 'adminNextMonthBtn'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.disabled = monthOffset >= 0;
  });

  // Update stats period label
  var periodLabel = document.getElementById('statPeriodLabel');
  if (periodLabel) {
    periodLabel.textContent = viewMode === 'monthly'
      ? 'Horas en ' + monthNames[range.month].charAt(0).toUpperCase() + monthNames[range.month].slice(1)
      : 'Horas esta Semana';
  }
}

function updateWeekDisplay() {
  var range = getWeekRange();
  var badge = weekOffset === 0 ? ' <span class="actual-badge">ACTUAL</span>' : '';

  ['weekDisplay', 'adminWeekDisplay'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = range.weekLabel + badge;
  });

  ['nextWeekBtn', 'adminNextWeekBtn'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.disabled = weekOffset >= 0;
  });

  // Update stats period label for weekly
  if (viewMode === 'weekly') {
    var periodLabel = document.getElementById('statPeriodLabel');
    if (periodLabel) periodLabel.textContent = 'Horas esta Semana';
  }
}

function getMonthRange() {
  var now = new Date();
  var d = new Date(now.getFullYear(), now.getMonth() + monthOffset, 1);
  var year = d.getFullYear();
  var month = d.getMonth();
  var monthNames = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
    'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  var start = formatDate(d);
  var lastDay = new Date(year, month + 1, 0);
  var end = formatDate(lastDay);
  return { start: start, end: end, year: year, month: month, monthName: monthNames[month] };
}

function getWeekRange() {
  var now = new Date();
  // Get current Monday
  var day = now.getDay();
  var diff = day === 0 ? -6 : 1 - day;
  var monday = new Date(now);
  monday.setDate(now.getDate() + diff + (weekOffset * 7));
  var sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);

  var start = formatDate(monday);
  var end = formatDate(sunday);

  // Week number (ISO)
  var tempDate = new Date(monday);
  tempDate.setHours(0, 0, 0, 0);
  tempDate.setDate(tempDate.getDate() + 3 - ((tempDate.getDay() + 6) % 7));
  var week1 = new Date(tempDate.getFullYear(), 0, 4);
  var weekNum = 1 + Math.round(((tempDate - week1) / 86400000 - 3 + ((week1.getDay() + 6) % 7)) / 7);

  var monthNames = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  var weekLabel = 'Sem ' + weekNum + ': ' + monday.getDate() + ' ' + monthNames[monday.getMonth()] + ' - ' + sunday.getDate() + ' ' + monthNames[sunday.getMonth()];

  return { start: start, end: end, weekLabel: weekLabel };
}

// Dates of the admin overview (tables, stats card, export). Every yearly figure is computed for
// the YEAR OF THE VIEWED PERIOD, not for the calendar year of today: in January, going back to
// "diciembre de 2026" shows 2026 with its final totals.
//   cutoffDate = end of the viewed period, or today while the period is still running
//   year       = year of cutoffDate; yearStart / yearEnd = its 1 January / 31 December
//   asOf       = "today" inside that year (31 December when a past year is viewed)
//   punchFrom / punchTo = punch window to load: the year so far plus a period that starts in
//                the previous year (the week 28 dic - 3 ene)
function viewYearInfo() {
  var today = formatDate(new Date());
  var periodRange = viewMode === 'monthly' ? getMonthRange() : getWeekRange();
  var cutoffDate = periodRange.end < today ? periodRange.end : today;
  var year = yearOfDate(cutoffDate);
  var yearStart = year + '-01-01';
  var yearEnd = year + '-12-31';
  var asOf = today < yearEnd ? today : yearEnd;
  return {
    today: today, periodRange: periodRange, cutoffDate: cutoffDate,
    year: year, yearStart: yearStart, yearEnd: yearEnd, asOf: asOf,
    punchFrom: periodRange.start < yearStart ? periodRange.start : yearStart,
    punchTo: asOf
  };
}

// Identity of the overview view on screen: the navigation state (mode + month / week offset).
// Each navigation starts its own set of loaders and the loads can finish out of order (the 2026
// punch window is ~17 requests, a January window 1-2). A loader keeps the key it was started with
// and renders only if it is still the current one, so an older, slower load never overwrites the
// tables of the period on screen. Every skipped render has a newer loader that renders.
function viewKey() {
  return viewMode + '|' + (viewMode === 'monthly' ? monthOffset : weekOffset);
}


// ========================================
// TASK 2.3: HOURS CALCULATION UTILITIES
// ========================================

function calculateDayHours(punches) {
  if (!punches || !punches.length) return 0;
  // Filter to IN/OUT only, sort by time
  var sorted = punches
    .filter(function(p) { return p.punch_type === 'IN' || p.punch_type === 'OUT'; })
    .sort(function(a, b) { return (a.time || '').localeCompare(b.time || ''); });

  var total = 0;
  for (var i = 0; i < sorted.length - 1; i += 2) {
    if (sorted[i].punch_type === 'IN' && sorted[i + 1] && sorted[i + 1].punch_type === 'OUT') {
      var inParts = sorted[i].time.split(':').map(Number);
      var outParts = sorted[i + 1].time.split(':').map(Number);
      var diff = (outParts[0] * 60 + outParts[1]) - (inParts[0] * 60 + inParts[1]);
      if (diff > 0) total += diff / 60;
    }
  }
  return Math.round(total * 100) / 100;
}

function calculateHoursFromPunches(punches, startDate, endDate) {
  if (!punches || !punches.length) return 0;
  // Filter punches to date range
  var filtered = punches.filter(function(p) {
    return p.date >= startDate && p.date <= endDate && (p.punch_type === 'IN' || p.punch_type === 'OUT');
  });

  // Group by date
  var byDate = {};
  filtered.forEach(function(p) {
    if (!byDate[p.date]) byDate[p.date] = [];
    byDate[p.date].push(p);
  });

  var total = 0;
  Object.values(byDate).forEach(function(dayPunches) {
    total += calculateDayHours(dayPunches);
  });
  return Math.round(total * 100) / 100;
}

function getWeekBounds(date) {
  var d = new Date(date);
  var day = d.getDay();
  var diffToMonday = day === 0 ? -6 : 1 - day;
  var monday = new Date(d);
  monday.setDate(d.getDate() + diffToMonday);
  var sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  return { start: formatDate(monday), end: formatDate(sunday) };
}

function formatDate(d) {
  if (typeof d === 'string') return d;
  var year = d.getFullYear();
  var month = String(d.getMonth() + 1).padStart(2, '0');
  var day = String(d.getDate()).padStart(2, '0');
  return year + '-' + month + '-' + day;
}

function formatDateDisplay(d) {
  if (typeof d === 'string') d = new Date(d + 'T12:00:00');
  return d.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

// Sub-line for partial-year staff, shown under the annual figure in "Esperado/Año".
// The column keeps showing the CONTRACT's annual hours (e.g. 1000h) — that's what the header
// means — and this explains what that actually amounts to for their employment window
// (e.g. "261h · desde 21 sep"), so the progress bar's % and "h esp" make sense.
function contractPeriodNote(contractStart, contractEnd, proratedHours) {
  if (!contractStart && !contractEnd) return '';
  var mon = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
  var fmt = function(d) {
    var p = String(d).split('-');
    return parseInt(p[2], 10) + ' ' + mon[parseInt(p[1], 10) - 1];
  };
  var range;
  if (contractStart && contractEnd) range = fmt(contractStart) + ' – ' + fmt(contractEnd);
  else if (contractStart) range = 'desde ' + fmt(contractStart);
  else range = 'hasta ' + fmt(contractEnd);
  return '<div style="font-size:10px;color:#64748b;margin-top:2px;white-space:nowrap" ' +
    'title="Contrato parcial: las horas anuales se prorratean al periodo trabajado">' +
    '→ ' + Math.round(proratedHours) + 'h · ' + range + '</div>';
}

// Sub-line for people whose jornada changes during this year: the latest change
// ("20% → 80% desde 1 oct"); the tooltip lists the whole history. '' when no change this year.
function jornadaChangeNote(changes, segments, isAdmin) {
  if (!changes || !changes.length) return '';
  var mon = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
  var fmt = function(d) {
    var p = String(d).split('-');
    return parseInt(p[2], 10) + ' ' + mon[parseInt(p[1], 10) - 1];
  };
  var last = changes[changes.length - 1];
  var title = 'Cambios de jornada: ' + (segments || []).map(function(s) {
    return 'desde ' + fmt(s.valid_from) + ' ' + String(s.valid_from).substring(0, 4) + ' ' +
      jornadaPctLabel(s.yearly_hours, isAdmin) + ' (' + s.yearly_hours + 'h)';
  }).join(' · ');
  return '<div style="font-size:10px;color:#64748b;margin-top:2px;white-space:nowrap" title="' + title + '">' +
    jornadaPctLabel(last.fromHours, isAdmin) + ' → ' + jornadaPctLabel(last.toHours, isAdmin) + ' desde ' + fmt(last.date) + '</div>';
}

// "Esperado/Año" cell content. Without jornada segments this is exactly the previous output.
function esperadoCellHtml(p, nominalYearly, jt, segments, isAdmin) {
  if (!jt.hasSegments) return nominalYearly + 'h' + contractPeriodNote(p.contract_start, p.contract_end, jt.expectedYearly);
  var sub1 = (p.contract_start || p.contract_end)
    ? contractPeriodNote(p.contract_start, p.contract_end, jt.expectedYearly)
    : '<div style="font-size:10px;color:#64748b;margin-top:2px;white-space:nowrap" ' +
      'title="Jornada variable: horas anuales ponderadas por tramos">→ ' + Math.round(jt.expectedYearly) + 'h este año</div>';
  return jt.currentRate + 'h' + sub1 + jornadaChangeNote(jt.changes, segments, isAdmin);
}

// ========================================
// SETTINGS MODAL HELPERS — contract proration + hours/% linkage
// ========================================

// Field-id maps so one set of helpers can drive all four modals.
var CONTRACT_FIELDS = {
  editTeacher: { admin: false, start: 'editContractStart', end: 'editContractEnd',
    annual: 'editAnnualDays', personal: 'editPersonalDays', school: 'editSchoolDays',
    medAppt: 'editMedApptHours', unpaid: 'editUnpaidDays', prep: 'editPrepTime',
    hours: null, pct: null, note: 'editProrateNote',
    segList: 'editSegList', segDate: 'editSegDate', segPct: 'editSegPct', segHours: 'editSegHours', segTotal: 'editSegTotal',
    segFormTitle: 'editSegFormTitle', segActions: 'editSegActions' },
  editAdmin: { admin: true, start: 'editAdminContractStart', end: 'editAdminContractEnd',
    annual: 'editAdminAnnualDays', personal: 'editAdminPersonalDays', school: 'editAdminSchoolDays',
    medAppt: 'editAdminMedApptHours', unpaid: 'editAdminUnpaidDays', prep: null,
    hours: null, pct: null, note: 'editAdminProrateNote',
    segList: 'editAdminSegList', segDate: 'editAdminSegDate', segPct: 'editAdminSegPct', segHours: 'editAdminSegHours', segTotal: 'editAdminSegTotal',
    segFormTitle: 'editAdminSegFormTitle', segActions: 'editAdminSegActions' },
  addTeacher: { admin: false, start: 'addTeacherContractStart', end: 'addTeacherContractEnd',
    annual: 'addTeacherAnnual', personal: 'addTeacherPersonal', school: 'addTeacherSchool',
    medAppt: null, unpaid: null, prep: 'addTeacherPrep',
    hours: 'addTeacherExpected', pct: 'addTeacherHoursPct', note: 'addTeacherProrateNote',
    segList: null, segDate: null, segPct: null, segHours: null },
  addAdmin: { admin: true, start: 'addAdminContractStart', end: 'addAdminContractEnd',
    annual: 'addAdminAnnual', personal: 'addAdminPersonal', school: 'addAdminSchool',
    medAppt: null, unpaid: null, prep: null,
    hours: 'addAdminExpected', pct: 'addAdminHoursPct', note: 'addAdminProrateNote',
    segList: null, segDate: null, segPct: null, segHours: null }
};

// Jornada periods being edited in the open edit modal (in memory until "Guardar Cambios").
// { ctx, profileId, original: [{valid_from, yearly_hours}] (DB rows), staged: [...] (periods, ALWAYS >= 1:
//   the first period starts at Alta or 1 Jan),
//   editIdx: index of the period loaded in the form (null = adding a change) }
// Storage: one period = no jornada_segments rows (rate in profiles.expected_yearly_hours, today's
// code path); two or more periods = one row per period.
var jornadaEdit = null;

// Share of the year's working days covered by [contractStart, contractEnd]. 1 = full year.
function contractWindowFraction(contractStart, contractEnd) {
  if (!contractStart && !contractEnd) return 1;
  var holidaySet = buildSchoolHolidayDateSet(cachedSchoolHolidays || []);
  var year = new Date().getFullYear();
  var cur = new Date(year, 0, 1), end = new Date(year, 11, 31);
  var all = 0, inWindow = 0;
  while (cur <= end) {
    var dow = cur.getDay();
    var ds = formatDate(cur);
    if (dow !== 0 && dow !== 6 && !holidaySet.has(ds)) {
      all++;
      if (!((contractStart && ds < contractStart) || (contractEnd && ds > contractEnd))) inWindow++;
    }
    cur.setDate(cur.getDate() + 1);
  }
  return all > 0 ? inWindow / all : 1;
}

// Re-fills the leave-day / prep-time fields to the share of the year actually worked.
// Always prorates from the FULL-TIME DEFAULTS (never from the field's current value) so
// changing the dates twice can't compound. Values stay editable afterwards.
function prorateAllocationFields(ctx) {
  var m = CONTRACT_FIELDS[ctx];
  if (!m) return;
  var startEl = document.getElementById(m.start), endEl = document.getElementById(m.end);
  var wf = contractWindowFraction(startEl ? startEl.value : '', endEl ? endEl.value : '');
  var base = m.admin ? ADMIN_DEFAULTS : DEFAULTS;
  var set = function(id, val) { var el = id && document.getElementById(id); if (el) el.value = val; };

  // Leave DAYS scale only with the period worked (Conveni Art. 23 "en proporció al temps
  // treballat") — a part-timer still gets the full day count for a full year.
  set(m.annual, Math.round(base.ANNUAL_DAYS * wf));
  set(m.personal, Math.round(base.PERSONAL_DAYS * wf));
  set(m.school, Math.round(base.SCHOOL_DAYS * wf));
  set(m.medAppt, Math.round(base.MEDICAL_APPT_HOURS * wf));
  set(m.unpaid, Math.round(base.UNPAID_DAYS * wf));

  // Prep time is measured in HOURS, so it scales with the jornada percentage as well as the
  // period (e.g. 70h full-time × 85% jornada × 28% of the year).
  // Edit modals have no hours field: the rate is the (single) jornada period's.
  var hoursEl = m.hours && document.getElementById(m.hours);
  var fullTime = (m.admin ? ADMIN_DEFAULTS : DEFAULTS).FULLTIME_YEARLY_HOURS;
  var jornada = 1;
  var h = (jornadaEdit && jornadaEdit.ctx === ctx) ? jornadaEdit.staged[0].yearly_hours : (hoursEl ? parseFloat(hoursEl.value) : NaN);
  if (fullTime && !isNaN(h) && h > 0) jornada = Math.min(1, h / fullTime);
  if (jornadaHasChanges(ctx)) {
    set(m.prep, jornadaPrepHours(ctx)); // jornada changes: prep follows each segment's %
  } else {
    set(m.prep, Math.round(base.PREP_TIME_YEARLY * jornada * wf * 10) / 10);
  }

  var noteEl = document.getElementById(m.note);
  if (noteEl) {
    noteEl.textContent = wf < 1
      ? 'Permisos prorrateados al ' + Math.round(wf * 100) + '% del año laborable. Puedes ajustarlos a mano.'
      : 'Periodo completo: asignación anual entera.';
  }

  // Edit modals: the first jornada period follows Alta, and the yearly total follows the window.
  if (jornadaEdit && jornadaEdit.ctx === ctx) {
    syncJornadaBaseDate(ctx);
    renderJornadaSegments(ctx);
  }
}

// Horas Anuales Esperadas <-> % de jornada completa. Either field drives the other.
function syncHoursFromPct(ctx) {
  var m = CONTRACT_FIELDS[ctx]; if (!m) return;
  var base = (m.admin ? ADMIN_DEFAULTS : DEFAULTS).FULLTIME_YEARLY_HOURS;
  var pctEl = document.getElementById(m.pct), hEl = document.getElementById(m.hours);
  if (!pctEl || !hEl) return;
  var pct = parseFloat(pctEl.value);
  if (isNaN(pct) || pct < 0) return;
  hEl.value = Math.round(base * pct / 100);
}
function syncPctFromHours(ctx) {
  var m = CONTRACT_FIELDS[ctx]; if (!m) return;
  var base = (m.admin ? ADMIN_DEFAULTS : DEFAULTS).FULLTIME_YEARLY_HOURS;
  var pctEl = document.getElementById(m.pct), hEl = document.getElementById(m.hours);
  if (!pctEl || !hEl || !base) return;
  var h = parseFloat(hEl.value);
  if (isNaN(h) || h < 0) return;
  pctEl.value = Math.round(h / base * 1000) / 10;
}

// ========================================
// CAMBIOS DE JORNADA (edit-teacher / edit-admin modals)
// ========================================

// The "Jornada" section of the edit modals: the periods list (Desde, % jornada, Horas/año, hours
// this year, ✏️/🗑️), this year's total and ONE form row to add a change or edit a period.
function jornadaSectionHtml(ctx) {
  var m = CONTRACT_FIELDS[ctx];
  var full = (m.admin ? ADMIN_DEFAULTS : DEFAULTS).FULLTIME_YEARLY_HOURS;
  return '<div class="settings-section">' +
    '<div class="settings-section-title">📊 Jornada</div>' +
    '<div id="' + m.segList + '"></div>' +
    '<div class="jornada-total" id="' + m.segTotal + '"></div>' +
    '<div class="jornada-form-title" id="' + m.segFormTitle + '"></div>' +
    '<div class="jornada-form">' +
      '<div class="jornada-field jornada-field-date">' +
        '<label class="setting-label" for="' + m.segDate + '">Desde</label>' +
        '<input type="date" class="setting-input" id="' + m.segDate + '">' +
      '</div>' +
      '<div class="jornada-field">' +
        '<label class="setting-label" for="' + m.segPct + '">% jornada</label>' +
        '<input type="number" step="0.1" class="setting-input" id="' + m.segPct + '" oninput="syncSegHoursFromPct(\'' + ctx + '\')">' +
      '</div>' +
      '<div class="jornada-field">' +
        '<label class="setting-label" for="' + m.segHours + '">Horas/año</label>' +
        '<input type="number" class="setting-input" id="' + m.segHours + '" oninput="syncSegPctFromHours(\'' + ctx + '\')">' +
      '</div>' +
      '<div class="jornada-form-actions" id="' + m.segActions + '"></div>' +
    '</div>' +
    '<div class="form-hint" style="margin-top:8px">100% = ' + full + 'h/año. Si la jornada cambia durante el año, añade la fecha y el nuevo %.</div>' +
  '</div>';
}

// Loads the person's jornada rows into jornadaEdit. false = could not load (modal must not open).
// Without rows the periods list starts with ONE period: Alta (or 1 Jan) at the profile's current rate.
async function loadJornadaEdit(ctx, userId, profile) {
  var segRes = await db.from('jornada_segments').select('valid_from, yearly_hours').eq('profile_id', userId).order('valid_from');
  if (segRes.error) { showToast('Error al cargar los cambios de jornada', 'error'); return false; }
  if (!cachedSchoolHolidays) {
    var shRes = await db.from('school_holidays').select('*');
    cachedSchoolHolidays = shRes.data || [];
  }
  var rows = (segRes.data || []).map(function(r) { return { valid_from: r.valid_from, yearly_hours: r.yearly_hours }; });
  var fallback = (CONTRACT_FIELDS[ctx].admin ? ADMIN_DEFAULTS : DEFAULTS).EXPECTED_YEARLY_HOURS;
  var periods = rows.length ? rows.map(function(r) { return { valid_from: r.valid_from, yearly_hours: r.yearly_hours }; }) : [{
    valid_from: (profile && profile.contract_start) || (new Date().getFullYear() + '-01-01'),
    yearly_hours: (profile && profile.expected_yearly_hours) || fallback
  }];
  jornadaEdit = { ctx: ctx, profileId: userId, original: rows, staged: periods, editIdx: null };
  return true;
}

// true when the open modal has two or more jornada periods (rate changes during the year).
function jornadaHasChanges(ctx) {
  return !!(jornadaEdit && jornadaEdit.ctx === ctx && jornadaEdit.staged.length > 1);
}

// Start date of the first period: the modal's Alta, or 1 January of the current year.
function jornadaBaseDate(ctx) {
  var m = CONTRACT_FIELDS[ctx];
  var startEl = m && document.getElementById(m.start);
  return (startEl && startEl.value) || (new Date().getFullYear() + '-01-01');
}

// Keeps the first period's date on Alta / 1 Jan when Alta changes (only if it stays before the next period).
function syncJornadaBaseDate(ctx) {
  if (!jornadaEdit || jornadaEdit.ctx !== ctx) return;
  var staged = jornadaEdit.staged;
  var base = jornadaBaseDate(ctx);
  if (staged.length === 1 || base < staged[1].valid_from) staged[0].valid_from = base;
}

// This year's expected hours for the staged periods (saved or not), computed like the overview's
// Esperado/Año sub-line (same calendar, contract window and computeJornadaTargets).
// Returns the computeJornadaTargets result: .expectedYearly (total) and .perSegmentYearly (per period).
function jornadaYearTargets(ctx) {
  var m = CONTRACT_FIELDS[ctx];
  var staged = jornadaEdit.staged;
  var startEl = document.getElementById(m.start), endEl = document.getElementById(m.end);
  var cs = (startEl && startEl.value) || null, ce = (endEl && endEl.value) || null;
  var precomputed = precomputeWorkingDaysForYear(buildSchoolHolidayDateSet(cachedSchoolHolidays || []));
  var progress = getTeacherProgress(precomputed, null, 0, cs, ce);
  var t = computeJornadaTargets({
    profile: { expected_yearly_hours: staged[0].yearly_hours, hours_adjustment: 0 },
    segments: staged.length > 1 ? staged : [],
    fallback: (m.admin ? ADMIN_DEFAULTS : DEFAULTS).EXPECTED_YEARLY_HOURS,
    allWorkingDays: precomputed.allWorkingDays, passedWorkingDays: precomputed.passedWorkingDays, holidayDates: null,
    contractStart: cs, contractEnd: ce, windowFraction: progress.windowFraction,
    totalWorkingDays: progress.totalWorkingDays, progressRatio: progress.progressRatio, todayStr: formatDate(new Date())
  });
  return t;
}

// Rounds the per-period hours so that the shown rows add up to the shown (rounded) total
// (largest remainder).
function jornadaRoundRows(values, total) {
  var out = values.map(function(v) { return Math.floor(v); });
  var rest = Math.round(total) - out.reduce(function(a, b) { return a + b; }, 0);
  var order = values.map(function(v, i) { return i; }).sort(function(a, b) {
    return (values[b] - Math.floor(values[b])) - (values[a] - Math.floor(values[a]));
  });
  for (var k = 0; k < order.length && rest > 0; k++, rest--) out[order[k]]++;
  return out;
}

function clearJornadaForm(ctx) {
  var m = CONTRACT_FIELDS[ctx];
  [m.segDate, m.segPct, m.segHours].forEach(function(id) { var el = document.getElementById(id); if (el) el.value = ''; });
}

// ✏️ on any row: loads that period into the form (date, %, horas/año); the form's button saves it.
function editJornadaPeriod(ctx, idx) {
  var m = CONTRACT_FIELDS[ctx];
  if (!m || !jornadaEdit || jornadaEdit.ctx !== ctx || !jornadaEdit.staged[idx]) return;
  jornadaEdit.editIdx = idx;
  var s = jornadaEdit.staged[idx];
  document.getElementById(m.segDate).value = s.valid_from;
  document.getElementById(m.segHours).value = s.yearly_hours;
  syncSegPctFromHours(ctx);
  renderJornadaSegments(ctx);
}

function cancelJornadaEdit(ctx) {
  if (!jornadaEdit || jornadaEdit.ctx !== ctx) return;
  jornadaEdit.editIdx = null;
  clearJornadaForm(ctx);
  renderJornadaSegments(ctx);
}

// Form title + buttons: "➕ Añadir" when adding, "💾 Guardar" / "Cancelar" when editing a period.
function renderJornadaForm(ctx) {
  var m = CONTRACT_FIELDS[ctx];
  var titleEl = document.getElementById(m.segFormTitle), actEl = document.getElementById(m.segActions);
  if (!titleEl || !actEl) return;
  var idx = jornadaEdit.editIdx;
  if (idx == null) {
    titleEl.textContent = 'Añadir cambio de jornada';
    actEl.innerHTML = '<button type="button" class="action-btn add jornada-btn" onclick="addJornadaSegment(\'' + ctx + '\')">➕ Añadir</button>';
  } else {
    titleEl.textContent = 'Editar periodo desde ' + jornadaDateLabel(jornadaEdit.staged[idx].valid_from) +
      (idx === 0 ? ' (si cambias la fecha, cambia también el Alta)' : '');
    actEl.innerHTML = '<button type="button" class="action-btn primary jornada-btn" onclick="addJornadaSegment(\'' + ctx + '\')">💾 Guardar</button>' +
      '<button type="button" class="action-btn jornada-btn jornada-btn-cancel" onclick="cancelJornadaEdit(\'' + ctx + '\')">Cancelar</button>';
  }
}

function syncSegHoursFromPct(ctx) {
  var m = CONTRACT_FIELDS[ctx]; if (!m) return;
  var base = (m.admin ? ADMIN_DEFAULTS : DEFAULTS).FULLTIME_YEARLY_HOURS;
  var pctEl = document.getElementById(m.segPct), hEl = document.getElementById(m.segHours);
  if (!pctEl || !hEl) return;
  var pct = parseFloat(pctEl.value);
  if (isNaN(pct) || pct < 0) return;
  hEl.value = Math.round(base * pct / 100);
}
function syncSegPctFromHours(ctx) {
  var m = CONTRACT_FIELDS[ctx]; if (!m) return;
  var base = (m.admin ? ADMIN_DEFAULTS : DEFAULTS).FULLTIME_YEARLY_HOURS;
  var pctEl = document.getElementById(m.segPct), hEl = document.getElementById(m.segHours);
  if (!pctEl || !hEl || !base) return;
  var h = parseFloat(hEl.value);
  if (isNaN(h) || h < 0) return;
  pctEl.value = Math.round(h / base * 1000) / 10;
}

function jornadaDateLabel(ds) {
  var mon = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
  var p = String(ds).split('-');
  return parseInt(p[2], 10) + ' ' + mon[parseInt(p[1], 10) - 1] + ' ' + p[0];
}

function renderJornadaSegments(ctx) {
  var m = CONTRACT_FIELDS[ctx];
  var el = m && document.getElementById(m.segList);
  if (!el || !jornadaEdit || jornadaEdit.ctx !== ctx) return;
  var staged = jornadaEdit.staged;
  // "Este año" = hours each period contributes to this year's total; the rows add up to the total.
  var t = jornadaYearTargets(ctx);
  var perRow = jornadaRoundRows(t.perSegmentYearly, t.expectedYearly);
  var btn = 'class="jornada-icon-btn" type="button"';
  var html = '<table class="jornada-table">' +
    '<tr><th>Desde</th><th>% jornada</th><th class="num">Horas/año</th><th class="num">Este año</th><th></th></tr>';
  staged.forEach(function(s, i) {
    html += '<tr' + (jornadaEdit.editIdx === i ? ' class="editing"' : '') + '>' +
      '<td>' + jornadaDateLabel(s.valid_from) + '</td>' +
      '<td>' + jornadaPctLabel(s.yearly_hours, m.admin) + '</td>' +
      '<td class="num">' + s.yearly_hours + 'h</td>' +
      '<td class="num">' + perRow[i] + 'h</td>' +
      '<td class="jornada-row-actions">' +
        '<button ' + btn + ' title="Editar este periodo" onclick="editJornadaPeriod(\'' + ctx + '\',' + i + ')">✏️</button>' +
        (i > 0 ? '<button ' + btn + ' title="Eliminar este cambio" onclick="deleteJornadaSegment(\'' + ctx + '\',\'' + s.valid_from + '\')">🗑️</button>' : '') +
      '</td>' +
    '</tr>';
  });
  el.innerHTML = html + '</table>';
  var totalEl = document.getElementById(m.segTotal);
  if (totalEl) totalEl.textContent = 'Total horas esperadas este año: ' + Math.round(t.expectedYearly) + 'h';
  renderJornadaForm(ctx);
}

// Yearly prep hours with jornada changes: 70h × Σ (segment % capped at 100) × share of the year's
// working days inside the modal's Alta/Baja window (same loop as contractWindowFraction).
function jornadaPrepHours(ctx) {
  var m = CONTRACT_FIELDS[ctx];
  var staged = jornadaEdit.staged;
  var startEl = document.getElementById(m.start), endEl = document.getElementById(m.end);
  var cs = startEl ? startEl.value : '', ce = endEl ? endEl.value : '';
  var fullTime = (m.admin ? ADMIN_DEFAULTS : DEFAULTS).FULLTIME_YEARLY_HOURS;
  var holidaySet = buildSchoolHolidayDateSet(cachedSchoolHolidays || []);
  var year = new Date().getFullYear();
  var cur = new Date(year, 0, 1), end = new Date(year, 11, 31);
  var all = 0, weighted = 0;
  while (cur <= end) {
    var dow = cur.getDay();
    var ds = formatDate(cur);
    if (dow !== 0 && dow !== 6 && !holidaySet.has(ds)) {
      all++;
      if (!((cs && ds < cs) || (ce && ds > ce))) weighted += Math.min(1, jornadaRateOn(staged, ds) / fullTime);
    }
    cur.setDate(cur.getDate() + 1);
  }
  return all > 0 ? Math.round(DEFAULTS.PREP_TIME_YEARLY * weighted / all * 10) / 10 : 0;
}

// Teacher modal only (admins have no prep field). Leave-day fields are never touched here.
function refreshPrepFromJornada(ctx) {
  var m = CONTRACT_FIELDS[ctx];
  var prepEl = m && m.prep && document.getElementById(m.prep);
  if (!prepEl || !jornadaEdit || jornadaEdit.ctx !== ctx) return;
  if (jornadaEdit.staged.length > 1) {
    prepEl.value = jornadaPrepHours(ctx);
  } else {
    var startEl = document.getElementById(m.start), endEl = document.getElementById(m.end);
    var wf = contractWindowFraction(startEl ? startEl.value : '', endEl ? endEl.value : '');
    var fullTime = DEFAULTS.FULLTIME_YEARLY_HOURS, jornada = 1;
    var h = jornadaEdit.staged[0].yearly_hours;
    if (!isNaN(h) && h > 0) jornada = Math.min(1, h / fullTime);
    prepEl.value = Math.round(DEFAULTS.PREP_TIME_YEARLY * jornada * wf * 10) / 10;
  }
}

function afterJornadaEdit(ctx) {
  renderJornadaSegments(ctx);
  refreshPrepFromJornada(ctx);
}

// The form's button: adds a change, or saves the period loaded with ✏️ (date, %, horas/año).
// A new change dated on the first period's start sets the first period. Changing the first
// period's date moves Alta too (the first period always starts at Alta, or 1 Jan without Alta).
function addJornadaSegment(ctx) {
  var m = CONTRACT_FIELDS[ctx];
  if (!m || !jornadaEdit || jornadaEdit.ctx !== ctx) return;
  var staged = jornadaEdit.staged;
  var ds = (document.getElementById(m.segDate).value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ds)) { showToast('Indica la fecha del cambio', 'error'); return; }
  syncJornadaBaseDate(ctx);
  var idx = jornadaEdit.editIdx;
  var viaAdd = idx == null;
  if (viaAdd && ds === staged[0].valid_from) idx = 0;
  var cur = idx == null ? null : staged[idx];
  var isFirst = idx === 0;
  var dateChanged = !cur || ds !== cur.valid_from;
  if (dateChanged) {
    var y = new Date().getFullYear(), dy = parseInt(ds.substring(0, 4), 10);
    if (dy < y - 1 || dy > y + 1) { showToast('La fecha debe estar entre ' + (y - 1) + ' y ' + (y + 1), 'error'); return; }
  }
  var cs = document.getElementById(m.start).value || '', ce = document.getElementById(m.end).value || '';
  if (isFirst) {
    if (ce && ds > ce) { showToast('La fecha del cambio debe estar dentro del periodo de contrato', 'error'); return; }
    if (staged.length > 1 && ds >= staged[1].valid_from) {
      showToast('El primer periodo debe empezar antes del siguiente cambio (' + jornadaDateLabel(staged[1].valid_from) + ')', 'error');
      return;
    }
  } else {
    if ((cs && ds < cs) || (ce && ds > ce)) { showToast('La fecha del cambio debe estar dentro del periodo de contrato', 'error'); return; }
    if (ds < staged[0].valid_from) {
      showToast('La fecha debe ser igual o posterior al inicio del primer periodo (' + jornadaDateLabel(staged[0].valid_from) + ')', 'error');
      return;
    }
    if (staged.some(function(s, i) { return i !== idx && s.valid_from === ds; })) { showToast('Ya hay un cambio de jornada en esa fecha', 'error'); return; }
  }
  var hoursStr = String(document.getElementById(m.segHours).value || '').trim();
  var hours = Number(hoursStr);
  if (!hoursStr || !Number.isInteger(hours) || hours < 1 || hours > 3000) {
    showToast('Indica un % o unas horas válidas (1–3000 h/año)', 'error');
    return;
  }
  if (cur && !dateChanged && hours === cur.yearly_hours) {
    if (viaAdd) { showToast('La jornada ya es de ' + hours + 'h en esa fecha', 'error'); return; }
    cancelJornadaEdit(ctx); // nothing changed
    return;
  }
  if (!isFirst) {
    var others = staged.filter(function(s, i) { return i !== idx; });
    var rateThen = jornadaRateOn(others, ds);
    if (hours === rateThen) { showToast('La jornada ya es de ' + rateThen + 'h en esa fecha', 'error'); return; }
  }

  var altaChanged = false;
  if (isFirst) {
    staged[0].yearly_hours = hours;
    if (dateChanged) {
      var startEl = document.getElementById(m.start);
      if (startEl && ds !== jornadaBaseDate(ctx)) { startEl.value = ds; altaChanged = true; }
      staged[0].valid_from = ds;
    }
  } else if (cur) {
    cur.valid_from = ds;
    cur.yearly_hours = hours;
  } else {
    staged.push({ valid_from: ds, yearly_hours: hours });
  }
  staged.sort(function(a, b) { return a.valid_from < b.valid_from ? -1 : (a.valid_from > b.valid_from ? 1 : 0); });
  jornadaEdit.editIdx = null;
  clearJornadaForm(ctx);
  if (altaChanged) prorateAllocationFields(ctx); // new Alta: leave days, prep and the list follow it
  afterJornadaEdit(ctx);
}

// 🗑️ on a later period. The first period is never deletable (a person always has one jornada).
function deleteJornadaSegment(ctx, validFrom) {
  if (!jornadaEdit || jornadaEdit.ctx !== ctx) return;
  var staged = jornadaEdit.staged;
  var idx = -1;
  staged.forEach(function(s, i) { if (s.valid_from === validFrom) idx = i; });
  if (idx <= 0) return;
  staged.splice(idx, 1);
  if (jornadaEdit.editIdx === idx) { jornadaEdit.editIdx = null; clearJornadaForm(ctx); }
  else if (jornadaEdit.editIdx != null && jornadaEdit.editIdx > idx) jornadaEdit.editIdx--;
  afterJornadaEdit(ctx);
}

// Saves the jornada periods. One period = no rows (its rate goes to expected_yearly_hours, as for
// everyone without changes); two or more = one row per period, via the RPC, only when they differ
// from what was loaded. Returns { ok, rate } with rate = the rate in force today, which the caller
// writes to profiles.expected_yearly_hours on every save.
async function saveJornadaIfChanged(ctx, userId, contractStart, contractEnd) {
  if (!jornadaEdit || jornadaEdit.ctx !== ctx || jornadaEdit.profileId !== userId) return { ok: true, rate: null };
  syncJornadaBaseDate(ctx);
  var staged = jornadaEdit.staged;
  var outside = staged.slice(1).some(function(s) {
    return (contractStart && s.valid_from < contractStart) || (contractEnd && s.valid_from > contractEnd);
  });
  if (outside) { showToast('Hay cambios de jornada fuera del periodo de contrato', 'error'); return { ok: false }; }
  var rows = staged.length > 1 ? staged.map(function(s) { return { valid_from: s.valid_from, yearly_hours: s.yearly_hours }; }) : [];
  var key = function(list) { return list.map(function(s) { return s.valid_from + '=' + s.yearly_hours; }).join('|'); };
  if (key(rows) !== key(jornadaEdit.original)) {
    var res = await db.rpc('save_jornada_segments', { p_profile_id: userId, p_segments: rows });
    if (res.error) { showToast('Error al guardar los cambios de jornada: ' + res.error.message, 'error'); return { ok: false }; }
    jornadaEdit.original = rows;
    cachedJornadaSegments = null;
  }
  return { ok: true, rate: jornadaRateOn(staged, formatDate(new Date())) };
}

function getProgressStatus(percent) {
  if (percent >= 98) return 'on-track';
  if (percent >= 80) return 'warning';
  return 'behind';
}

// Count working days between two dates, excluding weekends and school holidays
function countWorkingDays(startDate, endDate, schoolHolidayDates) {
  var count = 0;
  var current = new Date(startDate + 'T12:00:00');
  var end = new Date(endDate + 'T12:00:00');
  while (current <= end) {
    var day = current.getDay();
    var dateStr = formatDate(current);
    if (day !== 0 && day !== 6) {
      if (!schoolHolidayDates || !schoolHolidayDates.has(dateStr)) {
        count++;
      }
    }
    current.setDate(current.getDate() + 1);
  }
  return count;
}

// Build a Set of all school holiday dates from school_holidays records.
// year: the calendar year whose dates are kept (omitted = the current year); 'all' = every date
// of every row (used for sums over a period that can cross a year boundary).
function buildSchoolHolidayDateSet(schoolHolidays, year) {
  var dateSet = new Set();
  if (!schoolHolidays) return dateSet;
  var allYears = year === 'all';
  if (!year) year = new Date().getFullYear();
  var yearStart = year + '-01-01';
  var yearEnd = year + '-12-31';
  schoolHolidays.forEach(function(h) {
    var current = new Date(h.start_date + 'T12:00:00');
    var end = new Date(h.end_date + 'T12:00:00');
    while (current <= end) {
      var dateStr = formatDate(current);
      if (allYears || (dateStr >= yearStart && dateStr <= yearEnd)) {
        dateSet.add(dateStr);
      }
      current.setDate(current.getDate() + 1);
    }
  });
  return dateSet;
}

// Pre-compute working days for the year (weekdays minus school holidays)
// Matches Code.js precomputeWorkingDays() exactly
// asOfDate: optional cutoff date for "passed" working days (defaults to today)
// year: optional calendar year to compute (defaults to the current year)
function precomputeWorkingDaysForYear(schoolHolidayDates, asOfDate, year) {
  var now = asOfDate ? new Date(asOfDate + 'T23:59:59') : new Date();
  now.setHours(0, 0, 0, 0);
  if (!year) year = new Date().getFullYear();
  var yearStart = new Date(year, 0, 1);
  var yearEnd = new Date(year, 11, 31);
  var allWorkingDays = new Set();
  var passedWorkingDays = new Set();
  var allCount = 0;
  var passedCount = 0;
  var current = new Date(yearStart);
  current.setHours(0, 0, 0, 0);
  while (current <= yearEnd) {
    var dayOfWeek = current.getDay();
    var dateStr = formatDate(current);
    if (dayOfWeek !== 0 && dayOfWeek !== 6 && !schoolHolidayDates.has(dateStr)) {
      allWorkingDays.add(dateStr);
      allCount++;
      if (current <= now) {
        passedWorkingDays.add(dateStr);
        passedCount++;
      }
    }
    current.setDate(current.getDate() + 1);
  }
  return {
    allWorkingDays: allWorkingDays,
    allCount: allCount,
    passedWorkingDays: passedWorkingDays,
    passedCount: passedCount
  };
}

// Calculate a specific teacher's working day progress
// Matches Code.js getTeacherWorkingDayProgress(), plus mid-year contract support.
//
// contractStart / contractEnd ('YYYY-MM-DD' or null): the employment window for this year.
// Working days OUTSIDE that window are excluded from both the total and the passed counts, so a
// mid-year joiner isn't measured from January and a leaver isn't measured to December.
// `windowFraction` is that window's share of the full year — callers must multiply the yearly
// hour target by it, otherwise a full-year target would be demanded over a partial year.
// The holiday allocation is prorated by the same fraction (Conveni Art. 23, "en proporció al
// temps treballat"). Both null reproduces the previous behaviour exactly.
function getTeacherProgress(precomputed, teacherHolidayDates, allocatedDays, contractStart, contractEnd) {
  allocatedDays = allocatedDays || 0;
  var cs = contractStart || null;
  var ce = contractEnd || null;
  var outside = function(d) { return (cs && d < cs) || (ce && d > ce); };

  var allCount = precomputed.allCount;
  var passedCount = precomputed.passedCount;
  var windowFraction = 1;
  if (cs || ce) {
    var outAll = 0, outPassed = 0;
    precomputed.allWorkingDays.forEach(function(d) { if (outside(d)) outAll++; });
    precomputed.passedWorkingDays.forEach(function(d) { if (outside(d)) outPassed++; });
    allCount = Math.max(0, allCount - outAll);
    passedCount = Math.max(0, passedCount - outPassed);
    windowFraction = precomputed.allCount > 0 ? allCount / precomputed.allCount : 1;
    // NOTE: allocatedDays is NOT prorated here. The leave-day fields in the settings modal are
    // prorated explicitly when the contract period is set (see prorateAllocationFields), so the
    // stored values are already this person's real entitlement — prorating again would double it.
  }

  var holidaysTakenOnWorkingDays = 0;
  var holidaysTakenOnPassedDays = 0;
  if (teacherHolidayDates && teacherHolidayDates.size > 0) {
    teacherHolidayDates.forEach(function(dateStr) {
      if (outside(dateStr)) return; // outside the employment window — ignore
      if (precomputed.allWorkingDays.has(dateStr)) {
        holidaysTakenOnWorkingDays++;
        if (precomputed.passedWorkingDays.has(dateStr)) {
          holidaysTakenOnPassedDays++;
        }
      }
    });
  }
  var totalWorkingDays = allCount - allocatedDays;
  var passedWorkingDays = passedCount - holidaysTakenOnPassedDays;
  totalWorkingDays = Math.max(0, totalWorkingDays);
  passedWorkingDays = Math.max(0, passedWorkingDays);
  return {
    totalWorkingDays: totalWorkingDays,
    passedWorkingDays: passedWorkingDays,
    windowFraction: windowFraction,
    progressRatio: totalWorkingDays > 0 ? passedWorkingDays / totalWorkingDays : 0
  };
}

// Build a Set of holiday dates for a user from approved non-Medical holiday_requests
function buildTeacherHolidayDates(holidays, userId) {
  var dates = new Set();
  if (!holidays) return dates;
  holidays.forEach(function(h) {
    if (h.user_id !== userId) return;
    if (h.status !== 'Approved') return;
    // Exclude hours-based partial absences (credited as worked hours, not full days off)
    if (h.type === 'Medical' || h.type === 'MedAppt' || h.type === 'Permiso') return;
    var current = new Date(h.start_date + 'T12:00:00');
    var end = new Date(h.end_date + 'T12:00:00');
    while (current <= end) {
      dates.add(formatDate(current));
      current.setDate(current.getDate() + 1);
    }
  });
  return dates;
}


// ========================================
// TASK 3.1: STATS GRID
// ========================================

async function loadStatsGrid(teacherData, adminData) {
  try {
    // Dates and year of the viewed period (see viewYearInfo)
    var vi = viewYearInfo();
    var vk = viewKey();
    var year = vi.year;
    var yearStart = vi.yearStart;
    var yearEnd = vi.yearEnd;
    var periodRange = vi.periodRange;
    var cutoffDate = vi.cutoffDate;

    // Use passed data or load fresh
    var teachers = teacherData;
    var admins = adminData;

    if (!teachers || !admins) {
      // People of that year, with that year's settings
      var roster = await getProfilesForYear(year);
      teachers = roster.teachers;
      admins = roster.admins;
    }

    // Load school holidays
    if (!cachedSchoolHolidays) {
      var shRes = await db.from('school_holidays').select('*');
      cachedSchoolHolidays = shRes.data || [];
    }
    var schoolHolidayDates = buildSchoolHolidayDateSet(cachedSchoolHolidays, year);
    // Period-level sums can cross a year boundary (week 28 dic - 3 ene): every festivo counts there
    var allHolidayDates = buildSchoolHolidayDateSet(cachedSchoolHolidays, 'all');

    // Load punches for the year
    var yearPunches = inOutPunches(await getYearPunches(vi.punchFrom, vi.punchTo));

    // Pre-compute working days for the year using cutoff date
    var precomputed = precomputeWorkingDaysForYear(schoolHolidayDates, cutoffDate, year);

    // Load holiday requests for progress calculation
    if (!cachedHolidays) {
      var hRes = await db.from('holiday_requests').select('*').eq('status', 'Approved');
      cachedHolidays = hRes.data || [];
    }

    // Load paid hours
    if (!cachedPaidHours) {
      var phRes = await db.from('paid_hours').select('*');
      cachedPaidHours = phRes.data || [];
    }

    var segMap = await getJornadaSegments();

    // The period on screen changed while this load was running: its figures belong to another view
    if (viewKey() !== vk) return;

    // Compute stats
    var allProfiles = teachers.concat(admins);
    var totalProgress = 0;
    var onTrackCount = 0;
    var totalPeriodHours = 0;
    var teacherProgressCount = 0;
    var teacherProgressSum = 0;
    var teacherOnTrackCount = 0;

    allProfiles.forEach(function(profile) {
      var userPunches = yearPunches.filter(function(p) { return p.user_id === profile.id; });
      var yearlyHours = calculateHoursFromPunches(userPunches, yearStart, cutoffDate);
      var periodHours = calculateHoursFromPunches(userPunches, periodRange.start, periodRange.end);

      var isAdmin = profile.role === 'admin' || profile.role === 'super_admin';
      var defaults = isAdmin ? ADMIN_DEFAULTS : DEFAULTS;
      var expectedYearly = profile.expected_yearly_hours || defaults.EXPECTED_YEARLY_HOURS;
      var progressTarget = progressTargetHours(profile, defaults.EXPECTED_YEARLY_HOURS);
      var annualDays = profile.annual_days || defaults.ANNUAL_DAYS;
      var personalDays = profile.personal_days || defaults.PERSONAL_DAYS;
      var schoolDays = profile.school_days || defaults.SCHOOL_DAYS;

      // Build teacher holiday dates (approved, non-Medical)
      var teacherHolidayDates = buildTeacherHolidayDates(cachedHolidays, profile.id);
      var allocatedDays = Math.max(0, annualDays - 3) + personalDays + schoolDays;
      var progress = getTeacherProgress(precomputed, teacherHolidayDates, allocatedDays, profile.contract_start, profile.contract_end);
      // Targets per jornada segment (rate × share of working days), within the employment window
      var jt = computeJornadaTargets({ profile: profile, segments: jornadaSegmentsForYear(segMap[profile.id] || [], year), fallback: defaults.EXPECTED_YEARLY_HOURS,
        allWorkingDays: precomputed.allWorkingDays, passedWorkingDays: precomputed.passedWorkingDays, holidayDates: teacherHolidayDates,
        contractStart: profile.contract_start, contractEnd: profile.contract_end, windowFraction: progress.windowFraction,
        totalWorkingDays: progress.totalWorkingDays, progressRatio: progress.progressRatio, todayStr: vi.asOf });
      expectedYearly = jt.expectedYearly;
      progressTarget = jt.progressTarget;

      // Medical hours for period (each baja day credited at its segment's rate)
      var userMedical = cachedHolidays.filter(function(h) {
        return h.user_id === profile.id && h.type === 'Medical';
      });
      var periodMedicalHours = 0;
      userMedical.forEach(function(h) {
        var overlapStart = h.start_date > periodRange.start ? h.start_date : periodRange.start;
        var overlapEnd = h.end_date < periodRange.end ? h.end_date : periodRange.end;
        if (overlapStart <= overlapEnd) {
          periodMedicalHours += jt.creditForRange(overlapStart, overlapEnd, allHolidayDates);
        }
      });

      // MedAppt + Permiso Retribuido hours for period (hours stored in `days`)
      var periodMedApptHours = 0;
      cachedHolidays.filter(function(h) {
        return h.user_id === profile.id && (h.type === 'MedAppt' || h.type === 'Permiso');
      }).forEach(function(h) {
        var hDate = h.start_date || '';
        if (hDate >= periodRange.start && hDate <= periodRange.end) {
          periodMedApptHours += parseFloat(h.days) || 0;
        }
      });

      // Paid hours for period
      var periodPaidHours = 0;
      if (cachedPaidHours) {
        cachedPaidHours.filter(function(ph) { return ph.user_id === profile.id; }).forEach(function(ph) {
          var phDate = ph.date || '';
          if (phDate >= periodRange.start && phDate <= periodRange.end) {
            periodPaidHours += parseFloat(ph.hours) || 0;
          }
        });
      }

      // Period hours matching old code: worked - paid + medical + medAppt
      var adjustedPeriodHours = periodHours - periodPaidHours + periodMedicalHours + periodMedApptHours;

      // Only teachers count toward the period hours stat (matches old app)
      if (!isAdmin) {
        totalPeriodHours += adjustedPeriodHours;
      }

      // Progress: use yearly totals (capped at cutoff date)
      var yearlyMedicalHours = 0;
      userMedical.forEach(function(h) {
        var medStart = h.start_date > yearStart ? h.start_date : yearStart;
        var medEnd = h.end_date < cutoffDate ? h.end_date : cutoffDate;
        if (medStart <= medEnd) {
          yearlyMedicalHours += jt.creditForRange(medStart, medEnd, schoolHolidayDates);
        }
      });
      var yearlyMedApptHours = 0;
      cachedHolidays.filter(function(h) {
        return h.user_id === profile.id && (h.type === 'MedAppt' || h.type === 'Permiso');
      }).forEach(function(h) {
        var hDate = h.start_date || '';
        if (hDate >= yearStart && hDate <= cutoffDate) {
          yearlyMedApptHours += parseFloat(h.days) || 0;
        }
      });
      // Paid hours of the viewed year only (dated 1 Jan - 31 Dec of that year)
      var yearlyPaidHours = 0;
      if (cachedPaidHours) {
        cachedPaidHours.filter(function(ph) { return ph.user_id === profile.id; }).forEach(function(ph) {
          var phDate = ph.date || '';
          if (phDate >= yearStart && phDate <= yearEnd) yearlyPaidHours += parseFloat(ph.hours) || 0;
        });
      }
      var totalHours = yearlyHours - yearlyPaidHours + yearlyMedicalHours + yearlyMedApptHours;

      var expectedToDate = jt.expectedToDate;
      // Percentage is measured against the (possibly softened) progress target
      var progressDenom = jt.progressDenom;
      var percent = progressDenom > 0 ? (totalHours / progressDenom) * 100 : 0;

      totalProgress += percent;
      if (percent >= 98) onTrackCount++;

      // Track teacher-only stats for on-track display (matches old app)
      if (!isAdmin) {
        teacherProgressCount++;
        teacherProgressSum += percent;
        if (percent >= 98) teacherOnTrackCount++;
      }
    });

    var avgProgress = allProfiles.length > 0 ? Math.round(totalProgress / allProfiles.length) : 0;

    // Working days stats — year-level (passed/total for the year)
    var passedWorkingDays = precomputed.passedCount;
    var totalWorkingDaysYear = precomputed.allCount;

    // Render stats
    document.getElementById('statTeachers').textContent = teachers.length;
    document.getElementById('statAdmins').textContent = admins.length;
    document.getElementById('statOnTrack').textContent = onTrackCount + '/' + allProfiles.length;
    document.getElementById('statAvgProgress').textContent = 'Progreso promedio: ' + avgProgress + '%';
    document.getElementById('statWorkingDays').textContent = passedWorkingDays + '/' + totalWorkingDaysYear;
    document.getElementById('statSchoolHolidays').textContent = schoolHolidayDates.size + ' festivos configurados';
    document.getElementById('statPeriodHours').textContent = totalPeriodHours.toFixed(1) + 'h';

    // Update period label
    var monthNames = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
      'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
    var periodLabel = document.getElementById('statPeriodLabel');
    if (periodLabel) {
      var monthRange = getMonthRange();
      periodLabel.textContent = viewMode === 'monthly'
        ? 'Horas en ' + monthNames[monthRange.month].charAt(0).toUpperCase() + monthNames[monthRange.month].slice(1)
        : 'Horas esta Semana';
    }

    // Update pending badge
    var pendRes = await db.from('holiday_requests').select('*', { count: 'exact', head: true }).eq('status', 'Pending');
    var pendingCount = pendRes.count || 0;
    var badge = document.getElementById('pendingBadge');
    if (badge) {
      badge.textContent = pendingCount;
      badge.style.display = pendingCount > 0 ? 'inline' : 'none';
    }

  } catch (err) {
    console.error('Error loading stats grid:', err);
  }
}


// ========================================
// TASK 4.1: TEACHERS TABLE
// ========================================

// ========================================
// PENDING PROFILES (auto-signups awaiting activation)
// A profile lands here when someone logs in with an email that matches NO existing
// profile (usually a typo in a pre-created account). Surface them to the admin with
// a merge shortcut when a near-identical unlinked profile exists.
// ========================================

function emailDistance(a, b) { // Levenshtein distance
  a = (a || '').toLowerCase(); b = (b || '').toLowerCase();
  var m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  var prev = [], cur = [], j, i;
  for (j = 0; j <= n; j++) prev[j] = j;
  for (i = 1; i <= m; i++) {
    cur[0] = i;
    for (j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    var t = prev; prev = cur; cur = t;
  }
  return prev[n];
}

// Loads this year's punches ONCE and shares the result across loadStatsGrid /
// loadTeachersTable / loadAdminWorkersTable, which run concurrently in loadData().
// Previously each of the three started its own paginated fetch (~12 requests each, ~36 total)
// because they all saw cachedPunches===null at the same moment.
// Returns ALL punch types of the window [from, to]; cachedPunches is kept as the IN/OUT subset.
// The cache and the in-flight load are keyed by the window ('from|to'): the viewed year can change
// (december <-> january), so a window loaded for one year is never handed to a view of another.
// Callers use the array this returns, not the globals. A finished load fills the globals only if
// its window is still the latest one requested.
// Invalidation: the many existing `cachedPunches = null` sites still work — a null cachedPunches
// forces a reload here.
async function getYearPunches(from, to) {
  var key = from + '|' + to;
  if (cachedPunches && cachedAllPunches && punchCacheKey === key) return cachedAllPunches;
  if (punchLoadPromise && punchLoadKey === key) return punchLoadPromise;
  punchLoadKey = key;
  var load = fetchAllRows(function() {
    return db.from('time_punches').select('id, user_id, date, time, punch_type, notes')
      .gte('date', from).lte('date', to);
  }).then(function(res) {
    var all = res.data || [];
    if (punchLoadKey === key) {
      cachedAllPunches = all;
      cachedPunches = all.filter(function(p) { return p.punch_type === 'IN' || p.punch_type === 'OUT'; });
      punchCacheKey = key;
      punchLoadPromise = null;
    }
    return all;
  }).catch(function(err) {
    if (punchLoadKey === key) punchLoadPromise = null;
    throw err;
  });
  punchLoadPromise = load;
  return load;
}

// IN/OUT subset of a punch list (what the hour calculations use).
function inOutPunches(punches) {
  return (punches || []).filter(function(p) { return p.punch_type === 'IN' || p.punch_type === 'OUT'; });
}

// Saved settings of a closed year for everyone: { profile_id: profile_year_settings row }.
// An empty object means the year has no saved rows (the live year): profiles is used as it is.
// Memoised per year (same pattern as getJornadaSegments); throws on error so each caller's catch
// shows its error state instead of silently computing a closed year with the live values.
// Only a year WITH rows is kept in memory: a year without rows is asked again, because the
// database closes a year by itself when it ends and a panel left open over New Year must then
// read the closed year from its saved rows.
async function getYearSettings(year) {
  if (cachedYearSettings[year]) return cachedYearSettings[year];
  if (!yearSettingsPromises[year]) {
    yearSettingsPromises[year] = db.from('profile_year_settings').select('*').eq('year', year)
      .then(function(res) {
        delete yearSettingsPromises[year];
        if (res.error) {
          console.error('Error loading year settings', res.error);
          throw res.error;
        }
        var map = {};
        (res.data || []).forEach(function(r) { map[r.profile_id] = r; });
        if ((res.data || []).length) cachedYearSettings[year] = map;
        return map;
      }, function(err) {
        delete yearSettingsPromises[year];
        throw err;
      });
  }
  return yearSettingsPromises[year];
}

// Días traspasados carried over INTO a year, for everyone: { profile_id: days } (table
// leave_carryover; no row = 0). Throws on error, same contract as getYearSettings. Not cached: the
// table is tiny and an edit in the settings modal must show at once.
async function getCarryoverForYear(year) {
  var res = await db.from('leave_carryover').select('profile_id, days').eq('year', year);
  if (res.error) {
    console.error('Error loading leave carryover', res.error);
    throw res.error;
  }
  var map = {};
  (res.data || []).forEach(function(r) { map[r.profile_id] = r.days || 0; });
  return map;
}

// The people listed for a year, each with that year's settings (applyYearSettings), by name.
//   year with saved rows: the people who have a row for that year, with the row's role and status
//                         (someone hired later is not part of that year)
//   year without rows:    the live profiles
// In both cases only status Active, and nobody whose contract ended before 1 January of that year.
// Returns { all, teachers, admins }.
async function getProfilesForYear(year) {
  var settings = await getYearSettings(year);
  var res = await db.from('profiles').select('*').order('name');
  if (res.error) throw res.error;
  var hasSaved = Object.keys(settings).length > 0;
  var yearStart = year + '-01-01';
  var all = [];
  (res.data || []).forEach(function(p) {
    var row = settings[p.id];
    if (hasSaved && !row) return;
    var yp = applyYearSettings(p, row);
    if (yp.status !== 'Active') return;
    if (yp.contract_end && yp.contract_end < yearStart) return;
    all.push(yp);
  });
  return {
    all: all,
    teachers: all.filter(function(p) { return p.role === 'teacher'; }),
    admins: all.filter(function(p) { return p.role === 'admin' || p.role === 'super_admin'; })
  };
}

// Jornada history for everyone, loaded once and shared by the three concurrent loaders and the
// export (same memoised-promise pattern as getYearPunches). Throws on error so each caller's
// catch shows its error state instead of silently using a single rate.
async function getJornadaSegments() {
  if (cachedJornadaSegments) return cachedJornadaSegments;
  if (!jornadaLoadPromise) {
    jornadaLoadPromise = db.from('jornada_segments').select('id, profile_id, valid_from, yearly_hours')
      .order('valid_from').then(function(res) {
        jornadaLoadPromise = null;
        if (res.error) {
          console.error('Error loading jornada segments', res.error);
          throw res.error;
        }
        cachedJornadaSegments = jornadaSegmentsByProfile(res.data || []);
        return cachedJornadaSegments;
      }, function(err) {
        jornadaLoadPromise = null;
        throw err;
      });
  }
  return jornadaLoadPromise;
}

async function loadPendingProfiles() {
  var card = document.getElementById('pendingProfilesCard');
  var list = document.getElementById('pendingProfilesList');
  if (!card || !list) return;
  try {
    var res = await db.from('profiles').select('*').order('created_at');
    var all = res.data || [];
    var dismissed = getDismissedPendingIds();
    var allPending = all.filter(function(p) { return p.status === 'Pending'; });
    var pending = allPending.filter(function(p) { return !dismissed[p.id]; });
    // Small "hidden" note so dismissed accounts can be brought back
    var hiddenCount = allPending.length - pending.length;
    var note = document.getElementById('pendingHiddenNote');
    if (note) {
      if (hiddenCount > 0) {
        note.innerHTML = '⏳ ' + hiddenCount + ' cuenta' + (hiddenCount > 1 ? 's' : '') + ' pendiente' + (hiddenCount > 1 ? 's' : '') + ' oculta' + (hiddenCount > 1 ? 's' : '') +
          ' · <a href="#" onclick="showDismissedPendingProfiles();return false" style="color:#b45309">Mostrar</a>';
        note.style.display = 'block';
      } else note.style.display = 'none';
    }
    if (!pending.length) { card.style.display = 'none'; return; }

    var rows = pending.map(function(p) {
      // Possible typo twin: another (non-pending) profile with a very similar email
      var twin = null;
      all.forEach(function(o) {
        if (o.id === p.id || o.status === 'Pending') return;
        var d = emailDistance(o.email, p.email);
        if (d > 0 && d <= 3 && (!twin || d < twin.d)) twin = { p: o, d: d };
      });
      var twinHtml = '';
      if (twin) {
        twinHtml = '<div style="font-size:12px;color:#b45309;margin-top:4px">⚠️ Muy parecido a <strong>' + twin.p.name + '</strong> (' + twin.p.email + ', ' + twin.p.role + ') — ¿error tipográfico al crear la cuenta?</div>';
      }
      var buttons = '<div style="margin-top:6px;display:flex;gap:8px;flex-wrap:wrap">';
      if (twin) {
        buttons += '<button class="action-btn" style="padding:6px 12px;font-size:12px;background:#f59e0b;color:#fff;border:none;border-radius:6px;cursor:pointer" onclick="mergePendingProfile(\'' + p.id + '\', \'' + twin.p.id + '\')">🔀 Fusionar con ' + twin.p.name + ' (usa su rol y configuración)</button>';
      }
      buttons += '<button class="action-btn" style="padding:6px 12px;font-size:12px;cursor:pointer" onclick="activatePendingProfile(\'' + p.id + '\', \'teacher\')">✓ Activar como Profe</button>' +
        '<button class="action-btn" style="padding:6px 12px;font-size:12px;cursor:pointer" onclick="activatePendingProfile(\'' + p.id + '\', \'admin\')">✓ Activar como Admin</button>' +
        '<button class="action-btn" style="padding:6px 12px;font-size:12px;cursor:pointer;color:#b91c1c;border-color:#fca5a5" onclick="deletePendingProfile(\'' + p.id + '\', \'' + p.name.replace(/'/g, "\\'") + '\')">🗑 Eliminar cuenta</button>' +
        '</div>';
      return '<div data-pending-id="' + p.id + '" style="padding:10px 0;border-bottom:1px solid #fde68a;position:relative">' +
        '<button title="Ocultar (no elimina la cuenta)" onclick="dismissPendingProfile(\'' + p.id + '\')" style="position:absolute;right:0;top:8px;background:none;border:none;font-size:16px;color:#92400e;cursor:pointer;line-height:1">✕</button>' +
        '<strong>' + p.name + '</strong> — ' + p.email +
        ' <span style="font-size:12px;color:#92400e">(cuenta creada el ' + new Date(p.created_at).toLocaleDateString('es-ES') + ')</span>' +
        twinHtml + buttons +
      '</div>';
    });
    list.innerHTML = rows.join('');
    card.style.display = 'block';
  } catch (err) {
    console.error('Error loading pending profiles:', err);
  }
}

// Dismissals are per-browser (localStorage): hides a pending row without touching the DB.
function getDismissedPendingIds() {
  try { return JSON.parse(localStorage.getItem('dismissedPendingProfiles') || '{}'); } catch (_e) { return {}; }
}
function dismissPendingProfile(id) {
  var d = getDismissedPendingIds(); d[id] = Date.now();
  localStorage.setItem('dismissedPendingProfiles', JSON.stringify(d));
  loadPendingProfiles();
}
function dismissAllPendingProfiles() {
  var list = document.getElementById('pendingProfilesList');
  if (!list) return;
  var d = getDismissedPendingIds();
  list.querySelectorAll('[data-pending-id]').forEach(function(el) { d[el.getAttribute('data-pending-id')] = Date.now(); });
  localStorage.setItem('dismissedPendingProfiles', JSON.stringify(d));
  loadPendingProfiles();
}
function showDismissedPendingProfiles() {
  localStorage.removeItem('dismissedPendingProfiles');
  loadPendingProfiles();
}

async function deletePendingProfile(id, name) {
  if (!confirm('¿Eliminar la cuenta pendiente de ' + name + '?\n\nSe borra el perfil (no tiene fichajes ni solicitudes). Si la persona vuelve a iniciar sesión, se creará de nuevo como pendiente.')) return;
  var { error } = await db.rpc('delete_pending_profile', { target_id: id });
  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('Cuenta eliminada', 'success');
  await loadPendingProfiles();
}

async function activatePendingProfile(id, role) {
  var { error } = await db.from('profiles').update({ status: 'Active', role: role }).eq('id', id);
  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('Cuenta activada ✓', 'success');
  await loadData(true);
}

async function mergePendingProfile(pendingId, dupId) {
  var { error } = await db.rpc('merge_pending_profile', { pending_id: pendingId, dup_id: dupId });
  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('Perfiles fusionados ✓', 'success');
  await loadData(true);
}

async function loadTeachersTable() {
  var tbody = document.getElementById('teachersTableBody');
  if (!tbody) return;

  try {
    // Dates and year of the viewed period (see viewYearInfo)
    var vi = viewYearInfo();
    var vk = viewKey();
    var year = vi.year;
    var yearStart = vi.yearStart;
    var yearEnd = vi.yearEnd;
    var periodRange = vi.periodRange;

    // Cutoff date: for current period use today, for past periods use end of period
    // This matches Code.js: progressDate = isCurrentMonth ? now : new Date(year, month, 0)
    var cutoffDate = vi.cutoffDate;

    // Load the teachers of that year, with that year's settings
    var teachers = (await getProfilesForYear(year)).teachers;

    // Load school holidays
    if (!cachedSchoolHolidays) {
      var shRes = await db.from('school_holidays').select('*');
      cachedSchoolHolidays = shRes.data || [];
    }
    var schoolHolidayDates = buildSchoolHolidayDateSet(cachedSchoolHolidays, year);
    // Period-level sums can cross a year boundary (week 28 dic - 3 ene): every festivo counts there
    var allHolidayDates = buildSchoolHolidayDateSet(cachedSchoolHolidays, 'all');

    // Load all punches for the year (IN/OUT + PREP) — shared with the other loaders
    var allPunches = await getYearPunches(vi.punchFrom, vi.punchTo);
    var yearPunches = inOutPunches(allPunches);

    // Load holiday requests (approved Medical for medical hours)
    if (!cachedHolidays) {
      var hRes = await db.from('holiday_requests').select('*').eq('status', 'Approved');
      cachedHolidays = hRes.data || [];
    }

    // Load paid hours
    if (!cachedPaidHours) {
      var phRes = await db.from('paid_hours').select('*');
      cachedPaidHours = phRes.data || [];
    }

    var segMap = await getJornadaSegments();

    // The period on screen changed while this load was running: its rows belong to another view
    if (viewKey() !== vk) return;
    cachedTeachers = teachers;

    // Pre-compute working days for the year using cutoff date
    var precomputed = precomputeWorkingDaysForYear(schoolHolidayDates, cutoffDate, year);

    if (!teachers.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty-state">No hay profesores activos</td></tr>';
      return;
    }

    var rows = teachers.map(function(t) {
      var userPunches = yearPunches.filter(function(p) { return p.user_id === t.id; });
      var userAllPunches = allPunches.filter(function(p) { return p.user_id === t.id; });

      // Period hours (monthly or weekly)
      var periodHours = calculateHoursFromPunches(userPunches, periodRange.start, periodRange.end);

      // Yearly hours (Jan 1 to cutoff date — end of period for past, today for current)
      var yearlyHours = calculateHoursFromPunches(userPunches, yearStart, cutoffDate);

      // Paid hours (yearly: dated in the viewed year)
      var userPaidHours = cachedPaidHours.filter(function(ph) { return ph.user_id === t.id; });
      var paidTotal = userPaidHours.reduce(function(sum, ph) {
        var phDate = ph.date || '';
        return (phDate >= yearStart && phDate <= yearEnd) ? sum + (parseFloat(ph.hours) || 0) : sum;
      }, 0);

      // Medical hours: from approved Medical holiday_requests
      // Calculate as working days in the request period * (expected_yearly_hours / totalWorkingDays)
      var userMedical = cachedHolidays.filter(function(h) {
        return h.user_id === t.id && h.type === 'Medical';
      });

      // Progress calculation using Code.js approach
      var nominalYearly = t.expected_yearly_hours || DEFAULTS.EXPECTED_YEARLY_HOURS;
      var expectedYearly = nominalYearly;
      var progressTarget = progressTargetHours(t, DEFAULTS.EXPECTED_YEARLY_HOURS);
      var annualDays = t.annual_days || DEFAULTS.ANNUAL_DAYS;
      var personalDays = t.personal_days || DEFAULTS.PERSONAL_DAYS;
      var schoolDays = t.school_days || DEFAULTS.SCHOOL_DAYS;

      // Build teacher holiday dates (approved, non-Medical)
      var teacherHolidayDates = buildTeacherHolidayDates(cachedHolidays, t.id);
      var allocatedDays = Math.max(0, annualDays - 3) + personalDays + schoolDays;
      var progress = getTeacherProgress(precomputed, teacherHolidayDates, allocatedDays, t.contract_start, t.contract_end);
      // Targets per jornada segment (rate × share of working days), within the employment window
      var segs = jornadaSegmentsForYear(segMap[t.id] || [], year);
      var jt = computeJornadaTargets({ profile: t, segments: segs, fallback: DEFAULTS.EXPECTED_YEARLY_HOURS,
        allWorkingDays: precomputed.allWorkingDays, passedWorkingDays: precomputed.passedWorkingDays, holidayDates: teacherHolidayDates,
        contractStart: t.contract_start, contractEnd: t.contract_end, windowFraction: progress.windowFraction,
        totalWorkingDays: progress.totalWorkingDays, progressRatio: progress.progressRatio, todayStr: vi.asOf });
      expectedYearly = jt.expectedYearly;
      progressTarget = jt.progressTarget;

      var medicalHours = 0;
      userMedical.forEach(function(h) {
        // Cap medical range at cutoff date
        var medStart = h.start_date > yearStart ? h.start_date : yearStart;
        var medEnd = h.end_date < cutoffDate ? h.end_date : cutoffDate;
        if (medStart <= medEnd) {
          medicalHours += jt.creditForRange(medStart, medEnd, schoolHolidayDates);
        }
      });
      medicalHours = Math.round(medicalHours * 100) / 100;

      // Hours-based paid absences credited as worked: Visita Médica + Permiso Retribuido.
      // (hours are stored in the `days` column, same as the teacher form writes them)
      var userMedAppt = cachedHolidays.filter(function(h) {
        return h.user_id === t.id && h.type === 'MedAppt';
      });
      var medApptHours = 0;
      userMedAppt.forEach(function(h) {
        var hDate = h.start_date || '';
        if (hDate >= yearStart && hDate <= cutoffDate) {
          medApptHours += parseFloat(h.days) || 0;
        }
      });
      medApptHours = Math.round(medApptHours * 100) / 100;

      var permisoHours = 0;
      cachedHolidays.filter(function(h) { return h.user_id === t.id && h.type === 'Permiso'; }).forEach(function(h) {
        var hDate = h.start_date || '';
        if (hDate >= yearStart && hDate <= cutoffDate) permisoHours += parseFloat(h.days) || 0;
      });
      permisoHours = Math.round(permisoHours * 100) / 100;

      // Total hours = worked - paid + medical + medAppt + permiso retribuido
      var totalHours = yearlyHours - paidTotal + medicalHours + medApptHours + permisoHours;

      // Progress percent using Code.js formula.
      // expectedToDate (displayed) uses the nominal target; the % uses progressTarget.
      var expectedToDate = jt.expectedToDate;
      var progressDenom = jt.progressDenom;
      var progressPercent = progressDenom > 0 ? (totalHours / progressDenom) * 100 : 0;
      progressPercent = Math.round(progressPercent);

      // Prep time: from PREP punches of the viewed year (the punch window can start before 1 January)
      var prepPunches = userAllPunches.filter(function(p) { return p.punch_type === 'PREP' && p.date >= yearStart; });
      var prepTimeTotal = 0;
      var prepWeeksLogged = new Set();
      prepPunches.forEach(function(p) {
        var match = (p.notes || '').match(/Hours:\s*([\d.]+)/);
        if (match) prepTimeTotal += parseFloat(match[1]);
        var weekMatch = (p.notes || '').match(/Week:\s*(\S+)/);
        if (weekMatch) prepWeeksLogged.add(weekMatch[1]);
      });
      prepTimeTotal = Math.round(prepTimeTotal * 10) / 10;
      var prepTimeYearly = t.prep_time_yearly || DEFAULTS.PREP_TIME_YEARLY;
      var prepPercent = prepTimeYearly > 0 ? (prepTimeTotal / prepTimeYearly) * 100 : 0;
      var prepColor = prepPercent >= 80 ? 'on-track' : prepPercent >= 50 ? 'warning' : 'behind';

      var status = getProgressStatus(progressPercent);

      // Period credited hours — keep "Horas Semana/Mes" consistent with "Horas Totales"
      // (worked - paid + medical + medAppt + permiso), bounded to the displayed period.
      var periodMedicalHours = 0;
      userMedical.forEach(function(h) {
        // Check if medical request overlaps with period
        var overlapStart = h.start_date > periodRange.start ? h.start_date : periodRange.start;
        var overlapEnd = h.end_date < periodRange.end ? h.end_date : periodRange.end;
        if (overlapStart <= overlapEnd) {
          periodMedicalHours += jt.creditForRange(overlapStart, overlapEnd, allHolidayDates);
        }
      });
      periodMedicalHours = Math.round(periodMedicalHours * 10) / 10;

      // MedAppt + Permiso Retribuido hours within the period (hours stored in `days`)
      var periodMedApptHours = 0, periodPermisoHours = 0;
      cachedHolidays.filter(function(h) { return h.user_id === t.id && (h.type === 'MedAppt' || h.type === 'Permiso'); }).forEach(function(h) {
        var hDate = h.start_date || '';
        if (hDate >= periodRange.start && hDate <= periodRange.end) {
          if (h.type === 'MedAppt') periodMedApptHours += parseFloat(h.days) || 0;
          else periodPermisoHours += parseFloat(h.days) || 0;
        }
      });
      var periodPaidHours = 0;
      userPaidHours.forEach(function(ph) {
        var phDate = ph.date || '';
        if (phDate >= periodRange.start && phDate <= periodRange.end) periodPaidHours += parseFloat(ph.hours) || 0;
      });
      var adjustedPeriodHours = Math.round((periodHours - periodPaidHours + periodMedicalHours + periodMedApptHours + periodPermisoHours) * 10) / 10;

      var periodCreditParts = [
        periodMedicalHours > 0 ? '🏥 ' + periodMedicalHours.toFixed(1) + 'h' : '',
        periodMedApptHours > 0 ? '⚕️ ' + periodMedApptHours.toFixed(1) + 'h' : '',
        periodPermisoHours > 0 ? '📋 ' + periodPermisoHours.toFixed(1) + 'h' : ''
      ].filter(Boolean);
      var medicalInline = periodCreditParts.length
        ? '<div style="font-size:11px;color:var(--gray-500);margin-top:2px">incl. ' + periodCreditParts.join(' · ') + '</div>'
        : '';

      // Display-only: hour columns show all punched hours (+ credits) WITHOUT subtracting
      // paid hours; paid hours are shown in the Pagadas column. Progress keeps using the net figures above.
      var displayPeriodHours = Math.round((periodHours + periodMedicalHours + periodMedApptHours + periodPermisoHours) * 10) / 10;
      var displayTotalHours = yearlyHours + medicalHours + medApptHours + permisoHours;
      // Pagadas column: paid hours dated in the selected period + yearly total.
      var paidCell = paidTotal > 0
        ? periodPaidHours.toFixed(1) + 'h' +
          '<div style="font-size:11px;color:var(--gray-500);margin-top:2px">Total: ' + paidTotal.toFixed(1) + 'h</div>'
        : paidTotal.toFixed(1) + 'h';

      // Weekly view: progress relative to THIS period's expected hours (not year-to-date).
      // Expected = working days in the period (up to cutoff, excl. school + teacher holidays)
      // × that day's hours per working day (jornada segment). Monthly view keeps the annual progress.
      var dispPercent = progressPercent, dispExpected = expectedToDate, dispStatus = status;
      if (viewMode === 'weekly') {
        var periodHolidaySet = new Set(allHolidayDates);
        teacherHolidayDates.forEach(function(dt) { periodHolidaySet.add(dt); });
        // Displayed "h esp" stays at the nominal rate; the % uses the progress-target rate.
        var pe = jt.periodExpected(periodRange.start, cutoffDate, periodHolidaySet);
        var weekExpected = Math.round(pe.expected * 10) / 10;
        var weekDenom = pe.denom;
        var weekPercent = weekDenom > 0 ? Math.round((adjustedPeriodHours / weekDenom) * 100) : 100;
        dispPercent = weekPercent; dispExpected = weekExpected; dispStatus = getProgressStatus(weekPercent);
      }

      return '<tr onclick="if(typeof openEditTeacherModal===\'function\')openEditTeacherModal(\'' + t.id + '\')" style="cursor:pointer">' +
        '<td><div class="teacher-name">' + t.name + '</div><div class="teacher-email">' + (t.email || '') + '</div></td>' +
        '<td><span class="hours-badge">' + displayPeriodHours.toFixed(1) + 'h</span>' + medicalInline + '</td>' +
        '<td>' + displayTotalHours.toFixed(1) + 'h</td>' +
        '<td>' + paidCell + '</td>' +
        '<td class="progress-cell"><div class="progress-container">' +
          '<div class="progress-bar-wrapper"><div class="progress-bar ' + dispStatus + '" style="width:' + Math.min(dispPercent, 100) + '%"></div></div>' +
          '<div class="progress-text"><span class="progress-percent ' + dispStatus + '">' + dispPercent.toFixed(0) + '%</span><span style="color:#94a3b8;font-size:11px">' + Math.round(dispExpected) + 'h esp</span></div>' +
        '</div></td>' +
        '<td style="font-size:12px;white-space:nowrap"><span class="' + prepColor + '" style="font-weight:600">' + prepTimeTotal + 'h</span><span style="color:var(--gray-400)"> / ' + prepTimeYearly + 'h</span>' +
          (prepWeeksLogged.size > 0 ? '<div style="font-size:10px;color:var(--gray-400);margin-top:2px">' + prepWeeksLogged.size + ' sem</div>' : '') + '</td>' +
        '<td>' + esperadoCellHtml(t, nominalYearly, jt, segs, false) + '</td>' +
        '<td onclick="event.stopPropagation()"><button class="view-btn" onclick="openCalendarModal(\'' + t.id + '\',\'' + t.name.replace(/'/g, "\\'") + '\')">📅 Calendario</button></td>' +
      '</tr>';
    });

    tbody.innerHTML = rows.join('');

    // Re-apply the active search filter (rows were just re-rendered)
    var teacherSearchEl = document.getElementById('teacherSearch');
    if (teacherSearchEl && teacherSearchEl.value) filterTeachers(teacherSearchEl.value);

  } catch (err) {
    console.error('Error loading teachers table:', err);
    if (vk && viewKey() !== vk) return; // a failed load of a view that is no longer on screen
    tbody.innerHTML = '<tr><td colspan="9" class="empty-state">Error al cargar datos</td></tr>';
  }
}


// ========================================
// TASK 4.2: TEACHER SEARCH & NAVIGATOR
// ========================================

function filterTeachers(query) {
  var search = (query || '').toLowerCase();
  var rows = document.querySelectorAll('#teachersTableBody tr');
  rows.forEach(function(row) {
    var text = row.textContent.toLowerCase();
    row.style.display = text.includes(search) ? '' : 'none';
  });
}

function filterAdmins(query) {
  var search = (query || '').toLowerCase();
  var rows = document.querySelectorAll('#adminTableBody tr');
  rows.forEach(function(row) {
    var text = row.textContent.toLowerCase();
    row.style.display = text.includes(search) ? '' : 'none';
  });
}

// ========================================
// TASK 5.1: ADMIN WORKERS TABLE
// ========================================

async function loadAdminWorkersTable() {
  var tbody = document.getElementById('adminTableBody');
  if (!tbody) return;

  try {
    // Dates and year of the viewed period (see viewYearInfo)
    var vi = viewYearInfo();
    var vk = viewKey();
    var year = vi.year;
    var yearStart = vi.yearStart;
    var yearEnd = vi.yearEnd;
    var periodRange = vi.periodRange;
    var cutoffDate = vi.cutoffDate;

    // Load the admin workers of that year, with that year's settings
    var admins = (await getProfilesForYear(year)).admins;

    // Load school holidays
    if (!cachedSchoolHolidays) {
      var shRes = await db.from('school_holidays').select('*');
      cachedSchoolHolidays = shRes.data || [];
    }
    var schoolHolidayDates = buildSchoolHolidayDateSet(cachedSchoolHolidays, year);
    // Period-level sums can cross a year boundary (week 28 dic - 3 ene): every festivo counts there
    var allHolidayDates = buildSchoolHolidayDateSet(cachedSchoolHolidays, 'all');

    // Load punches (shared with the other loaders)
    var yearPunches = inOutPunches(await getYearPunches(vi.punchFrom, vi.punchTo));

    // Load holidays
    if (!cachedHolidays) {
      var hRes = await db.from('holiday_requests').select('*').eq('status', 'Approved');
      cachedHolidays = hRes.data || [];
    }

    // Load paid hours
    if (!cachedPaidHours) {
      var phRes = await db.from('paid_hours').select('*');
      cachedPaidHours = phRes.data || [];
    }

    var segMap = await getJornadaSegments();

    // The period on screen changed while this load was running: its rows belong to another view
    if (viewKey() !== vk) return;
    cachedAdmins = admins;

    // Pre-compute working days for the year using cutoff date
    var precomputed = precomputeWorkingDaysForYear(schoolHolidayDates, cutoffDate, year);

    if (!admins.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty-state">No hay administradores activos</td></tr>';
      return;
    }

    var rows = admins.map(function(a) {
      var userPunches = yearPunches.filter(function(p) { return p.user_id === a.id; });

      // Period hours
      var periodHours = calculateHoursFromPunches(userPunches, periodRange.start, periodRange.end);

      // Yearly hours (up to cutoff)
      var yearlyHours = calculateHoursFromPunches(userPunches, yearStart, cutoffDate);

      // Paid hours (yearly: dated in the viewed year)
      var userPaidHours = cachedPaidHours.filter(function(ph) { return ph.user_id === a.id; });
      var paidTotal = userPaidHours.reduce(function(sum, ph) {
        var phDate = ph.date || '';
        return (phDate >= yearStart && phDate <= yearEnd) ? sum + (parseFloat(ph.hours) || 0) : sum;
      }, 0);

      // Medical hours
      var userMedical = cachedHolidays.filter(function(h) {
        return h.user_id === a.id && h.type === 'Medical';
      });

      // Progress calculation using Code.js approach
      var nominalYearly = a.expected_yearly_hours || ADMIN_DEFAULTS.EXPECTED_YEARLY_HOURS;
      var expectedYearly = nominalYearly;
      var progressTarget = progressTargetHours(a, ADMIN_DEFAULTS.EXPECTED_YEARLY_HOURS);
      var annualDays = a.annual_days || ADMIN_DEFAULTS.ANNUAL_DAYS;
      var personalDays = a.personal_days || ADMIN_DEFAULTS.PERSONAL_DAYS;
      var schoolDays = a.school_days || ADMIN_DEFAULTS.SCHOOL_DAYS;

      // Build teacher holiday dates (approved, non-Medical)
      var teacherHolidayDates = buildTeacherHolidayDates(cachedHolidays, a.id);
      var allocatedDays = Math.max(0, annualDays - 3) + personalDays + schoolDays;
      var progress = getTeacherProgress(precomputed, teacherHolidayDates, allocatedDays, a.contract_start, a.contract_end);
      // Targets per jornada segment (rate × share of working days), within the employment window
      var segs = jornadaSegmentsForYear(segMap[a.id] || [], year);
      var jt = computeJornadaTargets({ profile: a, segments: segs, fallback: ADMIN_DEFAULTS.EXPECTED_YEARLY_HOURS,
        allWorkingDays: precomputed.allWorkingDays, passedWorkingDays: precomputed.passedWorkingDays, holidayDates: teacherHolidayDates,
        contractStart: a.contract_start, contractEnd: a.contract_end, windowFraction: progress.windowFraction,
        totalWorkingDays: progress.totalWorkingDays, progressRatio: progress.progressRatio, todayStr: vi.asOf });
      expectedYearly = jt.expectedYearly;
      progressTarget = jt.progressTarget;

      var medicalHours = 0;
      userMedical.forEach(function(h) {
        var medStart = h.start_date > yearStart ? h.start_date : yearStart;
        var medEnd = h.end_date < cutoffDate ? h.end_date : cutoffDate;
        if (medStart <= medEnd) {
          medicalHours += jt.creditForRange(medStart, medEnd, schoolHolidayDates);
        }
      });
      medicalHours = Math.round(medicalHours * 100) / 100;

      // MedAppt hours
      var userMedAppt = cachedHolidays.filter(function(h) {
        return h.user_id === a.id && h.type === 'MedAppt';
      });
      var medApptHours = 0;
      userMedAppt.forEach(function(h) {
        var hDate = h.start_date || '';
        if (hDate >= yearStart && hDate <= cutoffDate) {
          medApptHours += parseFloat(h.days) || 0;
        }
      });
      medApptHours = Math.round(medApptHours * 100) / 100;

      var permisoHours = 0;
      cachedHolidays.filter(function(h) { return h.user_id === a.id && h.type === 'Permiso'; }).forEach(function(h) {
        var hDate = h.start_date || '';
        if (hDate >= yearStart && hDate <= cutoffDate) permisoHours += parseFloat(h.days) || 0;
      });
      permisoHours = Math.round(permisoHours * 100) / 100;

      // Total hours = worked - paid + medical + medAppt + permiso retribuido
      var totalHours = yearlyHours - paidTotal + medicalHours + medApptHours + permisoHours;

      // Progress using Code.js formula.
      // expectedToDate (displayed) uses the nominal target; the % uses progressTarget.
      var expectedToDate = jt.expectedToDate;
      var progressDenom = jt.progressDenom;
      var progressPercent = progressDenom > 0 ? (totalHours / progressDenom) * 100 : 0;
      progressPercent = Math.round(progressPercent);

      var status = getProgressStatus(progressPercent);

      // Period credited hours — consistent with "Horas Totales" (worked - paid + medical +
      // medAppt + permiso), bounded to the displayed period.
      var periodMedicalHours = 0;
      userMedical.forEach(function(h) {
        var overlapStart = h.start_date > periodRange.start ? h.start_date : periodRange.start;
        var overlapEnd = h.end_date < periodRange.end ? h.end_date : periodRange.end;
        if (overlapStart <= overlapEnd) {
          periodMedicalHours += jt.creditForRange(overlapStart, overlapEnd, allHolidayDates);
        }
      });
      periodMedicalHours = Math.round(periodMedicalHours * 10) / 10;

      var periodMedApptHours = 0, periodPermisoHours = 0;
      cachedHolidays.filter(function(h) { return h.user_id === a.id && (h.type === 'MedAppt' || h.type === 'Permiso'); }).forEach(function(h) {
        var hDate = h.start_date || '';
        if (hDate >= periodRange.start && hDate <= periodRange.end) {
          if (h.type === 'MedAppt') periodMedApptHours += parseFloat(h.days) || 0;
          else periodPermisoHours += parseFloat(h.days) || 0;
        }
      });
      var periodPaidHours = 0;
      cachedPaidHours.filter(function(ph) { return ph.user_id === a.id; }).forEach(function(ph) {
        var phDate = ph.date || '';
        if (phDate >= periodRange.start && phDate <= periodRange.end) periodPaidHours += parseFloat(ph.hours) || 0;
      });
      var adjustedPeriodHours = Math.round((periodHours - periodPaidHours + periodMedicalHours + periodMedApptHours + periodPermisoHours) * 10) / 10;

      var periodCreditParts = [
        periodMedicalHours > 0 ? '🏥 ' + periodMedicalHours.toFixed(1) + 'h' : '',
        periodMedApptHours > 0 ? '⚕️ ' + periodMedApptHours.toFixed(1) + 'h' : '',
        periodPermisoHours > 0 ? '📋 ' + periodPermisoHours.toFixed(1) + 'h' : ''
      ].filter(Boolean);
      var medicalInline = periodCreditParts.length
        ? '<div style="font-size:11px;color:var(--gray-500);margin-top:2px">incl. ' + periodCreditParts.join(' · ') + '</div>'
        : '';

      // Display-only: hour columns show all punched hours (+ credits) WITHOUT subtracting
      // paid hours; paid hours are shown in the Pagadas column. Progress keeps using the net figures above.
      var displayPeriodHours = Math.round((periodHours + periodMedicalHours + periodMedApptHours + periodPermisoHours) * 10) / 10;
      var displayTotalHours = yearlyHours + medicalHours + medApptHours + permisoHours;
      // Pagadas column: paid hours dated in the selected period + yearly total.
      var paidCell = paidTotal > 0
        ? periodPaidHours.toFixed(1) + 'h' +
          '<div style="font-size:11px;color:var(--gray-500);margin-top:2px">Total: ' + paidTotal.toFixed(1) + 'h</div>'
        : paidTotal.toFixed(1) + 'h';

      // Weekly view: progress vs THIS period's expected hours (not year-to-date).
      var dispPercent = progressPercent, dispExpected = expectedToDate, dispStatus = status;
      if (viewMode === 'weekly') {
        var periodHolidaySet = new Set(allHolidayDates);
        teacherHolidayDates.forEach(function(dt) { periodHolidaySet.add(dt); });
        // Displayed "h esp" stays at the nominal rate; the % uses the progress-target rate.
        var pe = jt.periodExpected(periodRange.start, cutoffDate, periodHolidaySet);
        var weekExpected = Math.round(pe.expected * 10) / 10;
        var weekDenom = pe.denom;
        var weekPercent = weekDenom > 0 ? Math.round((adjustedPeriodHours / weekDenom) * 100) : 100;
        dispPercent = weekPercent; dispExpected = weekExpected; dispStatus = getProgressStatus(weekPercent);
      }

      return '<tr onclick="if(typeof openEditAdminModal===\'function\')openEditAdminModal(\'' + a.id + '\')" style="cursor:pointer">' +
        '<td><div class="teacher-name">' + a.name + '</div><div class="teacher-email">' + (a.email || '') + '</div></td>' +
        '<td><span class="hours-badge">' + displayPeriodHours.toFixed(1) + 'h</span>' + medicalInline + '</td>' +
        '<td>' + displayTotalHours.toFixed(1) + 'h</td>' +
        '<td>' + paidCell + '</td>' +
        '<td class="progress-cell"><div class="progress-container">' +
          '<div class="progress-bar-wrapper"><div class="progress-bar ' + dispStatus + '" style="width:' + Math.min(dispPercent, 100) + '%"></div></div>' +
          '<div class="progress-text"><span class="progress-percent ' + dispStatus + '">' + dispPercent.toFixed(0) + '%</span><span style="color:#94a3b8;font-size:11px">' + Math.round(dispExpected) + 'h esp</span></div>' +
        '</div></td>' +
        '<td>' + esperadoCellHtml(a, nominalYearly, jt, segs, true) + '</td>' +
        '<td onclick="event.stopPropagation()"><button class="view-btn" onclick="openCalendarModal(\'' + a.id + '\',\'' + a.name.replace(/'/g, "\\'") + '\')">📅 Calendario</button></td>' +
      '</tr>';
    });

    tbody.innerHTML = rows.join('');

    // Re-apply the active search filter (rows were just re-rendered)
    var adminSearchEl = document.getElementById('adminSearchInput');
    if (adminSearchEl && adminSearchEl.value) filterAdmins(adminSearchEl.value);

  } catch (err) {
    console.error('Error loading admin workers table:', err);
    if (vk && viewKey() !== vk) return; // a failed load of a view that is no longer on screen
    tbody.innerHTML = '<tr><td colspan="8" class="empty-state">Error al cargar datos</td></tr>';
  }
}

// Stubs removed — real implementations follow below.


// ========================================
// TASK 6.1: CALENDAR MODAL
// ========================================

var calendarUserId = null;
var calendarUserName = '';
var calendarMonthOffset = 0;
// Employee calendar modal can look up to this many months ahead (upcoming leave/festivos).
var CALENDAR_MODAL_MAX_FUTURE_MONTHS = 12;

function changeCalendarModalMonth(delta) {
  var next = calendarMonthOffset + delta;
  if (next > CALENDAR_MODAL_MAX_FUTURE_MONTHS) return;
  calendarMonthOffset = next;
  renderCalendarModal();
}

// weekOffset (relative to the current week) for the week that contains the 1st of the
// month that is `monthOff` months from the current month. Never returns a future offset.
function weekOffsetForFirstWeekOfMonth(monthOff) {
  var now = new Date();
  var day = now.getDay();
  var diff = day === 0 ? -6 : 1 - day;
  var currentMonday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diff);
  currentMonday.setHours(0, 0, 0, 0);

  var firstOfMonth = new Date(now.getFullYear(), now.getMonth() + monthOff, 1);
  var fday = firstOfMonth.getDay();
  var fdiff = fday === 0 ? -6 : 1 - fday;
  var targetMonday = new Date(firstOfMonth.getFullYear(), firstOfMonth.getMonth(), firstOfMonth.getDate() + fdiff);
  targetMonday.setHours(0, 0, 0, 0);

  var off = Math.round((targetMonday.getTime() - currentMonday.getTime()) / (7 * 86400000));
  return off > 0 ? 0 : off;
}

// calendarMonthOffset (months from current month) matching the currently-viewed period:
// the viewed month in monthly mode, or the month that owns the viewed week (ISO Thursday)
// in weekly mode. Clamped to <= 0 so it never opens on a future month.
function calendarOffsetForCurrentView() {
  var now = new Date();
  var curIdx = now.getFullYear() * 12 + now.getMonth();
  if (viewMode === 'monthly') return monthOffset;
  var wr = getWeekRange();
  var monday = new Date(wr.start + 'T12:00:00');
  var thursday = new Date(monday); thursday.setDate(monday.getDate() + 3);
  var tgtIdx = thursday.getFullYear() * 12 + thursday.getMonth();
  return Math.min(0, tgtIdx - curIdx);
}

// Refresh the background stats + employee tables after an admin punch CRUD action
// in the calendar modal, so Total/progress columns don't go stale. Modal stays open.
function refreshTablesAfterPunchChange() {
  cachedPunches = null;
  cachedHolidays = null;
  if (typeof loadStatsGrid === 'function') loadStatsGrid();
  if (typeof loadTeachersTable === 'function') loadTeachersTable();
  if (typeof loadAdminWorkersTable === 'function') loadAdminWorkersTable();
}

async function openCalendarModal(userId, userName) {
  calendarUserId = userId;
  calendarUserName = userName;
  // Pre-select the month being viewed (monthly), or the month of the viewed week (weekly),
  // instead of always defaulting to the current month.
  calendarMonthOffset = calendarOffsetForCurrentView();
  await renderCalendarModal();
}

async function renderCalendarModal() {
  var now = new Date();
  var d = new Date(now.getFullYear(), now.getMonth() + calendarMonthOffset, 1);
  var year = d.getFullYear();
  var month = d.getMonth();
  var monthNames = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  var daysInMonth = new Date(year, month + 1, 0).getDate();
  // Monday-first week: convert Sun=0..Sat=6 to Mon=0..Sun=6
  var firstDayOfWeek = new Date(year, month, 1).getDay();
  firstDayOfWeek = (firstDayOfWeek === 0 ? 6 : firstDayOfWeek - 1);

  // Query punches for this user for this month
  var startDate = year + '-' + String(month + 1).padStart(2, '0') + '-01';
  var endDate = year + '-' + String(month + 1).padStart(2, '0') + '-' + String(daysInMonth).padStart(2, '0');

  // Fetch punches, school holidays, and this teacher's approved holidays in parallel
  var results = await Promise.all([
    db.from('time_punches').select('*')
      .eq('user_id', calendarUserId)
      .gte('date', startDate).lte('date', endDate)
      .order('date').order('time'),
    db.from('school_holidays').select('*')
      .lte('start_date', endDate).gte('end_date', startDate),
    // Approved + Pending so planned (not yet approved) leave in upcoming months is visible
    db.from('holiday_requests').select('*')
      .eq('user_id', calendarUserId)
      .in('status', ['Approved', 'Pending'])
      .lte('start_date', endDate).gte('end_date', startDate)
  ]);
  var punches = results[0].data || [];
  var schoolHols = results[1].data || [];
  var teacherHols = results[2].data || [];

  // Group punches by date
  var byDate = {};
  punches.forEach(function(p) {
    if (!byDate[p.date]) byDate[p.date] = [];
    byDate[p.date].push(p);
  });

  // Build date maps for school holidays and teacher holidays
  var schoolHolidayMap = {};  // dateStr -> name
  schoolHols.forEach(function(h) {
    var cur = new Date(h.start_date + 'T12:00:00');
    var end = new Date(h.end_date + 'T12:00:00');
    while (cur <= end) {
      schoolHolidayMap[formatDate(cur)] = h.name;
      cur.setDate(cur.getDate() + 1);
    }
  });

  var teacherHolidayMap = {};  // dateStr -> {type, reason, pending}
  teacherHols.forEach(function(h) {
    var cur = new Date(h.start_date + 'T12:00:00');
    var end = new Date(h.end_date + 'T12:00:00');
    var isPending = h.status === 'Pending';
    while (cur <= end) {
      var k = formatDate(cur);
      // An approved request wins over a pending one on the same date
      if (!(isPending && teacherHolidayMap[k] && !teacherHolidayMap[k].pending)) {
        teacherHolidayMap[k] = { type: h.type, reason: h.reason, days: h.days, pending: isPending };
      }
      cur.setDate(cur.getDate() + 1);
    }
  });

  var prevDisabled = '';
  var nextDisabled = calendarMonthOffset >= CALENDAR_MODAL_MAX_FUTURE_MONTHS ? 'disabled' : '';

  var html = '<div style="margin-bottom:20px">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:20px">' +
      '<button class="month-nav-btn" onclick="changeCalendarModalMonth(-1)" ' + prevDisabled + '>‹</button>' +
      '<div style="font-size:18px;font-weight:700;color:var(--primary);cursor:' + (calendarMonthOffset === 0 ? 'default' : 'pointer') + '"' +
        (calendarMonthOffset === 0 ? '' : ' onclick="calendarMonthOffset=0;renderCalendarModal()" title="Volver al mes actual"') + '>' +
        monthNames[month] + ' ' + year +
        (calendarMonthOffset === 0 ? ' <span class="actual-badge">ACTUAL</span>' : ' <span style="font-size:11px;color:#3b82f6;margin-left:6px;text-decoration:underline">↺ Hoy</span>') +
      '</div>' +
      '<button class="month-nav-btn" onclick="changeCalendarModalMonth(1)" ' + nextDisabled + '>›</button>' +
    '</div>' +
    // Legend
    '<div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:14px;font-size:11px;color:#64748b">' +
      '<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:12px;height:12px;background:#fef3c7;border:1px solid #f59e0b;border-radius:3px"></span>Festivo/Puente</span>' +
      '<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:12px;height:12px;background:#dbeafe;border:1px solid #3b82f6;border-radius:3px"></span>Vacaciones</span>' +
      '<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:12px;height:12px;background:#ede9fe;border:1px solid #8b5cf6;border-radius:3px"></span>D.R. Empleado</span>' +
      '<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:12px;height:12px;background:#fce7f3;border:1px solid #ec4899;border-radius:3px"></span>D.R. Empresa</span>' +
      '<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:12px;height:12px;background:#fee2e2;border:1px solid #ef4444;border-radius:3px"></span>Baja</span>' +
      '<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:12px;height:12px;background:#ccfbf1;border:1px solid #14b8a6;border-radius:3px"></span>Permiso</span>' +
      '<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:12px;height:12px;background:#fff7ed;border:1px solid #f97316;border-radius:3px"></span>⚠️ Fichaje incompleto</span>' +
    '</div>' +
    '<div class="calendar-grid">';

  // Day headers
  var dayHeaders = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
  dayHeaders.forEach(function(dh) {
    html += '<div class="calendar-header-cell">' + dh + '</div>';
  });

  // Empty cells before first day
  for (var e = 0; e < firstDayOfWeek; e++) {
    html += '<div class="calendar-cell empty"></div>';
  }

  var todayStr = formatDate(new Date());

  // Holiday color map — teacher holidays take priority over school holidays
  var holidayColors = {
    Annual:   { bg: '#dbeafe', border: '#3b82f6', emoji: '🏖️', label: 'Vacaciones' },
    Personal: { bg: '#ede9fe', border: '#8b5cf6', emoji: '👤', label: 'D.R. Empleado' },
    School:   { bg: '#fce7f3', border: '#ec4899', emoji: '🏢', label: 'D.R. Empresa' },
    Medical:  { bg: '#fee2e2', border: '#ef4444', emoji: '🏥', label: 'Baja' },
    MedAppt:  { bg: '#fee2e2', border: '#ef4444', emoji: '⚕️', label: 'Visita Méd.' },
    Permiso:  { bg: '#ccfbf1', border: '#14b8a6', emoji: '📋', label: 'P. Retribuido' },
    PermisoNoRet: { bg: '#f3f4f6', border: '#6b7280', emoji: '🚫', label: 'P. No Retrib.' }
  };

  // Day cells
  for (var day = 1; day <= daysInMonth; day++) {
    var dateStr = year + '-' + String(month + 1).padStart(2, '0') + '-' + String(day).padStart(2, '0');
    var dayPunches = byDate[dateStr] || [];
    var inOutPunches = dayPunches.filter(function(p) { return p.punch_type === 'IN' || p.punch_type === 'OUT'; });
    var hasPunches = inOutPunches.length > 0;
    var hours = hasPunches ? calculateDayHours(inOutPunches) : 0;
    var isToday = dateStr === todayStr;
    var schoolHol = schoolHolidayMap[dateStr];
    var teacherHol = teacherHolidayMap[dateStr];

    // Incomplete punch day: IN count != OUT count on a PAST day (today excluded — an open
    // shift mid-day is legitimately unbalanced). Mirrors the teacher "Mi Fichaje" flag.
    var insCount = inOutPunches.filter(function(p) { return p.punch_type === 'IN'; }).length;
    var outsCount = inOutPunches.filter(function(p) { return p.punch_type === 'OUT'; }).length;
    var isIncomplete = hasPunches && insCount !== outsCount && dateStr < todayStr;

    var classes = 'calendar-cell';
    if (hasPunches) classes += ' has-punches';
    if (isToday) classes += ' today';

    // Holiday overlay: teacher holiday wins > school holiday
    var inlineStyle = '';
    var overlayLabel = '';
    if (teacherHol && holidayColors[teacherHol.type]) {
      var c = holidayColors[teacherHol.type];
      // Pending requests: same colours, dashed border + ⏳ so they read as "not yet approved"
      inlineStyle = 'background:' + c.bg + ';border:2px ' + (teacherHol.pending ? 'dashed' : 'solid') + ' ' + c.border + ';';
      overlayLabel = (teacherHol.pending ? '⏳ ' : '') + c.emoji + ' ' + c.label + (teacherHol.pending ? ' (pendiente)' : '');
    } else if (schoolHol) {
      inlineStyle = 'background:#fef3c7;border:2px solid #f59e0b;';
      overlayLabel = '🏫 ' + schoolHol;
    }
    // Incomplete-punch styling takes precedence on punched days (it's the actionable signal).
    if (isIncomplete) {
      inlineStyle = 'background:#fff7ed;border:2px solid #f97316;';
    }

    html += '<div class="' + classes + '"' + (inlineStyle ? ' style="' + inlineStyle + '"' : '') + ' onclick="showDayDetail(\'' + dateStr + '\')">';
    html += '<div class="calendar-day-num">' + day + '</div>';
    if (hasPunches) {
      html += '<div class="calendar-punch-count">' + (isIncomplete ? '⚠️ ' : '') + inOutPunches.length + ' fichajes</div>';
      html += '<div class="calendar-hours">' + hours.toFixed(1) + 'h</div>';
    } else if (overlayLabel) {
      html += '<div style="font-size:9px;font-weight:600;line-height:1.15;margin-top:2px;max-width:100%;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow:hidden;word-break:break-word" title="' + overlayLabel + '">' + overlayLabel + '</div>';
      // Hours-based paid absences (Permiso Retribuido, Visita Médica) store hours in `days`
      // and count toward the total — surface them on the cell so it's not mistaken for 0h.
      if (teacherHol && (teacherHol.type === 'Permiso' || teacherHol.type === 'MedAppt') && parseFloat(teacherHol.days) > 0) {
        html += '<div class="calendar-hours">' + parseFloat(teacherHol.days).toFixed(1) + 'h</div>';
      }
    }
    html += '</div>';
  }

  html += '</div></div>';
  html += '<div id="calendarDayDetail"></div>';

  openModal('📅 ' + calendarUserName, html, true, { anchorTop: true });
}

async function showDayDetail(dateStr) {
  var container = document.getElementById('calendarDayDetail');
  if (!container) return;

  // Fetch punches, school holiday status, and this teacher's approved holidays for this date
  var results = await Promise.all([
    db.from('time_punches').select('*')
      .eq('user_id', calendarUserId).eq('date', dateStr).order('time'),
    db.from('school_holidays').select('*')
      .lte('start_date', dateStr).gte('end_date', dateStr),
    db.from('holiday_requests').select('*')
      .eq('user_id', calendarUserId).in('status', ['Approved', 'Pending'])
      .lte('start_date', dateStr).gte('end_date', dateStr)
  ]);
  var punches = results[0].data || [];
  var schoolHol = (results[1].data || [])[0];
  var dayHols = results[2].data || [];
  // Approved wins over Pending, mirroring the calendar cells
  var teacherHol = dayHols.filter(function(h) { return h.status === 'Approved'; })[0] || dayHols[0];
  var isFutureDay = dateStr > formatDate(new Date());

  var inOutPunches = punches.filter(function(p) { return p.punch_type === 'IN' || p.punch_type === 'OUT'; });
  var hours = calculateDayHours(inOutPunches);

  var dateDisplay = formatDateDisplay(dateStr);
  var isSuperAdmin = hasSuperAdminAccess(adminProfile);

  var html = '<div class="day-hours-summary">' +
    '<div class="day-hours-value">' + hours.toFixed(2) + 'h</div>' +
    '<div class="day-hours-label">' + dateDisplay + '</div>' +
  '</div>';

  // Holiday info banner(s)
  var holidayColors = {
    Annual:   { bg: '#dbeafe', color: '#1e40af', emoji: '🏖️', label: 'Vacaciones' },
    Personal: { bg: '#ede9fe', color: '#6b21a8', emoji: '👤', label: 'D.R. Empleado' },
    School:   { bg: '#fce7f3', color: '#9d174d', emoji: '🏢', label: 'D.R. Empresa' },
    Medical:  { bg: '#fee2e2', color: '#991b1b', emoji: '🏥', label: 'Baja Médica' },
    MedAppt:  { bg: '#fee2e2', color: '#991b1b', emoji: '⚕️', label: 'Visita Médica' },
    Permiso:  { bg: '#ccfbf1', color: '#115e59', emoji: '📋', label: 'P. Retribuido' },
    PermisoNoRet: { bg: '#f3f4f6', color: '#374151', emoji: '🚫', label: 'P. No Retribuido' }
  };
  if (teacherHol && holidayColors[teacherHol.type]) {
    var c = holidayColors[teacherHol.type];
    html += '<div style="background:' + c.bg + ';color:' + c.color + ';padding:10px 14px;border-radius:10px;margin-bottom:12px;font-weight:600;font-size:13px">' +
      c.emoji + ' ' + c.label +
      (teacherHol.status === 'Pending' ? ' (⏳ pendiente de aprobación)' : '') +
      (teacherHol.reason ? ' — ' + teacherHol.reason : '') +
      '</div>';
  }
  if (schoolHol) {
    html += '<div style="background:#fef3c7;color:#92400e;padding:10px 14px;border-radius:10px;margin-bottom:12px;font-weight:600;font-size:13px">' +
      '🏫 ' + schoolHol.name + (schoolHol.type === 'Puente' ? ' (Puente)' : '') +
      '</div>';
  }

  // Super admin add punch button — not on future days (employees can't punch the future either)
  if (isSuperAdmin && !isFutureDay) {
    html += '<div style="margin-bottom:15px">' +
      '<button class="action-btn add" onclick="showAddPunchForm(\'' + dateStr + '\')" style="padding:8px 16px;font-size:13px">➕ Añadir Fichaje</button>' +
    '</div>';
    html += '<div id="addPunchFormContainer"></div>';
  }

  if (!punches.length) {
    html += '<div class="empty-state" style="padding:30px"><div class="empty-state-icon">📭</div><div class="empty-state-text">Sin fichajes este día</div></div>';
  } else {
    punches.forEach(function(p) {
      var typeClass = p.punch_type === 'IN' ? 'in' : 'out';
      var typeLabel = p.punch_type === 'IN' ? 'ENTRADA' : (p.punch_type === 'OUT' ? 'SALIDA' : p.punch_type);
      var typeColorClass = p.punch_type === 'IN' ? 'in' : 'out';

      html += '<div class="day-punch-item ' + typeClass + '" id="punch-' + p.id + '">' +
        '<div class="punch-info">' +
          '<span class="punch-type ' + typeColorClass + '">' + typeLabel + '</span>' +
          '<span class="punch-time-display">' + (p.time || '').substring(0, 5) + '</span>' +
        '</div>';

      if (isSuperAdmin) {
        html += '<div style="display:flex;gap:6px">' +
          '<button class="holiday-action-btn edit" onclick="showEditPunchForm(\'' + p.id + '\',\'' + (p.time || '').substring(0, 5) + '\',\'' + dateStr + '\')">✏️</button>' +
          '<button class="holiday-action-btn delete" onclick="deletePunch(\'' + p.id + '\',\'' + dateStr + '\')">🗑️</button>' +
        '</div>';
      }

      html += '</div>';
    });
  }

  container.innerHTML = html;
}


// ========================================
// TASK 6.2: SUPER ADMIN PUNCH CRUD
// ========================================

function showAddPunchForm(dateStr) {
  var container = document.getElementById('addPunchFormContainer');
  if (!container) return;
  var now = new Date();
  var defaultTime = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');

  container.innerHTML = '<div style="background:var(--gray-50);padding:15px;border-radius:10px;margin-bottom:15px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">' +
    '<input type="time" id="newPunchTime" value="' + defaultTime + '" class="form-input" style="width:auto">' +
    '<select id="newPunchType" class="form-select" style="width:auto">' +
      '<option value="auto">Automático</option>' +
      '<option value="IN">ENTRADA</option>' +
      '<option value="OUT">SALIDA</option>' +
    '</select>' +
    '<button class="action-btn primary" onclick="saveNewPunch(\'' + dateStr + '\')" style="padding:8px 16px;font-size:13px">💾 Guardar</button>' +
    '<button class="cancel-btn" onclick="document.getElementById(\'addPunchFormContainer\').innerHTML=\'\'" style="padding:8px 16px;font-size:13px">Cancelar</button>' +
  '</div>';
}

async function saveNewPunch(dateStr) {
  var timeVal = document.getElementById('newPunchTime').value;
  var typeVal = document.getElementById('newPunchType').value;
  if (!timeVal) { showToast('Introduce una hora', 'error'); return; }
  if (dateStr > formatDate(new Date())) { showToast('No se puede fichar en un día futuro', 'error'); return; }

  // Auto-detect type based on existing punches
  if (typeVal === 'auto') {
    var { data: existing } = await db.from('time_punches').select('punch_type')
      .eq('user_id', calendarUserId).eq('date', dateStr)
      .in('punch_type', ['IN', 'OUT']).order('time', { ascending: false }).limit(1);
    if (existing && existing.length > 0 && existing[0].punch_type === 'IN') {
      typeVal = 'OUT';
    } else {
      typeVal = 'IN';
    }
  }

  var { error } = await db.from('time_punches').insert({
    user_id: calendarUserId,
    date: dateStr,
    time: timeVal + ':00',
    punch_type: typeVal,
    notes: 'Añadido por admin'
  });

  if (error) { showToast('Error al añadir fichaje: ' + error.message, 'error'); return; }
  showToast('Fichaje añadido', 'success');
  await showDayDetail(dateStr);
  await renderCalendarModal();
  refreshTablesAfterPunchChange();
}

function showEditPunchForm(punchId, currentTime, dateStr) {
  var el = document.getElementById('punch-' + punchId);
  if (!el) return;
  el.innerHTML = '<div style="display:flex;align-items:center;gap:10px;width:100%">' +
    '<input type="time" id="editPunchTime-' + punchId + '" value="' + currentTime + '" class="form-input" style="width:auto">' +
    '<button class="action-btn primary" onclick="saveEditPunch(\'' + punchId + '\',\'' + dateStr + '\')" style="padding:6px 12px;font-size:12px">💾</button>' +
    '<button class="cancel-btn" onclick="showDayDetail(\'' + dateStr + '\')" style="padding:6px 12px;font-size:12px">✕</button>' +
  '</div>';
}

async function saveEditPunch(punchId, dateStr) {
  var timeVal = document.getElementById('editPunchTime-' + punchId).value;
  if (!timeVal) { showToast('Introduce una hora', 'error'); return; }

  var { error } = await db.from('time_punches').update({
    time: timeVal + ':00',
    edited_at: new Date().toISOString()
  }).eq('id', punchId);

  if (error) { showToast('Error al editar: ' + error.message, 'error'); return; }
  showToast('Fichaje actualizado', 'success');
  await showDayDetail(dateStr);
  await renderCalendarModal();
  refreshTablesAfterPunchChange();
}

async function deletePunch(punchId, dateStr) {
  // Show confirmation modal asking for a reason
  var existing = document.getElementById('adminDeletePunchOverlay');
  if (existing) existing.remove();

  var modalHtml =
    '<div id="adminDeletePunchOverlay" style="display:flex;align-items:center;justify-content:center;position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.5);z-index:3000" onclick="if(event.target===this)closeAdminDeletePunchModal()">' +
      '<div style="background:#fff;border-radius:16px;padding:24px;max-width:440px;width:90%;box-shadow:0 20px 50px rgba(0,0,0,0.3)" onclick="event.stopPropagation()">' +
        '<div style="text-align:center;margin-bottom:18px">' +
          '<div style="font-size:42px;margin-bottom:8px">⚠️</div>' +
          '<div style="font-size:17px;font-weight:700;color:#ef4444;margin-bottom:6px">¿Eliminar este fichaje?</div>' +
          '<div style="color:#64748b;font-size:13px">Esta acción se registrará en el log de auditoría.</div>' +
        '</div>' +
        '<div style="margin-bottom:16px">' +
          '<label style="display:block;font-size:13px;font-weight:600;color:#334155;margin-bottom:6px">Motivo <span style="color:#ef4444">*</span></label>' +
          '<textarea id="adminDeletePunchReasonInput" rows="3" placeholder="Explica por qué eliminas este fichaje..." style="width:100%;padding:10px 12px;border:2px solid #e2e8f0;border-radius:10px;font-size:14px;font-family:inherit;resize:vertical;min-height:70px;box-sizing:border-box"></textarea>' +
        '</div>' +
        '<div style="display:flex;gap:10px">' +
          '<button onclick="confirmDeletePunchAdmin(\'' + punchId + '\',\'' + dateStr + '\')" style="flex:1;padding:12px;background:#ef4444;color:#fff;border:none;border-radius:10px;font-weight:600;font-size:14px;cursor:pointer">Eliminar</button>' +
          '<button onclick="closeAdminDeletePunchModal()" style="flex:1;padding:12px;background:#f1f5f9;color:#334155;border:none;border-radius:10px;font-weight:600;font-size:14px;cursor:pointer">Cancelar</button>' +
        '</div>' +
      '</div>' +
    '</div>';

  document.body.insertAdjacentHTML('beforeend', modalHtml);
  setTimeout(function() {
    var ta = document.getElementById('adminDeletePunchReasonInput');
    if (ta) ta.focus();
  }, 100);
}

function closeAdminDeletePunchModal() {
  var o = document.getElementById('adminDeletePunchOverlay');
  if (o) o.remove();
}

async function confirmDeletePunchAdmin(punchId, dateStr) {
  var reasonEl = document.getElementById('adminDeletePunchReasonInput');
  var reason = reasonEl ? (reasonEl.value || '').trim() : '';
  if (!reason) {
    showToast('El motivo es obligatorio', 'error');
    if (reasonEl) reasonEl.focus();
    return;
  }

  var el = document.getElementById('punch-' + punchId);
  if (el) el.style.opacity = '0.4';

  var { error } = await db.rpc('delete_punch_with_reason', { punch_id: punchId, reason: reason });
  if (error) {
    if (el) el.style.opacity = '1';
    showToast('Error al eliminar: ' + error.message, 'error');
    return;
  }
  showToast('Fichaje eliminado', 'success');
  closeAdminDeletePunchModal();
  await showDayDetail(dateStr);
  await renderCalendarModal();
  refreshTablesAfterPunchChange();
}


// ========================================
// TASK 7.1: EDIT TEACHER MODAL
// ========================================

// One amber line for the edit modals when the viewed year (or the current year) is closed, i.e.
// has saved settings in profile_year_settings: the modal edits profiles, which is the next year.
// Returns '' when no year is closed or the lookup fails.
async function closedYearHintHtml() {
  try {
    var viewed = viewYearInfo().year;
    var current = new Date().getFullYear();
    var currentClosed = Object.keys(await getYearSettings(current)).length > 0;
    var closed = null;
    if (viewed !== current && Object.keys(await getYearSettings(viewed)).length) closed = viewed;
    else if (currentClosed) closed = current;
    if (!closed) return '';
    // profiles holds the live year: the year after the current one once the current year is closed
    var liveYear = currentClosed ? current + 1 : current;
    return '<div class="form-hint" style="margin:-8px 0 16px;font-weight:600;color:#b45309">El año ' + closed +
      ' está cerrado: sus ajustes quedaron guardados y no cambian. Lo que edites aquí se aplica a ' + liveYear + '.</div>';
  } catch (err) {
    return '';
  }
}

// Días traspasados in the edit modals (ctx 'editTeacher' / 'editAdmin'): the Vacaciones days of the
// previous year an admin lets the person use in the CURRENT year (table leave_carryover, one row
// per person and year; no row = 0). Used before the year's own days (annualCarryoverSplit).
// carryoverEdit = { ctx, userId, year, days, hasRow, usedAnnual } of the open modal.
var carryoverEdit = null;
var CARRYOVER_IDS = {
  editTeacher: { input: 'editCarryoverDays', hint: 'editCarryoverHint' },
  editAdmin: { input: 'editAdminCarryoverDays', hint: 'editAdminCarryoverHint' }
};

// Loads the person's row of the current year and the approved Vacaciones days of that year (for
// the hint). On error: toast and false, the modal does not open (same as loadJornadaEdit).
async function loadCarryoverEdit(ctx, userId) {
  carryoverEdit = null;
  var year = new Date().getFullYear();
  var cr, hr;
  try {
    cr = await db.from('leave_carryover').select('days').eq('profile_id', userId).eq('year', year).maybeSingle();
    if (cr.error) throw cr.error;
    hr = await db.from('holiday_requests').select('days').eq('user_id', userId).eq('type', 'Annual').eq('status', 'Approved')
      .gte('start_date', year + '-01-01').lte('start_date', year + '-12-31');
    if (hr.error) throw hr.error;
  } catch (err) {
    console.error('Error loading leave carryover', err);
    showToast('Error al cargar los días traspasados', 'error');
    return false;
  }
  var used = 0;
  (hr.data || []).forEach(function(r) { used += parseFloat(r.days) || 0; });
  carryoverEdit = { ctx: ctx, userId: userId, year: year, days: cr.data ? (cr.data.days || 0) : 0, hasRow: !!cr.data, usedAnnual: used };
  return true;
}

// The "Días traspasados de <year - 1>" field of the 🏖️ Asignación de Permisos grid.
function carryoverFieldHtml(ctx) {
  var ce = carryoverEdit;
  return '<div class="setting-item">' +
    '<div class="setting-label">Días traspasados de ' + (ce.year - 1) + '</div>' +
    '<input type="number" min="0" max="365" step="1" class="setting-input" id="' + CARRYOVER_IDS[ctx].input + '" value="' + ce.days + '">' +
  '</div>';
}

// The hint under the grid: what the field means and the Vacaciones already approved this year.
function carryoverHintHtml(ctx) {
  var ce = carryoverEdit;
  return '<div class="form-hint" id="' + CARRYOVER_IDS[ctx].hint + '" style="margin-top:8px">Días traspasados: vacaciones de ' + (ce.year - 1) +
    ' que se pueden usar en ' + ce.year + ', además de «Vacaciones (días)». Se gastan primero. Vacaciones aprobadas en ' + ce.year + ': ' +
    ce.usedAnnual + ' días.</div>';
}

// Saves the field when it changed. Runs before the jornada save and the profile update; on any
// problem it shows a toast and returns { ok: false }, and nothing else is saved.
// Empty = 0. Unchanged (or no row and 0): no write. A value set back to 0 keeps the row with 0.
async function saveCarryoverIfChanged(ctx, userId) {
  var ce = carryoverEdit;
  var el = CARRYOVER_IDS[ctx] ? document.getElementById(CARRYOVER_IDS[ctx].input) : null;
  if (!ce || ce.ctx !== ctx || ce.userId !== userId || !el) {
    showToast('Error al cargar los días traspasados', 'error');
    return { ok: false };
  }
  var raw = String(el.value == null ? '' : el.value).trim();
  // a number input holding text it cannot parse reports value '' (validity.badInput): not "empty"
  if (raw === '' && !(el.validity && el.validity.badInput)) raw = '0';
  var days = /^\d+$/.test(raw) ? parseInt(raw, 10) : NaN;
  if (isNaN(days) || days > 365) {
    showToast('Días traspasados: escribe un número entero entre 0 y 365', 'error');
    return { ok: false };
  }
  if (days === ce.days) return { ok: true };
  var res = await db.from('leave_carryover').upsert({ profile_id: userId, year: ce.year, days: days }, { onConflict: 'profile_id,year' });
  if (res.error) {
    showToast('Error al guardar los días traspasados: ' + res.error.message, 'error');
    return { ok: false };
  }
  ce.days = days;
  ce.hasRow = true;
  return { ok: true };
}

async function openEditTeacherModal(userId) {
  var { data: profile, error } = await db.from('profiles').select('*').eq('id', userId).single();
  if (error || !profile) { showToast('Error al cargar perfil', 'error'); return; }
  if (!(await loadJornadaEdit('editTeacher', userId, profile))) return;
  if (!(await loadCarryoverEdit('editTeacher', userId))) return;
  var closedYearHint = await closedYearHintHtml();

  var html = '<div style="margin-bottom:20px">' +
    '<div class="teacher-name" style="font-size:20px">' + profile.name + '</div>' +
    '<div class="teacher-email">' + (profile.email || '') + '</div>' +
    '<span class="type-badge teacher" style="margin-top:8px;display:inline-block">Profesor</span>' +
    (profile.status === 'Inactive' ? ' <span class="status-badge inactive">Inactivo</span>' : '') +
  '</div>' + closedYearHint;

  // Jornada: periods list + this year's total + add/edit form (expected_yearly_hours = rate in force today)
  html += jornadaSectionHtml('editTeacher');

  // Contract period (optional) — prorates expected hours for partial-year staff
  html += '<div class="settings-section">' +
    '<div class="settings-section-title">📅 Periodo de Contrato (opcional)</div>' +
    '<div class="settings-grid">' +
      '<div class="setting-item">' +
        '<div class="setting-label">Alta (primer día)</div>' +
        '<input type="date" class="setting-input" id="editContractStart" value="' + (profile.contract_start || '') + '" onchange="prorateAllocationFields(\'editTeacher\')">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">Baja (último día)</div>' +
        '<input type="date" class="setting-input" id="editContractEnd" value="' + (profile.contract_end || '') + '" onchange="prorateAllocationFields(\'editTeacher\')">' +
      '</div>' +
    '</div>' +
    '<div class="form-hint" style="margin-top:8px">Vacío = todo el año. Al cambiar las fechas se recalculan los días de permiso y las horas no lectivas según el periodo trabajado (redondeado a días enteros); luego puedes ajustarlos a mano.</div>' +
    '<div class="form-hint" id="editProrateNote" style="margin-top:4px;font-weight:600;color:#b45309"></div>' +
  '</div>';

  // Prep time section
  html += '<div class="settings-section">' +
    '<div class="settings-section-title">📚 Tiempo de Preparación (No Lectivo)</div>' +
    '<div class="settings-grid">' +
      '<div class="setting-item">' +
        '<div class="setting-label">Horas No Lectivas Anual</div>' +
        '<input type="number" class="setting-input" id="editPrepTime" value="' + (profile.prep_time_yearly != null ? profile.prep_time_yearly : DEFAULTS.PREP_TIME_YEARLY) + '">' +
        '<div class="form-hint" style="margin-top:6px">~' + ((profile.prep_time_yearly || DEFAULTS.PREP_TIME_YEARLY) / DEFAULTS.WORKING_WEEKS_PER_YEAR).toFixed(1) + 'h/semana</div>' +
      '</div>' +
    '</div>' +
  '</div>';

  // Holiday allocations
  html += '<div class="settings-section">' +
    '<div class="settings-section-title">🏖️ Asignación de Permisos</div>' +
    '<div class="settings-grid">' +
      '<div class="setting-item">' +
        '<div class="setting-label">Vacaciones (días)</div>' +
        '<input type="number" class="setting-input" id="editAnnualDays" value="' + (profile.annual_days != null ? profile.annual_days : DEFAULTS.ANNUAL_DAYS) + '">' +
      '</div>' +
      carryoverFieldHtml('editTeacher') +
      '<div class="setting-item">' +
        '<div class="setting-label">D.R. Empleado (días)</div>' +
        '<input type="number" class="setting-input" id="editPersonalDays" value="' + (profile.personal_days != null ? profile.personal_days : DEFAULTS.PERSONAL_DAYS) + '">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">D.R. Empresa (días)</div>' +
        '<input type="number" class="setting-input" id="editSchoolDays" value="' + (profile.school_days != null ? profile.school_days : DEFAULTS.SCHOOL_DAYS) + '">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">Visita Médica (horas)</div>' +
        '<input type="number" class="setting-input" id="editMedApptHours" value="' + (profile.med_appt_hours != null ? profile.med_appt_hours : DEFAULTS.MEDICAL_APPT_HOURS) + '">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">Permiso No Retribuido (días/año)</div>' +
        '<input type="number" class="setting-input" id="editUnpaidDays" value="' + (profile.unpaid_days != null ? profile.unpaid_days : 10) + '">' +
      '</div>' +
    '</div>' +
    carryoverHintHtml('editTeacher') +
  '</div>';

  // Save button
  html += '<div class="btn-row">' +
    '<button class="submit-btn" onclick="saveTeacherSettings(\'' + userId + '\')">💾 Guardar Cambios</button>' +
  '</div>';

  // Deactivate button
  html += '<div style="margin-top:20px;padding-top:20px;border-top:2px solid #fee2e2">' +
    '<button class="action-btn" onclick="deactivateProfile(\'' + userId + '\',\'teacher\')" style="width:100%;padding:12px;background:#fff;border:2px solid var(--danger);color:var(--danger);border-radius:10px;font-weight:600;cursor:pointer">🗑️ Desactivar Profesor</button>' +
  '</div>';

  openModal('⚙️ Configuración de Profesor', html);
  renderJornadaSegments('editTeacher');
}

async function saveTeacherSettings(userId) {
  var updates = {
    prep_time_yearly: parseFloat(document.getElementById('editPrepTime').value) || DEFAULTS.PREP_TIME_YEARLY,
    annual_days: parseInt(document.getElementById('editAnnualDays').value) || DEFAULTS.ANNUAL_DAYS,
    personal_days: parseInt(document.getElementById('editPersonalDays').value) || DEFAULTS.PERSONAL_DAYS,
    school_days: parseInt(document.getElementById('editSchoolDays').value) || DEFAULTS.SCHOOL_DAYS,
    med_appt_hours: parseFloat(document.getElementById('editMedApptHours').value) || DEFAULTS.MEDICAL_APPT_HOURS,
    unpaid_days: parseInt(document.getElementById('editUnpaidDays').value) || 10,
    contract_start: document.getElementById('editContractStart').value || null,
    contract_end: document.getElementById('editContractEnd').value || null
  };

  if (updates.contract_start && updates.contract_end && updates.contract_end < updates.contract_start) {
    showToast('La baja no puede ser anterior al alta', 'error');
    return;
  }

  // Días traspasados first (own table); a wrong value or a failed write stops the save here
  var cs = await saveCarryoverIfChanged('editTeacher', userId);
  if (!cs.ok) return;

  // Jornada periods first; expected_yearly_hours = the rate in force today, on every save
  var js = await saveJornadaIfChanged('editTeacher', userId, updates.contract_start, updates.contract_end);
  if (!js.ok) return;
  if (js.rate != null) updates.expected_yearly_hours = js.rate;

  var { error } = await db.from('profiles').update(updates).eq('id', userId);
  if (error) { showToast('Error al guardar: ' + error.message, 'error'); return; }
  showToast('Configuración guardada', 'success');
  closeModal();
  cachedTeachers = null;
  cachedPunches = null;
  cachedJornadaSegments = null;
  await loadTeachersTable();
}

async function deactivateProfile(userId, type) {
  var confirmHtml = '<div style="text-align:center;padding:20px">' +
    '<div style="font-size:48px;margin-bottom:15px">⚠️</div>' +
    '<div style="font-size:18px;font-weight:700;color:var(--danger);margin-bottom:10px">¿Desactivar este perfil?</div>' +
    '<p style="color:var(--gray-500);margin-bottom:20px">El usuario no podrá acceder al sistema. Esta acción se puede revertir.</p>' +
    '<div class="btn-row">' +
      '<button class="submit-btn" style="background:var(--danger)" onclick="confirmDeactivate(\'' + userId + '\',\'' + type + '\')">Sí, Desactivar</button>' +
      '<button class="cancel-btn" onclick="closeModal()">Cancelar</button>' +
    '</div>' +
  '</div>';
  openModal('Confirmar Desactivación', confirmHtml);
}

async function confirmDeactivate(userId, type) {
  var { error } = await db.from('profiles').update({ status: 'Inactive' }).eq('id', userId);
  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('Perfil desactivado', 'success');
  closeModal();
  cachedTeachers = null;
  cachedAdmins = null;
  cachedPunches = null;
  if (type === 'teacher') await loadTeachersTable();
  else await loadAdminWorkersTable();
}

// ========================================
// TASK 7.2: EDIT ADMIN MODAL
// ========================================

async function openEditAdminModal(userId) {
  var { data: profile, error } = await db.from('profiles').select('*').eq('id', userId).single();
  if (error || !profile) { showToast('Error al cargar perfil', 'error'); return; }
  if (!(await loadJornadaEdit('editAdmin', userId, profile))) return;
  if (!(await loadCarryoverEdit('editAdmin', userId))) return;
  var closedYearHint = await closedYearHintHtml();

  var roleBadge = profile.role === 'super_admin' ? '<span class="type-badge super_admin">Super Admin</span>' : '<span class="type-badge admin">Admin</span>';

  var html = '<div style="margin-bottom:20px">' +
    '<div class="teacher-name" style="font-size:20px">' + profile.name + '</div>' +
    '<div class="teacher-email">' + (profile.email || '') + '</div>' +
    roleBadge +
    (profile.status === 'Inactive' ? ' <span class="status-badge inactive">Inactivo</span>' : '') +
  '</div>' + closedYearHint;

  // Jornada: periods list + this year's total + add/edit form (expected_yearly_hours = rate in force today)
  html += jornadaSectionHtml('editAdmin');

  // Contract period (optional) — prorates expected hours for partial-year staff
  html += '<div class="settings-section">' +
    '<div class="settings-section-title">📅 Periodo de Contrato (opcional)</div>' +
    '<div class="settings-grid">' +
      '<div class="setting-item">' +
        '<div class="setting-label">Alta (primer día)</div>' +
        '<input type="date" class="setting-input" id="editAdminContractStart" value="' + (profile.contract_start || '') + '" onchange="prorateAllocationFields(\'editAdmin\')">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">Baja (último día)</div>' +
        '<input type="date" class="setting-input" id="editAdminContractEnd" value="' + (profile.contract_end || '') + '" onchange="prorateAllocationFields(\'editAdmin\')">' +
      '</div>' +
    '</div>' +
    '<div class="form-hint" style="margin-top:8px">Vacío = todo el año. Al cambiar las fechas se recalculan los días de permiso según el periodo trabajado (redondeado a días enteros); luego puedes ajustarlos a mano.</div>' +
    '<div class="form-hint" id="editAdminProrateNote" style="margin-top:4px;font-weight:600;color:#b45309"></div>' +
  '</div>';

  // Holiday allocations (no prep time)
  html += '<div class="settings-section">' +
    '<div class="settings-section-title">🏖️ Asignación de Permisos</div>' +
    '<div class="settings-grid">' +
      '<div class="setting-item">' +
        '<div class="setting-label">Vacaciones (días)</div>' +
        '<input type="number" class="setting-input" id="editAdminAnnualDays" value="' + (profile.annual_days != null ? profile.annual_days : ADMIN_DEFAULTS.ANNUAL_DAYS) + '">' +
      '</div>' +
      carryoverFieldHtml('editAdmin') +
      '<div class="setting-item">' +
        '<div class="setting-label">D.R. Empleado (días)</div>' +
        '<input type="number" class="setting-input" id="editAdminPersonalDays" value="' + (profile.personal_days != null ? profile.personal_days : ADMIN_DEFAULTS.PERSONAL_DAYS) + '">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">D.R. Empresa (días)</div>' +
        '<input type="number" class="setting-input" id="editAdminSchoolDays" value="' + (profile.school_days != null ? profile.school_days : ADMIN_DEFAULTS.SCHOOL_DAYS) + '">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">Visita Médica (horas)</div>' +
        '<input type="number" class="setting-input" id="editAdminMedApptHours" value="' + (profile.med_appt_hours != null ? profile.med_appt_hours : ADMIN_DEFAULTS.MEDICAL_APPT_HOURS) + '">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">Permiso No Retribuido (días/año)</div>' +
        '<input type="number" class="setting-input" id="editAdminUnpaidDays" value="' + (profile.unpaid_days != null ? profile.unpaid_days : 10) + '">' +
      '</div>' +
    '</div>' +
    carryoverHintHtml('editAdmin') +
  '</div>';

  // Save button
  html += '<div class="btn-row">' +
    '<button class="submit-btn" onclick="saveAdminSettings(\'' + userId + '\')">💾 Guardar Cambios</button>' +
  '</div>';

  // Deactivate button
  html += '<div style="margin-top:20px;padding-top:20px;border-top:2px solid #fee2e2">' +
    '<button class="action-btn" onclick="deactivateProfile(\'' + userId + '\',\'admin\')" style="width:100%;padding:12px;background:#fff;border:2px solid var(--danger);color:var(--danger);border-radius:10px;font-weight:600;cursor:pointer">🗑️ Desactivar Admin</button>' +
  '</div>';

  openModal('⚙️ Configuración de Admin', html);
  renderJornadaSegments('editAdmin');
}

async function saveAdminSettings(userId) {
  var updates = {
    annual_days: parseInt(document.getElementById('editAdminAnnualDays').value) || ADMIN_DEFAULTS.ANNUAL_DAYS,
    personal_days: parseInt(document.getElementById('editAdminPersonalDays').value) || ADMIN_DEFAULTS.PERSONAL_DAYS,
    school_days: parseInt(document.getElementById('editAdminSchoolDays').value) || ADMIN_DEFAULTS.SCHOOL_DAYS,
    med_appt_hours: parseFloat(document.getElementById('editAdminMedApptHours').value) || ADMIN_DEFAULTS.MEDICAL_APPT_HOURS,
    unpaid_days: parseInt(document.getElementById('editAdminUnpaidDays').value) || 10,
    contract_start: document.getElementById('editAdminContractStart').value || null,
    contract_end: document.getElementById('editAdminContractEnd').value || null
  };

  if (updates.contract_start && updates.contract_end && updates.contract_end < updates.contract_start) {
    showToast('La baja no puede ser anterior al alta', 'error');
    return;
  }

  // Días traspasados first (own table); a wrong value or a failed write stops the save here
  var cs = await saveCarryoverIfChanged('editAdmin', userId);
  if (!cs.ok) return;

  // Jornada periods first; expected_yearly_hours = the rate in force today, on every save
  var js = await saveJornadaIfChanged('editAdmin', userId, updates.contract_start, updates.contract_end);
  if (!js.ok) return;
  if (js.rate != null) updates.expected_yearly_hours = js.rate;

  var { error } = await db.from('profiles').update(updates).eq('id', userId);
  if (error) { showToast('Error al guardar: ' + error.message, 'error'); return; }
  showToast('Configuración guardada', 'success');
  closeModal();
  cachedAdmins = null;
  cachedPunches = null;
  cachedJornadaSegments = null;
  await loadAdminWorkersTable();
}


// ========================================
// TASK 8.1: ADD TEACHER MODAL
// ========================================

function openAddTeacherModal() {
  var html = '<div class="form-group">' +
    '<label class="form-label">Nombre *</label>' +
    '<input type="text" class="form-input" id="addTeacherName" placeholder="Nombre completo" oninput="this.value=this.value.toUpperCase()">' +
  '</div>' +
  '<div class="form-group">' +
    '<label class="form-label">Correo Electrónico</label>' +
    '<input type="email" class="form-input" id="addTeacherEmail" placeholder="email@ejemplo.com">' +
  '</div>' +
  '<div class="settings-section">' +
    '<div class="settings-section-title">📊 Configuración</div>' +
    '<div class="settings-grid">' +
      '<div class="setting-item highlight">' +
        '<div class="setting-label">Horas Anuales Esperadas</div>' +
        '<input type="number" class="setting-input" id="addTeacherExpected" value="' + DEFAULTS.FULLTIME_YEARLY_HOURS + '" oninput="syncPctFromHours(\'addTeacher\')">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">% de jornada completa</div>' +
        '<input type="number" step="0.1" class="setting-input" id="addTeacherHoursPct" value="100" oninput="syncHoursFromPct(\'addTeacher\')">' +
        '<div class="form-hint" style="margin-top:6px">100% = ' + DEFAULTS.FULLTIME_YEARLY_HOURS + 'h/año</div>' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">Horas No Lectivas Anual</div>' +
        '<input type="number" class="setting-input" id="addTeacherPrep" value="' + DEFAULTS.PREP_TIME_YEARLY + '">' +
      '</div>' +
    '</div>' +
  '</div>' +
  '<div class="settings-section">' +
    '<div class="settings-section-title">🏖️ Asignación de Permisos</div>' +
    '<div class="settings-grid">' +
      '<div class="setting-item">' +
        '<div class="setting-label">Vacaciones (días)</div>' +
        '<input type="number" class="setting-input" id="addTeacherAnnual" value="' + DEFAULTS.ANNUAL_DAYS + '">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">D.R. Empleado (días)</div>' +
        '<input type="number" class="setting-input" id="addTeacherPersonal" value="' + DEFAULTS.PERSONAL_DAYS + '">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">D.R. Empresa (días)</div>' +
        '<input type="number" class="setting-input" id="addTeacherSchool" value="' + DEFAULTS.SCHOOL_DAYS + '">' +
      '</div>' +
    '</div>' +
  '</div>' +
  '<div class="settings-section">' +
    '<div class="settings-section-title">📅 Periodo de Contrato (opcional)</div>' +
    '<div class="settings-grid">' +
      '<div class="setting-item">' +
        '<div class="setting-label">Alta (primer día)</div>' +
        '<input type="date" class="setting-input" id="addTeacherContractStart" onchange="prorateAllocationFields(\'addTeacher\')">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">Baja (último día)</div>' +
        '<input type="date" class="setting-input" id="addTeacherContractEnd" onchange="prorateAllocationFields(\'addTeacher\')">' +
      '</div>' +
    '</div>' +
    '<div class="form-hint" style="margin-top:8px">Vacío = todo el año. Al cambiar las fechas se recalculan los días de permiso y las horas no lectivas según el periodo trabajado (redondeado a días enteros); luego puedes ajustarlos a mano.</div>' +
    '<div class="form-hint" id="addTeacherProrateNote" style="margin-top:4px;font-weight:600;color:#b45309"></div>' +
  '</div>' +
  '<div class="btn-row">' +
    '<button class="submit-btn" onclick="saveNewTeacher()">➕ Añadir Profesor</button>' +
    '<button class="cancel-btn" onclick="closeModal()">Cancelar</button>' +
  '</div>';

  openModal('➕ Añadir Profesor', html);
}

async function saveNewTeacher() {
  var name = (document.getElementById('addTeacherName').value || '').trim();
  if (!name) { showToast('El nombre es obligatorio', 'error'); return; }

  var email = (document.getElementById('addTeacherEmail').value || '').trim().toLowerCase();

  // We need a user ID. For profiles without auth, generate a UUID
  var newId = crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });

  var { error } = await db.from('profiles').insert({
    id: newId,
    name: name,
    email: email || name.toLowerCase().replace(/\s+/g, '.') + '@worldclassbcn.com',
    role: 'teacher',
    status: 'Active',
    expected_yearly_hours: parseInt(document.getElementById('addTeacherExpected').value) || 1230,
    prep_time_yearly: parseFloat(document.getElementById('addTeacherPrep').value) || 70,
    annual_days: parseInt(document.getElementById('addTeacherAnnual').value) || 31,
    personal_days: parseInt(document.getElementById('addTeacherPersonal').value) || 3,
    school_days: parseInt(document.getElementById('addTeacherSchool').value) || 4,
    contract_start: document.getElementById('addTeacherContractStart').value || null,
    contract_end: document.getElementById('addTeacherContractEnd').value || null
  });

  if (error) { showToast('Error al añadir: ' + error.message, 'error'); return; }
  showToast('Profesor añadido correctamente', 'success');
  closeModal();
  cachedTeachers = null;
  cachedPunches = null;
  await loadTeachersTable();
  await loadStatsGrid();
}

// ========================================
// TASK 8.2: ADD ADMIN MODAL
// ========================================

function openAddAdminModal() {
  var html = '<div class="form-group">' +
    '<label class="form-label">Nombre *</label>' +
    '<input type="text" class="form-input" id="addAdminName" placeholder="Nombre completo" oninput="this.value=this.value.toUpperCase()">' +
  '</div>' +
  '<div class="form-group">' +
    '<label class="form-label">Correo Electrónico *</label>' +
    '<input type="email" class="form-input" id="addAdminEmail" placeholder="email@ejemplo.com">' +
  '</div>' +
  '<div class="settings-section">' +
    '<div class="settings-section-title">📊 Configuración</div>' +
    '<div class="settings-grid">' +
      '<div class="setting-item highlight">' +
        '<div class="setting-label">Horas Anuales Esperadas</div>' +
        '<input type="number" class="setting-input" id="addAdminExpected" value="1500" oninput="syncPctFromHours(\'addAdmin\')">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">% de jornada completa</div>' +
        '<input type="number" step="0.1" class="setting-input" id="addAdminHoursPct" value="' + (Math.round(1500 / ADMIN_DEFAULTS.FULLTIME_YEARLY_HOURS * 1000) / 10) + '" oninput="syncHoursFromPct(\'addAdmin\')">' +
        '<div class="form-hint" style="margin-top:6px">100% = ' + ADMIN_DEFAULTS.FULLTIME_YEARLY_HOURS + 'h/año</div>' +
      '</div>' +
    '</div>' +
  '</div>' +
  '<div class="settings-section">' +
    '<div class="settings-section-title">🏖️ Asignación de Permisos</div>' +
    '<div class="settings-grid">' +
      '<div class="setting-item">' +
        '<div class="setting-label">Vacaciones (días)</div>' +
        '<input type="number" class="setting-input" id="addAdminAnnual" value="' + ADMIN_DEFAULTS.ANNUAL_DAYS + '">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">D.R. Empleado (días)</div>' +
        '<input type="number" class="setting-input" id="addAdminPersonal" value="' + ADMIN_DEFAULTS.PERSONAL_DAYS + '">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">D.R. Empresa (días)</div>' +
        '<input type="number" class="setting-input" id="addAdminSchool" value="' + ADMIN_DEFAULTS.SCHOOL_DAYS + '">' +
      '</div>' +
    '</div>' +
  '</div>' +
  '<div class="settings-section">' +
    '<div class="settings-section-title">📅 Periodo de Contrato (opcional)</div>' +
    '<div class="settings-grid">' +
      '<div class="setting-item">' +
        '<div class="setting-label">Alta (primer día)</div>' +
        '<input type="date" class="setting-input" id="addAdminContractStart" onchange="prorateAllocationFields(\'addAdmin\')">' +
      '</div>' +
      '<div class="setting-item">' +
        '<div class="setting-label">Baja (último día)</div>' +
        '<input type="date" class="setting-input" id="addAdminContractEnd" onchange="prorateAllocationFields(\'addAdmin\')">' +
      '</div>' +
    '</div>' +
    '<div class="form-hint" style="margin-top:8px">Vacío = todo el año. Al cambiar las fechas se recalculan los días de permiso según el periodo trabajado (redondeado a días enteros); luego puedes ajustarlos a mano.</div>' +
    '<div class="form-hint" id="addAdminProrateNote" style="margin-top:4px;font-weight:600;color:#b45309"></div>' +
  '</div>' +
  '<div class="btn-row">' +
    '<button class="submit-btn" onclick="saveNewAdmin()">➕ Añadir Admin</button>' +
    '<button class="cancel-btn" onclick="closeModal()">Cancelar</button>' +
  '</div>';

  openModal('➕ Añadir Admin', html);
}

async function saveNewAdmin() {
  var name = (document.getElementById('addAdminName').value || '').trim();
  var email = (document.getElementById('addAdminEmail').value || '').trim().toLowerCase();
  if (!name) { showToast('El nombre es obligatorio', 'error'); return; }
  if (!email) { showToast('El correo es obligatorio', 'error'); return; }

  var newId = crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });

  var { error } = await db.from('profiles').insert({
    id: newId,
    name: name,
    email: email,
    role: 'admin',
    status: 'Active',
    expected_yearly_hours: parseInt(document.getElementById('addAdminExpected').value) || 1500,
    prep_time_yearly: 0,
    annual_days: parseInt(document.getElementById('addAdminAnnual').value) || 31,
    personal_days: parseInt(document.getElementById('addAdminPersonal').value) || 3,
    school_days: parseInt(document.getElementById('addAdminSchool').value) || 4,
    contract_start: document.getElementById('addAdminContractStart').value || null,
    contract_end: document.getElementById('addAdminContractEnd').value || null
  });

  if (error) { showToast('Error al añadir: ' + error.message, 'error'); return; }
  showToast('Admin añadido correctamente', 'success');
  closeModal();
  cachedAdmins = null;
  cachedPunches = null;
  await loadAdminWorkersTable();
  await loadStatsGrid();
}


// ========================================
// TASK 9.1: PAID HOURS TAB
// ========================================

var cachedPaidHoursList = null;

async function loadPaidHoursTab() {
  // Populate teacher selector
  var select = document.getElementById('paidHoursTeacher');
  if (select && select.options.length <= 1) {
    var { data: profiles } = await db.from('profiles').select('id, name, role').eq('status', 'Active').order('name');
    profiles = profiles || [];
    var opts = '<option value="">Seleccionar profesor...</option>';
    profiles.forEach(function(p) {
      opts += '<option value="' + p.id + '">' + p.name + (p.role !== 'teacher' ? ' (Admin)' : '') + '</option>';
    });
    select.innerHTML = opts;
  }

  // Set default date
  var dateInput = document.getElementById('paidHoursDate');
  if (dateInput && !dateInput.value) {
    dateInput.value = formatDate(new Date());
  }

  // Populate month filter
  var monthFilter = document.getElementById('paidHoursMonthFilter');
  if (monthFilter && monthFilter.options.length <= 1) {
    var now = new Date();
    var monthNames = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
      'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
    var opts2 = '<option value="">Todos los meses</option>';
    for (var i = 0; i < 12; i++) {
      var d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      var val = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
      opts2 += '<option value="' + val + '">' + monthNames[d.getMonth()] + ' ' + d.getFullYear() + '</option>';
    }
    monthFilter.innerHTML = opts2;
  }

  await loadPaidHoursList();
}

async function loadPaidHoursList() {
  var container = document.getElementById('paidHoursList');
  if (!container) return;

  var { data } = await db.from('paid_hours').select('*, profiles!paid_hours_user_id_fkey(name, email)')
    .order('date', { ascending: false });
  cachedPaidHoursList = data || [];

  renderPaidHoursList(cachedPaidHoursList);
}

function renderPaidHoursList(items) {
  var container = document.getElementById('paidHoursList');
  if (!container) return;

  if (!items || !items.length) {
    container.innerHTML = '<div class="empty-state" style="padding:30px"><div class="empty-state-icon">💰</div><div class="empty-state-text">No hay horas pagadas registradas</div></div>';
    return;
  }

  var html = '';
  items.forEach(function(ph) {
    var teacherName = ph.profiles ? ph.profiles.name : 'Desconocido';
    var dateDisplay = new Date(ph.date + 'T12:00:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });

    html += '<div class="paid-hours-item" id="paid-' + ph.id + '">' +
      '<div class="paid-info">' +
        '<div class="paid-teacher">' + teacherName + '</div>' +
        '<div class="paid-details">' + dateDisplay + (ph.notes ? ' · ' + ph.notes : '') + '</div>' +
      '</div>' +
      '<div class="paid-hours-value">' + parseFloat(ph.hours).toFixed(1) + 'h</div>' +
      '<div class="paid-actions">' +
        '<button class="holiday-action-btn edit" onclick="editPaidHours(\'' + ph.id + '\')">✏️</button>' +
        '<button class="holiday-action-btn delete" onclick="deletePaidHours(\'' + ph.id + '\')">🗑️</button>' +
      '</div>' +
    '</div>';
  });

  container.innerHTML = html;
}

async function submitPaidHours() {
  var userId = document.getElementById('paidHoursTeacher').value;
  var hours = parseFloat(document.getElementById('paidHoursAmount').value);
  var date = document.getElementById('paidHoursDate').value;
  var notes = (document.getElementById('paidHoursNotes').value || '').trim();

  if (!userId) { showToast('Selecciona un profesor', 'error'); return; }
  if (!hours || hours <= 0) { showToast('Introduce horas válidas', 'error'); return; }
  if (!date) { showToast('Selecciona una fecha', 'error'); return; }

  var { error } = await db.from('paid_hours').insert({
    user_id: userId,
    hours: hours,
    date: date,
    notes: notes || null,
    created_by: adminProfile.id
  });

  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('Horas pagadas registradas', 'success');

  // Reset form
  document.getElementById('paidHoursAmount').value = '';
  document.getElementById('paidHoursNotes').value = '';

  cachedPaidHours = null;
  await loadPaidHoursList();
}

async function editPaidHours(id) {
  var item = cachedPaidHoursList ? cachedPaidHoursList.find(function(ph) { return ph.id === id; }) : null;
  if (!item) return;

  var teacherName = item.profiles ? item.profiles.name : 'Desconocido';

  var html = '<div class="form-group">' +
    '<label class="form-label">Profesor</label>' +
    '<input type="text" class="form-input" value="' + teacherName + '" disabled>' +
  '</div>' +
  '<div class="form-group">' +
    '<label class="form-label">Horas</label>' +
    '<input type="number" class="form-input large" id="editPaidHoursAmount" value="' + item.hours + '" min="0.5" step="0.5">' +
  '</div>' +
  '<div class="form-group">' +
    '<label class="form-label">Fecha</label>' +
    '<input type="date" class="form-input" id="editPaidHoursDate" value="' + item.date + '">' +
  '</div>' +
  '<div class="form-group">' +
    '<label class="form-label">Notas</label>' +
    '<input type="text" class="form-input" id="editPaidHoursNotes" value="' + (item.notes || '') + '">' +
  '</div>' +
  '<div class="btn-row">' +
    '<button class="submit-btn" onclick="saveEditPaidHours(\'' + id + '\')">💾 Guardar</button>' +
    '<button class="cancel-btn" onclick="closeModal()">Cancelar</button>' +
  '</div>';

  openModal('✏️ Editar Horas Pagadas', html);
}

async function saveEditPaidHours(id) {
  var hours = parseFloat(document.getElementById('editPaidHoursAmount').value);
  var date = document.getElementById('editPaidHoursDate').value;
  var notes = (document.getElementById('editPaidHoursNotes').value || '').trim();

  if (!hours || hours <= 0) { showToast('Introduce horas válidas', 'error'); return; }
  if (!date) { showToast('Selecciona una fecha', 'error'); return; }

  var { error } = await db.from('paid_hours').update({ hours: hours, date: date, notes: notes || null }).eq('id', id);
  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('Horas actualizadas', 'success');
  closeModal();
  cachedPaidHours = null;
  await loadPaidHoursList();
}

async function deletePaidHours(id) {
  var html = '<div style="text-align:center;padding:20px">' +
    '<div style="font-size:48px;margin-bottom:15px">⚠️</div>' +
    '<div style="font-size:18px;font-weight:700;color:var(--danger);margin-bottom:10px">¿Eliminar horas pagadas?</div>' +
    '<p style="color:var(--gray-500);margin-bottom:20px">Esta acción no se puede deshacer.</p>' +
    '<div class="btn-row">' +
      '<button class="submit-btn" style="background:var(--danger)" onclick="confirmDeletePaidHours(\'' + id + '\')">Sí, Eliminar</button>' +
      '<button class="cancel-btn" onclick="closeModal()">Cancelar</button>' +
    '</div>' +
  '</div>';
  openModal('Confirmar Eliminación', html);
}

async function confirmDeletePaidHours(id) {
  var { error } = await db.from('paid_hours').delete().eq('id', id);
  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('Horas eliminadas', 'success');
  closeModal();
  cachedPaidHours = null;
  await loadPaidHoursList();
}

function filterPaidHours() {
  if (!cachedPaidHoursList) return;
  var search = (document.getElementById('paidHoursSearch').value || '').toLowerCase();
  var monthVal = document.getElementById('paidHoursMonthFilter').value;

  var filtered = cachedPaidHoursList.filter(function(ph) {
    var name = ph.profiles ? ph.profiles.name.toLowerCase() : '';
    var email = ph.profiles ? (ph.profiles.email || '').toLowerCase() : '';
    var notes = (ph.notes || '').toLowerCase();
    var matchSearch = !search || name.includes(search) || email.includes(search) || notes.includes(search);
    var matchMonth = !monthVal || ph.date.startsWith(monthVal);
    return matchSearch && matchMonth;
  });

  renderPaidHoursList(filtered);
}


// ========================================
// TASK 10.1: FREEZE TAB
// ========================================

async function loadFreezeTab() {
  var { data: config } = await db.from('app_config').select('*').eq('key', 'FreezeDate').single();
  var freezeDate = config && config.value ? config.value : '';

  var freezeCard = document.getElementById('freezeCard');
  var freezeIcon = document.getElementById('freezeIcon');
  var freezeTitle = document.getElementById('freezeTitle');
  var freezeStatusValue = document.getElementById('freezeStatusValue');
  var freezeActions = document.getElementById('freezeActions');

  if (!freezeCard || !freezeActions) return;

  if (freezeDate) {
    freezeCard.classList.add('active');
    freezeIcon.textContent = '🔒';
    freezeTitle.textContent = 'Fichajes Congelados';
    freezeStatusValue.textContent = 'Congelado hasta: ' + new Date(freezeDate + 'T12:00:00').toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    freezeStatusValue.classList.add('frozen');
  } else {
    freezeCard.classList.remove('active');
    freezeIcon.textContent = '🔓';
    freezeTitle.textContent = 'Sin Congelación';
    freezeStatusValue.textContent = 'Los profesores pueden editar todos sus fichajes';
    freezeStatusValue.classList.remove('frozen');
  }

  var yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  var maxDate = formatDate(yesterday);

  freezeActions.innerHTML =
    '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' +
      '<input type="date" id="freezeDatePicker" class="form-input" value="' + freezeDate + '" max="' + maxDate + '" style="flex:1;min-width:180px;padding:10px;font-size:14px">' +
      '<button class="freeze-btn freeze" onclick="applyFreezeDate()" style="min-width:140px">🔒 Aplicar</button>' +
      (freezeDate ? '<button class="freeze-btn unfreeze" onclick="clearFreezeDate()" style="min-width:140px">🔓 Descongelar</button>' : '') +
    '</div>';
}

async function applyFreezeDate() {
  var dateVal = document.getElementById('freezeDatePicker').value;
  if (!dateVal) { showToast('Selecciona una fecha', 'error'); return; }

  var { error } = await db.from('app_config').upsert({ key: 'FreezeDate', value: dateVal, description: 'Last frozen date (inclusive)' });
  if (error) { showToast('Error: ' + error.message, 'error'); return; }

  var dateDisplay = new Date(dateVal + 'T12:00:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'long' });
  showToast('Fichajes congelados hasta ' + dateDisplay, 'success');
  await loadFreezeTab();
}

async function clearFreezeDate() {
  var { error } = await db.from('app_config').upsert({ key: 'FreezeDate', value: '', description: 'Last frozen date (inclusive)' });
  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('Fichajes descongelados', 'success');
  await loadFreezeTab();
}


// ========================================
// TASK 11.1: VACACIONES STATS (loadHolidayData)
// ========================================

// Year shown in Vacaciones: the three usage cards and the Resumen. null = the current year
// (so a page left open over midnight on 31 December follows the new year).
var leaveYear = null;

function currentLeaveYear() {
  return leaveYear || new Date().getFullYear();
}

// Year <select> of the Resumen card.
function changeLeaveYear(value) {
  var y = parseInt(value, 10);
  leaveYear = (y && y !== new Date().getFullYear()) ? y : null;
  loadHolidayData();
  loadHolidayOverview();
}

async function loadHolidayData() {
  try {
    var ly = currentLeaveYear();

    // Load all holiday requests
    var { data: allRequests } = await db.from('holiday_requests').select('*');
    allRequests = allRequests || [];

    // People of the leave year, with that year's allocations
    var profiles = (await getProfilesForYear(ly)).all;
    // Días traspasados into the leave year (part of the available Vacaciones)
    var carryMap = await getCarryoverForYear(ly);

    // Pending count
    var pendingCount = allRequests.filter(function(r) { return r.status === 'Pending'; }).length;
    document.getElementById('statPendingRequests').textContent = pendingCount;

    // Update pending badges
    var pendingBadge = document.getElementById('pendingBadge');
    if (pendingBadge) {
      pendingBadge.textContent = pendingCount;
      pendingBadge.style.display = pendingCount > 0 ? 'inline' : 'none';
    }
    var solicitudesBadge = document.getElementById('solicitudesBadge');
    if (solicitudesBadge) {
      solicitudesBadge.textContent = pendingCount;
      solicitudesBadge.style.display = pendingCount > 0 ? 'inline' : 'none';
    }
    var pendientesBadge = document.getElementById('pendientesBadge');
    if (pendientesBadge) {
      pendientesBadge.textContent = pendingCount;
      pendientesBadge.style.display = pendingCount > 0 ? 'inline' : 'none';
    }

    // Approved requests of the leave year (a request counts in the year of its start_date)
    var approved = allRequests.filter(function(r) { return r.status === 'Approved' && yearOfDate(r.start_date) === ly; });

    // Annual usage — teachers only (matches old app)
    var teacherProfiles = profiles.filter(function(p) { return p.role === 'teacher'; });
    var totalAnnualDays = teacherProfiles.reduce(function(s, p) { return s + (p.annual_days || DEFAULTS.ANNUAL_DAYS) + (carryMap[p.id] || 0); }, 0);
    var usedAnnualDays = approved.filter(function(r) { return r.type === 'Annual'; }).reduce(function(s, r) { return s + (parseFloat(r.days) || 0); }, 0);
    var annualPercent = totalAnnualDays > 0 ? Math.round((usedAnnualDays / totalAnnualDays) * 100) : 0;
    document.getElementById('statAnnualUsage').textContent = annualPercent + '%';
    document.getElementById('statAnnualDays').textContent = usedAnnualDays + ' de ' + totalAnnualDays + ' días';
    var annualBar = document.getElementById('statAnnualBar');
    if (annualBar) annualBar.style.width = Math.min(annualPercent, 100) + '%';

    // Personal usage — teachers only
    var totalPersonalDays = teacherProfiles.reduce(function(s, p) { return s + (p.personal_days || DEFAULTS.PERSONAL_DAYS); }, 0);
    var usedPersonalDays = approved.filter(function(r) { return r.type === 'Personal'; }).reduce(function(s, r) { return s + (parseFloat(r.days) || 0); }, 0);
    var personalPercent = totalPersonalDays > 0 ? Math.round((usedPersonalDays / totalPersonalDays) * 100) : 0;
    document.getElementById('statPersonalUsage').textContent = personalPercent + '%';
    document.getElementById('statPersonalDays').textContent = usedPersonalDays + ' de ' + totalPersonalDays + ' días';
    var personalBar = document.getElementById('statPersonalBar');
    if (personalBar) personalBar.style.width = Math.min(personalPercent, 100) + '%';

    // School usage — teachers only
    var totalSchoolDays = teacherProfiles.reduce(function(s, p) { return s + (p.school_days || DEFAULTS.SCHOOL_DAYS); }, 0);
    var usedSchoolDays = approved.filter(function(r) { return r.type === 'School'; }).reduce(function(s, r) { return s + (parseFloat(r.days) || 0); }, 0);
    var schoolPercent = totalSchoolDays > 0 ? Math.round((usedSchoolDays / totalSchoolDays) * 100) : 0;
    document.getElementById('statSchoolUsage').textContent = schoolPercent + '%';
    document.getElementById('statSchoolDays').textContent = usedSchoolDays + ' de ' + totalSchoolDays + ' días';
    var schoolBar = document.getElementById('statSchoolBar');
    if (schoolBar) schoolBar.style.width = Math.min(schoolPercent, 100) + '%';

    // Load pending requests by default
    await loadPendingRequests();

  } catch (err) {
    console.error('Error loading holiday data:', err);
  }
}

// ========================================
// TASK 11.2: PENDING REQUESTS
// ========================================

async function loadPendingRequests() {
  var tbody = document.getElementById('pendingRequestsTable');
  if (!tbody) return;

  try {
    var { data } = await db.from('holiday_requests')
      .select('*, profiles!holiday_requests_user_id_fkey(name, email)')
      .eq('status', 'Pending')
      .order('created_at', { ascending: false });
    data = data || [];

    var countLabel = document.getElementById('pendingCountLabel');
    if (countLabel) countLabel.textContent = data.length + ' solicitudes';

    if (!data.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty-state" style="padding:40px">' +
        '<div class="empty-state-icon">✅</div>' +
        '<div class="empty-state-text">No hay solicitudes pendientes</div>' +
        '<p style="color:var(--gray-400);margin-top:8px">¡Todo al día!</p>' +
      '</td></tr>';
      return;
    }

    var rows = data.map(function(r) {
      var name = r.profiles ? r.profiles.name : 'Desconocido';
      var email = r.profiles ? r.profiles.email : '';
      var typeInfo = HOLIDAY_TYPES[r.type] || { emoji: '📋', shortName: r.type, color: 'permiso' };
      var startDisplay = new Date(r.start_date + 'T12:00:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
      var endDisplay = new Date(r.end_date + 'T12:00:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
      var dateRange = startDisplay + (r.start_date !== r.end_date ? ' hasta ' + endDisplay : '');
      var requestDate = new Date(r.created_at).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' });
      var amount = typeInfo.isHoursBased ? (r.days + 'h') : (r.days + ' día' + (r.days == 1 ? '' : 's'));

      return '<tr>' +
        '<td><div class="teacher-name">' + name + '</div><div class="teacher-email">' + email + '</div></td>' +
        '<td><span class="type-badge ' + typeInfo.color + '">' + typeInfo.emoji + ' ' + typeInfo.shortName + '</span></td>' +
        '<td>' + dateRange + '</td>' +
        '<td>' + amount + '</td>' +
        '<td>' + (r.reason || '-') + '</td>' +
        '<td>' + requestDate + '</td>' +
        '<td>' +
          '<button class="action-btn-small approve" onclick="approveRequest(\'' + r.id + '\')">✓ Aprobar</button>' +
          '<button class="action-btn-small reject" onclick="rejectRequest(\'' + r.id + '\')">✕ Rechazar</button>' +
        '</td>' +
      '</tr>';
    });

    tbody.innerHTML = rows.join('');

  } catch (err) {
    console.error('Error loading pending requests:', err);
    tbody.innerHTML = '<tr><td colspan="7" class="empty-state">Error al cargar solicitudes</td></tr>';
  }
}

// Allocation-limited leave types: which profiles column holds the cap, and the label shown.
// The limits are per year: a request counts in the year of its start_date (same rule as the DB
// trigger enforce_leave_allocation).
var ALLOCATION_LIMITS = {
  Annual:   { col: 'annual_days',   def: 31, label: 'Vacaciones' },
  Personal: { col: 'personal_days', def: 3,  label: 'D.R. Empleado' },
  School:   { col: 'school_days',   def: 4,  label: 'D.R. Empresa' }
};

async function approveRequest(id) {
  // For allocation-limited types (Annual/Personal/School), block approval that would exceed the
  // person's allocation. The DB trigger enforce_leave_allocation is the real boundary; this gives
  // a clear message first.
  var { data: req } = await db.from('holiday_requests').select('user_id, type, days, start_date').eq('id', id).single();
  var lim = req && ALLOCATION_LIMITS[req.type];
  if (lim) {
    // The request counts in the year of its start_date: that year's allocation and used days.
    var reqYear = yearOfDate(req.start_date);
    var yearRow;
    try {
      yearRow = (await getYearSettings(reqYear))[req.user_id];
    } catch (err) {
      showToast('Error al cargar los ajustes de ' + reqYear, 'error');
      return;
    }
    var { data: prof } = await db.from('profiles').select('name, ' + lim.col).eq('id', req.user_id).single();
    var allocated = (yearRow && yearRow[lim.col] != null) ? yearRow[lim.col]
      : ((prof && prof[lim.col] != null) ? prof[lim.col] : lim.def);
    // Vacaciones: plus the días traspasados into that year (same rule as the DB trigger)
    var carry = 0;
    if (req.type === 'Annual') {
      try {
        carry = (await getCarryoverForYear(reqYear))[req.user_id] || 0;
      } catch (err) {
        showToast('Error al cargar los días traspasados de ' + reqYear, 'error');
        return;
      }
    }
    var limit = allocated + carry;
    var { data: approved } = await db.from('holiday_requests')
      .select('days, start_date').eq('user_id', req.user_id).eq('type', req.type).eq('status', 'Approved').neq('id', id)
      .gte('start_date', reqYear + '-01-01').lte('start_date', reqYear + '-12-31');
    var used = (approved || []).reduce(function(s, r) { return s + (parseFloat(r.days) || 0); }, 0);
    var who = (prof && prof.name) ? prof.name : 'Este empleado';
    if (used + (parseFloat(req.days) || 0) > limit) {
      if (carry > 0) {
        showToast('No se puede aprobar: ' + who + ' llegaría a ' + (used + (parseFloat(req.days) || 0)) + '/' + limit + ' días de ' + lim.label +
          ' (límite ' + limit + ': ' + allocated + ' + ' + carry + ' traspasados de ' + (reqYear - 1) + ') en ' + reqYear + '.', 'error');
      } else {
        showToast('No se puede aprobar: ' + who + ' llegaría a ' + (used + (parseFloat(req.days) || 0)) + '/' + allocated + ' días de ' + lim.label + ' (límite ' + allocated + ') en ' + reqYear + '.', 'error');
      }
      return;
    }
  }

  var { error } = await db.from('holiday_requests').update({
    status: 'Approved',
    processed_by: adminProfile.id,
    processed_at: new Date().toISOString()
  }).eq('id', id);

  if (error) {
    if ((error.message || '').indexOf('LIMITE_PERMISO') !== -1 || (error.message || '').indexOf('LIMITE_DR_EMPRESA') !== -1) {
      showToast('No se puede aprobar: superaría el límite de días de permiso del empleado.', 'error');
    } else {
      showToast('Error: ' + error.message, 'error');
    }
    return;
  }
  showToast('Solicitud aprobada', 'success');
  await loadPendingRequests();
  await loadHolidayData();
}

async function rejectRequest(id) {
  var { error } = await db.from('holiday_requests').update({
    status: 'Rejected',
    processed_by: adminProfile.id,
    processed_at: new Date().toISOString()
  }).eq('id', id);

  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('Solicitud rechazada', 'success');
  await loadPendingRequests();
  await loadHolidayData();
}


// ========================================
// TASK 11.3: APPROVED REQUESTS
// ========================================

var cachedApprovedRequests = null;

async function loadApprovedRequests() {
  var tbody = document.getElementById('approvedRequestsTable');
  if (!tbody) return;

  try {
    var { data } = await db.from('holiday_requests')
      .select('*, profiles!holiday_requests_user_id_fkey(name, email)')
      .eq('status', 'Approved')
      .order('start_date', { ascending: false });
    cachedApprovedRequests = data || [];

    renderApprovedRequests(cachedApprovedRequests);

  } catch (err) {
    console.error('Error loading approved requests:', err);
    tbody.innerHTML = '<tr><td colspan="7" class="empty-state">Error al cargar</td></tr>';
  }
}

function renderApprovedRequests(items) {
  var tbody = document.getElementById('approvedRequestsTable');
  if (!tbody) return;

  if (!items || !items.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-state" style="padding:40px">' +
      '<div class="empty-state-icon">📋</div><div class="empty-state-text">No hay solicitudes aprobadas</div></td></tr>';
    return;
  }

  var rows = items.map(function(r) {
    var name = r.profiles ? r.profiles.name : 'Desconocido';
    var email = r.profiles ? r.profiles.email : '';
    var typeInfo = HOLIDAY_TYPES[r.type] || { emoji: '📋', shortName: r.type, color: 'permiso' };
    var startDisplay = new Date(r.start_date + 'T12:00:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
    var endDisplay = new Date(r.end_date + 'T12:00:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
    var dateRange = startDisplay + (r.start_date !== r.end_date ? ' hasta ' + endDisplay : '');
    var approvedBy = r.processed_by ? 'Admin' : '-';
    var approvedDate = r.processed_at ? new Date(r.processed_at).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' }) : '';
    var amount = typeInfo.isHoursBased ? (r.days + 'h') : (r.days + ' día' + (r.days == 1 ? '' : 's'));

    return '<tr>' +
      '<td><div class="teacher-name">' + name + '</div><div class="teacher-email">' + email + '</div></td>' +
      '<td><span class="type-badge ' + typeInfo.color + '">' + typeInfo.emoji + ' ' + typeInfo.shortName + '</span></td>' +
      '<td>' + dateRange + '</td>' +
      '<td>' + amount + '</td>' +
      '<td>' + (r.reason || '-') + '</td>' +
      '<td>' + approvedBy + (approvedDate ? ' · ' + approvedDate : '') + '</td>' +
      '<td><button class="action-btn-small reject" onclick="deleteApprovedRequest(\'' + r.id + '\')">🗑️ Eliminar</button></td>' +
    '</tr>';
  });

  tbody.innerHTML = rows.join('');
}

async function deleteApprovedRequest(id) {
  var html = '<div style="padding:10px">' +
    '<div style="text-align:center;margin-bottom:20px">' +
      '<div style="font-size:48px;margin-bottom:10px">⚠️</div>' +
      '<div style="font-size:18px;font-weight:700;color:var(--danger);margin-bottom:8px">¿Eliminar solicitud aprobada?</div>' +
      '<p style="color:var(--gray-500);font-size:14px">Los días se restaurarán al saldo del empleado. Esta acción se registrará en el log de auditoría.</p>' +
    '</div>' +
    '<div class="form-group">' +
      '<label class="form-label">Motivo de la eliminación <span style="color:var(--danger)">*</span></label>' +
      '<textarea id="deleteReasonInput" class="form-input" rows="3" placeholder="Explica por qué eliminas esta solicitud..." style="resize:vertical;min-height:70px"></textarea>' +
    '</div>' +
    '<div class="btn-row">' +
      '<button class="submit-btn" style="background:var(--danger)" onclick="confirmDeleteApproved(\'' + id + '\')">Sí, Eliminar</button>' +
      '<button class="cancel-btn" onclick="closeModal()">Cancelar</button>' +
    '</div>' +
  '</div>';
  openModal('Confirmar Eliminación', html);
  setTimeout(function() {
    var ta = document.getElementById('deleteReasonInput');
    if (ta) ta.focus();
  }, 100);
}

async function confirmDeleteApproved(id) {
  var reasonEl = document.getElementById('deleteReasonInput');
  var reason = reasonEl ? (reasonEl.value || '').trim() : '';
  if (!reason) {
    showToast('El motivo es obligatorio', 'error');
    if (reasonEl) reasonEl.focus();
    return;
  }

  var { error } = await db.rpc('delete_holiday_with_reason', { request_id: id, reason: reason });
  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('Solicitud eliminada', 'success');
  closeModal();
  cachedHolidays = null;
  await loadApprovedRequests();
  await loadHolidayData();
  if (typeof loadHolidayCalendar === 'function') await loadHolidayCalendar();
}

function filterApprovedRequests() {
  if (!cachedApprovedRequests) return;
  var search = (document.getElementById('approvedSearch').value || '').toLowerCase();
  var typeFilter = document.getElementById('approvedTypeFilter').value;

  var filtered = cachedApprovedRequests.filter(function(r) {
    var name = r.profiles ? r.profiles.name.toLowerCase() : '';
    var email = r.profiles ? (r.profiles.email || '').toLowerCase() : '';
    var matchSearch = !search || name.includes(search) || email.includes(search);
    var matchType = !typeFilter || r.type === typeFilter;
    return matchSearch && matchType;
  });

  renderApprovedRequests(filtered);
}


// ========================================
// TASK 12.1: HOLIDAY OVERVIEW
// ========================================

var cachedOverviewData = null;

async function loadHolidayOverview() {
  var tbody = document.getElementById('holidayOverviewTable');
  if (!tbody) return;

  try {
    var ly = currentLeaveYear();

    // People of the leave year, with that year's allocations
    var profiles = (await getProfilesForYear(ly)).all;
    // Días traspasados into the leave year (added to Vacaciones, used first)
    var carryMap = await getCarryoverForYear(ly);

    // Load all holiday requests
    var { data: requests } = await db.from('holiday_requests').select('*');
    requests = requests || [];

    // Year selector: the years that have requests plus the current year, newest first
    var yearSel = document.getElementById('leaveYearSelect');
    if (yearSel) {
      var yearSet = {};
      yearSet[new Date().getFullYear()] = true;
      yearSet[ly] = true;
      requests.forEach(function(r) { var ry = yearOfDate(r.start_date); if (ry) yearSet[ry] = true; });
      yearSel.innerHTML = Object.keys(yearSet).map(Number).sort(function(a, b) { return b - a; }).map(function(y) {
        return '<option value="' + y + '"' + (y === ly ? ' selected' : '') + '>' + y + '</option>';
      }).join('');
      yearSel.value = String(ly);
    }

    // Only the requests of the leave year count (a request counts in the year of its start_date)
    requests = requests.filter(function(r) { return yearOfDate(r.start_date) === ly; });

    cachedOverviewData = profiles.map(function(p) {
      var userRequests = requests.filter(function(r) { return r.user_id === p.id; });
      var approved = userRequests.filter(function(r) { return r.status === 'Approved'; });
      var pending = userRequests.filter(function(r) { return r.status === 'Pending'; });

      var annualUsed = approved.filter(function(r) { return r.type === 'Annual'; }).reduce(function(s, r) { return s + (parseFloat(r.days) || 0); }, 0);
      var annualPending = pending.filter(function(r) { return r.type === 'Annual'; }).length;
      var personalUsed = approved.filter(function(r) { return r.type === 'Personal'; }).reduce(function(s, r) { return s + (parseFloat(r.days) || 0); }, 0);
      var personalPending = pending.filter(function(r) { return r.type === 'Personal'; }).length;
      var schoolUsed = approved.filter(function(r) { return r.type === 'School'; }).reduce(function(s, r) { return s + (parseFloat(r.days) || 0); }, 0);
      var medicalUsed = approved.filter(function(r) { return r.type === 'Medical'; }).reduce(function(s, r) { return s + (parseFloat(r.days) || 0); }, 0);
      var medicalPending = pending.filter(function(r) { return r.type === 'Medical'; }).length;
      var medApptUsed = approved.filter(function(r) { return r.type === 'MedAppt'; }).reduce(function(s, r) { return s + (parseFloat(r.hours) || 0); }, 0);
      var medApptPending = pending.filter(function(r) { return r.type === 'MedAppt'; }).length;
      var permisoUsed = approved.filter(function(r) { return r.type === 'Permiso'; }).reduce(function(s, r) { return s + (parseFloat(r.days) || 0); }, 0);
      var permisoPending = pending.filter(function(r) { return r.type === 'Permiso'; }).length;
      var totalPending = pending.length;
      var split = annualCarryoverSplit(p.annual_days || DEFAULTS.ANNUAL_DAYS, carryMap[p.id] || 0, annualUsed);

      return {
        profile: p,
        annualUsed: annualUsed, annualTotal: split.total, annualPending: annualPending,
        annualCarry: split.carry, annualCarryLeft: split.carryLeft, annualNormal: split.annual, annualNormalLeft: split.normalLeft,
        personalUsed: personalUsed, personalTotal: p.personal_days || DEFAULTS.PERSONAL_DAYS, personalPending: personalPending,
        schoolUsed: schoolUsed, schoolTotal: p.school_days || DEFAULTS.SCHOOL_DAYS,
        medicalUsed: medicalUsed, medicalPending: medicalPending,
        medApptUsed: medApptUsed, medApptTotal: p.med_appt_hours || DEFAULTS.MEDICAL_APPT_HOURS, medApptPending: medApptPending,
        permisoUsed: permisoUsed, permisoPending: permisoPending,
        totalPending: totalPending
      };
    });

    renderHolidayOverview(cachedOverviewData);

  } catch (err) {
    console.error('Error loading holiday overview:', err);
    tbody.innerHTML = '<tr><td colspan="9" class="empty-state">Error al cargar</td></tr>';
  }
}

function renderHolidayOverview(items) {
  var tbody = document.getElementById('holidayOverviewTable');
  if (!tbody) return;

  if (!items || !items.length) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty-state">No hay empleados activos</td></tr>';
    return;
  }

  var rows = items.map(function(d) {
    var p = d.profile;
    var typeBadge = p.role === 'teacher'
      ? '<span class="type-badge teacher">PROF</span>'
      : '<span class="type-badge admin">ADMIN</span>';

    var pendingBadge = d.totalPending > 0
      ? '<span class="status-badge pending">' + d.totalPending + '</span>'
      : '<span style="color:var(--gray-400)">0</span>';

    function holidayCell(used, total, pending, extraHtml) {
      var html = '<div class="holiday-cell"><span class="holiday-used">' + used + '</span><span class="holiday-total"> / ' + total + '</span>';
      if (extraHtml) html += extraHtml;
      if (pending > 0) html += '<div class="holiday-pending">⏳ ' + pending + ' pend.</div>';
      html += '</div>';
      return html;
    }

    function holidayCellNolimit(used, pending) {
      var html = '<div class="holiday-cell"><span class="holiday-used">' + used + '</span>';
      if (pending > 0) html += '<div class="holiday-pending">⏳ ' + pending + ' pend.</div>';
      html += '</div>';
      return html;
    }

    return '<tr>' +
      '<td style="text-align:left"><div class="teacher-name">' + p.name + '</div><div class="teacher-email">' + (p.email || '') + '</div></td>' +
      '<td>' + typeBadge + '</td>' +
      '<td>' + holidayCell(d.annualUsed, d.annualTotal, d.annualPending, d.annualCarry > 0
        ? '<div style="font-size:11px;color:var(--gray-500);margin-top:2px">🔁 quedan ' + d.annualCarryLeft + '/' + d.annualCarry +
          ' trasp. · ' + d.annualNormalLeft + '/' + d.annualNormal + ' del año</div>'
        : '') + '</td>' +
      '<td>' + holidayCell(d.personalUsed, d.personalTotal, d.personalPending) + '</td>' +
      '<td>' + holidayCell(d.schoolUsed, d.schoolTotal, 0) + '</td>' +
      '<td>' + holidayCellNolimit(d.medicalUsed, d.medicalPending) + '</td>' +
      '<td>' + holidayCell(d.medApptUsed + 'h', d.medApptTotal + 'h', d.medApptPending) + '</td>' +
      '<td>' + holidayCellNolimit(d.permisoUsed, d.permisoPending) + '</td>' +
      '<td>' + pendingBadge + '</td>' +
    '</tr>';
  });

  tbody.innerHTML = rows.join('');
}

function filterHolidayOverview() {
  if (!cachedOverviewData) return;
  var search = (document.getElementById('overviewSearch').value || '').toLowerCase();

  var filtered = cachedOverviewData.filter(function(d) {
    var name = d.profile.name.toLowerCase();
    var email = (d.profile.email || '').toLowerCase();
    return !search || name.includes(search) || email.includes(search);
  });

  renderHolidayOverview(filtered);
}


// ========================================
// TASK 13.1: HOLIDAY CALENDAR
// ========================================

var calendarViewOffset = 0;

async function loadHolidayCalendar() {
  var grid = document.getElementById('holidayCalendarGrid');
  if (!grid) return;

  var now = new Date();
  var d = new Date(now.getFullYear(), now.getMonth() + calendarViewOffset, 1);
  var year = d.getFullYear();
  var month = d.getMonth();
  var monthNames = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  var daysInMonth = new Date(year, month + 1, 0).getDate();
  // Monday-first week: convert Sun=0..Sat=6 to Mon=0..Sun=6
  var firstDayOfWeek = new Date(year, month, 1).getDay();
  firstDayOfWeek = (firstDayOfWeek === 0 ? 6 : firstDayOfWeek - 1);

  var titleEl = document.getElementById('calendarMonthTitle');
  if (titleEl) {
    var isCurrent = calendarViewOffset === 0;
    titleEl.innerHTML = monthNames[month] + ' ' + year +
      (isCurrent ? ' <span class="actual-badge">ACTUAL</span>' : ' <span style="font-size:11px;color:#3b82f6;margin-left:6px;text-decoration:underline">↺ Hoy</span>');
    titleEl.style.cursor = isCurrent ? 'default' : 'pointer';
    titleEl.title = isCurrent ? '' : 'Volver al mes actual';
    titleEl.onclick = isCurrent ? null : function() { calendarViewOffset = 0; loadHolidayCalendar(); };
  }
  var nextBtn = document.getElementById('calendarNextBtn');
  // Allow navigating up to 12 months into the future
  if (nextBtn) nextBtn.disabled = calendarViewOffset >= 12;

  var startDate = year + '-' + String(month + 1).padStart(2, '0') + '-01';
  var endDate = year + '-' + String(month + 1).padStart(2, '0') + '-' + String(daysInMonth).padStart(2, '0');

  // Load school holidays
  var { data: schoolHolidays } = await db.from('school_holidays').select('*');
  schoolHolidays = schoolHolidays || [];

  // Build school holiday date map
  var schoolHolidayMap = {};
  schoolHolidays.forEach(function(h) {
    var cur = new Date(h.start_date + 'T12:00:00');
    var end = new Date(h.end_date + 'T12:00:00');
    while (cur <= end) {
      schoolHolidayMap[formatDate(cur)] = h.name;
      cur.setDate(cur.getDate() + 1);
    }
  });

  // Load approved holiday requests for this month
  var { data: holidays } = await db.from('holiday_requests')
    .select('*, profiles!holiday_requests_user_id_fkey(name, email)')
    .eq('status', 'Approved')
    .lte('start_date', endDate)
    .gte('end_date', startDate);
  holidays = holidays || [];

  // Build holiday map by date
  var holidayMap = {};
  holidays.forEach(function(h) {
    var cur = new Date(h.start_date + 'T12:00:00');
    var end = new Date(h.end_date + 'T12:00:00');
    while (cur <= end) {
      var ds = formatDate(cur);
      if (ds >= startDate && ds <= endDate) {
        if (!holidayMap[ds]) holidayMap[ds] = [];
        holidayMap[ds].push(h);
      }
      cur.setDate(cur.getDate() + 1);
    }
  });

  var todayStr = formatDate(new Date());

  // Render grid
  var html = '';
  var dayHeaders = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
  dayHeaders.forEach(function(dh) {
    html += '<div class="calendar-view-header">' + dh + '</div>';
  });

  for (var e = 0; e < firstDayOfWeek; e++) {
    html += '<div class="calendar-view-cell empty"></div>';
  }

  for (var day = 1; day <= daysInMonth; day++) {
    var dateStr = year + '-' + String(month + 1).padStart(2, '0') + '-' + String(day).padStart(2, '0');
    var isSchoolHoliday = schoolHolidayMap[dateStr];
    var dayHolidays = holidayMap[dateStr] || [];
    var isToday = dateStr === todayStr;

    var classes = 'calendar-view-cell';
    if (isSchoolHoliday) classes += ' school-holiday';
    if (dayHolidays.length > 0) classes += ' has-holidays';
    if (isToday) classes += ' today';

    html += '<div class="' + classes + '" onclick="openCalendarDayDetail(\'' + dateStr + '\')">';
    html += '<div class="calendar-view-day-num">' + day + '</div>';

    if (isSchoolHoliday) {
      html += '<div class="calendar-view-school-name">' + isSchoolHoliday + '</div>';
    }

    if (dayHolidays.length > 0) {
      html += '<div class="calendar-view-teachers">';
      var maxShow = 3;
      for (var i = 0; i < Math.min(dayHolidays.length, maxShow); i++) {
        var h = dayHolidays[i];
        var typeInfo = HOLIDAY_TYPES[h.type] || { color: 'permiso' };
        var teacherName = h.profiles ? h.profiles.name.split(' ')[0] : '?';
        html += '<div class="calendar-view-teacher-badge ' + typeInfo.color + '">' + teacherName + '</div>';
      }
      if (dayHolidays.length > maxShow) {
        html += '<div class="calendar-view-more">+' + (dayHolidays.length - maxShow) + ' más</div>';
      }
      html += '</div>';
    }

    html += '</div>';
  }

  grid.innerHTML = html;
}

function changeCalendarMonth(delta) {
  // Allow navigating up to 12 months into the future
  if (delta > 0 && calendarViewOffset >= 12) return;
  calendarViewOffset += delta;
  if (calendarViewOffset > 12) calendarViewOffset = 12;
  loadHolidayCalendar();
}

function openCalendarDayDetail(dateStr) {
  // Gather data for this day from the DOM-rendered calendar
  // Re-query for the detail modal
  showCalendarDayModal(dateStr);
}

async function showCalendarDayModal(dateStr) {
  var dateDisplay = formatDateDisplay(dateStr);

  // Check school holiday
  var { data: schoolHolidays } = await db.from('school_holidays').select('*');
  schoolHolidays = schoolHolidays || [];
  var schoolHolidayName = null;
  schoolHolidays.forEach(function(h) {
    if (dateStr >= h.start_date && dateStr <= h.end_date) {
      schoolHolidayName = h.name;
    }
  });

  // Load holidays for this day
  var { data: holidays } = await db.from('holiday_requests')
    .select('*, profiles!holiday_requests_user_id_fkey(name, email)')
    .eq('status', 'Approved')
    .lte('start_date', dateStr)
    .gte('end_date', dateStr);
  holidays = holidays || [];

  var html = '<div style="margin-bottom:15px;font-size:16px;color:var(--gray-500)">' + dateDisplay + '</div>';

  if (schoolHolidayName) {
    html += '<div style="background:#fef3c7;padding:12px 16px;border-radius:10px;margin-bottom:15px;color:#92400e;font-weight:600">' +
      '🏫 ' + schoolHolidayName + '</div>';
  }

  if (!holidays.length) {
    html += '<div class="empty-state" style="padding:30px"><div class="empty-state-icon">📅</div><div class="empty-state-text">Nadie de vacaciones este día</div></div>';
  } else {
    holidays.forEach(function(h) {
      var typeInfo = HOLIDAY_TYPES[h.type] || { emoji: '📋', shortName: h.type, color: 'permiso' };
      var name = h.profiles ? h.profiles.name : 'Desconocido';
      var email = h.profiles ? h.profiles.email : '';

      html += '<div style="display:flex;align-items:center;gap:12px;padding:12px;background:var(--gray-50);border-radius:10px;margin-bottom:8px">' +
        '<span class="type-badge ' + typeInfo.color + '">' + typeInfo.emoji + ' ' + typeInfo.shortName + '</span>' +
        '<div><div class="teacher-name">' + name + '</div><div class="teacher-email">' + email + '</div>' +
        (h.reason ? '<div style="font-size:12px;color:var(--gray-500);margin-top:2px">' + h.reason + '</div>' : '') +
        '</div></div>';
    });
  }

  openModal('📅 Detalle del Día', html);
}


// ========================================
// TASK 14.1: D.R. EMPRESA
// ========================================

var cachedDREmpresaList = null;

async function loadDREmpresa() {
  // Populate employee dropdown
  var teachersGroup = document.getElementById('drEmpresaTeachers');
  var adminsGroup = document.getElementById('drEmpresaAdmins');

  if (teachersGroup && teachersGroup.children.length === 0) {
    var { data: profiles } = await db.from('profiles').select('id, name, role').eq('status', 'Active').order('name');
    profiles = profiles || [];

    var teacherOpts = '';
    var adminOpts = '';
    profiles.forEach(function(p) {
      var opt = '<option value="' + p.id + '">' + p.name + '</option>';
      if (p.role === 'teacher') teacherOpts += opt;
      else adminOpts += opt;
    });
    if (teachersGroup) teachersGroup.innerHTML = teacherOpts;
    if (adminsGroup) adminsGroup.innerHTML = adminOpts;
  }

  // Set default date
  var dateInput = document.getElementById('drEmpresaDate');
  if (dateInput && !dateInput.value) dateInput.value = formatDate(new Date());

  // Load assigned days
  await loadDREmpresaList();
}

async function loadDREmpresaList() {
  var container = document.getElementById('drEmpresaList');
  if (!container) return;

  var { data } = await db.from('holiday_requests')
    .select('*, profiles!holiday_requests_user_id_fkey(name, email)')
    .eq('type', 'School')
    .eq('status', 'Approved')
    .order('start_date', { ascending: false });
  cachedDREmpresaList = data || [];

  renderDREmpresaList(cachedDREmpresaList);
}

function renderDREmpresaList(items) {
  var container = document.getElementById('drEmpresaList');
  if (!container) return;

  if (!items || !items.length) {
    container.innerHTML = '<div class="empty-state" style="padding:30px"><div class="empty-state-icon">🏢</div><div class="empty-state-text">No hay D.R. Empresa asignados</div></div>';
    return;
  }

  var html = '';
  items.forEach(function(r) {
    var name = r.profiles ? r.profiles.name : 'Desconocido';
    var dateDisplay = new Date(r.start_date + 'T12:00:00').toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    var createdDate = new Date(r.created_at).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' });

    html += '<div class="assigned-day-item">' +
      '<div class="day-info">' +
        '<div class="day-teacher">' + name + '</div>' +
        '<div class="day-date">📅 ' + dateDisplay + '</div>' +
        '<div class="day-meta">Asignado el ' + createdDate + '</div>' +
      '</div>' +
      '<div style="display:flex;gap:6px">' +
        '<button class="holiday-action-btn edit" onclick="editDREmpresa(\'' + r.id + '\',\'' + r.start_date + '\')">✏️</button>' +
        '<button class="holiday-action-btn delete" onclick="deleteDREmpresa(\'' + r.id + '\')">🗑️</button>' +
      '</div>' +
    '</div>';
  });

  container.innerHTML = html;
}

async function assignDREmpresa() {
  var userId = document.getElementById('drEmpresaEmployee').value;
  var date = document.getElementById('drEmpresaDate').value;

  if (!userId) { showToast('Selecciona un empleado', 'error'); return; }
  if (!date) { showToast('Selecciona una fecha', 'error'); return; }

  // Allocation check (D.R. Empresa = type 'School'). The DB trigger enforce_school_days is the
  // real boundary; this pre-check just gives Rocío a clear message before the write is attempted.
  // The day counts in the year of the chosen date: that year's allocation and used days.
  var drYear = yearOfDate(date);
  var yearRow;
  try {
    yearRow = (await getYearSettings(drYear))[userId];
  } catch (err) {
    showToast('Error al cargar los ajustes de ' + drYear, 'error');
    return;
  }
  var { data: prof } = await db.from('profiles').select('name, school_days').eq('id', userId).single();
  var allocated = (yearRow && yearRow.school_days != null) ? yearRow.school_days
    : ((prof && prof.school_days != null) ? prof.school_days : DEFAULTS.SCHOOL_DAYS);
  var { data: existing } = await db.from('holiday_requests')
    .select('days, start_date').eq('user_id', userId).eq('type', 'School').eq('status', 'Approved')
    .gte('start_date', drYear + '-01-01').lte('start_date', drYear + '-12-31');
  var used = (existing || []).reduce(function(s, r) { return s + (parseFloat(r.days) || 0); }, 0);
  var who = (prof && prof.name) ? prof.name : 'Este empleado';
  if (used >= allocated) {
    showToast(who + ' ya tiene ' + used + '/' + allocated + ' días de D.R. Empresa. No quedan días disponibles en ' + drYear + '.', 'error');
    return;
  }
  if (used + 1 > allocated) {
    showToast(who + ' solo tiene ' + Math.max(0, allocated - used) + ' día(s) de D.R. Empresa disponibles (usa ' + used + '/' + allocated + ') en ' + drYear + '.', 'error');
    return;
  }

  var { error } = await db.from('holiday_requests').insert({
    user_id: userId,
    start_date: date,
    end_date: date,
    days: 1,
    type: 'School',
    status: 'Approved',
    processed_by: adminProfile.id,
    processed_at: new Date().toISOString()
  });

  if (error) {
    // The DB trigger raises with the LIMITE_PERMISO marker if the allocation is exceeded.
    if ((error.message || '').indexOf('LIMITE_PERMISO') !== -1 || (error.message || '').indexOf('LIMITE_DR_EMPRESA') !== -1) {
      showToast(who + ' ya ha alcanzado su límite de ' + allocated + ' días de D.R. Empresa. No se pueden asignar más en ' + drYear + '.', 'error');
    } else {
      showToast('Error: ' + error.message, 'error');
    }
    return;
  }
  showToast('D.R. Empresa asignado (' + (used + 1) + '/' + allocated + ') en ' + drYear, 'success');
  cachedHolidays = null;
  await loadDREmpresaList();
}

function editDREmpresa(id, currentDate) {
  var html = '<div class="form-group">' +
    '<label class="form-label">Nueva Fecha</label>' +
    '<input type="date" class="form-input" id="editDREmpresaDate" value="' + currentDate + '">' +
  '</div>' +
  '<div class="btn-row">' +
    '<button class="submit-btn" onclick="saveEditDREmpresa(\'' + id + '\')">💾 Guardar</button>' +
    '<button class="cancel-btn" onclick="closeModal()">Cancelar</button>' +
  '</div>';
  openModal('✏️ Editar D.R. Empresa', html);
}

async function saveEditDREmpresa(id) {
  var date = document.getElementById('editDREmpresaDate').value;
  if (!date) { showToast('Selecciona una fecha', 'error'); return; }

  var { error } = await db.from('holiday_requests').update({ start_date: date, end_date: date }).eq('id', id);
  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('D.R. Empresa actualizado', 'success');
  closeModal();
  cachedHolidays = null;
  await loadDREmpresaList();
}

async function deleteDREmpresa(id) {
  var html = '<div style="text-align:center;padding:20px">' +
    '<div style="font-size:48px;margin-bottom:15px">⚠️</div>' +
    '<div style="font-size:18px;font-weight:700;color:var(--danger);margin-bottom:10px">¿Eliminar D.R. Empresa?</div>' +
    '<p style="color:var(--gray-500);margin-bottom:20px">El día se restaurará al saldo del empleado.</p>' +
    '<div class="btn-row">' +
      '<button class="submit-btn" style="background:var(--danger)" onclick="confirmDeleteDREmpresa(\'' + id + '\')">Sí, Eliminar</button>' +
      '<button class="cancel-btn" onclick="closeModal()">Cancelar</button>' +
    '</div>' +
  '</div>';
  openModal('Confirmar Eliminación', html);
}

async function confirmDeleteDREmpresa(id) {
  var { error } = await db.from('holiday_requests').delete().eq('id', id);
  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('D.R. Empresa eliminado', 'success');
  closeModal();
  cachedHolidays = null;
  await loadDREmpresaList();
}

function filterDREmpresa() {
  if (!cachedDREmpresaList) return;
  var search = (document.getElementById('drEmpresaSearch').value || '').toLowerCase();

  var filtered = cachedDREmpresaList.filter(function(r) {
    var name = r.profiles ? r.profiles.name.toLowerCase() : '';
    var email = r.profiles ? (r.profiles.email || '').toLowerCase() : '';
    return !search || name.includes(search) || email.includes(search);
  });

  renderDREmpresaList(filtered);
}


// ========================================
// TASK 14.2: SCHOOL HOLIDAYS (FESTIVOS)
// ========================================

async function loadFestivos() {
  var container = document.getElementById('schoolHolidaysList');
  if (!container) return;

  var { data } = await db.from('school_holidays').select('*').order('start_date');
  data = data || [];

  if (!data.length) {
    container.innerHTML = '<div class="empty-state" style="padding:30px"><div class="empty-state-icon">🗓️</div><div class="empty-state-text">No hay festivos configurados</div></div>';
    return;
  }

  var html = '';
  data.forEach(function(h) {
    var startDisplay = new Date(h.start_date + 'T12:00:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
    var endDisplay = new Date(h.end_date + 'T12:00:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
    var dateRange = startDisplay + (h.start_date !== h.end_date ? ' - ' + endDisplay : '');

    // Count days
    var dayCount = 0;
    var cur = new Date(h.start_date + 'T12:00:00');
    var end = new Date(h.end_date + 'T12:00:00');
    while (cur <= end) { dayCount++; cur.setDate(cur.getDate() + 1); }

    html += '<div class="school-holiday-item">' +
      '<div class="holiday-info">' +
        '<div class="holiday-name">' + h.name + '</div>' +
        '<div class="holiday-dates">' + dateRange + '</div>' +
      '</div>' +
      '<span class="holiday-days">' + dayCount + ' día' + (dayCount > 1 ? 's' : '') + '</span>' +
      '<div class="holiday-actions">' +
        '<button class="holiday-action-btn edit" onclick="editSchoolHoliday(\'' + h.id + '\',\'' + h.name.replace(/'/g, "\\'") + '\',\'' + h.start_date + '\',\'' + h.end_date + '\')">✏️</button>' +
        '<button class="holiday-action-btn delete" onclick="deleteSchoolHoliday(\'' + h.id + '\')">🗑️</button>' +
      '</div>' +
    '</div>';
  });

  container.innerHTML = html;
}

async function addSchoolHoliday() {
  var name = (document.getElementById('schoolHolidayName').value || '').trim();
  var startDate = document.getElementById('schoolHolidayStart').value;
  var endDate = document.getElementById('schoolHolidayEnd').value;

  if (!name) { showToast('Introduce un nombre', 'error'); return; }
  if (!startDate) { showToast('Selecciona fecha de inicio', 'error'); return; }
  if (!endDate) { showToast('Selecciona fecha de fin', 'error'); return; }
  if (endDate < startDate) { showToast('La fecha de fin debe ser posterior a la de inicio', 'error'); return; }

  var { error } = await db.from('school_holidays').insert({
    name: name,
    start_date: startDate,
    end_date: endDate,
    type: 'Holiday'
  });

  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('Festivo añadido', 'success');

  // Reset form
  document.getElementById('schoolHolidayName').value = '';
  document.getElementById('schoolHolidayStart').value = '';
  document.getElementById('schoolHolidayEnd').value = '';

  cachedSchoolHolidays = null;
  await loadFestivos();
}

function editSchoolHoliday(id, name, startDate, endDate) {
  var html = '<div class="form-group">' +
    '<label class="form-label">Nombre</label>' +
    '<input type="text" class="form-input" id="editSchoolHolidayName" value="' + name + '">' +
  '</div>' +
  '<div class="form-group">' +
    '<label class="form-label">Fecha Inicio</label>' +
    '<input type="date" class="form-input" id="editSchoolHolidayStart" value="' + startDate + '">' +
  '</div>' +
  '<div class="form-group">' +
    '<label class="form-label">Fecha Fin</label>' +
    '<input type="date" class="form-input" id="editSchoolHolidayEnd" value="' + endDate + '">' +
  '</div>' +
  '<div class="btn-row">' +
    '<button class="submit-btn" onclick="saveEditSchoolHoliday(\'' + id + '\')">💾 Guardar</button>' +
    '<button class="cancel-btn" onclick="closeModal()">Cancelar</button>' +
  '</div>';
  openModal('✏️ Editar Festivo', html);
}

async function saveEditSchoolHoliday(id) {
  var name = (document.getElementById('editSchoolHolidayName').value || '').trim();
  var startDate = document.getElementById('editSchoolHolidayStart').value;
  var endDate = document.getElementById('editSchoolHolidayEnd').value;

  if (!name) { showToast('Introduce un nombre', 'error'); return; }
  if (!startDate || !endDate) { showToast('Selecciona las fechas', 'error'); return; }
  if (endDate < startDate) { showToast('La fecha de fin debe ser posterior a la de inicio', 'error'); return; }

  var { error } = await db.from('school_holidays').update({ name: name, start_date: startDate, end_date: endDate }).eq('id', id);
  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('Festivo actualizado', 'success');
  closeModal();
  cachedSchoolHolidays = null;
  await loadFestivos();
}

async function deleteSchoolHoliday(id) {
  var html = '<div style="text-align:center;padding:20px">' +
    '<div style="font-size:48px;margin-bottom:15px">⚠️</div>' +
    '<div style="font-size:18px;font-weight:700;color:var(--danger);margin-bottom:10px">¿Eliminar festivo?</div>' +
    '<p style="color:var(--gray-500);margin-bottom:20px">Se eliminará de los cálculos de días laborables.</p>' +
    '<div class="btn-row">' +
      '<button class="submit-btn" style="background:var(--danger)" onclick="confirmDeleteSchoolHoliday(\'' + id + '\')">Sí, Eliminar</button>' +
      '<button class="cancel-btn" onclick="closeModal()">Cancelar</button>' +
    '</div>' +
  '</div>';
  openModal('Confirmar Eliminación', html);
}

async function confirmDeleteSchoolHoliday(id) {
  var { error } = await db.from('school_holidays').delete().eq('id', id);
  if (error) { showToast('Error: ' + error.message, 'error'); return; }
  showToast('Festivo eliminado', 'success');
  closeModal();
  cachedSchoolHolidays = null;
  await loadFestivos();
}


// ========================================
// TASK 15.1: ARCHIVE
// ========================================

async function loadArchivoAnual() {
  loadYearClosings();
  var select = document.getElementById('archiveYearSelect');
  if (!select) return;

  var currentYear = new Date().getFullYear();

  // Find years that have data
  var { data: punchYears } = await db.from('time_punches').select('date').order('date').limit(1);
  var { data: holidayYears } = await db.from('holiday_requests').select('start_date').order('start_date').limit(1);

  var earliestYear = currentYear;
  if (punchYears && punchYears.length > 0) {
    var py = parseInt(punchYears[0].date.substring(0, 4));
    if (py < earliestYear) earliestYear = py;
  }
  if (holidayYears && holidayYears.length > 0) {
    var hy = parseInt(holidayYears[0].start_date.substring(0, 4));
    if (hy < earliestYear) earliestYear = hy;
  }

  var opts = '<option value="">Seleccionar año...</option>';
  for (var y = earliestYear; y < currentYear; y++) {
    opts += '<option value="' + y + '">' + y + '</option>';
  }
  select.innerHTML = opts;

  if (earliestYear >= currentYear) {
    select.innerHTML = '<option value="">No hay años anteriores disponibles</option>';
  }
}

async function performArchive() {
  var select = document.getElementById('archiveYearSelect');
  var year = select ? select.value : '';
  if (!year) { showToast('Selecciona un año', 'error'); return; }

  var resultDiv = document.getElementById('archiveResult');

  var html = '<div style="text-align:center;padding:20px">' +
    '<div style="font-size:48px;margin-bottom:15px">📦</div>' +
    '<div style="font-size:18px;font-weight:700;color:var(--primary);margin-bottom:10px">¿Archivar datos de ' + year + '?</div>' +
    '<p style="color:var(--gray-500);margin-bottom:20px">Se moverán los fichajes y solicitudes de vacaciones del año ' + year + ' a tablas de archivo. Esta acción no se puede deshacer fácilmente.</p>' +
    '<div class="btn-row">' +
      '<button class="submit-btn" onclick="confirmArchive(\'' + year + '\')">📦 Confirmar Archivo</button>' +
      '<button class="cancel-btn" onclick="closeModal()">Cancelar</button>' +
    '</div>' +
  '</div>';
  openModal('Confirmar Archivo', html);
}

async function confirmArchive(year) {
  closeModal();
  var resultDiv = document.getElementById('archiveResult');
  if (resultDiv) {
    resultDiv.innerHTML = '<div class="info-box"><div class="info-box-text">' +
      '<strong>ℹ️ Función de archivo</strong><br><br>' +
      'El archivo del año ' + year + ' requiere tablas de archivo en la base de datos (archive_time_punches, archive_holiday_requests). ' +
      'Contacta al administrador del sistema para configurar las tablas de archivo y ejecutar la migración de datos.' +
      '</div></div>';
  }
  showToast('Archivo: funcionalidad pendiente de configuración', 'info');
}

// ========================================
// TASK 15.2: EXPORT CSV
// ========================================

async function exportCSV() {
  if (!cachedTeachers && !cachedAdmins) {
    showToast('No hay datos para exportar. Carga la tabla primero.', 'error');
    return;
  }

  // Same dates and year as the period selected on screen (see viewYearInfo)
  var vi = viewYearInfo();
  var year = vi.year;
  var yearStart = vi.yearStart;
  var yearEnd = vi.yearEnd;
  var periodRange = vi.periodRange;
  var cutoffDate = vi.cutoffDate;

  // People of the export's own year (the same lists the tables of that period use). Not
  // cachedTeachers / cachedAdmins: while the tables of a newly selected period are still loading,
  // those hold the people and settings of the period shown before.
  var teachers, admins;
  try {
    var roster = await getProfilesForYear(year);
    teachers = roster.teachers;
    admins = roster.admins;
  } catch (err) {
    showToast('Error al cargar los datos', 'error');
    return;
  }
  var allProfiles = teachers.concat(admins).sort(function(a, b) {
    if (a.role !== b.role) return a.role === 'teacher' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  if (!allProfiles.length) { showToast('No hay datos para exportar', 'error'); return; }

  var schoolHolidayDates = buildSchoolHolidayDateSet(cachedSchoolHolidays || [], year);
  // Period-level sums can cross a year boundary (week 28 dic - 3 ene): every festivo counts there
  var allHolidayDates = buildSchoolHolidayDateSet(cachedSchoolHolidays || [], 'all');
  var precomputed = precomputeWorkingDaysForYear(schoolHolidayDates, cutoffDate, year);
  var punches;
  try {
    punches = inOutPunches(await getYearPunches(vi.punchFrom, vi.punchTo));
  } catch (err) {
    showToast('Error al cargar los fichajes', 'error');
    return;
  }
  var monthNames = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
  var monthRange = getMonthRange();
  var periodLabel = monthNames[monthRange.month] + ' ' + monthRange.year;

  var allPunchRes = await fetchAllRows(function() {
    return db.from('time_punches').select('id, user_id, date, time, punch_type, notes')
      .gte('date', yearStart).lte('date', cutoffDate);
  });
  var allPunches = allPunchRes.data || [];
  var allHolidayRes = await db.from('holiday_requests').select('*');
  var allHolidays = allHolidayRes.data || [];
  var approvedHolidays = allHolidays.filter(function(h) { return h.status === 'Approved'; });
  var paidHours = cachedPaidHours || [];
  var segMap;
  try {
    segMap = await getJornadaSegments();
  } catch (err) {
    showToast('Error al cargar los cambios de jornada', 'error');
    return;
  }
  // Días traspasados into the export's year: shown in "Vac.Tot" as "31 + 5"
  var carryMap;
  try {
    carryMap = await getCarryoverForYear(year);
  } catch (err) {
    showToast('Error al cargar los días traspasados', 'error');
    return;
  }

  // Build HTML table
  var html = '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">' +
    '<head><meta charset="utf-8"><style>' +
    'td,th{font-family:Arial;font-size:11px;padding:6px 8px;border:1px solid #e2e8f0}' +
    'th{font-weight:700}' +
    '.title{background:#092b50;color:#fff;font-size:16px;font-weight:700;text-align:center;padding:12px}' +
    '.subtitle{background:#f1f5f9;color:#334155;font-size:12px;padding:8px}' +
    '.header{background:#092b50;color:#fff;text-align:center}' +
    '.header-hours{background:#1e3a5f;color:#fff;text-align:center}' +
    '.header-holidays{background:#3b82f6;color:#fff;text-align:center}' +
    '.prof{background:#f0fdf4}' +
    '.adm{background:#eff6ff}' +
    '.on-track{color:#059669;font-weight:700}' +
    '.warning{color:#d97706;font-weight:700}' +
    '.behind{color:#dc2626;font-weight:700}' +
    '.num{text-align:center}' +
    '.total-row{background:#59d2ff;color:#092b50;font-weight:700}' +
    '</style></head><body>';

  html += '<table><tr><td colspan="19" class="title">📊 INFORME MENSUAL — ' + periodLabel.toUpperCase() + '</td></tr>';
  html += '<tr><td class="subtitle" colspan="2">Exportado: ' + new Date().toLocaleString('es-ES') + '</td>' +
    '<td class="subtitle" colspan="2">Empleados: ' + allProfiles.length + '</td><td colspan="15"></td></tr>';

  // Headers
  html += '<tr>' +
    '<th class="header">Tipo</th><th class="header">Nombre</th><th class="header">Email</th>' +
    '<th class="header-hours">H. Periodo</th><th class="header-hours">H. Totales</th><th class="header-hours">Pagadas</th><th class="header-hours">Médicas</th>' +
    '<th class="header-hours">Progreso</th><th class="header-hours">Esperado</th><th class="header-hours">H.No Lect.</th>' +
    '<th class="header-holidays">Vac.</th><th class="header-holidays">Vac.Tot</th>' +
    '<th class="header-holidays">D.R.Emp</th><th class="header-holidays">D.R.Emp Tot</th>' +
    '<th class="header-holidays">D.R.Empr</th><th class="header-holidays">D.R.Empr Tot</th>' +
    '<th class="header-holidays">Baja</th><th class="header-holidays">Vis.Méd</th><th class="header-holidays">Permiso</th>' +
    '</tr>';

  var totals = { period: 0, total: 0, paid: 0, medical: 0 };

  allProfiles.forEach(function(p) {
    var isAdmin = p.role === 'admin' || p.role === 'super_admin';
    var defaults = isAdmin ? ADMIN_DEFAULTS : DEFAULTS;
    var nominalYearly = p.expected_yearly_hours || defaults.EXPECTED_YEARLY_HOURS;
    var expectedYearly = nominalYearly;
    var progressTarget = progressTargetHours(p, defaults.EXPECTED_YEARLY_HOURS);
    var annualDays = p.annual_days || defaults.ANNUAL_DAYS;
    var personalDays = p.personal_days || defaults.PERSONAL_DAYS;
    var schoolDays = p.school_days || defaults.SCHOOL_DAYS;

    var userPunches = punches.filter(function(pu) { return pu.user_id === p.id; });
    var periodHours = calculateHoursFromPunches(userPunches, periodRange.start, periodRange.end);
    var yearlyHours = calculateHoursFromPunches(userPunches, yearStart, cutoffDate);
    var userPaid = paidHours.filter(function(ph) { return ph.user_id === p.id; });
    // Paid hours of the export's year only
    var paidTotal = userPaid.reduce(function(s, ph) {
      var phDate = ph.date || '';
      return (phDate >= yearStart && phDate <= yearEnd) ? s + (parseFloat(ph.hours) || 0) : s;
    }, 0);

    var teacherHolidayDates = buildTeacherHolidayDates(approvedHolidays, p.id);
    var allocatedDays = Math.max(0, annualDays - 3) + personalDays + schoolDays;
    var progress = getTeacherProgress(precomputed, teacherHolidayDates, allocatedDays, p.contract_start, p.contract_end);
    // Targets per jornada segment (rate × share of working days), within the employment window
    var jt = computeJornadaTargets({ profile: p, segments: jornadaSegmentsForYear(segMap[p.id] || [], year), fallback: defaults.EXPECTED_YEARLY_HOURS,
      allWorkingDays: precomputed.allWorkingDays, passedWorkingDays: precomputed.passedWorkingDays, holidayDates: teacherHolidayDates,
      contractStart: p.contract_start, contractEnd: p.contract_end, windowFraction: progress.windowFraction,
      totalWorkingDays: progress.totalWorkingDays, progressRatio: progress.progressRatio, todayStr: vi.asOf });
    expectedYearly = jt.expectedYearly;
    progressTarget = jt.progressTarget;

    var userMedical = approvedHolidays.filter(function(h) { return h.user_id === p.id && h.type === 'Medical'; });
    var medicalHours = 0;
    userMedical.forEach(function(h) {
      var medStart = h.start_date > yearStart ? h.start_date : yearStart;
      var medEnd = h.end_date < cutoffDate ? h.end_date : cutoffDate;
      if (medStart <= medEnd) medicalHours += jt.creditForRange(medStart, medEnd, schoolHolidayDates);
    });

    // Hours-based paid absences credited as worked (same as the dashboard total):
    // Visita Médica + Permiso Retribuido, hours stored in `days`, bounded by the cutoff.
    var medApptHours = 0;
    approvedHolidays.filter(function(h) { return h.user_id === p.id && h.type === 'MedAppt'; }).forEach(function(h) {
      var hDate = h.start_date || '';
      if (hDate >= yearStart && hDate <= cutoffDate) medApptHours += parseFloat(h.days) || 0;
    });
    var permisoHours = 0;
    approvedHolidays.filter(function(h) { return h.user_id === p.id && h.type === 'Permiso'; }).forEach(function(h) {
      var hDate = h.start_date || '';
      if (hDate >= yearStart && hDate <= cutoffDate) permisoHours += parseFloat(h.days) || 0;
    });

    // Period-bounded credited hours so "H. Periodo" matches the dashboard period column.
    var periodMedicalHours = 0;
    userMedical.forEach(function(h) {
      var oS = h.start_date > periodRange.start ? h.start_date : periodRange.start;
      var oE = h.end_date < periodRange.end ? h.end_date : periodRange.end;
      if (oS <= oE) periodMedicalHours += jt.creditForRange(oS, oE, allHolidayDates);
    });
    var periodMedApptHours = 0, periodPermisoHours = 0;
    approvedHolidays.filter(function(h) { return h.user_id === p.id && (h.type === 'MedAppt' || h.type === 'Permiso'); }).forEach(function(h) {
      var hDate = h.start_date || '';
      if (hDate >= periodRange.start && hDate <= periodRange.end) {
        if (h.type === 'MedAppt') periodMedApptHours += parseFloat(h.days) || 0;
        else periodPermisoHours += parseFloat(h.days) || 0;
      }
    });
    var periodPaidHours = 0;
    userPaid.forEach(function(ph) {
      var phDate = ph.date || '';
      if (phDate >= periodRange.start && phDate <= periodRange.end) periodPaidHours += parseFloat(ph.hours) || 0;
    });
    var adjustedPeriod = periodHours - periodPaidHours + periodMedicalHours + periodMedApptHours + periodPermisoHours;

    var totalHours = yearlyHours - paidTotal + medicalHours + medApptHours + permisoHours;
    var expectedToDate = jt.expectedToDate;
    var progressDenom = jt.progressDenom;
    var pct = progressDenom > 0 ? (totalHours / progressDenom) * 100 : 0;
    var pctClass = pct >= 98 ? 'on-track' : pct >= 80 ? 'warning' : 'behind';

    var prepTotal = 0;
    allPunches.filter(function(pu) { return pu.user_id === p.id && pu.punch_type === 'PREP'; }).forEach(function(pu) {
      var match = (pu.notes || '').match(/Hours:\s*([\d.]+)/);
      if (match) prepTotal += parseFloat(match[1]);
    });

    // Leave columns: approved requests of the export's year (a request counts in the year of its start_date)
    var userHols = allHolidays.filter(function(h) { return h.user_id === p.id && h.status === 'Approved' && yearOfDate(h.start_date) === year; });
    var au = 0, pu2 = 0, su = 0, md = 0, ma = 0, pe = 0;
    userHols.forEach(function(h) {
      var d = parseFloat(h.days) || 0;
      if (h.type === 'Annual') au += d; else if (h.type === 'Personal') pu2 += d;
      else if (h.type === 'School') su += d; else if (h.type === 'Medical') md += d;
      else if (h.type === 'MedAppt') ma += d; else if (h.type === 'Permiso') pe += d;
    });

    totals.period += adjustedPeriod; totals.total += totalHours; totals.paid += paidTotal; totals.medical += medicalHours;
    var rc = isAdmin ? 'adm' : 'prof';

    html += '<tr>' +
      '<td class="' + rc + ' num">' + (isAdmin ? 'Admin' : 'Profesor') + '</td>' +
      '<td class="' + rc + '">' + (p.name || '') + '</td>' +
      '<td class="' + rc + '">' + (p.email || '') + '</td>' +
      '<td class="' + rc + ' num">' + adjustedPeriod.toFixed(2) + '</td>' +
      '<td class="' + rc + ' num">' + totalHours.toFixed(2) + '</td>' +
      '<td class="' + rc + ' num">' + paidTotal.toFixed(2) + '</td>' +
      '<td class="' + rc + ' num">' + (medicalHours > 0 ? medicalHours.toFixed(2) : '') + '</td>' +
      '<td class="' + rc + ' num ' + pctClass + '">' + pct.toFixed(1) + '%</td>' +
      '<td class="' + rc + ' num">' + (jt.hasSegments ? jt.currentRate : nominalYearly) + '</td>' +
      '<td class="' + rc + ' num">' + (prepTotal > 0 ? prepTotal : (isAdmin ? '-' : '0')) + '</td>' +
      '<td class="' + rc + ' num">' + (au || '') + '</td><td class="' + rc + ' num">' + ((carryMap[p.id] || 0) > 0 ? annualDays + ' + ' + carryMap[p.id] : annualDays) + '</td>' +
      '<td class="' + rc + ' num">' + (pu2 || '') + '</td><td class="' + rc + ' num">' + personalDays + '</td>' +
      '<td class="' + rc + ' num">' + (su || '') + '</td><td class="' + rc + ' num">' + schoolDays + '</td>' +
      '<td class="' + rc + ' num">' + (md || '') + '</td>' +
      '<td class="' + rc + ' num">' + (ma || '') + '</td>' +
      '<td class="' + rc + ' num">' + (pe || '') + '</td>' +
      '</tr>';
  });

  // Totals row
  html += '<tr>' +
    '<td class="total-row" colspan="3">TOTAL (' + teachers.length + ' Prof + ' + admins.length + ' Admin)</td>' +
    '<td class="total-row num">' + totals.period.toFixed(2) + '</td>' +
    '<td class="total-row num">' + totals.total.toFixed(2) + '</td>' +
    '<td class="total-row num">' + totals.paid.toFixed(2) + '</td>' +
    '<td class="total-row num">' + (totals.medical > 0 ? totals.medical.toFixed(2) : '') + '</td>' +
    '<td class="total-row" colspan="12"></td></tr>';

  html += '</table></body></html>';

  var blob = new Blob(['\ufeff' + html], { type: 'application/vnd.ms-excel;charset=utf-8;' });
  var url = URL.createObjectURL(blob);
  var link = document.createElement('a');
  link.href = url;
  link.download = 'informe_horas_' + monthRange.monthName + '_' + monthRange.year + '.xls';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  showToast('Informe exportado', 'success');
}


// ========================================
// AUDIT REPORT EXPORT
// ========================================

async function exportAuditReport() {
  showToast('Generando informe de auditoría...', 'success');
  try {
    var pR, aR, proR;
    var results = await Promise.all([
      fetchAllRows(function() {
        return db.from('time_punches').select('*, profiles!time_punches_user_id_fkey(name, email)')
          .order('date', { ascending: false }).order('time', { ascending: false });
      }),
      fetchAllRows(function() {
        return db.from('audit_log').select('*').order('changed_at', { ascending: false });
      }),
      db.from('profiles').select('id, name, email')
    ]);
    pR = results[0]; aR = results[1]; proR = results[2];
    var punches = pR.data || [];
    var profileMap = {};
    (proR.data || []).forEach(function (p) { profileMap[p.id] = p; });
    var now = new Date().toLocaleString('es-ES');

    // Map: record_id -> { by, at } for the first INSERT, and the latest UPDATE
    // Resolve uuid-style changed_by values to names using profileMap
    function resolveActor(changedBy) {
      if (!changedBy) return '';
      // UUID pattern
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(changedBy)) {
        return profileMap[changedBy] ? profileMap[changedBy].name : changedBy;
      }
      // 'auth:<uuid>' fallback from the new trigger when profile lookup failed
      if (changedBy.indexOf('auth:') === 0) {
        var uid = changedBy.substring(5);
        return profileMap[uid] ? profileMap[uid].name : changedBy;
      }
      return changedBy;
    }

    var creatorMap = {}, lastEditMap = {}, originalDataMap = {};
    (aR.data || []).forEach(function (a) {
      if (a.table_name !== 'time_punches') return;
      if (a.action === 'INSERT' && !creatorMap[a.record_id]) {
        creatorMap[a.record_id] = { by: resolveActor(a.changed_by), at: a.changed_at };
        originalDataMap[a.record_id] = a.new_data || {};
      }
      if (a.action === 'UPDATE') {
        var prev = lastEditMap[a.record_id];
        if (!prev || a.changed_at > prev.at) {
          lastEditMap[a.record_id] = { by: resolveActor(a.changed_by), at: a.changed_at };
        }
      }
    });

    // Audit trail: edits and deletions only (INSERTs are already on the Fichajes sheet)
    var auditRows = (aR.data || []).filter(function (a) {
      if (a.action === 'INSERT') return false;
      if (a.action === 'DELETE') return true;
      // UPDATE: drop rows where only timestamps changed
      if (a.action === 'UPDATE' && a.old_data && a.new_data) {
        var keys = {};
        Object.keys(a.old_data).forEach(function(k){ keys[k] = 1; });
        Object.keys(a.new_data).forEach(function(k){ keys[k] = 1; });
        var meaningful = false;
        Object.keys(keys).forEach(function (k) {
          if (k === 'updated_at' || k === 'created_at' || k === 'edited_at') return;
          if (JSON.stringify(a.old_data[k]) !== JSON.stringify(a.new_data[k])) meaningful = true;
        });
        return meaningful;
      }
      return true;
    });

    // Human-readable change summary
    function summarize(a) {
      if (a.action === 'INSERT') {
        var n = a.new_data || {};
        if (a.table_name === 'time_punches') return { what: (n.punch_type || '') + ' fichaje creado', before: '—', after: n.date + ' ' + (n.time || '').substring(0, 5) };
        if (a.table_name === 'holiday_requests') return { what: 'Solicitud creada (' + (n.type || '') + ')', before: '—', after: n.start_date + ' → ' + n.end_date };
        return { what: 'Registro creado', before: '—', after: '' };
      }
      if (a.action === 'DELETE') {
        var o = a.old_data || {};
        var n = a.new_data || {};
        var reason = n && n.deletion_reason ? ' — motivo: "' + n.deletion_reason + '"' : '';
        if (a.table_name === 'time_punches') {
          return { what: 'Fichaje eliminado' + reason, before: o.date + ' ' + (o.time || '').substring(0, 5) + ' (' + (o.punch_type || '') + ')', after: '—' };
        }
        if (a.table_name === 'holiday_requests') {
          return { what: 'Solicitud eliminada' + reason, before: (o.type || '') + ' ' + o.start_date + ' → ' + o.end_date, after: '—' };
        }
        return { what: 'Eliminado permanentemente' + reason, before: JSON.stringify({ id: o.id, name: o.user_name || o.name }), after: '—' };
      }
      // UPDATE — surface the single most important changed field
      var o = a.old_data || {}, n = a.new_data || {};
      if (o.time != null && n.time != null && o.time !== n.time) {
        return { what: 'Hora de fichaje editada', before: (o.time || '').substring(0, 5), after: (n.time || '').substring(0, 5) };
      }
      if (o.punch_type && n.punch_type && o.punch_type !== n.punch_type) {
        return { what: 'Tipo cambiado', before: o.punch_type, after: n.punch_type };
      }
      if (o.status && n.status && o.status !== n.status) {
        return { what: 'Estado cambiado', before: o.status, after: n.status };
      }
      if (o.name && n.name && o.name !== n.name) return { what: 'Usuario renombrado', before: o.name, after: n.name };
      if ((o.email || '') !== (n.email || '')) return { what: 'Email cambiado', before: o.email || '(ninguno)', after: n.email || '(ninguno)' };
      if (o.role && n.role && o.role !== n.role) return { what: 'Rol cambiado', before: o.role, after: n.role };
      return { what: 'Modificado', before: JSON.stringify(o).substring(0, 200), after: JSON.stringify(n).substring(0, 200) };
    }

    function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function cell(v, style) { return '<Cell' + (style ? ' ss:StyleID="' + style + '"' : '') + '><Data ss:Type="String">' + esc(v) + '</Data></Cell>'; }

    var xml = '<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Excel.Sheet"?>'
      + '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">'
      + '<Styles>'
      +   '<Style ss:ID="title"><Font ss:Bold="1" ss:Size="14" ss:Color="#FFFFFF"/><Interior ss:Color="#092b50" ss:Pattern="Solid"/><Alignment ss:Horizontal="Center"/></Style>'
      +   '<Style ss:ID="header"><Font ss:Bold="1" ss:Size="10" ss:Color="#FFFFFF"/><Interior ss:Color="#092b50" ss:Pattern="Solid"/><Alignment ss:Horizontal="Center"/></Style>'
      +   '<Style ss:ID="header2"><Font ss:Bold="1" ss:Size="10" ss:Color="#FFFFFF"/><Interior ss:Color="#8b5cf6" ss:Pattern="Solid"/><Alignment ss:Horizontal="Center"/></Style>'
      +   '<Style ss:ID="edited"><Interior ss:Color="#fef3c7" ss:Pattern="Solid"/></Style>'
      +   '<Style ss:ID="deleted"><Interior ss:Color="#fee2e2" ss:Pattern="Solid"/><Font ss:Italic="1"/></Style>'
      +   '<Style ss:ID="info"><Interior ss:Color="#f1f5f9" ss:Pattern="Solid"/><Font ss:Size="9"/></Style>'
      +   '<Style ss:ID="small"><Font ss:Size="9"/><Alignment ss:WrapText="1" ss:Vertical="Top"/></Style>'
      + '</Styles>';

    // === FICHAJES SHEET =================================================
    xml += '<Worksheet ss:Name="Fichajes"><Table>';
    xml += '<Row><Cell ss:StyleID="title" ss:MergeAcross="11"><Data ss:Type="String">📊 REGISTRO DE FICHAJES — WorldClass BCN</Data></Cell></Row>';
    xml += '<Row><Cell ss:StyleID="info" ss:MergeAcross="5"><Data ss:Type="String">Exportado: ' + esc(now) + '</Data></Cell><Cell ss:StyleID="info" ss:MergeAcross="5"><Data ss:Type="String">Total: ' + punches.length + ' registros</Data></Cell></Row>';
    var headers1 = ['Empleado', 'Email', 'Fecha', 'Hora', 'Tipo', 'Estado', 'GPS Lat', 'GPS Lng', 'Fichado por', 'Creado', 'Última modificación', 'ID'];
    xml += '<Row>' + headers1.map(function (h) { return '<Cell ss:StyleID="header"><Data ss:Type="String">' + h + '</Data></Cell>'; }).join('') + '</Row>';
    punches.forEach(function (p) {
      var isEdited = !!p.edited_at;
      var status = isEdited ? 'Editado' : 'Activo';
      var style = isEdited ? 'edited' : '';
      var creator = (creatorMap[p.id] && creatorMap[p.id].by) || (p.profiles ? p.profiles.name : '') || '';
      var lastEdit = lastEditMap[p.id];
      var lastEditStr = lastEdit ? new Date(lastEdit.at).toLocaleString('es-ES') + ' — ' + (lastEdit.by || '?') : '';
      xml += '<Row>'
        + cell(p.profiles ? p.profiles.name : '?', style)
        + cell(p.profiles ? p.profiles.email : '', style)
        + cell(p.date, style)
        + cell((p.time || '').substring(0, 5), style)
        + cell(p.punch_type, style)
        + cell(status, style)
        + cell(p.latitude, style)
        + cell(p.longitude, style)
        + cell(creator, style)
        + cell(new Date(p.created_at).toLocaleString('es-ES'), style)
        + cell(lastEditStr, style)
        + cell(p.id, style)
        + '</Row>';
    });
    xml += '</Table></Worksheet>';

    // === AUDITORIA SHEET ================================================
    xml += '<Worksheet ss:Name="Auditoría"><Table>';
    xml += '<Row><Cell ss:StyleID="title" ss:MergeAcross="9"><Data ss:Type="String">🔍 REGISTRO DE AUDITORÍA — Inalterable</Data></Cell></Row>';
    xml += '<Row><Cell ss:StyleID="info" ss:MergeAcross="4"><Data ss:Type="String">Total: ' + auditRows.length + ' eventos</Data></Cell><Cell ss:StyleID="info" ss:MergeAcross="4"><Data ss:Type="String">Generado por triggers de Postgres</Data></Cell></Row>';
    var headers2 = ['Fecha/Hora', 'Tabla', 'Evento', 'Realizado por', 'Empleado', 'Fecha fichaje', 'Hora original', 'Qué cambió', 'Antes', 'Después', 'ID'];
    xml += '<Row>' + headers2.map(function (h) { return '<Cell ss:StyleID="header2"><Data ss:Type="String">' + h + '</Data></Cell>'; }).join('') + '</Row>';
    if (!auditRows.length) {
      xml += '<Row><Cell ss:MergeAcross="9"><Data ss:Type="String">✅ No se han registrado modificaciones ni eliminaciones</Data></Cell></Row>';
    } else {
      auditRows.forEach(function (a) {
        var style = a.action === 'DELETE' ? 'deleted' : 'edited';
        var who = resolveActor(a.changed_by) || 'Sistema';
        var label = a.action === 'UPDATE' ? 'Modificado' : 'Eliminado';
        var s = summarize(a);

        // Identify which record this audit event refers to
        var recordEmployee = '';
        var recordDate = '';
        var recordOriginalTime = '';
        if (a.table_name === 'time_punches') {
          var orig = originalDataMap[a.record_id] || {};
          var snapshot = a.old_data || a.new_data || {};
          var ownerId = orig.user_id || snapshot.user_id;
          recordEmployee = ownerId && profileMap[ownerId] ? profileMap[ownerId].name : (ownerId || '');
          recordDate = orig.date || snapshot.date || '';
          recordOriginalTime = orig.time ? orig.time.substring(0, 5) : (snapshot.time ? snapshot.time.substring(0, 5) : '');
        } else if (a.table_name === 'holiday_requests') {
          var hSnapshot = a.old_data || a.new_data || {};
          var hOwnerId = hSnapshot.user_id;
          recordEmployee = hOwnerId && profileMap[hOwnerId] ? profileMap[hOwnerId].name : (hOwnerId || '');
          recordDate = hSnapshot.start_date ? (hSnapshot.start_date + (hSnapshot.end_date && hSnapshot.end_date !== hSnapshot.start_date ? ' → ' + hSnapshot.end_date : '')) : '';
          recordOriginalTime = '';
        }

        xml += '<Row>'
          + cell(new Date(a.changed_at).toLocaleString('es-ES'), style)
          + cell(a.table_name, style)
          + cell(label, style)
          + cell(who, style)
          + cell(recordEmployee, style)
          + cell(recordDate, style)
          + cell(recordOriginalTime, style)
          + cell(s.what, style || 'small')
          + cell(s.before, style || 'small')
          + cell(s.after, style || 'small')
          + cell(a.record_id, style)
          + '</Row>';
      });
    }
    xml += '</Table></Worksheet></Workbook>';

    var blob = new Blob([xml], { type: 'application/vnd.ms-excel;charset=utf-8;' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    var d = new Date();
    link.download = 'WorldClass_audit_' + d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + '.xls';
    document.body.appendChild(link); link.click(); document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showToast('Informe exportado', 'success');
  } catch (err) {
    console.error('Error exporting audit report:', err);
    showToast('Error: ' + err.message, 'error');
  }
}

// ========================================
// INIT ON DOM READY
// ========================================

document.addEventListener('DOMContentLoaded', initAdmin);


// ========================================
// ATLAS ANALYTICS DASHBOARD
// ========================================

async function loadAtlasStats() {
  try {
    // Load overview stats
    var { data: logs } = await db.from('chat_logs').select('id, topic, helpful, response_time_ms, created_at, session_id').order('created_at', { ascending: false });
    logs = logs || [];

    var now = new Date();
    var sevenDaysAgo = new Date(now); sevenDaysAgo.setDate(now.getDate() - 7);
    var thirtyDaysAgo = new Date(now); thirtyDaysAgo.setDate(now.getDate() - 30);
    var sevenDaysStr = sevenDaysAgo.toISOString();
    var thirtyDaysStr = thirtyDaysAgo.toISOString();

    var total = logs.length;
    var last7d = logs.filter(function(l) { return l.created_at >= sevenDaysStr; });
    var sessions7d = new Set(last7d.map(function(l) { return l.session_id; }).filter(Boolean)).size;
    var thumbsUp = logs.filter(function(l) { return l.helpful === true; }).length;
    var thumbsDown = logs.filter(function(l) { return l.helpful === false; }).length;
    var totalFeedback = thumbsUp + thumbsDown;
    var satisfaction = totalFeedback > 0 ? Math.round(100 * thumbsUp / totalFeedback) + '%' : 'Sin datos';

    // Update stat cards
    document.getElementById('atlasTotalMsgs').textContent = total;
    document.getElementById('atlasLast7d').textContent = last7d.length;
    document.getElementById('atlasSessions7d').textContent = sessions7d;
    document.getElementById('atlasSatisfaction').textContent = satisfaction;

    // Topic breakdown
    var topicCounts = {};
    var topicLabels = {
      evaluacion: '📝 Evaluación',
      sustitucion: '🔄 Sustituciones',
      materiales: '📚 Materiales',
      horario: '🕐 Horarios',
      vacaciones: '🏖️ Vacaciones',
      fichaje: '⏰ Fichaje',
      onboarding: '🆕 Onboarding',
      otro: '❓ Otro'
    };
    logs.forEach(function(l) {
      var t = l.topic || 'otro';
      topicCounts[t] = (topicCounts[t] || 0) + 1;
    });
    var topicsSorted = Object.entries(topicCounts).sort(function(a, b) { return b[1] - a[1]; });
    var topicsHtml = topicsSorted.length ? topicsSorted.map(function(entry) {
      var pct = total > 0 ? Math.round(100 * entry[1] / total) : 0;
      var label = topicLabels[entry[0]] || entry[0];
      return '<div style="display:flex;align-items:center;gap:12px;margin-bottom:10px">' +
        '<div style="flex:1">' +
          '<div style="display:flex;justify-content:space-between;margin-bottom:4px"><span style="font-size:0.85rem">' + label + '</span><span style="font-size:0.8rem;color:#6b7280">' + entry[1] + ' (' + pct + '%)</span></div>' +
          '<div style="background:#f3f4f6;border-radius:4px;height:8px;overflow:hidden"><div style="background:linear-gradient(90deg,#6366f1,#a855f7);height:100%;width:' + pct + '%;border-radius:4px"></div></div>' +
        '</div>' +
      '</div>';
    }).join('') : '<p style="color:#9ca3af">Sin datos todavía</p>';
    document.getElementById('atlasTopics').innerHTML = topicsHtml;

    // Feedback pie chart
    var avgResponseTime = logs.length > 0 ? Math.round(logs.reduce(function(a, l) { return a + (l.response_time_ms || 0); }, 0) / logs.length) : 0;
    var pieHtml = '';
    if (totalFeedback > 0) {
      var upPct = Math.round(100 * thumbsUp / totalFeedback);
      var downPct = 100 - upPct;
      // SVG pie chart using two arcs
      var piesvg = '';
      if (upPct >= 100) {
        // All positive — full green circle
        piesvg = '<circle cx="60" cy="60" r="50" fill="#86efac"/>';
      } else if (upPct <= 0) {
        // All negative — full red circle
        piesvg = '<circle cx="60" cy="60" r="50" fill="#fecaca"/>';
      } else {
        var upAngle = (upPct / 100) * 360;
        var upRad = (upAngle - 90) * Math.PI / 180;
        var startRad = -90 * Math.PI / 180;
        var r = 50; var cx = 60; var cy = 60;
        var x1 = cx + r * Math.cos(startRad); var y1 = cy + r * Math.sin(startRad);
        var x2 = cx + r * Math.cos(upRad); var y2 = cy + r * Math.sin(upRad);
        var largeArc = upAngle > 180 ? 1 : 0;
        piesvg = '<circle cx="60" cy="60" r="50" fill="#fecaca"/>' +
          '<path d="M60,60 L' + x1 + ',' + y1 + ' A50,50 0 ' + largeArc + ',1 ' + x2 + ',' + y2 + ' Z" fill="#86efac"/>';
      }
      pieHtml = '<div style="display:flex;align-items:center;gap:20px;justify-content:center">' +
        '<svg width="120" height="120" viewBox="0 0 120 120">' +
          piesvg +
          '<circle cx="60" cy="60" r="28" fill="white"/>' +
          '<text x="60" y="64" text-anchor="middle" font-size="14" font-weight="700" fill="#1f2937">' + upPct + '%</text>' +
        '</svg>' +
        '<div style="font-size:0.82rem">' +
          '<div style="display:flex;align-items:center;gap:6px;margin-bottom:6px"><div style="width:10px;height:10px;background:#86efac;border-radius:2px"></div> \ud83d\udc4d \u00datil: ' + thumbsUp + '</div>' +
          '<div style="display:flex;align-items:center;gap:6px;margin-bottom:10px"><div style="width:10px;height:10px;background:#fecaca;border-radius:2px"></div> \ud83d\udc4e No \u00fatil: ' + thumbsDown + '</div>' +
          '<div style="color:#6b7280;font-size:0.75rem">\u23f1 ' + (avgResponseTime / 1000).toFixed(1) + 's promedio</div>' +
        '</div>' +
      '</div>';
    } else {
      pieHtml = '<div style="text-align:center;padding:30px">' +
        '<div style="font-size:2rem;margin-bottom:8px">🤷</div>' +
        '<p style="color:#9ca3af;font-size:0.85rem">Sin feedback todavía</p>' +
        '<div style="margin-top:12px;color:#6b7280;font-size:0.75rem">⏱ ' + (avgResponseTime / 1000).toFixed(1) + 's promedio</div>' +
      '</div>';
    }
    document.getElementById('atlasFeedback').innerHTML = pieHtml;

    // Usage histogram (last 7 days)
    var dayNames = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
    var days7 = [];
    for (var di = 6; di >= 0; di--) {
      var d = new Date(now); d.setDate(now.getDate() - di);
      var dateStr = d.toISOString().split('T')[0];
      var dayLabel = dayNames[d.getDay()] + ' ' + d.getDate();
      var count = logs.filter(function(l) { return l.created_at && l.created_at.startsWith(dateStr); }).length;
      days7.push({ label: dayLabel, count: count, date: dateStr });
    }
    var maxCount = Math.max.apply(null, days7.map(function(d) { return d.count; })) || 1;
    var histogramHtml = '<div style="display:flex;align-items:flex-end;justify-content:space-between;height:120px;gap:6px;padding-top:8px">' +
      days7.map(function(d) {
        var height = Math.max(4, Math.round((d.count / maxCount) * 100));
        var isToday = d.date === now.toISOString().split('T')[0];
        var barColor = isToday ? 'linear-gradient(180deg,#6366f1,#a855f7)' : 'linear-gradient(180deg,#c7d2fe,#a5b4fc)';
        return '<div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:4px">' +
          '<span style="font-size:0.7rem;color:#6b7280;font-weight:500">' + d.count + '</span>' +
          '<div style="width:100%;max-width:36px;height:' + height + '%;background:' + barColor + ';border-radius:4px 4px 0 0;min-height:4px"></div>' +
          '<span style="font-size:0.68rem;color:#9ca3af">' + d.label + '</span>' +
        '</div>';
      }).join('') +
    '</div>';
    document.getElementById('atlasHistogram').innerHTML = histogramHtml;

    // Recent questions (last 20)
    var { data: recent } = await db.from('chat_logs').select('user_question, bot_response, topic, helpful, response_time_ms, created_at').order('created_at', { ascending: false }).limit(20);
    recent = recent || [];
    var recentHtml = recent.length ? '<table style="width:100%;font-size:0.82rem;border-collapse:collapse">' +
      '<thead><tr style="border-bottom:1px solid #e5e7eb"><th style="text-align:left;padding:8px">Pregunta</th><th style="width:80px">Tema</th><th style="width:70px;white-space:nowrap">👍/👎</th><th style="width:60px">Tiempo</th><th style="width:100px">Fecha</th></tr></thead><tbody>' +
      recent.map(function(r) {
        var topicShort = (topicLabels[r.topic] || r.topic || '').split(' ')[0];
        var fb = r.helpful === true ? '👍' : r.helpful === false ? '👎' : '—';
        var time = r.response_time_ms ? (r.response_time_ms / 1000).toFixed(1) + 's' : '—';
        var date = new Date(r.created_at).toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
        return '<tr style="border-bottom:1px solid #f3f4f6">' +
          '<td style="padding:8px;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + (r.user_question || '').replace(/"/g, '&quot;') + '">' + (r.user_question || '').substring(0, 60) + '</td>' +
          '<td style="text-align:center">' + topicShort + '</td>' +
          '<td style="text-align:center">' + fb + '</td>' +
          '<td style="text-align:center;color:#6b7280">' + time + '</td>' +
          '<td style="text-align:center;color:#6b7280;font-size:0.75rem">' + date + '</td>' +
        '</tr>';
      }).join('') +
      '</tbody></table>' : '<p style="color:#9ca3af">Sin preguntas todavía</p>';
    document.getElementById('atlasRecentQuestions').innerHTML = recentHtml;

    // Top repeated questions
    var questionCounts = {};
    logs.forEach(function(l) {
      if (!l.topic) return; // skip if no question logged (old format)
      // We'll use the raw question from recent data for display
    });
    // Use a simpler approach: group by question text from all logs
    var { data: allQuestions } = await db.from('chat_logs').select('user_question, topic, helpful').order('created_at', { ascending: false }).limit(500);
    allQuestions = allQuestions || [];
    var qMap = {};
    allQuestions.forEach(function(q) {
      var key = (q.user_question || '').toLowerCase().trim();
      if (key.length < 5) return;
      if (!qMap[key]) qMap[key] = { question: q.user_question, count: 0, topic: q.topic, thumbsDown: 0 };
      qMap[key].count++;
      if (q.helpful === false) qMap[key].thumbsDown++;
    });
    var repeated = Object.values(qMap).filter(function(q) { return q.count > 1; }).sort(function(a, b) { return b.count - a.count; });
    var topQHtml = repeated.length ? '<table style="width:100%;font-size:0.82rem;border-collapse:collapse">' +
      '<thead><tr style="border-bottom:1px solid #e5e7eb"><th style="text-align:left;padding:8px">Pregunta</th><th style="width:60px">Veces</th><th style="width:60px">👎</th><th style="width:80px">Tema</th></tr></thead><tbody>' +
      repeated.slice(0, 15).map(function(q) {
        var topicShort = (topicLabels[q.topic] || q.topic || '').split(' ')[0];
        return '<tr style="border-bottom:1px solid #f3f4f6">' +
          '<td style="padding:8px">' + (q.question || '').substring(0, 70) + '</td>' +
          '<td style="text-align:center;font-weight:600">' + q.count + '</td>' +
          '<td style="text-align:center;color:' + (q.thumbsDown > 0 ? '#dc2626' : '#9ca3af') + '">' + q.thumbsDown + '</td>' +
          '<td style="text-align:center">' + topicShort + '</td>' +
        '</tr>';
      }).join('') +
      '</tbody></table>' : '<p style="color:#9ca3af">Aún no hay preguntas repetidas</p>';
    document.getElementById('atlasTopQuestions').innerHTML = topQHtml;

  } catch (err) {
    console.error('Error loading Atlas stats:', err);
    document.getElementById('atlasTopics').innerHTML = '<p style="color:#dc2626">Error al cargar datos</p>';
  }
}
