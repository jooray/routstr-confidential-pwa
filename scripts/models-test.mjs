// Model picker against the configured node: the default model, filtering,
// keyboard use, a choice kept over a reload, same-named models told apart, and
// the list's place on a phone. Nothing is sent.
//   node scripts/models-test.mjs      (build first; SHOT=path saves a screenshot)
import { chromium } from "playwright";
import { PREFIX, serveDist } from "./serve-dist.mjs";

const server = await serveDist(4175);
const browser = await chromium.launch();
let failed = 0;
const check = (n, c, x = "") => {
  console.log(`${c ? "ok  " : "FAIL"} ${n} ${c ? "" : x}`);
  if (!c) failed++;
};
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  const ready = () => page.waitForFunction(() => (document.querySelector("#model")?.value ?? "").length > 0, null, { timeout: 30000 });
  const list = () => page.$$eval("#model-list [role=option]", (l) => l.map((x) => x.textContent));
  await page.goto(`http://127.0.0.1:4175${PREFIX}?prewarm=0`);
  await ready();
  const initial = await page.inputValue("#model");

  await page.click("#model");
  const all = await list();
  check(`the list opens with every model (${all.length}), the selected one marked`, all.length > 1 && (await page.textContent("#model-list .current span")) === initial);
  const noRates = all.filter((m) => !/sat in · .* sat out per 1M tokens/.test(m));
  check("each model shows its rates", noRates.length === 0, JSON.stringify(noRates));
  check("same-named models are told apart", new Set(all).size === all.length);
  const box = await page.$eval("#model-list", (l) => l.getBoundingClientRect().toJSON());
  check("the list fits the phone's screen", box.left >= 0 && box.right <= 390 && box.bottom <= 800, JSON.stringify(box));

  await page.keyboard.type("flash");
  const flash = await list();
  check(`"flash" filters (${flash.length})`, flash.length > 0 && flash.length < all.length, JSON.stringify(flash));
  await page.fill("#model", "zzz-none");
  check("no match says so", (await list()).length === 0 && /No matching model/.test((await page.textContent("#model-list")) ?? ""));
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await page.keyboard.press("Escape");
  check("Escape keeps the selection", (await page.inputValue("#model")) === initial);

  await page.click("#model");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  const next = await page.inputValue("#model");
  check("the arrow keys and Enter pick the next model", next !== "" && next !== initial, next);
  await page.reload();
  await ready();
  check("the choice survives a reload", (await page.inputValue("#model")) === next, await page.inputValue("#model"));
  check("no horizontal overflow at 390px", !(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)));
} catch (e) {
  check("the test ran to its end", false, String(e));
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
