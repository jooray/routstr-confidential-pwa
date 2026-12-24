// Layout and interaction, in a real browser: the chat fills its column, only
// the current mode is on screen, the view follows an answer until the reader
// scrolls up, a failed message can be edited and sent again, an answer does not
// wipe what is typed in the wallet, and on a phone the side panel is a sheet
// (focus, Escape, inert chat) and Enter writes a new line. The offer comes from
// the configured node; the key, balance and answers are made up here, and
// nothing else leaves the machine.
//   node scripts/ux-test.mjs      (build first: VITE_TEST_HOOKS=1 npm run build)
import { chromium } from "playwright";
import { PREFIX, serveDist } from "./serve-dist.mjs";

const PORT = 4181;
const NODE = "https://routstr.cypherpunk.today";
const server = await serveDist(PORT);
const browser = await chromium.launch();
let failed = 0;
const check = (n, c, x = "") => {
  console.log(`${c ? "ok  " : "FAIL"} ${n} ${c ? "" : x}`);
  if (!c) failed++;
};

async function open(opts, key = true) {
  const ctx = await browser.newContext({ serviceWorkers: "block", ...opts });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => check("no page error", false, e.message));
  await page.routeWebSocket(/.*/, (ws) => ws.close());
  // Only this server, the signed offer and the model list are real.
  await page.route(/^https:/, (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin === NODE && (pathname === "/v1/confidential/offer" || pathname === "/v1/models")) return route.fallback();
    if (pathname === "/v1/balance/info") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ balance: 300_000, reserved: 0 }) });
    return route.abort();
  });
  await page.addInitScript(
    ({ node, key }) => {
      if (key) localStorage.setItem("rc:credentials", JSON.stringify({ [node]: "sk-test" }));
    },
    { node: NODE, key },
  );
  await page.goto(`http://127.0.0.1:${PORT}${PREFIX}?prewarm=0`);
  await page.waitForFunction(() => document.querySelector("#offer-pill")?.textContent === "offer verified", null, { timeout: 30_000 });
  return page;
}

/** The next answers: `lines` lines, one every `ms`; or a failure. */
const answers = (page, o) =>
  page.evaluate((o) => {
    window.__rc.client().chat.completions.create = async (body) => {
      window.sentMessages = body.messages;
      if (o.fail) throw Object.assign(new Error("made up"), { code: "timeout" });
      const result = {
        framing: "2", n: 1, sid: "abcdef0123456789", connection: "new", model: body.model, http: { status: 200, headers: {} },
        receipt: {}, receiptJson: "{}", receiptSig: "00", receiptSigOk: true, attestationSigOk: true, usageMatch: true, costWithinOffer: true,
        costMsats: 100, deposit: { msat: 0 }, bytes: { sent: 1, recv: 1 }, timings: { spans: [] }, ttftMs: 100, totalMs: 200,
      };
      return {
        verification: Promise.resolve(result),
        async *[Symbol.asyncIterator]() {
          for (let i = 0; i < o.lines; i++) {
            yield { choices: [{ delta: { content: `Line ${i}\n\n` } }] };
            await new Promise((r) => setTimeout(r, o.ms));
          }
        },
      };
    };
  }, o);
const gap = (page) => page.$eval("#messages", (m) => Math.round(m.scrollHeight - m.scrollTop - m.clientHeight));
const idle = (page) => page.waitForFunction(() => !document.querySelector("#send").disabled, null, { timeout: 30_000 });
const send = async (page, text) => {
  await page.fill("#prompt", text);
  await page.click("#send");
};

