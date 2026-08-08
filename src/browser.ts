import { chromium, type Browser, type Page } from "playwright";

const FMG_URL = process.env.FMG_URL ?? "https://azgaar.github.io/Fantasy-Map-Generator/";
const HEADLESS = process.env.FMG_HEADLESS !== "false"; // default true

let browser: Browser | null = null;
let page: Page | null = null;

/**
 * Returns a live page pointed at FMG, launching the browser and
 * navigating there on first use. The same page is reused across tool
 * calls so generated map state persists between calls (FMG keeps all
 * its state client-side in memory).
 */
export async function getPage(): Promise<Page> {
  if (page && !page.isClosed()) return page;

  if (!browser) {
    browser = await chromium.launch({ headless: HEADLESS });
  }

  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  page = await context.newPage();
  await page.goto(FMG_URL, { waitUntil: "networkidle", timeout: 60_000 });

  // FMG does a fair bit of async setup (loading fonts, generating the
  // initial random map) after networkidle fires, so give it a moment
  // and wait for the SVG map container to exist.
  await page.waitForSelector("#map", { timeout: 60_000 }).catch(() => {});
  await page.waitForTimeout(1500);

  return page;
}

export async function closeBrowser(): Promise<void> {
  if (browser) {
    await browser.close();
    browser = null;
    page = null;
  }
}

export function getFmgUrl(): string {
  return FMG_URL;
}
