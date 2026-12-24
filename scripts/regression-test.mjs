// Money, keys and messages are not lost, in a real browser against fake nodes:
// a running answer is not cut off, keys of two tabs and replaced keys stay,
// withdrawn tokens and Lightning invoices survive, a message that got no
// answer is not sent again, the higher price of a long prompt is said, and the app recovers from an unreachable node and
// from wrong settings. Nothing leaves the machine.
//   node scripts/regression-test.mjs [name...]   (build first: VITE_TEST_HOOKS=1 npm run build)
import { chromium } from "playwright";
import { PREFIX, serveDist } from "./serve-dist.mjs";

async function noble() {
  try {
    return [await import("@noble/curves/secp256k1"), await import("@noble/hashes/sha2")];
  } catch {
    const base = new URL("../node_modules/@routstr/confidential-web/node_modules/@noble/", import.meta.url).href;
    return [await import(`${base}curves/secp256k1.js`), await import(`${base}hashes/sha2.js`)];
  }
}
const [{ schnorr }, { sha256 }] = await noble();

const NODE_A = "https://fake-node.test";
const NODE_B = "https://other-node.test";
const KEY_A = `sk-${"a".repeat(60)}`;
const KEY_B = `sk-${"b".repeat(60)}`;
const sk = new Uint8Array(32).fill(9);
const pubkey = Buffer.from(schnorr.getPublicKey(sk)).toString("hex");
const head = (path) =>
  `POST /api/v1/${path} HTTP/1.1\r\nHost: api.venice.ai\r\nAuthorization: Bearer {KEY:63}\r\nContent-Type: application/json\r\nAccept-Encoding: identity\r\nConnection: close\r\nContent-Length: {LEN}\r\n\r\n`;
const body = {
  v: 3,
  twopc: "split-public-3",
  http: ["2", "1.1"],
  h2: { probe_path: "/api/v1/models", idle_secs: 300, max_requests: 100, max_lifetime_s: 3600, kinds: ["chat"] },
  connection_deposit_msat: 2000,
  idle_timeout_s: 120,
  upstream_host: "api.venice.ai",
  notary_pubkey: pubkey,
  max_tokens_cap: 32768,
  key_length: 63,
  head_template: head("chat/completions"),
  suffix_keys: ["model", "max_tokens", "stream", "stream_options"],
  chat: { cap_keys: ["max_tokens"], fixed_pins: [["stream", true], ["stream_options", { include_usage: true }]] },
  price_list: { "deepseek-v4-flash-0731": { in: 160, cached_in: 34, out: 320 } },
  abandon_fee_msat: 2000,
  mints: ["https://mint.test"],
  capabilities: ["chat"],
};
const signOffer = (body) => {
  const payload = JSON.stringify(body);
  const sig = Buffer.from(schnorr.sign(sha256(new TextEncoder().encode(payload)), sk)).toString("hex");
  return { ...body, sig, sig_payload: payload };
};
const offer = signOffer(body);

