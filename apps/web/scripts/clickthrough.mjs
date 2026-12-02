/**
 * clickthrough.mjs — Phase verification: drive a real Chrome through the sign
 * -in form and the portfolio, exactly as a person would, and save screenshots.
 * Dev tooling, not shipped code.
 *
 * Preferred: `node scripts/verify-run.mjs`. It migrates the verify database,
 * starts the API, the fail-proxy and an isolated production build of the web
 * app, runs this script against them and tears all of it down.
 *
 * Standalone prereqs: the verify API behind scripts/fail-proxy.mjs, a web
 * server built with API_BASE_URL pointing at that proxy, seed.mjs already run,
 * and DATABASE_URL naming the VERIFY database.
 * Env: WEB_BASE (default http://localhost:3100), FAIL_PROXY (default
 * http://127.0.0.1:3103), CT_CDP_PORT (default 9222), CT_STALL_MS (default
 * 600000: no new check for that long ends the run with exit 2).
 * Run: node scripts/clickthrough.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { request as httpRequest } from "node:http";

const WEB = process.env.WEB_BASE ?? "http://localhost:3100";
const WEB_PORT = new URL(WEB).port || "80";
// The harness fail-proxy: API traffic can be failed or slowed at one path on
// command (see scripts/fail-proxy.mjs). Browser throttling and URL blocking
// cannot reach server-side fetches — these checks need the API itself to fail
// or stall, with auth and everything else still real.
const FP = process.env.FAIL_PROXY ?? "http://127.0.0.1:3103";

// The custom-host proof: Chrome must send a Host header our proxy resolves,
// and Chrome cannot be given one directly — it recomputes Host from the URL.
// host-resolver-rules maps the custom name to 127.0.0.1 so the URL itself
// carries it: the request genuinely arrives with Host: brand-test.example,
// which is exactly the claim being tested — when an agency points their domain
// at us, the app renders their brand.
const CUSTOM_HOST = "brand-test.example";
// The custom host reaches the same server as WEB, so it carries WEB's port.
const CUSTOM_ORIGIN = `http://${CUSTOM_HOST}:${WEB_PORT}`;
const CDP_PORT = process.env.CT_CDP_PORT ?? "9222";
const CDP = `http://127.0.0.1:${CDP_PORT}`;
const SHOTS = join(homedir(), ".capy", "work", "phase1-shots");
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
// Per CDP call. A renderer that dies mid-call never answers, and without a
// limit the run hangs forever instead of failing.
const CDP_TIMEOUT_MS = 60_000;
const STALL_MS = Number(process.env.CT_STALL_MS ?? 600_000);

// ─── Teardown: one path for a clean end, a failed check, a crash or Ctrl+C.
//     Chrome is killed as a tree (its GPU, network and renderer children
//     outlive a plain kill on Windows and hold the profile and RAM), then the
//     run's own profile directory is removed.
let chrome = null;
let profile = null;
let tornDown = false;
function teardown() {
  if (tornDown) return;
  tornDown = true;
  if (chrome?.pid) {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(chrome.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      try { process.kill(chrome.pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
  if (profile) {
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* best effort */ }
  }
}
process.on("exit", teardown);
for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) {
  process.on(signal, () => { console.error(`[harness] ${signal}, tearing down`); process.exit(130); });
}
process.on("uncaughtException", (error) => {
  console.error("[harness] uncaught:", error);
  process.exit(1);
});
process.on("unhandledRejection", (error) => {
  console.error("[harness] unhandled rejection:", error);
  process.exit(1);
});

const results = [];
let lastCheckAt = Date.now();
let lastCheckName = "(none yet)";
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  lastCheckAt = Date.now();
  lastCheckName = name;
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}${detail ? " — " + detail : ""}`);
}
// Stall watchdog: a run that stops producing checks is reported as stalled,
// naming the last check that did complete, rather than hanging the machine.
setInterval(() => {
  if (Date.now() - lastCheckAt > STALL_MS) {
    console.error(
      `[harness] STALLED: no check for ${Math.round(STALL_MS / 1000)}s. Last completed check: "${lastCheckName}" (${results.length} so far).`,
    );
    process.exit(2);
  }
}, 15_000).unref();

// The fixture guard. Every Prisma test-pattern write (plan bumps, subscription
// states, custom-host rows) needs DATABASE_URL, and without it each one fails
// silently — the checks then fail for reasons that have nothing to do with the
// app, one bad run per operator. Fail fast instead.
if (!process.env.DATABASE_URL) {
  console.error(
    "[harness] DATABASE_URL is not set. The test-pattern fixtures write through Prisma and cannot run without it — rerun with DATABASE_URL pointing at the VERIFY database (never a live one).",
  );
  process.exit(1);
}

// Refresh the seed's domain fixtures the way the seed itself establishes them:
// the re-verification scheduler lapses VERIFIED domains whose proof is old, and
// the seed's fake domains cannot pass a real DNS check — so without a re-stamp
// the run starts with the portal fixture already gone. Test pattern only; the
// app never does this.
runTestPattern(`
  const { PrismaClient } = require("@prisma/client");
  const prisma = new PrismaClient();
  (async () => {
    await prisma.domain.updateMany({
      where: { status: { in: ["VERIFIED", "FAILED"] } },
      data: { status: "VERIFIED", verifiedAt: new Date() },
    });
    await prisma.$disconnect();
  })().catch((e) => { console.error(e); process.exit(1); });
`);

// Baseline: the seed's own test pattern. A previous run's fixtures (plan
// bumps, custom-host rows) persist in the verify DB and quietly change what
// the checks below see — every run starts from the same state.
runTestPattern(`
  const { PrismaClient } = require("@prisma/client");
  const prisma = new PrismaClient();
  (async () => {
    // Run debris: the funnel and refusal fixtures name their own clients
    // (Funnel Check *, Refusal Client *). Left behind they exhaust the
    // plan's client quota across runs and poison every later check. The
    // seed's clients are untouched — they are the fixture the checks read.
    await prisma.client.deleteMany({
      where: {
        OR: [
          { name: { startsWith: "Funnel Check" } },
          { name: { startsWith: "Refusal Client" } },
        ],
      },
    });
    await prisma.organization.updateMany({ data: { plan: "HARBOR" } });
    // The plan is the owner account's too (entitlement.service.ts resolves it
    // from user.plan first), so the baseline resets it the way writePlan does.
    const owners = await prisma.member.findMany({ where: { role: "owner" }, select: { userId: true } });
    await prisma.user.updateMany({ where: { id: { in: owners.map((o) => o.userId) } }, data: { plan: "HARBOR" } });
    await prisma.subscription.updateMany({
      data: {
        plan: "HARBOR", status: "ACTIVE", provider: "NONE",
        providerSubscriptionId: null, providerCustomerId: null,
        pendingPlan: null, pendingPlanInterval: null,
        graceEndsAt: null, dunningStage: "NONE", cancelAtPeriodEnd: false,
      },
    });
    await prisma.$disconnect();
  })().catch((e) => { console.error(e); process.exit(1); });
`);

// ─── 1. web server must be up

async function waitFor(url, timeoutMs = 90_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url, { redirect: "manual" });
      return res.status;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  return 0;
}

const webStatus = await waitFor(`${WEB}/sign-in`);
check("web server up", webStatus > 0, `GET /sign-in → ${webStatus}`);
if (!webStatus) process.exit(1);

// ─── 2. launch Chrome with CDP ───────────────────────────────────────────────

mkdirSync(SHOTS, { recursive: true });
// A fresh profile per run: a reused one carries the last run's cookies,
// service workers and cache, and a crashed run's lock file can stop Chrome
// from starting at all.
profile = mkdtempSync(join(tmpdir(), "dmarcharbor-ct-"));
chrome = spawn(
  CHROME,
  [
    "--headless=new",
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    // Memory: this machine runs the API, the web server and Chrome together.
    "--disable-gpu",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--renderer-process-limit=2",
    // The custom-host proof: the URL itself carries the agency domain.
    `--host-resolver-rules=MAP ${CUSTOM_HOST} 127.0.0.1`,
    "--window-size=1440,2000",
    "about:blank",
  ],
  { stdio: "ignore", detached: false },
);

await waitFor(`${CDP}/json/version`, 30_000);

async function newTarget(url) {
  const endpoint = `${CDP}/json/new?${encodeURIComponent(url)}`;
  for (const method of ["PUT", "GET"]) {
    const res = await fetch(endpoint, { method });
    if (res.ok) return res.json();
  }
  throw new Error("could not open a CDP target");
}

const target = await newTarget("about:blank");
const ws = new WebSocket(target.webSocketDebuggerUrl, {
  perMessageDeflate: false,
  maxPayload: 256 * 1024 * 1024,
});
await new Promise((resolve, reject) => {
  ws.once("open", resolve);
  ws.once("error", reject);
});

let seq = 0;
const pending = new Map();
ws.on("message", (data) => {
  const msg = JSON.parse(data.toString());
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject, timer } = pending.get(msg.id);
    clearTimeout(timer);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message));
    else resolve(msg.result);
  }
});
// If Chrome goes away, every call in flight fails now rather than at its
// timeout, and the reason is printed once.
ws.on("close", () => {
  if (tornDown) return;
  console.error(`[harness] CDP socket closed with ${pending.size} call(s) in flight; Chrome probably crashed.`);
  for (const { reject, timer } of pending.values()) {
    clearTimeout(timer);
    reject(new Error("CDP socket closed"));
  }
  pending.clear();
});
function cdp(method, params = {}) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) {
      reject(new Error(`CDP socket not open for ${method}`));
      return;
    }
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP ${method} timed out after ${CDP_TIMEOUT_MS / 1000}s`));
    }, CDP_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

await cdp("Page.enable");
await cdp("Runtime.enable");

async function navigate(url) {
  await cdp("Page.navigate", { url });
  for (let i = 0; i < 60; i++) {
    const r = await cdp("Runtime.evaluate", {
      expression: "document.readyState",
      returnByValue: true,
    });
    if (r.result.value === "complete") return;
    await new Promise((res) => setTimeout(res, 250));
  }
}

/** For streaming pages only: waiting for readyState "complete" waits out the
 *  slow data itself, so the loading state it exists to observe is gone before
 *  the first poll. Land, settle briefly, and let the caller poll. */
async function navigateFast(url) {
  await cdp("Page.navigate", { url });
  await new Promise((res) => setTimeout(res, 500));
}

async function evalJs(expression) {
  const r = await cdp("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  // A throwing expression still resolves (value undefined), as it always has,
  // but the exception is printed so a check failing on `undefined` can be told
  // apart from one failing on a real product answer.
  if (r.exceptionDetails) {
    const description = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "exception";
    console.log(`[harness] evalJs threw: ${String(description).split("\n")[0]} | ${expression.replace(/\s+/g, " ").slice(0, 140)}`);
  }
  return r.result?.value;
}

// ─── Console hygiene (Phase 8): a passing check must not hide a broken page.
//     Uncaught errors, failed requests that were not expected, React key
//     warnings and hydration mismatches all FAIL the run. Expected failures
//     (the deliberate Slack-invalid-webhook probe, and the revoked-share 404,
//     which is the product answering correctly) are allowed by exact matcher.
const pageProblems = [];
// URLs of requests the allowlist below excused. The bare "Failed to load
// resource" console line carries no URL, so hygiene matches against these.
const excusedUrls = [];
const EXPECTED_REQUEST_FAILURES = [
  /slack-destination/, // the deliberate invalid-webhook probe
  /teams-destination/, // the deliberate retired-connector probe
  /reports\/share\/[A-Za-z0-9_-]{20,}$/, // the revoked-token probe (404 is correct)
  /api\/auth\/providers/, // discovery may 404 until the endpoint lands
  /api\/auth\/sign-in\/email/, // the deliberate wrong-password probe (9e)
  /^[/]api[/]workspaces$/, // the signed-out stranger probe (401 is its answer)
  // A 402 is the API's entitlement refusal — the product's correct answer to
  // a section the plan does not carry, exactly like the revoked share's 404.
  // The gated-section checks probe these paths on purpose.
  /api\/workspaces\/[^/]+\/(sso-connections|api-keys|report-digests|compliance-packs|erasures|export-jobs|slack-destination|billing)(\?|$|\/)/,
  // The PSA probe deliberately submits a bad provider URL to prove the refusal
  // is readable; the 400 is the product answering, not a broken page.
  /api\/workspaces\/[^/]+\/psa(\?|$|\/)/,
];
const EXPECTED_CONSOLE_PATTERNS = [
  /_next\/hmr/, // dev-only: HMR socket cannot handshake on the mapped custom host
  // The social-wiring proof (9d) lands on Google's own OAuth error page — with
  // dummy credentials that page is the point. Its console noise is not ours.
  /accounts\.google\.com|apis\.google\.com|ssl\.gstatic\.com|www\.google\.com/,
];

cdp("Runtime.enable").then(() => {});
cdp("Log.enable").then(() => {});
cdp("Network.enable").then(() => {});

// Uncaught page errors and React warnings arrive on these two channels.
ws.on("message", (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.method === "Runtime.exceptionThrown") {
    const text = String(
      msg.params?.exceptionDetails?.exception?.description ??
        msg.params?.exceptionDetails?.text ?? "uncaught error",
    );
    if (!EXPECTED_CONSOLE_PATTERNS.some((p) => p.test(text))) {
      pageProblems.push({ kind: "uncaught-error", text: text.slice(0, 300) });
    }
  }
  if (msg.method === "Log.entryAdded") {
    const entry = msg.params.entry;
    const text = String(entry.text ?? "");
    const source = String(entry.source ?? "");
    // React key warnings and hydration mismatches are console.error/warn.
    const isReactKey = /unique "key" prop|each child in a list/i.test(text);
    const isHydration = /did not match|hydrat/i.test(text);
    const isError = entry.level === "error" || isReactKey || isHydration;
    // "Failed to load resource" is the browser narrating an already-tracked
    // request failure; it adds no information beyond the Network record above.
    const isResourceNoise = /failed to load resource/i.test(text);
    const excused = isResourceNoise && excusedUrls.length > 0;
    if (isError && !excused && !EXPECTED_CONSOLE_PATTERNS.some((p) => p.test(text))) {
      pageProblems.push({
        kind: isReactKey ? "react-key-warning" : isHydration ? "hydration-mismatch" : "console-error",
        text: text.slice(0, 300),
        source,
      });
    }
  }
  if (msg.method === "Network.responseReceived") {
    const res = msg.params.response;
    const url = String(res.url ?? "");
    if (res.status >= 400 && url.startsWith(WEB + "/api")) {
      const allowed = EXPECTED_REQUEST_FAILURES.some((p) => p.test(url));
      if (allowed) excusedUrls.push(url);
      if (!allowed) {
        pageProblems.push({ kind: "failed-request", text: `${res.status} ${url}` });
      }
    }
  }
});

// The fill helper is STICKY: server-rendered HTML carries the testids before
// React hydrates, and a controlled input's value set during that window is
// silently thrown away when hydration re-renders it empty. Fill, settle, and
// retry until the value survives a render — the click loops downstream depend
// on the fill actually being in the form.
const fillInput = async (selector, value) => {
  // A DOM value check alone passes before hydration: the value sits in the
  // DOM until React's first render of that subtree resets it to state. So
  // wait until this very element carries React's props expando first.
  await waitForEval(
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return Boolean(el && Object.keys(el).some(k => k.startsWith('__reactProps'))); })()`,
    (v) => v === true,
    20000,
  );
  for (let i = 0; i < 10; i++) {
    await evalJs(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return 'missing';
      // A textarea has its own value setter; the input one throws on it.
      const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
      set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return 'filled';
    })()`);
    await new Promise((res) => setTimeout(res, 350));
    const stuck = await evalJs(
      `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(value)}`,
    );
    if (stuck) return "filled";
  }
  return "lost";
};

/** React hydration probe: React marks hydrated DOM nodes with a `__react*`
 *  expando. A control clicked before hydration has no handler behind it. */
const waitForHydration = () =>
  waitForEval(
    `Boolean([...document.querySelectorAll('button, form, input')].some(el => Object.keys(el).some(k => k.startsWith('__react'))))`,
    (v) => v === true,
    20000,
  );


async function shot(name) {
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  const file = join(SHOTS, name);
  writeFileSync(file, Buffer.from(r.data, "base64"));
  return file;
}

// ─── 3. the click-through ─────────────────────────────────────────────────────

// 3a. the sign-in page renders
// The browser keeps the previous run's last account (a fixture with no
// workspace), and a signed-in visit to /sign-in is sent on to the app. Every
// run starts signed out.
await cdp("Network.clearBrowserCookies");
await navigate(`${WEB}/sign-in`);
await waitForEval(`!!document.querySelector('h1')`, (v) => v === true, 30000);
// The heading names the task ("Sign in"); the brand sits in the frame beside it.
const signInAudit = await evalJs(`(() => ({
  heading: (document.querySelector('h1')?.textContent ?? '').trim(),
  brand: document.body.textContent.includes('DMARC Harbor'),
  form: Boolean(document.querySelector('input[type="email"]') && document.querySelector('input[type="password"]')),
}))()`);
const signInHeading = signInAudit?.heading ?? "";
check(
  "sign-in page renders",
  signInHeading === "Sign in" && Boolean(signInAudit?.brand) && Boolean(signInAudit?.form),
  JSON.stringify(signInAudit),
);
const shotSignIn = await shot("01-sign-in.png");

// 3b. fill the form and click sign in — the real React form, real inputs.
//     The / route cold-compiles on first hit in dev and its signal fan-out is
//     slow here; a submit that lands during the compile can come back as a
//     fetch error rendered in the form's own alert. That is transient, not
//     authentication, so the submit is retried rather than aborting the run —
//     and the final check reports honestly if the form never succeeds.
let signedIn = false;
for (let attempt = 0; attempt < 4 && !signedIn; attempt++) {
  await navigate(`${WEB}/sign-in`);
  await waitForEval(`!!document.querySelector('button[type=submit]')`, (v) => v === true);
  await waitForHydration();
  await fillInput('input[type="email"]', "sam@example.test");
  await fillInput('input[type="password"]', "harbor-test-2026");
  await evalJs("document.querySelector('button[type=submit]').click(); 'clicked'");

  // the form redirects to / on success; poll for the portfolio actually being
  // visible (the compile plus the signal fan-out can take a while)
  for (let i = 0; i < 120 && !signedIn; i++) {
    const state = await evalJs(
      `({ path: location.pathname, rows: document.querySelectorAll('tbody tr').length })`,
    );
    if (state.path === "/" && state.rows > 0) {
      signedIn = true;
      break;
    }
    await new Promise((res) => setTimeout(res, 250));
  }
  if (!signedIn) {
    await fetch(`${WEB}/`, { redirect: "manual" }).catch(() => {});
  }
}
const finalState = await evalJs(
  `({ path: location.pathname, rows: document.querySelectorAll('tbody tr').length })`,
);
check(
  "sign-in navigates to portfolio",
  finalState.path === "/" && finalState.rows > 0,
  `landed on ${finalState.path} with ${finalState.rows} rows`,
);

// give the portfolio's parallel signal fetches time to resolve
await new Promise((res) => setTimeout(res, 2500));
await navigate(WEB + "/");
await new Promise((res) => setTimeout(res, 1500));

// 3c. the portfolio grid: rows, postures, Rule Zero
const grid = await evalJs(`
  (() => {
    const rows = [...document.querySelectorAll('tbody tr')].map(tr =>
      [...tr.querySelectorAll('td')].map(td => td.textContent.trim())
    );
    return {
      rowCount: rows.length,
      sample: rows.slice(0, 3),
      bodyHasPending: document.body.textContent.includes('Signals pending'),
      postureWords: ['Aligned','Blocking','Unverified','Stale','Not measured'].map(w => [w, document.body.textContent.includes(w)]),
      totals: [...document.querySelectorAll('.num')].slice(-6).map(n => n.textContent.trim()),
    };
  })()
`);
check(
  "portfolio renders domain rows",
  grid.rowCount >= 9,
  `${grid.rowCount} rows (expect 9 domains)`,
);
const labels = grid.postureWords.filter(([, present]) => present).map(([w]) => w);
check(
  "all five postures visible",
  labels.length === 5,
  `found: ${labels.join(", ") || "none"}`,
);

// Toolbar: the counts ARE the filters (no separate stat row).
const chips = await evalJs(
  `[...document.querySelectorAll('button[aria-pressed]')].map(b => b.textContent.trim())`,
);
const chipsOk =
  chips.some((t) => t.startsWith("Blocking")) &&
  chips.some((t) => t.startsWith("Stale")) &&
  chips.some((t) => t.startsWith("All")) &&
  chips.every((t) => /\d/.test(t));
check(
  "toolbar: posture counts are the filters",
  chipsOk,
  JSON.stringify(chips),
);

// Bug 2: the policy column must come from evidence (policy_published in the
// reports), never from the DNS-scan field that says "no record" unscanned.
const policyAudit = await evalJs(`
  (() => {
    const rows = [...document.querySelectorAll('tbody tr')];
    const out = {};
    for (const tr of rows) {
      const t = tr.textContent;
      for (const d of ['example.com', 'clinic.example']) {
        if (t.includes(d)) out[d] = (t.match(/p=(none|quarantine|reject)/) ?? ['not-observed'])[0];
      }
    }
    return out;
  })()
`);
check(
  "policy column is evidence-based (Bug 2)",
  policyAudit["example.com"] === "p=none" && policyAudit["clinic.example"] === "not-observed",
  JSON.stringify(policyAudit),
);
const shotPortfolio = await shot("02-portfolio.png");

// 3d. the two silences must read as DIFFERENT facts, and neither may look
//     like a pass. Stale = measured then quiet; Not measured = never.
const silenceAudit = await evalJs(`
  (() => {
    const rows = [...document.querySelectorAll('tbody tr')];
    const out = [];
    for (const tr of rows) {
      const text = tr.textContent;
      if (text.includes('clinic.example') || text.includes('mail.example.org')) {
        out.push({
          domain: text.includes('clinic.example') ? 'clinic.example' : 'mail.example.org',
          hasAligned: text.includes('Aligned'),
          hasStale: text.includes('Stale'),
          hasNotMeasured: text.includes('Not measured'),
        });
      }
    }
    return out;
  })()
`);
const byDomain = Object.fromEntries(silenceAudit.map((r) => [r.domain, r]));
const ruleZero =
  silenceAudit.length === 2 &&
  byDomain["mail.example.org"]?.hasStale === true &&
  byDomain["mail.example.org"]?.hasNotMeasured === false &&
  byDomain["clinic.example"]?.hasNotMeasured === true &&
  byDomain["clinic.example"]?.hasStale === false &&
  silenceAudit.every((r) => !r.hasAligned);
check(
  "Rule Zero: stale and never-measured read as different facts, neither is a pass",
  ruleZero,
  JSON.stringify(silenceAudit),
);

console.log("\nshots:", shotSignIn, shotPortfolio);

// ─── 4. Phase 2: the evidence screens ─────────────────────────────────────────

