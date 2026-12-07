"use strict";

const $ = (sel) => document.querySelector(sel);
const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const state = { me: null, users: [], calendar: null, wishlistUserId: null };

const COLORS = ["#e11d48", "#db2777", "#c026d3", "#7c3aed", "#4f46e5", "#2563eb", "#0891b2", "#0d9488", "#16a34a", "#65a30d", "#ca8a04", "#ea580c", "#78716c"];

// --- helpers ---------------------------------------------------------------

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: options.body ? { "Content-Type": "application/json" } : {},
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/api/login") {
    showLogin();
    throw new Error("Non connecté");
  }
  if (!res.ok) throw new Error(data.error || "Erreur");
  return data;
}

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3000);
}

const pad = (n) => String(n).padStart(2, "0");
const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localDateTime = (d) => `${localDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
function addDays(date, n) {
  const d = new Date(`${date}T12:00:00`);
  d.setDate(d.getDate() + n);
  return localDate(d);
}
const userById = (id) => state.users.find((u) => u.id === id);
const avatarSrc = (u) => `/api/avatars/${u.id}?v=${encodeURIComponent(u.avatar || "")}`;
/** A member's face on their colour. */
const avatar = (u, cls = "") =>
  `<span class="avatar ${cls}" style="--c:${esc(u.color)}"><img src="${avatarSrc(u)}" alt="" /></span>`;

// --- boot ------------------------------------------------------------------

async function boot() {
  try {
    const { user, icsUrl, googleEmail, notify, hasPassword } = await api("/api/me");
    state.me = user;
    state.notify = notify;
    state.icsUrl = icsUrl;
    state.googleEmail = googleEmail;
    state.hasPassword = !!hasPassword;
  } catch {
    return showLogin();
  }
  const [users, config] = await Promise.all([api("/api/users"), fetch("/api/config").then((r) => r.json()).catch(() => ({}))]);
  state.users = users;
  state.googleEnabled = !!config.google;
  $("#login").hidden = true;
  $("#app").hidden = false;
  renderMe();
  renderGoogle();
  renderPasswordForm();
  renderPush(true);
  renderBanner();
  initCalendar();

  // Coming back from linking a Google account.
  const params = new URLSearchParams(location.search);
  if (params.has("linked")) toast("Compte Google associé ✓");
  if (params.has("link_error")) toast(LINK_ERRORS[params.get("link_error")] || LINK_ERRORS.google);
  if (params.has("wishlist")) state.wishlistUserId = Number(params.get("wishlist")); // from a notification
  const recipeId = Number(params.get("recipe")); // from a notification
  if (location.search) history.replaceState(null, "", location.pathname + location.hash);

  showView(location.hash.slice(1) || "calendar");
  if (recipeId) openRecipe(recipeId);
}

const LOGIN_ERRORS = {
  unknown: "Ce compte Google ne fait pas partie de la famille. Demande qu'on t'ajoute au portail.",
  google: "La connexion avec Google n'a pas marché. Réessaie.",
};

const LINK_ERRORS = {
  taken: "Ce compte Google est déjà utilisé par un autre membre de la famille.",
  google: "L'association avec Google n'a pas marché. Réessaie.",
};

async function showLogin() {
  $("#app").hidden = true;
  $("#login").hidden = false;
  const reason = new URLSearchParams(location.search).get("login_error");
  if (reason) {
    $("#login-error").textContent = LOGIN_ERRORS[reason] || LOGIN_ERRORS.google;
    $("#login-error").hidden = false;
    history.replaceState(null, "", "/");
  }
  const config = await fetch("/api/config").then((r) => r.json()).catch(() => ({}));
  $("#google-login").hidden = !config.google;
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api("/api/login", { method: "POST", body: { email: f.get("email"), password: f.get("password") } });
    location.reload();
  } catch (err) {
    $("#login-error").textContent = err.message;
    $("#login-error").hidden = false;
  }
});

// --- navigation ------------------------------------------------------------

const VIEWS = ["calendar", "wishlists", "ideas", "recipes", "shopping", "me"];
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
let currentView = null;

/** Slides the yellow pill behind the active tab. */
function moveTabIndicator(animate) {
  const active = $(".tabbar button.active");
  const pill = $(".tab-indicator");
  if (!active) return;
  pill.classList.toggle("no-transition", !animate);
  pill.style.width = `${active.offsetWidth}px`;
  pill.style.transform = `translateX(${active.offsetLeft}px)`;
}
window.addEventListener("resize", () => moveTabIndicator(false));
document.fonts?.addEventListener("loadingdone", () => moveTabIndicator(false));

function showView(name) {
  if (!VIEWS.includes(name)) name = "calendar";
  const from = VIEWS.indexOf(currentView);
  const to = VIEWS.indexOf(name);
  const target = $(`#view-${name}`);
  for (const v of document.querySelectorAll(".view")) v.hidden = v !== target;
  for (const b of document.querySelectorAll(".tabbar button")) b.classList.toggle("active", b.dataset.view === name);
  $("#add-event").hidden = name !== "calendar";
  moveTabIndicator(from !== -1);
  if (from !== to) window.scrollTo(0, 0);

  // Slide the new screen in from the side of the tab we came from, and give its tab icon a little hop.
  if (from !== -1 && from !== to && !reducedMotion()) {
    const dir = to > from ? 1 : -1;
    target.animate(
      [{ transform: `translateX(${dir * 36}px)`, opacity: 0 }, { transform: "none", opacity: 1 }],
      { duration: 300, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
    );
    $(".tabbar button.active span").animate(
      [{ transform: "scale(1)" }, { transform: "scale(1.3) rotate(-10deg)" }, { transform: "scale(1)" }],
      { duration: 380, easing: "cubic-bezier(0.3, 1.6, 0.5, 1)" },
    );
  }
  currentView = name;
  history.replaceState(null, "", `#${name}`);
  if (name === "calendar") state.calendar?.updateSize();
  if (name === "wishlists") renderWishlists();
  if (name === "ideas") renderIdeas();
  if (name === "recipes") renderRecipes();
  if (name === "shopping") renderShopping();
}

for (const b of document.querySelectorAll(".tabbar button")) b.addEventListener("click", () => showView(b.dataset.view));

// --- wordmark: letters sink when touched or hovered, and a finger can run along them --------

function pressLetter(el) {
  const letter = el?.closest?.(".wordmark > span");
  if (!letter || letter.classList.contains("pressed") || reducedMotion()) return;
  letter.classList.add("pressed");
  letter.addEventListener("animationend", () => letter.classList.remove("pressed"), { once: true });
}
for (const mark of document.querySelectorAll(".wordmark")) {
  mark.addEventListener("pointerover", (e) => { if (e.pointerType === "mouse") pressLetter(e.target); });
  mark.addEventListener("pointerdown", (e) => pressLetter(e.target));
  // Touch pointers stay captured by the first letter, so find the one under the finger.
  mark.addEventListener("pointermove", (e) => { if (e.pointerType !== "mouse") pressLetter(document.elementFromPoint(e.clientX, e.clientY)); });
}

function openWishlist(userId) {
  state.wishlistUserId = userId;
  showView("wishlists");
}

// --- banner: today's and upcoming birthdays ----------------------------------

function nextBirthday(user) {
  const m = /(\d{2})-(\d{2})$/.exec(user.birthday || "");
  if (!m) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  let d = new Date(today.getFullYear(), Number(m[1]) - 1, Number(m[2]));
  if (d < today) d = new Date(today.getFullYear() + 1, Number(m[1]) - 1, Number(m[2]));
  return { user, days: Math.round((d - today) / 86400000) };
}

function renderBanner() {
  const upcoming = state.users.map(nextBirthday).filter((b) => b && b.days <= 30).sort((a, b) => a.days - b.days);
  const banner = $("#banner");
  if (!upcoming.length) return (banner.hidden = true);
  const b = upcoming[0];
  const isMe = b.user.id === state.me.id;
  let html;
  if (b.days === 0 && isMe) html = `🎉 <strong>Joyeux anniversaire ${esc(b.user.name)} !</strong> Toute la famille t'embrasse.`;
  else if (b.days === 0) html = `🎂 C'est l'anniversaire de <strong>${esc(b.user.name)}</strong> aujourd'hui ! <a href="#" data-wishlist="${b.user.id}">Voir ses envies</a>`;
  else if (isMe) html = `🎂 Ton anniversaire, c'est dans ${b.days} jour${b.days > 1 ? "s" : ""}. <a href="#" data-wishlist="${b.user.id}">Ta liste d'envies est à jour ?</a>`;
  else html = `🎂 Anniversaire de <strong>${esc(b.user.name)}</strong> dans ${b.days} jour${b.days > 1 ? "s" : ""}. <a href="#" data-wishlist="${b.user.id}">Voir ses envies</a>`;
  banner.innerHTML = html;
  banner.classList.toggle("party", b.days === 0 && isMe);
  banner.hidden = false;
}

document.addEventListener("click", (e) => {
  const link = e.target.closest("[data-wishlist]");
  if (!link) return;
  e.preventDefault();
  openWishlist(Number(link.dataset.wishlist));
});

// --- calendar --------------------------------------------------------------

function initCalendar() {
  const mobile = window.matchMedia("(max-width: 640px)").matches;
  state.calendar = new FullCalendar.Calendar($("#calendar"), {
    locale: "fr",
    initialView: "dayGridMonth",
    height: "auto",
    firstDay: 1,
    nowIndicator: true,
    dayMaxEvents: mobile ? 2 : 4,
    headerToolbar: mobile
      ? { left: "prev,next", center: "title", right: "today" }
      : { left: "prev,next today", center: "title", right: "dayGridMonth,timeGridWeek,listMonth" },
    footerToolbar: mobile ? { center: "dayGridMonth,timeGridWeek,listMonth" } : false,
    buttonText: { listMonth: "liste" },
    eventTimeFormat: { hour: "2-digit", minute: "2-digit" },
    events: async (info) => {
      const qs = new URLSearchParams({ start: info.startStr, end: info.endStr });
      const { events, occurrences, birthdays } = await api(`/api/events?${qs}`);
      state.events = events;
      renderDates();
      const byId = new Map(events.map((e) => [e.id, e]));
      return [
        ...occurrences.map((o) => {
          const e = byId.get(o.event_id);
          return {
            id: `${e.id}-${o.start}`,
            groupId: String(e.id),
            title: o.title,
            start: o.start,
            end: o.end || undefined,
            allDay: !!e.all_day,
            color: userById(e.created_by)?.color || "#78716c",
            classNames: e.occasion ? ["birthday"] : [],
            extendedProps: { type: "event", raw: e },
          };
        }),
        ...birthdays.map((b) => ({
          id: b.id,
          title: b.title,
          start: b.start,
          allDay: true,
          color: b.color,
          classNames: ["birthday"],
          extendedProps: { type: "birthday", userId: b.user_id },
        })),
      ];
    },
    dateClick: (info) => openEventDialog(null, info),
    // Show the location under the title where there's room for it (week and list views).
    eventDidMount: (info) => {
      const location = info.event.extendedProps.raw?.location;
      if (!location || info.view.type === "dayGridMonth") return;
      const title = info.el.querySelector(".fc-list-event-title, .fc-event-title");
      title?.insertAdjacentHTML("beforeend", `<span class="event-location">${icon("pin")} ${esc(location)}</span>`);
    },
    eventClick: (info) => {
      const p = info.event.extendedProps;
      if (p.type === "birthday") openWishlist(p.userId);
      else openEventDialog(p.raw);
    },
  });
  state.calendar.render();
}

$("#add-event").addEventListener("click", () => openEventDialog(null));

const eventForm = $("#event-form");

// Apple Maps on iPhone/iPad, Google Maps everywhere else.
const IS_APPLE = /iPhone|iPad|Macintosh/.test(navigator.userAgent) && "ontouchend" in document;
function mapsUrl(place) {
  const q = encodeURIComponent(place);
  return IS_APPLE ? `https://maps.apple.com/?q=${q}` : `https://www.google.com/maps/search/?api=1&query=${q}`;
}
function updateMapLink() {
  const place = eventForm.elements.location.value.trim();
  $("#event-map").hidden = !place;
  if (place) $("#event-map").href = mapsUrl(place);
}
eventForm.elements.location.addEventListener("input", updateMapLink);

function setAllDay(allDay) {
  const { start, end } = eventForm.elements;
  for (const input of [start, end]) {
    const v = input.value;
    input.type = allDay ? "date" : "datetime-local";
    // Keep the date part when switching between the two input types.
    if (v) input.value = allDay ? v.slice(0, 10) : v.length === 10 ? `${v}T12:00` : v;
  }
}
eventForm.elements.all_day.addEventListener("change", (e) => setAllDay(e.target.checked));

// Until the end has been changed by hand, it follows the start and keeps the same duration;
// after that, it's only pushed along when the start moves past it.
let startBefore = "";
eventForm.elements.start.addEventListener("focus", (e) => (startBefore = e.target.value));
eventForm.elements.end.addEventListener("input", () => (eventForm.dataset.endTouched = "1"));
eventForm.elements.start.addEventListener("change", () => {
  const { start, end, all_day, occasion } = eventForm.elements;
  const before = startBefore;
  startBefore = start.value;
  if (!start.value) return;
  if (occasion.value) return void (end.value = start.value);
  const allDay = all_day.checked;
  if (!eventForm.dataset.endTouched && before && end.value) {
    if (allDay) {
      const days = Math.round((new Date(`${start.value}T12:00`) - new Date(`${before}T12:00`)) / 86400000);
      end.value = addDays(end.value, days);
    } else {
      end.value = localDateTime(new Date(new Date(end.value).getTime() + (new Date(start.value) - new Date(before))));
    }
    return;
  }
  if (end.value && end.value >= start.value) return;
  if (allDay) end.value = start.value;
  else {
    const d = new Date(start.value);
    d.setHours(d.getHours() + 1);
    end.value = localDateTime(d);
  }
});

/** Shows "until" for any repetition, and the occasion picker for yearly all-day dates. */
function updateRepeatFields() {
  const { repeat, occasion } = eventForm.elements;
  $("#until-field").hidden = !repeat.value;
  $("#occasion-field").hidden = repeat.value !== "yearly";
  if (repeat.value !== "yearly") occasion.value = "";
  $("#occasion-hint").hidden = $("#year-unknown-field").hidden = !occasion.value;
  $("#occasion-hint").textContent = eventForm.elements.year_unknown.checked
    ? "Choisis le jour et le mois, l'année ne sera pas affichée."
    : "Mets la vraie date (de naissance, du mariage) : l'âge s'affiche tout seul chaque année.";
  eventForm.classList.toggle("occasion-mode", !!occasion.value);
  $("#start-label").textContent = !occasion.value
    ? "Début"
    : eventForm.elements.year_unknown.checked
      ? "Jour de l'anniversaire"
      : occasion.value === "wedding" ? "Date du mariage" : "Date de naissance";
  if (occasion.value && !eventForm.elements.all_day.checked) {
    eventForm.elements.all_day.checked = true;
    setAllDay(true);
  }
}
eventForm.elements.repeat.addEventListener("change", updateRepeatFields);
eventForm.elements.year_unknown.addEventListener("change", updateRepeatFields);
eventForm.elements.occasion.addEventListener("change", () => {
  updateRepeatFields();
  // A birthday is a single day.
  if (eventForm.elements.occasion.value) eventForm.elements.end.value = eventForm.elements.start.value;
});
// An occasion is all-day: unticking "toute la journée" drops it.
eventForm.elements.all_day.addEventListener("change", (e) => {
  if (!e.target.checked && eventForm.elements.occasion.value) {
    eventForm.elements.occasion.value = "";
    updateRepeatFields();
  }
});

