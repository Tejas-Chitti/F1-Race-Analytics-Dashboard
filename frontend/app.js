const OPENF1 = "https://api.openf1.org/v1";

const COMPOUND_COLORS = {
  SOFT:         "#e10600",
  MEDIUM:       "#ffd700",
  HARD:         "#aaaaaa",
  INTERMEDIATE: "#39b54a",
  WET:          "#0067ff",
};

let lapTimeChart    = null;
let tireChart       = null;
let lapProgressChart = null;

// ── Page init ────────────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  initCharts();

  // Load meetings for the default year (2024) immediately
  loadMeetings(document.getElementById("yearSelect").value);

  document.getElementById("yearSelect").addEventListener("change", (e) => {
    loadMeetings(e.target.value);
  });

  document.getElementById("meetingSelect").addEventListener("change", (e) => {
    if (e.target.value) loadSessions(e.target.value);
  });

  document.getElementById("sessionSelect").addEventListener("change", () => {
    document.getElementById("loadSessionBtn").disabled = false;
  });

  document.getElementById("loadSessionBtn").addEventListener("click", () => {
    loadSessionData(document.getElementById("sessionSelect").value);
  });
});

// ── Toast notifications ───────────────────────────────────────────────────────
function showToast(message, type = "success") {
  const container = document.getElementById("toastContainer");
  const toast = document.createElement("div");
  toast.className = `toast toast-${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add("show"));
  setTimeout(() => {
    toast.classList.remove("show");
    setTimeout(() => toast.remove(), 300);
  }, 3500);
}

// ── XSS-safe helper ───────────────────────────────────────────────────────────
function escapeHtml(value) {
  const div = document.createElement("div");
  div.textContent = String(value ?? "");
  return div.innerHTML;
}

// ── Format lap time (seconds → m:ss.mmm) ─────────────────────────────────────
function formatLapTime(seconds) {
  if (!seconds || seconds <= 0) return "—";
  const mins = Math.floor(seconds / 60);
  const secs = (seconds % 60).toFixed(3);
  const secsPadded = parseFloat(secs) < 10 ? `0${secs}` : secs;
  return mins > 0 ? `${mins}:${secsPadded}` : `${secsPadded}s`;
}

// ── Meetings ─────────────────────────────────────────────────────────────────
async function loadMeetings(year) {
  const meetingSelect = document.getElementById("meetingSelect");
  const sessionSelect = document.getElementById("sessionSelect");

  meetingSelect.disabled = true;
  meetingSelect.innerHTML = "<option>Loading...</option>";
  sessionSelect.disabled = true;
  sessionSelect.innerHTML = "<option>Select race weekend first</option>";
  document.getElementById("loadSessionBtn").disabled = true;

  try {
    const res = await fetch(`${OPENF1}/meetings?year=${year}`);
    const meetings = await res.json();

    if (!meetings.length) {
      meetingSelect.innerHTML = "<option>No races found for this season</option>";
      return;
    }

    meetings.sort((a, b) => new Date(a.date_start) - new Date(b.date_start));

    meetingSelect.innerHTML = meetings
      .map((m) => `<option value="${m.meeting_key}">${escapeHtml(m.meeting_name)}</option>`)
      .join("");
    meetingSelect.disabled = false;

    // Auto-load sessions for the first meeting
    loadSessions(meetings[0].meeting_key);
  } catch {
    showToast("Failed to load race calendar", "error");
    meetingSelect.innerHTML = "<option>Error — check connection</option>";
  }
}

// ── Sessions ─────────────────────────────────────────────────────────────────
async function loadSessions(meetingKey) {
  const sessionSelect = document.getElementById("sessionSelect");

  sessionSelect.disabled = true;
  sessionSelect.innerHTML = "<option>Loading sessions...</option>";
  document.getElementById("loadSessionBtn").disabled = true;

  try {
    const res = await fetch(`${OPENF1}/sessions?meeting_key=${meetingKey}`);
    const sessions = await res.json();

    sessionSelect.innerHTML = sessions
      .map((s) => `<option value="${s.session_key}">${escapeHtml(s.session_name)}</option>`)
      .join("");
    sessionSelect.disabled = false;
    document.getElementById("loadSessionBtn").disabled = false;
  } catch {
    showToast("Failed to load sessions", "error");
    sessionSelect.innerHTML = "<option>Error loading sessions</option>";
  }
}

// ── Load session data ─────────────────────────────────────────────────────────
async function loadSessionData(sessionKey) {
  const btn = document.getElementById("loadSessionBtn");
  btn.disabled = true;
  btn.textContent = "Loading...";

  document.getElementById("loadingState").classList.remove("hidden");
  document.getElementById("dashboard").classList.add("hidden");

  try {
    // Fetch all four endpoints in parallel
    const [driversRes, lapsRes, stintsRes, pitsRes] = await Promise.all([
      fetch(`${OPENF1}/drivers?session_key=${sessionKey}`),
      fetch(`${OPENF1}/laps?session_key=${sessionKey}`),
      fetch(`${OPENF1}/stints?session_key=${sessionKey}`),
      fetch(`${OPENF1}/pit?session_key=${sessionKey}`),
    ]);

    const [drivers, laps, stints, pits] = await Promise.all([
      driversRes.json(),
      lapsRes.json(),
      stintsRes.json(),
      pitsRes.json(),
    ]);

    // Ensure all responses are arrays (API returns [] when no data)
    processAndRender(
      Array.isArray(drivers) ? drivers : [],
      Array.isArray(laps)    ? laps    : [],
      Array.isArray(stints)  ? stints  : [],
      Array.isArray(pits)    ? pits    : []
    );
  } catch (err) {
    console.error("loadSessionData error:", err);
    showToast(`Error: ${err.message}`, "error");
  } finally {
    document.getElementById("loadingState").classList.add("hidden");
    btn.disabled = false;
    btn.textContent = "Load Data";
  }
}

// ── Process & render ──────────────────────────────────────────────────────────
function processAndRender(drivers, laps, stints, pits) {
  // Build driver map keyed by driver_number
  const driverMap = {};
  drivers.forEach((d) => {
    const hex = d.team_colour && /^[0-9a-fA-F]{6}$/.test(d.team_colour)
      ? `#${d.team_colour}`
      : "#999999";
    driverMap[d.driver_number] = {
      number:    d.driver_number,
      name:      d.full_name || d.broadcast_name || `#${d.driver_number}`,
      acronym:   d.name_acronym || `D${d.driver_number}`,
      team:      d.team_name || "Unknown",
      color:     hex,
      validLaps: [],     // durations of clean laps (not pit-out)
      lapsByNum: {},     // lap_number → lap_duration (for progression chart)
      bestLap:   null,
      avgLap:    null,
      pitStops:  0,
      compounds: [],
    };
  });

  // Process laps
  laps.forEach((lap) => {
    const driver = driverMap[lap.driver_number];
    if (!driver || !lap.lap_duration || lap.lap_duration <= 0) return;

    driver.lapsByNum[lap.lap_number] = lap.is_pit_out_lap ? null : lap.lap_duration;

    if (!lap.is_pit_out_lap) {
      driver.validLaps.push(lap.lap_duration);
    }
  });

  // Compute best / avg lap
  Object.values(driverMap).forEach((d) => {
    if (d.validLaps.length > 0) {
      d.bestLap = Math.min(...d.validLaps);
      d.avgLap  = d.validLaps.reduce((a, b) => a + b, 0) / d.validLaps.length;
    }
  });

  // Pit stop counts
  pits.forEach((p) => {
    if (driverMap[p.driver_number]) driverMap[p.driver_number].pitStops++;
  });

  // Compounds per driver (unique, ordered by stint)
  stints
    .sort((a, b) => a.stint_number - b.stint_number)
    .forEach((s) => {
      const d = driverMap[s.driver_number];
      if (d && s.compound && !d.compounds.includes(s.compound)) {
        d.compounds.push(s.compound);
      }
    });

  // Compound totals for doughnut (sum laps per compound)
  const compoundTotals = {};
  stints.forEach((s) => {
    if (!s.compound) return;
    const lapCount = s.lap_end != null && s.lap_start != null
      ? Math.max(1, s.lap_end - s.lap_start + 1)
      : 1;
    compoundTotals[s.compound] = (compoundTotals[s.compound] || 0) + lapCount;
  });

  // Sort drivers by best lap (fastest first)
  const sorted = Object.values(driverMap)
    .filter((d) => d.bestLap !== null)
    .sort((a, b) => a.bestLap - b.bestLap);

  // ── Stat cards ──
  const fastest = sorted[0];
  document.getElementById("statFastest").textContent =
    fastest ? formatLapTime(fastest.bestLap) : "—";
  document.getElementById("statFastestDriver").textContent =
    fastest ? fastest.acronym : "";
  document.getElementById("statDrivers").textContent = sorted.length;
  document.getElementById("statLaps").textContent =
    laps.filter((l) => l.lap_duration).length;

  const avgPits = sorted.length
    ? (pits.length / sorted.length).toFixed(1)
    : "—";
  document.getElementById("statPits").textContent = avgPits;

  // ── Charts & table ──
  updateCharts(sorted, compoundTotals, laps);
  renderTable(sorted);

  document.getElementById("dashboard").classList.remove("hidden");
}