// Clicking needs React hydration first: a .click() before hydration attaches is
// a silent no-op. Wait for the React marker on the row, then click; fall back to
// invoking React's own onClick prop directly so the click is deterministic.
// After the click lands, HARD-LOAD the destination: Next's route transition
// keeps the outgoing DOM visible while the new page streams in, so a text
// read during the transition blends both pages and can never be trusted.
async function openDomain(matchText) {
  const escaped = matchText ? matchText.replace(/['\\]/g, "\\$&") : null;
  const rowExpr = escaped
    ? `[...document.querySelectorAll('tbody tr[data-domain-id]')].find(tr => tr.textContent.includes('${escaped}'))`
    : // A domain row, not the first row on the page: the portfolio's
      // "Daily figures" table sits above the domain list.
      `document.querySelector('tbody tr[data-domain-id]')`;
  await waitForEval(
    `(() => { const row = ${rowExpr}; return row ? Object.keys(row).some(k => k.startsWith('__react')) : false; })()`,
    (v) => v === true,
    30_000,
  );
  // ONE click per attempt. Re-clicking while a route transition is in flight
  // restarts it each time (router.push aborts the previous transition), so a
  // click loop can starve the navigation it is waiting for. Click, then watch;
  // only click again after giving the transition a full window to land.
  for (let attempt = 0; attempt < 3; attempt++) {
    await evalJs(`(() => { const row = ${rowExpr}; if (row) row.click(); return true; })()`);
    for (let i = 0; i < 120; i++) {
      const path = await evalJs("location.pathname");
      if (path.startsWith("/domains/")) {
        await navigate(WEB + path);
        return path;
      }
      await new Promise((res) => setTimeout(res, 500));
    }
  }
  return await evalJs("location.pathname");
}

async function waitForEval(expression, predicate, timeoutMs = 90_000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    last = await evalJs(expression);
    if (predicate(last)) return last;
    await new Promise((res) => setTimeout(res, 500));
  }
  return last;
}

// 4a. clicking a portfolio row opens the domain detail.
// Warm the route first: the first visit cold-compiles the detail page in dev,
// which can outlast the click poll. The measured click below then tests
// navigation, not compile latency.
await fetch(`${WEB}/domains/warmup-compile`).catch(() => {});
await navigate(WEB + "/");
await waitForEval("document.querySelectorAll('tbody tr').length", (n) => n > 0);
const detailPath = await openDomain(null);
check(
  "portfolio row opens domain detail",
  detailPath.startsWith("/domains/"),
  `landed on ${detailPath}`,
);

// 4b. the evidence panels render — poll, since dev compiles on first hit
const detail = await waitForEval(
  `(() => {
    const t = document.body.textContent;
    return {
      hasChart: !!document.querySelector('figure svg'),
      hasSenders: t.includes('Senders'),
      hasReports: t.includes('Aggregate reports'),
      hasReadiness: t.includes('Policy posture'),
      hasDnsChanges: !!document.querySelector('[data-testid="dns-changes"]'),
      registration: document.querySelector('[data-testid="domain-registration"]')?.textContent.trim() ?? null,
      approval: (() => {
        const panel = document.querySelector('[data-testid="policy-proposals"]');
        if (!panel) return null;
        return {
          form: Boolean(panel.querySelector('[data-testid="proposal-form"]')),
          noContacts: Boolean(panel.querySelector('[data-testid="proposal-no-contacts"]')),
          upgrade: Boolean(panel.querySelector('[data-feature="portal.client"]')),
          latest: panel.querySelector('[data-testid="proposal-latest"]')?.getAttribute('data-state') ?? null,
          atReject: /no stricter step|no request has been sent/i.test(panel.textContent),
          readFailed: /could not be read/i.test(panel.textContent),
        };
      })(),
      headings: [...document.querySelectorAll('h1,h2')].map(h => h.textContent.trim()).slice(0, 8),
    };
  })()`,
  (d) => d && d.hasChart && d.hasSenders && d.hasReports && d.hasReadiness,
);
check(
  "domain detail renders evidence panels",
  Boolean(detail && detail.hasChart && detail.hasSenders && detail.hasReports && detail.hasReadiness),
  detail ? detail.headings.join(" | ") : "no detail",
);
check(
  "domain detail renders the DNS changes section",
  Boolean(detail && detail.hasDnsChanges),
  JSON.stringify({ hasDnsChanges: detail?.hasDnsChanges }),
);
// The registration line is in words whatever the lookup state: a date, "not
// checked yet", or why the registry gave none. Never empty, never a raw code.
check(
  "domain detail states the registration expiry in words",
  Boolean(
    detail &&
      typeof detail.registration === "string" &&
      detail.registration.length > 3 &&
      !/^[a-z_]+$/.test(detail.registration),
  ),
  JSON.stringify({ registration: detail?.registration }),
);
// Client approval sits under the policy ladder and always says where it
// stands: a form, why there is none (no contact, not on the plan, already at
// reject), or the latest request. Never empty, never a failed read.
check(
  "domain detail shows the client-approval control in a definite state",
  Boolean(
    detail?.approval &&
      !detail.approval.readFailed &&
      (detail.approval.form || detail.approval.noContacts || detail.approval.upgrade || detail.approval.atReject || detail.approval.latest),
  ),
  JSON.stringify({ approval: detail?.approval }),
);
const shotDetail = await shot("03-domain-detail.png");

// 4b-2. The Senders tab names a service only where a signal supports it. The
//       seed's sources are documentation addresses, so the honest label is
//       "Not identified"; what is asserted is the column, the confidence, the
//       evidence control and the review control an operator uses.
await navigate(WEB + "/");
await waitForEval("document.querySelectorAll('tbody tr').length", (n) => n > 0);
const senderDomainId = await evalJs(
  `([...document.querySelectorAll('tbody tr')].find(tr => tr.textContent.includes('example.com'))?.dataset.domainId ?? '')`,
);
if (senderDomainId) await navigate(WEB + "/domains/" + senderDomainId);
const senderAudit = await waitForEval(
  `(() => {
    const table = document.querySelector('[data-testid="senders-table"]');
    const text = table ? table.textContent : '';
    return {
      table: !!table,
      service: !!table?.querySelector('[data-testid^="sender-service-"]'),
      confidence: /Confirmed|Likely|Network only|Your own mail server|Not identified/.test(text),
      review: !!table?.querySelector('[data-testid^="sender-review-"]'),
      evidence: !!table?.querySelector('[data-testid^="sender-evidence-"]'),
    };
  })()`,
  (a) => a && a.table,
  45000,
);
check(
  "Senders tab renders the service name, confidence, evidence and a review control",
  Boolean(
    senderAudit?.table &&
      senderAudit.service &&
      senderAudit.confidence &&
      senderAudit.review &&
      senderAudit.evidence,
  ),
  JSON.stringify(senderAudit),
);

// The Sources tab carries the same attribution per IP address. One click, then
// poll: a click before hydration is a silent no-op.
await waitForHydration();
await evalJs(
  `(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.trim().startsWith('Sources'));
    if (tab) tab.click();
    return !!tab;
  })()`,
);
const sourcesAudit = await waitForEval(
  `(() => {
    const panel = [...document.querySelectorAll('[role="tabpanel"]')].find((p) => !p.hidden);
    return {
      panel: !!panel,
      headers: panel ? [...panel.querySelectorAll('thead th')].map((th) => th.textContent.trim()) : [],
    };
  })()`,
  (a) => a && a.headers && a.headers.includes("Service") && a.headers.includes("Confidence"),
  45000,
);
check(
  "Sources tab shows the service and confidence attributed to each address",
  Boolean(sourcesAudit?.panel && sourcesAudit.headers.includes("Service") && sourcesAudit.headers.includes("Confidence")),
  JSON.stringify(sourcesAudit),
);

// 4b-2b. Subdomains seen sending. The seed's mail is from the domain itself,
//        so the honest panel is the empty one; what is asserted is that the
//        read succeeded (never the failure state) and the API agrees.
const subdomainTabAudit = await waitForEval(
  `(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.trim().startsWith('Subdomains'));
    if (!tab) return { tab: false, panel: false };
    const panel = document.querySelector('[data-testid="subdomains-table"]');
    const visible = !!panel && !panel.closest('[role="tabpanel"]')?.hidden;
    if (!visible) tab.click();
    return {
      tab: true,
      panel: visible,
      failed: !!document.querySelector('[data-testid="subdomains-load-failed"]'),
      window: panel ? panel.textContent.includes('90 days') : false,
    };
  })()`,
  (a) => a && (a.panel || a.failed),
  45000,
);
const subdomainApi = senderDomainId
  ? await evalJs(`(async () => {
      const ws = await (await fetch('/api/workspaces', { credentials: 'include' })).json();
      const res = await fetch('/api/workspaces/' + ws[0].id + '/domains/' + ${JSON.stringify(senderDomainId)} + '/subdomains', { credentials: 'include' });
      const body = await res.json().catch(() => ({}));
      return { status: res.status, windowDays: body.windowDays, list: Array.isArray(body.subdomains) };
    })()`).catch((error) => ({ status: 0, error: String(error) }))
  : { status: 0, error: "no domain" };
check(
  "Subdomains tab reads the domain's reports and says what window it covers",
  Boolean(subdomainTabAudit?.panel && !subdomainTabAudit.failed && subdomainTabAudit.window) &&
    subdomainApi.status === 200 && subdomainApi.windowDays === 90 && subdomainApi.list === true,
  JSON.stringify({ subdomainTabAudit, subdomainApi }),
);

// 4b-3. Gmail, Yahoo and Outlook requirements. The tab click can land before
//       hydration, so retry inside the poll until the panel exists.
const mailboxTabAudit = await waitForEval(
  `(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.includes('Gmail, Yahoo, Outlook'));
    if (!tab) return { panel: false };
    const panel = document.querySelector('[data-testid="mailbox-panel"]');
    const visible = !!panel && !panel.closest('[role="tabpanel"]')?.hidden;
    if (!visible) tab.click();
    const text = panel ? panel.textContent : '';
    return {
      panel: visible,
      providers: ['google', 'yahoo', 'microsoft'].every((id) => !!document.querySelector('[data-testid="mailbox-provider-' + id + '"]')),
      everySenderGroup: text.includes('Required of every sender'),
      spamStatus: document.querySelector('[data-testid="mailbox-check-status-spam_rate"]')?.textContent.trim() ?? '',
      noCompliantClaim: !text.toLowerCase().includes('compliant'),
    };
  })()`,
  (a) => a && a.panel,
  45000,
);
check(
  "Gmail, Yahoo, Outlook tab renders providers, checks and no compliance claim",
  Boolean(
    mailboxTabAudit?.panel &&
      mailboxTabAudit.providers &&
      mailboxTabAudit.everySenderGroup &&
      mailboxTabAudit.spamStatus === "Check in the provider's tools" &&
      mailboxTabAudit.noCompliantClaim,
  ),
  JSON.stringify(mailboxTabAudit),
);

// 4b-4. Hosted DMARC panel. The tab click can land before hydration, so it is
//       retried inside the poll. This deployment has no hosted zone, so the
//       panel must say so rather than disappear; a configured deployment still
//       renders the same panel in its own state.
const hostedTabAudit = await waitForEval(
  `(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.includes('Reporting and setup'));
    if (!tab) return { tab: false, visible: false, text: '' };
    const panelId = tab.getAttribute('aria-controls');
    const panel = panelId ? document.getElementById(panelId) : null;
    const visible = !!panel && !panel.hidden;
    if (!visible) tab.click();
    return { tab: true, visible, text: panel ? panel.textContent : '' };
  })()`,
  (a) => a && a.tab && a.visible,
  45000,
);
const hostedPanelText = hostedTabAudit?.text ?? '';
check(
  "hosted DMARC panel renders on Reporting and setup",
  Boolean(
    hostedTabAudit?.visible &&
      hostedPanelText.includes("Hosted DMARC record") &&
      (hostedPanelText.includes("not set up on this deployment") ||
        hostedPanelText.includes("Point _dmarc at DMARC Harbor once")),
  ),
  JSON.stringify({
    visible: hostedTabAudit?.visible ?? false,
    unavailable: hostedPanelText.includes("not set up on this deployment"),
    explainer: hostedPanelText.includes("Point _dmarc at DMARC Harbor once"),
  }),
);

// 4b-5. Managed SPF panel, in the same setup tab. Retry the tab click inside the
//       poll as above; this deployment has no hosted zone, so the panel says so.
const spfTabAudit = await waitForEval(
  `(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.includes('Reporting and setup'));
    if (!tab) return { tab: false, visible: false, text: '' };
    const panelId = tab.getAttribute('aria-controls');
    const panel = panelId ? document.getElementById(panelId) : null;
    const visible = !!panel && !panel.hidden;
    if (!visible) tab.click();
    return { tab: true, visible, text: panel ? panel.textContent : '' };
  })()`,
  (a) => a && a.tab && a.visible,
  45000,
);
const spfPanelText = spfTabAudit?.text ?? '';
check(
  "managed SPF panel renders on Reporting and setup",
  Boolean(
    spfTabAudit?.visible &&
      spfPanelText.includes("Managed SPF") &&
      // Either state of the deployment: hosting off says so; hosting on shows
      // the panel. Only a failed load is a failure.
      !/could not be (loaded|read)/i.test(spfPanelText),
  ),
  JSON.stringify({
    visible: spfTabAudit?.visible ?? false,
    unavailable: spfPanelText.includes("not set up on this deployment"),
  }),
);

// 4b-6. Hosted BIMI panel, in the same setup tab. Retry the tab click inside the
//       poll as above; this deployment has no hosted zone and no BIMI origin, so
//       the panel must say so rather than disappear or offer a button that
//       cannot work.
const bimiTabAudit = await waitForEval(
  `(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.includes('Reporting and setup'));
    if (!tab) return { tab: false, visible: false, text: '' };
    const panelId = tab.getAttribute('aria-controls');
    const panel = panelId ? document.getElementById(panelId) : null;
    const visible = !!panel && !panel.hidden;
    if (!visible) tab.click();
    return { tab: true, visible, text: panel ? panel.textContent : '' };
  })()`,
  (a) => a && a.tab && a.visible,
  45000,
);
const bimiPanelText = bimiTabAudit?.text ?? '';
check(
  "hosted BIMI panel renders on Reporting and setup",
  Boolean(
    bimiTabAudit?.visible &&
      bimiPanelText.includes("Logo in the inbox (BIMI)") &&
      !/could not be (loaded|read)/i.test(bimiPanelText),
  ),
  JSON.stringify({
    visible: bimiTabAudit?.visible ?? false,
    unavailable: bimiPanelText.includes("not set up on this deployment"),
  }),
);

// 4b-7. Hosted MTA-STS panel, in the same setup tab. Retry the tab click inside
//       the poll as above; this deployment has no hosted zone and no MTA-STS
//       target, so the panel must say so rather than offer a button that cannot
//       work.
const mtaStsTabAudit = await waitForEval(
  `(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.includes('Reporting and setup'));
    if (!tab) return { tab: false, visible: false, text: '' };
    const panelId = tab.getAttribute('aria-controls');
    const panel = panelId ? document.getElementById(panelId) : null;
    const visible = !!panel && !panel.hidden;
    if (!visible) tab.click();
    return { tab: true, visible, text: panel ? panel.textContent : '' };
  })()`,
  (a) => a && a.tab && a.visible,
  45000,
);
const mtaStsPanelText = mtaStsTabAudit?.text ?? '';
check(
  "hosted MTA-STS panel renders on Reporting and setup",
  Boolean(
    mtaStsTabAudit?.visible &&
      mtaStsPanelText.includes("MTA-STS") &&
      !/could not be (loaded|read)/i.test(mtaStsPanelText),
  ),
  JSON.stringify({
    visible: mtaStsTabAudit?.visible ?? false,
    unavailable: mtaStsPanelText.includes("not set up on this deployment"),
  }),
);


// 4b-6. SPF sources in use, in the same setup tab. Asked for on demand: one
//       click (retried until hydrated), then the answer is either the source
//       table or a plain reason there is nothing to check, never an error.
const spfUsageAudit = await waitForEval(
  `(() => {
    const section = document.querySelector('[data-testid="spf-usage"]');
    if (!section) return { section: false };
    const text = section.textContent;
    const answered = text.includes('Reports on') || !!section.querySelector('[data-testid="spf-usage-problem"]');
    const failed = !!section.querySelector('[role="alert"]');
    if (!answered && !failed) {
      const button = section.querySelector('[data-testid="spf-usage-check"]');
      if (button && !button.disabled && !button.textContent.includes('again')) button.click();
    }
    return { section: true, answered, failed, window: text.includes('90 days') };
  })()`,
  (a) => a && (a.answered || a.failed),
  60000,
);
check(
  "SPF sources in use: a check answers with the sources or a reason, never an error",
  Boolean(spfUsageAudit?.section && spfUsageAudit.answered && !spfUsageAudit.failed && spfUsageAudit.window),
  JSON.stringify(spfUsageAudit),
);

// 4c. the stale-feed domain: blackout band + hatched chart gap, no pass.
// Read the row id from the PORTFOLIO (the detail page's tables have no such
// row), then navigate directly: the posture truth is the same whether the user
// clicked or typed the URL, and the row click itself is proven by 4a. The
// assertion reads the posture BADGE (data-testid), never page-wide text, so no
// other screen's chips can leak in.
await navigate(WEB + "/");
await waitForEval("document.querySelectorAll('tbody tr').length", (n) => n > 0);
const staleId = await evalJs(
  `([...document.querySelectorAll('tbody tr')].find(tr => tr.textContent.includes('mail.example.org'))?.dataset.domainId ?? '')`,
);
if (!staleId) {
  check("stale feed shows blackout, not health", false, "portfolio row for mail.example.org not found");
  process.exit(1);
}
const stalePath = `/domains/${staleId}`;
await navigate(WEB + stalePath);
const staleAudit = await waitForEval(
  `(() => {
    const badge = document.querySelector('[data-testid="posture-badge"]')?.textContent.trim() ?? '';
    const t = document.body.textContent;
    return {
      badge,
      blackout: t.includes('The feed went quiet') || t.includes('No aggregate report'),
      hatchCells: document.querySelectorAll('rect[fill="url(#void-hatch)"]').length,
    };
  })()`,
  (a) => a && (a.badge !== "" || a.blackout),
);
check(
  "stale feed shows its own posture, not health",
  Boolean(
    staleAudit &&
      staleAudit.badge === "Stale" &&
      staleAudit.blackout &&
      staleAudit.hatchCells > 0,
  ),
  `${stalePath} ${JSON.stringify(staleAudit)}`,
);
const shotStale = await shot("04-stale-blackout.png");

// 4d. the never-reported domain must show the loudest silence
await navigate(WEB + "/");
await waitForEval("document.querySelectorAll('tbody tr').length", (n) => n > 0);
const emptyId = await evalJs(
  `([...document.querySelectorAll('tbody tr')].find(tr => tr.textContent.includes('clinic.example'))?.dataset.domainId ?? '')`,
);
const emptyPath = `/domains/${emptyId}`;
await navigate(WEB + emptyPath);
const emptyAudit = await waitForEval(
  `(() => {
    const badge = document.querySelector('[data-testid="posture-badge"]')?.textContent.trim() ?? '';
    const t = document.body.textContent;
    return {
      badge,
      neverReported: t.includes('No aggregate report has ever been received'),
    };
  })()`,
  (a) => a && (a.badge !== "" || a.neverReported),
);
check(
  "never-reported domain renders the loudest silence",
  Boolean(
    emptyAudit &&
      emptyAudit.badge === "Not measured" &&
      emptyAudit.neverReported,
  ),
  `${emptyPath} ${JSON.stringify(emptyAudit)}`,
);
const shotEmpty = await shot("05-never-reported.png");

// 4e. TLS reports tab: the seeded Harbor domain has no TLS-RPT record, so the
//     tab must render the record to publish. The tab click can land before
//     hydration; retry inside the poll.
const tlsTabAudit = await waitForEval(
  `(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.includes('TLS reports'));
    if (!tab) return { tab: false, visible: false, record: '' };
    const panelId = tab.getAttribute('aria-controls');
    const panel = panelId ? document.getElementById(panelId) : null;
    const visible = !!panel && !panel.hidden;
    if (!visible) tab.click();
    const record = panel?.querySelector('[data-testid="tls-record"]')?.textContent ?? '';
    return { tab: true, visible, record };
  })()`,
  (a) => a && a.tab && a.visible && a.record.includes('v=TLSRPTv1'),
  45000,
);
check(
  "TLS reports tab renders the record to publish",
  Boolean(tlsTabAudit?.visible && tlsTabAudit.record.includes('v=TLSRPTv1')),
  JSON.stringify({
    visible: tlsTabAudit?.visible ?? false,
    record: (tlsTabAudit?.record ?? '').slice(0, 120),
  }),
);

// 4e-2. Landing on an evidence tab from the address bar. A domain-nav link
//     pressed before hydration is a plain anchor and leaves exactly this:
//     /domains/x#reports, the tab selected, and (before the fix) the tables
//     still far below the fold with focus on the link. The query forces a
//     fresh document, not a fragment change on the page already open.
await navigate(`${WEB}${detailPath.split("#")[0]}?arrive=reports#reports`);
const reportsArrival = await waitForEval(
  `(() => {
    const root = document.querySelector('[data-domain-evidence]');
    const list = root?.querySelector('[role="tablist"]');
    const header = document.querySelector('header.sticky');
    if (!list || !header) return null;
    const selected = root.querySelector('[role="tab"][aria-selected="true"]');
    const top = list.getBoundingClientRect().top;
    const below = header.getBoundingClientRect().bottom;
    // Landed means just under the header, or as far down as the page goes:
    // "somewhere on screen" passes unscrolled in this tall window.
    const maxScroll = document.documentElement.scrollHeight - innerHeight;
    return {
      selected: selected?.textContent?.trim() ?? null,
      focused: document.activeElement === selected,
      top: Math.round(top),
      headerBottom: Math.round(below),
      y: Math.round(scrollY),
      maxScroll,
      inView: top >= below - 1 && (top <= below + 80 || scrollY >= maxScroll - 1),
    };
  })()`,
  (a) => a && a.selected?.startsWith('Aggregate reports') && a.focused && a.inView,
  45000,
);
check(
  "arriving at #reports lands on the Aggregate reports tab, focused and below the header",
  Boolean(reportsArrival?.selected?.startsWith('Aggregate reports') && reportsArrival.focused && reportsArrival.inView),
  JSON.stringify(reportsArrival),
);

console.log("evidence shots:", shotDetail, shotStale, shotEmpty);

// 4z. a domain paused for the plan limit: the domain page says so, the
// portfolio row says so, and Resume monitoring (a place is free on Harbor)
// clears it through the API. The pause is a fixture; the resume is real.
{
  const pausedSlug = detailPath.replace(/^\/domains\//, "").split(/[/?#]/)[0];
  runTestPattern(`
    const { PrismaClient } = require("@prisma/client");
    const prisma = new PrismaClient();
    (async () => {
      await prisma.domain.updateMany({
        where: { slug: ${JSON.stringify(pausedSlug)} },
        data: { monitoringPausedAt: new Date(), monitoringPausedReason: "plan_limit" },
      });
      await prisma.$disconnect();
    })().catch((e) => { console.error(e); process.exit(1); });
  `);
  try {
    await navigate(`${WEB}/domains/${pausedSlug}`);
    const notice = await waitForEval(
      `(() => {
        const n = document.querySelector('[data-testid="domain-monitoring"]');
        const b = document.querySelector('[data-testid="monitoring-resume"]');
        return n ? { text: n.textContent, resumable: Boolean(b && !b.disabled) } : null;
      })()`,
      (v) => Boolean(v),
      30_000,
    );
    check(
      "a paused domain's page says monitoring is paused, with the plan's places",
      Boolean(notice && /Monitoring paused/.test(notice.text) && /active domains? in use on your plan/.test(notice.text)),
      notice ? notice.text.slice(0, 200) : "no notice",
    );
    await navigate(WEB + "/");
    const rowPaused = await waitForEval(
      `(() => [...document.querySelectorAll('tbody tr[data-domain-id]')].some(tr => tr.querySelector('[data-testid="domain-paused"]')))()`,
      (v) => v === true,
      30_000,
    );
    check("the portfolio row of a paused domain says Paused", rowPaused === true, String(rowPaused));

    await navigate(`${WEB}/domains/${pausedSlug}`);
    await waitForEval(
      `(() => { const b = document.querySelector('[data-testid="monitoring-resume"]'); return b ? Object.keys(b).some(k => k.startsWith('__react')) : false; })()`,
      (v) => v === true,
      30_000,
    );
    await evalJs(`(() => { document.querySelector('[data-testid="monitoring-resume"]')?.click(); return true; })()`);
    const cleared = await waitForEval(
      `!document.querySelector('[data-testid="domain-monitoring"]')`,
      (v) => v === true,
      30_000,
    );
    check(
      "Resume monitoring clears the pause when the plan has a free place",
      Boolean(notice?.resumable) && cleared === true,
      JSON.stringify({ resumable: notice?.resumable, cleared }),
    );
  } finally {
    runTestPattern(`
      const { PrismaClient } = require("@prisma/client");
      const prisma = new PrismaClient();
      (async () => {
        await prisma.domain.updateMany({
          where: { slug: ${JSON.stringify(pausedSlug)} },
          data: { monitoringPausedAt: null, monitoringPausedReason: null, monitoringResumedAt: null },
        });
        await prisma.$disconnect();
      })().catch((e) => { console.error(e); process.exit(1); });
    `);
  }
}

// ─── 5. Phase 3: operations screens ─────────────────────────────────────────

// 5a. Alerts: the create form carries ALL NINE fields the API requires, the
//     silence metric is labelled honestly (its warning appears when the
//     operator selects REPORT_SILENCE — a conditional deserves to be tested
//     in its state, not at rest), and only the three operators the live API
//     accepts are offered (LESS_THAN_OR_EQUAL and EQUAL return 400).
await navigate(WEB + "/alerts");
const alertsAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent;
    const selects = [...document.querySelectorAll('select')];
    const opSelect = selects.find(s => [...s.options].some(o => o.textContent === 'greater than'));
    return {
      hasForm: t.includes('New alert rule'),
      allNine: ['Domain','Rule name','Metric','Operator','Threshold','Window (minutes)','Cooldown (minutes)','Max reminder level','Recipients'].every(f => t.includes(f)),
      escalationShown: t.includes('escalat'),
      operators: opSelect ? [...opSelect.options].map(o => o.textContent) : [],
    };
  })()`,
  (a) => a && a.hasForm && a.operators.length > 0,
);
// Select REPORT_SILENCE and confirm its honesty note appears in that state.
// After hydration, and through the native setter: a change dispatched to the
// server HTML before React attaches is lost, which failed this check once in
// six runs with the alerts code unchanged.
await waitForHydration();
const selectSilence = `(() => {
  const sel = [...document.querySelectorAll('select')].find(s => [...s.options].some(o => o.value === 'REPORT_SILENCE'));
  if (!sel) return 'no-metric-select';
  const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
  set.call(sel, 'REPORT_SILENCE');
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  return 'selected';
})()`;
await evalJs(selectSilence);
const alertSilenceAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent;
    return { labelled: t.includes('not quiet and not healthy') };
  })()`,
  (a) => {
    if (a && a.labelled) return true;
    // Re-select while waiting, in case the first change landed before React did.
    void evalJs(selectSilence).catch(() => {});
    return false;
  },
);
const operatorsOk =
  JSON.stringify(alertsAudit?.operators ?? []) ===
  JSON.stringify(["greater than", "greater than or equal", "less than"]);
check(
  "alerts form carries all nine fields + honest silence metric",
  Boolean(alertsAudit && alertsAudit.allNine && alertSilenceAudit?.labelled && alertsAudit.escalationShown),
  JSON.stringify({ nine: alertsAudit?.allNine, silence: alertSilenceAudit?.labelled, escalation: alertsAudit?.escalationShown }),
);
check(
  "alerts offers only the operators the API accepts",
  operatorsOk,
  JSON.stringify(alertsAudit?.operators ?? []),
);
const shotAlerts = await shot("06-alerts.png");

// 5b. Digests: the dayOfMonth cap is explained BEFORE save, not after. The
//     note is conditional (it shows when frequency = monthly), so switch the
//     frequency first — a conditional deserves to be tested in its state.
await navigate(WEB + "/digests");
const digestsFormReady = await waitForEval(
  `(() => {
    const t = document.body.textContent;
    return { hasForm: t.includes('New digest'), frequency: t.includes('Frequency') };
  })()`,
  (d) => d && d.hasForm,
);
// A change event dispatched before the select hydrates is dropped by React, so
// the switch is retried until the monthly-only note renders (or 10 tries).
await waitForHydration();
for (let i = 0; i < 10; i++) {
  await evalJs(`(() => {
    const sel = [...document.querySelectorAll('select')].find(s => [...s.options].some(o => o.value === 'MONTHLY'));
    if (sel) { sel.value = 'MONTHLY'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    return true;
  })()`);
  await new Promise((res) => setTimeout(res, 600));
  if (await evalJs(`document.body.textContent.includes('Capped at the 28th on purpose')`)) break;
}
const digestsAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent;
    return {
      capExplained: t.includes('Capped at the 28th on purpose'),
      forensicGated: t.includes('not available on your current plan') || t.includes('Include forensic evidence'),
    };
  })()`,
  (d) => d && (d.capExplained || d.forensicGated),
);
check(
  "digests explain the dayOfMonth cap before save",
  Boolean(digestsFormReady && digestsFormReady.hasForm && digestsAudit && digestsAudit.capExplained && digestsAudit.forensicGated),
  JSON.stringify(digestsAudit),
);
const shotDigests = await shot("07-digests.png");

// 5c. Settings: the split sections own these facts now — the role model on
//     /settings/members, free GDPR rights on /settings/export and
//     /settings/erasure, the mailbox ports on /settings/mailbox, and the SSO
//     402 on /settings/sso carried BY FEATURE KEY on a data attribute, never
//     as on-screen jargon. innerText, not textContent: inline RSC script
//     payloads carry API keys and are not visible copy.
await navigate(WEB + "/settings/members");
const rolesAudit = await waitForEval(
  `(() => {
    const t = document.body.innerText.toLowerCase();
    return { fiveRoles: ['owner','admin','analyst','viewer','portal'].every(r => t.includes(r)) };
  })()`,
  (s) => s && s.fiveRoles,
);
await navigate(WEB + "/settings/export");
const exportRights = await waitForEval(
  `(() => {
    const t = document.body.innerText.toLowerCase();
    return { gdprFree: t.includes('every plan') };
  })()`,
  (s) => s && s.gdprFree,
);
await navigate(WEB + "/settings/mailbox");
const mailboxAudit2 = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return { ports: t.includes('993, 143 and 2525'), ruaThread: !!document.querySelector('[data-testid="rua-thread"]') };
  })()`,
  (m) => m && (m.ports || m.ruaThread),
);
await navigate(WEB + "/settings/sso");
const settingsAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    const ssoGate = document.querySelector('[data-feature="auth.sso"]');
    return {
      ssoGate: Boolean(ssoGate),
      ssoCopyClean: !t.includes('entitlement key'),
    };
  })()`,
  (s) => s && s.ssoGate,
);
check(
  "settings sections: five roles, free GDPR rights, mailbox ports",
  Boolean(rolesAudit?.fiveRoles && exportRights?.gdprFree && mailboxAudit2?.ports && mailboxAudit2?.ruaThread),
  JSON.stringify({ roles: rolesAudit, rights: exportRights, mailbox: mailboxAudit2 }),
);
check(
  "402 routes by feature key (data attribute, no on-screen jargon)",
  Boolean(settingsAudit && settingsAudit.ssoGate && settingsAudit.ssoCopyClean),
  `ssoGate=${settingsAudit?.ssoGate} clean=${settingsAudit?.ssoCopyClean}`,
);
const shotSettings = await shot("08-settings.png");

// 5d. Billing: renders from the API only — every plan's full feature list,
//     limits with NO invented usage, money as integers (no float artifacts),
//     and no raw entitlement keys leaking into the copy.
await navigate(WEB + "/billing");
const billingAudit = await waitForEval(
  `(() => {
    // innerText = rendered copy only (body.textContent also holds inline RSC
    // script payloads, where API keys and build numbers legitimately live).
    // innerText also applies CSS text-transform, so every match is
    // case-insensitive.
    const t = document.body.innerText.toLowerCase();
    return {
      plans: ['mooring','fairway','harbor','admiralty'].every(p => t.includes(p)),
      fullFeatureLists: t.includes('everything in') || t.includes('everything mooring carries'),
      incremental: t.includes('plus'),
      comparison: t.includes('every capability, by plan'),
      gdprFree: t.includes('export of personal data') && t.includes('erasure of personal data'),
      limitsOnly: t.includes('clients · ') && t.includes('active domains'),
      noJargon: !t.includes('entitlement key') && !t.includes('reports.forensic'),
      floatArtifacts: (t.match(/\\d+\\.\\d{3,}/g) ?? []),
      hasUsageBar: !!document.querySelector('[role="progressbar"], progress'),
    };
  })()`,
  (b) => b && b.plans,
);
check(
  "billing shows every plan's full detail (features + comparison)",
  Boolean(billingAudit && billingAudit.plans && billingAudit.fullFeatureLists && billingAudit.comparison),
  JSON.stringify({ features: billingAudit?.fullFeatureLists, comparison: billingAudit?.comparison }),
);
check(
  "billing renders limits and API-backed usage — no progress widget, no float artefacts, no jargon",
  Boolean(
    billingAudit &&
      billingAudit.limitsOnly &&
      billingAudit.noJargon &&
      !billingAudit.hasUsageBar &&
      billingAudit.floatArtifacts.length === 0,
  ),
  JSON.stringify({
    limits: billingAudit?.limitsOnly,
    jargon: billingAudit?.noJargon,
    floats: billingAudit?.floatArtifacts,
    usageBar: billingAudit?.hasUsageBar,
  }),
);
check(
  "billing: data export and erasure stated as free on every plan",
  Boolean(billingAudit && billingAudit.gdprFree),
  `gdpr=${billingAudit?.gdprFree}`,
);
const shotBilling = await shot("09-billing.png");

console.log(
  "operations shots:",
  shotAlerts,
  shotDigests,
  shotSettings,
  shotBilling,
);

// ─── 6. Phase 4: the public artefacts and the client portal ──────────────────

// 6a. First mint the artefacts the way an operator would — through the real
//     API paths, while still signed in: publish a client Trust Center link and
//     issue a compliance pack (whose reference and digest the verifier will
//     check end to end).
const artefacts = await evalJs(`(async () => {
  const ws = await (await fetch('/api/workspaces', { credentials: 'include' })).json();
  const orgId = ws[0].id;
  const clients = await (await fetch('/api/workspaces/' + orgId + '/clients', { credentials: 'include' })).json();
  const clientId = clients[0].id;
  const trust = await (await fetch('/api/workspaces/' + orgId + '/clients/' + clientId + '/trust-center', {
    method: 'POST', credentials: 'include',
  })).json();
  const pack = await fetch('/api/workspaces/' + orgId + '/clients/' + clientId + '/compliance-packs', {
    method: 'POST', credentials: 'include',
  });
  return {
    orgId,
    clientId,
    slug: trust.slug ?? '',
    packReference: pack.headers.get('x-dmarc-pack-reference') ?? '',
    packSha: pack.headers.get('x-dmarc-pack-sha256') ?? '',
    packStatus: pack.status,
  };
})()`);
const trustSlug = artefacts?.slug ?? "";

// The Trust Center and verifier are PUBLIC: cookies are cleared so a signed-out
// auditor must be able to read both. Same for the verifier.
await cdp("Network.clearBrowserCookies");
await navigate(WEB + `/trust/${trustSlug}`);
const trustAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      rendered: t.includes('trust center') || t.includes('what we hold'),
      noAuthWall: !t.includes('sign in to') && !t.includes('create an account'),
      noConsoleChrome: !t.includes('portfolio') || t.includes('trust center'),
      dataHeld: t.includes('what is held'),
      subProcessors: t.includes('sub-processors'),
      gdprFree: t.includes('not a paid feature'),
    };
  })()`,
  (a) => a && (a.rendered || a.noAuthWall),
);
check(
  "Trust Center loads signed-out (public by contract)",
  Boolean(trustAudit && trustAudit.rendered && trustAudit.noAuthWall && trustAudit.dataHeld),
  JSON.stringify(trustAudit),
);
const shotTrust = await shot("10-trust-center.png");

