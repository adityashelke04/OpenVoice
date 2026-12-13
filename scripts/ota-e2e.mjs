// Helper for ota-e2e.ps1: a local update server, and one Tauri command at a time
// sent into the running app over WebView2 remote debugging.
//
//   node scripts/ota-e2e.mjs serve <dir> <port>
//   node scripts/ota-e2e.mjs invoke <cdpPort> <command> [--nowait]

import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { Devtools, sleep } from "./cdp.mjs";

const [mode, a, b, c] = process.argv.slice(2);

if (mode === "serve") {
  createServer((req, res) => {
    console.log(`${req.method} ${req.url}`);
    // basename: nothing outside the served folder is reachable.
    const file = join(a, basename(new URL(req.url, "http://localhost").pathname));
    let size;
    try {
      size = statSync(file).size;
    } catch {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-length": size, "cache-control": "no-store" });
    createReadStream(file).pipe(res);
  }).listen(Number(b), "127.0.0.1");
} else if (mode === "invoke") {
  const hub = await hubTarget(Number(a));
  const page = await Devtools.attach(hub);
  const call = `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(b)})`;
  // --nowait: installing ends the process, so its reply never arrives.
  const reply =
    c === "--nowait"
      ? `(${call}.catch(() => {}), { ok: true })`
      : `${call}.then((value) => ({ ok: true, value }), (e) => ({ ok: false, error: String(e) }))`;
  // A page that has only just appeared may not have Tauri in it yet.
  const expression = `(async () => {
    while (!window.__TAURI_INTERNALS__?.invoke) await new Promise((r) => setTimeout(r, 100));
    return ${reply};
  })()`;
  const timer = setTimeout(() => {
    console.error(`${b}: no reply in 10 minutes`);
    process.exit(1);
  }, 600_000);
  const { result, exceptionDetails } = await page.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  clearTimeout(timer);
  if (exceptionDetails) throw new Error(exceptionDetails.text);
  console.log(JSON.stringify(result.value));
  page.close();
} else {
  console.error("usage: ota-e2e.mjs serve <dir> <port> | invoke <cdpPort> <command> [--nowait]");
  process.exit(2);
}

/** The Hub's debugger URL, once its page exists and Tauri is wired into it. */
async function hubTarget(port) {
  for (let i = 0; i < 150; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const hub = list.find((t) => t.type === "page" && t.url.includes("window=hub"));
      if (hub) return hub.webSocketDebuggerUrl;
    } catch {
      // Not listening yet.
    }
    await sleep(200);
  }
  throw new Error(`no Hub page on debugging port ${port}`);
}
