// AquaFloat Telemetry Companion App
// Supports:
//   1. ThingSpeak Cloud History (Wi-Fi when available -> 2G GPRS daily batch)
//   2. Web Bluetooth (BLE) Live STEM Demo + Wi-Fi Hotspot Pairing + Radio Power Controls
//   3. Built-in 7-Day Offline Demo Mode

const STORAGE_KEY     = "mps_aquaguard_v1";
const CHARGE_LOG_KEY  = "mps_aquaguard_charge_log_v1";
const CHARGE_MODE_KEY = "mps_aquaguard_charge_mode_v1";

const BLE_SERVICE_UUID    = "4fafc201-1fb5-459e-8fcc-c5c9c331914b";
const BLE_CHAR_TELEM_UUID = "beb5483e-36e1-4688-b7f5-ea07361b26a8";
const BLE_CHAR_CMD_UUID   = "cba1d466-344c-4be3-ab3f-189f80dd7518";

const DEFAULT_SETTINGS = {
  useDemo: false,
  channelId: "3593739",
  readApiKey: "G2XF4XTAAWTQUM22",
  stationName: "MPS Aquaguard — Dam Station"
};

let settings = loadSettings();
let activeMetric = "ph";
let activeChargeMode = loadChargeMode();
let records = [];
let chargeLog = loadChargeLog();
let demoChargeLog = [];
let bleLiveRecord = null;

// Web Bluetooth state
let bleDevice = null;
let bleTelemChar = null;
let bleCmdChar = null;
let bleConnected = false;

// ---- 2-Point Inverted pH Calibration (Buffer 7.01 -> raw 9.95, Buffer 4.01 -> raw 11.276) ----
const PH_CAL_RAW_7  = 9.95;
const PH_CAL_TRUE_7 = 7.01;
const PH_CAL_RAW_4  = 11.276;
const PH_CAL_TRUE_4 = 4.01;

function calibratePH(rawPh) {
  if (rawPh === null || rawPh === undefined || Number.isNaN(rawPh)) return null;
  const slope = (PH_CAL_TRUE_4 - PH_CAL_TRUE_7) / (PH_CAL_RAW_4 - PH_CAL_RAW_7);
  const val = PH_CAL_TRUE_7 + slope * (rawPh - PH_CAL_RAW_7);
  return +clamp(val, 0, 14).toFixed(2);
}

// ---- Evaluation Thresholds ----
function evaluatePH(ph, ok) {
  if (!ok || ph === null) return { label: "Disconnected", cls: "q-warn" };
  if (ph >= 6.5 && ph <= 8.5) return { label: "Good", cls: "q-good" };
  if ((ph >= 6.0 && ph < 6.5) || (ph > 8.5 && ph <= 9.0)) return { label: "Caution", cls: "q-warn" };
  return { label: "Alert", cls: "q-bad" };
}

function evaluateTDS(tds, ok) {
  if (!ok || tds === null) return { label: "Disconnected", cls: "q-warn" };
  if (tds <= 500) return { label: "Good", cls: "q-good" };
  if (tds <= 1000) return { label: "Fair / High", cls: "q-warn" };
  return { label: "Poor / Saline", cls: "q-bad" };
}

function evaluateTemp(tempC, ok) {
  if (!ok || tempC === null) return { label: "Optional / Off", cls: "q-warn" };
  if (tempC >= 10 && tempC <= 28) return { label: "Normal", cls: "q-good" };
  if ((tempC >= 5 && tempC < 10) || (tempC > 28 && tempC <= 33)) return { label: "Warm/Cool", cls: "q-warn" };
  return { label: "Extreme", cls: "q-bad" };
}

function evaluateBattery(pct, volts) {
  const hasPct = pct !== null && pct !== undefined && !Number.isNaN(pct);
  const hasVolts = volts !== null && volts !== undefined && volts > 0;
  if (!hasPct && !hasVolts) return { label: "Unavailable", cls: "q-warn" };
  const level = hasPct ? pct : Math.round(((volts - 3.2) / 1.0) * 100);
  if (level >= 35) return { label: "Healthy", cls: "q-good" };
  if (level >= 15) return { label: "Low", cls: "q-warn" };
  return { label: "Critical", cls: "q-bad" };
}

function formatChargeState(cs) {
  if (cs === 2) return { label: "✅ Full", short: "Full", cls: "charge-full" };
  if (cs === 1) return { label: "⚡ Charging", short: "Charging", cls: "charge-chg" };
  return { label: "🔋 Discharging", short: "Discharging", cls: "charge-dis" };
}

function classifyWater(tds) {
  if (tds === null) return "TDS probe disconnected";
  if (tds < 300) return "Excellent Freshwater (<300 ppm)";
  if (tds < 600) return "Good Freshwater (300–600 ppm)";
  if (tds < 1000) return "Fair / Mineral-Rich (600–1000 ppm)";
  return "Brackish / High Dissolved Solids (>1000 ppm)";
}

function formatSignal(sig) {
  if (sig === null || Number.isNaN(sig)) return bleConnected ? "Bluetooth LE Direct" : "--";
  if (sig < 0) {
    const q = sig >= -65 ? "Strong" : sig >= -78 ? "Fair" : "Weak";
    return `${sig} dBm (${q} Wi-Fi)`;
  }
  if (sig === 99 || sig === 0) return "CSQ Unknown";
  const approxDbm = -113 + sig * 2;
  const q = sig >= 18 ? "Strong" : sig >= 10 ? "Fair" : "Weak";
  return `CSQ ${sig}/31 (~${approxDbm} dBm, ${q} 2G GPRS)`;
}

function linkShort(rec) {
  if (rec.bleSource) return "Bluetooth";
  if (rec.signal === null || Number.isNaN(rec.signal)) return "2G GPRS";
  return rec.signal < 0 ? "Wi-Fi" : "2G GPRS";
}

