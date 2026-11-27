// Sends each sensor reading to the BahAlert website (Firebase Realtime Database), so the prototype
// shows up live on the map, its sensor page (chart) and the alert log.
//
//   import { sendToWebsite } from "./bahalert-website.js";
//   sendToWebsite({ distanceCm: state.distanceCm, level: state.level });
//
// Never throws and never slows the reply to the ESP32. Settings come from .env (never commit it):
//   BAHALERT_API_KEY, BAHALERT_DATABASE_URL, BAHALERT_EMAIL, BAHALERT_PASSWORD, BAHALERT_DEVICE_ID (default bah-001)
// Missing settings = website link off; the server and alarm work as before.
//
// Writes (BahAlert docs/data-contract.md):
//   devices/{id}/live   every reading           { levelCm, distanceCm, status, ts }
//   readings/{id}       at most every 5 s       { levelCm, distanceCm, ts }
//   alerts/{id}         when the colour changes { from, to, levelCm, ack, ts }
// Levels -> website colours: NORMAL green, LOW yellow, MEDIUM/HIGH red.

const STATUS = { NORMAL: "green", LOW: "yellow", MEDIUM: "red", HIGH: "red", CRITICAL: "red" };
const READING_EVERY_MS = 5000;
const CONFIG_EVERY_MS = 60_000;
const TOKEN_LIFETIME_MS = 50 * 60 * 1000; // Firebase sign-in lasts 60 min; renew early
const SERVER_TIME = { ".sv": "timestamp" };

// Settings are read on the first reading, not at import: server.js loads .env after its imports run
let API_KEY, DB, EMAIL, PASSWORD, DEVICE, AUTH_URL, enabled;
function loadSettings() {
  if (enabled !== undefined) return enabled;
  const env = process.env;
  API_KEY = env.BAHALERT_API_KEY;
  DB = String(env.BAHALERT_DATABASE_URL || "").replace(/\/$/, "");
  EMAIL = env.BAHALERT_EMAIL;
  PASSWORD = env.BAHALERT_PASSWORD;
  DEVICE = env.BAHALERT_DEVICE_ID || "bah-001";
  // Only for testing against the Firebase emulator: http://127.0.0.1:9099/identitytoolkit.googleapis.com
  AUTH_URL = env.BAHALERT_AUTH_URL || "https://identitytoolkit.googleapis.com";
  enabled = Boolean(API_KEY && DB && EMAIL && PASSWORD);
  console.log(
    enabled
      ? `[WEBSITE] link on: sending readings as ${DEVICE}`
      : "[WEBSITE] link off: set BAHALERT_API_KEY, BAHALERT_DATABASE_URL, BAHALERT_EMAIL and BAHALERT_PASSWORD in .env",
  );
  return enabled;
}

let token = null;
let tokenAt = 0;
let sensorHeightCm = 50;
let configAt = 0;
let lastStatus; // read from the website first, so a restart isn't a false "change"
let lastReadingAt = 0;
let queue = Promise.resolve();
let lastError = "";

const round1 = (v) => Math.round(v * 10) / 10;

// <db>/<path>.json?auth=..., keeping ?ns=... for the emulator
function dbUrl(path, auth) {
  const [base, query] = DB.split("?");
  const params = new URLSearchParams(query || "");
  if (auth) params.set("auth", auth);
  const qs = params.toString();
  return `${base}/${path}.json${qs ? `?${qs}` : ""}`;
}

async function signIn() {
  const res = await fetch(`${AUTH_URL}/v1/accounts:signInWithPassword?key=${API_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD, returnSecureToken: true }),
    signal: AbortSignal.timeout(10_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!json.idToken) throw new Error(`sign-in failed: ${json.error?.message ?? res.status}`);
  token = json.idToken;
  tokenAt = Date.now();
}

async function request(method, path, body, retried = false) {
  if (!token || Date.now() - tokenAt > TOKEN_LIFETIME_MS) await signIn();
  const res = await fetch(dbUrl(path, token), {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 401 && !retried) {
    token = null; // expired: sign in again once
    return request(method, path, body, true);
  }
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${(await res.text()).slice(0, 120)}`);
}

async function getPublic(path) {
  const res = await fetch(dbUrl(path), { signal: AbortSignal.timeout(10_000) });
  return res.ok ? res.json() : null;
}

async function forward(distanceCm, level) {
  const status = STATUS[String(level ?? "").toUpperCase()];
  if (!status || !Number.isFinite(distanceCm)) return;

  if (Date.now() - configAt >= CONFIG_EVERY_MS) {
    configAt = Date.now();
    const config = await getPublic(`devices/${DEVICE}/config`);
    if (Number.isFinite(config?.sensorHeightCm)) sensorHeightCm = config.sensorHeightCm;
  }
  if (lastStatus === undefined) lastStatus = (await getPublic(`devices/${DEVICE}/live/status`)) || null;

  const levelCm = round1(sensorHeightCm - distanceCm);
  const distance = round1(distanceCm);
  await request("PUT", `devices/${DEVICE}/live`, { levelCm, distanceCm: distance, status, ts: SERVER_TIME });

  if (Date.now() - lastReadingAt >= READING_EVERY_MS) {
    lastReadingAt = Date.now();
    await request("POST", `readings/${DEVICE}`, { levelCm, distanceCm: distance, ts: SERVER_TIME });
  }
  if (lastStatus && status !== lastStatus) {
    await request("POST", `alerts/${DEVICE}`, { from: lastStatus, to: status, levelCm, ack: false, ts: SERVER_TIME });
    console.log(`[WEBSITE] ${DEVICE} ${lastStatus} -> ${status} (${level}, ${levelCm} cm)`);
  }
  lastStatus = status;
  if (lastError) console.log("[WEBSITE] connected again");
  lastError = "";
}

// Readings go out one after another so alerts stay in order; a problem is logged once, never thrown
export function sendToWebsite({ distanceCm, level }) {
  if (!loadSettings()) return Promise.resolve();
  queue = queue
    .then(() => forward(Number(distanceCm), level))
    .catch((err) => {
      if (err.message !== lastError) console.error(`[WEBSITE] not sent: ${err.message}`);
      lastError = err.message;
    });
  return queue;
}