// ── Charts ────────────────────────────────────────────────────────────────────
function initCharts() {
  // Horizontal bar: best lap per driver
  lapTimeChart = new Chart(
    document.getElementById("lapTimeChart").getContext("2d"),
    {
      type: "bar",
      data: { labels: [], datasets: [{ data: [], backgroundColor: [], borderRadius: 4 }] },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: (ctx) => `  ${formatLapTime(ctx.parsed.x)}` } },
        },
        scales: {
          x: {
            ticks: { callback: (v) => formatLapTime(v) },
            grid: { color: "#f0f0f0" },
          },
          y: { grid: { display: false } },
        },
      },
    }
  );

  // Doughnut: tire compound distribution
  tireChart = new Chart(
    document.getElementById("tireChart").getContext("2d"),
    {
      type: "doughnut",
      data: { labels: [], datasets: [{ data: [], backgroundColor: [], borderWidth: 2, borderColor: "#fff" }] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { position: "bottom", labels: { padding: 14 } } },
        cutout: "60%",
      },
    }
  );

  // Line: lap time progression
  lapProgressChart = new Chart(
    document.getElementById("lapProgressChart").getContext("2d"),
    {
      type: "line",
      data: { labels: [], datasets: [] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: "bottom", labels: { padding: 14, boxWidth: 12 } },
          tooltip: { callbacks: { label: (ctx) => ` ${ctx.dataset.label}: ${formatLapTime(ctx.parsed.y)}` } },
        },
        scales: {
          y: {
            ticks: { callback: (v) => formatLapTime(v) },
            grid: { color: "#f0f0f0" },
          },
          x: {
            title: { display: true, text: "Lap" },
            grid: { display: false },
          },
        },
        elements: { point: { radius: 2 } },
        spanGaps: true,
      },
    }
  );
}

