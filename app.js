"use strict";

/* =========================================================
   HTTP Monitor dashboard
   Sections:
   1. Helpers            5. URL list (GET /urls)
   2. API layer (fetch)  6. Add / edit URL (POST, PATCH)
   3. Validation         7. Statistics and alerts
   4. Authentication     8. Startup
   ========================================================= */

/* ---------- 1. Helpers ---------- */

// Short alias for getElementById
const $ = (id) => document.getElementById(id);

// Create an element with a class and text.
// We always use textContent (never innerHTML) so server data cannot inject HTML (XSS).
function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

// Show a message box. type is "error", "success" or "info"
function showMessage(box, text, type = "error") {
  box.textContent = text;
  box.classList.remove("error", "success", "info");
  box.classList.add(type);
  box.hidden = false;
}

function hideMessage(box) {
  box.hidden = true;
}

// Replace the content of a container with a spinner
function showLoading(container) {
  container.replaceChildren(el("p", "loading", "Loading..."));
}

// Disable the button while a request is running (prevents double submit)
async function withBusyButton(button, task) {
  const originalText = button.textContent;
  button.disabled = true;
  button.textContent = "Please wait...";
  try {
    await task();
  } finally {
    button.disabled = false;
    button.textContent = originalText;
  }
}

// Format an ISO date-time in UTC: 2026-12-05T12:02:30Z -> 2026-12-05 12:02:30 UTC
function formatUtc(isoString) {
  return new Date(isoString).toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

/* ---------- 2. API layer ---------- */

// Error type that keeps the HTTP status and the server's error code.
// status 0 means the request never got a response (network error).
class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const getToken = () => localStorage.getItem(CONFIG.TOKEN_KEY);

// Every request to the server goes through this function.
// auth: true  -> send the Bearer token and log out on 401
async function api(path, { method = "GET", body, auth = true } = {}) {
  const headers = { Accept: "application/json" };
  const token = getToken();

  if (auth) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let response;
  try {
    response = await fetch(CONFIG.BASE_URL + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    // fetch rejects only when there is no response (server down, CORS, offline)
    throw new ApiError(0, "network_error", "Network error");
  }

  // The body may be empty or not JSON, so parsing must not crash the app
  const data = await response.json().catch(() => null);

  // The user logged out (or in again) while we were waiting: ignore this answer
  if (auth && token !== getToken()) {
    throw new ApiError(-1, "stale", "Stale response");
  }

  if (!response.ok) {
    if (response.status === 401 && auth) {
      logout("Your session is invalid or has expired. Please sign in again.");
    }
    throw new ApiError(response.status, data?.code, data?.message);
  }

  // A successful answer without a JSON body breaks the contract
  if (data === null) {
    throw new ApiError(response.status, "bad_response", "Invalid response");
  }
  return data;
}

// Turn an ApiError into a readable message for the user.
// custom lets a caller override the text for a specific status.
function errorText(error, custom = {}) {
  if (!(error instanceof ApiError)) {
    console.error(error);
    return "An unexpected error happened in the app.";
  }
  if (custom[error.status]) return custom[error.status];

  const messages = {
    0: `Network error: could not reach the server (${CONFIG.BASE_URL}).`,
    400: "Invalid request (400). Check the values you entered.",
    401: "Authentication failed (401).",
    404: "URL not found (404).",
    409: "Conflict with existing data (409).",
    415: "The server only accepts application/json (415).",
    422: "The server rejected the data (422).",
    500: "Internal server error (500). Try again later.",
  };
  const text = messages[error.status] || `Server error (${error.status}).`;

  // Also show the server's own message when it sent one
  return error.status > 0 && error.message ? `${text} Server message: ${error.message}` : text;
}

/* ---------- 3. Validation (same limits as http-monitor.yaml) ---------- */

// Each validator returns an error message, or "" when the value is valid

function validateCredentials(username, password) {
  if (!/^[a-zA-Z0-9_]{3,32}$/.test(username)) {
    return "Username must be 3-32 characters: English letters, digits and _ only.";
  }
  // Array.from counts real characters (an emoji counts as one)
  const length = Array.from(password).length;
  if (length < 8 || length > 64) return "Password must be 8-64 characters.";
  return "";
}

function validateUrl(url) {
  if (!/^https?:\/\//.test(url)) return "The URL must start with http:// or https://.";
  if (url.length > 2048) return "The URL must not be longer than 2048 characters.";
  try {
    new URL(url); // throws if the address is not well formed
  } catch {
    return "The URL format is not valid.";
  }
  return "";
}

// value is the raw string of an input; an empty string is not accepted as 0
function isIntegerInRange(value, min, max) {
  const number = Number(value);
  return value.trim() !== "" && Number.isInteger(number) && number >= min && number <= max;
}

function validateSettings(interval, threshold) {
  if (!isIntegerInRange(interval, 30, 300)) return "Interval must be a whole number from 30 to 300.";
  if (!isIntegerInRange(threshold, 0, 100)) return "Failure threshold must be a whole number from 0 to 100.";
  return "";
}

/* ---------- 4. Authentication ---------- */

function showAuthView(message = "") {
  $("dashboard-view").hidden = true;
  $("logout-btn").hidden = true;
  $("auth-view").hidden = false;

  if (message) showMessage($("auth-message"), message, "info");
  else hideMessage($("auth-message"));
}

function showDashboard() {
  $("auth-view").hidden = true;
  $("dashboard-view").hidden = false;
  $("logout-btn").hidden = false;
  loadUrls();
}

// Remove the token and every piece of the previous user's data from the page
function logout(message = "") {
  localStorage.removeItem(CONFIG.TOKEN_KEY);

  $("urls-list").replaceChildren();
  $("url-select").replaceChildren();
  $("stats-result").replaceChildren(el("p", "empty", "Select a URL and a date."));
  $("alerts-result").replaceChildren(el("p", "empty", "Select a URL."));
  ["urls-message", "add-message", "register-message"].forEach((id) => hideMessage($(id)));
  $("add-form").reset();
  $("login-form").reset();

  showAuthView(message);
}

// POST /users
async function handleRegister(event) {
  event.preventDefault(); // stop the browser from reloading the page
  const form = event.target;
  const message = $("register-message");
  const username = form.elements.username.value;
  const password = form.elements.password.value;

  const problem = validateCredentials(username, password);
  if (problem) return showMessage(message, problem);
  hideMessage(message);

  await withBusyButton(form.querySelector("button"), async () => {
    try {
      const user = await api("/users", { method: "POST", auth: false, body: { username, password } });
      showMessage(message, `Account "${user.username}" created (id ${user.id}). You can sign in now.`, "success");
      form.reset();
    } catch (error) {
      showMessage(message, errorText(error, { 409: "This username is already taken (409)." }));
    }
  });
}

// POST /login
async function handleLogin(event) {
  event.preventDefault();
  const form = event.target;
  const message = $("auth-message");
  const username = form.elements.username.value;
  const password = form.elements.password.value;

  const problem = validateCredentials(username, password);
  if (problem) return showMessage(message, problem);
  hideMessage(message);

  await withBusyButton(form.querySelector("button"), async () => {
    try {
      const data = await api("/login", { method: "POST", auth: false, body: { username, password } });
      localStorage.setItem(CONFIG.TOKEN_KEY, data.access_token);
      form.reset();
      showDashboard();
    } catch (error) {
      showMessage(message, errorText(error, { 401: "Wrong username or password (401)." }));
    }
  });
}

/* ---------- 5. URL list: GET /urls ---------- */

const STATUS_LABELS = {
  pending: "Pending",
  up: "Up",
  down: "Down",
};

async function loadUrls() {
  const list = $("urls-list");
  hideMessage($("urls-message"));
  showLoading(list);
  ["total", "up", "down", "pending"].forEach((name) => ($(`count-${name}`).textContent = "-"));

  await withBusyButton($("refresh-btn"), async () => {
    try {
      const urls = await api("/urls");
      renderSummary(urls);
      renderUrls(urls);
      fillUrlSelect(urls);
    } catch (error) {
      list.replaceChildren();
      if (error.status !== -1) showMessage($("urls-message"), errorText(error));
    }
  });
}

// Count the URLs by status for the diamonds at the top
function renderSummary(urls) {
  $("count-total").textContent = urls.length;
  ["up", "down", "pending"].forEach((status) => {
    $(`count-${status}`).textContent = urls.filter((item) => item.status === status).length;
  });
}

function renderUrls(urls) {
  const list = $("urls-list");
  if (urls.length === 0) {
    list.replaceChildren(el("p", "empty", "No URLs yet."));
    return;
  }
  list.replaceChildren(...urls.map(createUrlCard));
}

// Build the card of one URL object
function createUrlCard(item) {
  const card = el("article", `url-card ${item.status}`);

  const link = el("a", "url-link", item.url);
  link.dir = "ltr";
  // Only real web addresses become clickable (never "javascript:" links)
  if (/^https?:\/\//.test(item.url)) {
    link.href = item.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }

  const badge = el("span", `badge ${item.status}`, STATUS_LABELS[item.status] || item.status);

  // null means the server has not checked this URL yet
  const rows = [
    ["Interval", `${item.interval_seconds} seconds`],
    ["Failure threshold", item.failure_threshold],
    ["Last checked", item.last_checked_at === null ? "Not checked yet" : formatUtc(item.last_checked_at)],
    ["Last status code", item.last_status_code ?? (item.last_checked_at === null ? "Not checked yet" : "No response")],
    ["Consecutive failures", item.consecutive_failures],
  ];
  const details = el("dl");
  rows.forEach(([label, value]) => details.append(el("dt", "", label), el("dd", "", value)));

  const actions = el("div", "card-actions");
  const showButton = el("button", "btn btn-light", "Statistics & alerts");
  showButton.type = "button";
  showButton.addEventListener("click", () => {
    $("url-select").value = item.id;
    loadDetails();
    $("stats-form").scrollIntoView({ behavior: "smooth" });
  });
  actions.append(showButton);

  card.append(link, badge, details, createEditForm(item), actions);
  return card;
}

// Keep the dropdown in sync with the list, preserving the current choice
function fillUrlSelect(urls) {
  const select = $("url-select");
  const previous = select.value;
  select.replaceChildren(...urls.map((item) => new Option(`#${item.id} ${item.url}`, item.id)));
  if (urls.some((item) => String(item.id) === previous)) select.value = previous;
}

/* ---------- 6. Add and edit URLs ---------- */

// POST /urls
async function handleAddUrl(event) {
  event.preventDefault();
  const form = event.target;
  const message = $("add-message");
  const url = form.elements.url.value.trim();
  const interval = form.elements.interval_seconds.value;
  const threshold = form.elements.failure_threshold.value;

  const problem = validateUrl(url) || validateSettings(interval, threshold);
  if (problem) return showMessage(message, problem);
  hideMessage(message);

  await withBusyButton(form.querySelector("button"), async () => {
    try {
      const created = await api("/urls", {
        method: "POST",
        body: { url, interval_seconds: Number(interval), failure_threshold: Number(threshold) },
      });
      showMessage(
        message,
        `Added: ${created.url} (id ${created.id}, status ${created.status}, ` +
          `interval ${created.interval_seconds} s, threshold ${created.failure_threshold})`,
        "success"
      );
      form.reset();
      await loadUrls();
    } catch (error) {
      if (error.status === -1) return;
      const quota = error.code === "url_limit_reached";
      showMessage(message, errorText(error, quota ? { 409: "You reached the limit of 20 URLs (url_limit_reached)." } : {}));
    }
  });
}

// Small form inside each card. There is no URL field: the address cannot change.
function createEditForm(item) {
  const form = el("form", "edit-form inline-form");
  form.noValidate = true;

  const createInput = (labelText, name, value) => {
    const label = el("label", "", labelText);
    const input = el("input");
    input.type = "number";
    input.name = name;
    input.value = value;
    input.dir = "ltr";
    label.append(input);
    return label;
  };

  const button = el("button", "btn", "Save");
  button.type = "submit";
  const message = el("div", "message grow");
  message.hidden = true;

  form.append(
    createInput("Interval (s)", "interval_seconds", item.interval_seconds),
    createInput("Threshold", "failure_threshold", item.failure_threshold),
    button,
    message
  );
  form.addEventListener("submit", (event) => handleEdit(event, item, message));
  return form;
}

// PATCH /urls/{id}
async function handleEdit(event, item, message) {
  event.preventDefault();
  const form = event.target;
  const interval = form.elements.interval_seconds.value;
  const threshold = form.elements.failure_threshold.value;

  const problem = validateSettings(interval, threshold);
  if (problem) return showMessage(message, problem);

  // Send only the fields that changed (the contract requires at least one)
  const changes = {};
  if (Number(interval) !== item.interval_seconds) changes.interval_seconds = Number(interval);
  if (Number(threshold) !== item.failure_threshold) changes.failure_threshold = Number(threshold);
  if (Object.keys(changes).length === 0) return showMessage(message, "Nothing was changed.", "info");
  hideMessage(message);

  await withBusyButton(form.querySelector("button"), async () => {
    try {
      const updated = await api(`/urls/${item.id}`, { method: "PATCH", body: changes });
      // Redraw only this card with the server's answer, then show the result on it
      const newCard = createUrlCard(updated);
      form.closest(".url-card").replaceWith(newCard);
      showMessage(
        newCard.querySelector(".message"),
        `Saved: interval ${updated.interval_seconds} s, threshold ${updated.failure_threshold}`,
        "success"
      );
    } catch (error) {
      if (error.status !== -1) showMessage(message, errorText(error));
    }
  });
}

/* ---------- 7. Statistics and alerts ---------- */

// Load both panels for the selected URL and date
function loadDetails() {
  const id = $("url-select").value;
  const date = $("stats-form").elements.date.value; // always YYYY-MM-DD

  if (!id) {
    $("stats-result").replaceChildren(el("p", "message error", "Add and select a URL first."));
    return;
  }

  loadAlerts(id);

  if (!date) {
    $("stats-result").replaceChildren(el("p", "message error", "Choose a valid date."));
    return;
  }
  loadStatistics(id, date);
}

// Counters used to ignore an old answer that arrives after a newer request
let statsRequest = 0;
let alertsRequest = 0;

// GET /urls/{id}/statistics?date=YYYY-MM-DD
async function loadStatistics(id, date) {
  const container = $("stats-result");
  const requestNumber = ++statsRequest;
  showLoading(container);

  try {
    const query = new URLSearchParams({ date });
    const stats = await api(`/urls/${id}/statistics?${query}`);
    if (requestNumber === statsRequest) renderStatistics(stats);
  } catch (error) {
    if (requestNumber === statsRequest && error.status !== -1) {
      container.replaceChildren(el("p", "message error", errorText(error)));
    }
  }
}

function renderStatistics(stats) {
  const container = $("stats-result");
  // Show the date that the server answered for
  const summary = el("p", "", `Date: ${stats.date} | Total checks: ${stats.total_checks}`);

  if (stats.total_checks === 0) {
    container.replaceChildren(summary, el("div", "no-data", "No checks were recorded on this day."));
    return;
  }

  // Bar width is the share of the total number of checks
  const createBar = (label, value, type) => {
    const percent = (value / stats.total_checks) * 100;
    const row = el("div", "bar-row");
    const track = el("div", "bar-track");
    const bar = el("div", `bar ${type}`);
    bar.style.width = `${percent}%`;
    track.title = `${percent.toFixed(1)}%`;
    track.append(bar);
    row.append(el("span", "", label), track, el("strong", "", value));
    return row;
  };

  container.replaceChildren(
    summary,
    createBar("Successful", stats.successful_checks, "success"),
    createBar("Failed", stats.failed_checks, "failure")
  );
}

// GET /urls/{id}/alerts
async function loadAlerts(id) {
  const container = $("alerts-result");
  const requestNumber = ++alertsRequest;
  showLoading(container);

  try {
    const alerts = await api(`/urls/${id}/alerts`);
    if (requestNumber === alertsRequest) renderAlerts(alerts);
  } catch (error) {
    if (requestNumber === alertsRequest && error.status !== -1) {
      container.replaceChildren(el("p", "message error", errorText(error)));
    }
  }
}

function renderAlerts(alerts) {
  const container = $("alerts-result");
  if (alerts.length === 0) {
    container.replaceChildren(el("p", "empty", "There are no alerts for this URL."));
    return;
  }

  const list = el("ul", "alert-list");
  alerts.forEach((alert) => {
    const item = el("li");
    item.append(
      el("strong", "", `Created: ${formatUtc(alert.created_at)}`),
      el("div", "", `Failures: ${alert.failure_count}`),
      el("div", "", `Threshold at alert time: ${alert.failure_threshold}`)
    );
    list.append(item);
  });
  container.replaceChildren(list);
}

/* ---------- 8. Startup ---------- */

$("register-form").addEventListener("submit", handleRegister);
$("login-form").addEventListener("submit", handleLogin);
$("logout-btn").addEventListener("click", () => logout("You have logged out."));
$("refresh-btn").addEventListener("click", loadUrls);
$("add-form").addEventListener("submit", handleAddUrl);
$("stats-form").addEventListener("submit", (event) => {
  event.preventDefault();
  loadDetails();
});

// Default date: today in UTC
$("stats-form").elements.date.value = new Date().toISOString().slice(0, 10);

// Keep the user logged in after a page reload
if (getToken()) showDashboard();
else showAuthView();