function openEventDialog(event, clicked) {
  const f = eventForm.elements;
  eventForm.reset();
  eventForm.dataset.id = event ? event.id : "";
  eventForm.dataset.ideaId = "";
  eventForm.dataset.endTouched = "";
  f.title.placeholder = "";
  $("#event-dialog-title").textContent = event ? "Modifier l'événement" : "Nouvel événement";
  $("#event-delete").hidden = !event;
  $("#event-error").hidden = true;

  if (event) {
    f.title.value = event.title;
    f.location.value = event.location || "";
    f.notes.value = event.notes || "";
    f.all_day.checked = !!event.all_day;
    setAllDay(!!event.all_day);
    if (event.all_day) {
      f.start.value = event.start;
      f.end.value = event.end ? addDays(event.end, -1) : event.start; // stored end is exclusive
    } else {
      f.start.value = localDateTime(new Date(event.start));
      f.end.value = event.end ? localDateTime(new Date(event.end)) : "";
    }
    f.repeat.value = event.repeat || "";
    f.repeat_until.value = event.repeat_until || "";
    f.occasion.value = event.occasion || "";
    f.year_unknown.checked = !!event.year_unknown;
    const author = userById(event.created_by);
    $("#event-meta").textContent = [
      author && `Ajouté par ${author.name}.`,
      event.repeat && "Ça se répète : les changements s'appliquent à toutes les dates.",
    ].filter(Boolean).join(" ");
  } else {
    // Clicking a day in month view creates an all-day event; clicking a slot in week view a 1h event.
    const allDay = clicked ? clicked.allDay : false;
    f.all_day.checked = allDay;
    setAllDay(allDay);
    if (allDay) f.start.value = f.end.value = clicked.dateStr;
    else {
      const start = clicked ? clicked.date : new Date(Math.ceil(Date.now() / 3600000) * 3600000);
      f.start.value = localDateTime(start);
      f.end.value = localDateTime(new Date(start.getTime() + 3600000));
    }
    $("#event-meta").textContent = "";
  }
  updateMapLink();
  updateRepeatFields();
  // Existing events have a folder (shared with the idea they were planned from).
  $("#event-folder").hidden = !event;
  if (event) {
    $("#event-folder").innerHTML = `${icon("folder")} Dossier`;
    api(`/api/folder?event=${event.id}`)
      .then(({ files }) => ($("#event-folder").innerHTML = `${icon("folder")} ${esc(folderLabel(summarize(files)))}`))
      .catch(() => {});
  }
  $("#event-dialog").showModal();
  if (!event) f.title.focus();
}

eventForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = eventForm.elements;
  const allDay = f.all_day.checked;
  const body = {
    title: f.title.value,
    all_day: allDay,
    start: allDay ? f.start.value : new Date(f.start.value).toISOString(),
    end: !f.end.value ? null : allDay ? addDays(f.end.value, 1) : new Date(f.end.value).toISOString(),
    location: f.location.value,
    notes: f.notes.value,
    repeat: f.repeat.value || null,
    repeat_until: f.repeat.value ? f.repeat_until.value || null : null,
    occasion: f.occasion.value || null,
    year_unknown: !!f.occasion.value && f.year_unknown.checked,
  };
  const id = eventForm.dataset.id;
  const ideaId = eventForm.dataset.ideaId;
  if (ideaId) body.idea_id = Number(ideaId);
  try {
    await api(id ? `/api/events/${id}` : "/api/events", { method: id ? "PUT" : "POST", body });
    $("#event-dialog").close();
    state.calendar.refetchEvents();
    if (ideaId) {
      toast("C'est dans le calendrier 📅");
      renderIdeas();
    }
  } catch (err) {
    $("#event-error").textContent = err.message;
    $("#event-error").hidden = false;
  }
});

$("#event-cancel").addEventListener("click", () => $("#event-dialog").close());
$("#event-delete").addEventListener("click", async () => {
  const repeating = !!eventForm.elements.repeat.value;
  if (!confirm(repeating ? "Supprimer cet événement et toutes ses dates ?" : "Supprimer cet événement ?")) return;
  await api(`/api/events/${eventForm.dataset.id}`, { method: "DELETE" }).catch((err) => toast(err.message));
  $("#event-dialog").close();
  state.calendar.refetchEvents();
});

$("#event-folder").addEventListener("click", () => openFolder(`event=${eventForm.dataset.id}`));

// --- folders -----------------------------------------------------------------

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const isPhoto = (f) => f.mime.startsWith("image/");
const summarize = (files) => ({ photos: files.filter(isPhoto).length, others: files.filter((f) => !isPhoto(f)).length });
function folderLabel({ photos, others }) {
  const parts = [photos && `${photos} photo${photos > 1 ? "s" : ""}`, others && `${others} fichier${others > 1 ? "s" : ""}`].filter(Boolean);
  return parts.length ? `Dossier · ${parts.join(" · ")}` : "Dossier";
}
const fileSize = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} Ko` : `${(n / 1024 / 1024).toFixed(1).replace(".", ",")} Mo`);
const fileIcon = (mime) => icon(mime.startsWith("video/") ? "film" : mime.startsWith("audio/") ? "music" : mime.startsWith("image/") ? "image" : "file");
const INLINE = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/heic", "image/heif", "application/pdf"];
const canDelete = (f) => f.uploaded_by === state.me.id || !!state.me.is_admin;

const folder = { query: null, title: "", files: [] };

async function openFolder(query) {
  folder.query = query;
  folder.readOnly = false;
  $("#upload-queue").innerHTML = "";
  await loadFolder();
  if (!$("#folder-dialog").open) $("#folder-dialog").showModal();
}

async function loadFolder() {
  const data = await api(`/api/folder?${folder.query}`);
  folder.title = data.title;
  folder.files = data.files;
  $("#folder-title").textContent = data.title;
  const photos = data.files.filter(isPhoto);
  const others = data.files.filter((f) => !isPhoto(f));
  let html = "";
  if (photos.length) {
    html += `<h3 class="folder-section">Photos <span class="muted">${photos.length}</span></h3><div class="photo-grid">${photos
      .map((f, i) =>
        f.has_thumb || INLINE.includes(f.mime)
          ? `<button class="photo" data-photo="${i}"><img src="/api/files/${f.id}/thumb" alt="${esc(f.name)}" loading="lazy" /></button>`
          : `<button class="photo no-thumb" data-photo="${i}">${icon("image")}<small>${esc(f.name)}</small></button>`,
      )
      .join("")}</div>`;
  }
  if (others.length) {
    html += `<h3 class="folder-section">Fichiers <span class="muted">${others.length}</span></h3><ul class="file-list">${others
      .map((f) => {
        const by = userById(f.uploaded_by);
        return `<li>
          <span class="file-icon">${fileIcon(f.mime)}</span>
          <a class="file-name" href="/api/files/${f.id}${INLINE.includes(f.mime) ? "" : "?download=1"}" target="_blank" rel="noopener"
            ${f.mime === "application/pdf" ? `data-pdf="${f.id}"` : ""}>${esc(f.name)}</a>
          <span class="muted small">${fileSize(f.size)}${by ? ` · ${esc(by.name)}` : ""}</span>
          <a class="btn small" href="/api/files/${f.id}?download=1" aria-label="Télécharger">${icon("download")}</a>
          ${canDelete(f) ? `<button class="btn small danger" data-delete-file="${f.id}" aria-label="Supprimer">${icon("close")}</button>` : ""}
        </li>`;
      })
      .join("")}</ul>`;
  }
  if (!data.files.length) html = `<div class="empty">Le dossier est vide. Ajoute des photos, des billets, un plan…</div>`;
  $("#folder-body").innerHTML = html;
}

/** A small JPEG preview made in the browser, so the server needs no image library. */
async function makeThumb(file) {
  if (!file.type.startsWith("image/")) return null;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 480 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.8));
    return blob && { blob, width: bmp.width, height: bmp.height };
  } catch {
    return null; // e.g. HEIC outside Safari: the photo is kept, just without a preview
  }
}

/** XHR rather than fetch, for the progress bar. */
function sendFile(form, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/folder?${folder.query}`);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      xhr.status < 300 ? resolve(data) : reject(new Error(data.error || "L'envoi a échoué"));
    };
    xhr.onerror = () => reject(new Error("Connexion perdue"));
    xhr.send(form);
  });
}

$("#folder-input").addEventListener("change", async (e) => {
  const picked = [...e.target.files];
  e.target.value = "";
  const queue = $("#upload-queue");
  const items = picked.map((file) => {
    queue.insertAdjacentHTML("beforeend", `<div class="upload"><span class="upload-name">${esc(file.name)}</span><span class="upload-bar"><span></span></span></div>`);
    return { file, el: queue.lastElementChild };
  });
  // One at a time, so a phone on a weak connection isn't swamped.
  for (const { file, el } of items) {
    const fail = (msg) => {
      el.classList.add("failed");
      el.querySelector(".upload-bar").outerHTML = `<span class="error small">${esc(msg)}</span>`;
    };
    if (file.size > MAX_FILE_BYTES) {
      fail("Trop gros (25 Mo max)");
      continue;
    }
    const form = new FormData();
    form.append("file", file);
    const thumb = await makeThumb(file);
    if (thumb) {
      form.append("thumb", thumb.blob, "thumb.jpg");
      form.append("width", thumb.width);
      form.append("height", thumb.height);
    }
    try {
      await sendFile(form, (p) => (el.querySelector(".upload-bar span").style.width = `${Math.round(p * 100)}%`));
      el.remove();
    } catch (err) {
      fail(err.message);
    }
  }
  await loadFolder();
  if (currentView === "ideas") renderIdeas();
});

async function deleteFile(id) {
  if (!confirm("Supprimer ce fichier du dossier ?")) return false;
  try {
    await api(`/api/files/${id}`, { method: "DELETE" });
  } catch (err) {
    toast(err.message);
    return false;
  }
  await loadFolder();
  if (currentView === "ideas") renderIdeas();
  return true;
}

$("#folder-body").addEventListener("click", (e) => {
  const pdf = e.target.closest("[data-pdf]");
  if (pdf) {
    e.preventDefault();
    return openPdf(folder.files.find((f) => f.id === Number(pdf.dataset.pdf)));
  }
  const photo = e.target.closest("[data-photo]");
  if (photo) return openLightbox(Number(photo.dataset.photo));
  const del = e.target.closest("[data-delete-file]");
  if (del) deleteFile(Number(del.dataset.deleteFile));
});
$("#folder-close").addEventListener("click", () => $("#folder-dialog").close());

// --- PDF viewer ---

let pdfjs = null;
const pdfView = { doc: null, zoom: 1, observer: null, renders: new Map() };

async function loadPdfjs() {
  if (!pdfjs) {
    pdfjs = await import("/vendor/pdfjs/build/pdf.min.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/build/pdf.worker.min.mjs";
  }
  return pdfjs;
}

async function openPdf(f) {
  $("#pdf-name").textContent = f.name;
  $("#pdf-pages").textContent = "";
  $("#pdf-download").href = `/api/files/${f.id}?download=1`;
  $("#pdf-body").innerHTML = `<p class="pdf-loading">Ouverture…</p>`;
  $("#pdf-viewer").showModal();
  try {
    const lib = await loadPdfjs();
    pdfView.doc?.destroy();
    pdfView.doc = await lib.getDocument({
      url: `/api/files/${f.id}`,
      cMapUrl: "/vendor/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/vendor/pdfjs/standard_fonts/",
      wasmUrl: "/vendor/pdfjs/wasm/",
      iccUrl: "/vendor/pdfjs/iccs/",
      isEvalSupported: false,
    }).promise;
    pdfView.zoom = 1;
    $("#pdf-pages").textContent = `${pdfView.doc.numPages} page${pdfView.doc.numPages > 1 ? "s" : ""}`;
    await layoutPdf();
  } catch (err) {
    console.error(err);
    $("#pdf-body").innerHTML = `<p class="pdf-loading">Impossible d'afficher ce PDF. <a href="/api/files/${f.id}?download=1">Le télécharger</a></p>`;
  }
}

/** One placeholder per page at the right size; pages are drawn when they scroll into view. */
async function layoutPdf() {
  const doc = pdfView.doc;
  const body = $("#pdf-body");
  pdfView.observer?.disconnect();
  pdfView.renders.forEach((task) => task.cancel());
  pdfView.renders.clear();
  const width = Math.min(body.clientWidth - 16, 900) * pdfView.zoom;
  const first = await doc.getPage(1);
  const ratio = first.getViewport({ scale: 1 }).height / first.getViewport({ scale: 1 }).width;
  body.innerHTML = Array.from({ length: doc.numPages }, (_, i) =>
    `<div class="pdf-page" data-page="${i + 1}" style="width:${width}px;height:${width * ratio}px"><canvas></canvas></div>`,
  ).join("");
  pdfView.observer = new IntersectionObserver(
    (entries) => entries.forEach((e) => e.isIntersecting && renderPdfPage(e.target, width)),
    { root: body, rootMargin: "600px 0px" },
  );
  body.querySelectorAll(".pdf-page").forEach((el) => pdfView.observer.observe(el));
}

async function renderPdfPage(el, width) {
  if (el.dataset.drawn) return;
  el.dataset.drawn = "1";
  const n = Number(el.dataset.page);
  const page = await pdfView.doc.getPage(n);
  const viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const canvas = el.querySelector("canvas");
  canvas.width = Math.floor(viewport.width * dpr);
  canvas.height = Math.floor(viewport.height * dpr);
  el.style.height = `${viewport.height}px`; // pages can have different shapes
  const task = page.render({ canvas, viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined });
  pdfView.renders.set(n, task);
  await task.promise.catch(() => {});
  pdfView.renders.delete(n);
}

function zoomPdf(factor) {
  if (!pdfView.doc) return;
  pdfView.zoom = Math.min(3, Math.max(0.5, pdfView.zoom * factor));
  layoutPdf();
}
$("#pdf-zoom-in").addEventListener("click", () => zoomPdf(1.25));
$("#pdf-zoom-out").addEventListener("click", () => zoomPdf(0.8));
$("#pdf-close").addEventListener("click", () => $("#pdf-viewer").close());
$("#pdf-viewer").addEventListener("close", () => {
  pdfView.observer?.disconnect();
  pdfView.doc?.destroy();
  pdfView.doc = null;
  $("#pdf-body").innerHTML = "";
});

// --- photo viewer ---

let lightboxIndex = 0;
const folderPhotos = () => folder.files.filter(isPhoto);

function openLightbox(i) {
  lightboxIndex = i;
  showLightboxPhoto();
  $("#lightbox").showModal();
}

function showLightboxPhoto() {
  const photos = folderPhotos();
  if (!photos.length) return $("#lightbox").close();
  lightboxIndex = (lightboxIndex + photos.length) % photos.length;
  const f = photos[lightboxIndex];
  const img = $("#lightbox-img");
  // The preview shows at once; the original replaces it when it has arrived.
  img.src = `/api/files/${f.id}/thumb`;
  const full = new Image();
  full.onload = () => photos[lightboxIndex] === f && (img.src = full.src);
  full.src = `/api/files/${f.id}`;
  const by = userById(f.uploaded_by);
  $("#lightbox-caption").textContent = `${lightboxIndex + 1} / ${photos.length}${by ? ` · ${by.name}` : ""}`;
  $("#lightbox-download").href = `/api/files/${f.id}?download=1`;
  $("#lightbox-delete").hidden = folder.readOnly || !canDelete(f);
  $("#lightbox-prev").hidden = $("#lightbox-next").hidden = photos.length < 2;
}

$("#lightbox-prev").addEventListener("click", () => (lightboxIndex--, showLightboxPhoto()));
$("#lightbox-next").addEventListener("click", () => (lightboxIndex++, showLightboxPhoto()));
$("#lightbox-close").addEventListener("click", () => $("#lightbox").close());
$("#lightbox-delete").addEventListener("click", async () => {
  if (await deleteFile(folderPhotos()[lightboxIndex].id)) showLightboxPhoto();
});
document.addEventListener("keydown", (e) => {
  if (!$("#lightbox").open) return;
  if (e.key === "ArrowLeft") (lightboxIndex--, showLightboxPhoto());
  if (e.key === "ArrowRight") (lightboxIndex++, showLightboxPhoto());
});
// Swipe left / right on a phone.
let swipeX = null;
$("#lightbox").addEventListener("pointerdown", (e) => (swipeX = e.clientX));
$("#lightbox").addEventListener("pointerup", (e) => {
  if (swipeX === null) return;
  const dx = e.clientX - swipeX;
  swipeX = null;
  if (Math.abs(dx) > 50 && folderPhotos().length > 1) (lightboxIndex += dx < 0 ? 1 : -1), showLightboxPhoto();
});

// --- dates to remember -------------------------------------------------------

const MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];