try {
  const page = await open({ viewport: { width: 1280, height: 800 } });
  const space = await page.evaluate(() => {
    const box = (s) => document.querySelector(s).getBoundingClientRect();
    return Math.round(box(".composer").top - box("#messages").bottom);
  });
  check("the conversation fills the space down to the message box", space === 0, `${space}px left`);
  await page.click("#mode-image");
  check("image mode: the chat is off the screen", !(await page.isVisible("#messages")) && (await page.isVisible("#gallery")));
  await page.click("#mode-chat");
  check("chat mode: the gallery is off the screen", (await page.isVisible("#messages")) && !(await page.isVisible("#gallery")));

  check("the price line says when the balance is short", /needs .* available, you have 300 sat/.test((await page.textContent("#estimate")) ?? ""), await page.textContent("#estimate"));
  await page.fill("#ln-amount", "1");
  check("the wallet says before paying that the amount is too small for the model", /needs .* available to start/.test((await page.textContent("#fund-hint")) ?? ""), await page.textContent("#fund-hint"));

  // An answer arrives while a token is being typed.
  await answers(page, { lines: 60, ms: 25 });
  await page.click("summary:has-text('Pay with Cashu')");
  await send(page, "a long answer, please");
  await page.fill("#cashu", "cashuBhalf-typed");
  await page.waitForFunction(() => /Line 25/.test(document.querySelector("#messages")?.textContent ?? ""));
  check("the view follows the growing answer", (await gap(page)) < 60, String(await gap(page)));
  await page.hover("#messages");
  await page.mouse.wheel(0, -400);
  await page.waitForTimeout(400);
  const held = await page.$eval("#messages", (m) => m.scrollTop);
  await page.waitForTimeout(400);
  check("scrolling up stops the following", Math.abs((await page.$eval("#messages", (m) => m.scrollTop)) - held) < 2 && (await gap(page)) > 200);
  await page.click("#to-latest");
  await idle(page);
  await page.waitForTimeout(200);
  check("'Latest' follows again, to the end of the settled answer", (await gap(page)) < 2, String(await gap(page)));
  check("the token being typed is still there after the answer", (await page.inputValue("#cashu")) === "cashuBhalf-typed" && (await page.isVisible("#cashu")));
  const values = await page.$$eval("#verification-body .kv dd", (l) => Math.min(...l.map((d) => d.getBoundingClientRect().width)));
  check("verification values have room to be read", values > 120, `${values}px`);

  // Stop: the rest is hidden, the request runs to its end, the next message waits for it.
  const last = (p) => p.$$eval(".msg.assistant", (l) => l.at(-1).textContent);
  await answers(page, { lines: 40, ms: 50 });
  await send(page, "stop this one");
  await page.waitForSelector("#stop:not([hidden])");
  check("Stop takes the place of Send while an answer runs", await page.isHidden("#send"));
  await page.waitForFunction(() => /Line 5/.test([...document.querySelectorAll(".msg.assistant")].at(-1).textContent));
  await page.click("#stop");
  const cut = await last(page);
  check("Stop says that the answer is still charged", /all of it is charged/.test(cut), cut);
  check("after Stop the message box is ready", (await page.isVisible("#send")) && (await page.isEnabled("#send")) && (await page.isHidden("#stop")) && (await page.evaluate(() => document.activeElement?.id === "prompt")));
  await page.waitForTimeout(300);
  check("the answer does not grow after Stop", (await last(page)) === cut);
  await page.evaluate(() => document.querySelector("#refund-btn").click());
  check("no withdrawal while the stopped answer still runs", /still finishing/.test((await page.textContent("#toast")) ?? ""), await page.textContent("#toast"));
  await page.evaluate(() => (window.sentMessages = undefined));
  await send(page, "after the stop");
  await page.waitForTimeout(200);
  check("the next message waits for the stopped answer", (await page.evaluate(() => window.sentMessages === undefined)) && /Waiting for the model to finish/.test(await last(page)), await last(page));
  await page.waitForFunction(() => window.sentMessages);
  const kept = await page.evaluate(() => window.sentMessages.slice(-3).map((m) => m.content));
  check("the history holds what was shown", kept[0] === "stop this one" && /Line 5/.test(kept[1]) && !/Line 39/.test(kept[1]) && kept[2] === "after the stop", JSON.stringify(kept));
  await idle(page);
  await page.click("button:has-text('show the rest')");
  await page.waitForTimeout(100);
  check("'show the rest' brings the whole answer", /Line 39/.test(await page.$$eval(".msg.assistant", (l) => l.at(-2).textContent)));
  check("Stop is gone when the answer is done", (await page.isHidden("#stop")) && (await page.isVisible("#send")));

  // A failure: the message can be taken back, and is not sent twice as history.
  await answers(page, { fail: true });
  await send(page, "this one fails");
  await page.waitForSelector(".msg.error");
  await page.click(".msg.error button:has-text('edit and resend')");
  check("edit and resend: the text is back in the box, the failed pair gone", (await page.inputValue("#prompt")) === "this one fails" && (await page.$$(".msg")).length === 6);
  await answers(page, { lines: 1, ms: 1 });
  await page.click("#send");
  await idle(page);
  const said = await page.evaluate(() => window.sentMessages.filter((m) => m.role === "user").map((m) => m.content));
  check("the message is in the request once", said.filter((t) => t === "this one fails").length === 1, JSON.stringify(said));
  await page.context().close();

  // A phone, without a key.
  const phone = await open({ viewport: { width: 375, height: 700 }, hasTouch: true, isMobile: true }, false);
  check("phone: the message box is on the first screen", await phone.$eval(".composer", (c) => c.getBoundingClientRect().bottom <= innerHeight));
  check("phone: the panel is closed", !(await phone.isVisible("#panel")));
  await phone.fill("#prompt", "first line");
  await phone.press("#prompt", "Enter");
  check("phone: Enter writes a new line", (await phone.inputValue("#prompt")) === "first line\n");
  await phone.click("#send");
  check(
    "phone: sending without funds opens the wallet at the amount, the message kept",
    (await phone.isVisible("#panel")) && (await phone.evaluate(() => document.activeElement?.id === "ln-amount" && document.querySelector(".chat").inert)) && /first line/.test(await phone.inputValue("#prompt")),
  );
  await phone.keyboard.press("Escape");
  check("phone: Escape closes the panel and gives the focus back", !(await phone.isVisible("#panel")) && (await phone.evaluate(() => document.activeElement?.id === "send" && !document.querySelector(".chat").inert)));
  const small = await phone.$$eval("button, input, select, textarea", (l) =>
    l.filter((e) => e.checkVisibility({ visibilityProperty: true }) && !e.closest("p") && e.type !== "checkbox" && e.getBoundingClientRect().height < 36).map((e) => e.id || e.textContent),
  );
  check("phone: controls are at least 36px high", small.length === 0, JSON.stringify(small));
  const unnamed = await phone.$$eval("button, input:not([hidden]), select, textarea", (l) =>
    l.filter((e) => !(e.getAttribute("aria-label") || e.labels?.length || e.textContent?.trim())).map((e) => e.id || e.outerHTML.slice(0, 80)),
  );
  check("every control has a name for screen readers", unnamed.length === 0, JSON.stringify(unnamed));
  for (const width of [320, 375, 768, 1024]) {
    await phone.setViewportSize({ width, height: 700 });
    const over = await phone.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    const cut = await phone.$$eval("header *, .toolbar *, .composer *", (l) => l.filter((e) => e.checkVisibility() && !e.matches(".label, .sr-only") && e.getBoundingClientRect().right > innerWidth + 1).length);
    check(`${width}px: nothing runs off the screen`, over <= 0 && cut === 0, `${over} ${cut}`);
  }
} catch (e) {
  check("the test ran to its end", false, String(e));
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