const PORT = 4182;
const server = await serveDist(PORT);
const browser = await chromium.launch();
const only = process.argv.slice(2);
let failed = 0;
const check = (n, c, x = "") => {
  console.log(`${c ? "ok  " : "FAIL"} ${n} ${c ? "" : typeof x === "string" ? x : JSON.stringify(x)}`);
  if (!c) failed++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A page with its fake nodes. `s` holds what the nodes answer and what they were asked. */
async function open({ remember = true, key = KEY_A, context, load = true, ready = true, before } = {}) {
  const ctx = context ?? (await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } }));
  if (!context) {
    await ctx.addInitScript(
      ({ node, pubkey, key, remember }) => {
        if (localStorage.getItem("seeded")) return;
        localStorage.setItem("seeded", "1");
        localStorage.setItem("rc:settings", JSON.stringify({ node, pubkey, trustedHost: "api.venice.ai" }));
        if (key) localStorage.setItem("rc:credentials", JSON.stringify({ [node]: key }));
        localStorage.setItem("rc:remember", JSON.stringify(remember));
        localStorage.setItem("rc:prewarm", "false");
      },
      { node: NODE_A, pubkey, key, remember },
    );
  }
  const page = await ctx.newPage();
  const s = {
    page, ctx, dialogs: [], dialogMessages: [], errors: [], auth: [], polls: 0, refunds: 0, invoiceNo: 0,
    status: {}, invoiceTtl: 600, offerFails: false, offerDelay: {}, version: undefined, cashuKey: undefined, balance: 5_000_000, statusFails: false,
  };
  page.on("dialog", (d) => {
    s.dialogs.push(d.type());
    s.dialogMessages.push(d.message());
    void d.accept();
  });
  page.on("pageerror", (e) => s.errors.push(e.message));
  await page.routeWebSocket(/.*/, (ws) => ws.close());
  await page.route(/^https:/, async (route) => {
    const req = route.request();
    const { origin, pathname: p } = new URL(req.url());
    const json = (v, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(v) });
    if (origin !== NODE_A && origin !== NODE_B) return route.abort();
    if (p === "/v1/confidential/offer") {
      const fails = s.offerFails;
      if (s.offerDelay[origin]) await wait(s.offerDelay[origin]);
      return fails ? route.abort() : json(s.offer ?? offer);
    }
    if (p === "/v1/models") return json({ data: [{ id: "deepseek-v4-flash-0731", name: "DeepSeek V4 Flash", context_length: 4_000_000 }] });
    if (p === "/v1/balance/info") {
      s.auth.push(req.headers()["authorization"]);
      return json({ api_key: "x", balance: s.balance, reserved: 0 });
    }
    if (p === "/v1/balance/create") return json({ api_key: s.cashuKey, balance: 5_000_000 });
    if (p === "/v1/balance/refund") return json({ token: `cashuBtoken${++s.refunds}` });
    if (p === "/lightning/invoice") {
      const sats = JSON.parse(req.postData()).amount_sats;
      const no = ++s.invoiceNo;
      return json({ invoice_id: `inv${no}`, bolt11: `lnbc${sats * 10}n1pvjluez${"qpzry9x8gf2t"[no]}test`, amount_sats: sats, expires_at: Math.floor(Date.now() / 1000) + s.invoiceTtl, payment_hash: "00" });
    }
    const m = p.match(/^\/lightning\/invoice\/([^/]+)\/status$/);
    if (m) {
      s.polls++;
      return s.statusFails ? route.abort() : json(s.status[m[1]] ?? { status: "pending", amount_sats: 10 });
    }
    return json({ error: p }, 404);
  });
  await page.route("**/version.json*", (route) =>
    s.version ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ version: s.version }) }) : route.continue(),
  );
  s.ready = () => page.waitForFunction(() => document.querySelector("#offer-pill")?.textContent === "offer verified", null, { timeout: 30_000 });
  s.pill = () => page.textContent("#offer-pill");
  s.unfold = () => page.evaluate(() => document.querySelectorAll("#side details").forEach((d) => (d.open = true)));
  s.storage = (k) => page.evaluate((k) => localStorage.getItem(k) ?? "", k);
  s.visible = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  s.reload = async () => {
    await page.reload();
    await s.ready();
    await wait(700);
  };
  s.close = async () => {
    s.dialogs.length = 0;
    await page.close({ runBeforeUnload: true });
    await wait(1000);
    return [...s.dialogs];
  };
  s.invoice = async () => {
    const n = await page.locator("#invoice .invoice").count();
    await page.fill("#ln-amount", "10");
    await page.click("button:has-text('Lightning')");
    await page.waitForFunction((n) => document.querySelectorAll("#invoice .invoice").length > n, n, { timeout: 10_000 });
  };
  /** The next chat requests: recorded in window.sent; "fail" throws, "hang" never answers. */
  s.chat = (how) =>
    page.evaluate((how) => {
      window.sent ??= [];
      window.__rc.client().chat.completions.create = (r) => {
        window.sent.push(r.messages);
        return how === "hang" ? new Promise(() => {}) : Promise.reject(new Error("made up"));
      };
    }, how);
  s.send = async (text) => {
    await page.fill("#prompt", text);
    await page.click("#send");
    await wait(300);
  };
  if (before) await before(s);
  if (load) {
    await page.goto(`http://127.0.0.1:${PORT}${PREFIX}`);
    if (ready) await s.ready();
    await wait(500);
  }
  return s;
}
const count = (s, sel) => s.page.locator(sel).count();
const text = async (s, sel) => (await s.page.locator(sel).allTextContents()).join(" ");

