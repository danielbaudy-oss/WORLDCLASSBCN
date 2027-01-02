// Teacher Punch Module - Supabase version
// Replaces google.script.run calls with Supabase client queries

let currentProfile = null;
let selectedDate = new Date();
let currentPunches = [];

// ========================================
// INIT
// ========================================

async function initTeacher() {
  currentProfile = await requireAuth();
  if (!currentProfile) return;

  // Dev role switcher (localhost only, test account only)
  initDevRoleSwitcher(currentProfile);

  var firstName = (currentProfile.name || '').split(' ')[0];
  firstName = firstName.charAt(0).toUpperCase() + firstName.slice(1).toLowerCase();
  document.getElementById('teacherName').textContent = firstName;

  // Only explicitly authorized managers get the real admin panel.
  currentProfile.admin_access_level = await getAdminAccessLevel();
  if (hasAdminPanelAccess(currentProfile)) {
    const adminBtn = document.getElementById('adminBtn');
    if (adminBtn) adminBtn.style.display = 'flex';
  }

  await loadDay(selectedDate);
  await loadProgress();
  await loadHolidaySummary();
  await checkIncompletePunches();
}

// Refresh teacher views after Atlas (chat widget) changes punch/holiday data.
window.onAtlasDataChanged = function() {
  loadDay(selectedDate);
  loadProgress();
  loadHolidaySummary();
  checkIncompletePunches();
};

// ========================================
// PER-YEAR SETTINGS
// ========================================
// currentProfile is the LIVE profile (id, name, role, access). The settings a yearly figure
// depends on (leave days, prep hours, contract dates, rate, adjustment) belong to a year: a closed
// year has them saved in profile_year_settings, the live year reads them from the profile.
// Every yearly calculation uses profileForYear(year) instead of currentProfile.

var yearSettingsRows = null;     // this user's saved rows: { year: profile_year_settings row }
var yearSettingsFor = null;      // profile id those rows belong to
var yearSettingsPromise = null;  // in-flight load

// Loads the user's own saved rows once per profile (RLS: own rows only). A failed query is logged
// and counts as "no rows" for this call; the next call tries again.
async function ensureYearSettings() {
  if (!currentProfile) return;
  var pid = currentProfile.id;
  if (yearSettingsRows && yearSettingsFor === pid) return;
  if (!yearSettingsPromise) {
    yearSettingsPromise = db.from('profile_year_settings').select('*').eq('profile_id', pid).then(function(res) {
      yearSettingsPromise = null;
      if (res.error) { console.error('Error loading year settings:', res.error); return; }
      var map = {};
      (res.data || []).forEach(function(r) { map[r.year] = r; });
      yearSettingsRows = map;
      yearSettingsFor = pid;
    }, function(err) {
      yearSettingsPromise = null;
      console.error('Error loading year settings:', err);
    });
  }
  return yearSettingsPromise;
}

// The live profile with that year's saved settings on top (the live profile itself when the year
// has no saved row, or when only currentProfile is set).
function profileForYear(year) {
  var row = (yearSettingsRows && currentProfile && yearSettingsFor === currentProfile.id) ? yearSettingsRows[year] : null;
  return applyYearSettings(currentProfile, row);
}

// Días traspasados (table leave_carryover): Vacaciones days of the previous year an admin carried
// over INTO a year for this user; they add to that year's Vacaciones and are used first.
var carryoverRows = null;     // this user's rows: { year: days }
var carryoverFor = null;      // profile id those rows belong to
var carryoverPromise = null;  // in-flight load

// Loads the user's own rows once per profile (RLS: own rows only), same pattern as
// ensureYearSettings. A failed query is logged and counts as 0 for this call.
async function ensureCarryover() {
  if (!currentProfile) return;
  var pid = currentProfile.id;
  if (carryoverRows && carryoverFor === pid) return;
  if (!carryoverPromise) {
    carryoverPromise = db.from('leave_carryover').select('year, days').eq('profile_id', pid).then(function(res) {
      carryoverPromise = null;
      if (res.error) { console.error('Error loading leave carryover:', res.error); return; }
      var map = {};
      (res.data || []).forEach(function(r) { map[r.year] = r.days || 0; });
      carryoverRows = map;
      carryoverFor = pid;
    }, function(err) {
      carryoverPromise = null;
      console.error('Error loading leave carryover:', err);
    });
  }
  return carryoverPromise;
}

// Días traspasados into that year (0 when none or not loaded).
function carryoverForYear(year) {
  return (carryoverRows && currentProfile && carryoverFor === currentProfile.id) ? (carryoverRows[year] || 0) : 0;
}

// ========================================
// DATE HELPERS
// ========================================

function formatDate(d) {
  var year = d.getFullYear();
  var month = String(d.getMonth() + 1).padStart(2, '0');
  var day = String(d.getDate()).padStart(2, '0');
  return year + '-' + month + '-' + day;
}

function formatDateDisplay(d) {
  return d.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' });
}

function isToday(d) {
  const today = new Date();
  return d.toDateString() === today.toDateString();
}

function isFuture(d) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const check = new Date(d);
  check.setHours(0, 0, 0, 0);
  return check > today;
}

// ========================================
// LOAD DAY DATA
// ========================================

async function loadDay(date) {
  selectedDate = date;
  const dateStr = formatDate(date);

  // Update date display
  document.getElementById('dateNumber').textContent = date.getDate();
  document.getElementById('dateText').textContent = formatDateDisplay(date);

  const badge = document.getElementById('dateBadge');
  if (isToday(date)) {
    badge.textContent = 'HOY';
    badge.style.display = 'inline-block';
    setCurrentTime();
  } else {
    badge.style.display = 'none';
  }

  // Disable future
  const punchSection = document.getElementById('punchSection');
  const futureWarning = document.getElementById('futureWarning');
  if (isFuture(date)) {
    punchSection.style.display = 'none';
    futureWarning.style.display = 'block';
    return;
  }
  punchSection.style.display = 'block';
  futureWarning.style.display = 'none';

  // Check freeze — only explicitly authorized managers bypass it
  const freezeDate = await getConfigValue('FreezeDate');
  const isAdmin = hasAdminPanelAccess(currentProfile);
  const isFrozen = !isAdmin && freezeDate && dateStr <= freezeDate;

  const frozenBanner = document.getElementById('frozenBanner');
  if (isFrozen) {
    frozenBanner.style.display = 'flex';
  } else {
    frozenBanner.style.display = 'none';
  }

  // Load punches
  await loadPunches(dateStr, isFrozen);

  // Load prep time status
  await loadPrepTimeStatus(dateStr);

  // Update nav buttons
  document.getElementById('nextDayBtn').disabled = isToday(date);
}

async function loadPunches(dateStr, isFrozen) {
  const { data: punches, error } = await db
    .from('time_punches')
    .select('*')
    .eq('user_id', currentProfile.id)
    .eq('date', dateStr)
    .in('punch_type', ['IN', 'OUT'])
    .order('time', { ascending: true });

  if (error) {
    console.error('Error loading punches:', error);
    return;
  }

  currentPunches = punches || [];
  renderPunches(currentPunches, isFrozen);
  updatePunchButton(currentPunches, isFrozen);
  updateDayHours(currentPunches);
}

// ========================================
// RENDER PUNCHES
// ========================================

