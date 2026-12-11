import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { log } from "./logger.js";
import { errorMessage } from "./util.js";

const PAGE_URL = new URL("./web/index.html", import.meta.url);

let cached: string | undefined;

const FALLBACK = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Transmcp — dashboard unavailable</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center;
      background: #090a0b; color: #f4f6f4;
      font: 15px/1.6 ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    main { max-width: 540px; padding: 32px; border: 1px solid #ffffff14; border-radius: 18px; background: #111315; }
    h1 { margin: 0 0 10px; font-size: 22px; letter-spacing: -0.03em; }
    p { color: #9aa39d; margin: 0 0 14px; }
    code { color: #c9f787; background: #ffffff0a; padding: 2px 6px; border-radius: 6px; }
  </style>
</head>
<body>
  <main>
    <h1>Dashboard assets are missing</h1>
    <p>The gateway is running, but <code>dist/web/index.html</code> could not be read.</p>
    <p>Run <code>npm run build</code> from the Transmcp project directory, then restart the gateway.</p>
  </main>
</body>
</html>`;

/** Returns the single-page dashboard HTML, cached after the first read. */
export function dashboardHtml(): string {
  if (cached !== undefined) return cached;
  try {
    cached = readFileSync(fileURLToPath(PAGE_URL), "utf8");
  } catch (err) {
    log.error("dashboard", `could not read ${fileURLToPath(PAGE_URL)}: ${errorMessage(err)}`);
    cached = FALLBACK;
  }
  return cached;
}
