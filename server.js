import http from "node:http";
import { sendToWebsite } from "./bahalert-website.js";

try {
  process.loadEnvFile(".env");
} catch {

}

const PORT = process.env.PORT || 3000;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";

const FLOOD_LEVEL_CODE = {
  NORMAL: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
};

const VALID_LEVELS = new Set(Object.keys(FLOOD_LEVEL_CODE));

let state = {
  distanceCm: null,
  rawLevel: "NORMAL",
  rawLevelCode: FLOOD_LEVEL_CODE.NORMAL,
  level: "NORMAL",
  levelCode: FLOOD_LEVEL_CODE.NORMAL,
  alarmActive: false,
  updatedAt: null,
};

function normalizeLevel(value, fallback = "NORMAL") {
  if (typeof value === "string") {
    const upper = value.toUpperCase();
    if (VALID_LEVELS.has(upper)) return upper;
  }
  return fallback;
}

async function sendTelegram(message) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID,
      text: message,
    }),
  });

  if (!res.ok) {
    console.error("Telegram error:", res.status, await res.text());
  }
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(payload, null, 2));
}

const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    return res.end();
  }

  // Sensor ESP32 posts water level updates here
  if (req.method === "POST" && req.url === "/api/level") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });

    req.on("end", async () => {
      try {
        const data = JSON.parse(body);
        const previousLevel = state.level;

        const nextDistance =
          typeof data.distance_cm === "number" && Number.isFinite(data.distance_cm)
            ? data.distance_cm
            : state.distanceCm;

        const nextRawLevel = normalizeLevel(data.raw_level, state.rawLevel);
        const nextLevel = normalizeLevel(data.level, "NORMAL");

        state = {
          distanceCm: nextDistance,
          rawLevel: nextRawLevel,
          rawLevelCode: FLOOD_LEVEL_CODE[nextRawLevel],
          level: nextLevel,
          levelCode: FLOOD_LEVEL_CODE[nextLevel],
          alarmActive: nextLevel === "HIGH",
          updatedAt: new Date().toISOString(),
        };

        if (
          previousLevel !== state.level &&
          (state.level === "MEDIUM" || state.level === "HIGH")
        ) {
          const actionNote =
            state.level === "HIGH" || state.level === "CRITICAL"
              ? "Immediate preparedness and evacuation readiness advised."
              : state.level === "MEDIUM"
              ? "Alert level elevated. Continue close monitoring."
              : "Water levels have stabilized.";

          await sendTelegram(
            [
              `<b>🚨 BAHALERT FLOOD ADVISORY</b>`,
              ``,
              `<b>Status:</b> ${state.level} (Code ${state.levelCode})`,
              `<b>Transition:</b> ${previousLevel} → ${state.level}`,
              `<b>Sensor Distance:</b> ${state.distanceCm ?? "N/A"} cm`,
              `<b>Advisory:</b> ${actionNote}`
            ].join("\n")
          );
        }

        console.log("[LEVEL UPDATE]", state);
        sendJson(res, 200, { ok: true, state });
        sendToWebsite({ distanceCm: state.distanceCm, level: state.level }); // BahAlert website (map, chart, alert log)
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
      }
    });
    return;
  }

  // Alarm ESP32 checks this endpoint to see if it should sound
  if (req.method === "GET" && req.url === "/api/alarm") {
    return sendJson(res, 200, {
      alarm: state.alarmActive,
      level: state.level,
      level_code: state.levelCode,
      distance_cm: state.distanceCm,
      updatedAt: state.updatedAt,
    });
  }

  // Full current state check
  if (req.method === "GET" && req.url === "/status") {
    return sendJson(res, 200, state);
  }

  sendJson(res, 404, { error: "Route not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Flood API running on http://0.0.0.0:${PORT}`);
});