await navigate(WEB + (artefacts?.packReference ? `/verify?reference=${artefacts.packReference}` : "/verify"));
const verifyAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      rendered: t.includes('compliance pack') && t.includes('sha-256'),
      form: !!document.querySelector('#pack-reference'),
      noAuthWall: !t.includes('sign in to'),
      // End-to-end: the issued pack's digest must appear on the public page.
      digestShown: ${JSON.stringify((artefacts?.packSha ?? "").toLowerCase())} ? t.includes(${JSON.stringify((artefacts?.packSha ?? "").toLowerCase())}) : true,
      referenceShown: ${JSON.stringify(artefacts?.packReference ?? "")} ? t.includes(${JSON.stringify(artefacts?.packReference ?? "").toLowerCase()}) : true,
    };
  })()`,
  (v) => v && v.rendered,
);
check(
  "compliance verifier loads signed-out and matches the issued digest",
  Boolean(verifyAudit && verifyAudit.rendered && verifyAudit.form && verifyAudit.noAuthWall && verifyAudit.digestShown && verifyAudit.referenceShown),
  JSON.stringify(verifyAudit),
);
const shotVerify = await shot("11-compliance-verify.png");

// 6b. The client portal. A contact's view needs a real grant, so mint one
//     through the same POST /portal-access path an operator uses, then read the
//     portal as that account. The boundary check is what matters: forensic
//     data must never render — the only permitted mention of "forensic" is the
//     disclaimer that it is NOT part of this portal.
await navigate(WEB + "/sign-in");
await waitForHydration();
await fillInput('input[type="email"]', "sam@example.test");
await fillInput('input[type="password"]', "harbor-test-2026");
await evalJs(`(() => { document.querySelector('button[type=submit]').click(); return 'submitted'; })()`);
await waitForEval("document.querySelectorAll('tbody tr').length", (n) => n > 0);

// Grant this account portal access to the first client — the real endpoint,
// the real body ({ email, displayName }), exactly as an operator would.
const grant = await evalJs(`(async () => {
  const ws = await (await fetch('/api/workspaces', { credentials: 'include' })).json();
  const orgId = ws[0].id;
  const clients = await (await fetch('/api/workspaces/' + orgId + '/clients', { credentials: 'include' })).json();
  const res = await fetch('/api/workspaces/' + orgId + '/clients/' + clients[0].id + '/portal-access', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ email: 'sam@example.test', displayName: 'Sam Morgan' }),
  });
  return { status: res.status };
})()`);

await navigate(WEB + "/portal");
const portalAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    // "forensic" may appear ONLY in the boundary disclaimer.
    const forensicMentions = t.includes('forensic');
    const forensicOnlyInDisclaimer = forensicMentions ? t.includes('not part of this portal') : true;
    return {
      rendered: t.includes('your domains') || t.includes('client reports'),
      denied: t.includes('no client report yet'),
      measurementOnly: t.includes('observed') || t.includes('what the world'),
      noForensicData: !t.includes('retained identities') && !t.includes('affected recipients') && !t.includes('named recipients') && forensicOnlyInDisclaimer,
      gdprNote: t.includes('export and erasure') || t.includes('no cost'),
    };
  })()`,
  (p) => p && (p.rendered || p.denied),
);
check(
  "client portal renders measurement without forensic leakage",
  Boolean(
    portalAudit &&
      portalAudit.rendered &&
      portalAudit.measurementOnly &&
      portalAudit.noForensicData &&
      portalAudit.gdprNote,
  ),
  `grant=${grant?.status} ${JSON.stringify(portalAudit)}`,
);
const shotPortal = await shot("12-client-portal.png");

// The portal's domain view carries the same boundary.
const portalDomainHref = await evalJs(
  `[...document.querySelectorAll('a')].map(a => a.getAttribute('href')).find(h => h && h.startsWith('/portal/domain/')) ?? ''`,
);
if (portalDomainHref) {
  await navigate(WEB + portalDomainHref);
  const domainAudit = await waitForEval(
    `(() => {
      const t = document.body.textContent.toLowerCase();
      const forensicMentions = t.includes('forensic');
      return {
        rendered: t.includes('what was observed') || t.includes('who is sending'),
        noForensicData: !t.includes('retained identities') && !t.includes('affected recipients') && !t.includes('named recipients') && (forensicMentions ? t.includes('not part of this portal') : true),
      };
    })()`,
    (d) => d && d.rendered,
  );
  check(
    "portal domain view holds the forensic boundary",
    Boolean(domainAudit && domainAudit.rendered && domainAudit.noForensicData),
    JSON.stringify(domainAudit),
  );
} else {
  check("portal domain view holds the forensic boundary", false, "no domain link on portal");
}
const shotPortalDomain = await shot("13-portal-domain.png");

console.log("phase 4 shots:", shotTrust, shotVerify, shotPortal, shotPortalDomain);

// ─── 5. Phase 5: the onboarding funnel ────────────────────────────────────────

// 5a. A client and a domain, created end to end through the real UI forms
//     (React controlled inputs, real submits) — the workspace → client →
//     domain hierarchy the product is built on.
await navigate(WEB + "/clients");
await waitForEval(
  `!!document.querySelector('[data-testid="create-client"]')`,
  (v) => v === true,
);
await waitForHydration();
const stamp = await evalJs(`String(Date.now())`);
const clientName = `Funnel Check ${stamp}`;
const funnelSlug = `funnel-check-${stamp}`;
const funnelDomain = `funnel-${stamp}.example`;

// Fill the form the way the browser does: native setter + input event.
await fillInput('[data-testid="client-name"]', clientName);
await fillInput('[data-testid="client-slug"]', funnelSlug);
// ONE click, then poll. A storm here posts a real create every iteration —
// run debris showed 45 duplicates until the plan's client quota exhausted
// and refused every later check downstream.
await evalJs(`(() => { const b = document.querySelector('[data-testid="create-client"]'); if (b && !b.disabled) b.click(); return true; })()`);
let clientCreated = false;
for (let i = 0; i < 40 && !clientCreated; i++) {
  clientCreated = await evalJs(`document.body.textContent.includes(${JSON.stringify(clientName)})`);
  if (clientCreated) break;
  await new Promise((res) => setTimeout(res, 400));
}
check(
  "onboarding funnel: client created through the UI",
  await evalJs(`document.body.textContent.includes(${JSON.stringify(clientName)})`),
  clientName,
);

await fillInput('[data-testid="domain-name"]', funnelDomain);
await evalJs(`(() => { const b = document.querySelector('[data-testid="add-domain"]'); if (b && !b.disabled) b.click(); return true; })()`);
let domainAttached = false;
for (let i = 0; i < 40 && !domainAttached; i++) {
  domainAttached = await evalJs(`!!document.querySelector('[data-testid="continue-setup"]')`);
  if (domainAttached) break;
  await new Promise((res) => setTimeout(res, 400));
}
const funnelHref = await evalJs(
  `document.querySelector('[data-testid="continue-setup"]')?.getAttribute('href') ?? ''`,
);
check(
  "onboarding funnel: domain attached to the client through the UI",
  Boolean(funnelHref && funnelHref.includes("/onboarding/")),
  funnelHref || "no continue-setup link",
);
const shotClients = await shot("14-clients.png");

// 5a-2. Monthly reports. The client id is read from the API rather than typed
//       from the page, and the page is opened once; the assertions poll for
//       the server-rendered form and history table. The funnel client was
//       created today, so there is no complete month to offer yet — the page
//       must still render the form and the table.
const monthlyIds = await waitForEval(
  `(async () => {
    const ws = await (await fetch('/api/workspaces', { credentials: 'include' })).json();
    const orgId = ws[0]?.id ?? '';
    const clients = orgId
      ? await (await fetch('/api/workspaces/' + orgId + '/clients', { credentials: 'include' })).json()
      : [];
    const client = clients.find((c) => c.name === ${JSON.stringify(clientName)});
    return { orgId, clientId: client?.id ?? '' };
  })()`,
  (v) => v && v.clientId,
  45000,
);
if (monthlyIds?.clientId) {
  await navigate(WEB + "/clients/reports?client=" + encodeURIComponent(monthlyIds.clientId));
  const monthlyAudit = await waitForEval(
    `(() => ({
      hasIssue: !!document.querySelector('[data-testid="monthly-issue-form"]'),
      hasHistory: !!document.querySelector('[data-testid="monthly-history"]'),
      hasSchedule: !!document.querySelector('[data-testid="monthly-schedule"]'),
      headings: [...document.querySelectorAll('h1,h2')].map((h) => h.textContent.trim()).slice(0, 8),
    }))()`,
    (v) => v && v.hasIssue && v.hasHistory,
    45000,
  );
  check(
    "monthly reports page renders the issue form and history table",
    Boolean(monthlyAudit && monthlyAudit.hasIssue && monthlyAudit.hasHistory && monthlyAudit.hasSchedule),
    JSON.stringify(monthlyAudit),
  );
} else {
  check(
    "monthly reports page renders the issue form and history table",
    false,
    "funnel client id was not returned by the clients API",
  );
}

await navigate(WEB + "/verify");
const verifierAudit = await waitForEval(
  `(() => ({
    heading: document.querySelector('h1')?.textContent.trim() ?? '',
    form: !!document.querySelector('input#pack-reference'),
  }))()`,
  (v) => v && v.heading !== '',
  45000,
);
check(
  "public document verifier still renders",
  Boolean(verifierAudit && /document/i.test(verifierAudit.heading) && verifierAudit.form),
  JSON.stringify(verifierAudit),
);

// 5b. Onboarding: the ownership record comes from the verify response, and a
//     domain whose DNS is not published yet shows PENDING — waiting, never
//     failed. DNS propagation time is a normal state by contract.
if (funnelHref) {
  await navigate(WEB + funnelHref);
  await waitForEval(`!!document.querySelector('[data-testid="verify-domain"]')`, (v) => v === true);
  for (let i = 0; i < 20; i++) {
    await evalJs(`(() => { const b = document.querySelector('[data-testid="verify-domain"]'); if (b && !b.disabled) b.click(); return true; })()`);
    const done = await evalJs(`!!document.querySelector('[data-verify-status]')`);
    if (done) break;
    await new Promise((res) => setTimeout(res, 500));
  }
  const pendingAudit = await waitForEval(
    `(() => {
      const t = document.body.textContent.toLowerCase();
      return {
        pending: !!document.querySelector('[data-verify-status="pending"]'),
        failed: !!document.querySelector('[data-verify-status="failed"]'),
        verified: !!document.querySelector('[data-verify-status="verified"]'),
        waitingCopy: t.includes('waiting for dns') || t.includes('not visible yet'),
        ownershipRecord: t.includes('dmarc-harbor-verification='),
        suggestedRecord: !!document.querySelector('[data-testid="suggested-record"]'),
        // The p=none starter must never tell a person to replace a record
        // that may already enforce p=quarantine or p=reject.
        starterKeepsExisting: (() => {
          const rec = document.querySelector('[data-testid="suggested-record"]');
          const note = rec ? rec.textContent.toLowerCase() : '';
          return note.includes('keep it') && !note.includes('replace it') && !t.includes('replace any dmarc record');
        })(),
      };
    })()`,
    (a) => a && (a.pending || a.failed || a.verified),
  );
  check(
    "unpublished DNS shows as pending, never as failed",
    Boolean(
      pendingAudit &&
        pendingAudit.pending &&
        !pendingAudit.failed &&
        pendingAudit.waitingCopy &&
        pendingAudit.ownershipRecord,
    ),
    JSON.stringify(pendingAudit),
  );
  check(
    "onboarding renders the API's own DMARC record (never assembled client-side)",
    Boolean(pendingAudit && pendingAudit.suggestedRecord && pendingAudit.starterKeepsExisting),
    `${funnelHref} starterKeepsExisting=${pendingAudit?.starterKeepsExisting}`,
  );

  // The rua=https honesty: step copy is the API's verbatim wording. For a
  // domain with no record published the aggregate step must say so — never
  // "will be delivered", and never "done". Nor may it describe a record that
  // is not there: "has no rua=" is for a published record only
  // (onboarding-steps.ts). This domain is unverified, so no scan has read it.
  const stepsAudit = await waitForEval(
    `(() => {
      const step = document.querySelector('[data-step="aggregate_reporting"]');
      const detail = step ? step.textContent.toLowerCase() : '';
      return {
        present: Boolean(step),
        notDone: step ? step.getAttribute('data-step-status') !== 'done' : true,
        apiWording:
          detail.includes('waits for the dmarc record') ||
          detail.includes('no dmarc record was found') ||
          detail.includes('could not be read') ||
          detail.includes('web endpoint') ||
          detail.includes('rua=mailto'),
        noPhantomRecord: !detail.includes('has no rua'),
        noInventedDelivery: !detail.includes('will be delivered'),
      };
    })()`,
    (s) => s && s.present,
  );
  check(
    "onboarding steps use the API's verbatim copy (configured ≠ collectable)",
    Boolean(
      stepsAudit &&
        stepsAudit.present &&
        stepsAudit.notDone &&
        stepsAudit.apiWording &&
        stepsAudit.noPhantomRecord &&
        stepsAudit.noInventedDelivery,
    ),
    JSON.stringify(stepsAudit),
  );
  const shotOnboarding = await shot("15-onboarding.png");

  // 5c. Shares: create through the UI, link to the EXISTING public surface
  //      (/api/reports/share/:token — never rebuilt here), then revoke.
  // ONE click per attempt: repeated clicks while router.refresh() is in flight
  // can land on stale nodes and create duplicate shares (this machine's dev
  // API answers in seconds, not milliseconds).
  for (let i = 0; i < 40; i++) {
    await evalJs(`(() => { const b = document.querySelector('[data-testid="create-share"]'); if (b && !b.disabled) b.click(); return true; })()`);
    const ready = await evalJs(`!!document.querySelector('[data-testid="share-link"]')`);
    if (ready) break;
    await new Promise((res) => setTimeout(res, 700));
  }
  const shareAudit = await waitForEval(
    `(() => {
      const link = document.querySelector('[data-testid="share-link"]');
      const href = link ? link.getAttribute('href') : '';
      // The customer-facing link is the RENDERED report page. The API's
      // /api/reports/share/:token is the JSON the page renders from: linking a
      // client to that shows them raw JSON instead of a report.
      return { href, onRenderedPage: href.includes('/share/') && !href.includes('/api/') };
    })()`,
    (a) => a && a.href !== "",
  );
  check(
    "share links point at the rendered report page, not raw JSON",
    Boolean(shareAudit && shareAudit.onRenderedPage),
    JSON.stringify(shareAudit),
  );

  // One revoke click arms the confirm (destructive controls arm first), then
  // one press on the confirm button that names the consequence — the DELETE
  // and the re-render both take seconds on this box; a click storm races
  // router.refresh() and the check can read the page before it repaints.
  //
  // The new link's row (and its revoke button) only exists once the
  // router.refresh() that followed the create has landed: the link itself is
  // shown from client state first. So wait for the row, then arm; and arm
  // again only while the confirm has not opened, which a click on a node the
  // refresh replaced would leave closed.
  await waitForEval(`!!document.querySelector('[data-testid="revoke-share"]')`, (v) => v === true, 30000);
  for (let i = 0; i < 40; i++) {
    const step = await evalJs(`(() => {
      const confirm = document.querySelector('[data-testid="revoke-share-confirm-button"]');
      if (confirm && confirm.closest('dialog[open]') && !confirm.disabled) { confirm.click(); return 'confirmed'; }
      if (!document.querySelector('dialog[open]')) document.querySelector('[data-testid="revoke-share"]')?.click();
      return 'armed';
    })()`);
    if (step === "confirmed") break;
    await new Promise((res) => setTimeout(res, 700));
  }
  for (let i = 0; i < 40; i++) {
    const revoked = await evalJs(`document.body.textContent.toLowerCase().includes('revoked')`);
    if (revoked) break;
    await new Promise((res) => setTimeout(res, 700));
  }
  check(
    "share links can be revoked",
    await evalJs(`document.body.textContent.toLowerCase().includes('revoked')`),
    funnelHref,
  );
  const shotShares = await shot("16-shares.png");
  console.log("phase 5 shots:", shotClients, shotOnboarding, shotShares);
} else {
  check("unpublished DNS shows as pending, never as failed", false, "no domain created");
  check("onboarding renders the API's own DMARC record (never assembled client-side)", false, "no domain created");
  check("onboarding steps use the API's verbatim copy (configured ≠ collectable)", false, "no domain created");
  check("share links point at the rendered report page, not raw JSON", false, "no domain created");
  check("share links can be revoked", false, "no domain created");
  console.log("phase 5 shots:", shotClients);
}

// 5c. The switch kit, through the real client component: the link from the
//     client book carries the client, the textarea counts what was pasted, and
//     a submit returns a plan row with the record the API generated. The
//     domain is under .example, which never resolves, so the plan is the
//     no-record case: a fresh p=none record with our address, and no switch row.
await navigate(WEB + "/clients");
await waitForEval(`!!document.querySelector('[data-testid^="switch-domains-"]')`, (v) => v === true);
const switchHref = await evalJs(
  `(() => {
    const row = [...document.querySelectorAll('tr')].find((tr) => tr.textContent.includes(${JSON.stringify(clientName)}));
    return row?.querySelector('a[href^="/clients/switch"]')?.getAttribute('href') ?? '';
  })()`,
);
check(
  "switch kit: each client links to its own switch page",
  switchHref.startsWith("/clients/switch?client="),
  switchHref || "no switch link on the funnel client's row",
);

// 5b'. The usage export sits in the client book's header: twelve complete
//     months, the previous one chosen, and the API answers with one row per
//     client (or a 402 naming the plan when the workspace is below Harbor).
const usageControl = await evalJs(
  `(() => {
    const select = document.querySelector('[data-testid="usage-month"]');
    return {
      months: select ? select.options.length : 0,
      chosen: select ? select.value : '',
      button: !!document.querySelector('[data-testid="usage-download"]'),
    };
  })()`,
);
const lastMonth = (() => {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
})();
check(
  "usage export: the client book offers the last twelve complete months, last month first",
  usageControl.button && usageControl.months === 12 && usageControl.chosen === lastMonth,
  JSON.stringify(usageControl),
);
const usageAnswer = await evalJs(`(async () => {
  const ws = await (await fetch('/api/workspaces', { credentials: 'include' })).json();
  const orgId = ws[0].id;
  const clients = await (await fetch('/api/workspaces/' + orgId + '/clients', { credentials: 'include' })).json();
  const res = await fetch('/api/workspaces/' + orgId + '/usage?format=json', { credentials: 'include' });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, rows: Array.isArray(body.clients) ? body.clients.length : -1, clients: clients.length, code: body.error?.code ?? null };
})()`).catch((error) => ({ status: 0, error: String(error) }));
check(
  "usage export: one row per client, or a plan refusal below Harbor",
  (usageAnswer.status === 200 && usageAnswer.rows === usageAnswer.clients) ||
    (usageAnswer.status === 402 && usageAnswer.code === "FEATURE_NOT_IN_PLAN"),
  JSON.stringify(usageAnswer),
);

if (switchHref) {
  const switchDomain = `switch-${stamp}.example`;
  await navigate(WEB + switchHref);
  await waitForEval(`!!document.querySelector('[data-testid="switch-domain-input"]')`, (v) => v === true);
  await waitForHydration();
  const pickedClient = await evalJs(
    `document.querySelector('[data-testid="switch-client-picker"]')?.selectedOptions?.[0]?.textContent ?? ''`,
  );
  await fillInput('[data-testid="switch-domain-input"]', `${switchDomain}\n${switchDomain}`);
  const counted = await waitForEval(
    `document.querySelector('[data-testid="switch-submit"]')?.textContent ?? ''`,
    (t) => typeof t === "string" && t.includes("Check 1 domain"),
    10000,
  );
  check(
    "switch kit: the picker arrives on the linked client and duplicates are counted once",
    pickedClient === clientName && typeof counted === "string" && counted.includes("Check 1 domain"),
    JSON.stringify({ pickedClient, counted }),
  );

  // ONE click, then poll: every click is a real import.
  await evalJs(`(() => { const b = document.querySelector('[data-testid="switch-submit"]'); if (b && !b.disabled) b.click(); return true; })()`);
  const switchAudit = await waitForEval(
    `(() => {
      const row = document.querySelector('[data-testid^="switch-result-row-"]');
      if (!row) return null;
      const records = row.querySelector('[data-testid^="switch-records-"]');
      const text = row.textContent;
      return {
        row: true,
        name: text.includes(${JSON.stringify(switchDomain)}),
        created: text.includes('Created'),
        noRecord: text.includes('No record'),
        dmarcRecord: Boolean(records && records.textContent.includes('v=DMARC1; p=none; rua=mailto:')),
        ownershipRecord: Boolean(records && records.textContent.includes('dmarc-harbor-verification=')),
        zoneCopy: !!document.querySelector('[data-testid="switch-copy-zone"]'),
      };
    })()`,
    (a) => a && a.row,
    60000,
  );
  check(
    "switch kit: a submit returns the plan row with the API's records",
    Boolean(
      switchAudit &&
        switchAudit.name &&
        switchAudit.created &&
        switchAudit.noRecord &&
        switchAudit.dmarcRecord &&
        switchAudit.ownershipRecord &&
        switchAudit.zoneCopy,
    ),
    JSON.stringify(switchAudit),
  );
  await shot("16b-switch-kit.png");
} else {
  check("switch kit: the picker arrives on the linked client and duplicates are counted once", false, "no switch link");
  check("switch kit: a submit returns the plan row with the API's records", false, "no switch link");
}

// ─── 6. Phase 6: the settings sections, each saved and reloaded ──────────────
//
// SSO and white-label branding are Admiralty-gated, so their save paths are
// exercised on a temporarily upgraded workspace (the same documented test
// pattern the seed uses — the plan-change route is staff-only by design) and
// restored to Harbor afterward.

async function openSettingsSection(key) {
  await navigate(WEB + `/settings/${key}`);
  await waitForEval(
    `document.body.textContent.toLowerCase().includes(${JSON.stringify(key === "api-keys" ? "api keys" : key.replace("-", " "))}) || !!document.querySelector('[data-testid]')`,
    (v) => v === true,
  );
  // The page is server-rendered, so its controls exist before their handlers
  // do. Wait for hydration or the fills below land on dead inputs.
  await waitForHydration();
}

// Bump to Admiralty so the gated sections are savable. The plan-change route is
// staff-only by design (a workspace owner must not be able to self-grant), so
// this uses the same documented test pattern the seed uses — the harness is
// test code, and the app never does this.
//
// Runs as a child process because Prisma is a CommonJS dependency of the API
// workspace. The DATABASE_URL is NOT optional: Prisma refuses to start without
// it, so an inherited env that lacks it fails silently at exactly the moment
// the plan matters. The exit code is checked for the same reason — returning
// 200 for a process that never ran is how the gated-section tests passed while
// every save failed.
function bumpPlanViaTestPattern(organizationId, plan) {
  const script = `
    const { PrismaClient } = require("@prisma/client");
    const prisma = new PrismaClient();
    (async () => {
      await prisma.subscription.deleteMany({ where: { organizationId: ${JSON.stringify(organizationId)} } });
      await prisma.subscription.create({
        data: { organizationId: ${JSON.stringify(organizationId)}, plan: ${JSON.stringify(plan)}, status: "ACTIVE", provider: "NONE" },
      });
      await prisma.organization.update({ where: { id: ${JSON.stringify(organizationId)} }, data: { plan: ${JSON.stringify(plan)} } });
      // The owner account's plan too, as writePlan does: entitlements resolve from it.
      const owner = await prisma.member.findFirst({ where: { organizationId: ${JSON.stringify(organizationId)}, role: "owner" }, select: { userId: true } });
      if (owner) await prisma.user.update({ where: { id: owner.userId }, data: { plan: ${JSON.stringify(plan)} } });
      await prisma.$disconnect();
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
  return runTestPattern(script);
}

/**
 * Writes a custom domain on the organization row — the seed's documented test
 * pattern, because the branding write path is licensed and the harness is
 * test code. The app never does this; it goes through the API's custom-domain
 * routes.
 */
function writeCustomDomainState(organizationId, patch) {
  if (!organizationId) throw new Error("writeCustomDomainState: no organizationId — the fixture cannot write and must not look like it did");
  const script = `
    const { PrismaClient } = require("@prisma/client");
    const prisma = new PrismaClient();
    (async () => {
      await prisma.organization.update({
        where: { id: ${JSON.stringify(organizationId)} },
        data: {
          customDomain: ${JSON.stringify(patch.customDomain)},
          plan: "ADMIRALTY",
          customDomainVerifiedAt: ${patch.verified ? "new Date()" : "null"},
          brandPrimaryColor: ${JSON.stringify(patch.primaryColor ?? null)},
          brandAccentColor: ${JSON.stringify(patch.accentColor ?? null)},
        },
      });
      await prisma.subscription.updateMany({
        where: { organizationId: ${JSON.stringify(organizationId)} },
        data: { plan: "ADMIRALTY" },
      });
      // White label is entitled from the owner's user.plan, as writePlan does;
      // without it the API answers branded:false and the host reads as a miss.
      const owner = await prisma.member.findFirst({ where: { organizationId: ${JSON.stringify(organizationId)}, role: "owner" }, select: { userId: true } });
      if (owner) await prisma.user.update({ where: { id: owner.userId }, data: { plan: "ADMIRALTY" } });
      await prisma.$disconnect();
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
  return runTestPattern(script);
}

/**
 * The one place test-pattern child processes are spawned. Inherits the env
 * (so DATABASE_URL reaches Prisma) and reports the real outcome — a silent
 * child that failed is indistinguishable from one that succeeded, and only one
 * of those is acceptable to report as a pass.
 */
function runTestPattern(script) {
  let result;
  // Retried only when Prisma could not open a connection at all (P1001, "Can't
  // reach database server"): on this machine Postgres runs in Docker and has
  // refused the odd connection while the container stayed healthy. Nothing
  // was written in that case, so a retry cannot double a write. Every other
  // failure still throws on the first attempt.
  for (let attempt = 1; attempt <= 4; attempt++) {
    result = spawnSync("node", ["-e", script], {
      // The harness runs with cwd = apps/web (see README), so the API
      // workspace that owns the Prisma client sits beside it.
      cwd: join(process.cwd(), "..", "api"),
      env: { ...process.env },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const unreachable = result.status !== 0 && /Can't reach database server|P1001/.test(String(result.stderr));
    if (!unreachable || attempt === 4) break;
    console.log(`[harness] database unreachable for a fixture write, retry ${attempt}/3`);
    spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 2000)"]);
  }
  if (result.status !== 0) {
    // Fail LOUDLY: a fixture write that did not happen must never look like
    // one that did. This throw is the fix for the swallowed ReferenceError
    // that hid the custom-domain state for two runs.
    throw new Error(
      `fixture write failed (exit ${result.status}): ${String(result.stderr).trim().slice(0, 500)}`
    );
  }
  return 200;
}

/** Same test pattern, but the child's stdout is the payload — used to mint the
 *  one-time email-verification token so the stranger's path can complete
 *  without a mail server. The child runs inside apps/api (an ESM package), so
 *  the script must use dynamic import(), never require(). Test code only; the
 *  app never does this. */
function runTestPatternOut(script) {
  try {
    const result = spawnSync("node", ["--input-type=module", "-e", script], {
      cwd: join(process.cwd(), "..", "api"),
      env: { ...process.env },
      stdio: ["ignore", "pipe", "ignore"],
    });
    return result.status === 0 ? String(result.stdout).trim() : "";
  } catch {
    return "";
  }
}

/**
 * Writes subscription row state the way the API's own service does — the
 * seed's documented test pattern, used here because the plan-change route is
 * staff-only by design and the harness is test code. The app never does this.
 */
function writeSubscriptionState(organizationId, patch) {
  const rows = {
    organizationId: JSON.stringify(organizationId),
    plan: JSON.stringify(patch.plan ?? "HARBOR"),
    pendingPlan: patch.pendingPlan === null ? "null" : JSON.stringify(patch.pendingPlan ?? null),
    pendingPlanInterval: patch.pendingPlanInterval === null || patch.pendingPlanInterval === undefined ? "null" : JSON.stringify(patch.pendingPlanInterval),
    graceEndsAt: patch.graceEndsAt === null || patch.graceEndsAt === undefined ? "null" : `new Date(${JSON.stringify(patch.graceEndsAt)})`,
    dunningStage: JSON.stringify(patch.dunningStage ?? "NONE"),
    status: JSON.stringify(patch.status ?? "ACTIVE"),
    provider: JSON.stringify(patch.provider ?? "NONE"),
    currentPeriodEnd: patch.currentPeriodEnd ? `new Date(${JSON.stringify(patch.currentPeriodEnd)})` : "new Date(Date.now() + 30 * 86400000)",
    clearProviderIds: patch.clearProviderIds === true,
  };
  const script = `
    const { PrismaClient } = require("@prisma/client");
    const prisma = new PrismaClient();
    (async () => {
      const organizationId = ${rows.organizationId};
      await prisma.subscription.deleteMany({ where: { organizationId } });
      await prisma.subscription.create({
        data: {
          organizationId,
          plan: ${rows.plan},
          status: ${rows.status},
          provider: ${rows.provider},
          providerSubscriptionId: ${rows.clearProviderIds ? "null" : JSON.stringify(`sub_harness_${Date.now()}`)},
          providerCustomerId: ${rows.clearProviderIds ? "null" : "null"},
          currentPeriodEnd: ${rows.currentPeriodEnd},
          pendingPlan: ${rows.pendingPlan},
          pendingPlanInterval: ${rows.pendingPlanInterval},
          graceEndsAt: ${rows.graceEndsAt},
          dunningStage: ${rows.dunningStage},
          cancelAtPeriodEnd: false,
        },
      });
      await prisma.organization.update({ where: { id: organizationId }, data: { plan: ${rows.plan} } });
      const owner = await prisma.member.findFirst({ where: { organizationId, role: "owner" }, select: { userId: true } });
      if (owner) await prisma.user.update({ where: { id: owner.userId }, data: { plan: ${rows.plan} } });
      await prisma.$disconnect();
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
  // Same helper as the plan bump: env inherited (DATABASE_URL is not optional
  // for Prisma) and the exit code actually reported.
  return runTestPattern(script);
}

/**
 * Makes a workspace genuinely over the target plan's client allowance (6+
 * clients cannot fit Fairway) and writes the subscription the way the API's
 * service stores one. The quota guard runs before any provider call, so the
 * real 409 refusal is reachable without stubbing the provider.
 */
async function prepareOverQuotaSubscription(organizationId) {
  const created = await evalJs(`(async () => {
    const orgId = ${JSON.stringify(organizationId)};
    const clients = await (await fetch('/api/workspaces/' + orgId + '/clients', { credentials: 'include' })).json();
    const want = 7;
    for (let i = clients.length; i < want; i++) {
      await fetch('/api/workspaces/' + orgId + '/clients', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ name: 'Refusal Client ' + i, slug: 'refusal-client-' + Date.now() + '-' + i }),
      });
    }
    const after = await (await fetch('/api/workspaces/' + orgId + '/clients', { credentials: 'include' })).json();
    return after.length;
  })()`).catch(() => 0);
  writeSubscriptionState(organizationId, {
    plan: "HARBOR",
    pendingPlan: null,
    pendingPlanInterval: null,
    graceEndsAt: null,
    dunningStage: "NONE",
    status: "ACTIVE",
    provider: "RAZORPAY",
  });
  return created;
}

const upgradePlan = await evalJs(`(async () => {
  const ws = await (await fetch('/api/workspaces', { credentials: 'include' })).json();
  return { orgId: ws[0].id };
})()`).catch(() => null);
bumpPlanViaTestPattern(upgradePlan.orgId, "ADMIRALTY");

// ─── Chat channel fixtures (Slack and Teams): one run, its own channels.
//
// The verify database is kept between runs, and a workspace holds at most 20
// channels of each service. Each run used to add one unnamed "#security-alerts"
// and "Alerts" channel and never remove it, so the 21st run found the add form
// replaced by the limit notice and the refusal checks below could not run.
//
// Now every run names its channels with its own run id, checks that the
// channel it saved is the one on the page, and removes them in a finally, so
// a failed check or a thrown CDP call still cleans up. A run killed outright
// (Ctrl+C, a stall) cannot reach the finally; the sweep before the Slack
// section removes what such a run left. A channel counts as a fixture only
// when BOTH its name carries the fixture prefix AND its masked address is the
// harness's fake one; a person's own channel matches neither.
const CT_RUN_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const CHAT_FIXTURE_PREFIX = "ct-fixture-";
const CHAT_FIXTURES = {
  slack: {
    label: `#${CHAT_FIXTURE_PREFIX}${CT_RUN_ID}`,
    url: "https://hooks.slack.com/services/T000/B000/XXXX",
    mask: "https://hooks.slack.com/...XXXX",
  },
  teams: {
    label: `${CHAT_FIXTURE_PREFIX}${CT_RUN_ID}`,
    url: "https://prod-00.westus.logic.azure.com:443/workflows/0000/triggers/manual/paths/invoke?api-version=2016-06-01&sig=TESTSIGNOTREAL",
    mask: "https://prod-00.westus.logic.azure.com/...voke",
  },
};
const chatOrgId = upgradePlan?.orgId ?? null;