/** Next time this month/day comes round (today included), as a Date at midnight. */
function nextAnniversary(mmdd) {
  const [m, d] = mmdd.split("-").map(Number);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  let next = new Date(today.getFullYear(), m - 1, d);
  if (next < today) next = new Date(today.getFullYear() + 1, m - 1, d);
  return { date: next, days: Math.round((next - today) / 86400000) };
}

/** Yearly events and members' birthdays, soonest first. */
function renderDates() {
  const rows = [
    ...(state.events || [])
      .filter((e) => e.repeat === "yearly")
      .map((e) => ({ e, start: e.all_day ? e.start : localDate(new Date(e.start)) })),
    ...state.users.filter((u) => /\d{2}-\d{2}$/.test(u.birthday || "")).map((u) => ({ u, start: u.birthday.length === 10 ? u.birthday : `0000-${u.birthday}` })),
  ].map((r) => {
    const next = nextAnniversary(r.start.slice(5));
    const born = r.e?.year_unknown ? 0 : Number(r.start.slice(0, 4));
    const years = born ? next.date.getFullYear() - born : 0;
    const age = years > 0 ? ` (${years} an${years > 1 ? "s" : ""})` : "";
    const label = r.u
      ? `🎂 ${r.u.name}${age}`
      : r.e.occasion
        ? `${r.e.occasion === "wedding" ? "💍" : "🎂"} ${r.e.title}${age}`
        : `🔁 ${r.e.title}`;
    return { ...r, ...next, label };
  });
  rows.sort((a, b) => a.days - b.days);
  $("#dates").innerHTML = rows.length
    ? rows
        .map(
          (r) => `<li><button ${r.u ? `data-wishlist="${r.u.id}"` : `data-date="${r.e.id}"`}>
            <span class="date-day">${r.date.getDate()}<small>${MONTHS[r.date.getMonth()]}</small></span>
            <span class="date-what">${esc(r.label)}</span>
            <span class="date-when ${r.days <= 7 ? "soon" : ""}">${r.days === 0 ? "Aujourd'hui !" : r.days === 1 ? "Demain" : `dans ${r.days} j`}</span>
          </button></li>`,
        )
        .join("")
    : "";
}

$("#dates").addEventListener("click", (e) => {
  const b = e.target.closest("[data-date]");
  if (b) openEventDialog(state.events.find((x) => x.id === Number(b.dataset.date)));
});

$("#add-date").addEventListener("click", () => {
  openEventDialog(null, { allDay: true, dateStr: localDate(new Date()) });
  const f = eventForm.elements;
  $("#event-dialog-title").textContent = "Date à retenir";
  f.title.placeholder = "Mamie, Léa & Hugo…";
  f.repeat.value = "yearly";
  f.occasion.value = "birthday";
  updateRepeatFields();
});

// --- wishlists -------------------------------------------------------------

const stars = (n) => "★".repeat(n) + "☆".repeat(3 - n);

async function renderWishlists() {
  const meId = state.me.id;
  const selected = state.wishlistUserId ?? meId;
  const people = [state.me, ...state.users.filter((u) => u.id !== meId)];
  $("#people").innerHTML = people
    .map(
      (u) => `<button class="person ${u.id === selected ? "active" : ""}" data-user="${u.id}" style="--c:${esc(u.color)}">
        ${avatar(u)}${u.id === meId ? "Moi" : esc(u.name)}</button>`,
    )
    .join("");

  const { owner, items } = await api(`/api/wishlists/${selected}`);
  const mine = owner.id === meId;
  const list = $("#wishlist");

  let html = mine
    ? `<div class="list-head"><h2>Ma liste d'envies</h2><button class="btn primary" id="add-item">${icon("plus")} Ajouter</button></div>
       <p class="muted hint">🤫 Les autres voient ta liste et se répartissent les cadeaux, mais tu ne sauras jamais qui a choisi quoi.</p>`
    : `<div class="list-head"><h2>Les envies de ${esc(owner.name)}</h2></div>
       <p class="muted hint">Réserve une idée pour éviter les doublons. ${esc(owner.name)} ne verra rien 😉</p>`;

  if (!items.length) {
    html += `<div class="empty">${mine ? "Ta liste est vide. Ajoute ta première envie !" : `${esc(owner.name)} n'a encore rien ajouté.`}</div>`;
  }

  for (const it of items) {
    const claim = it.claim;
    const taken = claim && !claim.mine;
    html += `<article class="item ${taken ? "taken" : ""}" data-item="${it.id}">
      <div class="item-main">
        <div class="item-title">${it.url ? `<a href="${esc(it.url)}" target="_blank" rel="noopener noreferrer">${esc(it.title)} ${icon("external")}</a>` : esc(it.title)}</div>
        <div class="item-meta"><span class="stars" title="Niveau d'envie">${stars(it.priority)}</span>${it.price ? `<span>${esc(it.price)}</span>` : ""}</div>
        ${it.note ? `<p class="item-note">${esc(it.note)}</p>` : ""}
      </div>
      <div class="item-actions">${mine ? `<button class="btn small" data-edit="${it.id}">Modifier</button>` : claimButtons(it)}</div>
    </article>`;
  }
  list.innerHTML = html;
  list._items = items;

  $("#add-item")?.addEventListener("click", () => openItemDialog(null));
}

