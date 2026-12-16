// ==============================================================================
// CampusResQ / Safety Exit — Mappedin Token Authentication Server
// ==============================================================================
// Securely exchanges server-side Mappedin credentials (MAPPEDIN_KEY, MAPPEDIN_SECRET)
// for short-lived client access tokens. Private credentials NEVER leak to the browser.
// ==============================================================================

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import nodemailer from "nodemailer";

// Helper to load .env robustly from project root or relative to script regardless of CWD
function loadEnvConfig() {
  if (typeof process.loadEnvFile !== "function") return;
  const candidates = [
    path.resolve(process.cwd(), ".env"),
    path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../.env"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try {
        process.loadEnvFile(candidate);
        break;
      } catch (e) {
        // Fallback to next candidate
      }
    }
  }
}

// Initial environment load
loadEnvConfig();

const PORT = parseInt(process.env.PORT || "3000", 10);
const SESSION_SIGNING_SECRET = (process.env.AUTH_SESSION_SECRET || crypto.randomBytes(32).toString("hex"));
const DEFAULT_MAP_ID = process.env.MAPPEDIN_MAP_ID || "6878b313316caa000b260be4";
const DEFAULT_ENV = (process.env.MAPPEDIN_ENV || "us").toLowerCase();
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";

// Official public trial demo venue credentials (documented at https://developer.mappedin.com/docs/demo-keys-and-maps)
const PUBLIC_DEMO_MAP_ID = "6878b313316caa000b260be4";
const PUBLIC_DEMO_KEY = "mik_LunzGF0BwzLu5wKnO569c07af";
const PUBLIC_DEMO_SECRET = "mis_Tu9IawAmFN1TK6h4HekLxdhpwCflxEx8WGTNfHa80FQ8b8a100f";

// Allowed environments supported by Mappedin JS v6
const ALLOWED_ENVIRONMENTS = new Set(["us", "eu", "ind"]);

// Map ID format validation: alphanumeric, hyphens, underscores (between 6 and 64 characters)
const MAP_ID_REGEX = /^[a-zA-Z0-9_-]{6,64}$/;

// Allowed origins list for CORS
const allowedOriginsList = CORS_ORIGIN === "*"
  ? ["*"]
  : CORS_ORIGIN.split(",").map((o) => o.trim()).filter(Boolean);

function isOriginAllowed(origin) {
  if (allowedOriginsList.includes("*")) return true;
  if (!origin) return true; // Server-to-server or same-origin
  return allowedOriginsList.includes(origin);
}

/**
 * Returns the set of approved map IDs:
 * 1. Always includes PUBLIC_DEMO_MAP_ID for public demo/trial verification
 * 2. Includes the configured DEFAULT_MAP_ID (from MAPPEDIN_MAP_ID)
 * 3. Includes any comma-separated IDs configured via MAPPEDIN_ALLOWED_MAP_IDS
 */
function getApprovedMapIds() {
  const approved = new Set([PUBLIC_DEMO_MAP_ID]);
  if (DEFAULT_MAP_ID) {
    approved.add(DEFAULT_MAP_ID);
  }
  if (process.env.MAPPEDIN_ALLOWED_MAP_IDS) {
    for (const id of process.env.MAPPEDIN_ALLOWED_MAP_IDS.split(",")) {
      const clean = id.trim();
      if (clean) approved.add(clean);
    }
  }
  return approved;
}

// In-memory token cache keyed by credentials to prevent duplicate upstream authentication calls
// Map<string, { accessToken: string, expiresAt: number }>
const tokenCache = new Map();

/**
 * Request an access token from Mappedin's official API token endpoint
 */
async function fetchMappedinToken(key, secret) {
  const cacheKey = `${key}:${secret}`;
  const now = Date.now();
  const cached = tokenCache.get(cacheKey);

  // Return cached token if valid for at least 5 more minutes
  if (cached && cached.expiresAt - now > 5 * 60 * 1000) {
    return cached.accessToken;
  }

  const res = await fetch("https://app.mappedin.com/api/api-key/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, secret }),
  });

  if (!res.ok) {
    // Sanitize upstream error: do not expose headers, payload or secret values in error message
    throw new Error(`Upstream authentication failed with HTTP status ${res.status}`);
  }

  const data = await res.json();
  const accessToken = data.access_token || data.accessToken;
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 7200; // Default 2 hours

  if (!accessToken || typeof accessToken !== "string") {
    throw new Error("Invalid response from Mappedin auth service: missing access token");
  }

  tokenCache.set(cacheKey, {
    accessToken,
    expiresAt: now + expiresIn * 1000,
  });

  return accessToken;
}

// Rate Limiting: 60 requests per minute per IP
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MAX_REQUESTS_PER_WINDOW = 60;
const rateLimitMap = new Map();

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded && typeof forwarded === "string") {
    const firstIp = forwarded.split(",")[0].trim();
    if (firstIp) return firstIp;
  }
  return req.socket?.remoteAddress || "127.0.0.1";
}

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return { allowed: true, remaining: MAX_REQUESTS_PER_WINDOW - 1, resetInSeconds: 60 };
  }

  if (entry.count >= MAX_REQUESTS_PER_WINDOW) {
    const resetInSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    return { allowed: false, remaining: 0, resetInSeconds };
  }

  entry.count++;
  return {
    allowed: true,
    remaining: MAX_REQUESTS_PER_WINDOW - entry.count,
    resetInSeconds: Math.ceil((entry.resetAt - now) / 1000),
  };
}

