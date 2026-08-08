import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getPage, closeBrowser, getFmgUrl } from "./browser.js";

const OUTPUT_DIR = process.env.FMG_OUTPUT_DIR ?? path.resolve(process.cwd(), "fmg-output");

async function ensureOutputDir() {
  await fs.mkdir(OUTPUT_DIR, { recursive: true });
}

// ---------------------------------------------------------------------------
// Tool schemas
// ---------------------------------------------------------------------------

const NewMapArgs = z.object({
  seed: z.string().optional().describe("Numeric seed string. Omit for a random map."),
  template: z
    .string()
    .optional()
    .describe(
      "Heightmap template name as shown in FMG's Options > Heightmap dropdown (e.g. 'Continents', 'Archipelago', 'Pangea'). Omit to keep the current/default template."
    ),
});

const ScreenshotArgs = z.object({
  fileName: z.string().default("map.png").describe("Output file name, saved under the FMG output directory."),
  fullPage: z.boolean().default(false).describe("Capture the full page instead of just the map viewport."),
});

const ExportArgs = z.object({
  fileName: z.string().optional().describe("Output file name. Defaults to map.svg / map.json / map.geojson depending on format."),
});

const ClickArgs = z.object({
  selector: z.string().describe("CSS selector of the element to click, e.g. '#regenerateMap' or a button's id/class."),
});

const RunJsArgs = z.object({
  code: z
    .string()
    .describe(
      "JavaScript expression to evaluate in the page context. Runs inside FMG's window, so globals like `pack`, `grid`, `mapWidth`, `mapHeight`, `seed` etc. are in scope if the current FMG build exposes them. Return a JSON-serializable value."
    ),
});

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "open_map",
    description:
      "Launch (or reuse) a browser session pointed at Azgaar's Fantasy Map Generator and wait for it to finish loading its initial random map. Call this first.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "new_map",
    description:
      "Generate a new map. Optionally provide a seed for reproducibility and/or a heightmap template name. Uses FMG's UI (regenerate button / options panel) so it works regardless of the exact internal API of the current FMG build.",
    inputSchema: {
      type: "object",
      properties: {
        seed: { type: "string" },
        template: { type: "string" },
      },
    },
  },
  {
    name: "get_map_info",
    description:
      "Read summary stats from the currently generated map: seed, dimensions, and counts of cultures/states/burgs/religions if available on the page's global state.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "screenshot",
    description: "Take a PNG screenshot of the current map and save it to the output directory. Returns the saved file path.",
    inputSchema: {
      type: "object",
      properties: {
        fileName: { type: "string" },
        fullPage: { type: "boolean" },
      },
    },
  },
  {
    name: "export_svg",
    description:
      "Serialize the map's live SVG element and save it to a .svg file in the output directory. Returns the saved file path.",
    inputSchema: {
      type: "object",
      properties: { fileName: { type: "string" } },
    },
  },
  {
    name: "export_json",
    description:
      "Best-effort export of the map's underlying data (pack/grid, settings, notes) as JSON to the output directory. The exact shape depends on FMG's current internal data model. Returns the saved file path.",
    inputSchema: {
      type: "object",
      properties: { fileName: { type: "string" } },
    },
  },
  {
    name: "click",
    description:
      "Click an element in the FMG UI by CSS selector. Useful for opening panels, toggling layers, or triggering buttons not covered by a dedicated tool.",
    inputSchema: {
      type: "object",
      properties: { selector: { type: "string" } },
      required: ["selector"],
    },
  },
  {
    name: "inspect_globals",
    description:
      "List top-level window globals on the FMG page whose names look map-related (pack, grid, seed, map, options, etc). Useful for discovering the current build's API before writing run_js calls, since FMG's internals change between versions.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "run_js",
    description:
      "Advanced escape hatch: evaluate arbitrary JavaScript in the FMG page context and return the (JSON-serializable) result. Use this to call FMG's own functions directly (e.g. regeneration, save/export functions) when a dedicated tool doesn't cover what you need.",
    inputSchema: {
      type: "object",
      properties: { code: { type: "string" } },
      required: ["code"],
    },
  },
  {
    name: "close_browser",
    description: "Close the browser session.",
    inputSchema: { type: "object", properties: {} },
  },
] as const;

/**
 * Builds a fresh Server instance with all fmg-mcp tools wired up.
 * Called once for stdio mode, and once per client session in HTTP mode.
 */
