import { createHmac, randomBytes } from "node:crypto";
import { expect, request as pwRequest, test, type APIRequestContext } from "@playwright/test";
import { ADMIN, COMMERCE_URL, MOCK, TEST_KEY_SECRET, TEST_WEBHOOK_SECRET } from "./commerce/env";

/**
 * Launch pricing: ₹299 launch price against the ₹999 regular price (₹700 / 70% off).
 * The server charges 29900 paise; a payment only counts for the exact amount stored on its order.
 * Mocked Razorpay/Resend only: no real payment is made.
 */
test.skip(!!process.env.PLAYWRIGHT_BASE_URL, "pricing payment tests need the local mock servers");

const rid = () => randomBytes(6).toString("hex");
const hmac = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest("hex");
const MOBILE = "9000000001";

let api: APIRequestContext;
let mock: APIRequestContext;
test.beforeEach(async () => {
  api = await pwRequest.newContext({ baseURL: COMMERCE_URL, extraHTTPHeaders: { "x-forwarded-for": `10.66.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` } });
  mock = await pwRequest.newContext({ baseURL: MOCK });
});
test.afterEach(async () => {
  await api.dispose();
  await mock.dispose();
});

async function newOrder() {
  const res = await api.post("/api/checkout/create-order", { data: { name: "Price Check", email: `price-${rid()}@buyers.test`, phone: MOBILE, locale: "en" } });
  expect(res.status()).toBe(201);
  return (await res.json()) as { orderId: string; razorpayOrderId: string; amount: number; currency: string };
}
async function capture(razorpayOrderId: string, amount: number) {
  const id = `pay_${rid()}${rid()}`;
  await mock.post("/__control/payment", { data: { id, entity: "payment", order_id: razorpayOrderId, amount, currency: "INR", status: "captured" } });
  return id;
}
const verify = (orderId: string, paymentId: string, signature = hmac(TEST_KEY_SECRET, `${orderId}|${paymentId}`)) =>
  api.post("/api/checkout/verify", { data: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } });
function webhook(event: string, payment: Record<string, unknown>, signature?: string) {
  const body = JSON.stringify({ entity: "event", event, payload: { payment: { entity: payment } }, created_at: Math.floor(Date.now() / 1000) });
  return api.post("/api/webhooks/razorpay", { headers: { "content-type": "application/json", "x-razorpay-event-id": `evt_${rid()}`, "x-razorpay-signature": signature ?? hmac(TEST_WEBHOOK_SECRET, body) }, data: body });
}
const auth = () => ({ authorization: `Basic ${Buffer.from(`${ADMIN.user}:${ADMIN.pass}`).toString("base64")}` });

test.describe("customer-facing prices", () => {
  for (const [path, offText] of [["/", "70% off"], ["/hi", "70% की छूट"]] as const) {
    test(`${path}: ₹299 launch price against a struck-through ₹999, 70% off, and no ₹599 anywhere`, async ({ page }) => {
      await page.goto(path);
      const pricing = page.locator("#pricing");
      await expect(pricing).toContainText("₹299");
      await expect(pricing.locator("s")).toHaveText("₹999");
      await expect(pricing).toContainText(offText);
      const hero = page.locator("#top");
      await expect(hero).toContainText("₹299");
      await expect(hero.locator("s")).toHaveText("₹999");
      expect(await page.content()).not.toContain("₹599");
    });
  }

  test("the checkout button and Razorpay window use ₹299 (29900 paise)", async ({ page }) => {
    await page.route("https://checkout.razorpay.com/v1/checkout.js", (r) =>
      r.fulfill({ contentType: "application/javascript", body: `window.Razorpay=function(o){this.o=o};Razorpay.prototype.on=function(){};Razorpay.prototype.open=function(){window.__rzpOptions={amount:this.o.amount,currency:this.o.currency};setTimeout(()=>this.o.modal.ondismiss(),100)};` }),
    );
    await page.setExtraHTTPHeaders({ "x-forwarded-for": `10.67.${Math.floor(Math.random() * 250)}.1` });
    await page.goto(`${COMMERCE_URL}/#pricing`, { waitUntil: "domcontentloaded" });
    await page.locator('#pricing [data-checkout="razorpay"]').click();
    const dialog = page.getByTestId("checkout-dialog");
    await expect(dialog.locator('button[type="submit"]')).toHaveText(/Pay ₹299 securely/);
    await expect(dialog).toContainText("₹299");
    await dialog.locator('input[name="name"]').fill("Price Check");
    await dialog.locator('input[name="email"]').fill(`price-ui-${rid()}@buyers.test`);
    await dialog.locator('input[name="phone"]').fill(MOBILE);
    await dialog.locator('button[type="submit"]').click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __rzpOptions?: unknown }).__rzpOptions), { timeout: 20000 }).toEqual({ amount: 29900, currency: "INR" });
  });
});

