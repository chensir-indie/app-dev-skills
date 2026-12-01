import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { loadDependency, launchBrowser } from "./runtime.mjs";
import { serve } from "./server.mjs";
import { validateProject, cells } from "./contract.mjs";
import { measurePortrait, gradientPasses } from "./portrait.mjs";
import { auditCover } from "./audit.mjs";
import { inspectPNG, firstHeadlineRow, sha256 } from "./png.mjs";
import { outsideSource, sourceSnapshot, checkAssets } from "./files.mjs";
import { textFields, auditedFields } from "../assets/starter/text.js";
const { chromium } = await loadDependency("playwright");
const [rootArg, outArg] = process.argv.slice(2);
if (!rootArg || !outArg)
  throw new Error(
    "Usage: node scripts/export.mjs PROJECT NEW_OUTPUT_DIRECTORY",
  );
const { source: root, target: out } = await outsideSource(rootArg, outArg);
const projectBytes = await readFile(path.join(root, "project.json"));
const p = validateProject(JSON.parse(projectBytes));
const sources = await sourceSnapshot(root);
if (
  sources.find((x) => x.file === "project.json")?.sha256 !==
  sha256(projectBytes)
)
  throw new Error("Source changed before export");
checkAssets(p, sources);
const browser = await launchBrowser(chromium);
let server;
try {
  await mkdir(out); // Preserve previous runs; no overwrite flag.
  server = await serve(root);
} catch (error) {
  await browser.close();
  throw error;
}
const report = {
  schemaVersion: 1,
  portraitStandard: 1,
  generatedAt: new Date().toISOString(),
  status: "incomplete",
  visualReview: "pending",
  project: p,
  sources,
  sourceIssues: [],
  results: [],
  contactSheets: [],
  limitations: [
    "Range rectangles are not exact glyph outlines.",
    "Occlusion sampling is heuristic; masks, transparency and pointer-events:none require visual review.",
    "CSS font names do not prove glyph coverage or actual fallback face.",
    "No OCR, translation, reference fidelity, rights or store acceptance check.",
  ],
};
try {
  report.environment = {
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    browser: browser.version(),
  };
  const context = await browser.newContext({
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "UTC",
    colorScheme: "light",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  let runtimeErrors = [],
    networkIssues = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  const requestLabel = (request) => {
    const url = new URL(request.url());
    return url.origin === server.url
      ? url.pathname
      : `${url.protocol}//${url.host}${url.pathname}`;
  };
  context.on("response", (response) => {
    if (response.status() >= 400)
      networkIssues.push({
        reason: "http-error",
        asset: requestLabel(response.request()),
        status: response.status(),
      });
  });
  context.on("requestfailed", (request) =>
    networkIssues.push({
      reason: "request-failed",
      asset: requestLabel(request),
    }),
  );
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === server.url || ["data:", "blob:"].includes(url.protocol))
      return route.continue();
    networkIssues.push({
      reason: "external-request",
      asset: requestLabel(route.request()),
    });
    return route.abort();
  });
  const seriesBackgrounds = new Map();
  const headlineStyles = new Map();
  const headlineFaces = new Map();
  for (const cell of cells(p)) {
    runtimeErrors = [];
    networkIssues = [];
    const result = { ...cell, issues: [] };
    report.results.push(result);
    try {
      await page.setViewportSize({ width: cell.width, height: cell.height });
      await page.goto(
        `${server.url}/?${new URLSearchParams({ ...cell, export: "1" })}`,
        { waitUntil: "networkidle" },
      );
      await page.waitForFunction(
        () => window.coverReady === true,
        {},
        { timeout: 10000 },
      );
      const audit = await page.evaluate(auditCover, {
        minScale: p.minTextScale,
        fields: auditedFields(
          p,
          p.slides.find((x) => x.id === cell.slide),
        ),
      });
      Object.assign(result, audit);
      const device = p.devices.find(d => d.id === cell.device);
      const portrait = device.kind === "phone" && device.height > device.width;
      if (portrait) {
        const slide = p.slides.find(s => s.id === cell.slide);
        const measured = await page.evaluate(measurePortrait, {
          locale: cell.locale, capture: slide.captures?.[cell.device]?.[cell.locale],
          requireCapture: !textFields(p).some(field => field === "uiTitle" || field === "uiBody")
        });
        result.portrait = measured.measurements;
        result.issues.push(...measured.issues);
        const gradient = JSON.stringify(result.portrait.gradientLayers);
        if (!seriesBackgrounds.has(cell.device)) seriesBackgrounds.set(cell.device, gradient);
        if (seriesBackgrounds.get(cell.device) !== gradient)
          result.issues.push({ reason: "inconsistent-series-background" });
      }
      const headline = audit.texts.find((text) => text.id === "headline")?.typography;
      if (headline) {
        const groups = [
          [headlineFaces, cell.locale, ["family", "weight", "style"]],
          [headlineStyles, `${cell.device}/${cell.locale}`, ["size", "leading", "tracking", "alignment"]],
        ];
        for (const [styles, group, keys] of groups) {
          if (!styles.has(group)) styles.set(group, headline);
          const baseline = styles.get(group);
          for (const key of keys) {
            if (baseline[key] !== headline[key]) {
              result.issues.push({
                reason: "inconsistent-headline", key,
                expected: baseline[key], actual: headline[key],
              });
            }
          }
        }
      }
      const rendered = await page.evaluate(
        (fields) => ({
          identity: { ...document.querySelector("#cover").dataset },
          lang: document.documentElement.lang,
          direction: document.documentElement.dir,
          copy: Object.fromEntries(
            fields.map((key) => [
              key,
              document.querySelector(`#${key} [data-text]`)?.textContent,
            ]),
          ),
        }),
        textFields(p),
      );
      for (const key of ["locale", "device", "slide"])
        if (rendered.identity[key] !== cell[key])
          result.issues.push({ reason: "wrong-rendered-identity", key });
      const expectedLocale = p.locales.find((x) => x.id === cell.locale);
      if (
        rendered.lang !== cell.locale ||
        rendered.direction !== expectedLocale.direction
      )
        result.issues.push({ reason: "wrong-rendered-language-direction" });
      const expectedCopy = p.slides.find((x) => x.id === cell.slide).copy[
        cell.locale
      ];
      for (const key of Object.keys(rendered.copy))
        if (rendered.copy[key] !== expectedCopy[key])
          result.issues.push({ reason: "wrong-rendered-copy", key });
      const file = path.join(out, cell.file);
      await mkdir(path.dirname(file), { recursive: true });
      const data = await page.locator("#cover").screenshot({
        path: file,
        animations: "disabled",
        omitBackground: false,
      });
      Object.assign(result, inspectPNG(data, cell.width, cell.height, portrait));
      if (portrait) {
        const hidden = await page.locator("#cover").screenshot({
          animations: "disabled", style: "#headline [data-text] { visibility: hidden !important; }"
        });
        const row = firstHeadlineRow(data, hidden);
        result.portrait.titleInkTopPx = row;
        if (row === null || row / cell.height < .055 || row / cell.height > .095)
          result.issues.push({reason: "portrait-title-top-margin"});
      }
      if (portrait && !gradientPasses(result.backgroundColors)) result.issues.push({ reason: "portrait-gradient-color-range" });
    } catch (error) {
      result.issues.push({ reason: "render-failed", message: error.message });
    }
    result.issues.push(
      ...networkIssues,
      ...runtimeErrors.map((message) => ({ reason: "runtime-error", message })),
    );
    console.log(`${cell.file}: ${result.issues.length ? "FAIL" : "PASS"}`);
  }
  // Independent sheet page uses rendered PNGs, so it cannot substitute for native export checks.
  const sheet = await context.newPage();
  for (const l of p.locales)
    for (const d of p.devices) {
      const subset = report.results.filter(
        (x) => x.locale === l.id && x.device === d.id && x.sha256,
      );
      if (subset.length !== p.slides.length) continue;
      const images = await Promise.all(
        subset.map(
          async (x) =>
            `<figure><img src="data:image/png;base64,${(await readFile(path.join(out, x.file))).toString("base64")}"><figcaption>${x.slide}</figcaption></figure>`,
        ),
      );
      await sheet.setViewportSize({
        width: Math.min(4, subset.length) * 220,
        height:
          Math.ceil(subset.length / 4) *
            (Math.ceil((196 * d.height) / d.width) + 50) +
          70,
      });
      await sheet.setContent(
        `<html><style>body{margin:0;padding:12px;font:14px Arial;background:#eaf0f4}section{display:grid;grid-template-columns:repeat(${Math.min(4, subset.length)},196px);gap:24px}figure{margin:0}img{width:196px}h1{font-size:16px}</style><h1>${l.id} / ${d.id}</h1><section>${images.join("")}</section></html>`,
      );
      await sheet.evaluate(() =>
        Promise.all([...document.images].map((x) => x.decode())),
      );
      const file = `contact-${l.id}-${d.id}.png`;
      await sheet.screenshot({ path: path.join(out, file), fullPage: true });
      report.contactSheets.push({
        file,
        sha256: sha256(await readFile(path.join(out, file))),
      });
    }
  const finalSources = await sourceSnapshot(root);
  if (JSON.stringify(finalSources) !== JSON.stringify(sources))
    report.sourceIssues.push({ reason: "source-changed-during-export" });
  report.status =
    !report.sourceIssues.length &&
    report.results.every((x) => x.issues.length === 0)
      ? "automated-pass"
      : "automated-fail";
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server.close();
  await writeFile(
    path.join(out, "manifest.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  if (report.status !== "automated-pass") process.exitCode = 1;
  console.log(
    `Report: ${path.join(out, "manifest.json")} (${report.status}; visual review pending)`,
  );
}
