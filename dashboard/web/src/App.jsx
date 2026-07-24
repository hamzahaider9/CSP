import React, { useState, useMemo, useEffect } from "react";

/* =====================================================================
   COMMANDER STONE PRODUCTS — OPERATIONS DASHBOARD
   Live wiring: events arrive from the csp-bridge WhatsApp feed via
   GET /api/events (fed by POST /api/ingest). The ingestion → router →
   handler model, floor status, alerts and message feed derive from that
   live stream. Dispatch / Reports / Accounts are manual-entry domains the
   bridge does not supply — they remain local until wired to their own
   sources (see dashboard/README.md).
   ===================================================================== */

// Live "now". Reassigned on a timer so elapsed-time readouts stay honest.
let NOW = new Date();
const fmtT = (d) => new Date(d).toLocaleTimeString("en-PK", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Karachi" });
const fmtD = (d) => new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "Asia/Karachi" });
const mins = (a, b) => Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000));
const dur = (m) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`);
const rs = (n) => "Rs " + Number(n).toLocaleString("en-PK");

/* ---------------- reference data (editable in Settings) ---------------- */
const DEFAULT_PRODUCTS = [
  { code: "CC#15", mesh: "325", rate: 16 }, { code: "CC#20", mesh: "450", rate: 18 },
  { code: "CC#25", mesh: "650", rate: 21 }, { code: "CC#30", mesh: "1000", rate: 24 },
  { code: "CC#40", mesh: "1500", rate: 28 }, { code: "CC#50", mesh: "2000", rate: 31 },
  { code: "CC#70", mesh: "2750", rate: 37 }, { code: "TALC 89%", mesh: "89%", rate: 42 },
  { code: "TALC 93%", mesh: "93%", rate: 45 }, { code: "CHALK", mesh: "SHN", rate: 32 },
  { code: "OB-15", mesh: "325", rate: 16 },
];
const TRUCKS = ["LES-4615", "LZB-6273", "LES-3259", "LET-9858", "CAF-4711", "LES-6155", "OKS-277", "TRACKTER-3554"];
const GROUPS = [
  { name: "CSP - Administration", handler: "POWER / LABOR" },
  { name: "CSP - MACHINE #03", handler: "MACHINE" }, { name: "CSP - MACHINE #04", handler: "MACHINE" },
  { name: "CSP - MACHINE #05", handler: "MACHINE" }, { name: "CSP - STONE QUALITY", handler: "STONE INTAKE" },
  { name: "CSP - Nadeem Reports", handler: "LAB REPORT" }, { name: "CSP - Siddique reports", handler: "LAB REPORT" },
  { name: "CSP - Allah Ditta reports", handler: "LAB REPORT" }, { name: "CSP - LESCO Meter Reading", handler: "METER" },
  { name: "CSP ACCOUNTS", handler: "ACCOUNTS" }, { name: "CSP - Cash Requirement", handler: "CASH" },
  { name: "CSP Daily Operational State", handler: "OPS SHEET" }, { name: "CSP INTERNAL REPORTS", handler: "INTERNAL" },
  { name: "CSP-Factory Store", handler: "BAG STORE" },
];

/* ---------------- phrase dictionary (editable in Settings) ---------------- */
const DEFAULT_DICT = [
  { phrase: "light on", maps: "POWER_ON" }, { phrase: "light aa gai", maps: "POWER_ON" },
  { phrase: "بجلی آگئی", maps: "POWER_ON" },
  { phrase: "light off", maps: "POWER_OFF" }, { phrase: "light of", maps: "POWER_OFF" },
  { phrase: "بجلی چلی گئی", maps: "POWER_OFF" },
  { phrase: "جنریٹر سٹارٹ", maps: "GEN_ON" }, { phrase: "جنریٹر چلا دیا", maps: "GEN_ON" }, { phrase: "generator on", maps: "GEN_ON" },
  { phrase: "جنریٹر بند", maps: "GEN_OFF" }, { phrase: "generator off", maps: "GEN_OFF" },
  { phrase: "سٹارٹ ہو گئی", maps: "M_STARTED" }, { phrase: "سٹارٹ ہوگئ", maps: "M_STARTED" }, { phrase: "start ho gai", maps: "M_STARTED" }, { phrase: "started", maps: "M_STARTED" },
  { phrase: "بند", maps: "M_STOPPED" }, { phrase: "stopped", maps: "M_STOPPED" },
  { phrase: "فلٹر تبدیل", maps: "M_MAINT" }, { phrase: "گیئر آئل تبدیل", maps: "M_MAINT" }, { phrase: "oil change", maps: "M_MAINT" },
  { phrase: "دھواں", maps: "M_ISSUE" }, { phrase: "smoke", maps: "M_ISSUE" }, { phrase: "breakdown", maps: "M_ISSUE" },
];

/* ---------------- the parser: text → structured event ---------------- */
function parseMessage(group, text, dict) {
  const t = (text || "").toLowerCase();
  const hit = dict.find((d) => t.includes(d.phrase.toLowerCase()));
  // labor: "دن والی شفٹ میں17 بندے" / "رات والی شفٹ میں13"
  const labor = text && text.match(/(دن|رات)\s*والی\s*شفٹ\s*میں\s*(\d+)/);
  if (labor) return { kind: "LABOR", shift: labor[1] === "دن" ? "DAY" : "NIGHT", count: +labor[2] };
  // machine number: مشین نمبر03 / machine 5 / نمبر 4 / group name #NN
  let mno = null;
  const m1 = text && text.match(/(?:مشین\s*نمبر\s*|machine\s*#?\s*)(\d{1,2})/i);
  const m2 = group.match(/#\s*0?(\d{1,2})/);
  if (m1) mno = String(+m1[1]).padStart(2, "0");
  else if (m2 && hit && hit.maps.startsWith("M_")) mno = String(+m2[1]).padStart(2, "0");
  // filter runtime hours: "1725 گھنٹے"
  const hrs = text && text.match(/(\d{3,5})\s*گھنٹ/);
  if (!hit) return null;
  if (hit.maps === "POWER_ON") return { kind: "POWER", state: "ON" };
  if (hit.maps === "POWER_OFF") return { kind: "POWER", state: "OFF" };
  if (hit.maps === "GEN_ON") return { kind: "GEN", state: "ON" };
  if (hit.maps === "GEN_OFF") return { kind: "GEN", state: "OFF" };
  if (mno) {
    const cls = { M_STARTED: "RUNNING", M_STOPPED: "STOPPED", M_MAINT: "MAINTENANCE", M_ISSUE: "ISSUE" }[hit.maps];
    return { kind: "MACHINE", machine: mno, cls, hours: hrs ? +hrs[1] : null };
  }
  return null;
}

/* --- map a bridge event (the /api/ingest contract) to the UI's shape --- */
function mapEvent(e) {
  const text = e.raw_text || e.caption || "";
  return {
    id: e.event_id,
    ts: e.ts,
    group: e.source_group || "Unknown",
    sender: e.sender_name || "unknown",
    text,
    media: e.media || null,
    system_action: e.system_action || null,
    enrichment: e.enrichment || null,
  };
}

// Below this LLM confidence, a parse is surfaced for human review in Alerts.
const REVIEW_THRESHOLD = 0.55;

/* ---------------- manual-entry seed (not from the bridge) ---------------- */
/* Accounting, reports and dispatch come from sheets / the floor office, not
   the WhatsApp feed. These stay local until each is wired to its own source. */
const SEED_ACC = {
  asOf: "Tue, 7 July 2026",
  cashInHand: 881630, dealersPayable: 1588000, virkBalance: 1279200, totalPayable: 2867200,
  stoneStock: 1817.21, deliveredToday: 70.5,
  vendors: [
    { v: "Shell Filling Station", amt: 122160, kind: "Advance" },
    { v: "Caltex Petroleum", amt: 1188744, kind: "Advance" },
    { v: "PSO Filling Station", amt: 0, kind: "NIL" },
    { v: "GO Filling Station", amt: 1800, kind: "Advance" },
    { v: "Virk Petroleum A/C", amt: 1279200, kind: "Balance" },
  ],
  receipts: [
    { no: "JULY_003", date: "Mon, 6 Jul", from: "Cmdr (R) Haider Rafique", amount: 500000, purpose: "Stone trucks fare payment" },
    { no: "JULY_002", date: "Sat, 4 Jul", from: "Cmdr (R) Haider Rafique", amount: 1000000, purpose: "Stone trucks fare payment" },
    { no: "JULY_001", date: "Wed, 1 Jul", from: "Cmdr (R) Haider Rafique", amount: 500000, purpose: "Stone trucks fare payment" },
  ],
  ledger: [
    { d: "04 Jul", total: 1981.29, del: 60.0, stock: 1921.29 }, { d: "05 Jul", total: 2009.31, del: 101.6, stock: 1907.71 },
    { d: "06 Jul", total: 1907.71, del: 20.0, stock: 1887.71 }, { d: "07 Jul", total: 1887.71, del: 70.5, stock: 1817.21 },
  ],
};
const SEED_REPORTS = [
  { cat: "Lab Reports", sub: "Nadeem", date: "06 07 2026", by: "Asif Electric", time: "3:22 PM" },
  { cat: "Lab Reports", sub: "Siddique", date: "06 07 2026", by: "Asif Electric", time: "3:21 PM" },
  { cat: "Lab Reports", sub: "Allah Ditta", date: "06 07 2026", by: "Asif Electric", time: "3:22 PM" },
  { cat: "Operational State", sub: "Page 01+02", date: "06 07 2026", by: "M. Siddiq Operator", time: "6:39 AM" },
  { cat: "Meter Readings", sub: "CSP-01 / CSP-02 / AGPC", date: "01 07 2026", by: "Ali Raza", time: "9:48 AM" },
  { cat: "Internal Reports", sub: "Crushing / Loading / Driver / Diesel", date: "01 07 2026", by: "Ali Raza", time: "12:44 PM" },
  { cat: "Bag Store", sub: "CC#25, CC#15, CC#30 REQUIRED", date: "01 07 2026", by: "Ali Raza", time: "10:05 AM" },
  { cat: "Cash Receipts", sub: "JULY_003 — Rs 500,000", date: "06 07 2026", by: "Ali Raza", time: "3:06 PM" },
];
const SEED_DISPATCH = [
  { id: 1, dc: "641", client: "Munza Sb", code: "CC#50", tons: 10, truck: "LZB-6273", driver: "F-R", out: "2026-07-08T08:45:00+05:00", in: "2026-07-08T11:30:00+05:00", dest: "Lahore", status: "DELIVERED" },
  { id: 2, dc: "642", client: "Mumtaz Sb", code: "CC#70", tons: 10, truck: "LES-3259", driver: "SH-K", out: "2026-07-08T07:30:00+05:00", in: null, dest: "Sheikhupura", status: "EN_ROUTE" },
  { id: 3, dc: "643", client: "NKF", code: "CC#40", tons: 10, truck: "LET-9858", driver: "A-D", out: "2026-07-08T07:30:00+05:00", in: null, dest: "Lahore", status: "EN_ROUTE" },
  { id: 4, dc: "644", client: "Tariq Sb", code: "CC#15", tons: 10, truck: "CAF-4711", driver: "S-T", out: "2026-07-08T08:50:00+05:00", in: null, dest: "Kasur", status: "EN_ROUTE" },
];

/* ---------------- persisted settings (localStorage) ---------------- */
function usePersistentState(key, initial) {
  const [val, setVal] = useState(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw != null ? JSON.parse(raw) : initial;
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {
      /* ignore quota / private-mode errors */
    }
  }, [key, val]);
  return [val, setVal];
}

/* ============================ UI atoms ============================ */
const Dot = ({ c }) => <span className={`inline-block w-2.5 h-2.5 rounded-full ${c} shadow`} />;
const Tag = ({ children, tone = "zinc" }) => (
  <span className={`text-[10px] font-semibold tracking-widest uppercase px-1.5 py-0.5 rounded border border-${tone}-700 text-${tone}-300 bg-${tone}-900`}>{children}</span>
);
const Panel = ({ title, right, children, className = "" }) => (
  <section className={`bg-zinc-900 border border-zinc-800 rounded-lg ${className}`}>
    {title && (
      <header className="flex items-center justify-between px-4 py-2.5 border-b border-zinc-800">
        <h3 className="text-[11px] font-bold tracking-[0.18em] uppercase text-zinc-400">{title}</h3>
        {right}
      </header>
    )}
    <div className="p-4">{children}</div>
  </section>
);
const Num = ({ children, className = "" }) => <span className={`font-mono tabular-nums ${className}`}>{children}</span>;
const Ur = ({ children }) => <span dir="rtl" style={{ fontFamily: "'Noto Nastaliq Urdu','Noto Naskh Arabic',serif" }}>{children}</span>;

const powerDot = (s) => (s === "ON" ? "bg-emerald-400" : s === "OFF" ? "bg-red-500" : "bg-zinc-600");
const genDot = (s) => (s === "ON" ? "bg-amber-400" : "bg-zinc-600");

/* ============================ APP ============================ */
export default function App() {
  const [tab, setTab] = useState("floor");
  const [dict, setDict] = usePersistentState("csp.dict", DEFAULT_DICT);
  const [products, setProducts] = usePersistentState("csp.products", DEFAULT_PRODUCTS);
  const [dieselRate, setDieselRate] = usePersistentState("csp.dieselRate", 315);
  const [dieselBal] = useState(902);
  const [filterThresh, setFilterThresh] = usePersistentState("csp.filterThresh", 1500);
  const [dispatches, setDispatches] = useState(SEED_DISPATCH);
  const [checkin, setCheckin] = useState(false);

  const [rawEvents, setRawEvents] = useState([]);
  const [health, setHealth] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const [, forceTick] = useState(0);

  /* ---- live poll: events + bridge health ---- */
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const [er, hr] = await Promise.all([
          fetch("/api/events?limit=1000&order=asc"),
          fetch("/api/health"),
        ]);
        if (!alive) return;
        if (er.ok) {
          const j = await er.json();
          setRawEvents((j.events || []).map(mapEvent));
        }
        if (hr.ok) setHealth(await hr.json());
        setLoadError(false);
      } catch {
        if (alive) setLoadError(true);
      }
    };
    load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  /* ---- keep elapsed-time readouts live ---- */
  useEffect(() => {
    const t = setInterval(() => {
      NOW = new Date();
      forceTick((x) => x + 1);
    }, 30000);
    return () => clearInterval(t);
  }, []);

  /* ---- resolve each event's parse: LLM enrichment is authoritative once
         done; until then (or if the parser is disabled) fall back to the
         built-in phrase parser so the floor still shows something. ---- */
  const events = useMemo(
    () =>
      rawEvents.map((e) => {
        const enr = e.enrichment;
        if (enr && enr.status === "done") {
          return {
            ...e,
            parsed: enr.parsed || null,
            parseSource: "ai",
            confidence: enr.confidence,
            summary: enr.summary,
            extracted: enr.extracted || null,
            parseStatus: enr.status,
          };
        }
        return {
          ...e,
          parsed: parseMessage(e.group, e.text, dict),
          parseSource: "dict",
          confidence: null,
          summary: null,
          extracted: null,
          parseStatus: enr?.status || "pending",
        };
      }),
    [rawEvents, dict]
  );

  /* ---- derive live floor state from the event stream ---- */
  const derived = useMemo(() => {
    const sorted = [...events].sort((a, b) => new Date(a.ts) - new Date(b.ts));
    let power = { state: "UNKNOWN", since: NOW };
    let gen = { state: "UNKNOWN", since: NOW };
    // Machines start UNKNOWN — state is asserted only once an event says so.
    const machines = {
      "03": { state: "UNKNOWN", last: null, ts: null, hours: null, issue: null },
      "04": { state: "UNKNOWN", last: null, ts: null, hours: null, issue: null },
      "05": { state: "UNKNOWN", last: null, ts: null, hours: null, issue: null },
    };
    let labor = { DAY: null, NIGHT: null };
    const outages = [];
    let offAt = null;
    const powerTimeline = [];
    sorted.forEach((e) => {
      const p = e.parsed;
      if (!p) return;
      if (p.kind === "POWER") {
        powerTimeline.push({ ts: e.ts, state: p.state });
        if (p.state === "OFF" && power.state === "ON") offAt = e.ts;
        if (p.state === "ON" && power.state === "OFF" && offAt) { outages.push({ from: offAt, to: e.ts }); offAt = null; }
        power = { state: p.state, since: e.ts };
      }
      if (p.kind === "GEN") gen = { state: p.state, since: e.ts };
      if (p.kind === "LABOR") labor[p.shift] = { count: p.count, ts: e.ts };
      if (p.kind === "MACHINE" && machines[p.machine]) {
        const m = machines[p.machine];
        m.state = p.cls === "ISSUE" ? "ISSUE" : p.cls;
        m.last = e.text; m.ts = e.ts;
        if (p.hours) m.hours = p.hours;
        if (p.cls === "ISSUE") m.issue = e.text;
      }
    });
    if (power.state === "OFF" && offAt) outages.push({ from: offAt, to: NOW, open: true });
    const outageMins = outages.reduce((s, o) => s + mins(o.from, o.to), 0);
    return { power, gen, machines, labor, outages, outageMins, powerTimeline };
  }, [events]);

  const alerts = useMemo(() => {
    const a = [];
    if (health && !health.connected)
      a.push({ tone: "red", text: "Bridge offline — no heartbeat received recently. Floor status may be stale.", ts: health.last_heartbeat_at });
    Object.entries(derived.machines).forEach(([no, m]) => {
      if (m.state === "ISSUE") a.push({ tone: "red", text: `Machine ${no} — issue reported: ${m.last}`, ts: m.ts });
      if (m.hours != null && m.hours >= filterThresh) a.push({ tone: "amber", text: `Machine ${no} — filter runtime ${m.hours}h ≥ ${filterThresh}h threshold. Schedule filter change.`, ts: null });
      if (m.state === "MAINTENANCE") a.push({ tone: "amber", text: `Machine ${no} — under maintenance (filter change in progress)`, ts: m.ts });
    });
    if (derived.power.state === "OFF" && mins(derived.power.since, NOW) > 15)
      a.push({ tone: "red", text: `Grid power OFF for ${dur(mins(derived.power.since, NOW))}`, ts: derived.power.since });
    // Review queue: parser errors, and low-confidence LLM parses. When the LLM
    // parser is off, fall back to flagging anything the phrase parser missed.
    const enrichOn = health?.enrichment?.enabled;
    events.forEach((e) => {
      if (e.parseStatus === "error")
        a.push({ tone: "amber", text: `Parser error in ${e.group}: “${(e.text || "[image]").slice(0, 50)}”`, ts: e.ts, review: true });
      else if (e.parseSource === "ai" && e.confidence != null && e.confidence < REVIEW_THRESHOLD)
        a.push({ tone: "zinc", text: `Low-confidence parse (${Math.round(e.confidence * 100)}%) in ${e.group}: ${e.summary || e.text.slice(0, 50)}`, ts: e.ts, review: true });
      else if (!enrichOn && !e.parsed && e.text)
        a.push({ tone: "zinc", text: `Unparsed message in ${e.group}: “${e.text.slice(0, 60)}”`, ts: e.ts, review: true });
    });
    return a;
  }, [derived, events, filterThresh, health]);

  const stateColor = { RUNNING: "bg-emerald-400", STOPPED: "bg-zinc-500", MAINTENANCE: "bg-amber-400", ISSUE: "bg-red-500", UNKNOWN: "bg-zinc-600" };
  const enRoute = dispatches.filter((d) => d.status === "EN_ROUTE");
  const doneToday = dispatches.filter((d) => d.status === "DELIVERED");
  const tonsOut = dispatches.reduce((s, d) => s + d.tons, 0);
  const valueOut = dispatches.reduce((s, d) => s + d.tons * 1000 * (products.find((p) => p.code === d.code)?.rate || 0), 0);

  const TABS = [
    ["floor", "Floor"], ["dispatch", "Dispatch"], ["reports", "Reports"],
    ["accounts", "Accounts"], ["alerts", `Alerts${alerts.length ? " · " + alerts.length : ""}`],
    ["ingest", "Ingest"], ["settings", "Settings"],
  ];

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-200 antialiased" style={{ fontFamily: "'Inter','Segoe UI',system-ui,sans-serif" }}>
      {/* ======= top bar ======= */}
      <div className="sticky top-0 z-40 bg-zinc-950/95 backdrop-blur border-b border-zinc-800">
        <div className="max-w-6xl mx-auto px-4 py-3 flex flex-wrap items-center gap-x-6 gap-y-2">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded bg-zinc-800 border border-zinc-700 grid place-items-center font-black text-sky-400 text-sm">C</div>
            <div>
              <div className="text-sm font-bold tracking-wide">COMMANDER STONE PRODUCTS</div>
              <div className="text-[10px] uppercase tracking-[0.2em] text-zinc-500">Operations · {fmtD(NOW)} · {fmtT(NOW)} PKT</div>
            </div>
          </div>
          <div className="flex items-center gap-5 ml-auto text-xs">
            <span className="flex items-center gap-2"><Dot c={powerDot(derived.power.state)} /> POWER {derived.power.state}</span>
            <span className="flex items-center gap-2"><Dot c={genDot(derived.gen.state)} /> GEN {derived.gen.state}</span>
            <span className="text-zinc-400">Labor <Num className="text-zinc-100">{derived.labor.DAY?.count ?? "—"}</Num>/<Num className="text-zinc-100">{derived.labor.NIGHT?.count ?? "—"}</Num></span>
            <span className="flex items-center gap-2" title={health?.last_heartbeat_at ? "last heartbeat " + fmtT(health.last_heartbeat_at) : "no heartbeat yet"}>
              <Dot c={health?.connected ? "bg-emerald-400" : "bg-red-500"} /> Bridge {health ? (health.connected ? "live" : "offline") : "…"}
            </span>
            <button onClick={() => setCheckin(true)} className="px-3 py-1.5 rounded bg-sky-500/10 border border-sky-500/40 text-sky-300 font-semibold hover:bg-sky-500/20">Daily check-in</button>
          </div>
        </div>
        <nav className="max-w-6xl mx-auto px-4 flex gap-1 overflow-x-auto">
          {TABS.map(([k, label]) => (
            <button key={k} onClick={() => setTab(k)}
              className={`px-3.5 py-2 text-xs font-semibold tracking-wide border-b-2 whitespace-nowrap ${tab === k ? "border-sky-400 text-sky-300" : "border-transparent text-zinc-500 hover:text-zinc-300"}`}>
              {label}
            </button>
          ))}
        </nav>
      </div>

      {loadError && (
        <div className="max-w-6xl mx-auto px-4 pt-4">
          <div className="border border-red-800 bg-red-500/10 text-red-200 rounded px-3 py-2 text-sm">
            Can't reach the dashboard API. Is the server running on :8000? (<span className="font-mono">npm start</span>)
          </div>
        </div>
      )}

      <main className="max-w-6xl mx-auto px-4 py-5 space-y-4">
        {tab === "floor" && <Floor d={derived} dieselBal={dieselBal} dieselRate={dieselRate} stateColor={stateColor} filterThresh={filterThresh} tonsOut={tonsOut} stock={SEED_ACC.stoneStock} events={events} />}
        {tab === "dispatch" && <Dispatch dispatches={dispatches} setDispatches={setDispatches} products={products} enRoute={enRoute} done={doneToday} tonsOut={tonsOut} valueOut={valueOut} />}
        {tab === "reports" && <Reports />}
        {tab === "accounts" && <Accounts acc={SEED_ACC} />}
        {tab === "alerts" && <Alerts alerts={alerts} />}
        {tab === "ingest" && <Ingest dict={dict} events={events} health={health} />}
        {tab === "settings" && <Settings {...{ products, setProducts, dieselRate, setDieselRate, dict, setDict, filterThresh, setFilterThresh }} />}
      </main>

      {checkin && <CheckIn d={derived} alerts={alerts} stateColor={stateColor} onClose={() => setCheckin(false)} />}
    </div>
  );
}

/* ============================ FLOOR ============================ */
function Floor({ d, dieselBal, dieselRate, stateColor, filterThresh, tonsOut, stock, events }) {
  const powerFor = dur(mins(d.power.since, NOW));
  return (
    <>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* POWER tile */}
        <Panel title="Power" right={<Tag tone={d.power.state === "ON" ? "emerald" : d.power.state === "OFF" ? "red" : "zinc"}>{d.power.state}</Tag>} className="md:col-span-1">
          <div className="flex items-baseline gap-3">
            <Dot c={powerDot(d.power.state)} />
            <div className="text-3xl font-bold"><Num>{d.power.state}</Num></div>
            {d.power.state !== "UNKNOWN" && <div className="text-sm text-zinc-400">for <Num className="text-zinc-200">{powerFor}</Num></div>}
          </div>
          <div className="mt-3 text-sm text-zinc-400 flex items-center gap-2">
            <Dot c={genDot(d.gen.state)} />
            Generator <b className="text-zinc-200">{d.gen.state}</b>
            {d.gen.state !== "UNKNOWN" && <><span className="text-zinc-600">·</span> since {fmtT(d.gen.since)}</>}
          </div>
          <div className="mt-3 text-xs text-zinc-500">
            Today: <Num className="text-zinc-300">{d.outages.length}</Num> outage{d.outages.length !== 1 && "s"}, <Num className="text-zinc-300">{dur(d.outageMins)}</Num> total
          </div>
          {/* 24h strip — the chart-recorder */}
          <PowerStrip outages={d.outages} />
        </Panel>

        {/* MACHINES */}
        <Panel title="Machines" className="md:col-span-2">
          <div className="space-y-2">
            {Object.entries(d.machines).map(([no, m]) => (
              <div key={no} className="flex items-center gap-3 bg-zinc-950 border border-zinc-800 rounded px-3 py-2.5">
                <Dot c={stateColor[m.state]} />
                <div className="w-24 font-mono font-bold">M#{no}</div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm truncate">
                    {m.state === "ISSUE" && <span className="text-red-400 font-semibold mr-1">ISSUE:</span>}
                    {m.state === "MAINTENANCE" && <span className="text-amber-400 font-semibold mr-1">MAINT:</span>}
                    {m.last ? (/[؀-ۿ]/.test(m.last) ? <Ur>{m.last}</Ur> : m.last) : <span className="text-zinc-600">no events yet</span>}
                  </div>
                  <div className="text-[11px] text-zinc-500">
                    {m.ts ? fmtT(m.ts) + " · " : ""}filter runtime{" "}
                    <Num className={m.hours != null && m.hours >= filterThresh ? "text-amber-400" : "text-zinc-400"}>{m.hours != null ? `${m.hours} h` : "—"}</Num>
                  </div>
                </div>
                <Tag tone={{ RUNNING: "emerald", STOPPED: "zinc", MAINTENANCE: "amber", ISSUE: "red", UNKNOWN: "zinc" }[m.state]}>{m.state}</Tag>
              </div>
            ))}
          </div>
        </Panel>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <Panel title="Labor today">
          <div className="flex gap-6">
            <div><div className="text-3xl font-bold"><Num>{d.labor.DAY?.count ?? "—"}</Num></div><div className="text-[11px] uppercase tracking-widest text-zinc-500">Day shift</div></div>
            <div><div className="text-3xl font-bold text-zinc-400"><Num>{d.labor.NIGHT?.count ?? "—"}</Num></div><div className="text-[11px] uppercase tracking-widest text-zinc-500">Night shift</div></div>
          </div>
          <div className="mt-2 text-[11px] text-zinc-500">{d.labor.DAY ? "Parsed " + fmtT(d.labor.DAY.ts) + " from CSP - Administration" : "Awaiting today's shift count"}</div>
        </Panel>
        <Panel title="Dispatched today">
          <div className="text-3xl font-bold"><Num>{tonsOut}</Num> <span className="text-base text-zinc-500 font-normal">tons</span></div>
          <div className="mt-2 text-[11px] text-zinc-500">see Dispatch tab · manual entry</div>
        </Panel>
        <Panel title="Stone stock">
          <div className="text-3xl font-bold"><Num>{stock.toLocaleString()}</Num> <span className="text-base text-zinc-500 font-normal">tons</span></div>
          <div className="mt-2 text-[11px] text-zinc-500">as of 7 Jul sheet · manual entry</div>
        </Panel>
        <Panel title="Diesel">
          <div className="text-3xl font-bold"><Num>{dieselBal}</Num> <span className="text-base text-zinc-500 font-normal">L</span></div>
          <div className="mt-2 text-[11px] text-zinc-500">Rate <Num className="text-zinc-300">Rs {dieselRate}/L</Num> · rates revise with POL</div>
        </Panel>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Panel title="Raw stone intake — latest" right={<Tag>CSP - Stone Quality</Tag>}>
          <StoneIntake events={events} />
          <div className="mt-2 text-[11px] text-zinc-500">Photos arrive via the bridge; thumbnails show supplier caption + time when media is available on the shared disk.</div>
        </Panel>
        <Panel title="Live message feed" right={<Tag tone="sky">Parsed</Tag>}>
          <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
            {events.length === 0 && <div className="text-sm text-zinc-500">No messages yet. Send one through the bridge (or run <span className="font-mono">npm run smoke</span>).</div>}
            {[...events].sort((a, b) => new Date(b.ts) - new Date(a.ts)).map((e) => (
              <div key={e.id} className="text-xs flex gap-2 items-start">
                <span className="font-mono text-zinc-600 shrink-0 w-14">{fmtT(e.ts)}</span>
                <span className="text-zinc-500 shrink-0 hidden sm:inline w-36 truncate">{e.group.replace("CSP - ", "")}</span>
                <span className="flex-1 min-w-0 truncate">{e.text ? (/[؀-ۿ]/.test(e.text) ? <Ur>{e.text}</Ur> : e.text) : <span className="text-zinc-600">[{e.system_action || e.media?.mime || "no text"}]</span>}</span>
                <span className={`shrink-0 w-2 h-2 rounded-full mt-1 ${e.parsed ? "bg-emerald-500" : "bg-zinc-600"}`} title={e.parsed ? "parsed" : "unparsed"} />
              </div>
            ))}
          </div>
        </Panel>
      </div>
    </>
  );
}

function StoneIntake({ events }) {
  const shots = events
    .filter((e) => e.group.toLowerCase().includes("stone") && e.media)
    .sort((a, b) => new Date(b.ts) - new Date(a.ts))
    .slice(0, 4);
  if (shots.length === 0)
    return <div className="text-sm text-zinc-500">No stone-quality photos yet.</div>;
  return (
    <div className="grid grid-cols-4 gap-2">
      {shots.map((e) => (
        <div key={e.id} className="aspect-square rounded bg-zinc-800 border border-zinc-700 overflow-hidden grid place-items-end p-1.5">
          {e.media?.url && <img src={e.media.url} alt="" className="absolute inset-0 w-full h-full object-cover" />}
          <span className="relative text-[9px] text-zinc-300 leading-tight">{fmtT(e.ts)}</span>
        </div>
      ))}
    </div>
  );
}

function PowerStrip({ outages }) {
  // last 24h strip: green base, red outage segments
  const start = new Date(NOW.getTime() - 24 * 3600 * 1000);
  const segs = outages.map((o) => {
    const a = Math.max(0, (new Date(o.from) - start) / (24 * 3600 * 1000));
    const b = Math.min(1, (new Date(o.to) - start) / (24 * 3600 * 1000));
    return { left: a * 100, width: Math.max(0.5, (b - a) * 100) };
  });
  return (
    <div className="mt-4">
      <div className="relative h-4 rounded-sm bg-emerald-500/25 border border-emerald-800 overflow-hidden">
        {segs.map((s, i) => <div key={i} className="absolute top-0 bottom-0 bg-red-500/80" style={{ left: s.left + "%", width: s.width + "%" }} />)}
      </div>
      <div className="flex justify-between text-[9px] font-mono text-zinc-600 mt-1"><span>-24h</span><span>-12h</span><span>now</span></div>
    </div>
  );
}

/* ============================ DISPATCH ============================ */
function Dispatch({ dispatches, setDispatches, products, enRoute, done, tonsOut, valueOut }) {
  const [f, setF] = useState({ dc: "", client: "", code: "CC#40", tons: "", truck: TRUCKS[0], driver: "", dest: "" });
  const inp = "w-full bg-zinc-950 border border-zinc-700 rounded px-2.5 py-2 text-sm focus:outline-none focus:border-sky-500";
  const submit = () => {
    if (!f.client || !f.tons) return;
    setDispatches((d) => [...d, { id: Date.now(), ...f, tons: +f.tons, out: NOW.toISOString(), in: null, status: "EN_ROUTE" }]);
    setF({ dc: "", client: "", code: "CC#40", tons: "", truck: TRUCKS[0], driver: "", dest: "" });
  };
  const arrive = (id) => setDispatches((d) => d.map((x) => (x.id === id ? { ...x, status: "DELIVERED", in: NOW.toISOString() } : x)));
  const mesh = products.find((p) => p.code === f.code)?.mesh || "";
  const byProduct = {};
  dispatches.forEach((d) => (byProduct[d.code] = (byProduct[d.code] || 0) + d.tons));
  return (
    <>
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Panel title="Dispatch entry" className="lg:col-span-1">
          <div className="grid grid-cols-2 gap-2.5">
            <label className="text-xs text-zinc-500">Chalan / D.C<input className={inp} value={f.dc} onChange={(e) => setF({ ...f, dc: e.target.value })} placeholder="645" /></label>
            <label className="text-xs text-zinc-500">Client<input className={inp} value={f.client} onChange={(e) => setF({ ...f, client: e.target.value })} placeholder="NKF" /></label>
            <label className="text-xs text-zinc-500">Product
              <select className={inp} value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })}>{products.map((p) => <option key={p.code}>{p.code}</option>)}</select>
            </label>
            <label className="text-xs text-zinc-500">Mesh<input className={inp} value={mesh} readOnly /></label>
            <label className="text-xs text-zinc-500">Weight (tons)<input className={inp} type="number" value={f.tons} onChange={(e) => setF({ ...f, tons: e.target.value })} placeholder="10" /></label>
            <label className="text-xs text-zinc-500">Truck
              <select className={inp} value={f.truck} onChange={(e) => setF({ ...f, truck: e.target.value })}>{TRUCKS.map((t) => <option key={t}>{t}</option>)}</select>
            </label>
            <label className="text-xs text-zinc-500">Driver<input className={inp} value={f.driver} onChange={(e) => setF({ ...f, driver: e.target.value })} placeholder="A-D" /></label>
            <label className="text-xs text-zinc-500">Destination<input className={inp} value={f.dest} onChange={(e) => setF({ ...f, dest: e.target.value })} placeholder="Lahore" /></label>
          </div>
          <button onClick={submit} className="mt-3 w-full py-2 rounded bg-sky-500 text-zinc-950 font-bold text-sm hover:bg-sky-400">Dispatch truck</button>
          <p className="mt-2 text-[11px] text-zinc-500">OUT time is set to now. Mirrors the paper chalan sheet columns.</p>
        </Panel>

        <div className="lg:col-span-2 space-y-4">
          <Panel title={`En route now · ${enRoute.length}`} right={<Tag tone="sky">Live</Tag>}>
            {enRoute.length === 0 && <div className="text-sm text-zinc-500">No trucks on the road. Dispatch one from the form.</div>}
            <div className="space-y-2">
              {enRoute.map((d) => (
                <div key={d.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 bg-zinc-950 border border-zinc-800 rounded px-3 py-2.5 text-sm">
                  <span className="font-mono font-bold text-sky-300">{d.truck}</span>
                  <span className="text-zinc-300">{d.client}</span>
                  <span className="text-zinc-500">{d.code} · <Num>{d.tons}</Num> t</span>
                  <span className="text-zinc-500">{d.dest}</span>
                  <span className="ml-auto text-zinc-400">out {fmtT(d.out)} · <Num className="text-zinc-200">{dur(mins(d.out, NOW))}</Num> elapsed</span>
                  <button onClick={() => arrive(d.id)} className="px-2 py-1 rounded border border-emerald-700 text-xs text-emerald-300 hover:bg-emerald-500/10">Mark arrived</button>
                </div>
              ))}
            </div>
          </Panel>

          <Panel title="Today's totals">
            <div className="grid grid-cols-3 gap-4 text-center">
              <div><div className="text-2xl font-bold"><Num>{tonsOut}</Num> t</div><div className="text-[11px] uppercase tracking-widest text-zinc-500">Total out</div></div>
              <div><div className="text-2xl font-bold"><Num>{done.length}</Num>/<Num>{dispatches.length}</Num></div><div className="text-[11px] uppercase tracking-widest text-zinc-500">Delivered</div></div>
              <div><div className="text-2xl font-bold"><Num>{rs(valueOut)}</Num></div><div className="text-[11px] uppercase tracking-widest text-zinc-500">Value (tons × rate)</div></div>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              {Object.entries(byProduct).map(([c, t]) => (
                <span key={c} className="text-xs bg-zinc-950 border border-zinc-800 rounded px-2 py-1">{c} <Num className="text-sky-300">{t} t</Num></span>
              ))}
            </div>
          </Panel>
        </div>
      </div>

      <Panel title="All chalans today">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-[10px] uppercase tracking-widest text-zinc-500 border-b border-zinc-800">
              <th className="py-2">D.C</th><th>Client</th><th>Code</th><th className="text-right">Tons</th><th>Truck</th><th>Driver</th><th>Out</th><th>In</th><th>Status</th></tr></thead>
            <tbody>
              {dispatches.map((d) => (
                <tr key={d.id} className="border-b border-zinc-900">
                  <td className="py-2 font-mono">{d.dc || "—"}</td><td>{d.client}</td><td className="text-zinc-400">{d.code}</td>
                  <td className="text-right font-mono">{d.tons}</td><td className="font-mono text-zinc-400">{d.truck}</td><td>{d.driver}</td>
                  <td className="font-mono text-zinc-500">{fmtT(d.out)}</td><td className="font-mono text-zinc-500">{d.in ? fmtT(d.in) : "—"}</td>
                  <td><Tag tone={d.status === "DELIVERED" ? "emerald" : "sky"}>{d.status === "DELIVERED" ? "Delivered" : "En route"}</Tag></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </>
  );
}

/* ============================ REPORTS ============================ */
function Reports() {
  const cats = [...new Set(SEED_REPORTS.map((r) => r.cat))];
  const [cat, setCat] = useState(cats[0]);
  return (
    <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
      <Panel title="Categories" className="md:col-span-1">
        <div className="space-y-1">
          {cats.map((c) => (
            <button key={c} onClick={() => setCat(c)}
              className={`w-full text-left px-3 py-2 rounded text-sm ${cat === c ? "bg-sky-500/10 border border-sky-500/40 text-sky-300" : "border border-transparent text-zinc-400 hover:bg-zinc-800"}`}>
              {c}
            </button>
          ))}
        </div>
      </Panel>
      <Panel title={cat} right={<Tag tone="sky">Latest pinned</Tag>} className="md:col-span-3">
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {SEED_REPORTS.filter((r) => r.cat === cat).map((r, i) => (
            <div key={i} className={`rounded border p-3 ${i === 0 ? "border-sky-500/50 bg-sky-500/5" : "border-zinc-800 bg-zinc-950"}`}>
              <div className="aspect-[3/4] rounded bg-zinc-800 border border-zinc-700 mb-2 grid place-items-center text-[10px] text-zinc-500">sheet image</div>
              <div className="text-xs font-semibold">{r.sub}</div>
              <div className="text-[11px] text-zinc-500 font-mono mt-0.5">{r.date} · {r.time}</div>
              <div className="text-[11px] text-zinc-600">{r.by}</div>
              {i === 0 && <div className="mt-1"><Tag tone="sky">Latest</Tag></div>}
            </div>
          ))}
        </div>
        <p className="mt-3 text-[11px] text-zinc-500">
          Manual/placeholder set. Once report images route through the bridge, cards render from stored media auto-tagged by source group and date caption.
        </p>
      </Panel>
    </div>
  );
}

/* ============================ ACCOUNTS ============================ */
function Accounts({ acc }) {
  return (
    <>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {[
          ["Cash in hand", acc.cashInHand, "emerald"],
          ["Dealers payable", acc.dealersPayable, "amber"],
          ["Virk balance", acc.virkBalance, "red"],
          ["Total payable", acc.totalPayable, "red"],
        ].map(([label, v, tone]) => (
          <Panel key={label} title={label}>
            <div className={`text-2xl font-bold text-${tone}-300`}><Num>{rs(v)}</Num></div>
            <div className="mt-1 text-[11px] text-zinc-500">as of {acc.asOf} · manual entry</div>
          </Panel>
        ))}
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Panel title="Fuel vendor balances">
          <div className="space-y-2">
            {acc.vendors.map((v) => (
              <div key={v.v} className="flex items-center justify-between bg-zinc-950 border border-zinc-800 rounded px-3 py-2 text-sm">
                <span className="text-zinc-300">{v.v}</span>
                <span className="flex items-center gap-2">
                  <Num className={v.kind === "Balance" ? "text-red-300" : "text-emerald-300"}>{v.amt ? rs(v.amt) : "—"}</Num>
                  <Tag tone={v.kind === "Balance" ? "red" : v.kind === "NIL" ? "zinc" : "emerald"}>{v.kind}</Tag>
                </span>
              </div>
            ))}
          </div>
        </Panel>
        <Panel title="Cash receipts">
          <div className="space-y-2">
            {acc.receipts.map((r) => (
              <div key={r.no} className="bg-zinc-950 border border-zinc-800 rounded px-3 py-2 text-sm flex flex-wrap gap-x-3 gap-y-0.5">
                <span className="font-mono text-sky-300">{r.no}</span>
                <span className="text-zinc-400">{r.date}</span>
                <span className="text-zinc-300">{r.from}</span>
                <span className="ml-auto font-mono font-bold">{rs(r.amount)}</span>
                <span className="w-full text-[11px] text-zinc-500">{r.purpose} · receipt image attached</span>
              </div>
            ))}
          </div>
        </Panel>
      </div>
      <Panel title="Daily stone stock ledger">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-[10px] uppercase tracking-widest text-zinc-500 border-b border-zinc-800">
              <th className="py-2">Date</th><th className="text-right">Total stone</th><th className="text-right">Delivered</th><th className="text-right">Stock</th><th className="w-1/3">Trend</th></tr></thead>
            <tbody>
              {acc.ledger.map((l) => (
                <tr key={l.d} className="border-b border-zinc-900">
                  <td className="py-2 font-mono text-zinc-400">{l.d}</td>
                  <td className="text-right font-mono">{l.total.toLocaleString()}</td>
                  <td className="text-right font-mono text-amber-300">{l.del}</td>
                  <td className="text-right font-mono font-bold">{l.stock.toLocaleString()}</td>
                  <td><div className="h-2 bg-zinc-800 rounded overflow-hidden"><div className="h-full bg-sky-500/60" style={{ width: (l.stock / 2100) * 100 + "%" }} /></div></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </>
  );
}

/* ============================ ALERTS ============================ */
function Alerts({ alerts }) {
  const toneCls = { red: "border-red-800 bg-red-500/5", amber: "border-amber-800 bg-amber-500/5", zinc: "border-zinc-800 bg-zinc-950" };
  const dot = { red: "bg-red-500", amber: "bg-amber-400", zinc: "bg-zinc-500" };
  return (
    <Panel title="Needs attention" right={<Tag tone="red">{String(alerts.length)}</Tag>}>
      {alerts.length === 0 && <div className="text-sm text-zinc-500">All clear. Nothing needs attention right now.</div>}
      <div className="space-y-2">
        {alerts.map((a, i) => (
          <div key={i} className={`flex items-start gap-3 border rounded px-3 py-2.5 ${toneCls[a.tone]}`}>
            <Dot c={dot[a.tone]} />
            <div className="flex-1 text-sm">{/[؀-ۿ]/.test(a.text) ? <Ur>{a.text}</Ur> : a.text}</div>
            {a.ts && <span className="text-[11px] font-mono text-zinc-500">{fmtT(a.ts)}</span>}
            {a.review && <button className="text-[11px] px-2 py-1 rounded border border-zinc-700 text-zinc-300">Map phrase</button>}
          </div>
        ))}
      </div>
    </Panel>
  );
}

/* ============================ INGEST (live log + parse tester) ============================ */
function Ingest({ dict, events, health }) {
  const [group, setGroup] = useState(GROUPS[0].name);
  const [text, setText] = useState("");
  const [sims, setSims] = useState([]);
  const inp = "w-full bg-zinc-950 border border-zinc-700 rounded px-2.5 py-2 text-sm focus:outline-none focus:border-sky-500";
  const test = () => {
    if (!text.trim()) return;
    const parsed = parseMessage(group, text, dict);
    setSims((s) => [{ id: Date.now(), group, text, parsed }, ...s].slice(0, 15));
    setText("");
  };
  const last = sims[0];
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      <Panel title="Fallback parser tester">
        <p className="text-xs text-zinc-500 mb-3">
          Live messages are parsed by the <b className="text-zinc-300">server-side LLM</b> (see the log →). This tester runs the built-in <b>phrase-dictionary fallback</b> client-side — the parser used only when the LLM is unavailable. Try: <Ur>مشین نمبر03 بند</Ur>, “Light of ha”, <Ur>رات والی شفٹ میں15 بندے</Ur>.
        </p>
        <label className="text-xs text-zinc-500">Source group
          <select className={inp} value={group} onChange={(e) => setGroup(e.target.value)}>{GROUPS.map((g) => <option key={g.name}>{g.name}</option>)}</select>
        </label>
        <label className="text-xs text-zinc-500 block mt-2">Message text
          <textarea className={inp + " h-20"} value={text} onChange={(e) => setText(e.target.value)} placeholder="Light off / مشین نمبر05 سٹارٹ ہو گئی ہے" />
        </label>
        <button onClick={test} className="mt-3 w-full py-2 rounded bg-sky-500 text-zinc-950 font-bold text-sm hover:bg-sky-400">Run through router</button>
        {last && (
          <div className="mt-3 bg-zinc-950 border border-zinc-800 rounded p-3 text-xs">
            <div className="text-zinc-500 mb-1 uppercase tracking-widest text-[10px]">Router result</div>
            {last.parsed
              ? <pre className="text-emerald-300 whitespace-pre-wrap font-mono">{JSON.stringify(last.parsed, null, 1)}</pre>
              : <div className="text-amber-300">No phrase matched — a real message like this would be stored unparsed and flagged in Alerts. Add the phrase to the dictionary in Settings.</div>}
          </div>
        )}
      </Panel>
      <Panel title="Live event log" right={
        <Tag tone={health?.enrichment?.enabled ? "sky" : "zinc"}>
          {health?.enrichment?.enabled ? `LLM parser · ${health.enrichment.model}` : "LLM parser off"}
        </Tag>
      }>
        {health?.enrichment && (
          <div className="mb-2 text-[11px] text-zinc-500 flex flex-wrap gap-x-3">
            <span>{String(events.length)} events</span>
            {health.enrichment.enabled ? (
              <>
                <span className="text-emerald-400">{health.enrichment.done} parsed</span>
                {health.enrichment.pending > 0 && <span className="text-sky-400">{health.enrichment.pending} parsing…</span>}
                {health.enrichment.error > 0 && <span className="text-amber-400">{health.enrichment.error} error</span>}
              </>
            ) : (
              <span className="text-amber-400">no ANTHROPIC_API_KEY — using fallback phrase parser</span>
            )}
          </div>
        )}
        <div className="space-y-1.5 max-h-96 overflow-y-auto pr-1">
          {events.length === 0 && <div className="text-sm text-zinc-500">No events ingested yet.</div>}
          {[...events].sort((a, b) => new Date(b.ts) - new Date(a.ts)).map((e) => {
            const enrichOn = health?.enrichment?.enabled;
            const parsing = enrichOn && e.parseStatus === "pending";
            const label = parsing ? "PARSING…" : e.parsed ? e.parsed.kind : e.system_action ? e.system_action.toUpperCase() : enrichOn ? "NONE" : "UNPARSED";
            const labelCls = parsing ? "text-sky-400" : e.parsed ? "text-emerald-400" : "text-zinc-500";
            return (
              <div key={e.id} className="text-xs bg-zinc-950 border border-zinc-800 rounded px-2.5 py-2">
                <div className="flex gap-2 items-center text-zinc-500 font-mono text-[10px]">
                  <span>{fmtT(e.ts)}</span>
                  <span className="truncate">{e.group}</span>
                  {e.parseSource === "ai" && <span className="text-sky-500" title={`parsed by ${e.enrichment?.model || "LLM"}`}>AI</span>}
                  {e.confidence != null && <span className={e.confidence < REVIEW_THRESHOLD ? "text-amber-400" : "text-zinc-500"}>{Math.round(e.confidence * 100)}%</span>}
                  <span className={`ml-auto ${labelCls}`}>{label}</span>
                </div>
                <div className="mt-0.5">{e.text ? (/[؀-ۿ]/.test(e.text) ? <Ur>{e.text}</Ur> : e.text) : <span className="text-zinc-600">[{e.media?.mime || e.system_action || "no text"}]</span>}</div>
                {e.summary && <div className="mt-0.5 text-[11px] text-zinc-500 italic">{e.summary}</div>}
                {e.extracted && e.extracted.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {e.extracted.map((x, i) => (
                      <span key={i} className="text-[10px] bg-zinc-900 border border-zinc-800 rounded px-1.5 py-0.5">
                        <span className="text-zinc-500">{x.label}:</span> <span className="text-sky-300">{x.value}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Panel>
    </div>
  );
}

/* ============================ SETTINGS ============================ */
function Settings({ products, setProducts, dieselRate, setDieselRate, dict, setDict, filterThresh, setFilterThresh }) {
  const inp = "bg-zinc-950 border border-zinc-700 rounded px-2 py-1.5 text-sm focus:outline-none focus:border-sky-500";
  const [np, setNp] = useState({ phrase: "", maps: "POWER_ON" });
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <Panel title="Product rates" right={<Tag>Valid for Lahore · excl. taxes</Tag>}>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-[10px] uppercase tracking-widest text-zinc-500 border-b border-zinc-800"><th className="py-2">Code</th><th>Mesh</th><th className="text-right">Rate (Rs/kg)</th></tr></thead>
            <tbody>
              {products.map((p, i) => (
                <tr key={p.code} className="border-b border-zinc-900">
                  <td className="py-1.5 font-mono">{p.code}</td><td className="text-zinc-400 font-mono">{p.mesh}</td>
                  <td className="text-right"><input className={inp + " w-20 text-right font-mono"} type="number" value={p.rate}
                    onChange={(e) => setProducts(products.map((x, j) => (j === i ? { ...x, rate: +e.target.value } : x)))} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
          <span className="text-zinc-400">Diesel rate</span>
          <input className={inp + " w-24 text-right font-mono"} type="number" value={dieselRate} onChange={(e) => setDieselRate(+e.target.value)} /> <span className="text-zinc-500">Rs/L</span>
          <span className="text-zinc-400 ml-4">Filter alert at</span>
          <input className={inp + " w-24 text-right font-mono"} type="number" value={filterThresh} onChange={(e) => setFilterThresh(+e.target.value)} /> <span className="text-zinc-500">hours</span>
        </div>
      </Panel>

      <div className="space-y-4">
        <Panel title="Phrase dictionary" right={<Tag tone="sky">{String(dict.length)} phrases</Tag>}>
          <div className="max-h-64 overflow-y-auto pr-1 space-y-1">
            {dict.map((d, i) => (
              <div key={i} className="flex items-center gap-2 text-sm bg-zinc-950 border border-zinc-800 rounded px-2.5 py-1.5">
                <span className="flex-1">{/[؀-ۿ]/.test(d.phrase) ? <Ur>{d.phrase}</Ur> : `“${d.phrase}”`}</span>
                <span className="font-mono text-[11px] text-sky-300">{d.maps}</span>
                <button onClick={() => setDict(dict.filter((_, j) => j !== i))} className="text-zinc-600 hover:text-red-400">×</button>
              </div>
            ))}
          </div>
          <div className="mt-3 flex gap-2">
            <input className={inp + " flex-1"} placeholder="new phrase e.g. bijli gai" value={np.phrase} onChange={(e) => setNp({ ...np, phrase: e.target.value })} />
            <select className={inp} value={np.maps} onChange={(e) => setNp({ ...np, maps: e.target.value })}>
              {["POWER_ON", "POWER_OFF", "GEN_ON", "GEN_OFF", "M_STARTED", "M_STOPPED", "M_MAINT", "M_ISSUE"].map((m) => <option key={m}>{m}</option>)}
            </select>
            <button onClick={() => { if (np.phrase.trim()) { setDict([...dict, np]); setNp({ phrase: "", maps: "POWER_ON" }); } }}
              className="px-3 rounded bg-sky-500 text-zinc-950 font-bold text-sm">Add</button>
          </div>
          <p className="mt-2 text-[11px] text-zinc-500">Saved in this browser and applied immediately to the live feed — test in the Ingest tab. (Server-side shared dictionary is a follow-up.)</p>
        </Panel>
        <Panel title="Group → handler map">
          <div className="max-h-48 overflow-y-auto pr-1 space-y-1">
            {GROUPS.map((g) => (
              <div key={g.name} className="flex items-center justify-between text-sm bg-zinc-950 border border-zinc-800 rounded px-2.5 py-1.5">
                <span className="text-zinc-300 truncate">{g.name}</span><span className="font-mono text-[11px] text-zinc-500">{g.handler}</span>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-zinc-500">The bridge maps group JIDs to these canonical names in its config.yaml; the router keys on them here.</p>
        </Panel>
      </div>
    </div>
  );
}

/* ============================ DAILY CHECK-IN ============================ */
function CheckIn({ d, alerts, stateColor, onClose }) {
  const bad = alerts.filter((a) => a.tone !== "zinc");
  return (
    <div className="fixed inset-0 z-50 bg-zinc-950/95 overflow-y-auto">
      <div className="max-w-md mx-auto px-4 py-6">
        <div className="flex items-center justify-between mb-5">
          <h2 className="text-lg font-bold tracking-wide">Daily check-in · {fmtT(NOW)}</h2>
          <button onClick={onClose} className="px-3 py-1.5 rounded border border-zinc-700 text-sm text-zinc-300">Close</button>
        </div>
        {bad.length > 0 && (
          <div className="mb-4 space-y-2">
            {bad.map((a, i) => (
              <div key={i} className={`border rounded px-3 py-2.5 text-sm ${a.tone === "red" ? "border-red-800 bg-red-500/10 text-red-200" : "border-amber-800 bg-amber-500/10 text-amber-200"}`}>
                {/[؀-ۿ]/.test(a.text) ? <Ur>{a.text}</Ur> : a.text}
              </div>
            ))}
          </div>
        )}
        <div className="space-y-2 text-sm">
          <Row label="Grid power" val={`${d.power.state}${d.power.state !== "UNKNOWN" ? " · " + dur(mins(d.power.since, NOW)) : ""}`} ok={d.power.state === "ON"} dot={powerDot(d.power.state)} />
          <Row label="Generator" val={d.gen.state} ok={d.gen.state !== "OFF"} dot={genDot(d.gen.state)} />
          {Object.entries(d.machines).map(([no, m]) => (
            <Row key={no} label={`Machine ${no}`} val={m.state} ok={m.state === "RUNNING"} dot={stateColor[m.state]} />
          ))}
          <Row label="Labor — day shift" val={`${d.labor.DAY?.count ?? "—"} present`} ok />
          <Row label="Labor — night shift" val={`${d.labor.NIGHT?.count ?? "—"} present`} ok />
        </div>
        <p className="mt-4 text-[11px] text-zinc-500">Red and amber items float to the top. Designed to be read on the phone while walking the floor.</p>
      </div>
    </div>
  );
}
function Row({ label, val, ok, dot }) {
  return (
    <div className="flex items-center gap-3 bg-zinc-900 border border-zinc-800 rounded px-3 py-3">
      <Dot c={dot || (ok ? "bg-emerald-400" : "bg-red-500")} />
      <span className="flex-1 text-zinc-300">{label}</span>
      <span className="font-mono text-zinc-100">{val}</span>
    </div>
  );
}
