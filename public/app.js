import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.57.4/+esm";
import {
  MAX_SUGAR, GIFT, monthGrid, todayISO, monthOf, sugarCount, isLocked, chancesLeft, canMark, formatDay, currentStreak,
} from "./calendar.js";
import { mountSudoku } from "./sudoku.js";
import { CLEAN, SLIP, LAST_LIFE, GAME_OVER, TODAY_LINES, FUTURE_LINES, pick } from "./messages.js";
import { createChat } from "./chat.js";
import { createRagClient, isLocalHost } from "./rag-client.js";
import { mountDiwali, celebrate } from "./diwali.js";
import { mountTruck, stampDay, flipBoard } from "./truck.js";
import { mountPlanner } from "./planner.js";

mountSudoku(document.getElementById("sudoku"));
mountDiwali();

const cfg = window.SUGAR_CONFIG || {};
const $ = (id) => document.getElementById(id);
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

// Local mock backend: only on localhost, only with ?mock in the URL.
const isLocal = ["localhost", "127.0.0.1"].includes(location.hostname);
const useMock = isLocal && new URLSearchParams(location.search).has("mock");

if (!useMock && (!cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY)) {
  document.querySelector("main").innerHTML =
    '<div class="card">Missing config.js — copy config.example.js to config.js and add your Supabase URL and anon key.</div>';
  throw new Error("Missing Supabase config");
}

let supabase;
if (useMock) {
  const mock = await import("./mock-supabase.js");
  supabase = mock.createMockClient();
  const badge = document.createElement("div");
  badge.className = "mock-badge";
  badge.innerHTML = 'Mock mode <button class="link" type="button" data-act="friend">friend message</button>'
    + '<button class="link" type="button" data-act="dm">friend DM</button>'
    + '<button class="link" type="button" data-act="live">live: on</button>'
    + '<button class="link" type="button" data-act="gift">gift</button>'
    + '<button class="link" type="button" data-act="reset">reset data</button>';
  badge.querySelector('[data-act="gift"]').addEventListener("click", () => { supabase.simulateGift(); location.reload(); });
  let liveOn = true;
  badge.querySelector('[data-act="live"]').addEventListener("click", (e) => {
    liveOn = !liveOn;
    supabase.setRealtime(liveOn);
    e.currentTarget.textContent = `live: ${liveOn ? "on" : "off"}`;
  });
  badge.querySelector('[data-act="dm"]').addEventListener("click", () => supabase.simulateFriendDm());
  badge.querySelector('[data-act="reset"]').addEventListener("click", () => { mock.resetMock(); location.reload(); });
  badge.querySelector('[data-act="friend"]').addEventListener("click", () => supabase.simulateFriendMessage());
  document.body.append(badge);
} else {
  supabase = createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
}

// Ask-the-vendor: local RAG server on localhost (npm run rag:serve), else the Supabase Edge Function.
// The 🔍 runtime-checks line under each answer is shown on localhost only.
const chat = createChat({ supabase, $, replay, rag: createRagClient(supabase), devChecks: isLocalHost() });
mountTruck();
const planner = mountPlanner({ supabase, toast: (m, bad) => toast(m, bad) });

const state = {
  user: null,
  marks: {},            // { "YYYY-MM-DD": had_sugar }
  view: new Date(),     // month being shown
  busy: false,
};

// ---------- Motion helpers ----------
/** Re-run a CSS entrance animation by toggling a class. */
function replay(el, cls = "enter") {
  if (!el) return;
  el.classList.remove(cls);
  void el.offsetWidth; // restart animation
  el.classList.add(cls);
}

/** Small particle burst from an element (used for "no sugar" wins). */
function burst(el) {
  if (reduceMotion || !el) return;
  const r = el.getBoundingClientRect();
  const layer = document.createElement("div");
  layer.className = "burst";
  layer.style.left = `${r.left + r.width / 2}px`;
  layer.style.top = `${r.top + r.height / 2}px`;
  for (let i = 0; i < 14; i++) {
    const p = document.createElement("i");
    const angle = (i / 14) * Math.PI * 2;
    const dist = 38 + Math.random() * 26;
    p.style.setProperty("--x", `${Math.cos(angle) * dist}px`);
    p.style.setProperty("--y", `${Math.sin(angle) * dist}px`);
    p.style.setProperty("--h", `${120 + Math.random() * 40}`);
    layer.append(p);
  }
  document.body.append(layer);
  setTimeout(() => layer.remove(), 900);
}