// ---- Settings Persistence ----
function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : { ...DEFAULT_SETTINGS };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(next) {
  settings = next;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

function loadChargeMode() {
  try {
    const m = localStorage.getItem(CHARGE_MODE_KEY);
    return ["auto", "solar", "direct", "battery"].includes(m) ? m : "auto";
  } catch {
    return "auto";
  }
}

function saveChargeMode(mode) {
  activeChargeMode = mode;
  localStorage.setItem(CHARGE_MODE_KEY, mode);
}

function loadChargeLog() {
  try {
    const raw = localStorage.getItem(CHARGE_LOG_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function saveChargeLog() {
  if (chargeLog.length > 500) {
    chargeLog = chargeLog.slice(-500);
  }
  localStorage.setItem(CHARGE_LOG_KEY, JSON.stringify(chargeLog));
}

function resolveSourceTag(chargeState) {
  if (activeChargeMode === "solar" || activeChargeMode === "direct" || activeChargeMode === "battery") {
    return activeChargeMode;
  }
  return chargeState > 0 ? "solar" : "battery";
}

function recordChargePoint(rec, forceAppend = false) {
  if (settings.useDemo) return;
  if (rec.battPct === null || rec.battPct === undefined || Number.isNaN(rec.battPct)) return;

  const ts = rec.timestamp.getTime();
  const last = chargeLog.length ? chargeLog[chargeLog.length - 1] : null;
  const nearDuplicate = chargeLog.some(item => Math.abs(item.ts - ts) < 10000);
  if (nearDuplicate && !forceAppend) return;

  if (!forceAppend && rec.bleSource && last) {
    const samePct = last.pct === rec.battPct;
    const sameCs = (last.chargeState || 0) === (rec.chargeState || 0);
    const within5Min = (ts - last.ts) < 300000;
    if (samePct && sameCs && within5Min) return;
  }

  chargeLog.push({
    id: `${ts}_${Math.random().toString(36).slice(2, 7)}`,
    ts,
    pct: rec.battPct,
    volts: rec.battOk && rec.battVolts ? +rec.battVolts.toFixed(2) : null,
    chargeState: rec.chargeState || 0,
    source: resolveSourceTag(rec.chargeState || 0),
    link: linkShort(rec)
  });
  chargeLog.sort((a, b) => a.ts - b.ts);
  saveChargeLog();
}

// ---- Demo Generator: 7 Days of 3-Hour Readings ----
function generateDemoData(count = 56) {
  const now = Date.now();
  const out = [];
  demoChargeLog = [];
  for (let i = count - 1; i >= 0; i--) {
    const t = new Date(now - i * 3 * 60 * 60 * 1000);
    const hour = t.getHours();
    const sunCycle = Math.sin(((hour - 6) / 24) * Math.PI * 2);

    const tempC = +(20.4 + 2.3 * sunCycle + Math.sin(i * 0.35) * 0.35).toFixed(2);
    const ph = +(7.24 + 0.16 * sunCycle + Math.cos(i * 0.4) * 0.05).toFixed(2);
    const tdsPpm = Math.round(240 + Math.sin(i * 0.18) * 20 + ((count - i) % 8) * 1.5);
    const ecUsCm = +(tdsPpm * 2.0).toFixed(1);

    // Simulate a 6h Direct bench test early in week + Solar daytime charging thereafter
    let battPct;
    let chargeState = 0;
    let demoSource = "battery";
    if (i >= count - 3) {
      // Bench Direct USB-C charge demo points (50% -> 75% -> 100%)
      const step = count - 1 - i;
      battPct = [50, 75, 100][step] ?? 75;
      chargeState = battPct === 100 ? 2 : 1;
      demoSource = "direct";
    } else if (hour >= 9 && hour <= 15) {
      battPct = hour >= 14 ? 100 : 75;
      chargeState = battPct === 100 ? 2 : 1;
      demoSource = "solar";
    } else {
      battPct = hour >= 21 || hour <= 5 ? 50 : 75;
      chargeState = 0;
      demoSource = "battery";
    }

    const rec = {
      timestamp: t,
      phOk: true,
      ph,
      tdsOk: true,
      tdsPpm,
      ecUsCm,
      tempOk: true,
      tempC,
      battOk: false,
      battVolts: null,
      battPct,
      chargeState,
      manualBtn: i === 0 || i === 19,
      signal: i % 4 === 0 ? -61 : 18 + (i % 6),
      bleSource: false
    };
    out.push(rec);
    demoChargeLog.push({
      id: `demo_${i}`,
      ts: t.getTime(),
      pct: battPct,
      volts: null,
      chargeState,
      source: demoSource,
      link: linkShort(rec)
    });
  }
  return out;
}

// ---- ThingSpeak Live Fetch ----
async function fetchThingSpeakData(resultsCount = 200) {
  const cid = settings.channelId.trim();
  if (!cid) throw new Error("Missing ThingSpeak Channel ID");

  let url = `https://api.thingspeak.com/channels/${encodeURIComponent(cid)}/feeds.json?results=${resultsCount}`;
  if (settings.readApiKey.trim()) {
    url += `&api_key=${encodeURIComponent(settings.readApiKey.trim())}`;
  }

  const res = await fetch(url);
  if (!res.ok) throw new Error(`ThingSpeak HTTP ${res.status}`);
  const json = await res.json();

  if (!json.feeds || json.feeds.length === 0) {
    throw new Error("Channel has no uploaded readings yet.");
  }

  return json.feeds
    .map(f => {
      const mask = f.field7 !== null && f.field7 !== undefined ? parseInt(f.field7, 10) : null;
      const phRaw = f.field1 !== null ? parseFloat(f.field1) : null;
      const tdsRaw = f.field2 !== null ? parseFloat(f.field2) : null;
      const ecRaw = f.field3 !== null ? parseFloat(f.field3) : null;
      const tempRaw = f.field4 !== null ? parseFloat(f.field4) : null;
      const battVRaw = f.field5 !== null ? parseFloat(f.field5) : null;
      const battPctRaw = f.field6 !== null ? parseInt(f.field6, 10) : null;
      const sigRaw = f.field8 !== null ? parseInt(f.field8, 10) : null;

      const phOk = mask !== null ? (mask & 1) !== 0 : phRaw !== null;
      const tdsOk = mask !== null ? (mask & 2) !== 0 : tdsRaw !== null;
      const tempOk = mask !== null ? (mask & 4) !== 0 : tempRaw !== null;
      const manualBtn = mask !== null ? (mask & 8) !== 0 : false;
      const chargeState = mask !== null ? ((mask & 32) !== 0 ? 2 : ((mask & 16) !== 0 ? 1 : 0)) : 0;

      return {
        timestamp: new Date(f.created_at),
        phOk,
        ph: phOk && phRaw !== null && !Number.isNaN(phRaw) ? calibratePH(phRaw) : null,
        tdsOk,
        tdsPpm: tdsOk && tdsRaw !== null && !Number.isNaN(tdsRaw) ? tdsRaw : null,
        ecUsCm: tdsOk && ecRaw !== null && !Number.isNaN(ecRaw) ? ecRaw : null,
        tempOk,
        tempC: tempOk && tempRaw !== null && !Number.isNaN(tempRaw) ? tempRaw : null,
        battOk: battVRaw !== null && !Number.isNaN(battVRaw) && battVRaw > 0,
        battVolts: battVRaw !== null && !Number.isNaN(battVRaw) ? battVRaw : null,
        battPct: battPctRaw !== null && !Number.isNaN(battPctRaw) ? battPctRaw : null,
        chargeState,
        manualBtn,
        signal: sigRaw !== null && !Number.isNaN(sigRaw) ? sigRaw : null,
        bleSource: false
      };
    })
    .filter(r => !Number.isNaN(r.timestamp.getTime()));
}

// ---- Bluetooth (Web Bluetooth OR Native Android Bridge) ----
window.onNativeBleStatus = function (status, detail) {
  const btn = document.getElementById("bleConnectBtn");
  if (status === "scanning" || status === "connecting") {
    btn.textContent = "🔵 " + (detail || "Connecting...");
  } else if (status === "connected") {
    bleConnected = true;
    document.getElementById("blePanel").classList.remove("hidden");
    btn.textContent = "🔵 BLE Connected";
  } else if (status === "error") {
    btn.textContent = "🔵 Connect Bluetooth";
    alert(detail || "Bluetooth connection failed.");
  }
};

window.onNativeBleTelemetry = function (jsonStr) {
  if (!bleConnected) {
    bleConnected = true;
    document.getElementById("blePanel").classList.remove("hidden");
    document.getElementById("bleConnectBtn").textContent = "🔵 BLE Connected";
  }
  handleBleTelemetryPayload(jsonStr);
};

window.onNativeBleDisconnected = function () {
  onBleDisconnected();
};

async function connectBluetooth() {
  if (window.AndroidBridge) {
    window.AndroidBridge.connectBle();
    return;
  }

  if (!navigator.bluetooth) {
    alert("Web Bluetooth is unavailable here. Open this app via START_APP.bat (http://localhost:8765) in Chrome or Edge, or host on HTTPS.");
    return;
  }

  try {
    bleDevice = await navigator.bluetooth.requestDevice({
      filters: [{ name: "AquaFloat-Station" }],
      optionalServices: [BLE_SERVICE_UUID]
    });
    bleDevice.addEventListener("gattserverdisconnected", onBleDisconnected);

    const server = await bleDevice.gatt.connect();
    const service = await server.getPrimaryService(BLE_SERVICE_UUID);
    bleTelemChar = await service.getCharacteristic(BLE_CHAR_TELEM_UUID);
    bleCmdChar = await service.getCharacteristic(BLE_CHAR_CMD_UUID);

    await bleTelemChar.startNotifications();
    bleTelemChar.addEventListener("characteristicvaluechanged", e => {
      handleBleTelemetryPayload(new TextDecoder().decode(e.target.value));
    });

    const initialVal = await bleTelemChar.readValue();
    bleConnected = true;
    document.getElementById("blePanel").classList.remove("hidden");
    document.getElementById("bleConnectBtn").textContent = "🔵 BLE Connected";
    handleBleTelemetryPayload(new TextDecoder().decode(initialVal));
  } catch (err) {
    if (err.name !== "NotFoundError") {
      alert("Bluetooth connection failed: " + err.message);
    }
  }
}

function onBleDisconnected() {
  bleConnected = false;
  bleLiveRecord = null;
  document.getElementById("blePanel").classList.add("hidden");
  document.getElementById("bleConnectBtn").textContent = "🔵 Connect Bluetooth";
  renderDashboard();
}

async function sendBleCommand(cmdText) {
  if (window.AndroidBridge) {
    if (!bleConnected) {
      alert("Connect via Bluetooth first.");
      return;
    }
    window.AndroidBridge.sendBleCommand(cmdText);
    return;
  }
  if (!bleConnected || !bleCmdChar) {
    alert("Connect via Bluetooth first.");
    return;
  }
  const encoded = new TextEncoder().encode(cmdText);
  await bleCmdChar.writeValue(encoded);
}

function handleBleTelemetryPayload(jsonStr) {
  try {
    const d = JSON.parse(jsonStr);
    const mask = d.m || 0;

    // Update BLE control panel state
    document.getElementById("bleQueueCount").textContent = d.q ?? 0;
    document.getElementById("togWifi").checked = d.w === 1;
    document.getElementById("togBle").checked = d.b === 1;
    document.getElementById("togCell").checked = d.c === 1;
    document.getElementById("togDemo").checked = d.d === 1;

    if (d.ssid) {
      document.getElementById("hotspotSsid").value = d.ssid;
    }
    const pairStatus = document.getElementById("wifiPairStatus");
    if (d.wu === 1) {
      pairStatus.textContent = `Connected to "${d.ssid}" (IP: ${d.ip} • ${d.rssi} dBm)`;
      pairStatus.style.background = "#dcfce7";
      pairStatus.style.color = "#166534";
    } else if (d.ssid) {
      pairStatus.textContent = d.w === 1 ? `Paired to "${d.ssid}" (connecting/out of range)` : `Paired to "${d.ssid}" (Wi-Fi radio OFF)`;
      pairStatus.style.background = "#fef3c7";
      pairStatus.style.color = "#92400e";
    } else {
      pairStatus.textContent = "Wi-Fi: Not paired to any hotspot";
      pairStatus.style.background = "#f1f5f9";
      pairStatus.style.color = "#334155";
    }

    const phOk = (mask & 1) !== 0 && d.ph !== null;
    bleLiveRecord = {
      timestamp: new Date(),
      phOk,
      ph: phOk ? calibratePH(d.ph) : null,
      tdsOk: (mask & 2) !== 0 && d.tds !== null,
      tdsPpm: d.tds,
      ecUsCm: d.ec,
      tempOk: (mask & 4) !== 0 && d.t !== null,
      tempC: d.t,
      battOk: d.bv !== null && d.bv > 0,
      battVolts: d.bv,
      battPct: d.bp,
      chargeState: typeof d.cs === "number" ? d.cs : 0,
      manualBtn: true,
      signal: d.wu === 1 ? d.rssi : null,
      bleSource: true
    };

    recordChargePoint(bleLiveRecord, false);

    // Append live demo point for smooth live chart streaming (cap in-memory growth)
    records.push(bleLiveRecord);
    if (records.length > 240) records.shift();

    renderDashboard();
  } catch (e) {
    console.warn("BLE parse error:", e);
  }
}

// ---- Render UI ----
function renderDashboard() {
  const modeBadge = document.getElementById("modeBadge");
  if (bleConnected) {
    modeBadge.textContent = "LIVE • BLUETOOTH";
    modeBadge.className = "pill pill-ble";
  } else if (settings.useDemo) {
    modeBadge.textContent = "DEMO DATA (7D)";
    modeBadge.className = "pill pill-demo";
  } else {
    modeBadge.textContent = `LIVE • CH ${settings.channelId}`;
    modeBadge.className = "pill pill-live";
  }

  const latest = bleLiveRecord || (records.length ? records[records.length - 1] : null);
  if (!latest) return;

  const phEval = evaluatePH(latest.ph, latest.phOk);
  const tdsEval = evaluateTDS(latest.tdsPpm, latest.tdsOk);
  const tempEval = evaluateTemp(latest.tempC, latest.tempOk);
  const battEval = evaluateBattery(latest.battPct, latest.battVolts);

  const banner = document.getElementById("overallBanner");
  const title = document.getElementById("overallTitle");
  const summary = document.getElementById("overallSummary");

  const hasAlert = (latest.phOk && phEval.cls === "q-bad") || (latest.tdsOk && tdsEval.cls === "q-bad");
  const hasWarn = (latest.phOk && phEval.cls === "q-warn") || (latest.tdsOk && tdsEval.cls === "q-warn");

  if (!latest.phOk && !latest.tdsOk) {
    banner.className = "status-banner status-warn";
    title.textContent = "Probes Disconnected — Station Online";
    summary.textContent = `${settings.stationName}: Station connected, but pH & TDS probes are currently unplugged.`;
  } else if (hasAlert) {
    banner.className = "status-banner status-bad";
    title.textContent = "Alert — Water Quality Out of Safe Range";
    summary.textContent = `${settings.stationName}: Check dam water (${latest.phOk ? `pH ${latest.ph.toFixed(2)}` : "pH off"}, ${latest.tdsOk ? `TDS ${Math.round(latest.tdsPpm)} ppm` : "TDS off"}).`;
  } else if (hasWarn) {
    banner.className = "status-banner status-warn";
    title.textContent = "Caution — Minor Parameter Drift";
    summary.textContent = `${settings.stationName}: Values slightly outside ideal freshwater targets.`;
  } else {
    banner.className = "status-banner status-good";
    title.textContent = "Good — Dam Water Parameters Healthy";
    const phTxt = latest.phOk ? `pH ${latest.ph.toFixed(2)}` : "pH off";
    const tdsTxt = latest.tdsOk ? `TDS ${Math.round(latest.tdsPpm)} ppm` : "TDS off";
    const tempTxt = latest.tempOk ? `Temp ${latest.tempC.toFixed(1)} °C` : "Temp optional/off";
    summary.textContent = `${settings.stationName}: ${phTxt} • ${tdsTxt} • ${tempTxt}.`;
  }

  document.getElementById("lastSync").textContent = latest.timestamp.toLocaleString();
  document.getElementById("sampleCount").textContent = `${records.length} pts`;
  document.getElementById("commsBadge").textContent = `Link: ${linkShort(latest)}`;

  document.getElementById("phVal").textContent = latest.phOk && latest.ph !== null ? latest.ph.toFixed(2) : "--";
  setBadge("phBadge", phEval);
  document.getElementById("phMarker").style.left = `${latest.phOk && latest.ph !== null ? clamp((latest.ph / 14) * 100, 2, 98) : 50}%`;

  document.getElementById("tdsVal").textContent = latest.tdsOk && latest.tdsPpm !== null ? Math.round(latest.tdsPpm) : "--";
  setBadge("tdsBadge", tdsEval);
  document.getElementById("tdsSub").textContent =
    latest.tdsOk && latest.ecUsCm !== null
      ? `EC: ${latest.ecUsCm.toFixed(0)} µS/cm • WHO Good: < 500 ppm`
      : "TDS probe unplugged • Other probes unaffected";
  document.getElementById("tdsMarker").style.left = `${latest.tdsOk && latest.tdsPpm !== null ? clamp((latest.tdsPpm / 1000) * 100, 2, 98) : 0}%`;

  const tempF = latest.tempOk && latest.tempC !== null ? (latest.tempC * 9) / 5 + 32 : null;
  document.getElementById("tempVal").textContent = latest.tempOk && latest.tempC !== null ? latest.tempC.toFixed(1) : "--";
  setBadge("tempBadge", tempEval);
  document.getElementById("tempSub").textContent =
    tempF !== null ? `${tempF.toFixed(1)} °F • Active TDS compensation` : "Unplugged — using 25.0 °C fallback";
  document.getElementById("tempMarker").style.left = `${latest.tempOk && latest.tempC !== null ? clamp((latest.tempC / 40) * 100, 2, 98) : 62}%`;

  const hasBattPct = latest.battPct !== null && latest.battPct !== undefined && !Number.isNaN(latest.battPct);
  const chargeInfo = formatChargeState(latest.chargeState || 0);
  document.getElementById("battPctVal").textContent = hasBattPct ? latest.battPct : "--";
  setBadge("battBadge", battEval);
  const chargeBadgeEl = document.getElementById("chargeBadge");
  chargeBadgeEl.textContent = chargeInfo.label;
  chargeBadgeEl.className = `charge-badge ${chargeInfo.cls}`;

  const segs = document.querySelectorAll("#battGauge .batt-seg");
  const thresholds = [10, 35, 65, 90];
  const segClass = !hasBattPct ? "" : latest.battPct >= 50 ? "on-good" : latest.battPct >= 25 ? "on-warn" : "on-bad";
  segs.forEach((seg, idx) => {
    seg.className = "batt-seg";
    if (hasBattPct && latest.battPct >= thresholds[idx]) {
      seg.classList.add(segClass);
      if (latest.chargeState === 1) seg.classList.add("charging");
    } else if (latest.chargeState === 1 && idx === 0) {
      seg.classList.add("on-warn", "charging");
    }
  });

  document.getElementById("battSub").textContent = latest.battOk
    ? `Voltage: ${latest.battVolts.toFixed(2)} V • ${chargeInfo.short}`
    : hasBattPct
      ? `IP5306 Onboard Fuel Gauge • ${chargeInfo.short}`
      : "Battery telemetry unavailable";
  document.getElementById("battMarker").style.left = `${hasBattPct ? clamp(latest.battPct, 2, 98) : 50}%`;

  if (latest.phOk && latest.ph !== null) {
    const deltaPh = latest.ph - 7.0;
    const acidBase = Math.abs(deltaPh) < 0.2 ? "Neutral" : deltaPh > 0 ? "Slightly Alkaline" : "Slightly Acidic";
    document.getElementById("specPh").textContent = `${latest.ph.toFixed(2)} pH (${acidBase})`;
    document.getElementById("specPhDelta").textContent = `${deltaPh >= 0 ? "+" : ""}${deltaPh.toFixed(2)} pH`;
  } else {
    document.getElementById("specPh").textContent = "Disconnected";
    document.getElementById("specPhDelta").textContent = "--";
  }

  document.getElementById("specTds").textContent = latest.tdsOk && latest.tdsPpm !== null ? `${latest.tdsPpm.toFixed(1)} mg/L (ppm)` : "Disconnected";
  document.getElementById("specEc").textContent = latest.tdsOk && latest.ecUsCm !== null ? `${latest.ecUsCm.toFixed(1)} µS/cm (${(latest.ecUsCm / 1000).toFixed(3)} mS/cm)` : "--";
  document.getElementById("specWaterClass").textContent = classifyWater(latest.tdsOk ? latest.tdsPpm : null);
  document.getElementById("specTemp").textContent = latest.tempOk && latest.tempC !== null ? `${latest.tempC.toFixed(2)} °C (${tempF.toFixed(1)} °F)` : "Not connected (25.0 °C fallback)";
  document.getElementById("specProbes").textContent =
    `pH: ${latest.phOk ? "OK" : "Off"} | TDS: ${latest.tdsOk ? "OK" : "Off"} | Temp: ${latest.tempOk ? "OK" : "Off"}`;

  document.getElementById("specBatt").textContent = hasBattPct
    ? (latest.battOk ? `${latest.battPct}% (${latest.battVolts.toFixed(2)} V)` : `${latest.battPct}% (IP5306 Fuel Gauge)`)
    : "Unavailable";
  document.getElementById("specCharge").textContent = chargeInfo.label;
  document.getElementById("specTrigger").textContent =
    latest.bleSource ? "Live Bluetooth Demo Stream" : latest.manualBtn ? "Manual Push Button (GPIO 35)" : "Scheduled 3-Hour Deep Sleep";
  document.getElementById("specSignal").textContent = formatSignal(latest.signal);

  renderChart();
  renderBatteryComparison();
  renderLogTable();
}

function setBadge(id, evalObj) {
  const el = document.getElementById(id);
  el.textContent = evalObj.label;
  el.className = `quality-badge ${evalObj.cls}`;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

// ---- Custom Interactive SVG Trend Chart ----
function renderChart() {
  const limit = parseInt(document.getElementById("rangeSelect").value, 10) || 56;
  const slice = records.slice(-limit);
  const svg = document.getElementById("historyChart");
  const tooltip = document.getElementById("chartTooltip");
  tooltip.classList.add("hidden");

  const meta = {
    ph:   { key: "ph",      unit: "pH",  min: 4, max: 10,  safeMin: 6.5, safeMax: 8.5, color: "#6d28d9", bandLabel: "6.5 – 8.5 pH" },
    tds:  { key: "tdsPpm",  unit: "ppm", min: 0, max: 700, safeMin: 0,   safeMax: 500, color: "#0284c7", bandLabel: "0 – 500 ppm" },
    temp: { key: "tempC",   unit: "°C",  min: 0, max: 35,  safeMin: 10,  safeMax: 28,  color: "#ea580c", bandLabel: "10 – 28 °C" },
    batt: { key: "battPct", unit: "%",   min: 0, max: 100, safeMin: 25,  safeMax: 100, color: "#15803d", bandLabel: "25 – 100%" }
  }[activeMetric];

  const validPairs = slice
    .map((r, idx) => ({ r, idx, val: r[meta.key] }))
    .filter(p => p.val !== null && !Number.isNaN(p.val));

  if (validPairs.length === 0) {
    document.getElementById("statMin").textContent = "--";
    document.getElementById("statAvg").textContent = "--";
    document.getElementById("statMax").textContent = "--";
    document.getElementById("statBand").textContent = meta.bandLabel;
    svg.innerHTML = `<text x="440" y="145" text-anchor="middle" font-size="14" fill="#64748b">No readings yet — connect via Bluetooth for instant demo or wait for first upload.</text>`;
    return;
  }

  const vals = validPairs.map(p => p.val);
  const vMin = Math.min(...vals);
  const vMax = Math.max(...vals);
  const vAvg = vals.reduce((a, b) => a + b, 0) / vals.length;
  const dec = activeMetric === "tds" || activeMetric === "batt" ? 0 : 2;

  document.getElementById("statMin").textContent = `${vMin.toFixed(dec)} ${meta.unit}`;
  document.getElementById("statAvg").textContent = `${vAvg.toFixed(dec)} ${meta.unit}`;
  document.getElementById("statMax").textContent = `${vMax.toFixed(dec)} ${meta.unit}`;
  document.getElementById("statBand").textContent = meta.bandLabel;

  let yLow = Math.min(meta.min, vMin);
  let yHigh = Math.max(meta.max, vMax);
  if (activeMetric === "tds")  { yLow = 0; yHigh = Math.max(600, Math.ceil(vMax / 100) * 100); }
  if (activeMetric === "ph")   { yLow = 4; yHigh = 10; if (vMin < 4 || vMax > 10) { yLow = 0; yHigh = 14; } }
  if (activeMetric === "batt") { yLow = 0; yHigh = 100; }

  const W = 880, H = 280;
  const pad = { top: 20, right: 24, bottom: 36, left: 54 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const xOf = idx => pad.left + (slice.length === 1 ? plotW / 2 : (idx / (slice.length - 1)) * plotW);
  const yOf = val => pad.top + plotH - ((clamp(val, yLow, yHigh) - yLow) / (yHigh - yLow)) * plotH;

  const safeTop = yOf(Math.min(meta.safeMax, yHigh));
  const safeBot = yOf(Math.max(meta.safeMin, yLow));

  let html = "";
  if (safeBot > safeTop) {
    html += `<rect x="${pad.left}" y="${safeTop}" width="${plotW}" height="${safeBot - safeTop}" fill="#bbf7d0" opacity="0.45" />`;
  }

  for (let i = 0; i <= 4; i++) {
    const val = yLow + ((yHigh - yLow) * i) / 4;
    const y = yOf(val);
    html += `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#cbd5e1" stroke-dasharray="4 4" />`;
    html += `<text x="${pad.left - 8}" y="${y + 4}" text-anchor="end" font-size="11" fill="#475569">${val.toFixed(activeMetric === "tds" || activeMetric === "batt" ? 0 : 1)}</text>`;
  }

  const pts = validPairs.map(p => ({ x: xOf(p.idx), y: yOf(p.val), rec: p.r }));
  const lineD = pts.map((p, idx) => `${idx === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaD = `${lineD} L${pts[pts.length - 1].x.toFixed(1)},${pad.top + plotH} L${pts[0].x.toFixed(1)},${pad.top + plotH} Z`;

  html += `<path d="${areaD}" fill="${meta.color}" opacity="0.10" />`;
  html += `<path d="${lineD}" fill="none" stroke="${meta.color}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round" />`;

  const labelIdxs = [...new Set([0, Math.floor((slice.length - 1) / 2), slice.length - 1])];
  labelIdxs.forEach(idx => {
    const r = slice[idx];
    const x = xOf(idx);
    const label = r.timestamp.toLocaleDateString([], { month: "short", day: "numeric" }) + " " +
                  r.timestamp.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    html += `<text x="${x}" y="${H - 10}" text-anchor="middle" font-size="10.5" fill="#475569">${label}</text>`;
  });

  pts.forEach((p, i) => {
    const strokeClr = p.rec.bleSource ? "#2563eb" : p.rec.manualBtn ? "#ca8a04" : meta.color;
    html += `<circle cx="${p.x}" cy="${p.y}" r="${p.rec.manualBtn ? 4.8 : 3.5}" fill="#fff" stroke="${strokeClr}" stroke-width="2.2" />`;
    html += `<circle class="hit-dot" data-vidx="${i}" cx="${p.x}" cy="${p.y}" r="12" fill="transparent" style="cursor:pointer" />`;
  });

  svg.innerHTML = html;

  svg.querySelectorAll(".hit-dot").forEach(dot => {
    const rec = pts[+dot.dataset.vidx].rec;
    dot.addEventListener("mouseenter", e => showTooltip(e, rec));
    dot.addEventListener("click", e => showTooltip(e, rec));
    dot.addEventListener("mouseleave", () => tooltip.classList.add("hidden"));
  });
}

function showTooltip(event, rec) {
  const container = document.querySelector(".chart-container");
  const tooltip = document.getElementById("chartTooltip");
  const rect = container.getBoundingClientRect();

  const phStr = rec.phOk && rec.ph !== null ? rec.ph.toFixed(2) : "Off";
  const tdsStr = rec.tdsOk && rec.tdsPpm !== null ? `${Math.round(rec.tdsPpm)} ppm` : "Off";
  const tempStr = rec.tempOk && rec.tempC !== null ? `${rec.tempC.toFixed(1)} °C` : "Off";
  const chgShort = formatChargeState(rec.chargeState || 0).short;
  const battStr = rec.battPct !== null && rec.battPct !== undefined ? `${rec.battPct}% (${chgShort})` : "--";

  tooltip.innerHTML = `
    <strong>${rec.timestamp.toLocaleString()}</strong> (${linkShort(rec)})<br/>
    pH: <b>${phStr}</b> • TDS: <b>${tdsStr}</b><br/>
    Temp: <b>${tempStr}</b> • Batt: <b>${battStr}</b>
  `;
  tooltip.classList.remove("hidden");

  const x = Math.min(rect.width - 240, Math.max(10, event.clientX - rect.left + 12));
  const y = Math.max(10, event.clientY - rect.top - 66);
  tooltip.style.left = `${x}px`;
  tooltip.style.top = `${y}px`;
}

// ---- Battery & Charging Effectiveness Comparison ----
function formatDurationHrs(hrs) {
  if (!hrs || hrs <= 0) return "0m";
  const mins = Math.round(hrs * 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function summarizeSourceEffectiveness(logArr, targetSource) {
  let totalDelta = 0;
  let totalHrs = 0;
  let points = 0;

  let i = 0;
  while (i < logArr.length) {
    if (logArr[i].source !== targetSource) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < logArr.length && logArr[j + 1].source === targetSource) {
      j++;
    }
    points += (j - i + 1);
    if (j > i) {
      const dtHr = (logArr[j].ts - logArr[i].ts) / 3600000;
      if (dtHr >= 0.005) {
        totalDelta += (logArr[j].pct - logArr[i].pct);
        totalHrs += dtHr;
      }
    }
    i = j + 1;
  }

  return {
    points,
    totalDelta,
    totalHrs,
    ratePerHr: totalHrs > 0 ? totalDelta / totalHrs : null
  };
}

function sourceBadgeLabel(src) {
  if (src === "solar") return "☀ Solar";
  if (src === "direct") return "🔌 Direct";
  return "🔋 Battery";
}

function renderBatteryComparison() {
  const activeLog = (settings.useDemo ? demoChargeLog : chargeLog).slice().sort((a, b) => a.ts - b.ts);

  // Sync active test mode buttons
  document.querySelectorAll("#chargeSourceGroup .seg-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.source === activeChargeMode);
  });

  const solarStats = summarizeSourceEffectiveness(activeLog, "solar");
  const directStats = summarizeSourceEffectiveness(activeLog, "direct");

  document.getElementById("solarRateVal").textContent =
    solarStats.ratePerHr !== null ? `${solarStats.ratePerHr >= 0 ? "+" : ""}${solarStats.ratePerHr.toFixed(1)} %/hr` : "-- %/hr";
  document.getElementById("solarMetaVal").textContent = solarStats.points
    ? `${solarStats.points} pts • Net ${solarStats.totalDelta >= 0 ? "+" : ""}${solarStats.totalDelta}% over ${formatDurationHrs(solarStats.totalHrs)}`
    : "No solar test points tagged yet";

  document.getElementById("directRateVal").textContent =
    directStats.ratePerHr !== null ? `${directStats.ratePerHr >= 0 ? "+" : ""}${directStats.ratePerHr.toFixed(1)} %/hr` : "-- %/hr";
  document.getElementById("directMetaVal").textContent = directStats.points
    ? `${directStats.points} pts • Net ${directStats.totalDelta >= 0 ? "+" : ""}${directStats.totalDelta}% over ${formatDurationHrs(directStats.totalHrs)}`
    : "No direct charge points tagged yet";

  const ratioEl = document.getElementById("compareRatioVal");
  const sumEl = document.getElementById("compareSummaryVal");
  if (solarStats.ratePerHr !== null && directStats.ratePerHr !== null && solarStats.ratePerHr > 0 && directStats.ratePerHr > 0) {
    const pctOfDirect = (solarStats.ratePerHr / directStats.ratePerHr) * 100;
    ratioEl.textContent = `Solar = ${pctOfDirect.toFixed(0)}% of Direct`;
    if (directStats.ratePerHr >= solarStats.ratePerHr) {
      sumEl.textContent = `Direct USB-C (${directStats.ratePerHr.toFixed(1)}%/hr) charged ${(directStats.ratePerHr / solarStats.ratePerHr).toFixed(1)}× faster than Solar (${solarStats.ratePerHr.toFixed(1)}%/hr).`;
    } else {
      sumEl.textContent = `Solar (${solarStats.ratePerHr.toFixed(1)}%/hr) matched/exceeded Direct (${directStats.ratePerHr.toFixed(1)}%/hr) in this window.`;
    }
  } else {
    ratioEl.textContent = "Need Both Tests";
    sumEl.textContent = "Select ☀ Solar Test or 🔌 Direct Test when plugging into USB-C (at least 2 points each), or tap row badges below to tag.";
  }

  const tbody = document.getElementById("battLogTableBody");
  if (!activeLog.length) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:#64748b">No battery charge points logged yet. Connect via BLE or refresh cloud readings.</td></tr>`;
    return;
  }

  // Compute Δ% and rate vs previous point, then show newest first (up to 40)
  const enriched = activeLog.map((entry, idx) => {
    const prev = idx > 0 ? activeLog[idx - 1] : null;
    const delta = prev ? entry.pct - prev.pct : null;
    const dtHr = prev ? (entry.ts - prev.ts) / 3600000 : 0;
    const rate = prev && dtHr >= 0.005 ? delta / dtHr : null;
    return { ...entry, delta, rate };
  });

  tbody.innerHTML = enriched.slice(-40).reverse().map(row => {
    const cs = formatChargeState(row.chargeState || 0);
    const deltaHtml = row.delta === null
      ? "--"
      : row.delta > 0
        ? `<span class="delta-up">+${row.delta}%</span>`
        : row.delta < 0
          ? `<span class="delta-dn">${row.delta}%</span>`
          : "0%";
    const rateStr = row.rate === null ? "--" : `${row.rate >= 0 ? "+" : ""}${row.rate.toFixed(1)} %/hr`;

    return `
      <tr>
        <td>${new Date(row.ts).toLocaleString()}</td>
        <td><strong>${row.pct}%</strong>${row.volts ? ` <small>(${row.volts.toFixed(2)} V)</small>` : ""}</td>
        <td>${deltaHtml}</td>
        <td><span class="charge-badge ${cs.cls}">${cs.label}</span></td>
        <td><button type="button" class="src-tag-btn src-${row.source}" data-id="${row.id}">${sourceBadgeLabel(row.source)}</button></td>
        <td>${rateStr}</td>
        <td>${row.link || "--"}</td>
      </tr>
    `;
  }).join("");

  if (!settings.useDemo) {
    tbody.querySelectorAll(".src-tag-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        const order = ["solar", "direct", "battery"];
        const item = chargeLog.find(x => x.id === btn.dataset.id);
        if (!item) return;
        const nextSrc = order[(order.indexOf(item.source) + 1) % order.length];
        item.source = nextSrc;
        saveChargeLog();
        renderBatteryComparison();
      });
    });
  }
}

function exportChargeCSV() {
  const activeLog = (settings.useDemo ? demoChargeLog : chargeLog).slice().sort((a, b) => a.ts - b.ts);
  if (!activeLog.length) return;
  const header = "Timestamp,Battery_Pct,Battery_V,Charging_Status,Test_Source,Link\n";
  const rows = activeLog.map(r =>
    [
      new Date(r.ts).toISOString(),
      r.pct,
      r.volts ?? "",
      formatChargeState(r.chargeState || 0).short,
      r.source,
      r.link || ""
    ].join(",")
  ).join("\n");

  const csvString = header + rows;
  const filename = `mps-aquaguard-charging-${new Date().toISOString().slice(0, 10)}.csv`;
  if (window.AndroidBridge) {
    window.AndroidBridge.saveCsv(filename, csvString);
    return;
  }
  const blob = new Blob([csvString], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
}

// ---- Table & CSV Export ----
function renderLogTable() {
  const tbody = document.getElementById("logTableBody");
  const recent = records.slice(-30).reverse();

  tbody.innerHTML = recent.map(r => {
    const phOk = evaluatePH(r.ph, r.phOk);
    const tdsOk = evaluateTDS(r.tdsPpm, r.tdsOk);

    let overall = { label: "Good", cls: "q-good" };
    if ((r.phOk && phOk.cls === "q-bad") || (r.tdsOk && tdsOk.cls === "q-bad")) {
      overall = { label: "Alert", cls: "q-bad" };
    } else if ((r.phOk && phOk.cls === "q-warn") || (r.tdsOk && tdsOk.cls === "q-warn")) {
      overall = { label: "Caution", cls: "q-warn" };
    } else if (!r.phOk && !r.tdsOk) {
      overall = { label: "Probes Off", cls: "q-warn" };
    }

    const chgShort = formatChargeState(r.chargeState || 0).short;
    const battText = r.battPct !== null && r.battPct !== undefined
      ? (r.battOk ? `${r.battPct}% (${r.battVolts.toFixed(2)}V) • ${chgShort}` : `${r.battPct}% • ${chgShort}`)
      : "--";
    const trigText = `${r.bleSource ? "BLE" : r.manualBtn ? "Btn" : "3h"} • ${linkShort(r)}`;

    return `
      <tr>
        <td>${r.timestamp.toLocaleString()}</td>
        <td><strong>${r.phOk && r.ph !== null ? r.ph.toFixed(2) : "Off"}</strong></td>
        <td>${r.tdsOk && r.tdsPpm !== null ? Math.round(r.tdsPpm) : "Off"}</td>
        <td>${r.tdsOk && r.ecUsCm !== null ? Math.round(r.ecUsCm) : "--"}</td>
        <td>${r.tempOk && r.tempC !== null ? r.tempC.toFixed(1) : "Off"}</td>
        <td>${battText}</td>
        <td>${trigText}</td>
        <td><span class="quality-badge ${overall.cls}">${overall.label}</span></td>
      </tr>
    `;
  }).join("");
}

function exportCSV() {
  if (!records.length) return;
  const header = "Timestamp,pH,TDS_ppm,EC_uScm,Temp_C,Battery_V,Battery_Pct,Charging_Status,Link,Signal\n";
  const rows = records.map(r =>
    [
      r.timestamp.toISOString(),
      r.phOk && r.ph !== null ? r.ph.toFixed(2) : "",
      r.tdsOk && r.tdsPpm !== null ? r.tdsPpm.toFixed(1) : "",
      r.tdsOk && r.ecUsCm !== null ? r.ecUsCm.toFixed(1) : "",
      r.tempOk && r.tempC !== null ? r.tempC.toFixed(2) : "",
      r.battOk ? r.battVolts.toFixed(2) : "",
      r.battPct !== null && r.battPct !== undefined ? r.battPct : "",
      formatChargeState(r.chargeState || 0).short,
      linkShort(r),
      r.signal ?? ""
    ].join(",")
  ).join("\n");

  const csvString = header + rows;
  const filename = `aquafloat-dam-trends-${new Date().toISOString().slice(0, 10)}.csv`;

  if (window.AndroidBridge) {
    window.AndroidBridge.saveCsv(filename, csvString);
    return;
  }

  const blob = new Blob([csvString], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
}

// ---- Load & Refresh ----
async function refreshData() {
  if (settings.useDemo) {
    records = generateDemoData(56);
    renderDashboard();
    return;
  }

  try {
    records = await fetchThingSpeakData(200);
    records.forEach(r => recordChargePoint(r, false));
    renderDashboard();
  } catch (err) {
    if (!bleConnected) {
      document.getElementById("overallBanner").className = "status-banner status-warn";
      document.getElementById("overallTitle").textContent = "Waiting for First Cloud Upload";
      document.getElementById("overallSummary").textContent =
        `${err.message} — Click "Connect Bluetooth" for instant live demo/hotspot pairing, or switch to Demo Data.`;
    }
    renderChart();
    renderBatteryComparison();
    renderLogTable();
  }
}

// ---- Events ----
if (window.AndroidBridge) {
  const dlBtn = document.getElementById("downloadApkBtn");
  if (dlBtn) dlBtn.classList.add("hidden");
}
if (!window.AndroidBridge && !window.isSecureContext && location.protocol === "file:") {
  document.getElementById("fileProtoBanner").classList.remove("hidden");
}

document.getElementById("bleConnectBtn").addEventListener("click", () => {
  if (bleConnected) {
    if (window.AndroidBridge) {
      window.AndroidBridge.disconnectBle();
    } else if (bleDevice?.gatt?.connected) {
      bleDevice.gatt.disconnect();
    }
  } else {
    connectBluetooth();
  }
});

document.getElementById("bleDisconnectBtn").addEventListener("click", () => {
  if (window.AndroidBridge) {
    window.AndroidBridge.disconnectBle();
  } else if (bleDevice?.gatt?.connected) {
    bleDevice.gatt.disconnect();
  }
});

document.getElementById("bleSampleBtn").addEventListener("click", () => sendBleCommand("SAMPLE"));

document.getElementById("wifiPairForm").addEventListener("submit", async e => {
  e.preventDefault();
  const ssid = document.getElementById("hotspotSsid").value.trim();
  const pass = document.getElementById("hotspotPass").value;
  if (!ssid) return;
  await sendBleCommand(`WIFI|${ssid}|${pass}`);
});

document.getElementById("clearWifiBtn").addEventListener("click", async () => {
  document.getElementById("hotspotSsid").value = "";
  document.getElementById("hotspotPass").value = "";
  await sendBleCommand("CLEAR_WIFI");
});

document.getElementById("applyRadiosBtn").addEventListener("click", async () => {
  const w = document.getElementById("togWifi").checked ? 1 : 0;
  const b = document.getElementById("togBle").checked ? 1 : 0;
  const c = document.getElementById("togCell").checked ? 1 : 0;
  const d = document.getElementById("togDemo").checked ? 1 : 0;
  await sendBleCommand(`RADIOS|${w}|${b}|${c}|${d}`);
});

document.getElementById("damModeBtn").addEventListener("click", async () => {
  if (!confirm("Turn OFF Wi-Fi & Bluetooth and enter 3-hour Deep Sleep (Cellular Daily Only)?\n\nHold the physical button for 2 seconds later to wake Bluetooth back up.")) {
    return;
  }
  await sendBleCommand("RADIOS|0|0|1|0");
});

document.querySelectorAll(".chart-controls .seg-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".chart-controls .seg-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    activeMetric = btn.dataset.metric;
    renderChart();
  });
});

document.querySelectorAll("#chargeSourceGroup .seg-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    saveChargeMode(btn.dataset.source);
    renderBatteryComparison();
  });
});