function claimButtons(it) {
  const c = it.claim;
  if (!c) {
    return `<button class="btn small primary" data-claim="claimed">Je m'en occupe</button>
            <button class="btn small" data-claim="purchased">Déjà acheté</button>`;
  }
  if (c.mine) {
    const label = c.status === "purchased" ? `${icon("check")} Tu l'as acheté` : `${icon("hand")} Tu t'en occupes`;
    return `<span class="badge mine">${label}</span>
      ${c.status === "claimed" ? `<button class="btn small primary" data-claim="purchased">C'est acheté</button>` : ""}
      <button class="btn small" data-unclaim>Annuler</button>`;
  }
  return `<span class="badge">${c.status === "purchased" ? `${icon("check")} Acheté` : `${icon("hand")} Réservé`} par ${esc(c.by)}</span>`;
}

$("#people").addEventListener("click", (e) => {
  const b = e.target.closest("[data-user]");
  if (!b) return;
  state.wishlistUserId = Number(b.dataset.user);
  renderWishlists();
});

$("#wishlist").addEventListener("click", async (e) => {
  const article = e.target.closest("[data-item]");
  if (!article) return;
  const id = Number(article.dataset.item);
  const edit = e.target.closest("[data-edit]");
  const claim = e.target.closest("[data-claim]");
  const unclaim = e.target.closest("[data-unclaim]");
  try {
    if (edit) return openItemDialog($("#wishlist")._items.find((i) => i.id === id));
    if (claim) await api(`/api/wishlist/${id}/claim`, { method: "PUT", body: { status: claim.dataset.claim } });
    else if (unclaim) await api(`/api/wishlist/${id}/claim`, { method: "DELETE" });
    else return;
    renderWishlists();
  } catch (err) {
    toast(err.message);
    renderWishlists();
  }
});

const itemForm = $("#item-form");

function openItemDialog(item) {
  itemForm.reset();
  itemForm.dataset.id = item ? item.id : "";
  $("#item-dialog-title").textContent = item ? "Modifier" : "Nouvelle envie";
  $("#item-delete").hidden = !item;
  $("#item-error").hidden = true;
  if (item) {
    for (const k of ["title", "url", "price", "note"]) itemForm.elements[k].value = item[k] || "";
    itemForm.elements.priority.value = String(item.priority);
  }
  $("#item-dialog").showModal();
}

itemForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = itemForm.elements;
  const body = { title: f.title.value, url: f.url.value, price: f.price.value, note: f.note.value, priority: Number(f.priority.value) };
  const id = itemForm.dataset.id;
  try {
    await api(id ? `/api/wishlist/${id}` : "/api/wishlist", { method: id ? "PUT" : "POST", body });
    $("#item-dialog").close();
    renderWishlists();
  } catch (err) {
    $("#item-error").textContent = err.message;
    $("#item-error").hidden = false;
  }
});

$("#item-cancel").addEventListener("click", () => $("#item-dialog").close());
$("#item-delete").addEventListener("click", async () => {
  if (!confirm("Supprimer cette envie ?")) return;
  await api(`/api/wishlist/${itemForm.dataset.id}`, { method: "DELETE" }).catch((err) => toast(err.message));
  $("#item-dialog").close();
  renderWishlists();
});

// --- ideas -----------------------------------------------------------------

const CATEGORIES = {
  sortie: "🎟️ Sortie",
  resto: "🍽️ Resto",
  voyage: "🧳 Voyage",
  nature: "🌿 Nature",
  maison: "🏡 À la maison",
  autre: "✨ Autre",
};
const DURATIONS = { soiree: "Une soirée", journee: "Une journée", weekend: "Un week-end" };
state.ideaFilter = "all";

/** "open" (in the box), "planned" (event to come) or "done" (event passed). */
function ideaStatus(idea) {
  const e = idea.event;
  if (!e) return "open";
  if (e.all_day) return (e.end || addDays(e.start, 1)) > localDate(new Date()) ? "planned" : "done";
  return new Date(e.end || e.start) > new Date() ? "planned" : "done";
}

const dayFmt = new Intl.DateTimeFormat("fr-FR", { weekday: "short", day: "numeric", month: "short" });
const timeFmt = new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit" });
function eventWhen(e) {
  if (e.all_day) {
    const last = e.end ? addDays(e.end, -1) : e.start;
    const first = dayFmt.format(new Date(`${e.start}T12:00:00`));
    return last > e.start ? `${first} → ${dayFmt.format(new Date(`${last}T12:00:00`))}` : first;
  }
  const d = new Date(e.start);
  return `${dayFmt.format(d)} · ${timeFmt.format(d)}`;
}

const ANSWERS = { yes: icon("tick"), maybe: "?", no: icon("close") };
const ANSWER_LABELS = { yes: "Dispo", maybe: "Peut-être", no: "Pas dispo" };

/** The poll option most people can make (yes counts double, maybe once), among dates still to come. */
function bestDate(idea) {
  const today = localDate(new Date());
  let best = null;
  let bestScore = 0;
  for (const d of idea.dates) {
    if (d.date < today) continue;
    const score = Object.values(d.answers).reduce((n, a) => n + (a === "yes" ? 2 : a === "maybe" ? 1 : 0), 0);
    if (score > bestScore) [best, bestScore] = [d, score];
  }
  return best;
}

const pollWhen = (d) => `${dayFmt.format(new Date(`${d.date}T12:00:00`))}${d.time ? ` · ${d.time.replace(":", "h").replace(/h00$/, "h")}` : ""}`;

function pollBlock(idea) {
  if (!idea.dates.length) return `<button class="link-btn" data-edit-dates>${icon("calendar")} Proposer des dates</button>`;
  const best = bestDate(idea);
  const today = localDate(new Date());
  const rows = idea.dates.map((d) => {
    const mine = d.answers[state.me.id];
    const who = ["yes", "maybe"].flatMap((a) =>
      Object.entries(d.answers)
        .filter(([, x]) => x === a)
        .map(([id]) => userById(Number(id)))
        .filter(Boolean)
        .map((u) => `<span class="voter ${a}" style="--c:${esc(u.color)}" title="${esc(u.name)} : ${ANSWER_LABELS[a]}"><img src="${avatarSrc(u)}" alt="${esc(u.name)}" /></span>`),
    );
    return `<div class="poll-row ${d === best ? "best" : ""} ${d.date < today ? "past" : ""}" data-date-id="${d.id}">
      <button class="poll-when" data-plan-date="${d.id}" title="Planifier cette date">${d === best ? `${icon("star")} ` : ""}${esc(pollWhen(d))}</button>
      <span class="voters">${who.join("")}</span>
      <span class="poll-answer" role="group" aria-label="Ta réponse">${Object.entries(ANSWERS)
        .map(([a, sym]) => `<button class="${a} ${mine === a ? "on" : ""}" data-answer="${a}" aria-pressed="${mine === a}" aria-label="${ANSWER_LABELS[a]}">${sym}</button>`)
        .join("")}</span>
    </div>`;
  });
  const answered = new Set(idea.dates.flatMap((d) => Object.keys(d.answers).map(Number)));
  const waiting = state.users.filter((u) => !answered.has(u.id)).map((u) => (u.id === state.me.id ? "toi" : u.name));
  return `<div class="poll">
    <div class="poll-head"><span>${icon("calendar")} Quand ?</span><button class="link-btn" data-edit-dates>Modifier</button></div>
    ${rows.join("")}
    ${waiting.length ? `<p class="muted poll-wait">Pas encore répondu : ${esc(waiting.join(", "))}</p>` : ""}
  </div>`;
}

function ideaCard(idea) {
  const status = ideaStatus(idea);
  const mine = idea.votes.includes(state.me.id);
  const author = userById(idea.created_by);
  const voters = idea.votes.map(userById).filter(Boolean);
  const meta = [
    idea.duration && `<span>${icon("clock")} ${DURATIONS[idea.duration]}</span>`,
    idea.location && `<a href="${esc(mapsUrl(idea.location))}" target="_blank" rel="noopener">${icon("pin")} ${esc(idea.location)}</a>`,
    idea.url && `<a href="${esc(idea.url)}" target="_blank" rel="noopener noreferrer">${icon("external")} Le lien</a>`,
  ].filter(Boolean);
  if (author) meta.push(`<span>par ${esc(author.name)}</span>`);
  return `<article class="idea ${status}" data-idea="${idea.id}" data-cat="${esc(idea.category)}">
    <span class="idea-sticker" aria-hidden="true">${CATEGORIES[idea.category]?.split(" ")[0] ?? "✨"}</span>
    <div class="idea-title">${esc(idea.title)}</div>
    ${meta.length ? `<div class="idea-meta">${meta.join("")}</div>` : ""}
    ${idea.note ? `<p class="idea-note">${esc(idea.note)}</p>` : ""}
    ${idea.event ? `<button class="idea-planned" data-goto="${esc(idea.event.start)}">${icon("calendar")} ${esc(eventWhen(idea.event))}</button>` : ""}
    ${voters.length ? `<div class="voters">${voters.map((u) => `<span class="voter" style="--c:${esc(u.color)}"><img src="${avatarSrc(u)}" alt="" /></span>`).join("")}
      <span class="muted">${voters.map((u) => esc(u.id === state.me.id ? "toi" : u.name)).join(", ")}</span></div>` : ""}
    ${status === "open" ? pollBlock(idea) : ""}
    ${idea.folder.cover ? `<button class="idea-cover" data-folder><img src="/api/files/${idea.folder.cover}/thumb" alt="" loading="lazy" /></button>` : ""}
    <button class="folder-chip" data-folder>${icon("folder")} ${folderLabel(idea.folder)}</button>
    <div class="idea-foot">
      ${status === "done" ? "" : `<button class="btn small vote ${mine ? "on" : ""}" data-vote aria-pressed="${mine}">${icon("hand")} J'en suis${mine ? "" : " !"}</button>`}
      ${status === "planned" ? "" : `<button class="btn small primary" data-plan>${icon("calendar")} ${status === "done" ? "Refaire" : "Planifier"}</button>`}
      <span class="spacer"></span>
      <button class="btn small" data-edit-idea aria-label="Modifier">${icon("pencil")}</button>
    </div>
  </article>`;
}

async function renderIdeas() {
  const ideas = await api("/api/ideas");
  state.ideas = ideas;
  const present = Object.keys(CATEGORIES).filter((c) => ideas.some((i) => i.category === c));
  if (state.ideaFilter !== "all" && !present.includes(state.ideaFilter)) state.ideaFilter = "all";
  $("#idea-filters").innerHTML = [["all", "Tout"], ...present.map((c) => [c, CATEGORIES[c]])]
    .map(([c, label]) => `<button class="chip ${c === state.ideaFilter ? "active" : ""}" data-filter="${c}">${label}</button>`)
    .join("");

  const shown = ideas.filter((i) => state.ideaFilter === "all" || i.category === state.ideaFilter);
  const open = shown.filter((i) => ideaStatus(i) === "open").sort((a, b) => b.votes.length - a.votes.length);
  const planned = shown.filter((i) => ideaStatus(i) === "planned").sort((a, b) => a.event.start.localeCompare(b.event.start));
  const done = shown.filter((i) => ideaStatus(i) === "done").sort((a, b) => b.event.start.localeCompare(a.event.start));
  const grid = (list) => `<div class="idea-grid">${list.map(ideaCard).join("")}</div>`;

  let html = "";
  if (planned.length) html += `<h3 class="idea-section">Prévu</h3>${grid(planned)}`;
  if (planned.length && open.length) html += `<h3 class="idea-section">Dans la boîte</h3>`;
  html += open.length ? grid(open) : `<div class="empty">La boîte est vide. Propose la prochaine sortie !</div>`;
  if (done.length) html += `<details class="ideas-done"><summary>Déjà fait ensemble (${done.length})</summary>${grid(done)}</details>`;
  $("#ideas").innerHTML = html;
}

$("#idea-filters").addEventListener("click", (e) => {
  const chip = e.target.closest("[data-filter]");
  if (!chip) return;
  state.ideaFilter = chip.dataset.filter;
  renderIdeas();
});

$("#ideas").addEventListener("click", async (e) => {
  const goto = e.target.closest("[data-goto]");
  if (goto) {
    showView("calendar");
    return state.calendar.gotoDate(goto.dataset.goto.slice(0, 10));
  }
  const card = e.target.closest("[data-idea]");
  if (!card) return;
  const idea = state.ideas.find((i) => i.id === Number(card.dataset.idea));
  if (e.target.closest("[data-edit-idea]")) return openIdeaDialog(idea);
  if (e.target.closest("[data-folder]")) return openFolder(`idea=${idea.id}`);
  if (e.target.closest("[data-plan]")) return planIdea(idea, bestDate(idea));
  const planDate = e.target.closest("[data-plan-date]");
  if (planDate) return planIdea(idea, idea.dates.find((d) => d.id === Number(planDate.dataset.planDate)));
  if (e.target.closest("[data-edit-dates]")) return openDatesDialog(idea);
  const answer = e.target.closest("[data-answer]");
  if (answer) {
    const dateId = Number(answer.closest("[data-date-id]").dataset.dateId);
    const current = idea.dates.find((d) => d.id === dateId)?.answers[state.me.id];
    const same = current === answer.dataset.answer; // tapping your answer again clears it
    try {
      await api(`/api/idea-dates/${dateId}/answer`, same ? { method: "DELETE" } : { method: "PUT", body: { answer: answer.dataset.answer } });
      await renderIdeas();
    } catch (err) {
      toast(err.message);
    }
    return;
  }
  if (e.target.closest("[data-vote]")) {
    const on = idea.votes.includes(state.me.id);
    try {
      await api(`/api/ideas/${idea.id}/vote`, { method: on ? "DELETE" : "PUT" });
      await renderIdeas();
      if (!on) $(`[data-idea="${idea.id}"] [data-vote]`)?.classList.add("pop");
    } catch (err) {
      toast(err.message);
    }
  }
});

/** The next Saturday (at least tomorrow), as YYYY-MM-DD. */
function nextSaturday() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  while (d.getDay() !== 6) d.setDate(d.getDate() + 1);
  return localDate(d);
}

/** Opens the event dialog filled from the idea; the user only has to pick the date (or it comes from the poll). */
function planIdea(idea, option) {
  openEventDialog(null);
  const f = eventForm.elements;
  eventForm.dataset.ideaId = idea.id;
  $("#event-dialog-title").innerHTML = `${icon("calendar")} On le fait quand ?`;
  f.title.value = idea.title;
  f.location.value = idea.location || "";
  f.notes.value = [idea.note, idea.url].filter(Boolean).join("\n");
  const day = option?.date ?? nextSaturday();
  const allDay = idea.duration === "journee" || idea.duration === "weekend";
  f.all_day.checked = allDay;
  setAllDay(allDay);
  if (allDay) {
    f.start.value = day;
    f.end.value = idea.duration === "weekend" ? addDays(day, 1) : day;
  } else {
    let [from, to] = idea.duration === "soiree" ? ["19:00", "22:00"] : ["14:00", "17:00"];
    if (option?.time) {
      from = option.time;
      to = `${pad((Number(from.slice(0, 2)) + 3) % 24)}${from.slice(2)}`;
    }
    f.start.value = `${day}T${from}`;
    f.end.value = `${day}T${to}`;
  }
  updateMapLink();
  f.start.focus();
}

// --- date poll dialog ---

const datesForm = $("#dates-form");

function dateRow(d = {}) {
  return `<div class="date-row">
    <input type="date" required value="${esc(d.date || "")}" aria-label="Date" />
    <input type="time" value="${esc(d.time || "")}" aria-label="Heure (facultative)" />
    <button type="button" class="btn small" data-remove-row aria-label="Retirer cette date">${icon("close")}</button>
  </div>`;
}

function openDatesDialog(idea) {
  datesForm.dataset.id = idea.id;
  $("#dates-for").textContent = `Pour « ${idea.title} ». Chacun dira s'il est dispo.`;
  $("#dates-error").hidden = true;
  // New poll: the next two weekends, at the usual time for the idea's duration.
  const sat = nextSaturday();
  const time = idea.duration === "soiree" ? "19:00" : "";
  const dates = idea.dates.length ? idea.dates : [{ date: sat, time }, { date: addDays(sat, 1), time }, { date: addDays(sat, 7), time }];
  $("#date-rows").innerHTML = dates.map(dateRow).join("");
  $("#dates-dialog").showModal();
}

$("#add-date-row").addEventListener("click", () => {
  const rows = $("#date-rows");
  if (rows.children.length >= 8) return toast("8 dates maximum");
  const last = rows.lastElementChild?.querySelectorAll("input");
  rows.insertAdjacentHTML("beforeend", dateRow({ date: last ? addDays(last[0].value || nextSaturday(), 1) : nextSaturday(), time: last?.[1].value }));
});

$("#date-rows").addEventListener("click", (e) => {
  if (e.target.closest("[data-remove-row]")) e.target.closest(".date-row").remove();
});

datesForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const dates = [...$("#date-rows").children].map((row) => {
    const [date, time] = row.querySelectorAll("input");
    return { date: date.value, time: time.value || null };
  });
  try {
    await api(`/api/ideas/${datesForm.dataset.id}/dates`, { method: "PUT", body: { dates } });
    $("#dates-dialog").close();
    renderIdeas();
  } catch (err) {
    $("#dates-error").textContent = err.message;
    $("#dates-error").hidden = false;
  }
});

$("#dates-cancel").addEventListener("click", () => $("#dates-dialog").close());

const ideaForm = $("#idea-form");

function openIdeaDialog(idea) {
  ideaForm.reset();
  ideaForm.dataset.id = idea ? idea.id : "";
  $("#idea-dialog-title").textContent = idea ? "Modifier l'idée" : "Nouvelle idée";
  $("#idea-delete").hidden = !idea;
  $("#idea-error").hidden = true;
  if (idea) {
    for (const k of ["title", "category", "duration", "location", "url", "note"]) ideaForm.elements[k].value = idea[k] || "";
  }
  if (state.ideaFilter !== "all" && !idea) ideaForm.elements.category.value = state.ideaFilter;
  const author = idea && userById(idea.created_by);
  $("#idea-meta").textContent = author ? `Proposé par ${author.name}` : "";
  $("#idea-dialog").showModal();
  if (!idea) ideaForm.elements.title.focus();
}

$("#add-idea").addEventListener("click", () => openIdeaDialog(null));

ideaForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = ideaForm.elements;
  const body = Object.fromEntries(["title", "category", "duration", "location", "url", "note"].map((k) => [k, f[k].value]));
  const id = ideaForm.dataset.id;
  try {
    await api(id ? `/api/ideas/${id}` : "/api/ideas", { method: id ? "PUT" : "POST", body });
    $("#idea-dialog").close();
    renderIdeas();
  } catch (err) {
    $("#idea-error").textContent = err.message;
    $("#idea-error").hidden = false;
  }
});

$("#idea-cancel").addEventListener("click", () => $("#idea-dialog").close());
$("#idea-delete").addEventListener("click", async () => {
  if (!confirm("Supprimer cette idée ? (Si elle est déjà dans le calendrier, l'événement reste.)")) return;
  await api(`/api/ideas/${ideaForm.dataset.id}`, { method: "DELETE" }).catch((err) => toast(err.message));
  $("#idea-dialog").close();
  renderIdeas();
});

// --- recipes -----------------------------------------------------------------

const recipes = { list: [], queue: [], current: null, servings: null, placingText: null, category: "all" };

const RECIPE_CATEGORIES = {
  bredele: "🍪 Bredele",
  desserts: "🍰 Desserts",
  viandes: "🥩 Viandes",
  poissons: "🐟 Poissons",
  legumes: "🥦 Légumes & végé",
  entrees: "🥗 Entrées & soupes",
  apero: "🫒 Apéro",
  pains: "🥖 Pains & viennoiseries",
  sauces: "🫙 Sauces",
  boissons: "🍹 Boissons",
  autres: "✨ Autres",
};

/** Lower case, no accents, no plural: "Aubergines" and "aubergine" match. */
const normalize = (s) =>
  s
    .toLowerCase()
    .replace(/œ/g, "oe")
    .replace(/æ/g, "ae")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => (w.length > 3 ? w.replace(/(s|x)$/, "") : w));

/** Every word typed must start a word of the title, an ingredient or a tag ("oeuf" isn't "boeuf"). */
function recipeMatches(r, words) {
  const starts = (text, w) => normalize(text).some((x) => x.startsWith(w));
  const matched = [];
  for (const w of words) {
    const ing = r.ingredients.find((i) => starts(i, w));
    if (ing) matched.push(ing);
    else if (!starts(r.title, w) && !r.tags.some((t) => starts(t, w))) return null;
  }
  return matched;
}

const minutesLabel = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${String(m % 60).padStart(2, "0")}` : ""}` : `${m} min`);
const frDate = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "long", year: "numeric" });
const dayLabel = (d) => frDate.format(new Date(`${d}T12:00:00`));

async function renderRecipes() {
  const [list, queue] = await Promise.all([api("/api/recipes"), api("/api/recipe-queue")]);
  recipes.list = list;
  recipes.queue = queue;
  renderRecipeQueue();
  renderRecipeList();
}

function renderRecipeQueue() {
  const items = recipes.queue;
  if (!items.length) return ($("#recipe-queue").innerHTML = "");
  $("#recipe-queue").innerHTML = `<h3 class="idea-section">À mettre au propre <span class="muted">${items.length}</span></h3>
    <div class="queue">${items
      .map((q) => {
        const by = userById(q.submitted_by);
        const photos = q.files.filter(isPhoto);
        const others = q.files.filter((f) => !isPhoto(f));
        return `<article class="queue-item ${q.status}" data-queue="${q.id}">
          <div class="queue-head">
            ${by ? avatar(by) : ""}
            <div><strong>${esc(q.title || (q.files[0] ? q.files[0].name.replace(/\.[^.]+$/, "") : "Recette sans titre"))}</strong>
              <div class="muted small">${by ? `${esc(by.name)} · ` : ""}${dayLabel(q.created_at.slice(0, 10))}</div></div>
            ${q.submitted_by === state.me.id || state.me.is_admin ? `<button class="btn small" data-queue-delete aria-label="Supprimer l'envoi">${icon("close")}</button>` : ""}
          </div>
          ${q.status === "rejected"
            ? `<p class="queue-status rejected">${icon("alert")} ${esc(q.reject_reason || "Impossible de la lire")} Supprime cet envoi et renvoie-la.</p>`
            : `<p class="queue-status">${icon("clock")} En attente de mise au propre</p>`}
          ${photos.length ? `<div class="queue-photos">${photos.map((f, i) => `<button class="photo" data-queue-photo="${i}"><img src="/api/files/${f.id}/thumb" alt="" loading="lazy" /></button>`).join("")}</div>` : ""}
          ${others.map((f) => `<button class="folder-chip" data-queue-file="${f.id}">${fileIcon(f.mime)} ${esc(f.name)}</button>`).join(" ")}
          ${q.text ? `<details class="queue-text"><summary>Texte envoyé</summary><pre>${esc(q.text)}</pre></details>` : ""}
          ${q.note ? `<p class="muted small">💬 ${esc(q.note)}</p>` : ""}
        </article>`;
      })
      .join("")}</div>`;
}

