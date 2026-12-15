import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import * as esbuild from "esbuild-wasm";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT_DIR, ".dev-dist");
const PORT = parseInt(process.env.DEV_PORT || "1234", 10);
const API_TARGET = process.env.DEV_API_TARGET || "http://127.0.0.1:3000";

// Load .env locally for public non-secret frontend settings only
const envPath = path.join(ROOT_DIR, ".env");
if (typeof process.loadEnvFile === "function" && fs.existsSync(envPath)) {
  try {
    process.loadEnvFile(envPath);
  } catch {}
}

const SAFE_PUBLIC_DEFINES = {
  "process.env.MAPPEDIN_MAP_ID": JSON.stringify(process.env.MAPPEDIN_MAP_ID || "6878b313316caa000b260be4"),
  "process.env.MAPPEDIN_ENV": JSON.stringify(process.env.MAPPEDIN_ENV || "us"),
  "process.env.MAPPEDIN_AUTH_URL": JSON.stringify(process.env.MAPPEDIN_AUTH_URL || ""),
  "process.env.SOS_EMAIL_API_URL": JSON.stringify(process.env.SOS_EMAIL_API_URL || ""),
};

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".glb": "model/gltf-binary",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

async function start() {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log("[CampusResQ Local Dev] Building bundle via esbuild-wasm (no native .node binaries)...");
  const ctx = await esbuild.context({
    entryPoints: [path.join(ROOT_DIR, "src/index.ts")],
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "browser",
    target: ["es2020"],
    outdir: OUT_DIR,
    sourcemap: true,
    define: SAFE_PUBLIC_DEFINES,
    loader: {
      ".glb": "file",
      ".wasm": "file",
      ".woff": "file",
      ".woff2": "file",
      ".png": "file",
      ".svg": "dataurl",
    },
  });

  await ctx.rebuild();
  await ctx.watch();
  console.log("[CampusResQ Local Dev] Watch mode active!");

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    // Proxy /api/* requests to local backend server on port 3000
    if (reqUrl.pathname.startsWith("/api/") || reqUrl.pathname === "/healthz") {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
        const headers = { ...req.headers };
        delete headers.host;

        const upstream = await fetch(`${API_TARGET}${reqUrl.pathname}${reqUrl.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        });

        const resHeaders = {};
        upstream.headers.forEach((v, k) => {
          if (k.toLowerCase() !== "transfer-encoding") {
            resHeaders[k] = v;
          }
        });
        res.writeHead(upstream.status, resHeaders);
        const buf = Buffer.from(await upstream.arrayBuffer());
        res.end(buf);
      } catch (err) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Backend API unreachable on port 3000" }));
      }
      return;
    }

    // Serve index.html with rewritten /index.js + /index.css
    if (reqUrl.pathname === "/" || reqUrl.pathname === "/index.html") {
      const rawHtml = fs.readFileSync(path.join(ROOT_DIR, "index.html"), "utf8");
      const rewrittenHtml = rawHtml.replace(
        '<script type="module" src="./src/index.ts"></script>',
        '<link rel="stylesheet" href="/index.css" />\n    <script type="module" src="/index.js"></script>'
      );
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(rewrittenHtml);
      return;
    }

    // Serve built files from .dev-dist or static files from root
    const cleanRel = reqUrl.pathname.replace(/^\/+/, "");
    const devCandidate = path.resolve(OUT_DIR, cleanRel);
    const rootCandidate = path.resolve(ROOT_DIR, cleanRel);

    let fileToServe = null;
    if (devCandidate.startsWith(OUT_DIR) && fs.existsSync(devCandidate) && fs.statSync(devCandidate).isFile()) {
      fileToServe = devCandidate;
    } else if (
      rootCandidate.startsWith(ROOT_DIR) &&
      !cleanRel.startsWith(".env") &&
      fs.existsSync(rootCandidate) &&
      fs.statSync(rootCandidate).isFile()
    ) {
      fileToServe = rootCandidate;
    }

    if (fileToServe) {
      const ext = path.extname(fileToServe).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      fs.createReadStream(fileToServe).pipe(res);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[CampusResQ Local Dev] Frontend ready at http://localhost:${PORT}`);
  });
}

start().catch((err) => {
  console.error("[CampusResQ Local Dev] Failed to start:", err);
  process.exit(1);
});