// ---------- UI helpers ----------
let toastTimer;
function toast(text, isError = false) {
  const el = $("toast");
  el.textContent = text;
  el.className = "toast" + (isError ? " error" : "");
  el.hidden = false;
  replay(el, "show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add("hide");
    setTimeout(() => (el.hidden = true), 350);
  }, 3500);
}

/** Pop-up card with a fun fact / motivation that fades away on its own. */
let factTimer;
function showFact(title, message, tone) {
  const el = $("fact");
  $("fact-icon").textContent = message.icon;
  $("fact-title").textContent = title;
  $("fact-text").textContent = message.text;
  el.className = `fact ${tone}`;
  el.hidden = false;
  replay(el, "show");
  replay(el.querySelector(".fact-timer i"), "run");
  clearTimeout(factTimer);
  factTimer = setTimeout(hideFact, 7000);
}
function hideFact() {
  const el = $("fact");
  if (el.hidden) return;
  clearTimeout(factTimer);
  el.classList.add("hide");
  setTimeout(() => (el.hidden = true), 450);
}

function ask(dialog) {
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true });
    dialog.returnValue = "cancel";
    dialog.showModal();
  });
}

// ---------- Auth ----------
const redirectTo = location.origin + location.pathname;
let pending = null;   // { email, password } while waiting for email confirmation
let pollTimer = null;

function showScreen(name) {
  document.querySelectorAll("[data-screen]").forEach((el) => {
    el.hidden = el.dataset.screen !== name;
    if (!el.hidden) replay(el);
  });
  document.querySelectorAll("[data-screen] .msg").forEach((el) => (el.textContent = ""));
  if (name !== "verify") stopPolling();
  const first = document.querySelector(`[data-screen="${name}"] input`);
  if (first) first.focus({ preventScroll: true });
}

function setMsg(scope, text, isError = true) {
  const el = scope.querySelector(".msg");
  el.textContent = text;
  el.classList.toggle("error", isError);
  if (isError) replay(scope, "nudge");
}

async function busy(button, label, fn) {
  const old = button.textContent;
  button.disabled = true;
  button.classList.add("loading");
  button.textContent = label;
  try { return await fn(); } finally {
    button.disabled = false;
    button.classList.remove("loading");
    button.textContent = old;
  }
}

function friendly(error) {
  if (error?.code === "over_email_send_rate_limit" || /rate limit/i.test(error?.message || "")) {
    return "Too many sign-up emails were sent in the last hour. Please try again in a little while.";
  }
  return error?.message || "Something went wrong. Please try again.";
}

const isUnconfirmed = (error) =>
  error?.code === "email_not_confirmed" || /not confirmed/i.test(error?.message || "");

async function signIn(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const email = form.email.value.trim(), password = form.password.value;
  const { error } = await busy(form.querySelector("[type=submit]"), "Signing in…",
    () => supabase.auth.signInWithPassword({ email, password }));
  if (!error) return; // onAuthStateChange takes over
  if (isUnconfirmed(error)) return startVerify(email, password);
  setMsg(form, error.message === "Invalid login credentials" ? "Wrong email or password." : friendly(error));
}

// ----- Waiting for the confirmation link -----
function startVerify(email, password) {
  pending = { email, password };
  $("verify-email").textContent = email;
  showScreen("verify");
  stopPolling();
  const started = Date.now();
  pollTimer = setInterval(() => {
    if (Date.now() - started > 15 * 60 * 1000) return stopPolling();
    checkConfirmed(false);
  }, useMock ? 3000 : 15000);
}

function stopPolling() {
  clearInterval(pollTimer);
  pollTimer = null;
}

async function checkConfirmed(manual) {
  if (!pending) return;
  const { error } = await supabase.auth.signInWithPassword(pending);
  if (!error) { pending = null; stopPolling(); return; }
  if (!manual) return;
  const box = document.querySelector('[data-screen="verify"]');
  setMsg(box, isUnconfirmed(error) ? "Not confirmed yet — click the link in the email first." : friendly(error));
}