/** One chip per category that has recipes, in the book's order, with how many. */
function renderRecipeCategories() {
  const counts = {};
  for (const r of recipes.list) counts[r.category] = (counts[r.category] || 0) + 1;
  const present = Object.keys(RECIPE_CATEGORIES).filter((c) => counts[c]);
  if (recipes.category !== "all" && !counts[recipes.category]) recipes.category = "all";
  $("#recipe-cats").hidden = !recipes.list.length;
  $("#recipe-cats").innerHTML = [["all", "Toutes", recipes.list.length], ...present.map((c) => [c, RECIPE_CATEGORIES[c], counts[c]])]
    .map(([c, label, n]) => `<button class="chip ${c === recipes.category ? "active" : ""}" data-cat="${c}">${label} <span class="chip-n">${n}</span></button>`)
    .join("");
}

function renderRecipeList() {
  renderRecipeCategories();
  const words = normalize($("#recipe-search").value);
  const shown = recipes.list
    .filter((r) => recipes.category === "all" || r.category === recipes.category)
    .map((r) => ({ r, matched: words.length ? recipeMatches(r, words) : [] }))
    .filter((x) => x.matched);
  if (!recipes.list.length) {
    $("#recipe-list").innerHTML = `<div class="empty">Le cahier est vide. Envoie une première recette : une photo de la fiche suffit.</div>`;
    return;
  }
  if (!shown.length) {
    $("#recipe-list").innerHTML = `<div class="empty">Aucune recette ne correspond${recipes.category !== "all" ? ` dans ${esc(RECIPE_CATEGORIES[recipes.category])}` : ""}.</div>`;
    return;
  }
  $("#recipe-list").innerHTML = `<div class="recipe-grid">${shown
    .map(({ r, matched }) => {
      const meta = [r.minutes && `${icon("clock")} ${minutesLabel(r.minutes)}`, `${icon("users")} ${r.servings}`, r.cooks.count && `${icon("chef")} ${r.cooks.count}×`, r.cooks.rating && `★ ${String(r.cooks.rating).replace(".", ",")}`].filter(Boolean);
      return `<button class="recipe-card ${r.hero ? "with-img" : ""}" data-recipe="${r.id}">
        ${r.hero ? `<img class="recipe-card-img" src="/api/files/${r.hero}/thumb" alt="" loading="lazy" />` : ""}
        <span class="recipe-card-title">${esc(r.title)}</span>
        <span class="idea-meta">${meta.map((m) => `<span>${m}</span>`).join("")}</span>
        <span class="recipe-tags">${[...matched.map((m) => `<span class="tag hit">${esc(m)}</span>`), ...r.tags.map((t) => `<span class="tag">${esc(t)}</span>`)].join("")}</span>
      </button>`;
    })
    .join("")}</div>`;
}

$("#recipe-search").addEventListener("input", renderRecipeList);
$("#recipe-cats").addEventListener("click", (e) => {
  const chip = e.target.closest("[data-cat]");
  if (!chip) return;
  recipes.category = chip.dataset.cat;
  renderRecipeList();
});
$("#recipe-list").addEventListener("click", (e) => {
  const card = e.target.closest("[data-recipe]");
  if (card) openRecipe(Number(card.dataset.recipe));
});

$("#recipe-queue").addEventListener("click", async (e) => {
  const item = recipes.queue.find((q) => q.id === Number(e.target.closest("[data-queue]")?.dataset.queue));
  if (!item) return;
  // The originals open in the usual viewers, read-only.
  folder.files = item.files;
  folder.readOnly = true;
  const photo = e.target.closest("[data-queue-photo]");
  if (photo) return openLightbox(Number(photo.dataset.queuePhoto));
  const file = e.target.closest("[data-queue-file]");
  if (file) {
    const f = item.files.find((x) => x.id === Number(file.dataset.queueFile));
    return f.mime === "application/pdf" ? openPdf(f) : window.open(`/api/files/${f.id}`, "_blank");
  }
  if (e.target.closest("[data-queue-delete]") && confirm("Supprimer cet envoi ?")) {
    await api(`/api/recipe-queue/${item.id}`, { method: "DELETE" }).catch((err) => toast(err.message));
    renderRecipes();
  }
});

// --- sending a recipe ---

const sendForm = $("#recipe-send-form");
let pickedFiles = [];

$("#add-recipe").addEventListener("click", () => {
  sendForm.reset();
  pickedFiles = [];
  $("#recipe-picked").innerHTML = "";
  $("#recipe-send-progress").innerHTML = "";
  $("#recipe-send-error").hidden = true;
  updateSplit();
  $("#recipe-send").showModal();
});
/** Several files can be the pages of one recipe, or one recipe each (then each gets its own title). */
const sendingBatch = () => pickedFiles.length > 1 && sendForm.elements.split.value === "each";
function updateSplit() {
  const batch = sendingBatch();
  $("#recipe-split").hidden = pickedFiles.length < 2;
  $("#recipe-title-field").hidden = $("#recipe-text-field").hidden = batch;
  sendForm.querySelector("[type=submit]").textContent = batch ? `Envoyer les ${pickedFiles.length} recettes` : "Envoyer";
}
$("#recipe-split").addEventListener("change", updateSplit);
$("#recipe-files").addEventListener("change", (e) => {
  pickedFiles.push(...e.target.files);
  e.target.value = "";
  $("#recipe-picked").innerHTML = pickedFiles.map((f, i) => `<li>${fileIcon(f.type)} ${esc(f.name)} <span class="muted small">${fileSize(f.size)}</span> <button type="button" class="btn small" data-unpick="${i}" aria-label="Retirer">${icon("close")}</button></li>`).join("");
  updateSplit();
});
$("#recipe-picked").addEventListener("click", (e) => {
  const b = e.target.closest("[data-unpick]");
  if (!b) return;
  pickedFiles.splice(Number(b.dataset.unpick), 1);
  $("#recipe-files").dispatchEvent(new Event("change"));
});
$("#recipe-send-cancel").addEventListener("click", () => $("#recipe-send").close());

sendForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = sendForm.elements;
  const err = (msg) => {
    $("#recipe-send-error").textContent = msg;
    $("#recipe-send-error").hidden = false;
  };
  const batch = sendingBatch();
  if (!pickedFiles.length && !f.text.value.trim()) return err("Ajoute une photo, un PDF ou le texte de la recette.");
  const tooBig = pickedFiles.find((x) => x.size > MAX_FILE_BYTES);
  if (tooBig) return err(`${tooBig.name} est trop gros (25 Mo max).`);
  const submit = sendForm.querySelector("[type=submit]");
  submit.disabled = true;
  try {
    // One submission, or one per file: then no title, /recette finds it in the content.
    const groups = batch ? pickedFiles.map((file) => [file]) : [pickedFiles];
    const progress = $("#recipe-send-progress");
    for (const group of groups) {
      const item = await api("/api/recipe-queue", {
        method: "POST",
        body: batch ? { note: f.note.value } : { title: f.title.value, text: f.text.value, note: f.note.value },
      });
      folder.query = `queue=${item.id}`;
      for (const file of group) {
        progress.insertAdjacentHTML("beforeend", `<div class="upload"><span class="upload-name">${esc(file.name)}</span><span class="upload-bar"><span></span></span></div>`);
        const bar = progress.lastElementChild.querySelector(".upload-bar span");
        const form = new FormData();
        form.append("file", file);
        const thumb = await makeThumb(file);
        if (thumb) {
          form.append("thumb", thumb.blob, "thumb.jpg");
          form.append("width", thumb.width);
          form.append("height", thumb.height);
        }
        await sendFile(form, (p) => (bar.style.width = `${Math.round(p * 100)}%`));
      }
    }
    $("#recipe-send").close();
    toast(batch ? `${groups.length} recettes envoyées, elles seront mises au propre bientôt 🍲` : "Recette envoyée, elle sera mise au propre bientôt 🍲");
    renderRecipes();
  } catch (error) {
    err(error.message);
  } finally {
    submit.disabled = false;
  }
});

// --- a recipe ---

const QTY_STEP = { g: 5, ml: 5, cl: 1 };
const FRACTIONS = { 0.25: "¼", 0.5: "½", 0.75: "¾" };

/** Kitchen rounding: 5 g steps, halves and quarters for spoons and pieces, kg/l past 1000. */
function formatQty(q, unit) {
  if (q === null) return "";
  let u = unit;
  if ((u === "g" || u === "ml") && q >= 1000) [q, u] = [q / 1000, u === "g" ? "kg" : "l"];
  let v;
  if (u === "kg" || u === "l") v = Math.round(q * 100) / 100;
  else if (QTY_STEP[u]) v = q >= 100 ? Math.round(q / QTY_STEP[u]) * QTY_STEP[u] : q >= 10 ? Math.round(q) : Math.round(q * 2) / 2;
  else {
    v = u ? Math.round(q * 4) / 4 : Math.max(0.5, Math.round(q * 2) / 2); // spoons in quarters, pieces in halves
    const whole = Math.floor(v);
    const frac = FRACTIONS[v - whole];
    if (frac) return { text: `${whole || ""}${whole ? " " : ""}${frac}`, unit: u };
  }
  return { text: String(v || (q > 0 ? q.toFixed(2) : 0)).replace(".", ","), unit: u };
}

function ingredientLine(it, factor) {
  const k = it.scalable ? factor : 1;
  const a = formatQty(it.qty === null ? null : it.qty * k, it.unit);
  const b = it.qty_max !== null ? formatQty(it.qty_max * k, it.unit) : null;
  const qty = a ? `${a.text}${b ? ` à ${b.text}` : ""}${a.unit ? ` ${a.unit}` : ""}` : "";
  const linker = a && a.unit ? (/^[aeiouyhéèêœ]/i.test(it.label) ? " d'" : " de ") : " ";
  return `${qty ? `<strong>${esc(qty)}</strong>${a.unit ? linker : " "}` : ""}${esc(it.label)}${it.note ? `<span class="muted">, ${esc(it.note)}</span>` : ""}`;
}

async function openRecipe(id) {
  const same = recipes.current?.id === id && $("#recipe-sheet").open;
  recipes.current = await api(`/api/recipes/${id}`);
  if (!same) recipes.servings = recipes.current.recipe.servings; // keep the chosen servings when refreshing
  recipes.placingText = null;
  renderRecipe();
  if (!$("#recipe-sheet").open) $("#recipe-sheet").showModal();
}