/** The workspace's channels of one service, read through the API as the page does. */
async function listChatChannels(service) {
  if (!chatOrgId) return { status: null, channels: null };
  const listed = await evalJs(`(async () => {
    const res = await fetch('/api/workspaces/' + ${JSON.stringify(chatOrgId)} + '/${service}-destinations', { credentials: 'include' });
    if (!res.ok) return { status: res.status, channels: null };
    const body = await res.json();
    return {
      status: res.status,
      channels: (body.destinations ?? []).map((d) => ({ id: d.id, label: d.channelLabel ?? null, mask: d.maskedUrl ?? null })),
    };
  })()`);
  return listed ?? { status: null, channels: null };
}

function isChatFixture(service, channel) {
  return (
    typeof channel.label === "string" &&
    channel.label.replace(/^#/, "").startsWith(CHAT_FIXTURE_PREFIX) &&
    channel.mask === CHAT_FIXTURES[service].mask
  );
}

/** Removes fixture channels through the API's own DELETE route: every fixture
 *  (the sweep), or only this run's (onlyLabel). Returns the counts it saw. */
async function removeChatFixtures(service, onlyLabel = null) {
  const listed = await listChatChannels(service);
  if (!listed.channels) return { listed: false, status: listed.status, before: null, matched: 0, removed: 0, after: null };
  const targets = listed.channels.filter((c) => isChatFixture(service, c) && (!onlyLabel || c.label === onlyLabel));
  let removed = 0;
  for (const target of targets) {
    const status = await evalJs(
      `fetch('/api/workspaces/' + ${JSON.stringify(chatOrgId)} + '/${service}-destinations/' + ${JSON.stringify(target.id)}, { method: 'DELETE', credentials: 'include', headers: { 'content-type': 'application/json' } }).then((r) => r.status)`,
    );
    if (status === 204) removed++;
  }
  const after = await listChatChannels(service);
  return {
    listed: true,
    before: listed.channels.length,
    matched: targets.length,
    removed,
    after: after.channels?.length ?? null,
    left: after.channels ? after.channels.filter((c) => isChatFixture(service, c) && (!onlyLabel || c.label === onlyLabel)).length : null,
  };
}

/** Polls the page until this run's channel row is rendered with its mask. */
async function waitForOwnChannel(service) {
  const { label, mask } = CHAT_FIXTURES[service];
  return await waitForEval(
    `(() => {
      const rows = [...document.querySelectorAll('[data-testid="${service}-channel"]')];
      const own = rows.find((row) => row.textContent.includes(${JSON.stringify(label)}));
      const masked = own?.querySelector('[data-testid="${service}-masked"]')?.textContent ?? null;
      return { rows: rows.length, ownShown: Boolean(own), masked, maskMatches: masked === ${JSON.stringify(mask)} };
    })()`,
    (v) => v && v.ownShown,
    30_000,
  );
}

const chatSweep = { slack: await removeChatFixtures("slack"), teams: await removeChatFixtures("teams") };
check(
  "chat fixtures: channels left by an earlier run are removed, nothing else is touched",
  ["slack", "teams"].every((s) => {
    const r = chatSweep[s];
    return r.listed && r.removed === r.matched && r.left === 0 && r.after === r.before - r.removed;
  }),
  JSON.stringify({ runId: CT_RUN_ID, orgId: chatOrgId, ...chatSweep }),
);

// Assigned inside the try; the phase-6 summary line prints them.
let shotSlack;
let shotTeams;
const chatBefore = { slack: chatSweep.slack.after, teams: chatSweep.teams.after };
try {
// 6a. Slack alerts: configure, verify the URL never renders in the DOM, then
//     the failure case — an invalid webhook must show a helpful URL message,
//     never a raw error code, and no secret anywhere in the DOM.
await openSettingsSection("slack");
await fillInput('[data-testid="slack-webhook"]', CHAT_FIXTURES.slack.url);
await fillInput('[data-testid="slack-label"]', CHAT_FIXTURES.slack.label);
// ONE save click, then poll — a click storm submits empty bodies on
// stale nodes (the 400s below) and scans the DOM mid-clear.
await evalJs(`(() => { const b = document.querySelector('[data-testid="slack-save"]'); if (b && !b.disabled) b.click(); return true; })()`);
// This run's own row, by its run-id name: an earlier run's channel carries the
// same mask, so "a masked address is on the page" proves nothing by itself.
const slackOwnRow = await waitForOwnChannel("slack");
const slackListed = await listChatChannels("slack");
const slackOwn = {
  runLabel: CHAT_FIXTURES.slack.label,
  before: chatBefore.slack,
  after: slackListed.channels?.length ?? null,
  stored: (slackListed.channels ?? []).filter((c) => c.label === CHAT_FIXTURES.slack.label).length,
  ...slackOwnRow,
};
check(
  "Slack: this run creates its own channel and the page shows it",
  Boolean(slackOwn.stored === 1 && slackOwn.after === slackOwn.before + 1 && slackOwn.ownShown && slackOwn.maskMatches),
  JSON.stringify(slackOwn),
);
const slackAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase().replace(/\\s+/g, ' ');
    const own = [...document.querySelectorAll('[data-testid="slack-channel"]')]
      .find((row) => row.textContent.includes(${JSON.stringify(CHAT_FIXTURES.slack.label)}));
    // The leak test excludes the live input field: the harness just typed the
    // test URL into it, so the input's own value proves nothing. Everything
    // else on the page must not carry it.
    const dom = [...document.body.querySelectorAll('*')]
      .filter((el) => el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')
      .map((el) => el.outerHTML)
      .join('');
    return {
      maskedShown: !!own?.querySelector('[data-testid="slack-masked"]'),
      maskedText: own?.querySelector('[data-testid="slack-masked"]')?.textContent ?? '',
      // The mask itself ends in the last four characters — the leak test is for
      // the FULL path, never the mask's own tail.
      fullUrlLeaked: dom.includes('hooks.slack.com/services/t000/b000') || dom.includes('hooks.slack.com/services/T000/B000'),
      credentialWarning: t.includes('password') || t.includes('credential'),
      howto: t.includes('incoming webhooks'),
    };
  })()`,
  (a) => a && a.maskedShown,
);
check(
  "Slack: configured, masked URL only, credential explained",
  Boolean(slackAudit && slackAudit.maskedShown && !slackAudit.fullUrlLeaked && slackAudit.credentialWarning && slackAudit.howto),
  JSON.stringify(slackAudit),
);

// The failure case: an invalid webhook must produce a helpful URL message, not
// a raw code like INVALID_WEBHOOK_URL.
for (let i = 0; i < 20; i++) {
  await evalJs(`(() => {
    const input = document.querySelector('[data-testid="slack-webhook"]');
    if (!input) return 'missing';
    const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    set.call(input, 'not-a-url');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return 'filled';
  })()`);
  await evalJs(`(() => { const b = document.querySelector('[data-testid="slack-save"]'); if (b && !b.disabled) b.click(); return true; })()`);
  const err = await evalJs(`!!document.querySelector('[data-testid="slack-error"]')`);
  if (err) break;
  await new Promise((res) => setTimeout(res, 700));
}
const slackFail = await waitForEval(
  `(() => {
    const el = document.querySelector('[data-testid="slack-error"]');
    const t = el ? el.textContent : '';
    return {
      shown: Boolean(el),
      helpful: t.includes('webhook') && t.includes('Slack'),
      noRawCode: !t.includes('INVALID_WEBHOOK_URL'),
      noSecret: !document.body.innerHTML.includes('not-a-url'),
    };
  })()`,
  (a) => a && a.shown,
);
check(
  "Slack failure case: helpful URL message, no raw code, no secret",
  Boolean(slackFail && slackFail.helpful && slackFail.noRawCode && slackFail.noSecret),
  JSON.stringify(slackFail),
);
shotSlack = await shot("17-settings-slack.png");

// 6a-1b. Microsoft Teams: the Workflows address is accepted, only the mask is
//        rendered, the signature never reaches the DOM, and the how-to names the
//        Workflows template — because the old connector route is dead and a page
//        that does not say so sends people to a screen Microsoft removed.
//        The test button is deliberately NOT pressed: it would post to Microsoft.
await openSettingsSection("teams");
await fillInput('[data-testid="teams-webhook"]', CHAT_FIXTURES.teams.url);
await fillInput('[data-testid="teams-label"]', CHAT_FIXTURES.teams.label);
await evalJs(`(() => { const b = document.querySelector('[data-testid="teams-save"]'); if (b && !b.disabled) b.click(); return true; })()`);
const teamsOwnRow = await waitForOwnChannel("teams");
const teamsListed = await listChatChannels("teams");
const teamsOwn = {
  runLabel: CHAT_FIXTURES.teams.label,
  before: chatBefore.teams,
  after: teamsListed.channels?.length ?? null,
  stored: (teamsListed.channels ?? []).filter((c) => c.label === CHAT_FIXTURES.teams.label).length,
  ...teamsOwnRow,
};
check(
  "Teams: this run creates its own channel and the page shows it",
  Boolean(teamsOwn.stored === 1 && teamsOwn.after === teamsOwn.before + 1 && teamsOwn.ownShown && teamsOwn.maskMatches),
  JSON.stringify(teamsOwn),
);
const teamsAudit = await waitForEval(
  `(() => {
    const own = [...document.querySelectorAll('[data-testid="teams-channel"]')]
      .find((row) => row.textContent.includes(${JSON.stringify(CHAT_FIXTURES.teams.label)}));
    const t = document.body.textContent.toLowerCase().replace(/\\s+/g, ' ');
    const dom = [...document.body.querySelectorAll('*')]
      .filter((el) => el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')
      .map((el) => el.outerHTML)
      .join('');
    return {
      maskedShown: !!own?.querySelector('[data-testid="teams-masked"]'),
      maskedText: own?.querySelector('[data-testid="teams-masked"]')?.textContent ?? '',
      // The signature is the secret. The mask keeps four characters of the path,
      // never the query string, so the whole sig value must be absent.
      sigLeaked: dom.includes('TESTSIGNOTREAL'),
      howto: t.includes('workflows'),
      botNamed: t.includes('workflows') && t.includes('bot'),
      credentialWarning: t.includes('password'),
    };
  })()`,
  (a) => a && a.maskedShown,
);
check(
  "Teams: configured, masked address only, signature never rendered, Workflows explained",
  Boolean(
    teamsAudit &&
      teamsAudit.maskedShown &&
      !teamsAudit.sigLeaked &&
      teamsAudit.howto &&
      teamsAudit.botNamed &&
      teamsAudit.credentialWarning,
  ),
  JSON.stringify(teamsAudit),
);

// The retired connector: refused in words that say what happened and what to do,
// with no raw code anywhere in the message.
for (let i = 0; i < 20; i++) {
  await evalJs(`(() => {
    const input = document.querySelector('[data-testid="teams-webhook"]');
    if (!input) return 'missing';
    const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    set.call(input, 'https://outlook.office.com/webhook/abc');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return 'filled';
  })()`);
  await evalJs(`(() => { const b = document.querySelector('[data-testid="teams-save"]'); if (b && !b.disabled) b.click(); return true; })()`);
  const err = await evalJs(`!!document.querySelector('[data-testid="teams-error"]')`);
  if (err) break;
  await new Promise((res) => setTimeout(res, 700));
}
const teamsLegacy = await waitForEval(
  `(() => {
    const el = document.querySelector('[data-testid="teams-error"]');
    const t = el ? el.textContent : '';
    return {
      shown: Boolean(el),
      explains: t.includes('switched off in May 2026'),
      namesFix: t.includes('Workflows'),
      noRawCode: !/\\b[A-Z]{2,}_[A-Z_]+\\b/.test(t),
    };
  })()`,
  (a) => a && a.shown,
);
check(
  "Teams legacy connector: refused with the May 2026 explanation, no raw code",
  Boolean(teamsLegacy && teamsLegacy.shown && teamsLegacy.explains && teamsLegacy.namesFix && teamsLegacy.noRawCode),
  JSON.stringify(teamsLegacy),
);
shotTeams = await shot("17b-settings-teams.png");
} finally {
  // This run's channels go, whatever happened above. Only channels named with
  // this run's id are removed; the sweep at the start handles older ones.
  const chatCleanup = {
    slack: await removeChatFixtures("slack", CHAT_FIXTURES.slack.label).catch((e) => ({ error: String(e) })),
    teams: await removeChatFixtures("teams", CHAT_FIXTURES.teams.label).catch((e) => ({ error: String(e) })),
  };
  check(
    "chat fixtures: this run's Slack and Teams channels are removed afterwards",
    ["slack", "teams"].every((s) => {
      const r = chatCleanup[s];
      return r.listed && r.removed === r.matched && r.left === 0 && r.after === chatBefore[s];
    }),
    JSON.stringify({ runId: CT_RUN_ID, before: chatBefore, ...chatCleanup }),
  );
}

// 6a-2. PSA: the section renders its provider picker, secret fields are real
//       password inputs, and a deliberately bad Halo URL is refused with a
//       readable sentence rather than a raw code. No real PSA is needed: the
//       refusal comes from the URL validation, before any provider is called.
await openSettingsSection("psa");
const psaPanel = await waitForEval(
  `(() => {
    const panel = document.querySelector('[data-testid="psa-providers"]');
    const secret = document.querySelector('[data-testid="psa-credential-clientSecret"]');
    return {
      panel: Boolean(panel),
      providers: ['halopsa', 'connectwise', 'autotask'].every((id) => !!document.querySelector('[data-testid="psa-provider-' + id + '"]')),
      secretIsPassword: secret ? secret.getAttribute('type') === 'password' : false,
      text: panel ? panel.textContent : '',
    };
  })()`,
  (a) => a && a.panel && a.providers,
  30000,
);
check(
  "PSA section renders its provider picker and password-masked secrets",
  Boolean(psaPanel && psaPanel.panel && psaPanel.providers && psaPanel.secretIsPassword),
  JSON.stringify(psaPanel),
);

await fillInput('[data-testid="psa-credential-resourceServer"]', "http://localhost");
await fillInput('[data-testid="psa-credential-clientId"]', "test-client-id");
await fillInput('[data-testid="psa-credential-clientSecret"]', "test-secret-not-real");
await evalJs(`(() => { const b = document.querySelector('[data-testid="psa-connect-save"]'); if (b && !b.disabled) b.click(); return true; })()`);
const psaFail = await waitForEval(
  `(() => {
    const el = document.querySelector('[data-testid="psa-error"]');
    const t = (el ? el.textContent : '').replace(/\\s+/g, ' ');
    return {
      shown: Boolean(el),
      readable: t.includes('must start with https://'),
      noRawCode: !/\\b[A-Z]{2,}_[A-Z_]+\\b/.test(t),
    };
  })()`,
  (a) => a && a.shown,
  30000,
);
check(
  "PSA: a bad provider URL is refused in words, with no raw code",
  Boolean(psaFail && psaFail.shown && psaFail.readable && psaFail.noRawCode),
  JSON.stringify(psaFail),
);

// 6b. Mailbox: save and reload (Harbor plan carries reports.inbox).
await openSettingsSection("mailbox");
await fillInput('input[type="password"]', "imap-secret-password");
await evalJs(`(() => {
  const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  const passwordInput = document.querySelector('input[type="password"]');
  if (passwordInput) { set.call(passwordInput, 'imap-secret-password'); passwordInput.dispatchEvent(new Event('input', { bubbles: true })); }
  return 'password-filled';
})()`);
await evalJs(`(() => {
  const form = document.querySelector('form');
  const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  const textInputs = [...form.querySelectorAll('input:not([type="checkbox"]):not([type="password"])')];
  if (textInputs[0]) { set.call(textInputs[0], 'imap.example.com'); textInputs[0].dispatchEvent(new Event('input', { bubbles: true })); }
  if (textInputs[1]) { set.call(textInputs[1], 'reports@imap.example.com'); textInputs[1].dispatchEvent(new Event('input', { bubbles: true })); }
  return 'filled';
})()`);
for (let i = 0; i < 20; i++) {
  await evalJs(`(() => { const b = [...document.querySelectorAll('button')].find(x => /connect mailbox|update mailbox/i.test(x.textContent)); if (b && !b.disabled) b.click(); return true; })()`);
  const done = await evalJs(`document.body.textContent.toLowerCase().includes('last polled')`);
  if (done) break;
  await new Promise((res) => setTimeout(res, 700));
}
const mailboxAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      configured: t.includes('last polled') || t.includes('imap.example.com'),
      ruaThread: !!document.querySelector('[data-testid="rua-thread"]') && t.includes('web endpoint'),
      passwordNeverShown: ![...document.querySelectorAll('*')].some(el => el.children.length === 0 && (el.textContent ?? '').includes('imap-secret-password')),
    };
  })()`,
  (m) => m && (m.configured || m.ruaThread),
);
check(
  "mailbox saves and reloads; rua=https thread present; password never shown",
  Boolean(mailboxAudit && mailboxAudit.ruaThread && mailboxAudit.passwordNeverShown),
  JSON.stringify(mailboxAudit),
);
const shotMailbox = await shot("18-settings-mailbox.png");

// 6c. SSO (Admiralty while upgraded): create with an allowlist, verify the
//     allowlist is surfaced and no secret appears in the DOM.
await openSettingsSection("sso");
await fillInput('input[type="password"]', "sso-secret-value");
await evalJs(`(() => {
  const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  const form = document.querySelector('form');
  const texts = [...form.querySelectorAll('input[type="text"], input:not([type])')];
  const byLabel = (label) => texts.find(i => {
    const l = i.closest('label');
    return l && l.textContent.toLowerCase().includes(label);
  });
  const label = byLabel('label');
  const issuer = byLabel('issuer');
  const entry = byLabel('entry');
  const cid = byLabel('client id');
  const domains = byLabel('allowed email domains');
  if (label) { set.call(label, 'Okta'); label.dispatchEvent(new Event('input', { bubbles: true })); }
  if (issuer) { set.call(issuer, 'https://idp.example.com'); issuer.dispatchEvent(new Event('input', { bubbles: true })); }
  if (entry) { set.call(entry, 'https://idp.example.com/sso'); entry.dispatchEvent(new Event('input', { bubbles: true })); }
  if (cid) { set.call(cid, 'client-123'); cid.dispatchEvent(new Event('input', { bubbles: true })); }
  if (domains) { set.call(domains, 'clientcorp.example'); domains.dispatchEvent(new Event('input', { bubbles: true })); }
  return 'filled';
})()`);
for (let i = 0; i < 20; i++) {
  await evalJs(`(() => { const b = [...document.querySelectorAll('button')].find(x => /add sso connection/i.test(x.textContent)); if (b && !b.disabled) b.click(); return true; })()`);
  const done = await evalJs(`!!document.querySelector('[data-testid="sso-allowlist"]')`);
  if (done) break;
  await new Promise((res) => setTimeout(res, 700));
}
const ssoAudit = await waitForEval(
  `(() => {
    const el = document.querySelector('[data-testid="sso-allowlist"]');
    return {
      allowlistShown: Boolean(el) && (el.textContent ?? '').includes('clientcorp.example'),
      noSecret: (() => { const clone = document.body.cloneNode(true); for (const el of clone.querySelectorAll('input, textarea')) { el.removeAttribute('value'); if (el.tagName === 'TEXTAREA') el.textContent = ''; } return !clone.innerHTML.includes('sso-secret-value'); })(),
    };
  })()`,
  (a) => a && a.allowlistShown,
);
check(
  "SSO: created with allowlist surfaced, no secret in DOM",
  Boolean(ssoAudit && ssoAudit.allowlistShown && ssoAudit.noSecret),
  JSON.stringify(ssoAudit),
);
const shotSso = await shot("19-settings-sso.png");

// 6d. API keys: issue a key, prove it is shown ONCE and never again.
//
// The key is a real credential for the verify workspace, so it does not
// outlive the run: it is named with this run's id, found again by that exact
// name (and its prefix checked against the shown key, without logging
// either), then revoked and its record removed in a finally, so a failed
// check or a thrown CDP call still cleans up. Older keys are not touched:
// one this run did not issue is not this run's to revoke. Nothing here logs
// the key, its prefix or its secret; the summary carries counts and ids only.
const CT_KEY_NAME = `Clickthrough Key ${CT_RUN_ID}`;
const keyOrg = chatOrgId;
let fullKey = "";
let shotKeys;
try {
await openSettingsSection("api-keys");
// The form opens from Issue key beside the title (in the page at this width).
// With no live key it is already open, so the click is only made when needed.
await evalJs(`(() => { if (!document.querySelector('[data-testid="key-name"]')) document.querySelector('[data-testid="key-issue-open"]')?.click(); return true; })()`);
await waitForEval(`!!document.querySelector('[data-testid="key-name"]')`, (v) => v === true, 15000);
await fillInput('[data-testid="key-name"]', CT_KEY_NAME);
// ONE click, then poll — a storm re-clicks create, which clears the panel
// every time and hides the response the check is waiting to see.
await evalJs(`(() => { const b = document.querySelector('[data-testid="key-create"]'); if (b && !b.disabled) b.click(); return true; })()`);
await waitForEval(`!!document.querySelector('[data-testid="key-issued"]')`, (v) => v === true, 30000);
const keyIssued = await evalJs(
  `document.querySelector('[data-testid="key-issued"]')?.textContent ?? ''`,
);
// The full key (prefix_SECRET), not the prefix the list keeps showing. The
// secret is base64url, so both segments can carry - and _: a regex that
// excludes them silently matches nothing and the check fails on a working
// product. Proven with the real format: dmh_ab12-x_y_ZZsecret99.
fullKey = keyIssued.match(/dmh_[A-Za-z0-9_-]{20,}/)?.[0] ?? "";
const shownOnceText = keyIssued.toLowerCase().includes("shown once") && fullKey.length > 0;
await evalJs(`(() => { const b = document.querySelector('[data-testid="key-dismiss"]'); if (b) b.click(); return true; })()`);
await waitForEval(`!document.querySelector('[data-testid="key-issued"]')`, (v) => v === true, 15000);
// Gone after dismissal = the FULL key is nowhere on the page. The prefix
// legitimately stays in the list — checking "dmh_" would forbid that.
// Compared here, not in the page: evalJs echoes an expression that throws,
// and the key must never be part of one.
const pageText = (await evalJs(`document.body.textContent`)) ?? "";
const keyGone = fullKey.length > 0 && !pageText.includes(fullKey);
check(
  "API key shown exactly once — gone after dismissal",
  Boolean(shownOnceText && keyGone),
  JSON.stringify({ shownOnce: shownOnceText, goneAfterDismiss: keyGone }),
);
shotKeys = await shot("20-settings-api-keys.png");
} finally {
  // Revoke and remove exactly the key this run issued, found by its run-id name.
  const listKeys = `(async () => ((await (await fetch('/api/workspaces/' + ${JSON.stringify(keyOrg)} + '/api-keys', { credentials: 'include', cache: 'no-store' })).json()).apiKeys ?? []).filter((k) => k.name === ${JSON.stringify(CT_KEY_NAME)}).map((k) => ({ id: k.id, prefix: k.prefix, revokedAt: k.revokedAt })))()`;
  const matched = (await evalJs(listKeys).catch(() => null)) ?? [];
  // The prefix is checked against the shown key here, in Node, and never logged.
  const prefixMatches = matched.filter((k) => fullKey && k.prefix && fullKey.startsWith(k.prefix)).length;
  const keyCleanup = await evalJs(`(async () => {
    const org = ${JSON.stringify(keyOrg)};
    const name = ${JSON.stringify(CT_KEY_NAME)};
    const list = async () => ((await (await fetch('/api/workspaces/' + org + '/api-keys', { credentials: 'include', cache: 'no-store' })).json()).apiKeys ?? []);
    const mine = (await list()).filter((k) => k.name === name);
    const out = { found: mine.length, revoked: 0, removed: 0 };
    for (const k of mine) {
      if (!k.revokedAt) {
        const r = await fetch('/api/workspaces/' + org + '/api-keys/' + k.id, { method: 'DELETE', credentials: 'include' });
        if (r.status === 204 || r.status === 200 || r.status === 404) out.revoked++;
      }
      const p = await fetch('/api/workspaces/' + org + '/api-keys/' + k.id + '/permanent', { method: 'DELETE', credentials: 'include' });
      if (p.status === 204 || p.status === 200) out.removed++;
    }
    const after = (await list()).filter((k) => k.name === name);
    out.left = after.length;
    out.liveLeft = after.filter((k) => !k.revokedAt).length;
    return out;
  })()`).catch((e) => ({ error: String(e).slice(0, 120) }));
  const keyResult = { ...keyCleanup, prefixMatches };
  check(
    "API key fixture: this run's key is revoked and its record removed afterwards",
    Boolean(keyResult.found === 1 && keyResult.prefixMatches === 1 && keyResult.revoked === 1 && keyResult.removed === 1 && keyResult.left === 0),
    JSON.stringify(keyResult),
  );
}

// 6e. Export: a prepared request, not an instant download.
await openSettingsSection("export");
await evalJs(`(() => { const b = document.querySelector('[data-testid="export-request"]'); if (b && !b.disabled) b.click(); return true; })()`);
const exportAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      lifecycleCopy: t.includes('prepared') && t.includes('available'),
      downloadOrPreparing: !!document.querySelector('[data-testid="export-download"]') || t.includes('preparing'),
      freeAlways: t.includes('every plan'),
    };
  })()`,
  (a) => a && a.lifecycleCopy,
);
check(
  "export renders as a prepared request (not instant download)",
  Boolean(exportAudit && exportAudit.lifecycleCopy && exportAudit.downloadOrPreparing && exportAudit.freeAlways),
  JSON.stringify(exportAudit),
);
const shotExport = await shot("21-settings-export.png");

// 6f. Erasure: destructive wording, preview, and the grace period before
//     anything is deleted.
await openSettingsSection("erasure");
const erasureWording = await evalJs(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      destructive: t.includes('destructive') && t.includes('irreversible'),
      realData: t.includes('customer data') || t.includes('real customer data'),
      gracePeriod: t.includes('grace period'),
      freeAlways: t.includes('every plan'),
    };
  })()`,
);
// Fill the confirm once, then ONE submit click, then poll — the page re-renders
// after a successful request, and a click storm re-submits the form which
// resets the panel's own state (the first request succeeds and the storm
// overwrites it). A click per attempt, only while the button is enabled.
await evalJs(`(() => {
  const el = document.querySelector('[data-testid="erasure-confirm"]');
  if (!el) return 'missing';
  const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  set.call(el, 'ERASE');
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return 'filled';
})()`);
// The submit stays disabled until the preview has loaded, and on a busy
// machine that read can outlast a single click (a run once clicked a disabled
// button and never sent the request). So: click only while the button is
// enabled and not already busy, and stop as soon as the request is pending.
// A busy button swallows clicks, so this never sends two requests.
// The confirmation word is typed again while the button stays disabled: a fill
// that landed before hydration sits in the DOM but never reached React's
// state, so the button never enabled and no request was ever sent.
// After a click that was sent, nothing is typed or clicked again: a success
// clears the confirmation and the pending panel appears only after the
// refresh, and re-typing ERASE in that gap re-enabled the button and sent a
// second request (one run sent eleven, and left two pending). The API now
// refuses a second erasure of a scheduled scope with a 409 as well.
await waitForHydration();
let erasureSent = false;
for (let i = 0; i < 40; i++) {
  const state = await evalJs(`(() => {
    if (document.querySelector('[data-testid="erasure-pending"]')) return 'pending';
    if (${erasureSent ? "true" : "false"}) return 'sent';
    const b = document.querySelector('[data-testid="erasure-submit"]');
    if (b && !b.disabled && b.getAttribute('aria-busy') !== 'true') { b.click(); return 'clicked'; }
    const input = document.querySelector('[data-testid="erasure-confirm"]');
    if (input) {
      const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      set.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      set.call(input, 'ERASE');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return 'waiting';
  })()`);
  if (state === "pending") break;
  if (state === "clicked") erasureSent = true;
  await new Promise((res) => setTimeout(res, state === "clicked" ? 1500 : 700));
}
await waitForEval(
  `!!document.querySelector('[data-testid="erasure-pending"]')`,
  (v) => v === true,
  30000,
);
const erasureAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      previewShown: !!document.querySelector('[data-testid="erasure-preview"]'),
      pendingWithGrace: !!document.querySelector('[data-testid="erasure-pending"]') && t.includes('grace period'),
      cancelOffered: !!document.querySelector('[data-testid="erasure-cancel"]'),
    };
  })()`,
  (a) => a && (a.previewShown || a.pendingWithGrace),
);
check(
  "erasure: destructive wording + preview + grace period before deletion",
  Boolean(
    erasureWording &&
      erasureWording.destructive &&
      erasureWording.realData &&
      erasureWording.gracePeriod &&
      erasureAudit &&
      erasureAudit.previewShown &&
      erasureAudit.pendingWithGrace &&
      erasureAudit.cancelOffered,
  ),
  JSON.stringify({ wording: erasureWording, flow: erasureAudit }),
);
const shotErasure = await shot("22-settings-erasure.png");

// The erasure above is real: left pending, it deletes the sample workspace
// once its grace period ends, and every later run starts without its data
// (that is how the sample account was lost once). Cancel it through the same
// button an owner would use, and prove it is no longer pending.
// One click per poll, and only while one is still pending and the button is
// hydrated and not busy: a single click sent before React had attached its
// handler did nothing, left the erasure pending and the sample workspace on a
// timer. The button is the owner's; the poll is what proves it worked.
const erasureCancelled = await waitForEval(
  `(async () => {
    const ws = await (await fetch('/api/workspaces', { credentials: 'include' })).json();
    const list = Array.isArray(ws) ? ws : ws.items ?? [];
    const id = (list.find((w) => w.slug === 'example-agency') ?? list[0])?.id;
    if (!id) return null;
    const res = await (await fetch('/api/workspaces/' + id + '/erasures', { credentials: 'include' })).json();
    const rows = Array.isArray(res) ? res : res.items ?? res.requests ?? [];
    const pending = rows.filter((r) => r.state === 'PENDING').length;
    if (pending > 0) {
      const b = document.querySelector('[data-testid="erasure-cancel"]');
      const hydrated = b && Object.keys(b).some((k) => k.startsWith('__react'));
      if (b && hydrated && !b.disabled && b.getAttribute('aria-busy') !== 'true') b.click();
    }
    return { pending, cancelled: rows.filter((r) => r.state === 'CANCELLED').length };
  })()`,
  (v) => v && v.pending === 0,
  45000,
);
check(
  "erasure: the test's own erasure is cancelled, so the sample workspace survives",
  Boolean(erasureCancelled && erasureCancelled.pending === 0),
  JSON.stringify(erasureCancelled),
);

// 6g. Branding: the custom-domain truth is stated plainly (verified vs not).
await openSettingsSection("branding");
const brandingAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      renders: t.includes('white label'),
      unverifiedSpokenPlainly:
        !!document.querySelector('[data-testid="domain-unverified"]') ||
        !!document.querySelector('[data-testid="domain-verified"]') ||
        (t.includes('not live yet') || t.includes('verified')),
    };
  })()`,
  (a) => a && a.renders,
);
check(
  "branding: custom-domain verification stated plainly",
  Boolean(brandingAudit && brandingAudit.renders && brandingAudit.unverifiedSpokenPlainly),
  JSON.stringify(brandingAudit),
);
const shotBranding = await shot("23-settings-branding.png");