document.getElementById("logBattSnapBtn").addEventListener("click", () => {
  if (settings.useDemo) {
    alert("Switch off Demo Data in Cloud / Demo settings to log live boat readings.");
    return;
  }
  const latest = bleLiveRecord || (records.length ? records[records.length - 1] : null);
  if (!latest || latest.battPct === null || latest.battPct === undefined) {
    alert("No battery reading available yet. Connect via Bluetooth or refresh cloud data first.");
    return;
  }
  recordChargePoint({ ...latest, timestamp: new Date() }, true);
  renderBatteryComparison();
});

document.getElementById("exportBattCsvBtn").addEventListener("click", exportChargeCSV);
document.getElementById("clearBattLogBtn").addEventListener("click", () => {
  if (!confirm("Clear your saved Solar vs. Direct charging test log?")) return;
  chargeLog = [];
  saveChargeLog();
  renderBatteryComparison();
});

document.getElementById("rangeSelect").addEventListener("change", renderChart);
document.getElementById("refreshBtn").addEventListener("click", refreshData);
document.getElementById("exportCsvBtn").addEventListener("click", exportCSV);

const modal = document.getElementById("settingsModal");
document.getElementById("settingsBtn").addEventListener("click", () => {
  document.getElementById("useDemoInput").checked = settings.useDemo;
  document.getElementById("channelIdInput").value = settings.channelId;
  document.getElementById("readKeyInput").value = settings.readApiKey;
  document.getElementById("stationNameInput").value = settings.stationName;
  modal.classList.remove("hidden");
});
document.getElementById("closeModalBtn").addEventListener("click", () => modal.classList.add("hidden"));
document.getElementById("cancelModalBtn").addEventListener("click", () => modal.classList.add("hidden"));

document.getElementById("settingsForm").addEventListener("submit", e => {
  e.preventDefault();
  saveSettings({
    useDemo: document.getElementById("useDemoInput").checked,
    channelId: document.getElementById("channelIdInput").value.trim(),
    readApiKey: document.getElementById("readKeyInput").value.trim(),
    stationName: document.getElementById("stationNameInput").value.trim() || "MPS Aquaguard — Dam Station"
  });
  modal.classList.add("hidden");
  refreshData();
});

refreshData();
setInterval(() => {
  if (!bleConnected) refreshData();
}, 60000);