async function resend(e) {
  if (!pending) return;
  const box = document.querySelector('[data-screen="verify"]');
  const { error } = await busy(e.currentTarget, "Sending…", () =>
    supabase.auth.resend({ type: "signup", email: pending.email, options: { emailRedirectTo: redirectTo } }));
  setMsg(box, error ? friendly(error) : "Sent again. Check spam too.", !!error);
}

// Coming back to this tab after clicking the link elsewhere: check right away.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && pollTimer) checkConfirmed(false);
});

supabase.auth.onAuthStateChange((_event, session) => {
  const user = session?.user ?? null;
  if (user?.id === state.user?.id) return;
  state.user = user;
  state.marks = {};
  shownLives = null;
  delete $("hearts").dataset.over;
  showView();
});

// Preloader: let the laddoo run for at least one lap, then fade it out.
const bootAt = performance.now();
function hideLoader() {
  const el = $("loader");
  if (!el || el.classList.contains("out")) return;
  setTimeout(() => {
    el.classList.add("out");
    setTimeout(() => el.remove(), 600);
  }, Math.max(0, 1100 - (performance.now() - bootAt)));
}

let viewShown = false;
function showView() {
  viewShown = true;
  hideLoader();
  const signedIn = !!state.user;
  $("auth-view").hidden = signedIn;
  $("app-view").hidden = !signedIn;
  $("account").hidden = !signedIn;
  if (signedIn) $("avatar").textContent = displayName(state.user).charAt(0).toUpperCase();
  if (signedIn) {
    pending = null;
    stopPolling();
    if (location.hash.includes("access_token")) history.replaceState(null, "", location.pathname + location.search);
    replay($("app-view"));
    loadMarks({ animate: true });
    chat.start(state.user);
    planner.start(state.user);
  } else {
    chat.stop();
    planner.stop();
    if (!pending) showScreen("landing");
  }
}

// ---------- Data ----------
async function loadMarks(opts = {}) {
  const { data, error } = await supabase.from("day_marks").select("day, had_sugar, forgiven");
  if (error) return toast("Could not load your days: " + error.message, true);
  state.marks = Object.fromEntries(data.map((r) => [r.day, r.had_sugar ? (r.forgiven ? GIFT : true) : false]));
  render(opts);
  loadBoard();
  checkAnnouncement();
}

// ---------- One-time announcements (e.g. the Diwali gift) ----------
let announcing = false;
async function checkAnnouncement() {
  if (announcing || !state.user) return;
  announcing = true;
  try {
    const { data, error } = await supabase.rpc("next_announcement");
    const a = Array.isArray(data) ? data[0] : null;
    if (error || !a) return;
    await supabase.rpc("ack_announcement", { p_id: a.id }); // seen once = never again
    loadMarks(); // an announcement can come with changed hearts (e.g. a gift): show them fresh
    $("gift-icon").textContent = a.icon || "🎁";
    $("gift-title").textContent = a.title;
    $("gift-text").textContent = a.body;
    hideFact();
    const dialog = $("gift-dialog");
    dialog.showModal();
    setTimeout(() => burst($("gift-icon")), 250);
    setTimeout(() => burst($("hearts")), 500);
    await new Promise((r) => dialog.addEventListener("close", r, { once: true }));
    celebrate(); // light up the rangoli after "Thank you!"
  } finally {
    announcing = false;
  }
}
// Coming back to the tab: refresh my days (hearts may have changed, e.g. a gift) and check for news.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.user && !state.busy) loadMarks();
});

/** "2026-12-10" -> "December" */
const monthLabel = (iso) => new Date(`${monthOf(iso)}-01T00:00:00`).toLocaleDateString(undefined, { month: "long" });
/** "2026-12-10" -> "1 January" (the day the hearts come back) */
function nextMonthStart(iso) {
  const [y, m] = iso.split("-").map(Number);
  return new Date(y, m, 1).toLocaleDateString(undefined, { day: "numeric", month: "long" });
}