function renderRecipe() {
  const { recipe: r, comments, cooks, created_by, images, sources = [] } = recipes.current;
  const by = userById(created_by);
  const hero = images.find((i) => i.role === "hero");
  const gallery = images.filter((i) => i !== hero);
  const sourcePhotos = sources.filter(isPhoto);
  const sourceFiles = sources.filter((f) => !isPhoto(f));
  // Hand-written changes from the original are in the sender's colour.
  const handColor = esc(by?.color || "#78716c");
  const factor = recipes.servings / r.servings;
  const placing = recipes.placingText !== null;
  $("#recipe-title").textContent = r.title;
  $("#recipe-meta").innerHTML = esc([r.source, by && `envoyée par ${by.name}`].filter(Boolean).join(" · ")) || `${icon("pot")} Recette`;
  $("#placing-bar").hidden = !placing;
  $("#recipe-sheet").classList.toggle("placing", placing);

  const notesAt = (section, i) =>
    comments
      .filter((c) => c.section === section && c.after_index === i)
      .map((c) => {
        const u = userById(c.user_id);
        const mine = c.user_id === state.me.id || state.me.is_admin;
        return `<li class="hand-note" style="--c:${esc(u?.color || "#78716c")}">${u ? avatar(u) : ""}<span class="hand-text">${esc(c.text)}</span>${mine ? `<button class="hand-del" data-del-note="${c.id}" aria-label="Effacer la note">${icon("close")}</button>` : ""}</li>`;
      })
      .join("");
  const slot = (section, i) => (placing ? `<li><button class="slot" data-slot="${section}:${i}">${icon("plus")} ici</button></li>` : "");

  let n = 0;
  const ingredients = r.ingredient_groups
    .map((g) => {
      const items = g.items
        .map((it) => {
          const i = n++;
          return `<li class="line ${it.handwritten ? "hand" : ""}" style="--c:${handColor}">${ingredientLine(it, factor)}</li>${notesAt("ingredients", i)}${slot("ingredients", i)}`;
        })
        .join("");
      return `${g.name ? `<li class="group-name">${esc(g.name)}</li>` : ""}${items}`;
    })
    .join("");
  let lastGroup = null;
  const steps = r.steps
    .map((s, i) => {
      const head = s.group && s.group !== lastGroup ? `<li class="group-name">${esc(s.group)}</li>` : "";
      lastGroup = s.group;
      return `${head}<li class="line step ${s.handwritten ? "hand" : ""}" style="--c:${handColor}"><span class="step-n">${i + 1}</span><span>${esc(s.text)}</span></li>${notesAt("steps", i)}${slot("steps", i)}`;
    })
    .join("");

  const category = RECIPE_CATEGORIES[r.category] || RECIPE_CATEGORIES.autres;
  const times = [r.prep_minutes && `Préparation ${minutesLabel(r.prep_minutes)}`, r.cook_minutes && `Cuisson ${minutesLabel(r.cook_minutes)}`, r.rest_minutes && `Repos ${minutesLabel(r.rest_minutes)}`].filter(Boolean);
  const avg = cooks.filter((c) => c.rating).reduce((s, c, _, a) => s + c.rating / a.length, 0);
  $("#recipe-body").innerHTML = `
    ${hero ? `<button class="recipe-hero" data-image="${hero.id}"><img src="/api/files/${hero.id}" alt="" /></button>` : ""}
    ${r.description ? `<p class="recipe-desc">${esc(r.description)}</p>` : ""}
    <div class="recipe-facts">
      ${times.length ? `<span>${icon("clock")} ${times.join(" · ")}</span>` : ""}
      <span class="recipe-tags"><span class="tag cat">${category}</span>${r.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</span>
    </div>
    <div class="recipe-actions">
      <div class="servings" role="group" aria-label="Portions">
        <button class="btn small" data-servings="-1" aria-label="Moins">${icon("minus")}</button>
        <span><strong>${recipes.servings}</strong> ${esc(r.servings_label)}</span>
        <button class="btn small" data-servings="1" aria-label="Plus">${icon("plus")}</button>
      </div>
      <button class="btn small" id="recipe-note-btn">${icon("pencil")} Annoter</button>
      <button class="btn small primary" id="recipe-cook-btn">${icon("chef")} Je l'ai faite</button>
    </div>
    ${cooks.length ? `<p class="muted small cook-sum">Faite ${cooks.length} fois · dernière fois le ${dayLabel(cooks[0].cooked_on)}${avg ? ` · ★ ${avg.toFixed(1).replace(".", ",")}` : ""}</p>` : ""}
    <h3 class="folder-section">Ingrédients</h3>
    <ul class="recipe-lines">${slot("ingredients", -1)}${notesAt("ingredients", -1)}${ingredients}</ul>
    <h3 class="folder-section">Préparation</h3>
    <ol class="recipe-lines">${slot("steps", -1)}${notesAt("steps", -1)}${steps}</ol>
    ${r.tips ? `<div class="recipe-tips">💡 ${esc(r.tips)}</div>` : ""}
    ${gallery.length
      ? `<h3 class="folder-section">Photos <span class="muted">${gallery.length}</span></h3>
         <div class="photo-grid recipe-gallery">${gallery.map((g) => `<button class="photo" data-image="${g.id}"><img src="/api/files/${g.id}/thumb" alt="" loading="lazy" /></button>`).join("")}</div>`
      : ""}
    ${sources.length
      ? `<details class="recipe-sources">
           <summary class="folder-section">Original <span class="muted">${sources.length}</span></summary>
           ${sourcePhotos.length ? `<div class="photo-grid">${sourcePhotos.map((s, i) => `<button class="photo" data-source-photo="${i}"><img src="/api/files/${s.id}/thumb" alt="" loading="lazy" /></button>`).join("")}</div>` : ""}
           ${sourceFiles.length ? `<div class="recipe-source-files">${sourceFiles.map((f) => `<button class="folder-chip" data-source-file="${f.id}">${fileIcon(f.mime)} ${esc(f.name)}</button>`).join(" ")}</div>` : ""}
         </details>`
      : ""}
    <h3 class="folder-section">Journal de cuisine</h3>
    ${cooks.length
      ? `<ul class="cook-log">${cooks
          .map((c) => {
            const u = userById(c.user_id);
            return `<li>${u ? avatar(u) : ""}<div><strong>${u ? esc(u.name) : "?"}</strong> · ${dayLabel(c.cooked_on)}${c.rating ? ` · <span class="stars">${"★".repeat(c.rating)}${"☆".repeat(5 - c.rating)}</span>` : ""}
              ${c.notes ? `<div class="cook-notes">${esc(c.notes)}</div>` : ""}</div>
              ${c.user_id === state.me.id || state.me.is_admin ? `<button class="btn small" data-del-cook="${c.id}" aria-label="Supprimer">${icon("close")}</button>` : ""}</li>`;
          })
          .join("")}</ul>`
      : `<p class="muted">Personne ne l'a encore faite. À toi !</p>`}
    ${created_by === state.me.id || state.me.is_admin ? `<button class="btn small danger" id="recipe-delete">Supprimer la recette</button>` : ""}`;
}

$("#recipe-close").addEventListener("click", () => $("#recipe-sheet").close());
$("#placing-cancel").addEventListener("click", () => ((recipes.placingText = null), renderRecipe()));

$("#recipe-body").addEventListener("click", async (e) => {
  const cur = recipes.current;
  const step = e.target.closest("[data-servings]");
  if (step) {
    recipes.servings = Math.max(1, recipes.servings + Number(step.dataset.servings));
    return renderRecipe();
  }
  if (e.target.closest("#recipe-cook-btn")) return openCookDialog();
  const image = e.target.closest("[data-image]");
  if (image) {
    folder.files = cur.images;
    folder.readOnly = true;
    return openLightbox(cur.images.findIndex((i) => i.id === Number(image.dataset.image)));
  }
  const sourcePhoto = e.target.closest("[data-source-photo]");
  if (sourcePhoto) {
    folder.files = (cur.sources || []).filter(isPhoto);
    folder.readOnly = true;
    return openLightbox(Number(sourcePhoto.dataset.sourcePhoto));
  }
  const sourceFile = e.target.closest("[data-source-file]");
  if (sourceFile) {
    const f = (cur.sources || []).find((x) => x.id === Number(sourceFile.dataset.sourceFile));
    if (f) return f.mime === "application/pdf" ? openPdf(f) : window.open(`/api/files/${f.id}`, "_blank");
  }
  if (e.target.closest("#recipe-note-btn")) {
    $("#note-form").reset();
    return $("#note-dialog").showModal();
  }
  const slot = e.target.closest("[data-slot]");
  if (slot) {
    const [section, after] = slot.dataset.slot.split(":");
    try {
      await api(`/api/recipes/${cur.id}/comments`, { method: "POST", body: { section, after_index: Number(after), text: recipes.placingText } });
      recipes.placingText = null;
      await openRecipe(cur.id);
    } catch (err) {
      toast(err.message);
    }
    return;
  }
  const delNote = e.target.closest("[data-del-note]");
  if (delNote && confirm("Effacer cette note ?")) {
    await api(`/api/recipe-comments/${delNote.dataset.delNote}`, { method: "DELETE" }).catch((err) => toast(err.message));
    return openRecipe(cur.id);
  }
  const delCook = e.target.closest("[data-del-cook]");
  if (delCook && confirm("Supprimer cette entrée du journal ?")) {
    await api(`/api/recipe-cooks/${delCook.dataset.delCook}`, { method: "DELETE" }).catch((err) => toast(err.message));
    await openRecipe(cur.id);
    return renderRecipes();
  }
  if (e.target.closest("#recipe-delete") && confirm(`Supprimer « ${cur.recipe.title} » du cahier ?`)) {
    await api(`/api/recipes/${cur.id}`, { method: "DELETE" }).catch((err) => toast(err.message));
    $("#recipe-sheet").close();
    renderRecipes();
  }
});

$("#note-cancel").addEventListener("click", () => $("#note-dialog").close());
$("#note-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = e.target.elements.text.value.trim();
  if (!text) return;
  $("#note-dialog").close();
  recipes.placingText = text; // now pick the spot between two lines
  renderRecipe();
});

// --- cooking log ---

const cookForm = $("#cook-form");
let cookRating = 0;
function renderStars() {
  $("#stars-pick").innerHTML = [1, 2, 3, 4, 5]
    .map((n) => `<button type="button" role="radio" aria-checked="${n === cookRating}" aria-label="${n} sur 5" data-star="${n}" class="${n <= cookRating ? "on" : ""}">★</button>`)
    .join("");
}
function openCookDialog() {
  cookForm.reset();
  cookForm.elements.cooked_on.value = localDate(new Date());
  cookRating = 0;
  renderStars();
  $("#cook-dialog").showModal();
}
$("#stars-pick").addEventListener("click", (e) => {
  const b = e.target.closest("[data-star]");
  if (!b) return;
  cookRating = Number(b.dataset.star) === cookRating ? 0 : Number(b.dataset.star);
  renderStars();
});
$("#cook-cancel").addEventListener("click", () => $("#cook-dialog").close());
cookForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = cookForm.elements;
  try {
    await api(`/api/recipes/${recipes.current.id}/cooks`, { method: "POST", body: { cooked_on: f.cooked_on.value, rating: cookRating || null, notes: f.notes.value } });
    $("#cook-dialog").close();
    toast("Noté dans le journal 👩‍🍳");
    await openRecipe(recipes.current.id);
    renderRecipes();
  } catch (err) {
    toast(err.message);
  }
});

// --- shopping list ---------------------------------------------------------

// Filled from the server (they're edited in the app): key → "emoji name" and key → emoji, both HTML-escaped.
const SHOP_SECTIONS = {};
const SECTION_EMOJI = {};
const shop = { sections: [], list: [], catalog: [], routes: [], route: null, poll: null };
const LAST_ROUTE_KEY = "familly.lastRoute";

const fmtQty = (n) => String(n).replace(".", ",");
const qtyLabel = (qty, unit) => (unit ? `${fmtQty(qty)} ${unit}` : qty === 1 ? "" : `× ${fmtQty(qty)}`);

async function loadShopping() {
  Object.assign(shop, await api("/api/shopping"));
  for (const k of Object.keys(SHOP_SECTIONS)) delete SHOP_SECTIONS[k];
  for (const s of shop.sections) {
    SHOP_SECTIONS[s.key] = esc(`${s.emoji} ${s.name}`);
    SECTION_EMOJI[s.key] = esc(s.emoji);
  }
}

async function renderShopping() {
  await loadShopping();
  $("#go-shopping").hidden = !state.me.is_buyer;
  $("#edit-sections").hidden = !state.me.is_buyer && !state.me.is_admin;
  renderShopList();
  renderSuggest();
}

function renderShopList() {
  if (!shop.list.length) {
    $("#shop-list").innerHTML = `<div class="empty">La liste est vide. Ajoute ce qu'il manque à la maison !</div>`;
    return;
  }
  const bySection = Object.keys(SHOP_SECTIONS)
    .map((s) => [s, shop.list.filter((l) => l.section === s)])
    .filter(([, items]) => items.length);
  $("#shop-list").innerHTML = bySection
    .map(
      ([s, items]) => `<h3 class="shop-section">${SHOP_SECTIONS[s]} <span class="muted">${items.length}</span></h3>
      <ul class="shop-lines">${items
        .map((l) => {
          const by = userById(l.added_by);
          return `<li class="${l.checked_at ? "in-cart" : ""}">
            ${by ? avatar(by) : ""}
            <button type="button" class="shop-name shop-edit" data-edit-line="${l.id}" title="Modifier">${esc(l.name)}${l.note ? ` <span class="muted small">· ${esc(l.note)}</span>` : ""}</button>
            <span class="shop-qty">${esc(qtyLabel(l.qty, l.unit))}</span>
            ${l.checked_at ? `<span class="badge mine" role="img" aria-label="Dans le caddie">${icon("cart")}</span>` : `<button type="button" class="btn small" data-unlist="${l.id}" aria-label="Retirer ${esc(l.name)}">${icon("close")}</button>`}
          </li>`;
        })
        .join("")}</ul>`,
    )
    .join("");
}

const ORDER_KEY = "familly.shopOrder";
const searchInput = $("#shop-search");
const suggestBox = $("#shop-suggest");
const optionList = $("#shop-options");
const suggest = { open: false, dismissed: false, order: null, ids: [], active: -1, busy: new Set() };

const byName = (a, b) => a.name.localeCompare(b.name, "fr", { sensitivity: "base" });
const askedRank = (i) => (i.last_asked_at ? 0 : i.times_asked > 0 ? 1 : 2);
const byRecent = (a, b) =>
  askedRank(a) - askedRank(b) ||
  (a.last_asked_at && b.last_asked_at ? b.last_asked_at.localeCompare(a.last_asked_at) : 0) ||
  b.times_asked - a.times_asked ||
  byName(a, b);

function suggestOrder() {
  suggest.order ??= localStorageGet(ORDER_KEY) === "az" ? "az" : "recent";
  return suggest.order;
}

function freezeSuggestOrder() {
  suggest.ids = shop.catalog.slice().sort(suggestOrder() === "az" ? byName : byRecent).map((i) => i.id);
}

function orderedCatalog() {
  if (!suggest.ids.length) freezeSuggestOrder();
  const byId = new Map(shop.catalog.map((i) => [i.id, i]));
  const known = suggest.ids.map((id) => byId.get(id)).filter(Boolean);
  const seen = new Set(known.map((i) => i.id));
  return known.concat(shop.catalog.filter((i) => !seen.has(i.id)));
}

const optionHtml = (i, waiting) => {
  const line = waiting.get(i.id);
  return `<li role="option" id="shop-opt-${i.id}" class="opt${line ? " listed" : ""}${suggest.busy.has(i.id) ? " busy" : ""}" data-pick="${i.id}" aria-selected="false">
  <span class="opt-emoji" aria-hidden="true">${SECTION_EMOJI[i.section] ?? "📦"}</span>
  <span class="shop-name">${esc(i.name)}</span>
  <span class="opt-meta">${line ? `${icon("tick")} sur la liste · ${esc(qtyLabel(line.qty, line.unit) || "1")}` : esc(qtyLabel(i.default_qty, i.unit) || "1")}</span>
</li>`;
};

function renderSuggest(toTop = false) {
  const typed = searchInput.value.trim();
  $("#shop-clear").hidden = !searchInput.value;
  if (!suggest.open) return;
  const scroll = optionList.scrollTop;
  const waiting = new Map(shop.list.filter((l) => !l.checked_at).map((l) => [l.item_id, l]));
  const words = normalize(typed);
  const all = orderedCatalog();
  const hits = words.length ? all.filter((i) => { const n = normalize(i.name); return words.every((w) => n.some((x) => x.startsWith(w))); }) : all;
  const exact = words.length > 0 && all.some((i) => normalize(i.name).join(" ") === words.join(" "));
  const rows = hits.map((i) => optionHtml(i, waiting));
  if (typed && !exact) rows.unshift(`<li role="option" id="shop-opt-new" class="opt new" data-new aria-selected="false">${icon("plus")} Nouvel article « ${esc(typed)} »</li>`);
  optionList.innerHTML = rows.length ? rows.join("") : `<li role="presentation" class="suggest-empty muted">Aucun article pour l'instant. Écris un nom pour en créer un.</li>`;
  optionList.scrollTop = toTop ? 0 : scroll;
  suggest.active = -1;
  searchInput.removeAttribute("aria-activedescendant");
  for (const b of suggestBox.querySelectorAll("[data-order]")) b.setAttribute("aria-pressed", String(b.dataset.order === suggestOrder()));
  fitSuggest();
}

function fitSuggest() {
  if (!suggest.open) return;
  const vv = window.visualViewport;
  let bottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
  const bar = $(".tabbar");
  if (bar && bar.getClientRects().length) bottom = Math.min(bottom, bar.getBoundingClientRect().top);
  const space = bottom - searchInput.getBoundingClientRect().bottom - 20;
  suggestBox.style.setProperty("--suggest-max", `${Math.max(180, Math.floor(space))}px`);
}

function setSuggestOpen(open) {
  if (open === suggest.open) return;
  suggest.open = open;
  suggestBox.hidden = !open;
  searchInput.setAttribute("aria-expanded", String(open));
  if (open) {
    freezeSuggestOrder();
    renderSuggest(true);
  } else {
    searchInput.removeAttribute("aria-activedescendant");
  }
}

function closeSuggest() {
  suggest.dismissed = true;
  setSuggestOpen(false);
}

function moveActive(step) {
  const options = [...optionList.querySelectorAll("[role=option]")];
  if (!options.length) return;
  options[suggest.active]?.setAttribute("aria-selected", "false");
  options[suggest.active]?.classList.remove("active");
  suggest.active = (suggest.active + step + options.length) % options.length;
  const el = options[suggest.active];
  el.setAttribute("aria-selected", "true");
  el.classList.add("active");
  el.scrollIntoView({ block: "nearest" });
  searchInput.setAttribute("aria-activedescendant", el.id);
}

async function pickItem(id) {
  const item = shop.catalog.find((i) => i.id === id);
  if (!item || suggest.busy.has(id)) return;
  suggest.busy.add(id);
  $(`#shop-opt-${id}`)?.classList.add("busy");
  try {
    const res = await api("/api/shopping/list", { method: "POST", body: { item_id: id } });
    toast(res.merged ? `${item.name} : quantité ajoutée` : `${item.name} ajouté à la liste`);
    await loadShopping();
    renderShopList();
    renderSuggest();
  } catch (err) {
    toast(err.message);
  } finally {
    suggest.busy.delete(id);
    $(`#shop-opt-${id}`)?.classList.remove("busy");
  }
}