function renderPunches(punches, isFrozen) {
  const container = document.getElementById('punchesList');
  const countEl = document.getElementById('punchesCount');
  const isAdmin = hasAdminPanelAccess(currentProfile);

  if (!punches.length) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">📋</div>
        <div class="empty-state-text">Sin fichajes este día</div>
      </div>`;
    countEl.textContent = '0 fichajes';
    return;
  }

  countEl.textContent = punches.length + ' fichajes';
  container.innerHTML = punches.map(p => {
    const typeClass = p.punch_type.toLowerCase();
    const typeLabel = p.punch_type === 'IN' ? 'Entrada' : 'Salida';
    const timeDisplay = p.time.substring(0, 5);
    const frozenClass = isFrozen ? ' frozen' : '';

    // Edit/delete: admins always (not frozen), teachers within 12h of creation (not frozen)
    let actionsHtml = '';
    if (isFrozen) {
      actionsHtml = '<span class="frozen-lock">🔒</span>';
    } else if (isAdmin) {
      actionsHtml = `
        <div class="punch-actions">
          <button class="punch-action-btn edit" onclick="openEditPunch('${p.id}', '${timeDisplay}', '${p.notes || ''}')" aria-label="Editar fichaje">✏️</button>
          <button class="punch-action-btn delete" onclick="confirmDeletePunch('${p.id}')" aria-label="Eliminar fichaje">🗑️</button>
        </div>`;
    } else {
      // Teachers: show edit/delete only within 12 hours of punch creation
      const createdAt = p.created_at ? new Date(p.created_at) : null;
      const hoursSinceCreation = createdAt ? (Date.now() - createdAt.getTime()) / (1000 * 60 * 60) : 999;
      if (hoursSinceCreation < 12) {
        actionsHtml = `
          <div class="punch-actions">
            <button class="punch-action-btn edit" onclick="openEditPunch('${p.id}', '${timeDisplay}', '${p.notes || ''}')" aria-label="Editar fichaje">✏️</button>
            <button class="punch-action-btn delete" onclick="confirmDeletePunch('${p.id}')" aria-label="Eliminar fichaje">🗑️</button>
          </div>`;
      }
    }

    return `
      <div class="punch-item ${typeClass}${frozenClass}" data-id="${p.id}">
        <div class="punch-item-left">
          <span class="punch-type-badge ${typeClass}">${typeLabel}</span>
          <span class="punch-time">${timeDisplay}</span>
        </div>
        ${actionsHtml}
      </div>`;
  }).join('');
}

function updatePunchButton(punches, isFrozen) {
  const btn = document.getElementById('punchBtn');
  if (isFrozen) {
    btn.className = 'punch-btn';
    btn.textContent = '🔒 Día congelado';
    btn.disabled = true;
    isPunching = false;
    return;
  }
  const isIn = punches.length % 2 === 0;
  btn.className = 'punch-btn ' + (isIn ? 'in' : 'out');
  btn.textContent = 'Fichar ' + (isIn ? 'Entrada' : 'Salida');
  btn.disabled = false;
  isPunching = false;
}

// True when dateStr falls in the frozen window for the current (non-admin) user.
async function isDayFrozen(dateStr) {
  const isAdmin = hasAdminPanelAccess(currentProfile);
  if (isAdmin) return false;
  const freezeDate = await getConfigValue('FreezeDate');
  return !!(freezeDate && dateStr <= freezeDate);
}

function updateDayHours(punches) {
  const hours = calculateDayHours(punches);
  document.getElementById('dayHoursValue').textContent = hours.toFixed(2);
}

function calculateDayHours(punches) {
  if (!punches.length) return 0;
  let total = 0;
  const sorted = [...punches].sort((a, b) => a.time.localeCompare(b.time));

  for (let i = 0; i < sorted.length - 1; i += 2) {
    if (sorted[i].punch_type === 'IN' && sorted[i + 1]?.punch_type === 'OUT') {
      const inParts = sorted[i].time.split(':').map(Number);
      const outParts = sorted[i + 1].time.split(':').map(Number);
      const diff = (outParts[0] * 60 + outParts[1]) - (inParts[0] * 60 + inParts[1]);
      if (diff > 0) total += diff / 60;
    }
  }
  return Math.round(total * 100) / 100;
}

// ========================================
// PUNCH ACTIONS
// ========================================

var isPunching = false;
async function submitPunch() {
  if (isPunching) return;
  isPunching = true;
  const btn = document.getElementById('punchBtn');
  btn.disabled = true;

  const timeInput = document.getElementById('timeInput');
  const timeStr = timeInput.value;

  if (!timeStr || !/^\d{2}:\d{2}$/.test(timeStr)) {
    showToast('Formato de hora inválido', 'error');
    isPunching = false; btn.disabled = false;
    return;
  }

  const dateStr = formatDate(selectedDate);

  // Frozen days cannot be punched (also enforced by a DB trigger)
  if (await isDayFrozen(dateStr)) {
    showToast('Día congelado: no se puede fichar', 'error');
    isPunching = false; btn.disabled = false;
    return;
  }

  const punchType = currentPunches.length % 2 === 0 ? 'IN' : 'OUT';

  // Check for duplicate time (within 2 minutes)
  const existing = currentPunches.find(p => {
    const diff = Math.abs(timeToMinutes(p.time.substring(0, 5)) - timeToMinutes(timeStr));
    return diff < 2;
  });

  if (existing) {
    showToast('Ya existe un fichaje a esta hora', 'error');
    isPunching = false; btn.disabled = false;
    return;
  }

  // Block future times on today
  const now = new Date();
  const todayStr = formatDate(now);
  if (dateStr === todayStr) {
    const currentMinutes = now.getHours() * 60 + now.getMinutes();
    const punchMinutes = timeToMinutes(timeStr);
    if (punchMinutes > currentMinutes) {
      showToast('No se puede fichar en una hora futura', 'error');
      isPunching = false; btn.disabled = false;
      return;
    }
  }

  // Capture GPS
  let latitude = null, longitude = null;
  try {
    const pos = await new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 5000, enableHighAccuracy: true });
    });
    latitude = pos.coords.latitude;
    longitude = pos.coords.longitude;
  } catch (e) {
    // GPS denied or unavailable — punch still records without it
    console.log('GPS not available:', e.message);
  }

  const { error } = await db.from('time_punches').insert({
    user_id: currentProfile.id,
    date: dateStr,
    time: timeStr + ':00',
    punch_type: punchType,
    notes: '',
    latitude: latitude,
    longitude: longitude
  });

  if (error) {
    showToast('Error: ' + error.message, 'error');
    isPunching = false; btn.disabled = false;
    return;
  }

  showToast(`Fichaje ${punchType === 'IN' ? 'Entrada' : 'Salida'} a las ${timeStr} ✓`);
  await loadDay(selectedDate);
  await checkIncompletePunches();
  isPunching = false;
}

function timeToMinutes(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

async function savePunchEdit() {
  const id = document.getElementById('editPunchId').value;
  const newTime = document.getElementById('editTimeInput').value;

  if (!newTime || !/^\d{2}:\d{2}$/.test(newTime)) {
    showToast('Formato de hora inválido', 'error');
    return;
  }

  // Frozen days cannot be edited (also enforced by a DB trigger)
  if (await isDayFrozen(formatDate(selectedDate))) {
    showToast('Día congelado: no se puede editar', 'error');
    closeEditModal();
    return;
  }

  const { error } = await db
    .from('time_punches')
    .update({ time: newTime + ':00', edited_at: new Date().toISOString() })
    .eq('id', id)
    .eq('user_id', currentProfile.id);

  if (error) {
    showToast('Error: ' + error.message, 'error');
    return;
  }

  closeEditModal();
  showToast('Fichaje actualizado ✓');
  await loadDay(selectedDate);
  await checkIncompletePunches();
}

async function deletePunch(id) {
  var reasonEl = document.getElementById('deletePunchReasonInput');
  var reason = reasonEl ? (reasonEl.value || '').trim() : '';
  if (!reason) {
    showToast('El motivo es obligatorio', 'error');
    if (reasonEl) reasonEl.focus();
    return;
  }

  // Frozen days cannot be deleted (also enforced by a DB trigger)
  if (await isDayFrozen(formatDate(selectedDate))) {
    showToast('Día congelado: no se puede eliminar', 'error');
    closeEditModal();
    return;
  }

  const { error } = await db.rpc('delete_punch_with_reason', { punch_id: id, reason: reason });

  if (error) {
    showToast('Error: ' + error.message, 'error');
    return;
  }

  closeEditModal();
  showToast('Fichaje eliminado');
  await loadDay(selectedDate);
  await checkIncompletePunches();
}

// ========================================
// PREP TIME
// ========================================

async function loadPrepTimeStatus(dateStr) {
  await ensureYearSettings();
  // The prep block follows the year of the selected day: that year's settings and PREP punches.
  var prepYear = yearOfDate(dateStr);
  var yearProfile = profileForYear(prepYear);
  var isTeacher = yearProfile.role === 'teacher';
  if (!isTeacher || yearProfile.prep_time_yearly <= 0) {
    document.getElementById('prepTimeSection').style.display = 'none';
    return;
  }

  document.getElementById('prepTimeSection').style.display = 'block';
  const weekStart = getWeekStart(dateStr);
  const weeklyHours = Math.round((yearProfile.prep_time_yearly / DEFAULTS.WORKING_WEEKS_PER_YEAR) * 10) / 10;

  // Check if already logged this week
  const { data } = await db
    .from('time_punches')
    .select('id, notes')
    .eq('user_id', currentProfile.id)
    .eq('punch_type', 'PREP')
    .like('notes', `Week: ${weekStart}%`);

  const logged = data && data.length > 0;
  const wrapper = document.getElementById('prepTimeWrapper');
  const badge = document.getElementById('prepTimeBadge');
  const checkbox = document.getElementById('prepTimeCheckbox');

  wrapper.className = 'prep-time-checkbox-wrapper' + (logged ? ' checked' : '');
  badge.textContent = weeklyHours + 'h';
  checkbox.textContent = logged ? '✓' : '';

  // Week label
  var weekLabel = document.getElementById('prepWeekLabel');
  if (weekLabel) {
    var ws = new Date(weekStart + 'T12:00:00');
    var we = new Date(ws); we.setDate(ws.getDate() + 6);
    var monthNames = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
    weekLabel.textContent = 'Sem ' + ws.getDate() + ' ' + monthNames[ws.getMonth()] + ' - ' + we.getDate() + ' ' + monthNames[we.getMonth()];
  }

  document.getElementById('prepTimeUndo').style.display = logged ? 'inline-flex' : 'none';

  // Year progress: PREP punches dated in the year of the selected day
  var { data: allPrep } = await db.from('time_punches').select('notes, date')
    .eq('user_id', currentProfile.id).eq('punch_type', 'PREP')
    .gte('date', prepYear + '-01-01').lte('date', prepYear + '-12-31');
  var totalLogged = 0;
  (allPrep || []).forEach(function(p) {
    var match = (p.notes || '').match(/Hours:\s*([\d.]+)/);
    if (match) totalLogged += parseFloat(match[1]);
  });
  var yearProgress = document.getElementById('prepYearProgress');
  if (yearProgress) yearProgress.textContent = Math.round(totalLogged * 10) / 10 + 'h / ' + yearProfile.prep_time_yearly + 'h';

  // Check for missed weeks (smart: exclude holiday/school holiday weeks). The alert is always
  // about the CURRENT year, so when the selected day is in another year its PREP punches are
  // loaded apart.
  var currentYear = new Date().getFullYear();
  var currentYearPrep = allPrep || [];
  if (prepYear !== currentYear) {
    var cyRes = await db.from('time_punches').select('notes, date')
      .eq('user_id', currentProfile.id).eq('punch_type', 'PREP')
      .gte('date', currentYear + '-01-01').lte('date', currentYear + '-12-31');
    currentYearPrep = cyRes.data || [];
  }
  await checkMissedPrepWeeks(currentYearPrep);
}

// allPrepPunches: this user's PREP punches of the current year.
async function checkMissedPrepWeeks(allPrepPunches) {
  await ensureYearSettings();
  var year = new Date().getFullYear();
  var yearStart = year + '-01-01';
  var today = formatDate(new Date());
  var weeklyHours = Math.round((profileForYear(year).prep_time_yearly / DEFAULTS.WORKING_WEEKS_PER_YEAR) * 10) / 10;

  // Load school holidays
  var { data: schoolHols } = await db.from('school_holidays').select('*');
  var schoolHolidayDates = new Set();
  (schoolHols || []).forEach(function(h) {
    var cur = new Date(h.start_date + 'T12:00:00');
    var end = new Date(h.end_date + 'T12:00:00');
    while (cur <= end) {
      schoolHolidayDates.add(formatDate(cur));
      cur.setDate(cur.getDate() + 1);
    }
  });

  // Load teacher's approved holidays
  var { data: holidays } = await db.from('holiday_requests').select('start_date, end_date')
    .eq('user_id', currentProfile.id).eq('status', 'Approved');
  var teacherOffDates = new Set();
  (holidays || []).forEach(function(h) {
    var cur = new Date(h.start_date + 'T12:00:00');
    var end = new Date(h.end_date + 'T12:00:00');
    while (cur <= end) {
      teacherOffDates.add(formatDate(cur));
      cur.setDate(cur.getDate() + 1);
    }
  });

  // Build set of weeks that have PREP punches (by checking which Monday the punch date falls in)
  var loggedWeeks = new Set();
  allPrepPunches.forEach(function(p) {
    // Get the Monday of the week this PREP punch's date falls in
    if (p.date) {
      var d = new Date(p.date + 'T12:00:00');
      var day = d.getDay();
      var diff = d.getDate() - day + (day === 0 ? -6 : 1);
      var monday = new Date(d);
      monday.setDate(diff);
      loggedWeeks.add(formatDate(monday));
    }
    // Also check the Week: field in notes as fallback
    var match = (p.notes || '').match(/Week:\s*(\S+)/);
    if (match) {
      var wd = new Date(match[1] + 'T12:00:00');
      var wday = wd.getDay();
      var wdiff = wd.getDate() - wday + (wday === 0 ? -6 : 1);
      var wmonday = new Date(wd);
      wmonday.setDate(wdiff);
      loggedWeeks.add(formatDate(wmonday));
    }
  });

  // Iterate weeks from Jan 1 to current week
  var missedWeeks = [];
  var cur = new Date(year, 0, 1);
  // Move to first Monday
  while (cur.getDay() !== 1) cur.setDate(cur.getDate() + 1);

  var currentWeekStart = getWeekStart(today);

  while (formatDate(cur) <= currentWeekStart) {
    var ws = formatDate(cur);
    var we = new Date(cur); we.setDate(cur.getDate() + 4); // Friday

    // Check if this week has at least 1 working day (not school holiday AND not teacher off)
    var hasWorkingDay = false;
    var dayCheck = new Date(cur);
    for (var i = 0; i < 5; i++) { // Mon-Fri
      var ds = formatDate(dayCheck);
      if (!schoolHolidayDates.has(ds) && !teacherOffDates.has(ds) && ds <= today) {
        hasWorkingDay = true;
        break;
      }
      dayCheck.setDate(dayCheck.getDate() + 1);
    }

    // If eligible week and not logged and not current week (current week shown separately)
    if (hasWorkingDay && !loggedWeeks.has(ws) && ws !== currentWeekStart && ws >= yearStart) {
      missedWeeks.push(ws);
    }

    cur.setDate(cur.getDate() + 7);
  }

  // Show/hide missed alert
  var alertEl = document.getElementById('prepMissedAlert');
  var textEl = document.getElementById('prepMissedText');
  if (missedWeeks.length > 0) {
    alertEl.style.display = 'block';
    textEl.textContent = missedWeeks.length + ' semana' + (missedWeeks.length > 1 ? 's' : '') + ' sin registrar horas no lectivas (' + (missedWeeks.length * weeklyHours).toFixed(1) + 'h)';
    // Store for the list
    window._missedPrepWeeks = missedWeeks;
  } else {
    alertEl.style.display = 'none';
  }
}

function showMissedWeeks() {
  var listEl = document.getElementById('prepMissedList');
  if (!listEl || !window._missedPrepWeeks) return;

  if (listEl.style.display === 'block') {
    listEl.style.display = 'none';
    return;
  }

  var weeklyHours = Math.round((profileForYear(new Date().getFullYear()).prep_time_yearly / DEFAULTS.WORKING_WEEKS_PER_YEAR) * 10) / 10;
  var monthNames = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];

  var html = window._missedPrepWeeks.map(function(ws) {
    var d = new Date(ws + 'T12:00:00');
    var end = new Date(d); end.setDate(d.getDate() + 6);
    var label = d.getDate() + ' ' + monthNames[d.getMonth()] + ' - ' + end.getDate() + ' ' + monthNames[end.getMonth()];
    return '<div id="missedRow-' + ws + '" style="display:flex;align-items:center;justify-content:space-between;padding:10px 12px;background:#fff;border-radius:8px;margin-bottom:6px;border:1px solid #e0e7ff;transition:all 0.4s">' +
      '<span style="font-size:13px;color:var(--primary);font-weight:600">' + label + '</span>' +
      '<button id="missedBtn-' + ws + '" onclick="logMissedWeek(\'' + ws + '\')" style="padding:6px 14px;background:#f59e0b;color:#fff;border:none;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer;transition:all 0.3s;min-width:60px">' + weeklyHours + 'h</button>' +
    '</div>';
  }).join('');

  listEl.innerHTML = html;
  listEl.style.display = 'block';
}

async function logMissedWeek(weekStart) {
  await ensureYearSettings();
  // Hours of the year the week belongs to
  var weekYear = yearOfDate(weekStart);
  var weekProfile = profileForYear(weekYear);
  var weeklyHours = Math.round((weekProfile.prep_time_yearly / DEFAULTS.WORKING_WEEKS_PER_YEAR) * 10) / 10;
  var btn = document.getElementById('missedBtn-' + weekStart);
  var row = document.getElementById('missedRow-' + weekStart);

  // Disable button while saving
  if (btn) { btn.disabled = true; btn.textContent = '...'; }

  var { error } = await db.from('time_punches').insert({
    user_id: currentProfile.id,
    date: weekStart,
    time: '00:00:00',
    punch_type: 'PREP',
    notes: 'Week: ' + weekStart + ' | Hours: ' + weeklyHours
  });

  if (error) {
    showToast('Error: ' + error.message, 'error');
    if (btn) { btn.disabled = false; btn.textContent = weeklyHours + 'h'; }
    return;
  }

  // Turn green, show check
  if (btn) {
    btn.style.background = '#10b981';
    btn.textContent = '✓';
  }
  if (row) {
    row.style.borderColor = '#10b981';
    row.style.background = '#d1fae5';
  }

  // Fade out and remove after a moment
  setTimeout(function() {
    if (row) {
      row.style.opacity = '0';
      row.style.maxHeight = '0';
      row.style.padding = '0 12px';
      row.style.marginBottom = '0';
      row.style.overflow = 'hidden';
    }
    // Update missed list and alert
    if (window._missedPrepWeeks) {
      window._missedPrepWeeks = window._missedPrepWeeks.filter(function(w) { return w !== weekStart; });
      var alertEl = document.getElementById('prepMissedAlert');
      var textEl = document.getElementById('prepMissedText');
      if (window._missedPrepWeeks.length === 0) {
        alertEl.style.display = 'none';
        document.getElementById('prepMissedList').style.display = 'none';
      } else {
        textEl.textContent = window._missedPrepWeeks.length + ' semana' + (window._missedPrepWeeks.length > 1 ? 's' : '') + ' sin registrar horas no lectivas (' + (window._missedPrepWeeks.length * weeklyHours).toFixed(1) + 'h)';
      }
    }
    // Update year progress (it shows the year of the selected day: only when the week is in it)
    var yearProgress = document.getElementById('prepYearProgress');
    if (yearProgress && weekYear === yearOfDate(formatDate(selectedDate))) {
      var current = parseFloat(yearProgress.textContent) || 0;
      yearProgress.textContent = (current + weeklyHours).toFixed(1) + 'h / ' + weekProfile.prep_time_yearly + 'h';
    }
  }, 600);

  showToast('Semana registrada: ' + weeklyHours + 'h ✓');
}

async function togglePrepTime() {
  await ensureYearSettings();
  const dateStr = formatDate(selectedDate);
  const weekStart = getWeekStart(dateStr);
  // Same profile as the prep block: the settings of the selected day's year
  const weeklyHours = Math.round((profileForYear(yearOfDate(dateStr)).prep_time_yearly / DEFAULTS.WORKING_WEEKS_PER_YEAR) * 10) / 10;

  // Check if already logged
  const { data: existing } = await db
    .from('time_punches')
    .select('id')
    .eq('user_id', currentProfile.id)
    .eq('punch_type', 'PREP')
    .like('notes', `Week: ${weekStart}%`);

  if (existing && existing.length > 0) {
    showToast('Ya registrado esta semana', 'error');
    return;
  }

  const { error } = await db.from('time_punches').insert({
    user_id: currentProfile.id,
    date: dateStr,
    time: '00:00:00',
    punch_type: 'PREP',
    notes: `Week: ${weekStart} | Hours: ${weeklyHours}`
  });

  if (error) {
    showToast('Error: ' + error.message, 'error');
    return;
  }

  showToast(`Horas No Lectivas: ${weeklyHours}h ✓`);
  await loadPrepTimeStatus(dateStr);
}

async function undoPrepTime() {
  const dateStr = formatDate(selectedDate);
  const weekStart = getWeekStart(dateStr);

  const { error } = await db
    .from('time_punches')
    .delete()
    .eq('user_id', currentProfile.id)
    .eq('punch_type', 'PREP')
    .like('notes', `Week: ${weekStart}%`);

  if (error) {
    showToast('Error: ' + error.message, 'error');
    return;
  }

  showToast('Eliminado correctamente');
  await loadPrepTimeStatus(dateStr);
}

function getWeekStart(dateStr) {
  const d = new Date(dateStr);
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  const monday = new Date(d);
  monday.setDate(diff);
  return formatDate(monday);
}

// ========================================
// HOLIDAYS
// ========================================

async function loadHolidaySummary() {
  await ensureYearSettings();
  await ensureCarryover();
  const { data: holidays, error } = await db
    .from('holiday_requests')
    .select('*')
    .eq('user_id', currentProfile.id);

  if (error) {
    console.error('Error loading holidays:', error);
    return;
  }

  holidayRequestsCache = holidays || [];

  const summary = {
    annualUsed: 0, annualPending: 0,
    personalUsed: 0, personalPending: 0,
    schoolUsed: 0,
    medicalUsed: 0,
    medApptUsed: 0, medApptPending: 0,
    permisoUsed: 0,
    unpaidUsed: 0, unpaidPending: 0
  };

  // The balances are those of the current year: a request counts in the year of its start_date.
  // (The list below still shows every request.)
  var summaryYear = new Date().getFullYear();
  var summaryProfile = profileForYear(summaryYear);
  (holidays || []).forEach(h => {
    if (yearOfDate(h.start_date) !== summaryYear) return;
    const days = h.days || 0;
    if (h.type === 'Annual') h.status === 'Approved' ? summary.annualUsed += days : summary.annualPending += days;
    else if (h.type === 'Personal') h.status === 'Approved' ? summary.personalUsed += days : summary.personalPending += days;
    else if (h.type === 'School' && h.status === 'Approved') summary.schoolUsed += days;
    else if (h.type === 'Medical' && h.status === 'Approved') summary.medicalUsed += days;
    else if (h.type === 'MedAppt') h.status === 'Approved' ? summary.medApptUsed += days : summary.medApptPending += days;
    else if (h.type === 'Permiso' && h.status === 'Approved') summary.permisoUsed += days;
    else if (h.type === 'PermisoNoRet') h.status === 'Approved' ? summary.unpaidUsed += days : summary.unpaidPending += days;
  });

  // Vacaciones of the year + días traspasados into it (used first, from the approved days)
  var carry = carryoverForYear(summaryYear);
  var split = annualCarryoverSplit(summaryProfile.annual_days || DEFAULTS.ANNUAL_DAYS, carry, summary.annualUsed);
  const annualTotal = split.total;
  const personalTotal = summaryProfile.personal_days || DEFAULTS.PERSONAL_DAYS;
  const schoolTotal = summaryProfile.school_days || DEFAULTS.SCHOOL_DAYS;
  const medApptTotal = summaryProfile.med_appt_hours || DEFAULTS.MEDICAL_APPT_HOURS;

  const annualRemaining = annualTotal - summary.annualUsed - summary.annualPending;
  const personalRemaining = personalTotal - summary.personalUsed - summary.personalPending;
  const medApptRemaining = Math.round((medApptTotal - summary.medApptUsed - summary.medApptPending) * 100) / 100;

  // Summary stats
  document.getElementById('annualUsed').textContent = summary.annualUsed;
  document.getElementById('annualTotal').textContent = '/' + annualTotal;
  var carryNote = document.getElementById('annualCarryNote');
  if (carryNote) {
    if (split.carry > 0) {
      carryNote.textContent = '🔁 Vacaciones ' + summaryYear + ': te quedan ' + split.carryLeft + ' de ' + split.carry + ' días traspasados de ' +
        (summaryYear - 1) + ' y ' + split.normalLeft + ' de ' + split.annual + ' días del año. Se gastan primero los traspasados.';
      carryNote.style.display = '';
    } else {
      carryNote.textContent = '';
      carryNote.style.display = 'none';
    }
  }
  document.getElementById('personalUsed').textContent = summary.personalUsed;
  document.getElementById('personalTotal').textContent = '/' + personalTotal;
  document.getElementById('schoolUsed').textContent = summary.schoolUsed;
  document.getElementById('schoolTotal').textContent = '/' + schoolTotal;
  document.getElementById('medApptUsed').textContent = Math.round(summary.medApptUsed * 100) / 100;
  document.getElementById('medApptTotal').textContent = '/' + medApptTotal + 'h';

  // Puente days from config
  try {
    const puenteVal = await getConfigValue('PuenteDays');
    var puenteEl = document.getElementById('puenteDays');
    if (puenteEl && puenteVal) puenteEl.textContent = puenteVal;
  } catch (e) {}

  // Render requests list
  renderHolidayRequests(holidays || []);
}

function getDismissedRequestIds() {
  if (!currentProfile) return [];
  try {
    var raw = localStorage.getItem('dismissedRequests_' + currentProfile.id);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function dismissRequest(id) {
  if (!currentProfile) return;
  var dismissed = getDismissedRequestIds();
  if (dismissed.indexOf(id) === -1) {
    dismissed.push(id);
    localStorage.setItem('dismissedRequests_' + currentProfile.id, JSON.stringify(dismissed));
  }
  loadHolidaySummary();
}

function renderHolidayRequests(requests) {
  const container = document.getElementById('requestsList');
  const dismissed = getDismissedRequestIds();
  // Hide dismissed requests from employee view (they still exist in DB)
  const visible = requests.filter(function(r) { return dismissed.indexOf(r.id) === -1; });
  const sorted = [...visible].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

  if (!sorted.length) {
    container.innerHTML = '<div class="empty-state"><div class="empty-state-icon">📋</div><div class="empty-state-text">Sin solicitudes</div></div>';
    return;
  }

  container.innerHTML = sorted.map(r => {
    const typeConfig = HOLIDAY_TYPES[r.type] || { emoji: '📅', shortName: r.type, color: 'annual' };
    const statusClass = r.status.toLowerCase();
    const startDate = new Date(r.start_date).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
    const endDate = new Date(r.end_date).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
    // Only allow dismissing Approved/Rejected requests — keep Pending visible so the employee tracks them
    const canDismiss = r.status !== 'Pending';
    const amount = typeConfig.isHoursBased ? (r.days + 'h') : (r.days + ' día' + (r.days !== 1 ? 's' : ''));

    return `
      <div class="request-item ${statusClass}" style="position:relative">
        ${canDismiss ? `<button onclick="dismissRequest('${r.id}')" title="Ocultar de mi vista" aria-label="Ocultar" style="position:absolute;top:8px;right:10px;width:auto;height:auto;border:none;background:transparent;color:#94a3b8;font-size:14px;line-height:1;cursor:pointer;padding:2px;font-weight:400">✕</button>` : ''}
        <div class="request-header" style="${canDismiss ? 'padding-right:24px' : ''}">
          <span class="request-type">${typeConfig.emoji} ${typeConfig.shortName}</span>
          <span class="request-status ${statusClass}">${r.status === 'Approved' ? '✓ Aprobado' : r.status === 'Pending' ? '⏳ Pendiente' : '✗ Rechazado'}</span>
        </div>
        <div class="request-dates">${startDate} → ${endDate}</div>
        <div class="request-days">${amount}</div>
      </div>`;
  }).join('');
}

async function submitHolidayRequest() {
  const type = document.querySelector('.holiday-type-btn.selected')?.dataset.type;
  if (!type) { showToast('Selecciona un tipo', 'error'); return; }
  await ensureYearSettings();

  const reason = document.getElementById('holidayReason')?.value || '';

  if (type === 'MedAppt') {
    // Hour-based request
    var medDate = document.getElementById('medApptDate').value;
    var startTime = document.getElementById('medApptStartTime').value;
    var endTime = document.getElementById('medApptEndTime').value;
    if (!medDate) { showToast('Selecciona la fecha', 'error'); return; }
    if (!startTime || !endTime) { showToast('Selecciona el horario', 'error'); return; }
    var sh = startTime.split(':').map(Number);
    var eh = endTime.split(':').map(Number);
    var hours = (eh[0] * 60 + eh[1] - sh[0] * 60 - sh[1]) / 60;
    if (hours <= 0) { showToast('El horario fin debe ser posterior', 'error'); return; }
    hours = Math.round(hours * 10) / 10;

    const { error } = await db.from('holiday_requests').insert({
      user_id: currentProfile.id,
      start_date: medDate,
      end_date: medDate,
      days: hours,
      type: 'MedAppt',
      reason: startTime + ' → ' + endTime + (reason ? ' • ' + reason : ''),
      status: 'Pending'
    });
    if (error) { showToast('Error: ' + error.message, 'error'); return; }
    showToast('Visita Médica enviada: ' + startTime + ' → ' + endTime + ' (' + hours + 'h) ✓');
  } else if (type === 'Permiso') {
    // Permiso Retribuido (Art. 28): motive + date + hours (credited as worked)
    var motive = document.getElementById('permisoMotive').value;
    var pDate = document.getElementById('permisoDate').value;
    var pHours = parseFloat(document.getElementById('permisoHoursInput').value) || 0;
    if (!motive) { showToast('Selecciona el motivo', 'error'); return; }
    if (!pDate) { showToast('Selecciona la fecha', 'error'); return; }
    if (pHours <= 0) { showToast('Indica las horas previstas ese día', 'error'); return; }
    pHours = Math.round(pHours * 10) / 10;

    // Contingent check (distinct dates per motive in the year of the requested date)
    var motiveDef = (typeof PERMISO_MOTIVES !== 'undefined') ? PERMISO_MOTIVES.find(function(m){ return m.code === motive; }) : null;
    if (motiveDef && motiveDef.dayLimit != null) {
      var usedCounts = permisoUsedByMotive(yearOfDate(pDate));
      var usedDates = new Set();
      (holidayRequestsCache || []).forEach(function(h){
        if (h.type === 'Permiso' && h.permiso_motive === motive && h.status !== 'Rejected') usedDates.add(h.start_date);
      });
      // Only blocks if this is a NEW date beyond the limit
      if (!usedDates.has(pDate) && (usedCounts[motive] || 0) >= motiveDef.dayLimit) {
        showToast('Has agotado el contingente de "' + motiveDef.label + '" (' + motiveDef.dayLimit + ' días)', 'error');
        return;
      }
    }

    const { error } = await db.from('holiday_requests').insert({
      user_id: currentProfile.id,
      start_date: pDate,
      end_date: pDate,
      days: pHours,
      type: 'Permiso',
      permiso_motive: motive,
      reason: (motiveDef ? motiveDef.label : motive) + ': ' + pHours + 'h' + (reason ? ' • ' + reason : ''),
      status: 'Pending'
    });
    if (error) { showToast('Error: ' + error.message, 'error'); return; }
    showToast('Permiso retribuido enviado (' + pHours + 'h) ✓');
  } else {
    // Day-based request (Annual, Personal, Medical, PermisoNoRet)
    const startDate = document.getElementById('holidayStartDate').value;
    const endDate = document.getElementById('holidayEndDate').value;
    if (!startDate) { showToast('Selecciona la fecha', 'error'); return; }
    if (!endDate) { showToast('Selecciona la fecha fin', 'error'); return; }
    if (endDate < startDate) { showToast('La fecha fin debe ser posterior', 'error'); return; }
    if (type === 'PermisoNoRet' && !reason.trim()) { showToast('El motivo es obligatorio para Permiso No Retribuido', 'error'); return; }
    const days = calculateWorkingDays(startDate, endDate);

    // Contingent check for unpaid leave: the contingent and the used days of the year of the start date
    if (type === 'PermisoNoRet') {
      var unpaidYear = yearOfDate(startDate);
      var unpaidProfile = profileForYear(unpaidYear);
      var unpaidTotal = unpaidProfile.unpaid_days != null ? unpaidProfile.unpaid_days : 10;
      var unpaidUsed = (holidayRequestsCache || []).filter(function(h){ return h.type === 'PermisoNoRet' && h.status !== 'Rejected' && yearOfDate(h.start_date) === unpaidYear; })
        .reduce(function(s, h){ return s + (h.days || 0); }, 0);
      if (unpaidUsed + days > unpaidTotal) {
        showToast('Supera tu contingente de permiso no retribuido (' + unpaidTotal + ' días, te quedan ' + Math.max(0, unpaidTotal - unpaidUsed) + ')', 'error');
        return;
      }
    }

    const { error } = await db.from('holiday_requests').insert({
      user_id: currentProfile.id,
      start_date: startDate,
      end_date: endDate,
      days: days,
      type: type,
      reason: reason,
      status: 'Pending'
    });
    if (error) { showToast('Error: ' + error.message, 'error'); return; }
    showToast('Solicitud enviada ✓');
  }

  await loadHolidaySummary();
  // Reset form
  document.querySelectorAll('.holiday-type-btn').forEach(b => b.classList.remove('selected'));
  document.getElementById('holidayStartDate').value = '';
  document.getElementById('holidayEndDate').value = '';
  document.getElementById('medApptDate').value = '';
  if (document.getElementById('permisoDate')) document.getElementById('permisoDate').value = '';
  document.getElementById('dateRangeGroup').style.display = 'block';
  document.getElementById('medApptGroup').style.display = 'none';
  if (document.getElementById('permisoGroup')) document.getElementById('permisoGroup').style.display = 'none';
  var descEl = document.getElementById('selectedTypeDesc');
  if (descEl) { descEl.textContent = ''; descEl.style.display = 'none'; }
  var labelEl = document.getElementById('selectedTypeLabel');
  if (labelEl) labelEl.textContent = '';
}

function calculateWorkingDays(startDate, endDate) {
  // Count natural/calendar days (including weekends) — vacaciones are natural days
  const start = new Date(startDate);
  const end = new Date(endDate);
  return Math.floor((end - start) / (24 * 60 * 60 * 1000)) + 1;
}

// ========================================
// PROGRESS
// ========================================

async function loadProgress() {
  try {
  await ensureYearSettings();
  const year = new Date().getFullYear();
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  const today = formatDate(new Date());
  // This year's settings (leave days, contract dates, rate, adjustment)
  const yearProfile = profileForYear(year);

  // Get all punches for the year
  const { data: punches } = await db
    .from('time_punches')
    .select('date, time, punch_type')
    .eq('user_id', currentProfile.id)
    .in('punch_type', ['IN', 'OUT'])
    .gte('date', yearStart)
    .lte('date', today);

  const totalHours = calculateTotalHours(punches || []);

  // Load school holidays for accurate working days
  const { data: schoolHolidays } = await db.from('school_holidays').select('*');
  const schoolHolidayDates = new Set();
  (schoolHolidays || []).forEach(function(h) {
    var cur = new Date(h.start_date + 'T12:00:00');
    var end = new Date(h.end_date + 'T12:00:00');
    while (cur <= end) {
      var ds = cur.getFullYear() + '-' + String(cur.getMonth() + 1).padStart(2, '0') + '-' + String(cur.getDate()).padStart(2, '0');
      if (ds >= yearStart && ds <= year + '-12-31') schoolHolidayDates.add(ds);
      cur.setDate(cur.getDate() + 1);
    }
  });

  // Load approved holidays for this user (non-Medical)
  const { data: holidays } = await db.from('holiday_requests').select('*')
    .eq('user_id', currentProfile.id).eq('status', 'Approved');

  // Build teacher holiday dates (full-day leave only). Exclude hours-based partial absences
  // (Medical handled separately; MedAppt + Permiso are credited as worked hours instead).
  var teacherHolidayDates = new Set();
  (holidays || []).forEach(function(h) {
    if (h.type === 'Medical' || h.type === 'MedAppt' || h.type === 'Permiso') return;
    var cur = new Date(h.start_date + 'T12:00:00');
    var end = new Date(h.end_date + 'T12:00:00');
    while (cur <= end) {
      var ds = cur.getFullYear() + '-' + String(cur.getMonth() + 1).padStart(2, '0') + '-' + String(cur.getDate()).padStart(2, '0');
      if (ds >= yearStart && ds <= year + '-12-31') teacherHolidayDates.add(ds);
      cur.setDate(cur.getDate() + 1);
    }
  });

  // Precompute working days (same logic as admin.js)
  var now = new Date(); now.setHours(0, 0, 0, 0);
  var ys = new Date(year, 0, 1); var ye = new Date(year, 11, 31);
  var allWD = new Set(), passedWD = new Set(), allCount = 0, passedCount = 0;
  var cur = new Date(ys); cur.setHours(0, 0, 0, 0);
  while (cur <= ye) {
    var dow = cur.getDay();
    var ds = cur.getFullYear() + '-' + String(cur.getMonth() + 1).padStart(2, '0') + '-' + String(cur.getDate()).padStart(2, '0');
    if (dow !== 0 && dow !== 6 && !schoolHolidayDates.has(ds)) {
      allWD.add(ds); allCount++;
      if (cur <= now) { passedWD.add(ds); passedCount++; }
    }
    cur.setDate(cur.getDate() + 1);
  }

  // Teacher progress (same as admin getTeacherProgress)
  var nominalYearly = yearProfile.expected_yearly_hours || DEFAULTS.EXPECTED_YEARLY_HOURS;
  var expectedYearly = nominalYearly;
  var progressTarget = progressTargetHours(yearProfile, DEFAULTS.EXPECTED_YEARLY_HOURS);
  var annualDays = yearProfile.annual_days || DEFAULTS.ANNUAL_DAYS;
  var personalDays = yearProfile.personal_days || DEFAULTS.PERSONAL_DAYS;
  var schoolDays = yearProfile.school_days || DEFAULTS.SCHOOL_DAYS;
  var allocatedDays = Math.max(0, annualDays - 3) + personalDays + schoolDays;

  // Partial-year contract: exclude working days outside [contract_start, contract_end] and
  // prorate the yearly target + holiday allocation to that window (mirrors getTeacherProgress).
  var contractStart = yearProfile.contract_start || null;
  var contractEnd = yearProfile.contract_end || null;
  var outsideContract = function(d) {
    return (contractStart && d < contractStart) || (contractEnd && d > contractEnd);
  };
  var windowFraction = 1;
  var fullAllCount = allCount;
  if (contractStart || contractEnd) {
    var outAll = 0, outPassed = 0;
    allWD.forEach(function(d) { if (outsideContract(d)) outAll++; });
    passedWD.forEach(function(d) { if (outsideContract(d)) outPassed++; });
    allCount = Math.max(0, allCount - outAll);
    passedCount = Math.max(0, passedCount - outPassed);
    windowFraction = fullAllCount > 0 ? allCount / fullAllCount : 1;
    // allocatedDays is NOT prorated here — the stored leave days are already the real
    // entitlement for this contract period (prorated in the admin settings modal).
    // The yearly targets are prorated to the window below (computeJornadaTargets).
  }

  var holidaysTakenOnPassed = 0;
  teacherHolidayDates.forEach(function(ds) {
    if (outsideContract(ds)) return;
    if (allWD.has(ds) && passedWD.has(ds)) holidaysTakenOnPassed++;
  });

  var totalWorkingDays = Math.max(0, allCount - allocatedDays);
  var passedWorkingDays = Math.max(0, passedCount - holidaysTakenOnPassed);
  var progressRatio = totalWorkingDays > 0 ? passedWorkingDays / totalWorkingDays : 0;

  // Jornada changes up to the end of this year (own rows only, via RLS)
  const segRes = await db.from('jornada_segments').select('valid_from, yearly_hours')
    .eq('profile_id', currentProfile.id).order('valid_from');
  if (segRes.error) throw segRes.error;
  var jt = computeJornadaTargets({ profile: yearProfile, segments: jornadaSegmentsForYear(segRes.data || [], year), fallback: DEFAULTS.EXPECTED_YEARLY_HOURS,
    allWorkingDays: allWD, passedWorkingDays: passedWD, holidayDates: teacherHolidayDates,
    contractStart: contractStart, contractEnd: contractEnd, windowFraction: windowFraction,
    totalWorkingDays: totalWorkingDays, progressRatio: progressRatio, todayStr: today });
  expectedYearly = jt.expectedYearly;
  progressTarget = jt.progressTarget;

  // Medical hours (each baja day credited at its segment's rate)
  var medicalHours = 0;
  (holidays || []).filter(function(h) { return h.type === 'Medical'; }).forEach(function(h) {
    var mStart = h.start_date > yearStart ? h.start_date : yearStart;
    var mEnd = h.end_date < today ? h.end_date : today;
    if (mStart <= mEnd) {
      medicalHours += jt.creditForRange(mStart, mEnd, schoolHolidayDates);
    }
  });

  // Paid hours dated in this year
  const { data: paidData } = await db.from('paid_hours').select('hours, date').eq('user_id', currentProfile.id);
  var paidTotal = (paidData || []).reduce(function(s, p) {
    var pd = p.date || '';
    return (pd >= yearStart && pd <= yearEnd) ? s + (parseFloat(p.hours) || 0) : s;
  }, 0);

  // Hours-based paid absences credited as worked time: Visita Médica + Permiso Retribuido,
  // dated from 1 January to today (same bound as the admin panel)
  var creditedInRange = function(type, from, to) {
    return (holidays || []).filter(function(h) {
      var hd = h.start_date || '';
      return h.type === type && hd >= from && hd <= to;
    }).reduce(function(s, h) { return s + (parseFloat(h.days) || 0); }, 0);
  };
  var medApptHours = creditedInRange('MedAppt', yearStart, today);
  var permisoHours = creditedInRange('Permiso', yearStart, today);

  var adjustedTotal = totalHours - paidTotal + medicalHours + medApptHours + permisoHours;
  var expectedToDate = jt.expectedToDate;
  // Percentage measured against the (possibly softened) progress target
  var progressDenom = jt.progressDenom;
  var percent = progressDenom > 0 ? (adjustedTotal / progressDenom) * 100 : 0;

  // ----- Monthly card: progress of the current month -----
  // Target = sum over the month's available working days (weekday, not a festivo, inside the
  // contract, not on approved full-day leave) of that day's hours per working day: the same
  // per-day rate the annual figure uses. Net hours follow the annual rule: worked - paid hours
  // dated in the month + credited baja / visita médica / permiso retribuido.
  var monthNames = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
    'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  var nowDate = new Date();
  var monthStart = formatDate(new Date(nowDate.getFullYear(), nowDate.getMonth(), 1));
  var monthEnd = formatDate(new Date(nowDate.getFullYear(), nowDate.getMonth() + 1, 0));
  var yesterday = formatDate(new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 1));
  var winStart = (contractStart && contractStart > monthStart) ? contractStart : monthStart;
  var winEnd = (contractEnd && contractEnd < monthEnd) ? contractEnd : monthEnd;
  var monthExclude = new Set(schoolHolidayDates);
  teacherHolidayDates.forEach(function(d) { monthExclude.add(d); });
  var noTarget = { expected: 0, denom: 0 };
  // Whole month: the bar fills against it. Up to yesterday: the pace (colour) is measured against it,
  // so nobody reads "behind" in the morning before punching out.
  var monthFull = winStart <= winEnd ? jt.periodExpected(winStart, winEnd, monthExclude) : noTarget;
  var toDateEnd = winEnd < yesterday ? winEnd : yesterday;
  var monthToDate = winStart <= toDateEnd ? jt.periodExpected(winStart, toDateEnd, monthExclude) : noTarget;

  var monthWorked = calculateTotalHours((punches || []).filter(function(p) { return p.date >= monthStart && p.date <= today; }));
  var monthPaid = (paidData || []).reduce(function(s, p) {
    var pd = p.date || '';
    return (pd >= monthStart && pd <= monthEnd) ? s + (parseFloat(p.hours) || 0) : s;
  }, 0);
  var monthCredit = 0;
  (holidays || []).filter(function(h) { return h.type === 'Medical'; }).forEach(function(h) {
    var mStart = h.start_date > monthStart ? h.start_date : monthStart;
    var mEnd = h.end_date < today ? h.end_date : today;
    if (mStart <= mEnd) monthCredit += jt.creditForRange(mStart, mEnd, schoolHolidayDates);
  });
  monthCredit += creditedInRange('MedAppt', monthStart, today) + creditedInRange('Permiso', monthStart, today);
  var monthNet = monthWorked - monthPaid + monthCredit;
  var monthPercent = monthFull.denom > 0 ? Math.round((monthNet / monthFull.denom) * 100) : 0;
  var monthPace = monthToDate.denom > 0 ? Math.round((monthNet / monthToDate.denom) * 100) : 100;
  var monthStatus = monthPace >= 98 ? 'on-track' : monthPace >= 80 ? 'warning' : 'behind';

  var monthTitleEl = document.getElementById('monthProgressTitle');
  var monthHoursEl = document.getElementById('monthProgressHours');
  var monthBarEl = document.getElementById('monthProgressBar');
  var monthPercentEl = document.getElementById('monthProgressPercent');
  var monthExpectedEl = document.getElementById('monthProgressExpected');
  if (monthTitleEl) monthTitleEl.textContent = 'Progreso de ' + monthNames[nowDate.getMonth()];
  if (monthHoursEl) monthHoursEl.textContent = monthNet.toFixed(1) + 'h / ' + Math.round(monthFull.expected) + 'h';
  if (monthBarEl) {
    monthBarEl.style.width = Math.min(Math.max(monthPercent, 0), 100) + '%';
    monthBarEl.className = 'progress-bar ' + monthStatus;
  }
  if (monthPercentEl) {
    monthPercentEl.textContent = monthPercent + '%';
    monthPercentEl.className = 'progress-percent ' + monthStatus;
  }
  if (monthExpectedEl) monthExpectedEl.textContent = Math.round(monthToDate.expected) + 'h esperadas hasta ayer';

  // ----- Annual figures: the small line under the monthly bar (same numbers as before) -----
  const annualLabel = document.getElementById('annualProgressLabel');
  const progressPercent = document.getElementById('progressPercent');
  const progressHours = document.getElementById('progressHours');
  const progressExpected = document.getElementById('progressExpected');

  var roundedPercent = Math.round(percent);
  const status = roundedPercent >= 98 ? 'on-track' : roundedPercent >= 80 ? 'warning' : 'behind';
  if (annualLabel) annualLabel.textContent = 'Año ' + year;
  if (progressPercent) {
    progressPercent.textContent = roundedPercent + '%';
    progressPercent.className = 'progress-percent ' + status;
  }
  if (progressHours) progressHours.textContent = adjustedTotal.toFixed(1) + 'h / ' + Math.round(expectedYearly) + 'h';
  if (progressExpected) progressExpected.textContent = Math.round(expectedToDate) + 'h esperadas';
  } catch (err) {
    console.error('Error loading progress:', err);
  }
}

function calculateTotalHours(punches) {
  const byDate = {};
  punches.forEach(p => {
    if (!byDate[p.date]) byDate[p.date] = [];
    byDate[p.date].push(p);
  });

  let total = 0;
  Object.values(byDate).forEach(dayPunches => {
    total += calculateDayHours(dayPunches);
  });
  return total;
}

function dayOfYear(d) {
  const start = new Date(d.getFullYear(), 0, 0);
  const diff = d - start;
  return Math.floor(diff / (1000 * 60 * 60 * 24));
}

// ========================================
// CONFIG HELPER
// ========================================

async function getConfigValue(key) {
  const { data } = await db
    .from('app_config')
    .select('value')
    .eq('key', key)
    .single();
  return data?.value || null;
}

// ========================================
// UI HELPERS
// ========================================

function prevDay() {
  const d = new Date(selectedDate);
  d.setDate(d.getDate() - 1);
  loadDay(d);
}

function nextDay() {
  if (isToday(selectedDate)) return;
  const d = new Date(selectedDate);
  d.setDate(d.getDate() + 1);
  loadDay(d);
}

function openEditPunch(id, time, notes) {
  document.getElementById('editPunchId').value = id;
  document.getElementById('editTimeInput').value = time;
  document.getElementById('editOverlay').classList.add('active');
}

function confirmDeletePunch(id) {
  // Build a modal asking for a deletion reason
  var overlay = document.getElementById('editOverlay');
  var modal = overlay ? overlay.querySelector('.edit-modal, [class*="modal"]') : null;

  // Use a simple inline prompt modal — reuse the edit overlay since it's already available
  var existing = document.getElementById('deletePunchOverlay');
  if (existing) existing.remove();

  var modalHtml =
    '<div class="overlay active" id="deletePunchOverlay" style="display:flex;align-items:center;justify-content:center;position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.5);z-index:3000" onclick="if(event.target===this)closeDeletePunchModal()">' +
      '<div style="background:#fff;border-radius:16px;padding:24px;max-width:440px;width:90%;box-shadow:0 20px 50px rgba(0,0,0,0.3)" onclick="event.stopPropagation()">' +
        '<div style="text-align:center;margin-bottom:18px">' +
          '<div style="font-size:42px;margin-bottom:8px">⚠️</div>' +
          '<div style="font-size:17px;font-weight:700;color:#ef4444;margin-bottom:6px">¿Eliminar este fichaje?</div>' +
          '<div style="color:#64748b;font-size:13px">Esta acción se registrará en el log de auditoría.</div>' +
        '</div>' +
        '<div style="margin-bottom:16px">' +
          '<label style="display:block;font-size:13px;font-weight:600;color:#334155;margin-bottom:6px">Motivo <span style="color:#ef4444">*</span></label>' +
          '<textarea id="deletePunchReasonInput" rows="3" placeholder="Explica por qué eliminas este fichaje..." style="width:100%;padding:10px 12px;border:2px solid #e2e8f0;border-radius:10px;font-size:14px;font-family:inherit;resize:vertical;min-height:70px;box-sizing:border-box"></textarea>' +
        '</div>' +
        '<div style="display:flex;gap:10px">' +
          '<button onclick="deletePunch(\'' + id + '\')" style="flex:1;padding:12px;background:#ef4444;color:#fff;border:none;border-radius:10px;font-weight:600;font-size:14px;cursor:pointer">Eliminar</button>' +
          '<button onclick="closeDeletePunchModal()" style="flex:1;padding:12px;background:#f1f5f9;color:#334155;border:none;border-radius:10px;font-weight:600;font-size:14px;cursor:pointer">Cancelar</button>' +
        '</div>' +
      '</div>' +
    '</div>';

  document.body.insertAdjacentHTML('beforeend', modalHtml);
  setTimeout(function() {
    var ta = document.getElementById('deletePunchReasonInput');
    if (ta) ta.focus();
  }, 100);
}

function closeDeletePunchModal() {
  var o = document.getElementById('deletePunchOverlay');
  if (o) o.remove();
}

function closeEditModal() {
  document.getElementById('editOverlay').classList.remove('active');
  closeDeletePunchModal();
}

function switchTab(tab) {
  document.querySelectorAll('.main-tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));

  document.getElementById('tab' + tab.charAt(0).toUpperCase() + tab.slice(1)).classList.add('active');
  document.getElementById(tab + 'Tab').classList.add('active');

  if (tab === 'holidays') loadHolidaySummary();
}

function selectHolidayType(btn, type) {
  var label = document.getElementById('selectedTypeLabel');
  var desc = document.getElementById('selectedTypeDesc');
  var dateGroup = document.getElementById('dateRangeGroup');
  var medApptGroup = document.getElementById('medApptGroup');
  var permisoGroup = document.getElementById('permisoGroup');

  // Deselect if clicking the active one
  if (btn.classList.contains('selected')) {
    btn.classList.remove('selected');
    if (label) label.textContent = '';
    if (desc) { desc.textContent = ''; desc.style.display = 'none'; }
    dateGroup.style.display = 'block';
    medApptGroup.style.display = 'none';
    permisoGroup.style.display = 'none';
    return;
  }
  document.querySelectorAll('.holiday-type-btn').forEach(b => b.classList.remove('selected'));
  btn.classList.add('selected');

  var info = (typeof HOLIDAY_TYPES !== 'undefined' && HOLIDAY_TYPES[type]) ? HOLIDAY_TYPES[type] : null;
  if (label) label.textContent = info ? info.name : type;
  if (desc) {
    if (info && info.description) { desc.textContent = info.description; desc.style.display = 'block'; }
    else { desc.textContent = ''; desc.style.display = 'none'; }
  }

  // Show the right input group
  dateGroup.style.display = (type === 'MedAppt' || type === 'Permiso') ? 'none' : 'block';
  medApptGroup.style.display = type === 'MedAppt' ? 'block' : 'none';
  permisoGroup.style.display = type === 'Permiso' ? 'block' : 'none';

  if (type === 'Permiso') {
    populatePermisoMotives();
  }

  // End-date field shown for all day-based types (Annual, Personal, Medical, PermisoNoRet)
  var endDateGroup = document.getElementById('endDateGroup');
  if (endDateGroup) endDateGroup.style.display = 'block';

  // Reason required for Permiso and PermisoNoRet
  var reasonEl = document.getElementById('holidayReason');
  if (reasonEl) {
    if (info && info.requiresReason) {
      reasonEl.placeholder = 'Motivo (obligatorio)';
      if (reasonEl.previousElementSibling) reasonEl.previousElementSibling.textContent = 'Motivo *';
    } else {
      reasonEl.placeholder = 'Motivo de la solicitud...';
      if (reasonEl.previousElementSibling) reasonEl.previousElementSibling.textContent = 'Motivo (opcional)';
    }
  }
}

// Count distinct dates already used per Permiso motive in a year (approved + pending).
// year: optional, defaults to the current year.
function permisoUsedByMotive(year) {
  var used = {};
  if (!year) year = new Date().getFullYear();
  (holidayRequestsCache || []).forEach(function(h) {
    if (h.type !== 'Permiso' || !h.permiso_motive) return;
    if (h.status === 'Rejected') return;
    if ((h.start_date || '').slice(0, 4) !== String(year)) return;
    if (!used[h.permiso_motive]) used[h.permiso_motive] = new Set();
    used[h.permiso_motive].add(h.start_date);
  });
  var counts = {};
  Object.keys(used).forEach(function(k) { counts[k] = used[k].size; });
  return counts;
}

function populatePermisoMotives() {
  var sel = document.getElementById('permisoMotive');
  if (!sel || typeof PERMISO_MOTIVES === 'undefined') return;
  var used = permisoUsedByMotive();
  sel.innerHTML = PERMISO_MOTIVES.map(function(m) {
    var label = m.code + ') ' + m.label;
    if (m.dayLimit != null) {
      var left = Math.max(0, m.dayLimit - (used[m.code] || 0));
      label += ' — ' + left + '/' + m.dayLimit + ' días';
    } else {
      label += ' — tiempo indispensable';
    }
    return '<option value="' + m.code + '">' + label + '</option>';
  }).join('');
  onPermisoMotiveChange();
}

function onPermisoMotiveChange() {
  var sel = document.getElementById('permisoMotive');
  var infoEl = document.getElementById('permisoMotiveInfo');
  if (!sel || !infoEl || typeof PERMISO_MOTIVES === 'undefined') return;
  var m = PERMISO_MOTIVES.find(function(x) { return x.code === sel.value; });
  if (!m) { infoEl.textContent = ''; return; }
  var used = permisoUsedByMotive();
  if (m.dayLimit != null) {
    var left = Math.max(0, m.dayLimit - (used[m.code] || 0));
    infoEl.textContent = 'Contingente: ' + m.dayLimit + ' días/año. Te quedan ' + left + '.' + (m.note ? ' (' + m.note + ')' : '');
  } else {
    infoEl.textContent = 'Sin límite fijo: ' + (m.note || 'tiempo indispensable') + '.';
  }
}

function updateMedApptHours() {
  var startTime = document.getElementById('medApptStartTime').value;
  var endTime = document.getElementById('medApptEndTime').value;
  var preview = document.getElementById('medApptHoursPreview');
  if (!startTime || !endTime) { preview.textContent = '0h'; return; }
  var sh = startTime.split(':').map(Number);
  var eh = endTime.split(':').map(Number);
  var hours = (eh[0] * 60 + eh[1] - sh[0] * 60 - sh[1]) / 60;
  if (hours <= 0) hours = 0;
  preview.textContent = (Math.round(hours * 10) / 10) + 'h';
}

function setCurrentTime() {
  const now = new Date();
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  document.getElementById('timeInput').value = h + ':' + m;
}

// ========================================
// INCOMPLETE PUNCH DETECTION
// ========================================
// Flags days (current year or the last 60 days, whichever starts earlier, up to today) where the
// number of IN punches doesn't match the number of OUT punches — i.e. a missing entrada/salida.
// The 60 days keep late-December days in the banner after 1 January.

async function checkIncompletePunches() {
  var bannerEl = document.getElementById('incompleteBanner');
  if (!bannerEl || !currentProfile) return;

  var year = new Date().getFullYear();
  var yearStart = year + '-01-01';
  var today = formatDate(new Date());
  var sixtyDaysAgo = new Date();
  sixtyDaysAgo.setDate(sixtyDaysAgo.getDate() - 60);
  var scanStart = formatDate(sixtyDaysAgo) < yearStart ? formatDate(sixtyDaysAgo) : yearStart;

  // Scan prior days from scanStart. Today is excluded on purpose: a person
  // who has clocked IN but not yet OUT is legitimately "incomplete" mid-shift — flagging
  // it would be a false alarm. A truly forgotten punch from today surfaces tomorrow.
  var { data: punches, error } = await db
    .from('time_punches')
    .select('date, punch_type')
    .eq('user_id', currentProfile.id)
    .in('punch_type', ['IN', 'OUT'])
    .gte('date', scanStart)
    .lt('date', today);

  if (error) {
    console.error('Error checking incomplete punches:', error);
    bannerEl.style.display = 'none';
    return;
  }

  // Count IN vs OUT per date
  var byDate = {};
  (punches || []).forEach(function(p) {
    if (!byDate[p.date]) byDate[p.date] = { in: 0, out: 0 };
    if (p.punch_type === 'IN') byDate[p.date].in++;
    else if (p.punch_type === 'OUT') byDate[p.date].out++;
  });

  // Flag days where #IN !== #OUT
  var incompleteDays = Object.keys(byDate)
    .filter(function(ds) { return byDate[ds].in !== byDate[ds].out; })
    .sort();

  // Expose for the calendar marker
  window._incompleteDaysSet = new Set(incompleteDays);

  if (!incompleteDays.length) {
    bannerEl.style.display = 'none';
    // Repaint calendar if open so any cleared markers disappear
    if (document.getElementById('calendarOverlay').classList.contains('active')) renderCalendar();
    return;
  }

  // Teachers can't edit frozen days; flag those as read-only in the list
  var freezeDate = await getConfigValue('FreezeDate');
  var isAdmin = hasAdminPanelAccess(currentProfile);

  var n = incompleteDays.length;
  document.getElementById('incompleteText').textContent =
    'Tienes ' + n + ' día' + (n > 1 ? 's' : '') + ' con un fichaje incompleto';

  var monthNames = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
  var listHtml = incompleteDays.map(function(ds) {
    var d = new Date(ds + 'T12:00:00');
    var label = d.getDate() + ' ' + monthNames[d.getMonth()] + ' ' + d.getFullYear();
    var c = byDate[ds];
    var detail = c.in + ' entrada' + (c.in !== 1 ? 's' : '') + ' · ' + c.out + ' salida' + (c.out !== 1 ? 's' : '');
    var frozen = !isAdmin && freezeDate && ds <= freezeDate;
    var rightHtml = frozen
      ? '<span style="font-size:12px;color:#94a3b8" title="Día congelado, no editable">🔒</span>'
      : '<button onclick="goToIncompleteDay(\'' + ds + '\')" style="padding:6px 14px;background:#f97316;color:#fff;border:none;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer">Corregir ›</button>';
    return '<div style="display:flex;align-items:center;justify-content:space-between;padding:10px 12px;background:#fff;border-radius:8px;margin-bottom:6px;border:1px solid #fed7aa">' +
        '<div>' +
          '<div style="font-size:13px;color:#9a3412;font-weight:600">' + label + '</div>' +
          '<div style="font-size:11px;color:#b45309;margin-top:1px">' + detail + '</div>' +
        '</div>' +
        rightHtml +
      '</div>';
  }).join('');

  document.getElementById('incompleteList').innerHTML = listHtml;
  bannerEl.style.display = 'block';

  // Keep the calendar marker in sync if it's open
  if (document.getElementById('calendarOverlay').classList.contains('active')) renderCalendar();
}

function toggleIncompleteList() {
  var listEl = document.getElementById('incompleteList');
  var chevron = document.getElementById('incompleteChevron');
  if (!listEl) return;
  var open = listEl.style.display === 'block';
  listEl.style.display = open ? 'none' : 'block';
  if (chevron) chevron.style.transform = open ? 'rotate(0deg)' : 'rotate(180deg)';
}

function goToIncompleteDay(ds) {
  // Make sure we're on the Fichaje tab, then open that day
  switchTab('hours');
  loadDay(new Date(ds + 'T12:00:00'));
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ========================================
// CALENDAR
// ========================================

var calendarDate = new Date();
var holidayRequestsCache = [];
var calendarPunchedDays = {};
var calendarSchoolHolidays = {};
var calendarTeacherHolidays = {};

function openCalendar() {
  calendarDate = new Date(selectedDate);
  loadCalendarMonth();
  document.getElementById('calendarOverlay').classList.add('active');
}

function closeCalendar() {
  document.getElementById('calendarOverlay').classList.remove('active');
}

// Close on backdrop click
document.addEventListener('click', function(e) {
  var overlay = document.getElementById('calendarOverlay');
  if (e.target === overlay) closeCalendar();
});

function calendarChangeMonth(dir) {
  if (dir > 0) {
    // Allow navigating up to 12 months into the future (to see upcoming vacations/holidays)
    var next = new Date(calendarDate.getFullYear(), calendarDate.getMonth() + 1, 1);
    var today = new Date();
    var maxFuture = new Date(today.getFullYear(), today.getMonth() + 13, 0);
    if (next > maxFuture) return;
  }
  calendarDate.setMonth(calendarDate.getMonth() + dir);
  loadCalendarMonth();
}

async function loadCalendarMonth() {
  var y = calendarDate.getFullYear();
  var m = calendarDate.getMonth() + 1;
  var monthNames = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
  var nowDate = new Date();
  var isCurrentMonth = y === nowDate.getFullYear() && m === nowDate.getMonth() + 1;
  var monthEl = document.getElementById('calendarMonth');
  monthEl.innerHTML = monthNames[m - 1] + ' ' + y +
    (isCurrentMonth ? '' : ' <span style="font-size:11px;color:#3b82f6;margin-left:6px;text-decoration:underline">↺ Hoy</span>');
  monthEl.style.cursor = isCurrentMonth ? 'default' : 'pointer';
  monthEl.title = isCurrentMonth ? '' : 'Volver al mes actual';
  monthEl.onclick = isCurrentMonth ? null : function() { calendarDate = new Date(); loadCalendarMonth(); };

  // Disable next button only when we're at the 12-month future limit
  var today = new Date();
  var maxFuture = new Date(today.getFullYear(), today.getMonth() + 12, 1);
  var currentView = new Date(y, m - 1, 1);
  document.getElementById('calendarNextMonthBtn').disabled = currentView >= maxFuture;

  var startDate = y + '-' + String(m).padStart(2, '0') + '-01';
  var daysInMonth = new Date(y, m, 0).getDate();
  var endDate = y + '-' + String(m).padStart(2, '0') + '-' + String(daysInMonth).padStart(2, '0');

  // Load punched days
  var { data: punches } = await db.from('time_punches').select('date')
    .eq('user_id', currentProfile.id).in('punch_type', ['IN', 'OUT'])
    .gte('date', startDate).lte('date', endDate);
  calendarPunchedDays = {};
  (punches || []).forEach(function(p) {
    calendarPunchedDays[p.date] = (calendarPunchedDays[p.date] || 0) + 1;
  });

  // Load school holidays
  var { data: schoolHols } = await db.from('school_holidays').select('*');
  calendarSchoolHolidays = {};
  (schoolHols || []).forEach(function(h) {
    var cur = new Date(h.start_date + 'T12:00:00');
    var end = new Date(h.end_date + 'T12:00:00');
    while (cur <= end) {
      calendarSchoolHolidays[formatDate(cur)] = h.name;
      cur.setDate(cur.getDate() + 1);
    }
  });

  // Load teacher holidays
  var { data: holidays } = await db.from('holiday_requests').select('*')
    .eq('user_id', currentProfile.id).eq('status', 'Approved')
    .lte('start_date', endDate).gte('end_date', startDate);
  calendarTeacherHolidays = {};
  (holidays || []).forEach(function(h) {
    var cur = new Date(h.start_date + 'T12:00:00');
    var end = new Date(h.end_date + 'T12:00:00');
    while (cur <= end) {
      var ds = formatDate(cur);
      if (ds >= startDate && ds <= endDate) {
        calendarTeacherHolidays[ds] = h.type;
      }
      cur.setDate(cur.getDate() + 1);
    }
  });

  renderCalendar();
}

function renderCalendar() {
  var y = calendarDate.getFullYear();
  var m = calendarDate.getMonth();
  var first = new Date(y, m, 1);
  var last = new Date(y, m + 1, 0);
  // Monday-first week: convert Sun=0..Sat=6 to Mon=0..Sun=6
  var startDay = first.getDay();
  startDay = (startDay === 0 ? 6 : startDay - 1);
  var todayStr = formatDate(new Date());
  var selStr = formatDate(selectedDate);

  var html = '';
  ['L','M','X','J','V','S','D'].forEach(function(n) {
    html += '<div class="calendar-day-header">' + n + '</div>';
  });
  for (var i = 0; i < startDay; i++) html += '<div class="calendar-day empty"></div>';

  for (var d = 1; d <= last.getDate(); d++) {
    var date = new Date(y, m, d);
    var ds = formatDate(date);
    var isFut = date > new Date();
    var isSchoolHol = calendarSchoolHolidays[ds];
    var teacherHolType = calendarTeacherHolidays[ds];
    var hasP = calendarPunchedDays[ds] > 0;
    var isIncomplete = window._incompleteDaysSet && window._incompleteDaysSet.has(ds);

    var cls = ['calendar-day'];
    if (ds === todayStr) cls.push('today');
    if (ds === selStr) cls.push('selected');
    if (isFut) cls.push('future');

    if (teacherHolType) {
      var holClass = teacherHolType === 'School' ? 'holiday-school-day' : 'holiday-' + teacherHolType.toLowerCase();
      cls.push(holClass);
    } else if (isIncomplete) {
      cls.push('incomplete');
    } else if (isSchoolHol && !hasP) {
      cls.push('school-holiday');
    } else if (hasP) {
      cls.push('has-punches');
    }

    html += '<div class="' + cls.join(' ') + '" onclick="calendarSelectDate(' + y + ',' + m + ',' + d + ')">' + d + '</div>';
  }

  document.getElementById('calendarGrid').innerHTML = html;
}

function calendarSelectDate(y, m, d) {
  var date = new Date(y, m, d);
  closeCalendar();
  loadDay(date);
}

// Set current time on load
document.addEventListener('DOMContentLoaded', () => {
  setCurrentTime();
  initTeacher();
});