// Helper to mask email address in logs (e.g., s***r@gmail.com)
function maskEmail(email) {
  if (!email || typeof email !== "string") return "unknown";
  const parts = email.split("@");
  if (parts.length !== 2) return "***";
  const user = parts[0];
  const domain = parts[1];
  const maskedUser = user.length <= 2 ? user[0] + "*" : user[0] + "*".repeat(user.length - 2) + user[user.length - 1];
  return `${maskedUser}@${domain}`;
}

// In-memory deduplication cache for sent incident emails: Map<incidentId, number (timestamp)>
const sentIncidentEmails = new Map();
const DEDUP_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

// Rate limit map for email dispatch: max 10 emails per minute per IP
const emailRateLimitMap = new Map();
const EMAIL_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MAX_EMAILS_PER_WINDOW = 10;

function checkEmailRateLimit(ip) {
  const now = Date.now();
  const entry = emailRateLimitMap.get(ip);
  if (!entry || now > entry.resetAt) {
    emailRateLimitMap.set(ip, { count: 1, resetAt: now + EMAIL_RATE_LIMIT_WINDOW_MS });
    return { allowed: true };
  }
  if (entry.count >= MAX_EMAILS_PER_WINDOW) {
    return { allowed: false };
  }
  entry.count++;
  return { allowed: true };
}

// Rate limit map for AI assistant commands: max 30 requests per minute per IP
const aiRateLimitMap = new Map();
const AI_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MAX_AI_REQUESTS_PER_WINDOW = 30;

function checkAiRateLimit(ip) {
  const now = Date.now();
  const entry = aiRateLimitMap.get(ip);
  if (!entry || now > entry.resetAt) {
    aiRateLimitMap.set(ip, { count: 1, resetAt: now + AI_RATE_LIMIT_WINDOW_MS });
    return { allowed: true };
  }
  if (entry.count >= MAX_AI_REQUESTS_PER_WINDOW) {
    return { allowed: false };
  }
  entry.count++;
  return { allowed: true };
}

// Cooldown map for temporarily overloaded Gemini models (avoid repeated 503 delays on voice turns)
const geminiModelCooldown = new Map();

