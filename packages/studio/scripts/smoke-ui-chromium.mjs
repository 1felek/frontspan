import assert from "node:assert/strict";
import console from "node:console";
import { once } from "node:events";
import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const usage = `Run from the workspace root (Darwin arm64, pinned Node):
  /bin/bash -p packages/studio/scripts/build-ui.sh 26.13.1
  node packages/studio/scripts/smoke-ui-chromium.mjs ARTIFACT_DIR PLAYWRIGHT_CORE_DIR CHROMIUM_EXECUTABLE

Use the exact Studio stub UI directory printed by the guarded launcher and
absolute paths to a trusted local playwright-core package directory and cached
Chromium executable. This script performs no install, download, or UI build.`;

function loadInventory(input) {
  const scratch = realpathSync(
    fileURLToPath(new URL("../.cache/", import.meta.url)),
  );
  const artifact = resolve(input);
  assert.match(basename(artifact), /^ui-native-[A-Za-z0-9]{6}$/);
  assert.ok(
    lstatSync(artifact).isDirectory(),
    "expected a real guarded output directory",
  );
  const root = realpathSync(artifact);
  assert.equal(
    dirname(root),
    scratch,
    "use a direct child of Studio's scratch directory",
  );
  const assets = join(root, "assets");
  assert.ok(
    lstatSync(assets).isDirectory(),
    "expected a real assets directory",
  );
  const names = readdirSync(assets);
  // This acceptance test knows the stub bundle's inventory. Change it explicitly
  // if that bundle changes; never map a request path to a filesystem path.
  const rules = [
    [/^index-[\w-]{8}\.js$/, "text/javascript"],
    [/^project-app-[\w-]{8}\.js$/, "text/javascript"],
    [/^index-[\w-]{8}\.css$/, "text/css"],
  ];
  assert.equal(names.length, rules.length, "unexpected Studio stub inventory");
  function entry(file, type) {
    const stat = lstatSync(file);
    assert.ok(
      stat.isFile() && stat.size <= 2 * 1024 * 1024,
      "expected a bounded regular stub asset",
    );
    return { type, bytes: readFileSync(file) };
  }
  const inventory = new Map([
    ["/", entry(join(root, "index.html"), "text/html")],
  ]);
  for (const [pattern, type] of rules) {
    const matches = names.filter((name) => pattern.test(name));
    assert.equal(
      matches.length,
      1,
      "missing or duplicate studio asset: " + pattern,
    );
    const [name] = matches;
    inventory.set("/assets/" + name, entry(join(assets, name), type));
  }
  return inventory;
}

async function smoke(input, playwright, executablePath) {
  const inventory = loadInventory(input);
  assert.ok(
    isAbsolute(playwright) && isAbsolute(executablePath),
    "supply absolute local runner paths",
  );
  const runner = realpathSync(playwright);
  const metadata = JSON.parse(
    readFileSync(join(runner, "package.json"), "utf8"),
  );
  assert.equal(metadata.name, "playwright-core");
  const executable = realpathSync(executablePath);
  accessSync(executable, constants.X_OK);
  assert.ok(
    lstatSync(executable).isFile(),
    "expected a local Chromium executable file",
  );
  const { chromium } = createRequire(import.meta.url)(runner);

  const unexpected = [];
  const server = createServer((request, response) => {
    const file = inventory.get(request.url);
    if (request.method !== "GET" || request.headers.host !== host || !file) {
      unexpected.push(request.method + " " + request.url);
      response.writeHead(404).end();
      return;
    }
    response
      .writeHead(200, {
        "Content-Type": file.type,
        "Content-Security-Policy":
          "default-src 'self'; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      })
      .end(file.bytes);
  });
  let host;
  let browser;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    host = "127.0.0.1:" + server.address().port;
    const origin = "http://" + host;
    browser = await chromium.launch({
      executablePath: executable,
      headless: true,
      timeout: 15_000,
    });
    const context = await browser.newContext({ serviceWorkers: "block" });
    const faults = [];
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (
        url.origin === origin &&
        !url.search &&
        request.method() === "GET" &&
        inventory.has(url.pathname)
      )
        return route.continue();
      unexpected.push(request.method() + " " + request.url());
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on("pageerror", (error) => faults.push(error.message));
    const demoCode = "0123456789abcdef0123456789abcdef";
    await page.goto(origin + "/#" + demoCode, { timeout: 6000 });
    await page
      .getByText("Paired. Refresh to load the project.", { exact: true })
      .waitFor();
    assert.equal(page.url(), origin + "/");
    assert.equal(
      await page.getByRole("heading", { name: "Project", exact: true }).count(),
      0,
    );
    await page.getByRole("button", { name: "Refresh project" }).click();
    await page.getByRole("heading", { name: "Selected endpoints" }).waitFor();

    async function check() {
      await page.getByRole("button", { name: "Check baseline" }).click();
      await page
        .getByText("Clean: the baseline and owned artifacts match.", {
          exact: true,
        })
        .waitFor();
    }
    await check();
    const preview = page.getByRole("button", { name: "Preview changes" });
    await preview.click();
    const digest = page.getByText("sha256:" + demoCode + demoCode, {
      exact: true,
    });
    await digest.waitFor();
    const sync = page.getByRole("region", { name: "Offline Sync" });
    assert.deepEqual(
      await sync
        .getByText(/^(shipping\.quote|inventory\.list)$/)
        .allTextContents(),
      ["shipping.quote", "inventory.list"],
    );
    assert.equal(
      await sync.getByText("Review required: 2", { exact: true }).count(),
      1,
    );
    const artifactCount = sync
      .getByText("Affected artifacts", { exact: true })
      .locator("+ dd");
    assert.equal(await artifactCount.textContent(), "3");

    await preview.click();
    await page.getByRole("button", { name: "Cancel read" }).click();
    await page.getByText("Read cancelled.", { exact: false }).waitFor();
    await check();
    assert.equal(await digest.count(), 0);
    const storage = await page.evaluate(async () => {
      const { localStorage, sessionStorage, indexedDB, caches } = globalThis;
      return [
        localStorage.length,
        sessionStorage.length,
        (await indexedDB.databases()).length,
        (await caches.keys()).length,
      ];
    });
    assert.deepEqual(storage, [0, 0, 0, 0]);
    assert.deepEqual(await context.cookies(), []);
    await page.reload({ timeout: 6000 });
    await page.getByRole("heading", { name: "Pair this tab" }).waitFor();
    assert.equal(await digest.count(), 0);
    assert.deepEqual(faults, []);
    assert.deepEqual(
      unexpected,
      [],
      "page made a request outside the stub artifact inventory",
    );
  } finally {
    try {
      await browser?.close();
    } finally {
      if (server.listening) await new Promise((done) => server.close(done));
    }
  }
  console.log(
    "Chromium stub acceptance passed (playwright-core " +
      metadata.version +
      "): fragment, refresh, Check, exact Preview, cancel, clean reload/storage, inventory-only requests.",
  );
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--help") {
  console.log(usage);
} else if (args.length !== 3) {
  console.error(usage);
  process.exitCode = 1;
} else {
  await smoke(...args);
}