async function onDayClick(iso) {
  if (state.busy || !canMark(iso, state.marks, todayISO())) return;

  $("choose-title").textContent = formatDay(iso);
  const choice = await ask($("choose-dialog"));
  if (choice !== "yes" && choice !== "no") return;
  const hadSugar = choice === "yes";

  const used = sugarCount(state.marks, monthOf(iso));
  const monthName = monthLabel(iso);
  $("confirm-text").textContent =
    `Mark ${formatDay(iso)} as "${hadSugar ? "Had sugar" : "No sugar"}"? This can't be changed later.`;
  $("confirm-warn").textContent = !hadSugar ? ""
    : used >= MAX_SUGAR
      ? `This is sugar day #${used + 1} in ${monthName} — your tracker will be LOCKED until the month is over.`
      : `This uses chance ${used + 1} of ${MAX_SUGAR} for ${monthName}.`;
  if ((await ask($("confirm-dialog"))) !== "confirm") return;

  state.busy = true;
  const { data, error } = await supabase.rpc("mark_day", { p_day: iso, p_had_sugar: hadSugar, p_tz: timeZone });
  state.busy = false;

  if (error) {
    toast(error.message, true);
    return loadMarks(); // resync with the server's truth
  }
  state.marks[iso] = hadSugar;
  await stampDay(document.querySelector(`.day[data-iso="${iso}"]`), hadSugar); // thunk! paint on impact
  render({ justMarked: iso });
  loadBoard();
  chat.refresh(); // pick up any milestone post

  if (data.locked) {
    showFact(`Locked until ${nextMonthStart(iso)}`, pick(GAME_OVER), "bad");
  } else if (hadSugar) {
    const left = data.max_sugar - data.sugar_count;
    showFact(`Sugar day saved · ${left} ${left === 1 ? "life" : "lives"} left in ${monthLabel(iso)}`,
      pick(left === 0 ? LAST_LIFE : SLIP), "bad");
  } else {
    const streak = currentStreak(state.marks, todayISO());
    showFact(streak >= 2 ? `No sugar · ${streak}-day streak!` : "No sugar — saved!", pick(CLEAN), "good");
  }
}

// ---------- Leaderboard ----------
async function loadBoard() {
  const { data, error } = await supabase.rpc("leaderboard");
  const card = document.querySelector(".board");
  if (error || !Array.isArray(data)) { card.hidden = true; return; } // function not deployed yet
  card.hidden = false;
  renderBoard(data);
}

function renderBoard(rows) {
  const list = $("board-list");
  list.replaceChildren();
  rows.forEach((r, i) => {
    const li = document.createElement("li");
    li.className = "board-row" + (r.is_me ? " me" : "") + (r.locked ? " out" : "");
    li.style.setProperty("--i", i);
    const lives = Math.max(0, MAX_SUGAR - r.sugar_days);
    const medal = r.locked ? "–" : ["🥇", "🥈", "🥉"][i] ?? String(i + 1);

    const rank = Object.assign(document.createElement("span"), { className: "rank", textContent: medal });
    const av = Object.assign(document.createElement("span"), { className: "avatar sm", textContent: (r.name || "?").charAt(0).toUpperCase() });
    const who = document.createElement("span");
    who.className = "who";
    const nm = Object.assign(document.createElement("span"), { className: "nm", textContent: r.name });
    const sub = Object.assign(document.createElement("span"), {
      className: "sub",
      textContent: r.locked ? "Out this month" : "❤️".repeat(lives) + "🖤".repeat(MAX_SUGAR - lives),
    });
    who.append(nm, sub);
    if (r.is_me) nm.append(Object.assign(document.createElement("em"), { textContent: " you" }));

    const stats = document.createElement("span");
    stats.className = "stats";
    stats.innerHTML = `<b title="Current no-sugar streak">🔥 ${r.streak}</b><b title="No-sugar days">✅ ${r.clean_days}</b>`;

    let dm = document.createElement("span"); // keeps the grid aligned on your own row
    if (!r.is_me && r.user_id) {
      dm = Object.assign(document.createElement("button"), {
        type: "button", className: "secondary board-dm", textContent: "💬", title: `Message ${r.name}`,
      });
      dm.setAttribute("aria-label", `Message ${r.name}`);
      dm.addEventListener("click", () => chat.openDM({ id: r.user_id, name: r.name }));
    }

    li.append(rank, av, who, stats, dm);
    list.append(li);
  });
  $("board-empty").hidden = rows.length > 1;
  replay(list);
}

// ---------- Render ----------
function displayName(user) {
  return user?.user_metadata?.name || user?.email?.split("@")[0] || "Player";
}