// Clean up stale rate limit entries periodically
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap.entries()) {
    if (now > entry.resetAt) {
      rateLimitMap.delete(ip);
    }
  }
  for (const [ip, entry] of emailRateLimitMap.entries()) {
    if (now > entry.resetAt) {
      emailRateLimitMap.delete(ip);
    }
  }
  for (const [ip, entry] of aiRateLimitMap.entries()) {
    if (now > entry.resetAt) {
      aiRateLimitMap.delete(ip);
    }
  }
  for (const [incId, timestamp] of sentIncidentEmails.entries()) {
    if (now - timestamp > DEDUP_WINDOW_MS) {
      sentIncidentEmails.delete(incId);
    }
  }
}, 5 * 60 * 1000);
if (cleanupTimer.unref) cleanupTimer.unref();

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;

  // Security headers
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");

  // CORS headers
  if (origin) {
    res.setHeader("Vary", "Origin");
    if (isOriginAllowed(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }
  } else if (allowedOriginsList.includes("*")) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }

  // Preflight OPTIONS handling
  if (req.method === "OPTIONS") {
    if (origin && !isOriginAllowed(origin)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden", message: "Origin not allowed by CORS policy." }));
      return;
    }
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  // Health check endpoint
  if (url.pathname === "/healthz" || url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", timestamp: new Date().toISOString() }));
    return;
  }

  // Token endpoint for frontend map initialization
  if (url.pathname === "/api/mappedin-token" || url.pathname === "/api/token") {
    // 1. Strict HTTP Method validation: only GET is allowed
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET, OPTIONS");
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Method Not Allowed",
          message: "Only GET and OPTIONS methods are allowed on this endpoint.",
        })
      );
      return;
    }

    // 2. Strict Origin check (CORS is enforced server-side, not just in browser)
    if (origin && !isOriginAllowed(origin)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden", message: "Origin not allowed by CORS policy." }));
      return;
    }

    // 3. Rate limiting per client IP
    const clientIp = getClientIp(req);
    const rateCheck = checkRateLimit(clientIp);
    res.setHeader("X-RateLimit-Limit", String(MAX_REQUESTS_PER_WINDOW));
    res.setHeader("X-RateLimit-Remaining", String(rateCheck.remaining));

    if (!rateCheck.allowed) {
      res.setHeader("Retry-After", String(rateCheck.resetInSeconds));
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Too Many Requests",
          message: "Rate limit exceeded. Please wait before making additional token requests.",
        })
      );
      return;
    }

    // 4. Validate query parameters if provided, else fall back to server env defaults
    const requestedMapId = (url.searchParams.get("mapId") || DEFAULT_MAP_ID).trim();
    const requestedEnv = (url.searchParams.get("environment") || DEFAULT_ENV).trim().toLowerCase();

    // 4a. Validate environment
    if (!ALLOWED_ENVIRONMENTS.has(requestedEnv)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Invalid Parameter",
          message: `Environment "${requestedEnv}" is invalid. Allowed environments: ${Array.from(ALLOWED_ENVIRONMENTS).join(", ")}`,
        })
      );
      return;
    }

    // 4b. Validate mapId format
    if (!MAP_ID_REGEX.test(requestedMapId)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Invalid Parameter",
          message: "Invalid mapId format. Must be an alphanumeric string between 6 and 64 characters.",
        })
      );
      return;
    }

    // 4c. Validate map authorization against explicit allowlist
    const approvedMapIds = getApprovedMapIds();
    if (!approvedMapIds.has(requestedMapId)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Forbidden",
          message: "Requested map ID is not authorized by the backend allowlist.",
        })
      );
      return;
    }

    // 4d. Validate environment compatibility
    if (requestedMapId === PUBLIC_DEMO_MAP_ID && requestedEnv !== "us") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Incompatible Environment",
          message: "The public demo venue is only available in the 'us' environment.",
        })
      );
      return;
    }

    if (process.env.MAPPEDIN_ENV && requestedEnv !== process.env.MAPPEDIN_ENV.toLowerCase()) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Incompatible Environment",
          message: `Requested environment "${requestedEnv}" does not match configured backend environment "${process.env.MAPPEDIN_ENV.toLowerCase()}".`,
        })
      );
      return;
    }

    // 5. Determine credentials according to security policy:
    // - Private maps require configured MAPPEDIN_KEY and MAPPEDIN_SECRET in environment.
    // - Public demo credentials are ONLY used if the requested map is the documented public demo map.
    let keyToUse = process.env.MAPPEDIN_KEY;
    let secretToUse = process.env.MAPPEDIN_SECRET;

    const isPublicDemoMap = requestedMapId === PUBLIC_DEMO_MAP_ID;

    if (!keyToUse || !secretToUse) {
      if (isPublicDemoMap) {
        // Safe fallback for official public trial demo venue
        keyToUse = PUBLIC_DEMO_KEY;
        secretToUse = PUBLIC_DEMO_SECRET;
      } else {
        // Reject private maps without configured credentials: DO NOT SILENTLY USE DEMO CREDENTIALS!
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "Configuration Error",
            message: `Missing backend credentials: MAPPEDIN_KEY and MAPPEDIN_SECRET must be configured in environment variables for private venue "${requestedMapId}".`,
          })
        );
        return;
      }
    }

    try {
      const accessToken = await fetchMappedinToken(keyToUse, secretToUse);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
      });
      res.end(
        JSON.stringify({
          accessToken,
          mapId: requestedMapId,
          environment: requestedEnv,
        })
      );
    } catch (err) {
      console.error("[Auth Server Error] Upstream token retrieval failed:", err.message);
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Authentication Error",
          message: "Failed to retrieve access token from Mappedin upstream service.",
        })
      );
    }
    return;
  }

  // SOS Emergency Email Notification Endpoint
  if (url.pathname === "/api/sos/notify-email") {
    // 1. Strict Method validation: POST only
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST, OPTIONS");
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Method Not Allowed", message: "Only POST is allowed on this endpoint." }));
      return;
    }

    // 2. Strict Origin check
    if (origin && !isOriginAllowed(origin)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden", message: "Origin not allowed by CORS policy." }));
      return;
    }

    // 3. Email rate limiting per client IP
    const clientIp = getClientIp(req);
    const emailRate = checkEmailRateLimit(clientIp);
    if (!emailRate.allowed) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        error: "Too Many Requests",
        message: "Email dispatch rate limit exceeded. Please wait before retrying.",
      }));
      return;
    }

    // 4. Secure body parsing (max 50KB)
    let bodyRaw = "";
    req.on("data", (chunk) => {
      bodyRaw += chunk;
      if (bodyRaw.length > 50 * 1024) {
        req.destroy();
      }
    });

    req.on("end", async () => {
      let body;
      try {
        body = JSON.parse(bodyRaw);
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Bad Request", message: "Invalid JSON payload." }));
        return;
      }

      const {
        incidentId,
        sosUrl,
        victimLocation,
        victimBuilding,
        victimFloor,
        victimCoordinates,
        timeReported,
        hazardsCount,
      } = body || {};

      // 5. Input validation
      if (!incidentId || typeof incidentId !== "string" || !/^[a-zA-Z0-9_-]{4,64}$/.test(incidentId)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid Parameter", message: "Missing or invalid incidentId format." }));
        return;
      }

      if (!sosUrl || typeof sosUrl !== "string" || !sosUrl.startsWith("http")) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid Parameter", message: "Missing or invalid sosUrl format." }));
        return;
      }

      // 6. Duplicate prevention check
      const now = Date.now();
      const lastSent = sentIncidentEmails.get(incidentId);
      if (lastSent && (now - lastSent) < DEDUP_WINDOW_MS) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          success: true,
          status: "already_sent",
          message: "Email notification was already dispatched for this incident.",
          incidentId,
        }));
        return;
      }

      // 7. Check Email Configuration (HTTPS port 443 providers work on Render Free; SMTP works locally)
      loadEnvConfig();
      const smtpHost = process.env.SMTP_HOST || "smtp.gmail.com";
      const smtpPort = parseInt(process.env.SMTP_PORT || "587", 10);
      const smtpUser = (process.env.SMTP_USER || "").trim();
      const rawPass = process.env.SMTP_PASS;
      const cleanPass = rawPass ? rawPass.replace(/\s+/g, "").trim() : "";
      const rescuerEmail = (process.env.RESCUER_EMAIL || smtpUser || "").trim();

      const emailWebhookUrl = (process.env.EMAIL_WEBHOOK_URL || "").trim();
      const emailWebhookSecret = (process.env.EMAIL_WEBHOOK_SECRET || "").trim();
      const resendApiKey = (process.env.RESEND_API_KEY || "").trim();
      const resendFrom = (process.env.EMAIL_FROM || "CampusResQ Safety Beacon <onboarding@resend.dev>").trim();
      const brevoApiKey = (process.env.BREVO_API_KEY || "").trim();

      const hasHttpsMailer = Boolean(
        (emailWebhookUrl && emailWebhookUrl.startsWith("https://")) ||
        resendApiKey ||
        brevoApiKey
      );
      const hasSmtpMailer = Boolean(
        smtpUser &&
        cleanPass &&
        cleanPass !== "YOUR_NEW_GOOGLE_APP_PASSWORD"
      );
      const isConfigured = Boolean(rescuerEmail && (hasHttpsMailer || hasSmtpMailer));

      if (!isConfigured) {
        console.log(`[SOS Notification] Email not configured (set RESEND_API_KEY / EMAIL_WEBHOOK_URL / BREVO_API_KEY or SMTP_*). Incident ${incidentId} created without email dispatch.`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          success: false,
          status: "not_configured",
          message: "SOS created. Email is not configured; copy the SOS link manually.",
          incidentId,
        }));
        return;
      }

      // 8. Dispatch Email (HTTPS Port 443 first for Render Free compatibility, then SMTP fallback)
      try {
        const subject = `CampusResQ Emergency SOS — [${incidentId}]`;
        const locDisplay = victimLocation || "Reported Location";
        const buildingDisplay = victimBuilding || "Campus Building";
        const floorDisplay = victimFloor || "Level 1";
        const coordsDisplay = victimCoordinates && typeof victimCoordinates.latitude === "number" && typeof victimCoordinates.longitude === "number"
          ? `${victimCoordinates.latitude.toFixed(6)}, ${victimCoordinates.longitude.toFixed(6)}`
          : "N/A";
        const timeDisplay = timeReported || new Date().toLocaleTimeString();
        const hazardsDisplay = typeof hazardsCount === "number" ? hazardsCount : 0;

        const textBody = `🚨 CAMPUSRESQ EMERGENCY SOS ALERT\n\n` +
          `Incident ID: ${incidentId}\n` +
          `Status: CRITICAL RESCUE DISPATCH\n` +
          `Victim Location: ${locDisplay}\n` +
          `Building: ${buildingDisplay}\n` +
          `Floor: ${floorDisplay}\n` +
          `Coordinates: ${coordsDisplay}\n` +
          `Time: ${timeDisplay}\n` +
          `Active Red-Zone Hazards: ${hazardsDisplay}\n\n` +
          `Open CampusResQ Rescuer Map:\n${sosUrl}\n\n` +
          `Instructions for Responders:\n` +
          `1. Open the rescue link above to launch the live navigation map.\n` +
          `2. The victim's destination is locked to their reported location.\n` +
          `3. Select an available building exterior entrance point to plot the safest route avoiding active red-zone hazards.\n` +
          `4. Follow turn-by-turn guidance and Blue Dot navigation to reach the victim safely.`;

        const htmlBody = `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.08);">
              <div style="background: #dc2626; color: #ffffff; padding: 18px 24px;">
                <div style="font-size: 12px; font-weight: 800; letter-spacing: 1.5px; text-transform: uppercase;">CampusResQ Safety Operations</div>
                <h1 style="margin: 6px 0 0; font-size: 22px; font-weight: 800; color: #ffffff;">🚨 Emergency SOS Distress Alert</h1>
              </div>
              <div style="padding: 24px;">
                <div style="background: #fee2e2; border-left: 4px solid #dc2626; padding: 12px 16px; border-radius: 4px; margin-bottom: 20px;">
                  <div style="font-size: 13px; font-weight: 700; color: #991b1b;">IMMEDIATE RESCUE DISPATCH REQUIRED</div>
                  <div style="font-size: 12px; color: #7f1d1d; margin-top: 2px;">A campus user has triggered an active SOS beacon. Open the rescuer map below to begin navigation.</div>
                </div>

                <table style="width: 100%; border-collapse: collapse; font-size: 14px; margin-bottom: 24px;">
                  <tr style="border-bottom: 1px solid #f1f5f9;">
                    <td style="padding: 8px 0; color: #64748b; font-weight: 600; width: 38%;">Incident ID:</td>
                    <td style="padding: 8px 0; font-weight: 700; color: #0f172a;"><span style="background: #fee2e2; color: #dc2626; padding: 2px 8px; border-radius: 4px; font-family: monospace;">${incidentId}</span></td>
                  </tr>
                  <tr style="border-bottom: 1px solid #f1f5f9;">
                    <td style="padding: 8px 0; color: #64748b; font-weight: 600;">Reported Location:</td>
                    <td style="padding: 8px 0; font-weight: 700; color: #1e293b;">${locDisplay}</td>
                  </tr>
                  <tr style="border-bottom: 1px solid #f1f5f9;">
                    <td style="padding: 8px 0; color: #64748b; font-weight: 600;">Building & Floor:</td>
                    <td style="padding: 8px 0; color: #334155;">${buildingDisplay} · ${floorDisplay}</td>
                  </tr>
                  <tr style="border-bottom: 1px solid #f1f5f9;">
                    <td style="padding: 8px 0; color: #64748b; font-weight: 600;">Coordinates:</td>
                    <td style="padding: 8px 0; color: #334155; font-family: monospace; font-size: 12px;">${coordsDisplay}</td>
                  </tr>
                  <tr style="border-bottom: 1px solid #f1f5f9;">
                    <td style="padding: 8px 0; color: #64748b; font-weight: 600;">Time Reported:</td>
                    <td style="padding: 8px 0; color: #334155;">${timeDisplay}</td>
                  </tr>
                  <tr>
                    <td style="padding: 8px 0; color: #64748b; font-weight: 600;">Active Hazards:</td>
                    <td style="padding: 8px 0; color: ${hazardsDisplay > 0 ? '#dc2626' : '#16a34a'}; font-weight: 700;">${hazardsDisplay} hazard restriction(s) synchronized</td>
                  </tr>
                </table>

                <div style="text-align: center; margin: 28px 0;">
                  <a href="${sosUrl}" style="background-color: #dc2626; color: #ffffff; padding: 14px 28px; border-radius: 8px; font-size: 16px; font-weight: 800; text-decoration: none; display: inline-block; box-shadow: 0 4px 14px rgba(220,38,38,0.35);">
                    Open CampusResQ Rescuer Map
                  </a>
                </div>

                <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px 18px; margin-bottom: 20px;">
                  <div style="font-size: 12px; font-weight: 800; color: #334155; text-transform: uppercase; margin-bottom: 6px;">📋 Instructions for Responders</div>
                  <ol style="margin: 0; padding-left: 20px; font-size: 13px; color: #475569; line-height: 1.5;">
                    <li>Click <b>Open CampusResQ Rescuer Map</b> above to launch the live navigation map.</li>
                    <li>The victim's destination is locked to their reported location.</li>
                    <li>Select an available building exterior entrance point to plot the safest route avoiding active red-zone hazards.</li>
                    <li>Follow turn-by-turn guidance and Blue Dot navigation to reach the victim safely.</li>
                  </ol>
                </div>

                <p style="font-size: 11px; color: #94a3b8; line-height: 1.4; margin-top: 16px;">
                  If the button above does not open directly, copy and paste this link into your browser:<br/>
                  <a href="${sosUrl}" style="color: #2563eb; word-break: break-all;">${sosUrl}</a>
                </p>
              </div>
              <div style="background: #f1f5f9; padding: 12px 24px; text-align: center; font-size: 11px; color: #64748b; border-top: 1px solid #e2e8f0;">
                CampusResQ Emergency & Safe Route System · Automated Dispatch Alert
              </div>
            </div>
          `;

        let deliveredId = "";
        let transportUsed = "";
        let lastErr = null;

        // Try HTTPS Webhook (e.g. Google Apps Script Web App on user's Gmail — free on Render)
        if (!deliveredId && emailWebhookUrl && emailWebhookUrl.startsWith("https://")) {
          try {
            console.log(`[SOS Notification] Dispatching alert for ${incidentId} via HTTPS Email Webhook to ${maskEmail(rescuerEmail)}...`);
            const hookRes = await fetch(emailWebhookUrl, {
              method: "POST",
              redirect: "follow",
              headers: { "Content-Type": "application/json" },
              signal: AbortSignal.timeout(12000),
              body: JSON.stringify({
                secret: emailWebhookSecret || undefined,
                to: rescuerEmail,
                subject,
                text: textBody,
                html: htmlBody,
                incidentId,
                sosUrl,
              }),
            });
            if (hookRes.ok) {
              const hookText = await hookRes.text();
              let parsedHook = null;
              try { parsedHook = JSON.parse(hookText); } catch {}
              if (!parsedHook || parsedHook.ok !== false) {
                deliveredId = parsedHook?.id || `webhook-${incidentId}`;
                transportUsed = "https-webhook";
              } else {
                lastErr = new Error(parsedHook.error || "Email webhook returned ok:false");
              }
            } else {
              lastErr = new Error(`Email webhook HTTP ${hookRes.status}`);
            }
          } catch (e) {
            lastErr = e;
          }
        }

        // Try Resend HTTPS API (Port 443 — works on Render Free tier)
        if (!deliveredId && resendApiKey) {
          try {
            console.log(`[SOS Notification] Dispatching alert for ${incidentId} via Resend HTTPS API to ${maskEmail(rescuerEmail)}...`);
            const rsRes = await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${resendApiKey}`,
              },
              signal: AbortSignal.timeout(12000),
              body: JSON.stringify({
                from: resendFrom,
                to: [rescuerEmail],
                subject,
                text: textBody,
                html: htmlBody,
              }),
            });
            const rsJson = await rsRes.json().catch(() => ({}));
            if (rsRes.ok && rsJson?.id) {
              deliveredId = rsJson.id;
              transportUsed = "resend-https";
            } else {
              lastErr = new Error(rsJson?.message || `Resend HTTP ${rsRes.status}`);
            }
          } catch (e) {
            lastErr = e;
          }
        }

        // Try Brevo HTTPS API (Port 443 — works on Render Free tier)
        if (!deliveredId && brevoApiKey) {
          try {
            console.log(`[SOS Notification] Dispatching alert for ${incidentId} via Brevo HTTPS API to ${maskEmail(rescuerEmail)}...`);
            const brRes = await fetch("https://api.brevo.com/v3/smtp/email", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "api-key": brevoApiKey,
              },
              signal: AbortSignal.timeout(12000),
              body: JSON.stringify({
                sender: { name: "CampusResQ Safety Beacon", email: smtpUser || rescuerEmail },
                to: [{ email: rescuerEmail }],
                subject,
                textContent: textBody,
                htmlContent: htmlBody,
              }),
            });
            const brJson = await brRes.json().catch(() => ({}));
            if (brRes.ok && (brJson?.messageId || brRes.status === 201)) {
              deliveredId = brJson?.messageId || `brevo-${incidentId}`;
              transportUsed = "brevo-https";
            } else {
              lastErr = new Error(brJson?.message || `Brevo HTTP ${brRes.status}`);
            }
          } catch (e) {
            lastErr = e;
          }
        }

        // Fallback: Nodemailer SMTP (localhost or paid hosting allowing outbound ports 587/465)
        if (!deliveredId && hasSmtpMailer) {
          console.log(`[SOS Notification] Dispatching alert email for incident ${incidentId} to ${maskEmail(rescuerEmail)} via ${smtpHost}:${smtpPort}...`);
          const transporter = nodemailer.createTransport({
            host: smtpHost,
            port: smtpPort,
            secure: smtpPort === 465,
            connectionTimeout: 8000,
            greetingTimeout: 8000,
            socketTimeout: 10000,
            auth: {
              user: smtpUser,
              pass: cleanPass,
            },
            tls: {
              rejectUnauthorized: true,
            },
          });

          const info = await transporter.sendMail({
            from: `"CampusResQ Safety Beacon" <${smtpUser}>`,
            to: rescuerEmail,
            subject,
            text: textBody,
            html: htmlBody,
          });
          deliveredId = info.messageId || `smtp-${incidentId}`;
          transportUsed = "smtp";
        }

        if (!deliveredId) {
          throw lastErr || new Error("No working email transport succeeded.");
        }

        sentIncidentEmails.set(incidentId, Date.now());
        console.log(`[SOS Notification] ✅ Email alert for incident ${incidentId} accepted (${transportUsed}, ID: ${deliveredId}) for ${maskEmail(rescuerEmail)}.`);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          success: true,
          status: "sent",
          message: "Email sent successfully to rescuer.",
          incidentId,
          recipient: maskEmail(rescuerEmail),
        }));
      } catch (err) {
        console.error(`[SOS Notification Error] ❌ Failed to send email for incident ${incidentId}:`, err.message);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          success: false,
          status: "failed",
          message: "SOS created, but email delivery failed. Please copy the SOS link manually.",
          incidentId,
        }));
      }
    });
    return;
  }

  // Role-Based Campus Access Session Endpoint (Student / Teacher / Guest)
  if (url.pathname === "/api/auth/session") {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST, OPTIONS");
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Method Not Allowed", message: "Only POST is allowed on this endpoint." }));
      return;
    }

    if (origin && !isOriginAllowed(origin)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden", message: "Origin not allowed by CORS policy." }));
      return;
    }

    const clientIp = getClientIp(req);
    const rate = checkRateLimit(clientIp);
    if (!rate.allowed) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Too Many Requests", message: "Too many auth requests." }));
      return;
    }

    let bodyRaw = "";
    req.on("data", (chunk) => {
      bodyRaw += chunk;
      if (bodyRaw.length > 8 * 1024) req.destroy();
    });

    req.on("end", () => {
      let body;
      try {
        body = JSON.parse(bodyRaw || "{}");
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Bad Request", message: "Invalid JSON payload." }));
        return;
      }

      const role = typeof body?.role === "string" ? body.role.toLowerCase().trim() : "";
      const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
      const enrollmentId = typeof body?.enrollmentId === "string" ? body.enrollmentId.trim() : "";

      if (!["student", "teacher", "guest"].includes(role)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid Role", message: "Role must be student, teacher, or guest." }));
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid Email", message: "Valid email ID is required." }));
        return;
      }
      if ((role === "student" || role === "teacher") && enrollmentId.length < 3) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid ID", message: "Enrollment or Faculty ID is required." }));
        return;
      }

      const now = Date.now();
      const ttlMs = role === "guest" ? 4 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
      const session = {
        role,
        email,
        enrollmentId: role === "guest" ? undefined : enrollmentId,
        issuedAt: now,
        expiresAt: now + ttlMs,
      };
      const payloadB64 = Buffer.from(JSON.stringify(session), "utf8").toString("base64url");
      const sig = crypto
        .createHmac("sha256", SESSION_SIGNING_SECRET)
        .update(payloadB64)
        .digest("base64url");

      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({
        ok: true,
        session,
        token: `${payloadB64}.${sig}`,
      }));
    });
    return;
  }

  // AI Voice Assistant Command Interpretation Endpoint (Free Gemini API + Local Fallback)
  if (url.pathname === "/api/ai/command") {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST, OPTIONS");
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Method Not Allowed", message: "Only POST is allowed on this endpoint." }));
      return;
    }

    if (origin && !isOriginAllowed(origin)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden", message: "Origin not allowed by CORS policy." }));
      return;
    }

    const clientIp = getClientIp(req);
    const aiRate = checkAiRateLimit(clientIp);
    if (!aiRate.allowed) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: false,
        fallback: true,
        reason: "rate_limited",
        message: "AI request rate limit exceeded. Switching to local voice parser.",
      }));
      return;
    }

    let bodyRaw = "";
    req.on("data", (chunk) => {
      bodyRaw += chunk;
      if (bodyRaw.length > 120 * 1024) {
        req.destroy();
      }
    });

    req.on("end", async () => {
      let body;
      try {
        body = JSON.parse(bodyRaw || "{}");
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Bad Request", message: "Invalid JSON payload." }));
        return;
      }

      const transcript = typeof body?.transcript === "string" ? body.transcript.trim() : "";
      if (!transcript || transcript.length > 1000) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid Parameter", message: "Missing or invalid transcript." }));
        return;
      }

      loadEnvConfig();
      const apiKey = (process.env.GEMINI_API_KEY || "").trim();
      const model = (process.env.GEMINI_MODEL || "gemini-3.8-flash").trim();

      if (!apiKey || apiKey === "your_free_google_ai_studio_key_here") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: false,
          fallback: true,
          reason: "not_configured",
        }));
        return;
      }

      const venue = body?.venue || {};
      const state = body?.state || {};
      const history = Array.isArray(body?.history) ? body.history.slice(-6) : [];
      const nowObj = new Date();
      const rawClientDt = body?.clientDateTime;
      const currentDateTime =
        rawClientDt && typeof rawClientDt === "object"
          ? {
              iso: String(rawClientDt.iso || nowObj.toISOString()).slice(0, 64),
              local: String(rawClientDt.local || nowObj.toString()).slice(0, 120),
              dayOfWeek: String(rawClientDt.dayOfWeek || "").slice(0, 32),
              date: String(rawClientDt.date || "").slice(0, 64),
              time: String(rawClientDt.time || "").slice(0, 32),
              timeZone: String(rawClientDt.timeZone || "").slice(0, 64),
            }
          : {
              iso: nowObj.toISOString(),
              local: nowObj.toString(),
              dayOfWeek: nowObj.toLocaleDateString("en-US", { weekday: "long" }),
              date: nowObj.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }),
              time: nowObj.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true }),
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
            };

      const isSimpleChat =
        Boolean(body?.simpleChat) ||
        !/\b(building|floor|level|room|classroom|office|porch|posh|waterloo|school|dr|prof|washroom|kitchen|bed\s*room|bedroom|cafeteria|library|courtyard|exit|sos|stuck|route|navigate|navigation|focus|zoom|start|destination|fill|set|select|stop|pause|resume|proceed)\b/i.test(
          transcript
        );

      const systemPrompt = isSimpleChat
        ? `You are Friday, CampusResQ's female AI assistant. Reply in 1 ultra-short spoken sentence (max 18 words, plain text, no markdown). Today is ${currentDateTime.dayOfWeek}, ${currentDateTime.date} (${currentDateTime.time}). Never guess live web facts you lack (weather/news/scores).`
        : [
            "You are Friday, CampusResQ's female AI assistant. Control the campus map OR answer any general question.",
            "Return ONLY minimal JSON (omit null fields): {\"action\":\"chat\"|\"focus_overview\"|\"focus_building\"|\"focus_space\"|\"set_floor\"|\"set_start\"|\"set_destination\"|\"navigate\"|\"find_nearest_exit\"|\"send_sos\"|\"pause_navigation\"|\"resume_navigation\"|\"stop_navigation\",\"buildingId\"?:string,\"buildingQuery\"?:string,\"spaceId\"?:string,\"spaceQuery\"?:string,\"floorId\"?:string,\"floorChoice\"?:string,\"startSpaceQuery\"?:string,\"destSpaceQuery\"?:string,\"autoStartWalk\"?:boolean,\"askFloor\"?:boolean,\"sosNotes\"?:string,\"reply\":string}",
            "Rules:",
            "1. Keep EVERY reply ultra-short: 1 concise spoken sentence (no markdown).",
            "2. General & date/time questions: action='chat', direct 1-sentence answer using currentDateTime.",
            "3. Campus rooms: use venue IDs/sampleSpaces; fix typos like 'posh'->'Porch'. Whole map/all buildings/overview='focus_overview'; focus room='focus_space'; focus building='focus_building' (askFloor=true); whole building='set_floor' floorChoice='all'.",
            "4. Navigation: 'from X to Y' -> 'navigate'; 'stuck/SOS' -> 'send_sos'. Mid-walk 'stop/pause' -> 'pause_navigation'; 'remove navigation/clear route' -> 'stop_navigation'; 'proceed/resume' -> 'resume_navigation'.",
          ].join("\n");

      const userContentText = isSimpleChat
        ? transcript
        : JSON.stringify({
            transcript,
            currentDateTime,
            currentState: state,
            recentHistory: history.slice(-2),
            venue,
          });

      try {
        const now = Date.now();
        const fastDefaults = ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"];
        const orderedModels = model.includes("lite")
          ? [model, ...fastDefaults]
          : fastDefaults;
        const rawCandidates = [...new Set(orderedModels)];
        const activeCandidates = rawCandidates.filter((m) => (geminiModelCooldown.get(m) || 0) <= now);
        const candidateModels = (activeCandidates.length > 0 ? activeCandidates : rawCandidates).slice(0, 2);

        let geminiData = null;
        let usedModel = model;
        let lastStatus = 0;

        for (const m of candidateModels) {
          const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`;
          const thinkingCfg = { thinkingLevel: "minimal" };
          let geminiRes;
          try {
            geminiRes = await fetch(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": apiKey,
              },
              signal: AbortSignal.timeout(9000),
              body: JSON.stringify({
                systemInstruction: {
                  parts: [{ text: systemPrompt }],
                },
                contents: [
                  {
                    role: "user",
                    parts: [{ text: userContentText }],
                  },
                ],
                generationConfig: {
                  thinkingConfig: thinkingCfg,
                  maxOutputTokens: isSimpleChat ? 70 : 120,
                },
              }),
            });
          } catch {
            lastStatus = 504;
            geminiModelCooldown.set(m, Date.now() + 30 * 1000);
            continue;
          }

          if (geminiRes.ok) {
            geminiData = await geminiRes.json();
            usedModel = m;
            break;
          }
          lastStatus = geminiRes.status;
          if ([404, 429, 503].includes(geminiRes.status)) {
            geminiModelCooldown.set(m, Date.now() + 30 * 1000);
            continue;
          }
          if (geminiRes.status !== 500) {
            break;
          }
        }

        if (!geminiData) {
          console.warn(`[CampusResQ AI] Upstream status ${lastStatus}; falling back to local parser.`);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok: false,
            fallback: true,
            reason: "upstream_error",
          }));
          return;
        }

        const rawText = (geminiData?.candidates?.[0]?.content?.parts || [])
          .map((p) => (typeof p?.text === "string" ? p.text : ""))
          .join("");
        if (!rawText) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, fallback: true, reason: "empty_response" }));
          return;
        }

        let parsedCommand;
        const cleanedJsonText = rawText
          .replace(/^```(?:json)?\s*/i, "")
          .replace(/\s*```$/i, "")
          .trim();
        const firstBrace = cleanedJsonText.indexOf("{");
        const lastBrace = cleanedJsonText.lastIndexOf("}");
        if (firstBrace >= 0 && lastBrace > firstBrace) {
          try {
            parsedCommand = JSON.parse(cleanedJsonText.slice(firstBrace, lastBrace + 1));
          } catch {
            parsedCommand = { action: "chat", reply: cleanedJsonText };
          }
        } else {
          parsedCommand = { action: "chat", reply: cleanedJsonText };
        }
        if (!parsedCommand.action || parsedCommand.action === "none") {
          parsedCommand.action = "chat";
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          source: "gemini",
          model: usedModel,
          command: parsedCommand,
        }));
      } catch (err) {
        console.warn("[CampusResQ AI] Gemini call failed, using local fallback:", err?.message || "unknown");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: false,
          fallback: true,
          reason: "exception",
        }));
      }
    });
    return;
  }

  // 404 for other routes
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not Found", path: url.pathname }));
});

const isMainModule = process.argv[1] && import.meta.url === url.pathToFileURL(process.argv[1]).href;
if (isMainModule && process.env.NODE_ENV !== "test") {
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[CampusResQ Auth Server] Listening on http://0.0.0.0:${PORT}`);
  });
}

export {
  server,
  fetchMappedinToken,
  getApprovedMapIds,
  checkRateLimit,
  checkEmailRateLimit,
  sentIncidentEmails,
  maskEmail,
  PUBLIC_DEMO_MAP_ID,
  PUBLIC_DEMO_KEY,
  PUBLIC_DEMO_SECRET,
};