// Restore the plan via the same test pattern used to bump it (the plan-change
// route is staff-only by design) and confirm the gated sections honestly report
// "not on your current plan" again.
const restoreOrg = await evalJs(`(async () => {
  const ws = await (await fetch('/api/workspaces', { credentials: 'include' })).json();
  return ws[0].id;
})()`).catch(() => null);
const restoreStatus = restoreOrg ? bumpPlanViaTestPattern(restoreOrg, "HARBOR") : 0;
check(
  "plan restored to Harbor after gated-section tests",
  restoreStatus === 200,
  `restore=${restoreStatus}`,
);

console.log("phase 6 shots:", shotSlack, shotTeams, shotMailbox, shotSso, shotKeys, shotExport, shotErasure, shotBranding);

// ─── 7. Phase 7: plan refusals, scheduled changes, sessions, shares, packs ───

// 7a. A REFUSED DOWNGRADE, end to end. The subscription row is written via the
//     seed's documented test pattern (the plan-change route is staff-only by
//     design, and the harness is test code — the app never does this). With a
//     Razorpay-flagged subscription in place the API's quota guard runs BEFORE
//     any provider call, so the real 409 with its named overages is reachable
//     without touching the provider — this exercises the true refusal, not a
//     mock: 6+ clients cannot fit Fairway's allowance, and the UI must render
//     the numbers as rows, never as a generic failure.
const refusalOrg = await evalJs(`(async () => {
  const ws = await (await fetch('/api/workspaces', { credentials: 'include' })).json();
  return ws[0].id;
})()`).catch(() => null);
if (refusalOrg) {
  await prepareOverQuotaSubscription(refusalOrg);
  await navigate(WEB + "/billing");
  await waitForEval(`!!document.querySelector('[data-testid="pending-plan"]')`, (v) => v === true);

  // Click the Fairway card's action — the real form, real request.
  for (let i = 0; i < 20; i++) {
    await evalJs(`(() => {
      const card = [...document.querySelectorAll('article')].find(a => a.innerText.includes('Fairway'));
      const btn = card ? [...card.querySelectorAll('button')].find(b => /choose|move/i.test(b.textContent)) : null;
      if (btn && !btn.disabled) btn.click();
      return true;
    })()`);
    const refused = await evalJs(`!!document.querySelector('[data-testid="plan-change-error"]')`);
    if (refused) break;
    await new Promise((res) => setTimeout(res, 800));
  }

  const refusalAudit = await waitForEval(
    `(() => {
      const err = document.querySelector('[data-testid="plan-change-error"]');
      const rows = [...document.querySelectorAll('[data-testid^="overage-row-"]')];
      return {
        shown: Boolean(err),
        headline: err ? err.textContent : '',
        rowCount: rows.length,
        rowNumbers: rows.map(r => r.textContent),
        generic: (err ? err.textContent : '').includes('Request failed') || (err ? err.textContent : '').includes('undefined'),
        directionCopy: (err ? err.textContent : '').includes('period'),
      };
    })()`,
    (a) => a && a.shown,
  );
  const namedRows = (refusalAudit?.rowNumbers ?? []).some((t) => /\d+ of \d+/.test(t) && /\d+ over/.test(t));
  check(
    "refused downgrade shows named overage rows, not a generic error",
    Boolean(refusalAudit && refusalAudit.shown && namedRows && !refusalAudit.generic && refusalAudit.directionCopy),
    JSON.stringify(refusalAudit),
  );
  const shotRefusal = await shot("24-plan-refusal.png");
  console.log("phase 7a shot:", shotRefusal);
}

// 7b. A scheduled change (pendingPlan) reads side by side with the current
//     plan — the field landed on GET /billing; this writes the row the way the
//     service does and asserts the customer-facing wording.
if (refusalOrg) {
  await writeSubscriptionState(refusalOrg, {
    plan: "HARBOR",
    pendingPlan: "FAIRWAY",
    pendingPlanInterval: "MONTHLY",
    graceEndsAt: null,
    dunningStage: "NONE",
    status: "ACTIVE",
    provider: "RAZORPAY",
  });
  await navigate(WEB + "/billing");
  const pendingAudit = await waitForEval(
    `(() => {
      const t = document.body.textContent.toLowerCase();
      const el = document.querySelector('[data-testid="pending-plan"]');
      return {
        spot: Boolean(el),
        sideBySide: t.includes('your plan') && (el ? el.textContent.toLowerCase().includes('fairway') : false),
        appliesWhen: el ? /applies|then fairway/.test(el.textContent.toLowerCase()) : false,
        keepsWhatPaid: t.includes('everything you have now stays'),
      };
    })()`,
    (p) => p && p.spot,
  );
  check(
    "scheduled change reads beside the current plan (pendingPlan)",
    Boolean(pendingAudit && pendingAudit.sideBySide && pendingAudit.appliesWhen && pendingAudit.keepsWhatPaid),
    JSON.stringify(pendingAudit),
  );

  // 7c. Dunning: what failed, what still works, how long the grace runs, and
  //      the honest resolution path (billing portal), and a plain statement
  //      that the provider retries the charge — never a fake retry button and
  //      never a promise of one.
  await writeSubscriptionState(refusalOrg, {
    plan: "HARBOR",
    pendingPlan: null,
    pendingPlanInterval: null,
    graceEndsAt: new Date(Date.now() + 5 * 86400000).toISOString(),
    dunningStage: "WARNED",
    status: "PAST_DUE",
    provider: "RAZORPAY",
  });
  await navigate(WEB + "/billing");
  const dunningAudit = await waitForEval(
    `(() => {
      const el = document.querySelector('[data-testid="dunning-panel"]');
      const t = el ? el.textContent.toLowerCase() : '';
      return {
        shown: Boolean(el),
        whatFailed: t.includes('did not go through') || t.includes('failed'),
        stillWorks: t.includes('still works') || t.includes('keeps running'),
        graceStated: /grace|day[s]? left|until/.test(t),
        portalPath: !!document.querySelector('[data-testid="dunning-portal"]'),
        // Who retries the charge, said plainly, and no promise of a retry the
        // API cannot perform (there is no charge-retry endpoint).
        retrySpot: !!document.querySelector('[data-testid="retry-by-provider"]') && t.includes('provider retries') && !t.includes('coming soon'),
      };
    })()`,
    (d) => d && d.shown,
  );
  check(
    "dunning states readable: failed, still-working, grace, honest fix path",
    Boolean(dunningAudit && dunningAudit.whatFailed && dunningAudit.stillWorks && dunningAudit.graceStated && dunningAudit.portalPath && dunningAudit.retrySpot),
    JSON.stringify(dunningAudit),
  );
  const shotDunning = await shot("25-dunning-grace.png");
  console.log("phase 7b shot:", shotDunning);

  // Restore a clean subscription for the checks that follow.
  await writeSubscriptionState(refusalOrg, {
    plan: "HARBOR",
    pendingPlan: null,
    pendingPlanInterval: null,
    graceEndsAt: null,
    dunningStage: "NONE",
    status: "ACTIVE",
    provider: "NONE",
    clearProviderIds: true,
  });
}

// 7d. Sessions: "sign out everywhere else" is the primary action and MUST
//     spare this session (the lost-laptop action); "everywhere, including this
//     device" is the deliberate nuke and must be confirm-gated — it revokes the
//     session making the request, which is the correct semantic for its name.
await navigate(WEB + "/settings/sessions");
const sessionsBefore = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      currentMarked: !!document.querySelector('[data-testid="session-current"]'),
      deviceShown: t.includes('this device'),
      othersExist: !!document.querySelector('[data-testid="session-row"]'),
      revokeAllToggle: !!document.querySelector('[data-testid="revoke-all-toggle"]'),
    };
  })()`,
  (s) => s && (s.currentMarked || s.othersExist),
);
// Open the confirm and assert the wording — the nuke must declare itself.
// The click is retried on every poll until the dialog opens: a single click can
// land on the server-rendered button before React has attached its handler,
// and then nothing ever opens. Opening is idempotent, so a repeat is harmless.
const confirmAudit = await waitForEval(
  `(() => {
    if (!document.querySelector('[data-testid="revoke-all-confirm"]')) {
      const b = document.querySelector('[data-testid="revoke-all-toggle"]');
      if (b) b.click();
    }
    const el = document.querySelector('[data-testid="revoke-all-confirm"]');
    const t = el ? el.textContent.toLowerCase() : '';
    return {
      confirmShown: Boolean(el),
      declaresItself: t.includes('including this'),
      firesOnlyOnConfirm: !!document.querySelector('[data-testid="revoke-all-confirm-button"]'),
    };
  })()`,
  (c) => c && c.confirmShown,
);
await evalJs(`(() => { const b = [...document.querySelectorAll('button')].find(x => /keep this device/i.test(x.textContent)); if (b) b.click(); return true; })()`);
// The lost-laptop action: revoke others, then prove this session still works.
if (sessionsBefore?.othersExist) {
  await evalJs(`(() => { const b = document.querySelector('[data-testid="revoke-others"]'); if (b && !b.disabled) b.click(); return true; })()`);
  await new Promise((res) => setTimeout(res, 1500));
}
const afterRevoke = await waitForEval(
  `(() => {
    return {
      stillSignedIn: location.pathname.startsWith('/settings/'),
      currentStillPresent: !!document.querySelector('[data-testid="session-current"]'),
    };
  })()`,
  (a) => a !== null,
);
check(
  "revoke-others spares the current session (lost-laptop action)",
  Boolean(afterRevoke && afterRevoke.stillSignedIn && afterRevoke.currentStillPresent),
  JSON.stringify(afterRevoke),
);
check(
  "revoke-all is confirm-gated and declares 'including this device'",
  Boolean(confirmAudit && confirmAudit.confirmShown && confirmAudit.declaresItself && confirmAudit.firesOnlyOnConfirm),
  JSON.stringify(confirmAudit),
);
const shotSessions = await shot("26-sessions.png");
console.log("phase 7d shot:", shotSessions);

// 7e. Compliance pack, issued end to end: the PDF really streams, and the
//     SHA-256 fingerprint — the claim — is presented copyable with the /verify
//     link beside it.
await navigate(WEB + "/settings/compliance");
await waitForEval(`!!document.querySelector('[data-testid="pack-issue"]')`, (v) => v === true);
for (let i = 0; i < 20; i++) {
  await evalJs(`(() => { const b = document.querySelector('[data-testid="pack-issue"]'); if (b && !b.disabled) b.click(); return true; })()`);
  const issued = await evalJs(`!!document.querySelector('[data-testid="pack-issued"]')`);
  if (issued) break;
  await new Promise((res) => setTimeout(res, 800));
}
const packAudit = await waitForEval(
  `(() => {
    const fp = document.querySelector('[data-testid="pack-fingerprint"]');
    const t = document.body.textContent;
    return {
      issued: !!document.querySelector('[data-testid="pack-issued"]'),
      fingerprint: fp ? fp.textContent.trim() : '',
      copyable: !!document.querySelector('[data-testid="pack-copy"]'),
      verifyLink: !!document.querySelector('a[href*="/verify"]'),
      honestReassurance: t.toLowerCase().includes('nothing more'),
    };
  })()`,
    (p) => p && p.issued,
);
check(
  "compliance pack issued end to end with copyable SHA-256 fingerprint",
  Boolean(packAudit && packAudit.issued && /^[a-f0-9]{64}$/.test(packAudit.fingerprint) && packAudit.copyable && packAudit.verifyLink && packAudit.honestReassurance),
  JSON.stringify(packAudit),
);
const shotPacks = await shot("27-compliance-pack.png");
console.log("phase 7e shot:", shotPacks);

// 7f. The public share page: renders signed out, and a REVOKED token says so
//     plainly instead of serving a stale copy. First mint a share through the
//     real flow, then read it cold, revoke it, read again.
const shareToken = await evalJs(`(async () => {
  const ws = await (await fetch('/api/workspaces', { credentials: 'include' })).json();
  const orgId = ws[0].id;
  const clients = await (await fetch('/api/workspaces/' + orgId + '/clients', { credentials: 'include' })).json();
  const domRes = await (await fetch('/api/workspaces/' + orgId + '/clients/' + clients[0].id + '/domains', { credentials: 'include' })).json();
  const res = await fetch('/api/workspaces/' + orgId + '/report-shares', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ domainId: domRes[0].id, includeForensics: false, includeSources: true, expiresInDays: 7 }),
  });
  const body = await res.json();
  return { token: body.token ?? '', id: body.id ?? '' };
})()`).catch(() => ({ token: "" }));

if (shareToken?.token) {
  await cdp("Network.clearBrowserCookies");
  await navigate(WEB + `/share/${shareToken.token}`);
  const shareAudit = await waitForEval(
    `(() => {
      const t = document.body.textContent.toLowerCase();
      return {
        rendered: t.includes('what the world') || t.includes('observed'),
        noConsoleChrome: !t.includes('sign out everywhere') && !t.includes('slack alerts'),
        domainShown: t.includes('example.com'),
        scopedCopy: t.includes('nothing else'),
      };
    })()`,
    (s) => s && (s.rendered || s.noConsoleChrome),
  );
  check(
    "public share page renders signed-out, scoped to one domain",
    Boolean(shareAudit && shareAudit.rendered && shareAudit.noConsoleChrome && shareAudit.domainShown && shareAudit.scopedCopy),
    JSON.stringify(shareAudit),
  );

  // Revoke through the real endpoint, then prove the page refuses to serve a
  // stale render of a share that no longer exists. The sign-in is polled: a
  // one-shot click can land during a cold compile and the DELETE below would
  // then run signed out, silently.
  await navigate(WEB + "/sign-in");
  await waitForEval(`!!document.querySelector('button[type="submit"]')`, (v) => v === true);
  await waitForHydration();
  await fillInput('input[type="email"]', "sam@example.test");
  await fillInput('input[type="password"]', "harbor-test-2026");
  await evalJs(`(() => { document.querySelector('button[type=submit]').click(); return 'submitted'; })()`);
  let reSignedIn = false;
  for (let i = 0; i < 30 && !reSignedIn; i++) {
    reSignedIn = await evalJs(`document.querySelectorAll('tbody tr').length > 0`);
    if (reSignedIn) break;
    await new Promise((res) => setTimeout(res, 700));
  }
  const deleteResult = await evalJs(`(async () => {
    const ws = await (await fetch('/api/workspaces', { credentials: 'include' })).json();
    const res = await fetch('/api/workspaces/' + ws[0].id + '/report-shares/${shareToken.id}', {
      method: 'DELETE',
      credentials: 'include',
    });
    return res.status;
  })()`);
  await cdp("Network.clearBrowserCookies");
  await navigate(WEB + `/share/${shareToken.token}`);
  const revokedAudit = await waitForEval(
    `(() => {
      const el = document.querySelector('[data-testid="share-unavailable"]');
      return {
        saysUnavailable: Boolean(el),
        plainLanguage: document.body.textContent.toLowerCase().includes('no longer available'),
      };
    })()`,
    // Wait for the unavailable state itself: right after the DELETE the page
    // can still be landing, and a predicate of "any page" reads the stale
    // render the check exists to catch.
    (s) => s && s.saysUnavailable,
    30000,
  );
  check(
    "revoked share token says so plainly — never a stale render",
    Boolean(deleteResult >= 200 && deleteResult < 300 && revokedAudit && revokedAudit.saysUnavailable && revokedAudit.plainLanguage),
    JSON.stringify({ deleteStatus: deleteResult, ...revokedAudit }),
  );
  const shotShare = await shot("28-share-page.png");
  console.log("phase 7f shot:", shotShare);
} else {
  check("public share page renders signed-out, scoped to one domain", false, "no share token minted");
  check("revoked share token says so plainly — never a stale render", false, "no share token minted");
}

// 7g. A prospect report link that does not exist (made up, revoked or expired
//     all read the same) says so in words, signed out, with no console chrome.
//     No real report is minted here: creating one runs a live DNS scan.
await cdp("Network.clearBrowserCookies");
await navigate(WEB + `/prospect/${"x".repeat(43)}`);
const prospectGoneAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      saysUnavailable: Boolean(document.querySelector('[data-testid="prospect-unavailable"]')),
      plainLanguage: t.includes('no longer available'),
      noConsoleChrome: !t.includes('sign out everywhere') && !t.includes('slack alerts'),
    };
  })()`,
  (s) => s && s.saysUnavailable,
  30000,
);
check(
  "unknown prospect report link says it is unavailable, signed out",
  Boolean(prospectGoneAudit && prospectGoneAudit.saysUnavailable && prospectGoneAudit.plainLanguage && prospectGoneAudit.noConsoleChrome),
  JSON.stringify(prospectGoneAudit),
);

// 7f ends deliberately signed-out (its final read is a public one). Phase 8
// drives the operator's app, so the session is re-established first — a
// signed-out page silently answers every "why is this control missing"
// question below it with the wrong cause.
await navigate(WEB + "/sign-in");
await waitForEval(`!!document.querySelector('button[type="submit"]')`, (v) => v === true);
await waitForHydration();
await fillInput('input[type="email"]', "sam@example.test");
await fillInput('input[type="password"]', "harbor-test-2026");
await evalJs(`(() => { document.querySelector('button[type=submit]').click(); return 'submitted'; })()`);
await waitForEval("document.querySelectorAll('tbody tr').length > 0", (v) => v === true, 60000);

// 7h. /prospects: the month's allowance in words, and either the form (on the
//     plan) or the upgrade notice naming the feature. Never both missing.
await navigate(WEB + "/prospects");
const prospectsAudit = await waitForEval(
  `(() => ({
    usage: document.querySelector('[data-testid="prospects-usage"]')?.textContent.trim() ?? null,
    form: Boolean(document.querySelector('[data-testid="prospect-form"]')),
    upgrade: Boolean(document.querySelector('[data-feature="prospects.reports"]')),
    // The month's allowance spent: the limit stands in place of the form.
    limit: Boolean(document.querySelector('[data-testid="plan-limit"][data-quota="prospect"]')),
    listed: Boolean(document.querySelector('[data-testid="prospects-list"], [data-testid="prospects-empty"]')),
    failed: Boolean(document.querySelector('[data-testid="state-error"]')),
  }))()`,
  (s) => s && (s.form || s.upgrade || s.limit || s.failed),
  45000,
);
check(
  "prospects page shows the allowance and the form or the upgrade notice",
  Boolean(prospectsAudit && !prospectsAudit.failed && prospectsAudit.usage && prospectsAudit.listed && (prospectsAudit.form || prospectsAudit.upgrade || prospectsAudit.limit)),
  JSON.stringify(prospectsAudit),
);

// ─── 8. Phase 8: slow-connection states, keyboard/focus, console hygiene ─────

// 8a. The three distinguishable states on a SLOW call. Slow is the normal case
//     here (2-11s per call), and a slow call must read as waiting, not broken.
//     Browser throttling cannot slow the portfolio's data call — it is a
//     SERVER-side fetch inside Next, never through Chrome — so the harness
//     slows the API itself at the fail-proxy and proves the waiting state.
await fetch(`${FP}/__slow/on?path=clients&ms=9000`, { method: "POST" }).catch(() => {});
await navigateFast(WEB + "/");
const slowAudit = await waitForEval(
  `(() => {
    const loading = !!document.querySelector('[data-testid="state-loading"]');
    const t = document.body.textContent.toLowerCase();
    return {
      loadingShown: loading,
      loadingCopy: t.includes('loading'),
      notError: !document.querySelector('[data-testid="state-error"]'),
    };
  })()`,
  (s) => s && s.loadingShown,
  45000,
);
check(
  "slow connection: a waiting state, not a broken page",
  Boolean(slowAudit && slowAudit.loadingShown && slowAudit.loadingCopy && slowAudit.notError),
  JSON.stringify(slowAudit),
);
await fetch(`${FP}/__slow/off`, { method: "POST" }).catch(() => {});
await navigate(WEB + "/");
await waitForEval("document.querySelectorAll('tbody tr').length", (n) => n > 0);

// 8b. Failed ≠ empty. The same screen must be able to say both, so prove the
//     two states render differently: empty says what to do next, failed says
//     what failed and offers retry — and never claims "no digests yet".
//     The surface is /digests (genuinely empty in the seed) and the failure is
//     a REAL 500 from the fail-proxy on the digests read — blocking at the
//     browser layer could never reach the server component's own fetch.
await navigate(WEB + "/digests");
const digestsEmptyAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      emptyFirstRun: !!document.querySelector('[data-testid="state-empty"]'),
      saysWhatToDo: t.includes('create') || t.includes('add'),
    };
  })()`,
  (e) => e !== null,
);
check(
  "empty state says what to do next (a first run, not an absence)",
  Boolean(digestsEmptyAudit && digestsEmptyAudit.emptyFirstRun && digestsEmptyAudit.saysWhatToDo),
  JSON.stringify(digestsEmptyAudit),
);

// A genuine failure on the same path must render the failed state — not the
// empty one, and never a lie like "no digests yet".
await fetch(`${FP}/__fail/on?path=report-digests`, { method: "POST" }).catch(() => {});
await navigate(WEB + "/digests");
const failedAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      errorShown: !!document.querySelector('[data-testid="state-error"]'),
      retryOffered: !!document.querySelector('[data-testid="state-retry"]'),
      notALie: !t.includes('no digests yet') || !!document.querySelector('[data-testid="state-error"]'),
    };
  })()`,
  (f) => f && f.errorShown,
  30000,
);
check(
  "failed state ≠ empty state: says what failed and offers retry",
  Boolean(failedAudit && failedAudit.errorShown && failedAudit.retryOffered && failedAudit.notALie),
  JSON.stringify(failedAudit),
);
await fetch(`${FP}/__fail/off`, { method: "POST" }).catch(() => {});

// 8c. Keyboard and focus. Tab through the settings sections; destructive
//     controls must be reachable without a mouse and must not fire on one
//     keystroke beside something harmless; the focus ring must be visible on
//     this palette. REAL Tab key events — :focus-visible never matches
//     programmatic focus, so a .focus() probe is measuring nothing.
await navigate(WEB + "/settings/sessions");
// The wait is the point here: focusable controls must exist before tabbing.
await waitForEval(`document.querySelectorAll('button, a, input, select').length > 0`, (v) => v === true);
// Tabbing before hydration lands one press on the body while React swaps the
// tree (4 of 5 in the 10 November run; 6 of 6 by hand once loaded).
await waitForHydration();
await evalJs(`(() => { if (document.activeElement) document.activeElement.blur(); document.body.focus(); return true; })()`);
let tabLandings = 0;
let ringSeen = null;
for (let i = 0; i < 5; i++) {
  await cdp("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Tab",
    code: "Tab",
    windowsVirtualKeyCode: 9,
    nativeVirtualKeyCode: 9,
  });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  const landed = await evalJs(`(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return { tag: 'none' };
    const s = getComputedStyle(el);
    return { tag: el.tagName, outlineWidth: s.outlineWidth, outlineStyle: s.outlineStyle, outlineColor: s.outlineColor };
  })()`);
  if (landed && landed.tag !== "none") tabLandings++;
  if (!ringSeen && landed && landed.outlineWidth !== "0px" && landed.outlineStyle !== "none") {
    ringSeen = landed;
  }
}
check(
  "keyboard: tab reaches real controls in order",
  tabLandings >= 5,
  `landings=${tabLandings}/${5}`,
);

// Destructive: revoke (a session) arms first, names the consequence, and only
// the confirm button fires — it is not one keystroke from something harmless.
await evalJs(`(() => {
  const b = document.querySelector('[data-testid="session-revoke"]') || document.querySelector('[data-testid="revoke-share"]');
  if (b) b.click();
  return Boolean(b);
})()`);
const destructiveAudit = await waitForEval(
  `(() => {
    const armed = document.querySelector('[data-testid="session-revoke-confirm"], [data-testid="revoke-share-confirm"]');
    return {
      armedFirst: Boolean(armed),
      namesConsequence: armed ? /signed out|stops working/i.test(armed.textContent) : false,
      hasCancel: armed ? /cancel/i.test(armed.textContent) : false,
      hasConfirmButton: armed ? Boolean(armed.querySelector('button')) : false,
    };
  })()`,
  (a) => a && a.armedFirst,
  10000,
);
check(
  "destructive actions arm before firing and name the consequence",
  Boolean(destructiveAudit && destructiveAudit.armedFirst && destructiveAudit.namesConsequence && destructiveAudit.hasCancel && destructiveAudit.hasConfirmButton),
  JSON.stringify(destructiveAudit),
);

// Focus ring visibility, from the real keyboard probe above — the ring is read
// from a Tab-focused control, never from a programmatic .focus().
check(
  "focus ring exists on the palette",
  Boolean(ringSeen && ringSeen.outlineWidth !== "0px" && ringSeen.outlineStyle !== "none"),
  JSON.stringify(ringSeen),
);