// One heart-shaped balloon on a string (the string is tied at the bottom, to the truck).
const BALLOON = '<svg viewBox="0 0 60 130" aria-hidden="true">'
  + '<path class="b-string" d="M30 59c-7 12 7 22 0 35s7 22 0 36"/>'
  + '<g class="b-ball"><path class="b-heart" d="M30 52C12 38 2 28 2 17 2 8 9 2 17 2c6 0 11 4 13 9 2-5 7-9 13-9 8 0 15 6 15 15 0 11-10 21-28 35z"/>'
  + '<path class="b-knot" d="M25.5 59l4.5-7 4.5 7z"/><path class="b-shine" d="M11 15c1-5 5-8 10-7"/></g></svg>'
  + '<span class="pop">POP!</span>';

let shownLives = null; // lives on screen last render, to pop (or re-inflate) the right balloon
function renderPlayer(used, locked) {
  const lives = chancesLeft(state.marks, monthOf(todayISO()));
  $("player-name").textContent = displayName(state.user);

  const hearts = $("hearts");
  hearts.replaceChildren();
  for (let i = 0; i < MAX_SUGAR; i++) {
    const h = document.createElement("span");
    const alive = i < lives;
    h.className = "balloon" + (alive ? " alive" : " lost");
    h.style.setProperty("--i", i);
    h.innerHTML = BALLOON;
    if (shownLives !== null) {
      if (!alive && i >= lives && i < shownLives) h.classList.add("popping");   // just lost this one
      if (alive && i >= shownLives) h.classList.add("inflating");              // a gift brought it back
    }
    hearts.append(h);
  }
  hearts.setAttribute("aria-label", `${lives} of ${MAX_SUGAR} lives left this month`);
  hearts.classList.toggle("dead", locked);
  $("truck").classList.toggle("is-locked", locked);
  if (locked && shownLives !== null && !hearts.dataset.over) {
    hearts.dataset.over = "1";
    replay(hearts, "shake");
  }

  const text = locked
    ? `Locked until ${nextMonthStart(todayISO())} — ${used} sugar days this month`
    : lives === 0
      ? "Last chance this month used — no more sugar!"
      : `${lives} of ${MAX_SUGAR} lives left this month`;
  if ($("chances").textContent !== text) {
    $("chances").textContent = text;
    replay($("chances"), "swap");
  }
  shownLives = lives;

  const streak = currentStreak(state.marks, todayISO());
  const s = $("streak");
  const streakText = streak >= 1 ? `🔥 ${streak}-day no-sugar streak` : "";
  if (s.textContent !== streakText) { s.textContent = streakText; if (streakText) replay(s, "swap"); }
  s.hidden = !streakText || locked;
}

/**
 * opts.animate    – stagger the day cells in (first load)
 * opts.dir        – -1 / 1 slide direction for month changes
 * opts.justMarked – ISO day that was just saved (pop + burst)
 */