searchInput.addEventListener("focus", () => {
  if (suggest.dismissed) return;
  setSuggestOpen(true);
  const top = $(".shop-add").getBoundingClientRect().top;
  if (top < 80 || top > innerHeight * 0.35) $(".shop-add").scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
});
searchInput.addEventListener("click", () => {
  suggest.dismissed = false;
  setSuggestOpen(true);
});
searchInput.addEventListener("input", () => {
  suggest.dismissed = false;
  setSuggestOpen(true);
  renderSuggest(true);
});
searchInput.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    suggest.dismissed = false;
    setSuggestOpen(true);
    moveActive(e.key === "ArrowDown" ? 1 : -1);
  } else if (e.key === "Enter") {
    e.preventDefault();
    (optionList.querySelector(".active") ?? optionList.querySelector("[data-pick]") ?? optionList.querySelector("[data-new]"))?.click();
  }
});
$(".shop-add").addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !suggest.open) return;
  e.preventDefault();
  closeSuggest();
  searchInput.focus();
});
$(".shop-add").addEventListener("focusout", (e) => {
  if (e.currentTarget.contains(e.relatedTarget)) return;
  suggest.dismissed = false;
  setSuggestOpen(false);
});
suggestBox.addEventListener("mousedown", (e) => e.preventDefault());
$("#shop-clear").addEventListener("mousedown", (e) => e.preventDefault());
$("#shop-clear").addEventListener("click", () => {
  searchInput.value = "";
  suggest.dismissed = false;
  searchInput.focus();
  setSuggestOpen(true);
  renderSuggest(true);
});
suggestBox.addEventListener("click", (e) => {
  const order = e.target.closest("[data-order]");
  if (order) {
    suggest.order = order.dataset.order;
    localStorageSet(ORDER_KEY, suggest.order);
    freezeSuggestOrder();
    return renderSuggest(true);
  }
  const pick = e.target.closest("[data-pick]");
  if (pick) return pickItem(Number(pick.dataset.pick));
  if (e.target.closest("[data-new]")) openShopAdd(searchInput.value.trim());
});
window.visualViewport?.addEventListener("resize", fitSuggest);
window.visualViewport?.addEventListener("scroll", fitSuggest);
window.addEventListener("resize", fitSuggest);
window.addEventListener("scroll", fitSuggest, { passive: true });

const shopForm = $("#shop-add-form");
let shopSection = null;
let shopBusy = false;
const sectionChips = (current) =>
  Object.entries(SHOP_SECTIONS)
    .map(([k, label]) => `<button type="button" class="chip ${k === current ? "active" : ""}" data-section="${k}" aria-pressed="${k === current}">${label}</button>`)
    .join("");

function renderSectionPick() {
  $("#shop-sections").innerHTML = sectionChips(shopSection);
}

function shopAddError(msg) {
  const el = $("#shop-add-error");
  el.textContent = msg;
  el.hidden = false;
  el.scrollIntoView({ block: "nearest" });
}

$("#shop-sections").addEventListener("click", (e) => {
  const b = e.target.closest("[data-section]");
  if (!b) return;
  shopSection = b.dataset.section;
  renderSectionPick();
});

function openShopAdd(name = "") {
  shopForm.reset();
  shopSection = null;
  $("#shop-add-error").hidden = true;
  shopForm.elements.name.value = name;
  renderSectionPick();
  $("#shop-add-dialog").showModal();
  (name ? $("#shop-add-dialog .pane-body") : shopForm.elements.name).focus();
}

shopForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (shopBusy) return;
  const f = shopForm.elements;
  if (!f.name.value.trim()) return shopAddError("Donne un nom à l'article.");
  if (!shopSection) return shopAddError("Choisis le type de produit.");
  shopBusy = true;
  $("#shop-add-save").disabled = true;
  try {
    const item = await api("/api/shopping/items", { method: "POST", body: { name: f.name.value, section: shopSection, default_qty: f.default_qty.value, unit: f.unit.value } });
    const res = await api("/api/shopping/list", { method: "POST", body: { item_id: item.id, qty: "", note: f.note.value } });
    $("#shop-add-dialog").close();
    searchInput.value = "";
    toast(res.merged ? `${item.name} : quantité ajoutée` : `${item.name} ajouté à la liste`);
    renderShopping();
  } catch (err) {
    shopAddError(err.message);
  } finally {
    shopBusy = false;
    $("#shop-add-save").disabled = false;
  }
});
$("#shop-add-cancel").addEventListener("click", () => $("#shop-add-dialog").close());

const shopEdit = { line: null, section: null, busy: false };
function openShopEdit(line) {
  shopEdit.line = line;
  shopEdit.section = line.section;
  const f = $("#shop-edit-form").elements;
  f.qty.value = fmtQty(line.qty);
  f.note.value = line.note ?? "";
  $("#shop-edit-unit").textContent = line.unit || "";
  $("#shop-edit-title").textContent = line.name;
  $("#shop-edit-error").hidden = true;
  $("#shop-edit-sections").innerHTML = sectionChips(shopEdit.section);
  $("#shop-edit-dialog").showModal();
  $("#shop-edit-dialog .pane-body").focus();
}
function shopEditError(msg) {
  $("#shop-edit-error").textContent = msg;
  $("#shop-edit-error").hidden = false;
  $("#shop-edit-error").scrollIntoView({ block: "nearest" });
}
async function shopEditRun(action) {
  if (shopEdit.busy) return;
  shopEdit.busy = true;
  $("#shop-edit-save").disabled = true;
  $("#shop-edit-remove").disabled = true;
  try {
    await action();
    $("#shop-edit-dialog").close();
    renderShopping();
  } catch (err) {
    shopEditError(err.message);
  } finally {
    shopEdit.busy = false;
    $("#shop-edit-save").disabled = false;
    $("#shop-edit-remove").disabled = false;
  }
}
$("#shop-edit-sections").addEventListener("click", (e) => {
  const b = e.target.closest("[data-section]");
  if (!b) return;
  shopEdit.section = b.dataset.section;
  $("#shop-edit-sections").innerHTML = sectionChips(shopEdit.section);
});
$("#shop-edit-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const { line, section } = shopEdit;
  const f = $("#shop-edit-form").elements;
  shopEditRun(async () => {
    const body = {};
    if (f.qty.value.trim() !== fmtQty(line.qty)) body.qty = f.qty.value;
    if (f.note.value.trim() !== (line.note ?? "")) body.note = f.note.value;
    if (Object.keys(body).length) await api(`/api/shopping/list/${line.id}`, { method: "PUT", body });
    if (section !== line.section) {
      await api(`/api/shopping/items/${line.item_id}`, { method: "PUT", body: { section } });
      const to = shop.sections.find((s) => s.key === section);
      toast(`${line.name} → ${to ? `${to.emoji} ${to.name}` : "?"}`);
    }
  });
});
$("#shop-edit-remove").addEventListener("click", () => {
  const { line } = shopEdit;
  shopEditRun(async () => {
    await api(`/api/shopping/list/${line.id}`, { method: "DELETE" });
    toast(`${line.name} retiré de la liste`);
  });
});
$("#shop-edit-cancel").addEventListener("click", () => $("#shop-edit-dialog").close());

$("#shop-list").addEventListener("click", async (e) => {
  const edit = e.target.closest("[data-edit-line]");
  if (edit) {
    const line = shop.list.find((l) => l.id === Number(edit.dataset.editLine));
    if (line) openShopEdit(line);
    return;
  }
  const b = e.target.closest("[data-unlist]");
  if (!b || b.disabled) return;
  b.disabled = true;
  await api(`/api/shopping/list/${b.dataset.unlist}`, { method: "DELETE" }).catch((err) => toast(err.message));
  renderShopping();
});

// --- buyer: route plans ---

function renderRoutePick() {
  const last = Number(localStorageGet(LAST_ROUTE_KEY));
  $("#route-list").innerHTML =
    shop.routes
      .map(
        (r) => `<div class="route-card ${r.id === last ? "last" : ""}">
          <button class="route-go" data-route="${r.id}">
            <strong>${esc(r.name)}</strong>${r.id === last ? ` <span class="badge">la dernière fois</span>` : ""}
            <span class="muted small">${r.sections.slice(0, 4).map((s) => SECTION_EMOJI[s]).join(" → ")} …</span>
          </button>
          <button class="btn small" data-edit-route="${r.id}" aria-label="Modifier le parcours">${icon("pencil")}</button>
        </div>`,
      )
      .join("") +
    `<div class="route-card"><button class="route-go" data-route="0"><strong>Sans parcours</strong><span class="muted small">Les rayons dans l'ordre habituel</span></button></div>`;
}

const localStorageGet = (k) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const localStorageSet = (k, v) => {
  try {
    localStorage.setItem(k, v);
  } catch {}
};

$("#go-shopping").addEventListener("click", async () => {
  await loadShopping();
  renderRoutePick();
  $("#route-pick").showModal();
});
$("#route-pick-close").addEventListener("click", () => $("#route-pick").close());
$("#route-list").addEventListener("click", (e) => {
  const edit = e.target.closest("[data-edit-route]");
  if (edit) return openRouteEditor(shop.routes.find((r) => r.id === Number(edit.dataset.editRoute)));
  const go = e.target.closest("[data-route]");
  if (!go) return;
  const id = Number(go.dataset.route);
  if (id) localStorageSet(LAST_ROUTE_KEY, id);
  $("#route-pick").close();
  openShopMode(shop.routes.find((r) => r.id === id) || null);
});
$("#route-new").addEventListener("click", () => openRouteEditor(null));

let editingRoute = null;
function openRouteEditor(route) {
  editingRoute = route;
  $("#route-editor-title").textContent = route ? route.name : "Nouveau parcours";
  $("#route-name").value = route?.name || "";
  $("#route-delete").hidden = !route;
  $("#route-error").hidden = true;
  const order = route ? route.sections : Object.keys(SHOP_SECTIONS);
  $("#route-order").innerHTML = order
    .map(
      (s) => `<li data-section="${s}">
        <span class="drag" aria-hidden="true">${icon("grip")}</span>
        <span class="route-section">${SHOP_SECTIONS[s]}</span>
        <button type="button" class="btn small" data-move="-1" aria-label="Monter">${icon("arrow-up")}</button>
        <button type="button" class="btn small" data-move="1" aria-label="Descendre">${icon("arrow-down")}</button>
      </li>`,
    )
    .join("");
  $("#route-editor").showModal();
}
$("#route-editor-close").addEventListener("click", () => $("#route-editor").close());

/** A list reordered with ↑/↓ buttons (data-move) or by dragging the ⠿ handle: pointer events, so it works with a finger too. */
function sortable(list) {
  list.addEventListener("click", (e) => {
    const b = e.target.closest("[data-move]");
    if (!b) return;
    const li = b.closest("li");
    if (b.dataset.move === "-1" && li.previousElementSibling) li.previousElementSibling.before(li);
    if (b.dataset.move === "1" && li.nextElementSibling) li.nextElementSibling.after(li);
  });
  let dragging = null;
  list.addEventListener("pointerdown", (e) => {
    const handle = e.target.closest(".drag");
    if (!handle) return;
    e.preventDefault();
    dragging = handle.closest("li");
    dragging.classList.add("dragging");
    try {
      handle.setPointerCapture(e.pointerId); // keeps the moves coming while the finger leaves the handle
    } catch {}
  });
  list.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const others = [...list.children].filter((li) => li !== dragging);
    const after = others.find((li) => e.clientY < li.getBoundingClientRect().top + li.offsetHeight / 2);
    if (after) after.before(dragging);
    else list.append(dragging);
  });
  const endDrag = () => {
    dragging?.classList.remove("dragging");
    dragging = null;
  };
  list.addEventListener("pointerup", endDrag);
  list.addEventListener("pointercancel", endDrag);
}
sortable($("#route-order"));

$("#route-save").addEventListener("click", async () => {
  const body = { name: $("#route-name").value, sections: [...$("#route-order").children].map((li) => li.dataset.section) };
  try {
    const res = await api(editingRoute ? `/api/shopping/routes/${editingRoute.id}` : "/api/shopping/routes", { method: editingRoute ? "PUT" : "POST", body });
    if (!editingRoute) localStorageSet(LAST_ROUTE_KEY, res.id);
    $("#route-editor").close();
    await loadShopping();
    renderRoutePick();
    toast("Parcours enregistré");
  } catch (err) {
    $("#route-error").textContent = err.message;
    $("#route-error").hidden = false;
  }
});
$("#route-delete").addEventListener("click", async () => {
  if (!confirm(`Supprimer le parcours « ${editingRoute.name} » ?`)) return;
  await api(`/api/shopping/routes/${editingRoute.id}`, { method: "DELETE" }).catch((err) => toast(err.message));
  $("#route-editor").close();
  await loadShopping();
  renderRoutePick();
});

// --- buyer or admin: the sections ---

const secOrder = $("#section-order");
sortable(secOrder);
const secRemoved = new Map(); // key → { emoji, name, count, moveTo }: removed sections that still have items
const itemsIn = (key) => shop.catalog.filter((i) => i.section === key).length;
const sectionRow = (s) => `<li data-key="${esc(s.key ?? "")}">
  <span class="drag" aria-hidden="true">${icon("grip")}</span>
  <input class="section-emoji" value="${esc(s.emoji)}" maxlength="16" placeholder="📦" aria-label="Emoji" />
  <input class="section-name" value="${esc(s.name)}" maxlength="40" placeholder="Nom du rayon" aria-label="Nom du rayon" />
  <button type="button" class="btn small" data-move="-1" aria-label="Monter">${icon("arrow-up")}</button>
  <button type="button" class="btn small" data-move="1" aria-label="Descendre">${icon("arrow-down")}</button>
  <button type="button" class="btn small" data-remove aria-label="Supprimer le rayon">${icon("close")}</button>
</li>`;
const rowValues = (li) => ({ key: li.dataset.key || null, emoji: li.querySelector(".section-emoji").value, name: li.querySelector(".section-name").value });

function openSectionsEditor() {
  secRemoved.clear();
  secOrder.innerHTML = shop.sections.map(sectionRow).join("");
  renderRemovedSections();
  $("#sections-error").hidden = true;
  $("#sections-editor").showModal();
}

/** The removed sections that had items, each asking where its items go (an existing section that stays). */
function renderRemovedSections() {
  const kept = [...secOrder.children].map(rowValues).filter((s) => s.key);
  const box = $("#section-removed");
  box.hidden = !secRemoved.size;
  box.innerHTML = `<h3>Rayons supprimés</h3><ul>${[...secRemoved]
    .map(([key, s]) => {
      if (!kept.some((k) => k.key === s.moveTo)) s.moveTo = kept.at(-1)?.key;
      return `<li data-key="${esc(key)}">
        <span><s>${esc(s.emoji)} ${esc(s.name)}</s> <span class="muted small">${s.count} article${s.count > 1 ? "s" : ""} vers</span></span>
        ${
          kept.length
            ? `<select aria-label="Déplacer les articles vers">${kept.map((k) => `<option value="${esc(k.key)}" ${k.key === s.moveTo ? "selected" : ""}>${esc(`${k.emoji} ${k.name}`)}</option>`).join("")}</select>`
            : `<span class="muted small">le dernier rayon</span>`
        }
        <button type="button" class="btn small" data-restore>Rétablir</button>
      </li>`;
    })
    .join("")}</ul>`;
}