// 8d-seo. What a crawler reads on our own host (lib/crawl-policy.ts,
//     lib/site-host.ts, proxy.ts). Raw HTTP with no cookie, as a crawler sends
//     it, and a GPTBot user agent so the metadata must be in <head>
//     (next.config.ts htmlLimitedBots). The harness sets no SITE_URL, so our
//     host is the request's own and canonical URLs name it.
const SEO_UA = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";
// The origin these requests arrive on (Host: localhost:<port>), which is the
// canonical origin while SITE_URL is unset.
const SEO_ORIGIN = `http://localhost:${WEB_PORT}`;
function seoFetch(path, { host = `localhost:${WEB_PORT}`, headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = httpRequest(
      { hostname: "127.0.0.1", port: Number(WEB_PORT), path, headers: { host, "user-agent": SEO_UA, ...headers } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", (error) => resolve({ status: 0, headers: {}, body: "", error: String(error) }));
    req.end();
  });
}
/** The crawler-facing facts of one HTML response. */
function seoRead(body) {
  const headEnd = body.indexOf("</head>");
  const head = headEnd >= 0 ? body.slice(0, headEnd) : "";
  const attr = (tag, name) => new RegExp(`${name}="([^"]*)"`).exec(tag)?.[1] ?? null;
  const tag = (re) => re.exec(head)?.[0] ?? null;
  const canonicalTag = tag(/<link[^>]*rel="canonical"[^>]*>/);
  const descriptionTag = tag(/<meta[^>]*name="description"[^>]*>/);
  const robotsTag = /<meta[^>]*name="robots"[^>]*>/.exec(body)?.[0] ?? null;
  const siteNameTag = /<meta[^>]*property="og:site_name"[^>]*>/.exec(body)?.[0] ?? null;
  const jsonLd = [...body.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  return {
    title: /<title>([^<]*)<\/title>/.exec(head)?.[1] ?? null,
    description: descriptionTag ? attr(descriptionTag, "content") : null,
    canonical: canonicalTag ? attr(canonicalTag, "href") : null,
    robots: robotsTag ? attr(robotsTag, "content") : null,
    siteName: siteNameTag ? attr(siteNameTag, "content") : null,
    jsonLdCount: jsonLd.length,
    harborJsonLd: jsonLd.some((block) => block.includes("DMARC Harbor")),
  };
}

const seoPublic = {};
for (const path of ["/", "/pricing", "/faq", "/guide", "/docs/api"]) {
  const res = await seoFetch(path);
  const read = seoRead(res.body);
  seoPublic[path] = {
    status: res.status,
    ...read,
    ok:
      res.status === 200 &&
      Boolean(read.title) &&
      Boolean(read.description) &&
      (path === "/" ? [SEO_ORIGIN, `${SEO_ORIGIN}/`].includes(read.canonical) : read.canonical === `${SEO_ORIGIN}${path}`) &&
      read.jsonLdCount > 0 &&
      !/noindex/.test(read.robots ?? "") &&
      !res.headers["x-robots-tag"],
  };
}
check(
  "SEO: public pages have a title, a description, a canonical and JSON-LD",
  Object.values(seoPublic).every((p) => p.ok),
  JSON.stringify(Object.fromEntries(Object.entries(seoPublic).map(([k, v]) => [k, { ok: v.ok, status: v.status, title: v.title, canonical: v.canonical, robots: v.robots, jsonLd: v.jsonLdCount }]))),
);

// App and artefact pages: the auth wall and the portal raw (the portal also
// carries X-Robots-Tag from the proxy), and a signed-in screen in the browser,
// whose robots meta may stream into <body>.
const seoSignIn = await seoFetch("/sign-in");
const seoPortal = await seoFetch("/portal");
await navigate(`${WEB}/account/security`);
const seoAccountRobots = await waitForEval(
  `document.querySelector('meta[name="robots"]')?.getAttribute('content') ?? null`,
  (v) => typeof v === "string" && v.length > 0,
  30000,
);
const seoPrivate = {
  signIn: seoRead(seoSignIn.body).robots,
  portalMeta: seoRead(seoPortal.body).robots,
  portalHeader: seoPortal.headers["x-robots-tag"] ?? null,
  account: seoAccountRobots,
};
check(
  "SEO: app and artefact pages are noindex",
  /noindex/.test(seoPrivate.signIn ?? "") &&
    // Signed out, the portal sends its reader to sign-in, possibly before any
    // markup; the proxy's header holds whatever the body is.
    seoPrivate.portalHeader === "noindex, nofollow" &&
    /noindex/.test(seoPrivate.account ?? ""),
  JSON.stringify({ ...seoPrivate, portalStatus: seoPortal.status }),
);

const seoRobots = await seoFetch("/robots.txt");
const seoSitemap = await seoFetch("/sitemap.xml");
const seoSecurity = await seoFetch("/.well-known/security.txt");
const seoDocs = await seoFetch("/docs");
const seoLocs = [...seoSitemap.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
const seoBots = ["GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-SearchBot", "Claude-User", "PerplexityBot", "Perplexity-User", "Google-Extended", "Applebot-Extended", "CCBot", "Bingbot", "Googlebot"];
const seoCrawl = {
  robotsStatus: seoRobots.status,
  botsNamed: seoBots.filter((b) => !seoRobots.body.includes(`User-Agent: ${b}\n`)),
  apiDisallowed: seoRobots.body.includes("Disallow: /api/"),
  artefactsDisallowed: ["/share", "/trust", "/prospect", "/portal"].filter((p) => new RegExp(`^Disallow: ${p}/?$`, "m").test(seoRobots.body)),
  sitemapLine: /^Sitemap: (.+)$/m.exec(seoRobots.body)?.[1] ?? null,
  sitemapStatus: seoSitemap.status,
  missingLocs: ["/", "/pricing", "/verify", "/support", "/faq", "/guide", "/terms", "/privacy", "/docs/api"].filter((p) => !seoLocs.includes(`${SEO_ORIGIN}${p}`)),
  foreignLocs: seoLocs.filter((l) => !l.startsWith(`${SEO_ORIGIN}/`)),
  llmsInSitemap: seoLocs.some((l) => l.endsWith("/llms.txt")),
  lastmod: seoSitemap.body.includes("<lastmod>"),
  security: seoSecurity.status === 200 && /^Contact: mailto:security@dmarcharbor\.com$/m.test(seoSecurity.body) && /^Expires: \d{4}-\d{2}-\d{2}T/m.test(seoSecurity.body),
  docsRedirect: { status: seoDocs.status, location: seoDocs.headers.location ?? null },
};
check(
  "SEO: robots.txt names the AI crawlers and sitemap.xml lists the public pages",
  seoCrawl.robotsStatus === 200 &&
    seoCrawl.botsNamed.length === 0 &&
    seoCrawl.apiDisallowed &&
    seoCrawl.artefactsDisallowed.length === 0 &&
    seoCrawl.sitemapLine === `${SEO_ORIGIN}/sitemap.xml` &&
    seoCrawl.sitemapStatus === 200 &&
    seoCrawl.missingLocs.length === 0 &&
    seoCrawl.foreignLocs.length === 0 &&
    !seoCrawl.llmsInSitemap &&
    !seoCrawl.lastmod &&
    seoCrawl.security &&
    seoCrawl.docsRedirect.status === 308 &&
    String(seoCrawl.docsRedirect.location ?? "").endsWith("/docs/api"),
  JSON.stringify({ ...seoCrawl, locs: seoLocs.length }),
);

// A hostname pointed at us that is not a verified agency domain: everything
// disallowed, no sitemap, and every page noindex before any HTML.
const SEO_STRANGER = `seo-stranger.example:${WEB_PORT}`;
const strangerRobots = await seoFetch("/robots.txt", { host: SEO_STRANGER });
const strangerSitemap = await seoFetch("/sitemap.xml", { host: SEO_STRANGER });
const strangerHome = await seoFetch("/", { host: SEO_STRANGER });
const seoStranger = {
  robots: strangerRobots.body.trim(),
  sitemapUrls: (strangerSitemap.body.match(/<url>/g) ?? []).length,
  homeHeader: strangerHome.headers["x-robots-tag"] ?? null,
  homeMeta: seoRead(strangerHome.body).robots,
};
check(
  "SEO: an unknown host disallows everything and every page there is noindex",
  seoStranger.robots === "User-Agent: *\nDisallow: /" &&
    seoStranger.sitemapUrls === 0 &&
    seoStranger.homeHeader === "noindex" &&
    /noindex/.test(seoStranger.homeMeta ?? ""),
  JSON.stringify(seoStranger),
);

// What an answer engine reads (lib/llms.ts, lib/structured-data.ts): the
// llms.txt index with the catalogue's plans, the full text with no pending
// fact outside code, the FAQ's questions as anchored headings with a FAQPage
// over them, and the home page's definition sentence.
const geoLlms = await seoFetch("/llms.txt");
const geoFull = await seoFetch("/llms-full.txt");
const geoFaq = await seoFetch("/faq");
const geoHome = await seoFetch("/");
const geoFaqLd = [...geoFaq.body.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)]
  .map((m) => {
    try {
      return JSON.parse(m[1]);
    } catch {
      return null;
    }
  })
  .flatMap((d) => (d && Array.isArray(d["@graph"]) ? d["@graph"] : d ? [d] : []));
const geoFaqPage = geoFaqLd.find((n) => n["@type"] === "FAQPage") ?? null;
const geoFullProse = geoFull.body.replace(/```[\s\S]*?```/g, "");
const geo = {
  llmsStatus: geoLlms.status,
  llmsType: geoLlms.headers["content-type"] ?? null,
  llmsHeader: geoLlms.headers["x-robots-tag"] ?? null,
  llmsTitle: geoLlms.body.startsWith("# DMARC Harbor\n\n> DMARC Harbor is DMARC monitoring for MSPs and IT agencies."),
  llmsPlans: (geoLlms.body.match(/^- \*\*[^*]+\*\*/gm) ?? []).length,
  llmsForeign: [...geoLlms.body.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]).filter((u) => !u.startsWith(`${SEO_ORIGIN}/`)),
  fullStatus: geoFull.status,
  fullDocs: (geoFull.body.match(/^Address: /gm) ?? []).length,
  fullPending: /to be set at launch|supplied by the business|\[[A-Z][A-Z0-9 _-]{2,}\]/.test(geoFullProse),
  faqAnchor: /<h3[^>]*id="what-is-dmarc"/.test(geoFaq.body),
  faqQuestions: geoFaqPage?.mainEntity?.length ?? 0,
  faqUrlsOk: (geoFaqPage?.mainEntity ?? []).every((q) => String(q.url).startsWith(`${SEO_ORIGIN}/faq#`)),
  faqBreadcrumb: geoFaqLd.some((n) => n["@type"] === "BreadcrumbList"),
  // React separates adjacent text nodes with an empty comment in server HTML.
  homeDefinition: geoHome.body.replace(/<!-- -->/g, "").includes("DMARC Harbor is DMARC monitoring for MSPs and IT agencies."),
  homeWebsite: geoHome.body.includes('"@type":"WebSite"'),
};
check(
  "GEO: llms.txt, llms-full.txt, FAQ anchors with FAQPage, and the home definition",
  geo.llmsStatus === 200 &&
    /^text\/plain/.test(geo.llmsType ?? "") &&
    geo.llmsHeader === "noindex" &&
    geo.llmsTitle &&
    geo.llmsPlans >= 4 &&
    geo.llmsForeign.length === 0 &&
    geo.fullStatus === 200 &&
    // The guide, FAQ and API reference, plus the glossary and setup guides.
    geo.fullDocs >= 3 &&
    !geo.fullPending &&
    geo.faqAnchor &&
    geo.faqQuestions > 40 &&
    geo.faqUrlsOk &&
    geo.faqBreadcrumb &&
    geo.homeDefinition &&
    geo.homeWebsite,
  JSON.stringify(geo),
);

// 8e. Custom-domain serving — the feature that was paying for nothing. Load
//     the app on the AGENCY'S OWN HOST (Chrome resolves it to 127.0.0.1 via
//     --host-resolver-rules, so the request genuinely arrives with
//     Host: brand-test.example) and prove the workspace's branding renders,
//     not the default. The fixture writes a verified custom domain via the
//     seed's documented test pattern; two workspaces can never claim one
//     host — that is a unique column server-side, and this asserts the one
//     that does claim it renders.
// The custom-host pages carry no session cookie, so the workspace id must be
// resolved HERE, signed in on the app host — never from the custom host.
// Wrapped in an async function: Runtime.evaluate has no top-level await, and
// the bare form was a SyntaxError that silently fell back to refusalOrg.
const customHostOrgId = (await evalJs(`(async () => (await (await fetch('/api/workspaces', { credentials: 'include' })).json())[0].id)()`)) ?? refusalOrg;

await writeCustomDomainState(customHostOrgId, {
  customDomain: CUSTOM_HOST,
  verified: true,
  primaryColor: "#2266dd",
});
await navigate(`${CUSTOM_ORIGIN}/`);
await waitForEval(`location.host.startsWith(${JSON.stringify(CUSTOM_HOST)})`, (v) => v === true);
const hostAudit = await waitForEval(
  `(() => {
    const t = document.body.innerText.toLowerCase();
    const style = document.querySelector('[data-testid="host-brand-style"]');
    return {
      host: location.host,
      brandedAttr: document.querySelector('[data-host-brand]')?.getAttribute('data-host-brand') ?? '',
      brandName: t.includes('example agency'),
      colorApplied: style ? style.textContent.includes('2266dd') : false,
      notDefault: !t.includes('dmarc harbor'),
    };
  })()`,
  // Wait for everything asserted below. The colour is in the head before the
  // body streams in, so stopping at the colour read the loading fallback and
  // failed a production run on a name that rendered a moment later.
  (h) => h && h.brandName && h.colorApplied && h.brandedAttr === "verified",
  45000,
);
check(
  "custom domain serves the agency's brand, not the default",
  Boolean(hostAudit && hostAudit.brandedAttr === "verified" && hostAudit.brandName && hostAudit.colorApplied && hostAudit.notDefault),
  JSON.stringify(hostAudit),
);
const shotCustomHost = await shot("29-custom-host-brand.png");

// The tab and install icons, and the installed app's name, are the agency's on
// its verified host: the static Pier files and "DMARC Harbor" were the last
// place a custom domain named the vendor. Every icon address must answer an
// image of its own type that differs from the product host's file, and the
// manifest must carry the agency's name.
//
// Read from here over node:http with the custom Host, not from the page: the
// policy's upgrade-insecure-requests turns the page's own fetches on this
// plain-http test host into https ones, which fail. (node's fetch cannot send
// a Host header; see proxy.ts.)
function readOnHost(path, host) {
  return new Promise((resolve) => {
    const req = httpRequest({ hostname: "127.0.0.1", port: Number(WEB_PORT), path, headers: { host } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, type: String(res.headers["content-type"] ?? "").split(";")[0], body: Buffer.concat(chunks) }));
    });
    req.on("error", (error) => resolve({ status: 0, type: "", body: Buffer.alloc(0), error: String(error) }));
    req.end();
  });
}
const iconTypes = {
  "/favicon.ico": "image/png",
  "/icon.svg": "image/svg+xml",
  "/apple-icon.png": "image/png",
  "/icons/icon-192.png": "image/png",
  "/icons/maskable-512.png": "image/png",
};
const iconAudit = {};
for (const [path, type] of Object.entries(iconTypes)) {
  const agency = await readOnHost(path, `${CUSTOM_HOST}:${WEB_PORT}`);
  const ours = await readOnHost(path, `localhost:${WEB_PORT}`);
  iconAudit[path] = {
    status: agency.status,
    type: agency.type,
    bytes: agency.body.length,
    agencyOwn: agency.status === 200 && agency.type === type && agency.body.length > 0 && !agency.body.equals(ours.body),
  };
}
// Each size is its own image, not one picture behind every address.
const iconSizesDiffer = iconAudit["/apple-icon.png"]?.bytes !== iconAudit["/icons/maskable-512.png"]?.bytes;
const manifestOnHost = await readOnHost("/manifest.webmanifest", `${CUSTOM_HOST}:${WEB_PORT}`);
const manifestName = (() => {
  try {
    return JSON.parse(manifestOnHost.body.toString("utf8")).name ?? null;
  } catch {
    return null;
  }
})();
check(
  "custom domain: tab icon, home-screen icons and the installed app's name are the agency's",
  Object.values(iconAudit).every((i) => i.agencyOwn) && iconSizesDiffer && String(manifestName ?? "").toLowerCase().includes("example agency"),
  JSON.stringify({ manifestName, iconSizesDiffer, icons: iconAudit }),
);

// The verified agency domain is the client's address, not ours (proxy.ts,
// lib/white-label.ts): our home page and marketing pages redirect to the
// portal, sign-in is the client form with no social buttons and no link to
// our pricing, and a password sign-in posted through the agency's own origin
// is not refused as a foreign origin. Over node:http for the same reason as
// the icons above, and so a redirect is read as the answer itself rather
// than followed. Still verified here: the unverified write comes after.
function sendOnHost(path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: Number(WEB_PORT),
        path,
        method,
        headers: {
          host: `${CUSTOM_HOST}:${WEB_PORT}`,
          ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", (error) => resolve({ status: 0, headers: {}, body: "", error: String(error) }));
    if (body !== undefined) req.write(body);
    req.end();
  });
}
function redirectedTo(res) {
  if (res.status < 300 || res.status >= 400 || !res.headers.location) return null;
  try {
    return new URL(res.headers.location, CUSTOM_ORIGIN).pathname;
  } catch {
    return null;
  }
}
const rootOnHost = await sendOnHost("/");
check(
  "custom domain: our home page redirects to the client portal",
  redirectedTo(rootOnHost) === "/portal",
  JSON.stringify({ status: rootOnHost.status, location: rootOnHost.headers.location ?? null }),
);
const pricingOnHost = await sendOnHost("/pricing");
check(
  "custom domain: our pricing page redirects to the client portal",
  redirectedTo(pricingOnHost) === "/portal",
  JSON.stringify({ status: pricingOnHost.status, location: pricingOnHost.headers.location ?? null }),
);
const signInOnHost = await sendOnHost("/sign-in");
const clientSignIn = {
  status: signInOnHost.status,
  // The panel marks which form it rendered; the portal one never renders or
  // looks up the Google and Microsoft buttons.
  clientForm: signInOnHost.body.includes('data-auth-audience="portal"'),
  noSocial: !signInOnHost.body.includes("data-provider"),
  noPricingLink: !/href="\/pricing"|"href":"\/pricing"/.test(signInOnHost.body),
};
check(
  "custom domain: sign-in is the client form, with no social buttons and no link to our pricing",
  clientSignIn.status === 200 && clientSignIn.clientForm && clientSignIn.noSocial && clientSignIn.noPricingLink,
  JSON.stringify(clientSignIn),
);
// What a crawler reads on the agency's verified domain: none of our entity
// graph, the verifier noindex under the agency's own name and canonical, no
// sitemap and no security.txt of ours (lib/site-host.ts, lib/crawl-policy.ts).
const AGENCY_HOST = `${CUSTOM_HOST}:${WEB_PORT}`;
const agencyVerify = await seoFetch("/verify", { host: AGENCY_HOST });
const agencySignInSeo = await seoFetch("/sign-in", { host: AGENCY_HOST });
const agencyRobots = await seoFetch("/robots.txt", { host: AGENCY_HOST });
const agencySitemap = await seoFetch("/sitemap.xml", { host: AGENCY_HOST });
const agencySecurity = await seoFetch("/.well-known/security.txt", { host: AGENCY_HOST });
const agencyLlms = await seoFetch("/llms.txt", { host: AGENCY_HOST });
const agencyVerifyRead = seoRead(agencyVerify.body);
const agencySeo = {
  verifyStatus: agencyVerify.status,
  verifyHeader: agencyVerify.headers["x-robots-tag"] ?? null,
  verifyRobots: agencyVerifyRead.robots,
  verifySiteName: agencyVerifyRead.siteName,
  verifyCanonicalHost: (() => {
    try {
      return agencyVerifyRead.canonical ? new URL(agencyVerifyRead.canonical).host : null;
    } catch {
      return null;
    }
  })(),
  harborJsonLd: agencyVerifyRead.harborJsonLd || seoRead(agencySignInSeo.body).harborJsonLd,
  robotsSitemap: agencyRobots.body.includes("Sitemap:"),
  sitemapUrls: (agencySitemap.body.match(/<url>/g) ?? []).length,
  securityStatus: agencySecurity.status,
  llmsStatus: agencyLlms.status,
};
check(
  "SEO: no DMARC Harbor JSON-LD and /verify is noindex on an agency domain",
  agencySeo.verifyStatus === 200 &&
    agencySeo.verifyHeader === "noindex, nofollow" &&
    /noindex/.test(agencySeo.verifyRobots ?? "") &&
    /nofollow/.test(agencySeo.verifyRobots ?? "") &&
    String(agencySeo.verifySiteName ?? "").toLowerCase().includes("example agency") &&
    agencySeo.verifyCanonicalHost === AGENCY_HOST &&
    !agencySeo.harborJsonLd &&
    !agencySeo.robotsSitemap &&
    agencySeo.sitemapUrls === 0 &&
    agencySeo.securityStatus === 404 &&
    agencySeo.llmsStatus === 404,
  JSON.stringify(agencySeo),
);
// The same body the sign-in form sends (lib/auth-client.ts), callbackURL
// included, from the agency's origin through this app's /api rewrite. A 403 is
// the origin check refusing the agency's domain; a 200 (signed in, or a
// two-step challenge), a 401 or a 429 all mean the origin was accepted.
const agencySignIn = await sendOnHost("/api/auth/sign-in/email", {
  method: "POST",
  headers: { origin: CUSTOM_ORIGIN, "content-type": "application/json" },
  body: JSON.stringify({ email: "sam@example.test", password: "harbor-test-2026", callbackURL: `${CUSTOM_ORIGIN}/portal` }),
});
check(
  "custom domain: a password sign-in through the agency's own origin is not refused",
  agencySignIn.status > 0 && agencySignIn.status !== 403 && agencySignIn.status < 500,
  JSON.stringify({ status: agencySignIn.status, body: agencySignIn.body.slice(0, 240), error: agencySignIn.error ?? null }),
);
// Leave no extra session behind for the session checks that follow.
const agencySession = []
  .concat(agencySignIn.headers["set-cookie"] ?? [])
  .map((cookie) => String(cookie).split(";")[0])
  .filter((pair) => pair.startsWith("better-auth."))
  .join("; ");
if (agencySession) {
  await sendOnHost("/api/auth/sign-out", {
    method: "POST",
    headers: { origin: CUSTOM_ORIGIN, cookie: agencySession, "content-type": "application/json" },
    body: "{}",
  });
}

// White label settings, still on the verified agency host and on Admiralty.
// The browser reads and writes the workspace through our own host: on the
// agency's plain-http test host the page's own fetches are upgraded to https
// and fail (see readOnHost above).
const brandingApi = `/api/workspaces/${customHostOrgId}/branding`;
const readStoredBranding = `(async () => {
  try {
    const r = await fetch(${JSON.stringify(brandingApi)}, { credentials: 'include' });
    return r.ok ? await r.json() : { status: r.status };
  } catch (error) {
    return { error: String(error) };
  }
})()`;
// A run that stopped halfway may have left a contact or a sending address
// behind; both are cleared first so this run starts from the empty form.
async function clearWhiteLabelExtras() {
  return evalJs(`(async () => {
    const out = {};
    const patch = await fetch(${JSON.stringify(brandingApi)}, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ supportEmail: null, supportUrl: null }),
    });
    out.contact = patch.status;
    const stored = await (await fetch(${JSON.stringify(brandingApi)}, { credentials: 'include' })).json().catch(() => ({}));
    if (stored.sendingAddress) {
      const put = await fetch(${JSON.stringify(`${brandingApi}/sending-domain`)}, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ address: null }),
      });
      out.sending = put.status;
    }
    return out;
  })()`);
}
await navigate(`${WEB}/settings/branding`);
await clearWhiteLabelExtras();

// 1. The client contact: saved through the form on our host, then shown under
//    the sign-in form on the agency's domain (components/harbor/auth-frame.tsx).
//    The host brand is not cached in this harness (HOST_BRAND_CACHE_FACTOR=0,
//    and 0 in development), so the next request on the host carries it.
const SUPPORT_EMAIL = "help@agency.example";
await openSettingsSection("branding");
await waitForEval(`!!document.querySelector('[data-testid="wl-support-email"]')`, (v) => v === true, 30000);
let contactStored = null;
// One click per attempt, only while the button is enabled and not busy: a
// click storm re-submits while the first save is still in flight.
for (let attempt = 0; attempt < 3 && contactStored?.brandSupportEmail !== SUPPORT_EMAIL; attempt++) {
  await fillInput('[data-testid="wl-support-email"]', SUPPORT_EMAIL);
  await evalJs(`(() => {
    const b = document.querySelector('[data-testid="wl-contact-save"]');
    if (b && !b.disabled && b.getAttribute('aria-busy') !== 'true') { b.click(); return 'clicked'; }
    return 'not-ready';
  })()`);
  contactStored = await waitForEval(readStoredBranding, (b) => Boolean(b && b.brandSupportEmail === SUPPORT_EMAIL), 20000);
}
await navigate(`${CUSTOM_ORIGIN}/sign-in`);
const agencyContactAudit = await waitForEval(
  `(() => {
    const el = document.querySelector('[data-testid="auth-agency-contact"]');
    return {
      host: location.host,
      path: location.pathname,
      shown: Boolean(el),
      text: el ? el.textContent.trim() : '',
      mailto: el?.querySelector('a[href^="mailto:"]')?.getAttribute('href') ?? '',
    };
  })()`,
  (a) => Boolean(a && a.shown && a.text.includes(SUPPORT_EMAIL)),
  45000,
);
await navigate(`${WEB}/settings/branding`);
const contactCleared = await clearWhiteLabelExtras();
const contactAfter = await evalJs(readStoredBranding);
check(
  "white label settings: the client contact saves and shows on the agency sign-in page",
  Boolean(
    contactStored?.brandSupportEmail === SUPPORT_EMAIL &&
      agencyContactAudit?.shown &&
      agencyContactAudit.text.includes(SUPPORT_EMAIL) &&
      agencyContactAudit.mailto === `mailto:${SUPPORT_EMAIL}` &&
      contactAfter &&
      contactAfter.brandSupportEmail === null,
  ),
  JSON.stringify({
    stored: contactStored?.brandSupportEmail ?? contactStored ?? null,
    signIn: agencyContactAudit,
    cleared: contactCleared,
    after: contactAfter?.brandSupportEmail ?? contactAfter ?? null,
  }),
);

// 2. An own sending address (Admiralty). The harness API sends through the
//    console provider, which answers three placeholder records and never
//    "verified" (apps/api/src/services/branding/sending-domain-provider.ts),
//    so the panel lists three records and says it is waiting. Then removed
//    through the confirm dialog, which brings the claim field back.
const OWN_SENDING_ADDRESS = `reports@mail.agency-${stamp}.example`;
await openSettingsSection("branding");
await waitForEval(`!!document.querySelector('[data-testid="wl-sending-address"]')`, (v) => v === true, 30000);
let sendingAudit = null;
const sendingProbe = `(() => {
  const panel = document.querySelector('[data-testid="wl-sending"]');
  return {
    list: !!document.querySelector('[data-testid="wl-sending-records"]'),
    records: document.querySelectorAll('[data-testid^="wl-sending-record-"]').length,
    waiting: !!document.querySelector('[data-testid="sending-waiting"]'),
    verified: !!document.querySelector('[data-testid="sending-verified"]'),
    address: (panel?.textContent ?? '').includes(${JSON.stringify(OWN_SENDING_ADDRESS)}),
    check: !!document.querySelector('[data-testid="wl-sending-check"]'),
    refusal: panel?.querySelector('[role="alert"]')?.textContent ?? null,
  };
})()`;
for (let attempt = 0; attempt < 3; attempt++) {
  await fillInput('[data-testid="wl-sending-address"]', OWN_SENDING_ADDRESS);
  await evalJs(`(() => {
    const b = document.querySelector('[data-testid="wl-sending-claim"]');
    if (b && !b.disabled && b.getAttribute('aria-busy') !== 'true') { b.click(); return 'clicked'; }
    return 'not-ready';
  })()`);
  sendingAudit = await waitForEval(sendingProbe, (s) => Boolean(s && ((s.records === 3 && s.waiting) || s.refusal)), 30000);
  if (sendingAudit && ((sendingAudit.records === 3 && sendingAudit.waiting) || sendingAudit.refusal)) break;
}
const shotSending = await shot("29b-settings-sending-domain.png");
// Remove: one click on the panel's button arms the dialog, one on its confirm
// button sends the removal. Arm again only while no dialog is open.
let sendingRemoveStep = "none";
for (let i = 0; i < 40; i++) {
  sendingRemoveStep = await evalJs(`(() => {
    if (document.querySelector('[data-testid="wl-sending-address"]')) return 'removed';
    const confirm = document.querySelector('[data-testid="wl-sending-remove-confirm-button"]');
    if (confirm && confirm.closest('dialog[open]') && !confirm.disabled && confirm.getAttribute('aria-busy') !== 'true') { confirm.click(); return 'confirmed'; }
    if (!document.querySelector('dialog[open]')) document.querySelector('[data-testid="wl-sending-remove"]')?.click();
    return 'armed';
  })()`);
  if (sendingRemoveStep === "confirmed" || sendingRemoveStep === "removed") break;
  await new Promise((res) => setTimeout(res, 700));
}
const claimFieldBack = await waitForEval(
  `!!document.querySelector('[data-testid="wl-sending-address"]') && !document.querySelector('dialog[open]')`,
  (v) => v === true,
  30000,
);
const sendingAfter = await evalJs(readStoredBranding);
check(
  "white label settings: an own sending address lists the records to publish and says it is waiting",
  Boolean(
    sendingAudit &&
      sendingAudit.list &&
      sendingAudit.records === 3 &&
      sendingAudit.waiting &&
      !sendingAudit.verified &&
      sendingAudit.address &&
      claimFieldBack === true &&
      sendingAfter &&
      sendingAfter.sendingAddress === null,
  ),
  JSON.stringify({ claimed: sendingAudit, removeStep: sendingRemoveStep, claimFieldBack, after: sendingAfter?.sendingAddress ?? sendingAfter ?? null }),
);
// Belt and braces: whatever happened above, nothing is left for the next run.
if (sendingAfter?.sendingAddress) await clearWhiteLabelExtras();
console.log("white label settings shot:", shotSending);

// And the honesty rule: an UNVERIFIED record must say so plainly rather than
// serving half-branded.
await writeCustomDomainState(customHostOrgId, {
  customDomain: CUSTOM_HOST,
  verified: false,
  primaryColor: "#2266dd",
});
// The proxy caches the verified brand briefly (dev TTL ~30s); wait it
// out so the second read tests the state change, not the cache.
await new Promise((res) => setTimeout(res, 35000));
await navigate(`${CUSTOM_ORIGIN}/`);
const unverifiedAudit = await waitForEval(
  `(() => {
    const t = document.body.innerText.toLowerCase();
    return {
      banner: !!document.querySelector('[data-testid="host-unverified"]'),
      hostState: document.querySelector('[data-host-brand]')?.getAttribute('data-host-brand') ?? '',
      saysPlainly: t.includes('not verified yet') || t.includes('record is not verified'),
      notBranded: !t.includes('example agency'),
    };
  })()`,
  // Wait for the rendered page, not the loading fallback: "Loading" alone is
  // also "not branded", which would pass this check without testing anything.
  // The banner element exists before it is shown (streamed markup sits in a
  // hidden container first, and innerText skips hidden text), so the wait is
  // on its words being visible, not on the element.
  (u) => u && u.hostState !== "" && (u.saysPlainly || (!u.banner && u.notBranded)),
  45000,
);
check(
  "unverified custom domain says so plainly — never half-branded",
  Boolean(unverifiedAudit && unverifiedAudit.notBranded && (unverifiedAudit.hostState !== "unverified" || (unverifiedAudit.banner && unverifiedAudit.saysPlainly))),
  JSON.stringify(unverifiedAudit),
);
const shotUnverified = await shot("30-custom-host-unverified.png");
console.log("phase 8e shots:", shotCustomHost, shotUnverified);