function updateCharts(sorted, compoundTotals, laps) {
  // ── Bar: best laps (all drivers, colored by team) ──
  lapTimeChart.data.labels = sorted.map((d) => d.acronym);
  lapTimeChart.data.datasets[0].data = sorted.map((d) => d.bestLap);
  lapTimeChart.data.datasets[0].backgroundColor = sorted.map((d) => d.color);
  lapTimeChart.update();

  // ── Doughnut: tire compounds ──
  const compounds = Object.keys(compoundTotals);
  tireChart.data.labels = compounds.map((c) => c.charAt(0) + c.slice(1).toLowerCase());
  tireChart.data.datasets[0].data = compounds.map((c) => compoundTotals[c]);
  tireChart.data.datasets[0].backgroundColor = compounds.map(
    (c) => COMPOUND_COLORS[c] || "#999"
  );
  tireChart.update();

  // ── Line: top 5 drivers lap progression ──
  const top5 = sorted.slice(0, 5);
  const maxLap = Math.max(...laps.map((l) => l.lap_number || 0), 0);
  const lapNumbers = Array.from({ length: maxLap }, (_, i) => i + 1);

  lapProgressChart.data.labels = lapNumbers;
  lapProgressChart.data.datasets = top5.map((d) => ({
    label: d.acronym,
    data: lapNumbers.map((n) => d.lapsByNum[n] ?? null),
    borderColor: d.color,
    backgroundColor: d.color + "22",
    borderWidth: 2,
    tension: 0.3,
    pointRadius: 2,
    fill: false,
  }));
  lapProgressChart.update();
}

// ── Driver table ──────────────────────────────────────────────────────────────
function renderTable(sorted) {
  const tbody = document.getElementById("tableBody");

  if (!sorted.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-row">No lap data available for this session</td></tr>`;
    return;
  }

  tbody.innerHTML = sorted.map((d, i) => {
    const compounds = d.compounds
      .map((c) => {
        const cls = `tire-${c.toLowerCase()}`;
        return `<span class="tire-badge ${cls}">${escapeHtml(c.charAt(0) + c.slice(1).toLowerCase())}</span>`;
      })
      .join(" ");

    return `
      <tr>
        <td><span class="pos-badge">${i + 1}</span></td>
        <td>${escapeHtml(d.name)}</td>
        <td><span class="team-dot" style="background:${escapeHtml(d.color)}"></span>${escapeHtml(d.team)}</td>
        <td class="lap-time">${formatLapTime(d.bestLap)}</td>
        <td class="lap-time">${d.avgLap ? formatLapTime(d.avgLap) : "—"}</td>
        <td>${d.pitStops}</td>
        <td>${compounds || "—"}</td>
      </tr>`;
  }).join("");
}