test.describe("server-side amount and payment verification", () => {
  test("checkout config and new orders are 29900 paise; the Razorpay order is created for 29900", async () => {
    const cfg = await (await api.get("/api/checkout/config")).json();
    expect(cfg).toMatchObject({ amount: 29900, currency: "INR" });
    const o = await newOrder();
    expect(o).toMatchObject({ amount: 29900, currency: "INR" });
    const orders = (await (await mock.get("/__control/orders")).json()) as { id: string; requested: { amount: number } }[];
    expect(orders.find((x) => x.id === o.razorpayOrderId)?.requested.amount).toBe(29900);
  });

  test("a ₹599 payment is NOT accepted for a ₹299 order (checkout verification)", async () => {
    const o = await newOrder();
    const pay = await capture(o.razorpayOrderId, 59900);
    const res = await verify(o.razorpayOrderId, pay);
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toBe("payment_mismatch");
    const page = await (await api.get(`/admin/orders?view=orders&id=${o.orderId}`, { headers: auth() })).text();
    expect(page).toContain("no access"); // not paid
  });

  test("any other wrong amount fails, an invalid signature fails, and the correct ₹299 payment works", async () => {
    const o = await newOrder();
    const low = await capture(o.razorpayOrderId, 100);
    expect((await (await verify(o.razorpayOrderId, low)).json()).error).toBe("payment_mismatch");
    const good = await capture(o.razorpayOrderId, 29900);
    const bad = await verify(o.razorpayOrderId, good, "0".repeat(64));
    expect(bad.status()).toBe(400);
    expect((await bad.json()).error).toBe("invalid_signature");
    const ok = await verify(o.razorpayOrderId, good);
    expect(ok.status()).toBe(200);
    expect((await ok.json()).status).toBe("paid");
  });

  test("webhooks: a ₹599 capture is ignored for a ₹299 order; a correct ₹299 capture pays it; unsigned events are refused", async () => {
    const o = await newOrder();
    const wrong = await webhook("order.paid", { id: `pay_${rid()}${rid()}`, entity: "payment", order_id: o.razorpayOrderId, amount: 59900, currency: "INR", status: "captured" });
    expect(wrong.status()).toBe(200);
    expect((await wrong.json()).result).toBe("ignored:mismatch");
    expect((await webhook("order.paid", { id: `pay_${rid()}`, order_id: o.razorpayOrderId, amount: 29900, currency: "INR", status: "captured" }, "0".repeat(64))).status()).toBe(401);
    const right = await webhook("order.paid", { id: `pay_${rid()}${rid()}`, entity: "payment", order_id: o.razorpayOrderId, amount: 29900, currency: "INR", status: "captured" });
    expect((await right.json()).result).toMatch(/^paid:/);
  });
});

test.describe("admin", () => {
  test("Payments shows the ₹299 launch price, ₹999 regular price and ₹700 / 70% discount; new orders show ₹299", async () => {
    const payments = await (await api.get("/admin/payments", { headers: auth() })).text();
    expect(payments).toContain("₹299 INR launch price, fixed on the server");
    expect(payments).toContain("regular ₹999 (₹700 / 70% off)");
    const o = await newOrder();
    const detail = await (await api.get(`/admin/orders?view=orders&id=${o.orderId}`, { headers: auth() })).text();
    expect(detail).toContain("₹299 INR");
    expect(detail).not.toContain("₹599");
  });
});