function render(opts = {}) {
  const today = todayISO();
  const locked = isLocked(state.marks, monthOf(today));
  const used = sugarCount(state.marks, monthOf(today));

  renderPlayer(used, locked);
  const banner = $("locked-banner");
  if (banner.hidden && locked) replay(banner);
  banner.hidden = !locked;

  const y = state.view.getFullYear(), m = state.view.getMonth();
  $("month-label").textContent = state.view.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const now = new Date();
  $("next").disabled = y > now.getFullYear() || (y === now.getFullYear() && m >= now.getMonth());

  const body = $("cal-body");
  body.replaceChildren();
  let n = 0, marked = null;
  for (const week of monthGrid(y, m)) {
    const tr = document.createElement("tr");
    for (const iso of week) {
      const td = document.createElement("td");
      if (iso) {
        const b = document.createElement("button");
        const isToday = iso === today, isFuture = iso > today;
        b.className = "day";
        b.dataset.iso = iso;
        b.style.setProperty("--i", n++);
        const num = Object.assign(document.createElement("span"), { className: "num", textContent: Number(iso.slice(8)) });
        b.append(num);
        if (iso in state.marks) {
          const v = state.marks[iso];
          b.classList.add(v === GIFT ? "gift" : v ? "yes" : "no");
          b.append(Object.assign(document.createElement("span"), { className: "tick", textContent: v === GIFT ? "🎁" : v ? "✕" : "✓" }));
        }
        if (isToday) {
          b.classList.add("today");
          if (!(iso in state.marks)) b.append(Object.assign(document.createElement("span"), { className: "tag", textContent: "today ⏳" }));
        }
        if (isFuture) b.classList.add("future");
        if (iso === opts.justMarked) { b.classList.add("just-marked"); marked = b; }

        if ((isToday || isFuture) && !(iso in state.marks)) {
          // Not markable yet: answer pokes with a playful bubble instead.
          b.classList.add("nope");
          b.setAttribute("aria-disabled", "true");
          b.setAttribute("aria-label", `${formatDay(iso)} — not over yet`);
          b.addEventListener("click", () => poke(b, isToday));
          b.addEventListener("mouseenter", () => poke(b, isToday, true));
          b.addEventListener("mouseleave", hideBubble);
        } else {
          b.disabled = !canMark(iso, state.marks, today);
          b.title = iso in state.marks
            ? (state.marks[iso] === GIFT ? "Had sugar — forgiven (Diwali gift 🎁)" : state.marks[iso] ? "Had sugar" : "No sugar")
            : isLocked(state.marks, monthOf(iso)) ? "Locked — no hearts left that month" : "Click to mark";
          b.addEventListener("click", () => onDayClick(iso));
        }
        td.append(b);
      }
      tr.append(td);
    }
    body.append(tr);
  }

  body.classList.remove("enter", "from-left", "from-right");
  if (opts.animate) { replay(body); flipBoard(true); }   // board drops onto its hooks
  if (opts.dir) flipBoard();                             // swing + page flip over the rings
  if (marked && state.marks[opts.justMarked] === false) burst(marked);
}

// ---------- "Not yet" speech bubble ----------
const bubble = Object.assign(document.createElement("div"), { className: "bubble", role: "status", hidden: true });
document.body.append(bubble);
let bubbleTimer, bubbleFor = null;

function poke(cell, isToday, fromHover = false) {
  if (fromHover && bubbleFor === cell && !bubble.hidden) return; // keep the same line while hovering
  bubbleFor = cell;
  bubble.textContent = pick(isToday ? TODAY_LINES : FUTURE_LINES);
  bubble.hidden = false;
  const r = cell.getBoundingClientRect();
  const w = Math.min(260, innerWidth - 24);
  bubble.style.width = `${w}px`;
  bubble.style.left = `${Math.max(12, Math.min(innerWidth - w - 12, r.left + r.width / 2 - w / 2))}px`;
  bubble.style.setProperty("--arrow", `${r.left + r.width / 2 - parseFloat(bubble.style.left)}px`);
  bubble.style.top = `${r.top - 10}px`;
  replay(bubble, "show");
  if (!fromHover) replay(cell, "wiggle");
  clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(hideBubble, fromHover ? 4000 : 3000);
}
function hideBubble() {
  clearTimeout(bubbleTimer);
  bubble.hidden = true;
  bubbleFor = null;
}
addEventListener("scroll", hideBubble, { passive: true });

function changeMonth(dir) {
  state.view = new Date(state.view.getFullYear(), state.view.getMonth() + dir, 1);
  render({ dir });
}

// ---------- Wire up ----------
$("signin-form").addEventListener("submit", signIn);

// Show / hide the password while typing it
document.querySelectorAll(".pw-eye").forEach((btn) => btn.addEventListener("click", () => {
  const input = btn.parentElement.querySelector("input");
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  btn.setAttribute("aria-pressed", String(show));
  btn.title = show ? "Hide password" : "Show password";
  btn.setAttribute("aria-label", btn.title);
  input.focus();
}));
$("verify-check").addEventListener("click", (e) => busy(e.currentTarget, "Checking…", () => checkConfirmed(true)));
$("verify-resend").addEventListener("click", resend);
document.querySelectorAll("[data-go]").forEach((b) =>
  b.addEventListener("click", () => { pending = null; showScreen(b.dataset.go); }));
$("signout").addEventListener("click", () => { hideFact(); supabase.auth.signOut(); });
$("fact").addEventListener("click", hideFact);
$("prev").addEventListener("click", () => changeMonth(-1));
$("next").addEventListener("click", () => changeMonth(1));

const { data: { session } } = await supabase.auth.getSession();
if (!viewShown) { // the auth listener may already have rendered
  state.user = session?.user ?? null;
  showView();
}