$("#edit-sections").addEventListener("click", async () => {
  await loadShopping();
  openSectionsEditor();
});
$("#sections-editor-close").addEventListener("click", () => $("#sections-editor").close());
secOrder.addEventListener("click", (e) => {
  const li = e.target.closest("[data-remove]")?.closest("li");
  if (!li) return;
  const s = rowValues(li);
  const count = s.key ? itemsIn(s.key) : 0;
  if (count) secRemoved.set(s.key, { emoji: s.emoji, name: s.name, count });
  li.remove();
  renderRemovedSections();
});
secOrder.addEventListener("change", renderRemovedSections); // renamed: refresh the "move to" choices
$("#section-removed").addEventListener("change", (e) => {
  const li = e.target.closest("li[data-key]");
  if (li && e.target.matches("select")) secRemoved.get(li.dataset.key).moveTo = e.target.value;
});
$("#section-removed").addEventListener("click", (e) => {
  const li = e.target.closest("[data-restore]")?.closest("li");
  if (!li) return;
  const key = li.dataset.key;
  secOrder.insertAdjacentHTML("beforeend", sectionRow({ key, ...secRemoved.get(key) }));
  secRemoved.delete(key);
  renderRemovedSections();
});
$("#section-add").addEventListener("click", () => {
  secOrder.insertAdjacentHTML("beforeend", sectionRow({ key: null, emoji: "", name: "" }));
  secOrder.lastElementChild.querySelector(".section-name").focus();
});
$("#sections-save").addEventListener("click", async () => {
  const body = {
    sections: [...secOrder.children].map(rowValues),
    move: Object.fromEntries([...secRemoved].map(([k, s]) => [k, s.moveTo])),
  };
  try {
    await api("/api/shopping/sections", { method: "PUT", body });
    $("#sections-editor").close();
    toast("Rayons enregistrés");
    renderShopping();
  } catch (err) {
    $("#sections-error").textContent = err.message;
    $("#sections-error").hidden = false;
  }
});

// --- buyer: in the shop ---

function openShopMode(route) {
  shop.route = route;
  $("#shop-mode-route").innerHTML = `${icon("cart")} ${route ? esc(route.name) : "Sans parcours"}`;
  renderShopMode();
  $("#shop-mode").showModal();
  // Pick up what the family adds while the buyer is in the shop.
  clearInterval(shop.poll);
  shop.poll = setInterval(async () => {
    await loadShopping();
    renderShopMode();
  }, 15000);
}

/** Section after section in the route's order; ticked items sink to the bottom of their section. */
function renderShopMode() {
  const order = shop.route ? shop.route.sections : Object.keys(SHOP_SECTIONS);
  const done = shop.list.filter((l) => l.checked_at).length;
  $("#shop-mode-progress").textContent = shop.list.length ? `${done} / ${shop.list.length} dans le caddie` : "Rien à acheter";
  $("#shop-mode-body").innerHTML = order
    .map((s) => {
      const items = shop.list.filter((l) => l.section === s).sort((a, b) => !!a.checked_at - !!b.checked_at);
      if (!items.length) return "";
      const left = items.filter((l) => !l.checked_at).length;
      return `<section class="shop-stop ${left ? "" : "done"}">
        <h3 class="shop-section">${SHOP_SECTIONS[s]} <span class="muted">${left ? `${left} à prendre` : icon("tick")}</span></h3>
        <ul class="cart">${items
          .map(
            (l) => `<li><button class="${l.checked_at ? "on" : ""}" data-cart="${l.id}" aria-pressed="${!!l.checked_at}">
              <span class="tick" aria-hidden="true">${l.checked_at ? icon("tick") : ""}</span>
              <span class="shop-name">${esc(l.name)}${l.note ? `<span class="muted small"> · ${esc(l.note)}</span>` : ""}</span>
              <span class="shop-qty">${esc(qtyLabel(l.qty, l.unit))}</span>
            </button></li>`,
          )
          .join("")}</ul>
      </section>`;
    })
    .join("");
}

$("#shop-mode-body").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-cart]");
  if (!b) return;
  const line = shop.list.find((l) => l.id === Number(b.dataset.cart));
  const checked = !line.checked_at;
  line.checked_at = checked ? new Date().toISOString() : null; // right away, the server follows
  renderShopMode();
  try {
    await api(`/api/shopping/list/${line.id}`, { method: "PUT", body: { checked } });
  } catch (err) {
    toast(err.message);
    await loadShopping();
    renderShopMode();
  }
});

const closeShopMode = () => {
  clearInterval(shop.poll);
  $("#shop-mode").close();
  renderShopping();
};
$("#shop-mode-close").addEventListener("click", closeShopMode);
$("#shop-finish").addEventListener("click", async () => {
  const n = shop.list.filter((l) => l.checked_at).length;
  const left = shop.list.length - n;
  if (!confirm(`Terminer les courses ? ${n} article${n > 1 ? "s" : ""} quitte${n > 1 ? "nt" : ""} la liste${left ? `, ${left} reste${left > 1 ? "nt" : ""} pour la prochaine fois` : ""}.`)) return;
  try {
    await api("/api/shopping/finish", { method: "POST" });
    toast("Courses terminées 🎉");
    closeShopMode();
  } catch (err) {
    toast(err.message);
  }
});

// --- roles (admin) ---

function renderRoles() {
  $("#roles-card").hidden = !state.me.is_admin;
  if (!state.me.is_admin) return;
  $("#roles").innerHTML = state.users
    .map(
      (u) => `<li>${avatar(u)}<span>${esc(u.name)}</span>
        <label class="check"><input type="checkbox" data-buyer="${u.id}" ${u.is_buyer ? "checked" : ""} /> ${icon("cart")} Acheteur</label></li>`,
    )
    .join("");
}
$("#roles").addEventListener("change", async (e) => {
  const id = Number(e.target.dataset.buyer);
  if (!id) return;
  try {
    const user = await api(`/api/users/${id}/roles`, { method: "PUT", body: { is_buyer: e.target.checked } });
    state.users = state.users.map((u) => (u.id === id ? { ...u, is_buyer: user.is_buyer } : u));
    if (id === state.me.id) state.me = { ...state.me, is_buyer: user.is_buyer };
  } catch (err) {
    toast(err.message);
    e.target.checked = !e.target.checked;
  }
});

// --- me --------------------------------------------------------------------

function renderMe() {
  $("#me-chip").innerHTML = `${avatar(state.me)}${esc(state.me.name)}`;
  $("#my-avatar").innerHTML = avatar(state.me, "big");
  renderRoles();
  $("#swatches").innerHTML = COLORS.map(
    (c) => `<button class="swatch ${c === state.me.color ? "active" : ""}" data-color="${c}" style="background:${c}" aria-label="${c}"></button>`,
  ).join("");
  $("#ics-url").value = state.icsUrl;
  $("#webcal-link").href = $("#webcal-link-android").href = state.icsUrl.replace(/^https?:/, "webcal:");
}

$("#swatches").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-color]");
  if (!b) return;
  try {
    const { user } = await api("/api/me", { method: "PUT", body: { color: b.dataset.color } });
    state.me = user;
    state.users = state.users.map((u) => (u.id === user.id ? { ...u, color: user.color } : u));
    renderMe();
    state.calendar.refetchEvents();
  } catch (err) {
    toast(err.message);
  }
});

// 🎲: draw a new face; the previous ones stay reachable for this visit.
const avatarHistory = [];
async function setAvatar(seed) {
  const { user } = await api("/api/me", { method: "PUT", body: { avatar: seed } });
  state.me = user;
  state.users = state.users.map((u) => (u.id === user.id ? { ...u, avatar: user.avatar } : u));
  renderMe();
  $("#my-avatar .avatar").classList.add("pop");
  $("#avatar-back").disabled = !avatarHistory.length;
}
$("#avatar-roll").addEventListener("click", async () => {
  const seed = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(9)))).replace(/\+/g, "-").replace(/\//g, "_");
  avatarHistory.push(state.me.avatar);
  await setAvatar(seed).catch((err) => toast(err.message));
});
$("#avatar-back").addEventListener("click", async () => {
  if (avatarHistory.length) await setAvatar(avatarHistory.pop()).catch((err) => toast(err.message));
});

$("#copy-ics").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(state.icsUrl);
    toast("Adresse copiée !");
  } catch {
    $("#ics-url").select();
  }
});

// --- push notifications ---------------------------------------------------

const PUSH_KINDS = {
  events: "Quand quelqu'un ajoute un événement",
  daily: "Le programme du jour, à 9h",
  birthdays: "Les anniversaires, une semaine avant",
  ideas: "Les nouvelles idées, et qui en est pour les tiennes",
  wishlists: "Les nouvelles envies dans les listes",
  files: "Les nouvelles photos et fichiers dans les dossiers",
  recipes: "Quand une recette que tu as envoyée est prête",
};
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && "ontouchend" in document);
const IS_STANDALONE = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

async function currentPushSubscription() {
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

/** `resync` re-sends this device's subscription, in case the server lost it or the device changed hands. */
async function renderPush(resync = false) {
  const status = $("#push-status");
  const actions = $("#push-actions");
  const prefs = $("#push-prefs");
  prefs.hidden = true;
  actions.innerHTML = "";
  if (!pushSupported()) {
    status.textContent =
      IS_IOS && !IS_STANDALONE
        ? "Sur iPhone, installe d'abord Familly sur l'écran d'accueil (voir « Installer l'application » plus bas), puis ouvre-la depuis son icône pour activer les notifications."
        : "Ce navigateur ne permet pas les notifications.";
    return;
  }
  if (Notification.permission === "denied") {
    status.textContent = "Les notifications sont bloquées pour Familly. Autorise-les dans les réglages du navigateur ou du téléphone, puis reviens ici.";
    return;
  }
  const sub = await currentPushSubscription().catch(() => null);
  if (!sub) {
    status.textContent = "Reçois un petit mot quand la famille ajoute un événement, une idée ou des envies, et le programme du jour.";
    actions.innerHTML = `<button class="btn primary" id="push-on">${icon("bell")} Activer sur cet appareil</button>`;
    return;
  }
  if (resync) api("/api/push/subscribe", { method: "POST", body: sub.toJSON() }).catch(() => {});
  status.innerHTML = `<strong>Activées sur cet appareil ${icon("tick")}</strong> Choisis ce que tu veux recevoir :`;
  actions.innerHTML = `<button class="btn small" id="push-test">Envoyer un test</button>
                       <button class="btn small danger" id="push-off">Désactiver ici</button>`;
  prefs.innerHTML = Object.entries(PUSH_KINDS)
    .map(([k, label]) => `<label class="check"><input type="checkbox" data-kind="${k}" ${state.notify?.[k] !== false ? "checked" : ""} /> ${label}</label>`)
    .join("");
  prefs.hidden = false;
}

function base64UrlToBytes(s) {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

$("#push-actions").addEventListener("click", async (e) => {
  const id = e.target.closest("button")?.id;
  try {
    if (id === "push-on") {
      if ((await Notification.requestPermission()) !== "granted") return renderPush();
      const { publicKey } = await api("/api/push/key");
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(publicKey) });
      await api("/api/push/subscribe", { method: "POST", body: sub.toJSON() });
      toast("Notifications activées 🔔");
    } else if (id === "push-off") {
      const sub = await currentPushSubscription();
      if (sub) {
        await api("/api/push/subscribe", { method: "DELETE", body: { endpoint: sub.endpoint } });
        await sub.unsubscribe();
      }
      toast("Notifications désactivées sur cet appareil");
    } else if (id === "push-test") {
      await api("/api/push/test", { method: "POST" });
      return toast("C'est parti, regarde tes notifications !");
    } else return;
  } catch (err) {
    toast(id === "push-on" ? "Les notifications n'ont pas pu être activées sur cet appareil." : err.message);
  }
  renderPush();
});

$("#push-prefs").addEventListener("change", async (e) => {
  const kind = e.target.dataset.kind;
  if (!kind) return;
  try {
    const { notify } = await api("/api/me", { method: "PUT", body: { notify: { [kind]: e.target.checked } } });
    state.notify = notify;
  } catch (err) {
    toast(err.message);
    e.target.checked = !e.target.checked;
  }
});

// --- Google account -------------------------------------------------------

function renderGoogle() {
  $("#google-card").hidden = !state.googleEnabled;
  const email = state.me.email;
  const isGmail = /@(gmail|googlemail)\.com$/i.test(email);
  let status;
  let actions;
  if (state.googleEmail) {
    status = `Associé à <strong>${esc(state.googleEmail)}</strong> : « Continuer avec Google » te connecte directement.`;
    actions = `<form class="inline" method="post" action="/auth/google"><button class="btn small" type="submit">Changer de compte</button></form>
               <button class="btn small danger" id="google-unlink">Dissocier</button>`;
  } else if (isGmail) {
    status = `Tu peux déjà te connecter avec « Continuer avec Google » et <strong>${esc(email)}</strong>.`;
    actions = `<form class="inline" method="post" action="/auth/google"><button class="btn small" type="submit">Utiliser un autre compte Google</button></form>`;
  } else {
    status = "Associe ton compte Google pour te connecter en un clic, sur n'importe quel appareil, sans avoir besoin de ton lien.";
    actions = `<form class="inline" method="post" action="/auth/google"><button class="btn primary" type="submit">Associer mon compte Google</button></form>`;
  }
  $("#google-status").innerHTML = status;
  $("#google-actions").innerHTML = actions;
}

$("#google-actions").addEventListener("click", async (e) => {
  if (!e.target.closest("#google-unlink")) return;
  if (!confirm("Dissocier ton compte Google ? Tu pourras toujours te connecter avec ton lien.")) return;
  try {
    await api("/api/me/google", { method: "DELETE" });
    state.googleEmail = null;
    renderGoogle();
    toast("Compte Google dissocié");
  } catch (err) {
    toast(err.message);
  }
});

// A lost phone or a shared QR code: a new link, and every other device signed out.
$("#rotate-login").addEventListener("click", async () => {
  if (!confirm("Créer un nouveau lien de connexion ? L'ancien lien et l'ancien QR code ne marcheront plus, et tes autres appareils seront déconnectés.")) return;
  try {
    await api("/api/me/rotate-login", { method: "POST" });
    $(".qr-wrap").innerHTML = `<button class="btn" id="show-qr">Afficher le QR code</button>`;
    toast("Nouveau lien créé, autres appareils déconnectés");
  } catch (err) {
    toast(err.message);
  }
});

// The QR code logs whoever scans it in as this member, so it is only shown on request.
$(".qr-wrap").addEventListener("click", (e) => {
  if (!e.target.closest("#show-qr")) return;
  $(".qr-wrap").innerHTML = `<img class="qr" src="/api/me/qr.svg?v=${Date.now()}" alt="QR code de connexion" width="220" height="220" />`;
});

function renderPasswordForm() {
  const current = $("#password-form").elements.current_password;
  current.hidden = !state.hasPassword;
  current.required = !!state.hasPassword;
}

$("#password-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    await api("/api/me", {
      method: "PUT",
      body: { password: f.password.value, ...(state.hasPassword ? { current_password: f.current_password.value } : {}) },
    });
    e.target.reset();
    state.hasPassword = true;
    renderPasswordForm();
    toast("Mot de passe changé : tes autres appareils sont déconnectés");
  } catch (err) {
    toast(err.message);
  }
});

$("#logout").addEventListener("click", async () => {
  if (!confirm("Se déconnecter ?")) return;
  await api("/api/logout", { method: "POST" }).catch(() => {});
  location.reload();
});

// --- PWA -------------------------------------------------------------------

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

// Already running as an installed app: nothing to explain.
if (window.matchMedia("(display-mode: standalone)").matches || navigator.standalone) $("#install-card").hidden = true;

// Chrome / Edge / Android offer a one-tap install; iPhone only has the Share menu.
let installPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installPrompt = e;
  $("#install-btn").hidden = false;
});
$("#install-btn").addEventListener("click", async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  const { outcome } = await installPrompt.userChoice;
  if (outcome === "accepted") $("#install-card").hidden = true;
  installPrompt = null;
});
window.addEventListener("appinstalled", () => ($("#install-card").hidden = true));

boot();