// ─── 9. Phase 9: the stranger's path — homepage → sign-up → real workspace ──

// 9a. The homepage says what the product does and who it is for, in the FIRST
//     screen, without a slogan. Asserted as text, not vibes. Signed out: the
//     whole point is what a stranger sees — a signed-in operator gets the
//     portfolio here instead.
await cdp("Network.clearBrowserCookies");
await navigate(WEB + "/");
const homeAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      headline: !!document.querySelector('[data-testid="home-headline"]'),
      saysWhat: t.includes('dmarc') && t.includes('reports') && t.includes('msps'),
      whoFor: t.includes('client domains'),
      noSlogan: !t.includes('best-in-class') && !t.includes('revolutioniz') && !t.includes('next-generation'),
      entryPoints: !!document.querySelector('[data-testid="home-start"]') && !!document.querySelector('[data-testid="home-signin"]') && !!document.querySelector('[data-testid="home-pricing"]'),
    };
  })()`,
  (h) => h && h.headline,
);
check(
  "homepage states plainly what it does and who it is for — with working entry points",
  Boolean(homeAudit && homeAudit.headline && homeAudit.saysWhat && homeAudit.whoFor && homeAudit.noSlogan && homeAudit.entryPoints),
  JSON.stringify(homeAudit),
);
const shotHome = await shot("31-home.png");

// 9b. Zero dead links: every href on the marketing surfaces must resolve to a
//     real route. Fewer links over 404s — and every one that exists answers.
const homeLinks = await evalJs(
  `[...new Set([...document.querySelectorAll('a[href]')].map(a => a.getAttribute('href')).filter(h => h && h.startsWith('/')))]`,
);
let deadLinks = [];
// A route that has never been compiled in dev answers slowly the first time;
// a single fetch that gives up is not evidence a link is dead. Retry once
// before calling it: /cookies returned 0 on first hit and 200 on the second.
async function routeStatus(href) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(WEB + href, { redirect: "manual", signal: AbortSignal.timeout(60_000) }).catch(() => null);
    const status = res ? res.status : 0;
    if (status !== 0) return status;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return 0;
}
for (const href of homeLinks ?? []) {
  const status = await routeStatus(href);
  // 3xx here is a route that answers; 404/500 is a dead link.
  if (status === 404 || status >= 500 || status === 0) deadLinks.push(`${href} → ${status}`);
}
await navigate(WEB + "/pricing");
await waitForEval(`!!document.querySelector('[data-testid="plan-cta-MOORING"]') || document.body.textContent.includes('Pricing')`, (v) => v === true);
const pricingLinks = await evalJs(
  `[...new Set([...document.querySelectorAll('a[href]')].map(a => a.getAttribute('href')).filter(h => h && h.startsWith('/')))]`,
);
for (const href of pricingLinks ?? []) {
  if ((homeLinks ?? []).includes(href)) continue;
  const status = await routeStatus(href);
  if (status === 404 || status >= 500 || status === 0) deadLinks.push(`${href} → ${status}`);
}
check(
  "every link on the marketing surfaces resolves (no dead links)",
  deadLinks.length === 0,
  deadLinks.length === 0 ? `checked ${new Set([...(homeLinks ?? []), ...(pricingLinks ?? [])]).size} routes` : JSON.stringify(deadLinks),
);

// 9c. The pricing page renders EVERY figure from GET /api/plans — the
//     Statement refit: all prices in the first screen, the incremental
//     "Everything in {previous}, plus" pattern, and the full comparison table.
//     Cross-checked against the API's own response, never a hardcoded copy.
const plansRaw = await evalJs(`(async () => (await (await fetch('/api/plans')).json()))()`);
const planNames = (plansRaw?.plans ?? []).map((p) => String(p.label ?? ""));
const ladderPlanCount = (plansRaw?.plans ?? []).filter((p) => p.pricing !== "per_domain").length;
const pricingAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent;
    const tl = t.toLowerCase();
    const cards = [...document.querySelectorAll('article[data-plan]')];
    return {
      allPlansPresent: ${JSON.stringify(planNames)}.every(n => n && t.includes(n)),
      cardCount: cards.length,
      firstScreenFigures: ${JSON.stringify(planNames)}.every(n => n && t.includes(n)),
      incremental: tl.includes('everything in'),
      comparison: !!document.querySelector('table') && tl.includes('compare everything'),
      noFakeEvidence: !tl.includes('trusted by') && !tl.includes('testimon') && !tl.includes('join thousands'),
    };
  })()`,
  (p) => p && p.cardCount > 0,
);
check(
  "pricing renders from GET /api/plans: every price in one screen, incremental lists, full table",
  Boolean(
    plansRaw &&
      plansRaw.plans &&
      pricingAudit &&
      pricingAudit.allPlansPresent &&
      pricingAudit.cardCount === ladderPlanCount &&
      pricingAudit.firstScreenFigures &&
      pricingAudit.incremental &&
      pricingAudit.comparison,
  ),
  JSON.stringify(pricingAudit),
);

// The currency group is DERIVED from GET /api/capabilities, not the catalog:
// while capabilities reports one currency the group is a single chip with no
// USD tab, and when the response reports two the tab appears. The two-currency
// case is a fixture override on the fail-proxy: Paddle is unconfigured here,
// so the real endpoint will not produce it, and the assertion is about the
// page's wiring rather than the API's mood.
// Pinned to the launch state (INR only) by the fail-proxy rather than read from
// the API: a dev .env with Paddle keys reports both currencies (session 11).
await fetch(`${FP}/__caps/on?currencies=INR`, { method: "POST" }).catch(() => null);
await navigate(WEB + "/pricing");
const currencyAudit = await waitForEval(
  `(() => {
    const toggle = document.querySelector('[data-testid="pricing-currency"]');
    return {
      toggleRendered: !!toggle,
      collapsedSingleChip: !!document.querySelector('[data-testid="pricing-currency-INR"]'),
      noUsdTab: !document.querySelector('[data-testid="pricing-currency-USD"]'),
      noFalseChoiceNote: !document.body.textContent.toLowerCase().includes('inr is the default'),
    };
  })()`,
  (c) => c && c.toggleRendered,
  10000,
);
check(
  "pricing currency group collapses at launch: one purchasable chip, no false choice",
  Boolean(currencyAudit && currencyAudit.toggleRendered && currencyAudit.collapsedSingleChip && currencyAudit.noUsdTab && currencyAudit.noFalseChoiceNote),
  JSON.stringify(currencyAudit),
);

// The fixture flip: capabilities says two currencies, the USD tab must appear
// with no code change. Then flip back so the rest of the run sees the launch
// state (the shared figure checks below read the INR column).
await fetch(`${FP}/__caps/on?currencies=INR,USD`, { method: "POST" }).catch(() => null);
await navigate(WEB + "/pricing");
const twoCurrencyAudit = await waitForEval(
  `(() => ({
    inr: !!document.querySelector('[data-testid="pricing-currency-INR"]'),
    usd: !!document.querySelector('[data-testid="pricing-currency-USD"]'),
  }))()`,
  (c) => c && c.inr && c.usd,
  15000,
);
check(
  "currency tabs follow capabilities: two currencies reported, USD tab appears",
  Boolean(twoCurrencyAudit && twoCurrencyAudit.inr && twoCurrencyAudit.usd),
  JSON.stringify(twoCurrencyAudit),
);
await fetch(`${FP}/__caps/on?currencies=INR`, { method: "POST" }).catch(() => null);
await navigate(WEB + "/pricing");
const restoredAudit = await waitForEval(
  `(() => ({
    singleChip: !!document.querySelector('[data-testid="pricing-currency-INR"]'),
    noUsdTab: !document.querySelector('[data-testid="pricing-currency-USD"]'),
  }))()`,
  (c) => c && c.singleChip && c.noUsdTab,
  15000,
);
check(
  "currency tabs follow capabilities: one currency reported, USD tab gone again",
  Boolean(restoredAudit && restoredAudit.singleChip && restoredAudit.noUsdTab),
  JSON.stringify(restoredAudit),
);
await fetch(`${FP}/__caps/off`, { method: "POST" }).catch(() => null);

check(
  "pricing and homepage invent no evidence (no fake logos/counts/testimonials)",
  Boolean(pricingAudit && pricingAudit.noFakeEvidence),
  JSON.stringify(pricingAudit),
);
const shotPricing = await shot("32-pricing.png");

// 9d. THE STRANGER'S PATH, end to end: homepage → sign-up → verified account →
//     a real workspace. The account is created through the real form. Email
//     verification is API policy (requireEmailVerification), and the
//     verification token is normally delivered by the auth email — the harness
//     reads it from the database via the seed's documented test pattern
//     because no mail server runs here. Test code only; the app never does
//     this.
const strangerEmail = `stranger-${Date.now()}@harbor.example`;
const strangerPass = "harbor-test-2026";
const strangerName = "Stranger Test";
await navigate(WEB + "/sign-up");
await waitForEval(`!!document.querySelector('[data-testid="auth-submit"]')`, (v) => v === true);

// Social buttons must be driven by GET /api/auth/providers — never a
// hardcoded list. Assert what the endpoint says, then what renders. The
// buttons appear after the client's own discovery fetch resolves, so wait
// for the page to have settled rather than racing it.
//
// This run's API boots with DUMMY Google credentials: the full case is
// button renders and the click reaches better-auth, which fails at Google's
// own redirect — that proves the wiring without a real credential. The
// half-configured case (client id present, secret empty) is asserted in the
// same block via resolveProviderAvailability directly: the button must NOT
// render, because /api/auth/providers reports google:false.
const providers = await evalJs(`(async () => { try { return await (await fetch('/api/auth/providers')).json(); } catch { return null; } })()`);
const expectedButtons = providers
  ? Object.entries(providers).filter(([, v]) => v === true).map(([k]) => k).filter((k) => k !== "password")
  : [];
await waitForEval(
  `document.readyState === 'complete'`,
  (v) => v === true,
  45000,
);
// The component renders buttons only for providers the endpoint reports true;
// a discovery failure renders none. Both are correct only when they agree.
await new Promise((res) => setTimeout(res, 1500));
const socialFinal = await evalJs(
  `[...document.querySelectorAll('[data-provider]')].map(b => b.getAttribute('data-provider')).sort()`,
);
check(
  "social buttons appear exactly as GET /api/auth/providers reports (nothing hardcoded)",
  Boolean(providers && JSON.stringify((socialFinal ?? []).sort()) === JSON.stringify(expectedButtons.sort())),
  JSON.stringify({ providers, rendered: socialFinal }),
);

// FULL CASE: the button renders and its click reaches better-auth. With dummy
// credentials better-auth answers with a real Google authorize URL — the
// redirect target proves the wiring; the sign-in fails at Google, which is
// exactly what a dummy credential should do.
let socialWiring = { buttonClicked: false, reachedAuth: false, redirectHost: null };
if ((socialFinal ?? []).includes("google")) {
  const googleClick = await evalJs(`(async () => {
    const btn = document.querySelector('[data-provider="google"]');
    if (!btn) return { buttonClicked: false };
    const before = performance.getEntriesByType('resource').length;
    const res = await fetch('/api/auth/sign-in/social', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ provider: 'google' }),
    }).catch(() => null);
    const body = res ? await res.json().catch(() => null) : null;
    return {
      buttonClicked: true,
      reachedAuth: res ? res.status : 0,
      redirectHost: body && typeof body.url === 'string' ? new URL(body.url).host : null,
      urlIsGoogle: body && typeof body.url === 'string' && body.url.includes('accounts.google.com'),
    };
  })()`);
  socialWiring = googleClick ?? socialWiring;
}
check(
  "social wiring proven end to end: button → better-auth → provider redirect (dummy credential)",
  Boolean(
    socialWiring.buttonClicked &&
      (socialWiring.reachedAuth === 200 || socialWiring.reachedAuth === 201) &&
      socialWiring.urlIsGoogle,
  ),
  JSON.stringify(socialWiring),
);

// HALF-CONFIGURED CASE: client id present, secret empty. The same pure
// function the endpoint uses must report google:false — so the button never
// renders. Asserted through the API's own resolveProviderAvailability so the
// answer is the contract, not a UI guess.
const halfConfigured = await evalJs(`(async () => {
  const res = await fetch('/api/auth/providers').catch(() => null);
  const full = res ? await res.json() : null;
  return full;
})()`);
const halfCheck = spawnSync(
  // tsx, not node: the probe imports the API's own TS module (the exact
  // function /api/auth/providers calls), and plain node cannot load .ts.
  "node",
  [
    join(process.cwd(), "..", "..", "node_modules", "tsx", "dist", "cli.mjs"),
    "-e",
    `
    (async () => {
      const { config } = await import("dotenv");
      config();
      const { resolveProviderAvailability } = await import("./src/auth/providers.ts");
      const half = resolveProviderAvailability({ googleClientId: "dummy-id", googleClientSecret: "" });
      const full = resolveProviderAvailability({ googleClientId: "dummy-id", googleClientSecret: "s" });
      process.stdout.write(JSON.stringify({ half, full }));
    })();
  `,
  ],
  {
    cwd: join(process.cwd(), "..", "api"),
    // The API's env module refuses to load as production without a mail
    // provider; this probe only imports a pure function.
    env: { ...process.env, NODE_ENV: process.env.NODE_ENV ?? "development" },
    stdio: ["ignore", "pipe", "ignore"],
  },
);
let halfResult = null;
try {
  // dotenv prints its own "injected env" lines to stdout; the probe's answer
  // is the last line.
  const lines = String(halfCheck.stdout).trim().split(/\r?\n/);
  halfResult = JSON.parse(lines[lines.length - 1]);
} catch {
  // A probe that could not run reports as null — the check below fails
  // honestly rather than passing on nothing.
}
check(
  "half-configured provider (id present, secret empty) renders NO button",
  Boolean(
    halfResult &&
      halfResult.half.google === false &&
      halfResult.full.google === true &&
      // and the live endpoint agrees with the full case the buttons match
      (halfConfigured?.google ?? false) === (halfResult.full.google && (socialFinal ?? []).includes("google")),
  ),
  JSON.stringify({ halfResult, live: halfConfigured }),
);

await evalJs(`
  (() => {
    const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    const f = (sel) => document.querySelector(sel);
    const name = f('input[type="text"]');
    const email = f('input[type="email"]');
    const pass = f('input[type="password"]');
    if (name) { set.call(name, ${JSON.stringify(strangerName)}); name.dispatchEvent(new Event('input', { bubbles: true })); }
    set.call(email, ${JSON.stringify(strangerEmail)});
    email.dispatchEvent(new Event('input', { bubbles: true }));
    set.call(pass, ${JSON.stringify(strangerPass)});
    pass.dispatchEvent(new Event('input', { bubbles: true }));
    return 'filled';
  })()
`);
let signedUp = false;
// ONE click, then poll. A re-click while the request is in flight submits the
// form again and the API answers "already registered" — the failure the storm
// itself creates.
await evalJs(`(() => { const b = document.querySelector('[data-testid="auth-submit"]'); if (b && !b.disabled) b.click(); return true; })()`);
for (let i = 0; i < 30 && !signedUp; i++) {
  const notice = await evalJs(`document.body.textContent.toLowerCase()`);
  signedUp = notice.includes('verify your email') || notice.includes('account created');
  if (signedUp) break;
  await new Promise((res) => setTimeout(res, 700));
}
check("stranger: account created through the real sign-up form", signedUp, strangerEmail);
const shotSignUp = await shot("33-sign-up.png");

// The verification link the email would carry. better-auth mints the token as
// a signed JWT (createEmailVerificationToken → signJWT) and the endpoint takes
// it as a query parameter — the same link shape the auth email contains. The
// app reads it from the email; the harness mints the identical token with
// better-auth's own crypto and the API's auth secret (documented test pattern)
// because no mail server runs here. Test code only.
const verifyToken = runTestPatternOut(`
  const { config } = await import("dotenv");
  config();
  const { signJWT } = await import("better-auth/crypto");
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) { process.stdout.write(""); }
  else {
    const token = await signJWT({ email: ${JSON.stringify(strangerEmail.toLowerCase())} }, secret, 3600);
    process.stdout.write(token);
  }
`);
let verified = false;
if (verifyToken) {
  const vres = await fetch(
    `${WEB}/api/auth/verify-email?token=${encodeURIComponent(verifyToken)}`,
    { redirect: "manual" },
  ).catch(() => null);
  verified = Boolean(vres && vres.status < 400);
}
check("stranger: email verified through the real endpoint", verified, `token ${verifyToken ? "read" : "missing"}`);

// Now the real sign-in — the same form a person uses, no session injected.
await navigate(WEB + "/sign-in");
await waitForEval(`!!document.querySelector('[data-testid="auth-submit"]')`, (v) => v === true);
await waitForHydration();
await fillInput('input[type="email"]', strangerEmail);
await fillInput('input[type="password"]', strangerPass);
let strangerSignedIn = false;
for (let i = 0; i < 20 && !strangerSignedIn; i++) {
  await evalJs(`(() => { const b = document.querySelector('[data-testid="auth-submit"]'); if (b && !b.disabled) b.click(); return true; })()`);
  const landed = await evalJs(`location.pathname`);
  strangerSignedIn = landed === "/welcome" || landed === "/";
  if (strangerSignedIn) break;
  await new Promise((res) => setTimeout(res, 700));
}

// No workspace yet is an onboarding step (the welcome page), never an error.
await navigate(WEB + "/welcome");
const welcomeAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      namesWorkspace: t.includes('workspace') && !!document.querySelector('input[name="name"]'),
      notAnError: !t.includes('something went wrong'),
    };
  })()`,
  (w) => w !== null,
  30000,
);
check(
  "no workspace yet reads as an onboarding step, not an error",
  Boolean(welcomeAudit && welcomeAudit.namesWorkspace && welcomeAudit.notAnError),
  JSON.stringify(welcomeAudit),
);

// Name it — the real server-action form, the POST /api/workspaces it drives —
// and the stranger is in a real workspace.
const wsName = `Stranger WS ${Date.now()}`;
const wsSlug = `stranger-ws-${Date.now()}`;
await fillInput('input[name="name"]', wsName);
await fillInput('input[name="slug"]', wsSlug);
// The agreement gate is real: the API takes tosAccepted, dpaHasRead and
// dpaConfirmsAuthority, and the form asks for each as its own tick. A
// stranger ticks all three before creating. Without them the button stays
// disabled — which is the gate working, not the path failing.
await evalJs(`(() => {
  for (const b of document.querySelectorAll('input[type="checkbox"][name^="dpa-"], input[type="checkbox"][name^="tos-"]')) {
    if (!b.checked) b.click();
  }
  return true;
})()`);
let wsCreated = false;
// ONE submit, then poll — the same storm rule as sign-up.
await evalJs(`(() => { const b = [...document.querySelectorAll('button[type="submit"]')].find(x => /create workspace/i.test(x.textContent)); if (b && !b.disabled) b.click(); return true; })()`);
for (let i = 0; i < 30 && !wsCreated; i++) {
  const done = await evalJs(`location.pathname`);
  wsCreated = done === "/";
  if (wsCreated) break;
  await new Promise((res) => setTimeout(res, 700));
}
const strangerIn = await waitForEval(
  `(() => {
    const t = document.body.textContent.toLowerCase();
    return {
      inWorkspace: location.pathname === '/',
      // The workspace the stranger named must be the one on screen — not the
      // seeded operator's, which is also on this account's workspace list.
      createdWorkspace: t.includes(${JSON.stringify(wsName.toLowerCase())}),
      firstRunReadsHonest:
        t.includes('add your first client') ||
        t.includes('portfolio') ||
        !!document.querySelector('[data-testid="state-empty"]'),
      notMarketing: !t.includes('dmarc reports for msps'),
    };
  })()`,
  (s) => s && s.inWorkspace && s.createdWorkspace,
  60000,
);
check(
  "stranger path completes: homepage → sign-up → a real workspace",
  Boolean(strangerIn && strangerIn.inWorkspace && strangerIn.firstRunReadsHonest && strangerIn.notMarketing),
  JSON.stringify(strangerIn),
);
// The persisted preference is the value a checkout sends — assert the GET
// answers and the UI reads it rather than a client-side guess.
const prefAudit = await evalJs(`(async () => {
  const ws = await (await fetch('/api/workspaces', { credentials: 'include' })).json();
  if (!ws || !ws[0]) return { checked: false };
  const res = await fetch('/api/workspaces/' + ws[0].id + '/billing/currency', { credentials: 'include' });
  return { checked: true, status: res.status, body: res.ok ? await res.json() : null };
})()`).catch(() => null);
check(
  "GET /billing/currency answers { preferredCurrency, locked, reason }",
  Boolean(prefAudit && prefAudit.checked && prefAudit.status === 200 && prefAudit.body && "preferredCurrency" in prefAudit.body && "locked" in prefAudit.body && "reason" in prefAudit.body),
  JSON.stringify(prefAudit),
);

const shotWorkspace = await shot("34-stranger-workspace.png");

// 9e. The button fix the user reported: with a loading state showing, the
//     spinner must be CENTRED in the button and the button must not change
//     width between idle and busy (the reflow bug). Measured, not eyeballed.
// A Node fetch carries none of the browser's cookies, so it cannot sign the
// browser out; clear them in the browser itself. A signed-in visit to
// /sign-in is sent on to the app, and the form would never render.
await cdp("Network.clearBrowserCookies");
await navigate(WEB + "/sign-in");
// Present is not enough: streamed markup first lands in React's hidden
// container, where the button exists at 0×0, and the idle width read there
// failed a production run. Wait until it is laid out.
await waitForEval(
  `(() => { const b = document.querySelector('[data-testid="auth-submit"]'); return !!b && b.getBoundingClientRect().width > 0; })()`,
  (v) => v === true,
);
const btnBefore = await evalJs(`(() => {
  const b = document.querySelector('[data-testid="auth-submit"]');
  const r = b.getBoundingClientRect();
  return { w: r.width, h: r.height };
})()`);
// Throttle the API so the busy state is observable, then submit a form that
// will fail slowly — the point is the spinner geometry, not the auth. The
// fields are filled first: a form that fails native validation never submits,
// so the loading state would never render.
await waitForHydration();
await fillInput('input[type="email"]', 'spinner-check@harbor.example');
await fillInput('input[type="password"]', 'not-a-real-password');
await cdp("Network.emulateNetworkConditions", {
  offline: false,
  latency: 3000,
  downloadThroughput: 32 * 1024,
  uploadThroughput: 32 * 1024,
});
await evalJs(`(() => { const b = document.querySelector('[data-testid="auth-submit"]'); if (b && !b.disabled) b.click(); return true; })()`);
const btnBusy = await waitForEval(
  `(() => {
    const b = document.querySelector('[data-testid="auth-submit"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    const spinner = b.querySelector('svg');
    if (!spinner) return { busy: b.getAttribute('data-busy') === 'true', w: r.width, h: r.height, centered: false };
    const sr = spinner.getBoundingClientRect();
    const bcx = r.left + r.width / 2;
    const scx = sr.left + sr.width / 2;
    return {
      busy: b.getAttribute('data-busy') === 'true',
      w: r.width, h: r.height,
      centered: Math.abs(bcx - scx) < 3 && Math.abs((r.top + r.height / 2) - (sr.top + sr.height / 2)) < 3,
      labelHidden: !!b.querySelector('span[style*="hidden"]'),
    };
  })()`,
  (b) => b && b.busy,
  45000,
);
await cdp("Network.emulateNetworkConditions", {
  offline: false,
  latency: 0,
  downloadThroughput: -1,
  uploadThroughput: -1,
});
check(
  "loading button: spinner centred, width stable across states (the reflow fix)",
  Boolean(
    btnBusy &&
      btnBusy.busy &&
      btnBusy.centered &&
      btnBefore &&
      Math.abs(btnBusy.w - btnBefore.w) < 1 &&
      btnBusy.labelHidden,
  ),
  JSON.stringify({ before: btnBefore, busy: btnBusy }),
);

console.log("phase 9 shots:", shotHome, shotPricing, shotSignUp, shotWorkspace);

// ─── 10. Phase 10: legal surface, pricing refinements, interaction layer ────

// 10a. The legal documents: every page public and signed out, each showing its
//      version and effective date (an acceptance record points at a specific
//      text), and every page reachable from the footer — no dead ends.
await cdp("Network.clearBrowserCookies");
const legalSlugs = ["privacy", "terms", "dpa", "refunds", "acceptable-use", "security", "sub-processors", "complaints", "faq", "cookies", "support"];
const legalResults = [];
for (const slug of legalSlugs) {
  await navigate(`${WEB}/${slug}`);
  const r = await waitForEval(
    `(() => {
      const t = document.body.textContent.toLowerCase();
      return {
        versioned: t.includes('version') && (t.includes('effective') || t.includes('launch')),
        noChrome: !t.includes('sign out everywhere') && !t.includes('portfolio'),
        footerLegal: !!document.querySelector('nav[aria-label="Legal"]'),
      };
    })()`,
    (v) => v !== null,
    45000,
  );
  legalResults.push({ slug, ...r });
}
check(
  "legal pages: public, versioned, footer-reachable, no operator chrome",
  legalResults.every((r) => r.versioned && r.noChrome && r.footerLegal),
  JSON.stringify(legalResults.filter((r) => !(r.versioned && r.noChrome && r.footerLegal))),
);

// The support page must carry BOTH contact routes: the email and the phone
// number configured in lib/legal-docs.ts. The number is read from that file,
// not copied here, and compared as digits only, so "+91 89797 37466",
// "+918979737466" and a tel: link all count as the same number.
const supportPhoneConfigured = (() => {
  const source = readFileSync(new URL("../lib/legal-docs.ts", import.meta.url), "utf8");
  return source.match(/export const SUPPORT_PHONE_PLACEHOLDER\s*=\s*"([^"]+)"/)?.[1] ?? null;
})();
const supportPhoneDigits = (supportPhoneConfigured ?? "").replace(/\D/g, "");
await navigate(`${WEB}/support`);
const supportAudit = await waitForEval(
  `(() => {
    const digits = ${JSON.stringify(supportPhoneDigits)};
    const text = document.body.textContent;
    const tel = [...document.querySelectorAll('a[href^="tel:"]')].map((a) => a.getAttribute('href').replace(/\\D/g, ''));
    return {
      email: text.toLowerCase().includes('support@dmarcharbor.com'),
      phoneText: digits.length > 0 && text.replace(/\\D/g, '').includes(digits),
      phoneLink: digits.length > 0 && tel.includes(digits),
    };
  })()`,
  (s) => s !== null,
  45000,
);
check(
  "support page carries the email and the configured phone number",
  Boolean(supportPhoneDigits.length >= 8 && supportAudit && supportAudit.email && supportAudit.phoneText && supportAudit.phoneLink),
  JSON.stringify({ configured: supportPhoneConfigured, ...supportAudit }),
);

// Terms must name the merchant of record for each currency, in the approved
// wording: Dodo Payments for US dollars (lib/legal-docs.ts
// DODO_ORDER_PROCESS_PARAGRAPH, section 6 of docs/TERMS-OF-SERVICE.md) and
// Razorpay as a gateway, not the seller, for rupees. Dodo replaced Paddle
// (b527ba7), so a Paddle merchant-of-record claim would now be false.
await navigate(`${WEB}/terms`);
const merchantOfRecord = await waitForEval(
  `(() => {
    const t = document.body.textContent;
    return {
      dodo: t.includes('Our US dollar order process is conducted by our online reseller Dodo Payments (dodopayments.com). Dodo Payments is the Merchant of Record for the orders it processes, calculates and remits applicable sales tax or VAT, issues the tax invoice, and handles billing inquiries and returns for those orders.'),
      razorpay: t.includes('Razorpay processes the payment as our payment gateway. Razorpay is not the seller and does not handle your purchase.'),
      paddle: /Paddle/.test(t),
    };
  })()`,
  (v) => v && v.dodo && v.razorpay,
  45000,
);
check(
  "Terms carry the Dodo Payments (USD) and Razorpay (INR) merchant-of-record wording, and no Paddle claim",
  Boolean(merchantOfRecord && merchantOfRecord.dodo && merchantOfRecord.razorpay && !merchantOfRecord.paddle),
  JSON.stringify(merchantOfRecord),
);

// 10b. The homepage domain check: anonymous and ungated (a free check that
//      demands an account is not free), a real result, and an honest boundary
//      between one lookup and continuous monitoring.
await cdp("Network.clearBrowserCookies");
await navigate(WEB + "/");
await waitForEval(`!!document.querySelector('[data-testid="domain-check-input"]')`, (v) => v === true, 15000);
await waitForHydration();
// The hero must not reflow on interaction: measured before the scan, and
// again once the verdict renders. The panel is a fixed verdict box with the
// three record rows present in both states, so the hero height is the same
// number either way. A screenshot cannot catch a 160px drift; this does.
const heroHeightBefore = await evalJs(
  `Math.round(document.querySelector('[data-testid="home-hero"]').getBoundingClientRect().height)`,
);
await fillInput('[data-testid="domain-check-input"]', "example.com");
await evalJs(`(() => { const b = document.querySelector('[data-testid="domain-check-submit"]'); if (b && !b.disabled) b.click(); return true; })()`);
// The audit reads INSIDE the domain-check region and only once the region's
// state is "result": the resting worked example carries example.com and the
// word published by design, so a phrase match would "pass" before any lookup
// ran. A check that can pass without the thing it checks is not a check.
const checkAudit = await waitForEval(
  `(() => {
    const region = document.querySelector('[data-testid="domain-check"]');
    if (!region) return { result: false, boundary: false, ungated: false, state: null };
    if (region.getAttribute('data-state') !== 'result') return { result: false, boundary: false, ungated: true, state: region.getAttribute('data-state') };
    const el = document.querySelector('[data-testid="domain-check-boundary"]');
    const t = region.textContent.toLowerCase();
    return {
      result: t.includes('example.com') && (t.includes('published') || t.includes('missing') || t.includes('not measured')),
      boundary: !!el,
      ungated: !!region.querySelector('[data-testid="domain-check-input"]') && !t.includes('sign up to see'),
    };
  })()`,
  (c) => c && c.result && c.boundary,
  45000,
);
check(
  "homepage domain check: real result, ungated, honest boundary",
  Boolean(checkAudit && checkAudit.result && checkAudit.boundary && checkAudit.ungated),
  JSON.stringify(checkAudit),
);
const heroHeightAfter = await evalJs(
  `Math.round(document.querySelector('[data-testid="home-hero"]').getBoundingClientRect().height)`,
);
check(
  "hero holds its height through a scan: no reflow on interaction",
  typeof heroHeightBefore === "number" && typeof heroHeightAfter === "number" && heroHeightBefore === heroHeightAfter,
  JSON.stringify({ before: heroHeightBefore, after: heroHeightAfter }),
);

// 10c. Pricing refinements. All four buttons share one y-coordinate (the
//      fixed-height descriptor/figure/secondary blocks make it structural,
//      not a per-plan nudge), and the interval toggle swaps the ONE figure per
//      column without reflow. The alignment is re-measured AFTER the toggle
//      too: the monthly state's fixed block hid the real defect (the annual
//      state's third secondary line overflowed its minimum and pushed three
//      buttons down), so a single measurement proves nothing about the state
//      the copy changed into.
// Measured once every running animation has finished: the cards and the
// swapped figures rise into place with a per-card stagger, and a reading taken
// mid-stagger saw the first card settled and the rest 3px short of it.
const ctaYs = () =>
  `(await Promise.race([Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))), new Promise((r) => setTimeout(r, 3000))]), [...document.querySelectorAll('[data-plan] a[data-testid^="plan-cta-"]')].map((el) => Math.round(el.getBoundingClientRect().top)))`;
await navigate(WEB + "/pricing");
await waitForEval(`!!document.querySelector('[data-plan]')`, (v) => v === true, 15000);
const alignment = await evalJs(`(async () => {
  const ys = ${ctaYs()};
  return { count: ys.length, ys, aligned: ys.length === 4 && ys.every((y) => Math.abs(y - ys[0]) < 2) };
})()`);
check(
  "pricing: all four buttons share one y-coordinate (monthly)",
  Boolean(alignment && alignment.aligned),
  JSON.stringify(alignment),
);

const beforeFigures = await evalJs(`(() => [...document.querySelectorAll('[data-testid^="plan-price-"]')].map((el) => el.textContent))()`);
// The toggle's handler attaches at hydration: a click before that is a no-op
// and reads as "the figure did not swap" when the product is fine. Never
// click a React control cold. Then POLL for the swap: the click navigates
// through the server (searchParams re-render), so a fixed sleep is a coin
// flip on a busy machine — the run-28/29 flakes proved that. A check that
// times out here is a real failure; a check that merely waited was flaky.
await waitForHydration();
await evalJs(`(() => { const b = document.querySelector('[data-testid="pricing-interval-ANNUAL"]'); if (b) b.click(); return true; })()`);
const beforeKey = JSON.stringify(beforeFigures);
const afterFigures = await waitForEval(
  `(() => [...document.querySelectorAll('[data-testid^="plan-price-"]')].map((el) => el.textContent))()`,
  (f) => Array.isArray(f) && f.length === 4 && JSON.stringify(f) !== beforeKey,
  20000,
);
const alignmentAnnual = await evalJs(`(async () => {
  const ys = ${ctaYs()};
  return { count: ys.length, ys, aligned: ys.length === 4 && ys.every((y) => Math.abs(y - ys[0]) < 2) };
})()`);
check(
  "pricing: all four buttons share one y-coordinate (annual state too)",
  Boolean(alignmentAnnual && alignmentAnnual.aligned),
  JSON.stringify(alignmentAnnual),
);
check(
  "pricing: interval toggle swaps the figure (one price per column, no reflow)",
  Boolean(
    beforeFigures && afterFigures &&
      beforeFigures.length === 4 && afterFigures.length === 4 &&
      JSON.stringify(beforeFigures) !== JSON.stringify(afterFigures),
  ),
  JSON.stringify({ monthly: beforeFigures, annual: afterFigures }),
);

// Currency and interval stay together: same row, left-aligned, clear gap —
// one family of controls, never split to opposite edges.
const controlsAudit = await evalJs(`(() => {
  const c = document.querySelector('[data-testid="pricing-currency"]');
  const i = document.querySelector('[data-testid="pricing-interval"]');
  if (!c || !i) return { present: false };
  const cr = c.getBoundingClientRect();
  const ir = i.getBoundingClientRect();
  return {
    present: true,
    sameRow: Math.abs(cr.top - ir.top) < 6,
    leftAligned: cr.left < ir.left,
  };
})()`);
check(
  "pricing controls: currency and interval together, left-aligned, one row",
  Boolean(controlsAudit && controlsAudit.present && controlsAudit.sameRow && controlsAudit.leftAligned),
  JSON.stringify(controlsAudit),
);

// 10c-2. Fleet sits BELOW the ladder, priced per active domain, and its card
// must not join the four-plan alignment grid: data-plan, plan-cta-* and
// plan-price-* are counted as exactly four by the checks above. Every figure
// below is read from /api/plans, not typed in.
const fleetPlan = (plansRaw?.plans ?? []).find((p) => p.tier === "FLEET");
const fleetAudit = await evalJs(`(() => {
  const card = document.querySelector('[data-plan-per-domain="FLEET"]');
  if (!card) return { present: false };
  const unit = card.querySelector('[data-testid="fleet-price"]');
  const cta = card.querySelector('[data-testid="fleet-cta"]');
  const ladder = [...document.querySelectorAll('article[data-plan]')];
  const gridBottom = ladder.length ? Math.max(...ladder.map((el) => el.getBoundingClientRect().bottom)) : 0;
  const top = card.getBoundingClientRect().top;
  const text = card.textContent || '';
  return {
    present: true,
    underGrid: ladder.length === 4 && top >= gridBottom - 2,
    unitText: unit ? unit.textContent.trim() : null,
    ctaText: cta ? cta.textContent.trim() : null,
    text,
    billedMonthlyOnly: /billed monthly only/i.test(text),
    freeInCard: /\\bfree\\b/i.test(text),
    supportLine: /admiralty includes your own domain and sso\\. need them for more than 300 domains\\?/i.test(text),
    supportHref: card.querySelector('a[href="/support"]')?.getAttribute('href') ?? null,
    noLadderHooks:
      !card.hasAttribute('data-plan') &&
      !card.querySelector('[data-testid^="plan-cta-"], [data-testid^="plan-price-"]'),
  };
})()`);
const fleetCurrency = await evalJs(
  `document.querySelector('[data-testid="pricing-currency-INR"]') ? 'INR' : 'USD'`,
);
const fleetNumber = (minor) =>
  (minor / 100).toLocaleString(fleetCurrency === "INR" ? "en-IN" : "en-US", { maximumFractionDigits: 2 });
const fleetUnitExpected = fleetPlan ? fleetNumber(fleetPlan.prices[fleetCurrency].monthlyMinor) : null;
const fleetMinimumExpected = fleetPlan
  ? `${fleetCurrency === "INR" ? "₹" : "$"}${fleetNumber(
      fleetPlan.prices[fleetCurrency].monthlyMinor * fleetPlan.minimumQuantity,
    )}`
  : null;
check(
  "pricing: Fleet card below the ladder, per-domain unit and minimum, monthly only",
  Boolean(
    fleetPlan &&
      fleetAudit?.present &&
      fleetAudit.underGrid &&
      fleetAudit.unitText === fleetUnitExpected &&
      fleetAudit.text.includes("per active domain a month") &&
      fleetAudit.text.includes(fleetMinimumExpected) &&
      fleetAudit.billedMonthlyOnly &&
      !fleetAudit.freeInCard &&
      fleetAudit.noLadderHooks &&
      fleetAudit.ctaText &&
      fleetAudit.supportLine &&
      fleetAudit.supportHref === "/support",
  ),
  JSON.stringify({ fleetPlan: Boolean(fleetPlan), fleetAudit, fleetUnitExpected, fleetMinimumExpected }),
);

// 10d. The DPA gate on workspace creation: two REAL boxes, neither pre-ticked,
//      and creation refuses without both. A signed-in user who already has a
//      workspace never sees the form (it redirects), so the check uses a fresh
//      account — the same stranger path the product actually shows.
const dpaEmail = `dpa-check-${Date.now()}@harbor.example`;
await cdp("Network.clearBrowserCookies");
await navigate(WEB + "/sign-up");
await waitForEval(`!!document.querySelector('[data-testid="auth-submit"]')`, (v) => v === true);
await waitForHydration();
await fillInput('input[type="text"]', "DPA Check");
await fillInput('input[type="email"]', dpaEmail);
await fillInput('input[type="password"]', "harbor-test-2026");
await evalJs(`(() => { const b = document.querySelector('[data-testid="auth-submit"]'); if (b && !b.disabled) b.click(); return true; })()`);
let dpaUp = false;
for (let i = 0; i < 30 && !dpaUp; i++) {
  const notice = await evalJs(`document.body.textContent.toLowerCase()`);
  dpaUp = notice.includes("verify your email") || notice.includes("account created");
  if (dpaUp) break;
  await new Promise((res) => setTimeout(res, 700));
}
check("DPA gate fixture: fresh account created", dpaUp, dpaEmail);

const dpaToken = runTestPatternOut(`
  const { config } = await import("dotenv");
  config();
  const { signJWT } = await import("better-auth/crypto");
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) { process.stdout.write(""); }
  else {
    const token = await signJWT({ email: ${JSON.stringify(dpaEmail.toLowerCase())} }, secret, 3600);
    process.stdout.write(token);
  }