export function createServer(): Server {
  const server = new Server(
    { name: "fmg-mcp", version: "0.1.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;

  try {
    switch (name) {
      case "open_map": {
        await getPage();
        return textResult(`FMG loaded at ${getFmgUrl()}`);
      }

      case "new_map": {
        const { seed, template } = NewMapArgs.parse(rawArgs ?? {});
        const page = await getPage();

        if (template) {
          // Open Options, switch to the Heightmap tab, and pick the template
          // if it's present as a selectable option. FMG's exact selectors
          // have varied across versions, so this is best-effort: it tries a
          // couple of common patterns and silently continues if none match,
          // leaving the current template in place.
          await page.click("#options", { timeout: 3000 }).catch(() => {});
          const templateOption = page.locator(`text="${template}"`).first();
          if (await templateOption.count()) {
            await templateOption.click().catch(() => {});
          }
        }

        if (seed) {
          const seedInput = page.locator("#optionsSeed, #seedInput, input[name='seed']").first();
          if (await seedInput.count()) {
            await seedInput.fill(seed).catch(() => {});
          }
        }

        // Trigger regeneration. #regenerateMap / #regenerate is the classic
        // FMG "generate random map" button id; fall back to the keyboard
        // shortcut FMG binds for the same action.
        const regenBtn = page.locator("#regenerateMap, #regenerate, #generateMap").first();
        if (await regenBtn.count()) {
          await regenBtn.click();
        } else {
          await page.keyboard.press("Shift+G").catch(() => {});
        }

        await page.waitForTimeout(2500);
        return textResult(
          `Requested a new map${seed ? ` (seed: ${seed})` : ""}${template ? ` (template: ${template})` : ""}.`
        );
      }

      case "get_map_info": {
        const page = await getPage();
        const info = await page.evaluate(() => {
          const w = window as any;
          const safeLen = (arr: any) => (Array.isArray(arr) ? arr.length : undefined);
          return {
            seed: w.seed ?? w.mapHistory?.at?.(-1)?.seed,
            mapWidth: w.mapWidth ?? w.graphWidth,
            mapHeight: w.mapHeight ?? w.graphHeight,
            cultures: safeLen(w.pack?.cultures),
            states: safeLen(w.pack?.states),
            burgs: safeLen(w.pack?.burgs),
            religions: safeLen(w.pack?.religions),
            provinces: safeLen(w.pack?.provinces),
          };
        });
        return textResult(JSON.stringify(info, null, 2));
      }

      case "screenshot": {
        const { fileName, fullPage } = ScreenshotArgs.parse(rawArgs ?? {});
        await ensureOutputDir();
        const page = await getPage();
        const filePath = path.join(OUTPUT_DIR, fileName);

        if (fullPage) {
          await page.screenshot({ path: filePath, fullPage: true });
        } else {
          const mapEl = page.locator("#map, svg#map, #mapContainer").first();
          if (await mapEl.count()) {
            await mapEl.screenshot({ path: filePath });
          } else {
            await page.screenshot({ path: filePath });
          }
        }
        return textResult(`Saved screenshot to ${filePath}`);
      }

      case "export_svg": {
        const { fileName } = ExportArgs.parse(rawArgs ?? {});
        await ensureOutputDir();
        const page = await getPage();
        const svgMarkup = await page.evaluate(() => {
          const el = document.querySelector("#map") as SVGElement | null;
          return el ? el.outerHTML : null;
        });
        if (!svgMarkup) {
          return textResult("Could not find the map's SVG element (#map) on the page.", true);
        }
        const filePath = path.join(OUTPUT_DIR, fileName ?? "map.svg");
        await fs.writeFile(filePath, svgMarkup, "utf-8");
        return textResult(`Saved SVG to ${filePath}`);
      }

      case "export_json": {
        const { fileName } = ExportArgs.parse(rawArgs ?? {});
        await ensureOutputDir();
        const page = await getPage();
        const data = await page.evaluate(() => {
          const w = window as any;
          const strip = (obj: any) => {
            try {
              return JSON.parse(JSON.stringify(obj));
            } catch {
              return undefined;
            }
          };
          return {
            seed: w.seed,
            mapWidth: w.mapWidth ?? w.graphWidth,
            mapHeight: w.mapHeight ?? w.graphHeight,
            pack: strip(w.pack),
            notes: strip(w.notes),
          };
        });
        const filePath = path.join(OUTPUT_DIR, fileName ?? "map.json");
        await fs.writeFile(filePath, JSON.stringify(data, null, 2), "utf-8");
        return textResult(`Saved JSON to ${filePath}`);
      }

      case "click": {
        const { selector } = ClickArgs.parse(rawArgs ?? {});
        const page = await getPage();
        await page.click(selector, { timeout: 5000 });
        return textResult(`Clicked ${selector}`);
      }

      case "inspect_globals": {
        const page = await getPage();
        const globals = await page.evaluate(() => {
          const w = window as any;
          const pattern = /^(pack|grid|seed|map|options|notes|graph)/i;
          return Object.keys(w).filter((k) => pattern.test(k));
        });
        return textResult(JSON.stringify(globals, null, 2));
      }

      case "run_js": {
        const { code } = RunJsArgs.parse(rawArgs ?? {});
        const page = await getPage();
        const result = await page.evaluate((expr) => {
          // eslint-disable-next-line no-eval
          return eval(expr);
        }, code);
        return textResult(JSON.stringify(result, null, 2) ?? "undefined");
      }

      case "close_browser": {
        await closeBrowser();
        return textResult("Browser closed.");
      }

      default:
        return textResult(`Unknown tool: ${name}`, true);
    }
    } catch (err: any) {
      return textResult(`Error running ${name}: ${err?.message ?? String(err)}`, true);
    }
  });

  return server;
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError };
}