const tests = {
  async running() {
    const s = await open();
    await s.chat("hang");
    await s.page.evaluate(() => {
      const c = window.__rc.client();
      window.calls = [];
      for (const k of ["setHttp", "setCredential", "close"]) c[k] = () => window.calls.push(k);
    });
    await s.send("a question");
    await s.unfold();
    const http = await s.page.inputValue("#set-http");
    await s.page.selectOption("#set-http", http === "1.1" ? "2" : "1.1");
    check("running answer: the HTTP setting does not change", (await s.page.inputValue("#set-http")) === http);
    await s.page.fill("#paste-key", KEY_B);
    await s.page.click("button:has-text('Use key')");
    await s.page.click("button:text-is('Apply')");
    await s.page.click("button:text-is('Defaults')");
    const calls = await s.page.evaluate(() => window.calls);
    check("running answer: no setting or key change reaches the client", calls.length === 0, calls);
    check("running answer: closing the tab asks first", (await s.close()).includes("beforeunload"));
  },
  async refunds() {
    const s = await open();
    const tokens = () => s.page.$$eval("#refund-token textarea", (l) => l.map((t) => t.value).sort());
    for (let i = 1; i <= 2; i++) {
      await s.unfold();
      await s.page.click("#refund-btn");
      await s.page.waitForFunction((n) => [...document.querySelectorAll("#refund-token textarea")].some((t) => t.value === `cashuBtoken${n}`), i, { timeout: 15_000 });
    }
    check("two withdrawals: both tokens are shown", (await tokens()).join() === "cashuBtoken1,cashuBtoken2", await tokens());
    await s.reload();
    check("two withdrawals: both tokens are there after a reload", (await tokens()).join() === "cashuBtoken1,cashuBtoken2", await tokens());
    if (!(await count(s, "#refund-token textarea"))) return;
    await s.page.locator("#refund-token button:has-text('saved')").first().click();
    await s.reload();
    check("a token confirmed as saved is gone, the other stays", (await tokens()).length === 1, await tokens());
  },
  async expiredInvoice() {
    const s = await open({ key: null });
    s.invoiceTtl = 2;
    await s.invoice();
    await wait(4500); // past the expiry by this device's clock
    s.status.inv1 = { status: "paid", api_key: KEY_B, amount_sats: 10 };
    await s.visible();
    await wait(1000);
    check("an invoice paid while the tab slept: its key arrives after the expiry", (await s.storage("rc:credentials")).includes(KEY_B), await text(s, "#toast, .toast"));
    check("its invoice is done", (await s.storage("rc:invoices")) === "", await s.storage("rc:invoices"));
  },
  async nodeExpiresInvoice() {
    const s = await open({ key: null });
    await s.invoice();
    s.statusFails = true;
    await wait(3500);
    check("an unanswered status call keeps the invoice", (await count(s, "#invoice .invoice")) === 1);
    s.statusFails = false;
    s.status.inv1 = { status: "expired", amount_sats: 10 };
    await wait(3500);
    check("the node's \"expired\" ends it", (await count(s, "#invoice .invoice")) === 0 && (await s.storage("rc:invoices")) === "");
  },
  async closedTabInvoice() {
    const a = await open({ key: null });
    await a.invoice();
    const dialogs = await a.close();
    check("a stored invoice: closing the tab asks nothing", dialogs.length === 0, dialogs);
    const b = await open({ context: a.ctx, before: (s) => void (s.status.inv1 = { status: "paid", api_key: KEY_B, amount_sats: 10 }) });
    await wait(500);
    check("a new tab collects the invoice of a closed one", (await b.storage("rc:credentials")).includes(KEY_B), await b.storage("rc:credentials"));
  },
  async paidNotRemembered() {
    const s = await open({ key: null, remember: false });
    await s.invoice();
    s.status.inv1 = { status: "paid", api_key: KEY_B, amount_sats: 10 };
    await s.page.waitForFunction(() => /Your key/.test(document.querySelector("#side").textContent), null, { timeout: 10_000 });
    const all = () => s.page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
    check("not remembered: the paid key is in no storage", !(await all()).includes(KEY_B));
    await s.reload();
    check("not remembered: the paid key is back after a reload", s.auth.at(-1) === `Bearer ${KEY_B}`, s.auth.at(-1));
    const saved = s.page.locator("button:text-is('I saved the key')");
    if (!(await saved.count())) return check("not remembered: the invoice can be let go", false);
    await saved.click();
    check("not remembered: saved, the invoice is gone from storage", (await s.storage("rc:invoices")) === "", await s.storage("rc:invoices"));
  },
  async cancelInvoice() {
    const s = await open({ key: null });
    await s.invoice();
    const cancel = s.page.locator("#invoice button:text-is('Cancel')");
    if (!(await cancel.count())) return check("an unpaid invoice can be cancelled", false);
    await cancel.click();
    await wait(500);
    check("an unpaid invoice can be cancelled, after a question", (await count(s, "#invoice .invoice")) === 0 && s.dialogs.includes("confirm"), s.dialogs);
    await s.invoice();
    s.status.inv2 = { status: "paid", api_key: KEY_B, amount_sats: 10 };
    s.dialogs.length = 0;
    await cancel.click();
    await wait(500);
    check("cancelling a paid one takes its key instead", (await s.storage("rc:credentials")).includes(KEY_B) && s.dialogs.length === 0);
  },
  async lightningLink() {
    const s = await open();
    await s.invoice();
    await s.page.evaluate(() => sessionStorage.setItem("x", "1"));
    s.dialogs.length = 0;
    await s.page.click("text=Open in wallet");
    await wait(1200);
    check("\"Open in wallet\" asks nothing", s.dialogs.length === 0, s.dialogs);
  },
  async twoTabs() {
    const a = await open({ key: null });
    const b = await open({ context: a.ctx });
    await b.page.route("**/v1/balance/create", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ api_key: KEY_B, balance: 5_000_000 }) }));
    // Tab A stores its key without tab B hearing of it: the worst order.
    await b.page.evaluate(() => window.addEventListener("storage", (e) => e.stopImmediatePropagation(), true));
    a.cashuKey = KEY_A;
    for (const s of [a, b]) {
      await s.unfold();
      await s.page.fill("#cashu", "cashuBabc");
      await s.page.click("button:text-is('Create key'), button:text-is('Top up')");
      await wait(1000);
    }
    const stored = (await a.storage("rc:credentials")) + (await a.storage("rc:key-offers"));
    check("two tabs: the first tab's key is still stored", stored.includes(KEY_A), stored.slice(0, 90));
    await a.reload();
    check("two tabs: the first tab still uses its key after a reload", a.auth.at(-1) === `Bearer ${KEY_A}`);
  },
  async twoTabsTwoKeys() {
    const a = await open();
    const b = await open({ context: a.ctx });
    for (const [s, k] of [[a, KEY_B], [b, `sk-${"c".repeat(60)}`]]) {
      await s.unfold();
      await s.page.fill("#paste-key", k);
      await s.page.click("button:has-text('Use key')");
      await wait(500);
    }
    const stored = (await a.storage("rc:credentials")) + (await a.storage("rc:key-offers"));
    check("two tabs, three keys: all are stored", [KEY_A, KEY_B, `sk-${"c".repeat(60)}`].every((k) => stored.includes(k)), stored);
  },
  async pasteKey() {
    const s = await open();
    await s.unfold();
    await s.page.fill("#paste-key", KEY_B);
    await s.page.click("button:has-text('Use key')");
    await wait(700);
    check("another key: it is used", s.auth.at(-1) === `Bearer ${KEY_B}`);
    await s.reload();
    check("another key: the one before is still listed after a reload", (await count(s, "#key-offers .warnbox")) === 1);
    const back = s.page.locator("button:text-is('Use this key')");
    if (!(await back.count())) return check("another key: the one before can be used again", false);
    await back.click();
    await wait(700);
    check("another key: the one before can be used again, the other is listed", s.auth.at(-1) === `Bearer ${KEY_A}` && (await s.storage("rc:key-offers")).includes(KEY_B));
    await s.page.click("#key-offers button:text-is('Forget it')");
    check("another key: forgotten when the user says so", (await count(s, "#key-offers .warnbox")) === 0 && !(await s.storage("rc:key-offers")).includes(KEY_B));
  },
  async forgetOnDevice() {
    const s = await open();
    await s.unfold();
    await s.page.uncheck("text=Remember on this device");
    const kept = await s.page.evaluate(() => JSON.stringify({ ...localStorage }));
    check("\"Remember\" off: no key in local storage", !kept.includes("sk-aaa"));
    check("\"Remember\" off: closing the tab asks first", (await s.close()).includes("beforeunload"));
  },
  async storageFull() {
    const s = await open({ key: null });
    await s.page.evaluate(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (this === localStorage) throw new DOMException("full", "QuotaExceededError");
        return set.call(this, k, v);
      };
    });
    await s.unfold();
    await s.page.fill("#paste-key", KEY_B);
    await s.page.click("button:has-text('Use key')");
    await wait(500);
    check("a key the browser did not store: closing the tab asks first", (await s.close()).includes("beforeunload"));
  },
  async draft() {
    const s = await open();
    await s.page.fill("#prompt", "my long unsent draft");
    s.version = "9.9.9";
    const loaded = s.page.waitForEvent("load", { timeout: 15_000 });
    await s.visible();
    await loaded;
    await s.ready();
    check("an update reload keeps the unsent message", (await s.page.inputValue("#prompt")) === "my long unsent draft");
  },
  async unanswered() {
    const s = await open();
    await s.chat("fail");
    await s.send("first");
    await s.page.fill("#prompt", "");
    await s.send("second");
    const sent = await s.page.evaluate(() => window.sent.at(-1).filter((m) => m.role === "user").map((m) => m.content));
    check("a question that got no answer is not sent again", JSON.stringify(sent) === '["second"]', sent);
    await s.page.fill("#prompt", "");
    s.version = "9.9.9";
    const loaded = s.page.waitForEvent("load", { timeout: 15_000 });
    await s.visible();
    await loaded;
    await s.ready();
    check("its text is back in the box after an update reload", (await s.page.inputValue("#prompt")) === "second", await s.page.inputValue("#prompt"));
  },
  async unreachable() {
    const s = await open({ ready: false, before: (s) => void (s.offerFails = true) });
    await wait(1500);
    const down = await s.pill();
    s.offerFails = false;
    await s.page.evaluate(() => window.dispatchEvent(new Event("online")));
    await s.ready().catch(() => {});
    check("started offline: it recovers when the network returns", down !== "offer verified" && (await s.pill()) === "offer verified", [down, await s.pill()]);
  },
  async settings() {
    const s = await open();
    for (const [name, field, value] of [["an empty node URL", "#set-node", ""], ["a node URL without TLS", "#set-node", "http://plain-node.test"], ["an empty provider host", "#set-host", ""]]) {
      await s.unfold();
      await s.page.fill(field, value);
      await s.page.click("button:text-is('Apply')");
      await wait(500);
      const saved = JSON.parse(await s.storage("rc:settings"));
      check(`${name} is refused with a reason, not saved`, saved.node === NODE_A && saved.trustedHost === "api.venice.ai" && /not saved/.test(await text(s, ".toast")), [saved, s.errors]);
      await s.page.evaluate((o) => localStorage.setItem("rc:settings", o), JSON.stringify({ node: NODE_A, pubkey, trustedHost: "api.venice.ai" }));
      await s.reload().catch(() => {});
    }
    await s.unfold();
    await s.page.fill("#set-node", "other-node.test/");
    await s.page.click("button:text-is('Apply')");
    await wait(1000);
    check("a node URL without https:// gets it", JSON.parse(await s.storage("rc:settings")).node === NODE_B && (await s.pill()) === "offer verified", s.errors);
    check("settings: no uncaught error", s.errors.length === 0, s.errors);
    await s.page.evaluate(() => localStorage.setItem("rc:settings", JSON.stringify({ node: "", pubkey: "", trustedHost: "" })));
    await s.page.reload();
    await wait(1500);
    check("broken stored settings: the page says so and keeps the fields", /cannot be used/.test(await text(s, "#side")) && (await count(s, "#set-host")) === 1, await s.pill());
  },
  async slowNode() {
    const s = await open();
    s.offerDelay[NODE_B] = 3000;
    s.offerFails = true;
    await s.unfold();
    await s.page.fill("#set-node", NODE_B);
    await s.page.click("button:text-is('Apply')");
    await wait(300);
    s.offerFails = false;
    await s.unfold();
    await s.page.fill("#set-node", NODE_A);
    await s.page.click("button:text-is('Apply')");
    await s.ready();
    await wait(4000);
    check("an earlier node's late failure does not replace the current node", (await s.pill()) === "offer verified", await s.pill());
  },
  async panel() {
    const s = await open();
    await s.unfold();
    await s.page.fill("#cashu", "cashuBtyped");
    await s.chat("fail");
    await s.send("x");
    await s.page.fill("#refund-ln", "me@wallet.test");
    // A redraw of the whole panel: the node is asked again.
    await s.page.click("button:text-is('Apply')");
    await wait(1000);
    check("a redrawn panel keeps typed text and what is open", (await s.page.inputValue("#cashu")) === "cashuBtyped" && (await s.page.inputValue("#refund-ln")) === "me@wallet.test" && (await s.page.isVisible("#cashu")));
  },
  async composer() {
    const s = await open();
    await s.chat("fail");
    await s.page.fill("#prompt", "にほん");
    await s.page.$eval("#prompt", (t) => t.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true })));
    await wait(200);
    check("Enter that ends an input method's word does not send", (await s.page.evaluate(() => window.sent.length)) === 0);
    await s.page.fill("#max-tokens", "1024");
    await s.page.dispatchEvent("#max-tokens", "change");
    await s.reload();
    check("a limit of 1024 tokens stays over a reload", (await s.page.inputValue("#max-tokens")) === "1024", await s.page.inputValue("#max-tokens"));
    // An image still being read when Send is pressed.
    await s.chat("fail");
    await s.page.evaluate(() => {
      const real = window.createImageBitmap;
      window.createImageBitmap = async (...a) => {
        await new Promise((r) => setTimeout(r, 1500));
        return real(...a);
      };
    });
    const png = await s.page.screenshot();
    await s.page.evaluate(() => window.__rc.visionAll?.());
    const file = s.page.locator("input[type=file]");
    if (await file.count()) await file.first().setInputFiles({ name: "a.png", mimeType: "image/png", buffer: png });
    await s.send("what is in the image?");
    check("Send while an image is being prepared waits for it", (await s.page.evaluate(() => window.sent.length)) === 0 && (await s.page.inputValue("#prompt")) === "what is in the image?");
  },
  async amount() {
    const s = await open({ key: null });
    const need = Number(/needs ([\d,.]+)/.exec(await text(s, "#estimate"))?.[1]?.replaceAll(",", ""));
    const amount = () => s.page.inputValue("#ln-amount");
    check(`the amount covers what the model needs (${need} sat), with the reason`, Number(await amount()) >= Math.max(500, need) && need > 500 && /because .* needs/.test(await text(s, "#fund-hint")), [await amount(), await text(s, "#fund-hint")]);
    await s.page.fill("#ln-amount", "123");
    await s.page.fill("#max-tokens", "8192");
    await s.page.dispatchEvent("#max-tokens", "change");
    await s.page.click("button:text-is('Apply')");
    await wait(800);
    check("a typed amount stays", (await amount()) === "123", await amount());
  },
  async longPrompts() {
    const id = "deepseek-v4-flash-0731";
    const tier = { above: 200_000, in: 320, cached_in: 68, cache_write: 320, out: 640 };
    const s = await open({
      before: (s) => {
        s.offer = signOffer({ ...body, context_lengths: { [id]: 1_000_000 }, price_list: { [id]: { ...body.price_list[id], cache_write: 160, tiers: [tier] } } });
      },
    });
    const est = () => text(s, "#estimate");
    check("long prompts: the line under the model names the size and the rates", /messages over 200k tokens: 320 sat in · 640 sat out per 1M/.test(await est()), await est());
    await s.page.click("#model");
    check("long prompts: the model list says from which size it costs more", /160 sat in · 320 sat out per 1M tokens · more over 200k/.test(await text(s, ".combo-list li")), await text(s, ".combo-list li"));
    await s.page.keyboard.press("Escape");
    await s.unfold();
    check("long prompts: explained with the prices", /higher rates hold for all its tokens/.test(await text(s, "#side")));
    for (const [n, rates, want] of [
      [250_000, tier, /320 sat in · 640 sat out per 1M tokens \(long prompt: over 200k tokens\)/],
      [1000, { in: 160, cached_in: 34, cache_write: 160, out: 320 }, /160 sat in · 320 sat out per 1M tokens \(prompts up to 200k tokens\)/],
    ]) {
      await s.page.evaluate(
        ({ n, rates }) => {
          const usage = { prompt_tokens: n, completion_tokens: 100, total_tokens: n + 100 };
          window.__rc.client().chat.completions.create = async (b) => ({
            verification: Promise.resolve({
              framing: "2", n: 1, sid: "abcdef0123456789", connection: "new", model: b.model, http: { status: 200, headers: {} },
              ownUsage: { usage }, receipt: { rates, usage }, receiptJson: "{}", receiptSig: "00", receiptSigOk: true, attestationSigOk: true,
              usageMatch: true, costWithinOffer: true, costMsats: 100, deposit: { msat: 0 }, bytes: { sent: 1, recv: 1 }, timings: { spans: [] }, ttftMs: 1, totalMs: 2,
            }),
            async *[Symbol.asyncIterator]() {
              yield { choices: [{ delta: { content: "an answer" } }] };
            },
          });
        },
        { n, rates },
      );
      await s.send("a question");
      await s.page.click("#messages .msg.assistant:last-child .meta button:has-text('details')");
      const panel = await text(s, "#verification-body");
      check(`long prompts: the receipt of ${n} tokens says which rates applied`, want.test(panel), panel.slice(0, 1500));
    }
    await s.page.fill("#prompt", "word ".repeat(200_000));
    await s.page.dispatchEvent("#prompt", "input");
    await wait(600);
    check("long prompts: a chat over the size says that it costs more", /this chat is over 200k tokens, so it costs more: 320 sat in/.test(await est()), await est());
  },
  async undo() {
    const s = await open();
    await s.page.evaluate(() => {
      window.__rc.addTurn("user", "What is 2 + 2?");
      window.__rc.addTurn("assistant", "**4**");
    });
    const clear = async () => s.page.click("button:has-text('New chat')");
    await clear();
    check("\"New chat\" clears at once", (await s.page.evaluate(() => window.__rc.turns().length)) === 0 && s.dialogs.length === 0);
    const undo = s.page.locator(".toast button:text-is('Undo')");
    if (!(await undo.count())) return check("\"New chat\" offers an undo", false);
    await undo.click();
    check("undo brings the conversation back", (await s.page.evaluate(() => window.__rc.turns().length)) === 2 && (await count(s, "#messages .msg")) === 2 && (await count(s, "#undo-clear")) === 0);
    await clear();
    await s.chat("fail");
    await s.send("a new question");
    check("a new message ends the undo", (await count(s, "#undo-clear")) === 0);
  },
};

for (const [name, run] of Object.entries(tests)) {
  if (only.length && !only.includes(name)) continue;
  try {
    await run();
  } catch (e) {
    check(`${name}: ran to its end`, false, String(e).slice(0, 400));
  }
  for (const c of browser.contexts()) await c.close().catch(() => {});
}
await browser.close();
server.close();
process.exit(failed ? 1 : 0);