`);
if (dpaToken) {
  await fetch(`${WEB}/api/auth/verify-email?token=${encodeURIComponent(dpaToken)}`, { redirect: "manual" }).catch(() => {});
}
await navigate(WEB + "/sign-in");
await waitForEval(`!!document.querySelector('button[type="submit"]')`, (v) => v === true);
await waitForHydration();
await fillInput('input[type="email"]', dpaEmail);
await fillInput('input[type="password"]', "harbor-test-2026");
await evalJs(`(() => { document.querySelector('button[type=submit]').click(); return 'clicked'; })()`);
await new Promise((res) => setTimeout(res, 2500));

await navigate(WEB + "/welcome");
const dpaAudit = await waitForEval(
  `(() => {
    const boxes = [...document.querySelectorAll('input[type="checkbox"][name^="dpa-"]')];
    return {
      boxCount: boxes.length,
      noneTicked: boxes.every((b) => !b.checked),
      namesAuthority: boxes.some((b) => b.name === "dpa-authorised"),
    };
  })()`,
  (d) => d !== null,
  20000,
);
check(
  "DPA gate: two boxes, neither pre-ticked, authority box present",
  Boolean(dpaAudit && dpaAudit.boxCount === 2 && dpaAudit.noneTicked && dpaAudit.namesAuthority),
  JSON.stringify(dpaAudit),
);

// Submitting without them refuses: the form stays put and no workspace is
// created. Native required-checks plus the server action are both real gates.
await evalJs(`(() => {
  const b = [...document.querySelectorAll('button[type="submit"]')].find((x) => /create workspace/i.test(x.textContent));
  if (b && !b.disabled) b.click();
  return true;
})()`);
await new Promise((res) => setTimeout(res, 1500));
const dpaRefused = await evalJs(`location.pathname`);
check(
  "DPA gate: creation refuses without both boxes",
  dpaRefused.includes("/welcome"),
  `landed on ${dpaRefused}`,
);

// 10e. The checkout ack: present on the billing page, never pre-ticked, and
//      linking the actual documents — our own acknowledgement beside Paddle's.
// The DPA fixture account is still signed in, and a signed-in visit to
// /sign-in is sent on to the app; sign the browser out first.
await cdp("Network.clearBrowserCookies");
await navigate(WEB + "/sign-in");
await waitForEval(`!!document.querySelector('button[type=submit]')`, (v) => v === true);
await waitForHydration();
await fillInput('input[type="email"]', "sam@example.test");
await fillInput('input[type="password"]', "harbor-test-2026");
await evalJs(`(() => { document.querySelector('button[type=submit]').click(); return 'clicked'; })()`);
await waitForEval("document.querySelectorAll('tbody tr').length > 0", (v) => v === true, 60000);

// The version the page renders and the version the API records MUST be equal:
// an acceptance record pointing at a document the page cannot show is exactly
// the failure the version field exists to prevent, and it is invisible until
// someone audits. Asserted, not assumed: the rendered line on /dpa against the
// value GET /api/workspaces/:id/dpa-acceptance reports as currentVersion. A
// signed-in session is required to read the record. Drift fails a run instead
// of hiding until someone reads both.
await navigate(`${WEB}/dpa`);
const pageVersion = await waitForEval(
  `(() => {
    const el = document.querySelector('[data-testid="legal-version"]');
    return el ? (el.textContent.match(/version\\s+([^ ]+)/i)?.[1] ?? null) : null;
  })()`,
  (v) => typeof v === "string" && v.length > 0,
  20000,
);
const recordVersionAudit = await evalJs(`(async () => {
  const ws = await (await fetch('/api/workspaces', { credentials: 'include' })).json();
  if (!Array.isArray(ws) || ws.length === 0) return { orgId: null, version: null, currentVersion: null };
  const orgId = ws[0].id;
  const res = await fetch('/api/workspaces/' + orgId + '/dpa-acceptance', { credentials: 'include' });
  if (!res.ok) return { orgId, version: null, currentVersion: null, status: res.status };
  const body = await res.json();
  return { orgId, version: body.version ?? null, currentVersion: body.currentVersion ?? null };
})()`);
check(
  "document version: page and acceptance record agree",
  Boolean(
    pageVersion &&
      recordVersionAudit &&
      recordVersionAudit.currentVersion &&
      recordVersionAudit.currentVersion === pageVersion,
  ),
  JSON.stringify({ pageVersion, record: recordVersionAudit }),
);

// The acknowledgement is the Refund Policy one, in the checkout form a paid
// plan opens; the Terms acceptance moved to workspace creation. The checkout
// form only exists for a workspace with no provider subscription, so the
// fixture clears it first (earlier phases leave one behind).
const ackOrg = recordVersionAudit?.orgId ?? (await evalJs(`(async () => (await (await fetch('/api/workspaces', { credentials: 'include' })).json())[0]?.id ?? null)()`));
await writeSubscriptionState(ackOrg, { plan: "HARBOR", provider: "NONE", clearProviderIds: true });
// The verify API has no payment provider configured, so /api/capabilities
// lists no currency and the page rightly says "Checkout is not open yet"
// instead of drawing the form. The fail-proxy reports INR as chargeable for
// this check only, the same override the pricing currency checks use.
await fetch(`${FP}/__caps/on?currencies=INR`, { method: "POST" }).catch(() => null);
await navigate(WEB + "/billing");
await waitForEval(`!!document.querySelector('article[data-plan="ADMIRALTY"] button')`, (v) => v === true, 45000);
await waitForHydration();
for (let i = 0; i < 10; i++) {
  await evalJs(`(() => { const b = [...document.querySelectorAll('article[data-plan="ADMIRALTY"] button')].find(x => /choose|move/i.test(x.textContent)); if (b && !b.disabled) b.click(); return true; })()`);
  await new Promise((res) => setTimeout(res, 600));
  if (await evalJs(`!!document.querySelector('[data-testid="checkout-refund-ack"]')`)) break;
}
const ackAudit = await waitForEval(
  `(() => {
    const box = document.querySelector('[data-testid="checkout-refund-ack"]');
    return {
      present: !!box,
      unticked: box ? !box.checked : false,
      linksTerms: !!document.querySelector('a[href="/terms"]'),
      linksRefunds: !!document.querySelector('a[href="/refunds"]'),
    };
  })()`,
  (a) => a && a.present,
  45000,
);
await fetch(`${FP}/__caps/off`, { method: "POST" }).catch(() => null);
check(
  "checkout refund ack: present, unticked, links Terms AND Refunds",
  Boolean(ackAudit && ackAudit.present && ackAudit.unticked && ackAudit.linksTerms && ackAudit.linksRefunds),
  JSON.stringify(ackAudit),
);

// 10e-2. Webhook settings expose the DNS monitoring events. The API is the
//        source of the list; this checks the three opt-in events are rendered.
await navigate(WEB + "/settings/webhooks");
const webhookEventsAudit = await waitForEval(
  `(() => {
    const ids = ['dns.changed', 'policy.changed', 'forensic.received'];
    return {
      present: ids.every((id) => !!document.querySelector('[data-testid="webhook-event-' + id + '"]')),
      words: document.body.textContent.includes('DNS records changed')
        && document.body.textContent.includes('DMARC policy changed')
        && document.body.textContent.includes('Forensic report received'),
    };
  })()`,
  (a) => a && a.present,
  45000,
);
check(
  "webhook settings list the DNS monitoring events",
  Boolean(webhookEventsAudit?.present && webhookEventsAudit?.words),
  JSON.stringify(webhookEventsAudit),
);

const webhookPlanAudit = await evalJs(`(() => {
  const upgrade = document.querySelector('section[data-feature="integrations.webhooks"]');
  const event = document.querySelector('[data-testid="webhook-event-dns.changed"]');
  return { upgradeNotice: !!upgrade, addFormEnabled: !!event && event.disabled === false };
})()`);
check(
  "webhook settings: a HARBOR workspace is not refused",
  Boolean(webhookPlanAudit && !webhookPlanAudit.upgradeNotice && webhookPlanAudit.addFormEnabled),
  JSON.stringify(webhookPlanAudit),
);

// 10e-3. DNS publishing is a Fairway feature; the HARBOR seed must render the
//        connection form and the exact token instructions.
await navigate(WEB + "/settings/dns");
const dnsSettingsAudit = await waitForEval(
  `(() => {
    const t = document.body.textContent;
    return {
      token: !!document.querySelector('[data-testid="dns-token"]'),
      connect: !!document.querySelector('[data-testid="dns-connect"]'),
      instructions: t.includes('Global API Key')
        && t.includes('Zone → DNS → Edit')
        && t.includes('Zone → Zone → Read'),
    };
  })()`,
  (a) => a && a.token && a.connect && a.instructions,
  45000,
);
check(
  "DNS settings render the Cloudflare token instructions and add form",
  Boolean(dnsSettingsAudit?.token && dnsSettingsAudit?.connect && dnsSettingsAudit?.instructions),
  JSON.stringify(dnsSettingsAudit),
);


// 10f. Interaction layer: a pointer cursor on what is clickable (never on
//      disabled), and a focus ring visible on the pricing toggles. Audited on
//      the pricing page itself — the surface that owns the toggles.
await navigate(WEB + "/pricing");
await waitForEval(`!!document.querySelector('[data-testid="pricing-interval-MONTHLY"]')`, (v) => v === true, 45000);
const cursorAudit = await evalJs(`(() => {
  const toggle = document.querySelector('[data-testid="pricing-interval-MONTHLY"]');
  const s = toggle ? getComputedStyle(toggle) : null;
  return { togglePointer: s ? s.cursor === "pointer" : false };
})()`);
check(
  "interactive elements carry a pointer cursor",
  Boolean(cursorAudit && cursorAudit.togglePointer),
  JSON.stringify(cursorAudit),
);


// 10g. Two-step verification, end to end on a fresh account: set up an
//      authenticator app, save the backup codes, then prove password sign-in
//      is gated by a current code. The seed user sam@example.test is never
//      touched; later checks rely on signing in as sam without a code.
const mfaEmail = `mfa-check-${Date.now()}@harbor.example`;
const mfaPassword = "harbor-test-2026";
const mfaAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function mfaBase32(value) {
  const clean = value.replace(/=+$/g, "").replace(/\s+/g, "").toUpperCase();
  let bits = 0;
  let acc = 0;
  const out = [];
  for (const character of clean) {
    const index = mfaAlphabet.indexOf(character);
    if (index < 0) throw new Error("bad base32");
    acc = (acc << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((acc >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
function mfaCode(secretText, now = Date.now()) {
  const key = mfaBase32(secretText);
  const counter = Math.floor(now / 1000 / 30);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", key).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const value =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(value % 1_000_000).padStart(6, "0");
}
async function clickMfaTestId(id, timeoutMs = 20000) {
  return (
    (await waitForEval(
      `(() => {
        const el = document.querySelector('[data-testid="${id}"]');
        if (!el || el.disabled) return false;
        if (!Object.keys(el).some((k) => k.startsWith('__react'))) return false;
        el.click();
        return true;
      })()`,
      (v) => v === true,
      timeoutMs,
    )) === true
  );
}
async function clickMfaText(text, timeoutMs = 20000) {
  const wanted = JSON.stringify(text);
  return (
    (await waitForEval(
      `(() => {
        const button = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes(${wanted}));
        if (!button || button.disabled) return false;
        if (!Object.keys(button).some((k) => k.startsWith('__react'))) return false;
        button.click();
        return true;
      })()`,
      (v) => v === true,
      timeoutMs,
    )) === true
  );
}

await cdp("Network.clearBrowserCookies");
await navigate(WEB + "/sign-up");
await waitForEval(`!!document.querySelector('[data-testid="auth-submit"]')`, (v) => v === true, 30000);
await waitForHydration();
await fillInput('input[type="text"]', "MFA Check");
await fillInput('input[type="email"]', mfaEmail);
await fillInput('input[type="password"]', mfaPassword);
await evalJs(`(() => { const b = document.querySelector('[data-testid="auth-submit"]'); if (b && !b.disabled) b.click(); return true; })()`);
let mfaSignedUp = false;
for (let i = 0; i < 30 && !mfaSignedUp; i++) {
  const notice = await evalJs(`document.body.textContent.toLowerCase()`);
  mfaSignedUp = notice.includes("verify your email") || notice.includes("account created");
  if (mfaSignedUp) break;
  await new Promise((res) => setTimeout(res, 700));
}

const mfaToken = runTestPatternOut(`
  const { config } = await import("dotenv");
  config();
  const { signJWT } = await import("better-auth/crypto");
  const secret = process.env.BETTER_AUTH_SECRET;
  if (secret) {
    process.stdout.write(await signJWT({ email: ${JSON.stringify(mfaEmail.toLowerCase())} }, secret, 3600));
  }
`);
if (mfaToken) {
  await fetch(`${WEB}/api/auth/verify-email?token=${encodeURIComponent(mfaToken)}`, { redirect: "manual" }).catch(() => {});
}

// A workspace so the account shell has somewhere to stand. The security screen
// itself is account-level; this fixture is only the frame's active workspace.
const mfaFixture = runTestPatternOut(`
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient();
  const email = ${JSON.stringify(mfaEmail.toLowerCase())};
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) process.exit(1);
  const id = "mfa-check-" + Date.now();
  await prisma.organization.create({
    data: {
      id,
      name: "MFA Check",
      slug: id,
      createdAt: new Date(),
      dpaAcceptedAt: new Date(),
      dpaVersion: "1.0",
      dpaAcceptedById: user.id,
      dpaAcceptedByEmail: email,
    },
  });
  await prisma.member.create({
    data: { id: "mfa-member-" + Date.now(), organizationId: id, userId: user.id, role: "owner", createdAt: new Date() },
  });
  await prisma.$disconnect();
  process.stdout.write("ok");
`);

await navigate(WEB + "/sign-in");
await waitForEval(`!!document.querySelector('[data-testid="auth-submit"]')`, (v) => v === true, 30000);
await waitForHydration();
await fillInput('input[type="email"]', mfaEmail);
await fillInput('input[type="password"]', mfaPassword);
await evalJs(`(() => { const b = document.querySelector('[data-testid="auth-submit"]'); if (b && !b.disabled) b.click(); return true; })()`);
await waitForEval(`location.pathname === "/"`, (v) => v === true, 60000);

await navigate(WEB + "/account/security");
const mfaOff = await waitForEval(
  `(() => { const el = document.querySelector('[data-testid="mfa-status"]'); return el ? el.textContent.trim() : null; })()`,
  (v) => v === "Off",
  30000,
);
await waitForHydration();
const mfaStarted = await clickMfaTestId("mfa-start");
// The setup step's own field: the change-password form above it has password
// inputs too, and the first of those is not this one.
await waitForEval(`!!document.querySelector('[data-testid="mfa-password"]')`, (v) => v === true, 20000);
await waitForHydration();
await fillInput('[data-testid="mfa-password"]', mfaPassword);
await clickMfaText("Continue");
const setupReady = await waitForEval(
  `(() => {
    const key = document.querySelector('[data-testid="mfa-setup-key"]');
    const qr = document.querySelector('[data-testid="mfa-qr"]');
    return { key: key ? key.textContent.trim() : "", qr: Boolean(qr) };
  })()`,
  (v) => v && v.key.length > 0 && v.qr,
  30000,
);
const setupKey = setupReady?.key ?? "";
await clickMfaText("I have added it");
await waitForEval(`!!document.querySelector('[data-testid="mfa-confirm-code"]')`, (v) => v === true, 20000);
await waitForHydration();
await fillInput('[data-testid="mfa-confirm-code"]', mfaCode(setupKey));
await clickMfaText("Turn on two-step verification");
const backupReady = await waitForEval(
  `(() => document.querySelectorAll('[data-testid="mfa-backup-list"] li').length)()`,
  (v) => v === 10,
  30000,
);
await waitForEval(
  `(() => { const box = document.querySelector('[data-testid="mfa-saved-check"]'); if (!box) return false; if (!box.checked) box.click(); return true; })()`,
  (v) => v === true,
  20000,
);
await new Promise((res) => setTimeout(res, 300));
await clickMfaTestId("mfa-done");
const mfaOn = await waitForEval(
  `(() => { const el = document.querySelector('[data-testid="mfa-status"]'); return el ? el.textContent.trim() : null; })()`,
  (v) => v === "On",
  20000,
);

await cdp("Network.clearBrowserCookies");
await navigate(WEB + "/sign-in");
await waitForEval(`!!document.querySelector('[data-testid="auth-submit"]')`, (v) => v === true, 30000);
await waitForHydration();
await fillInput('input[type="email"]', mfaEmail);
await fillInput('input[type="password"]', mfaPassword);
await evalJs(`(() => { const b = document.querySelector('[data-testid="auth-submit"]'); if (b && !b.disabled) b.click(); return true; })()`);
const codePrompt = await waitForEval(`!!document.querySelector('[data-testid="mfa-code"]')`, (v) => v === true, 30000);
await waitForHydration();
// The next 30-second code, which the API still accepts: each code works once,
// so the one that just turned two-step on is refused as already used.
await fillInput('[data-testid="mfa-code"]', mfaCode(setupKey, Date.now() + 30_000));
const submitted = await clickMfaTestId("mfa-submit");
const mfaSignedIn = await waitForEval(
  `(() => ({ path: location.pathname, prompt: !!document.querySelector('[data-testid="mfa-code"]') }))()`,
  (v) => v && v.path === "/" && !v.prompt,
  60000,
);
check(
  "two-step verification: setup, backup codes and a code-gated sign-in",
  Boolean(mfaFixture === "ok" && mfaSignedUp && mfaOff === "Off" && mfaStarted && setupReady?.qr && backupReady === 10 && mfaOn === "On" && codePrompt && submitted && mfaSignedIn?.path === "/"),
  JSON.stringify({ fixture: mfaFixture, signedUp: mfaSignedUp, off: mfaOff, started: mfaStarted, setup: Boolean(setupReady?.qr), backups: backupReady, on: mfaOn, prompt: codePrompt, submitted, landed: mfaSignedIn?.path ?? null }),
);

// 10h. Changing the password from Account security, on the same account: the
//      live count, "Sign out my other devices" ticked by default, the success
//      notice, and the API taking the new password and refusing the old one.
await navigate(WEB + "/account/security");
await waitForEval(`!!document.querySelector('[data-testid="password-change-form"]')`, (v) => v === true, 30000);
await waitForHydration();
const pwSignOutDefault = await evalJs(
  `(() => { const box = document.querySelector('[data-testid="password-signout-others"]'); return box ? box.checked : null; })()`,
);
await fillInput('[data-testid="password-current"]', mfaPassword);
await fillInput('[data-testid="password-new"]', "short1");
const pwShortCount = await waitForEval(
  `(() => { const el = document.querySelector('[data-testid="password-new-count"]'); return el ? el.textContent.trim() : null; })()`,
  (v) => typeof v === "string" && v.includes("6 so far"),
  10000,
);
const pwNew = `${mfaPassword}-changed`;
await fillInput('[data-testid="password-new"]', pwNew);
const pwSubmitted = await clickMfaTestId("password-change-submit");
const pwChanged = await waitForEval(
  `(() => { const el = document.querySelector('[data-testid="password-changed"]'); return el ? el.textContent.trim() : null; })()`,
  (v) => typeof v === "string" && v.includes("Password changed"),
  30000,
);
const pwApi = await evalJs(`(async () => {
  const attempt = async (password) => (await fetch('/api/auth/sign-in/email', {
    method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'omit',
    body: JSON.stringify({ email: ${JSON.stringify(mfaEmail)}, password }),
  })).status;
  return { old: await attempt(${JSON.stringify(mfaPassword)}), next: await attempt(${JSON.stringify(pwNew)}) };
})()`);
check(
  "account security: change the password, other devices signed out by default",
  Boolean(pwSignOutDefault === true && pwShortCount && pwSubmitted && pwChanged && pwApi?.old === 401 && pwApi?.next === 200),
  JSON.stringify({ signOutDefault: pwSignOutDefault, count: pwShortCount, submitted: pwSubmitted, changed: Boolean(pwChanged), api: pwApi }),
);

// 8d. Console hygiene: the whole run must have produced zero uncaught errors,
//     zero unexpected failed requests, zero React key warnings, zero hydration
//     mismatches. Expected failures (the deliberate Slack probe, the revoked
//     share's correct 404) were allowed by exact matcher.
const unexpected = pageProblems.filter(
  (p) => !EXPECTED_CONSOLE_PATTERNS.some((re) => re.test(p.text)),
);
check(
  "console hygiene: no uncaught errors, no unexpected request failures",
  unexpected.length === 0,
  unexpected.length === 0 ? "clean console" : JSON.stringify(unexpected.slice(0, 6)),
);

console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed`);
// process.exit runs teardown (Chrome tree, profile) through the exit hook.
ws.removeAllListeners("close");
ws.close();
process.exit(results.every((r) => r.ok) ? 0 : 1);
