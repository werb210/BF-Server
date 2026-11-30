// BF_SERVER_STRIPE_ACSS_STATUS_v1 - bank-debit status comes from payment method settings when the account has no capabilities.
import { afterEach, describe, expect, it } from "vitest";
import { accountSummary, clearStripeAccountCache, setStripeFetchForTests, type StripeConfig } from "../stripe.js";

const CFG: StripeConfig = { secretKey: "sk_test_acss", webhookSecret: "whsec", livemode: false };
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
afterEach(() => { setStripeFetchForTests(null); clearStripeAccountCache(); });

describe("accountSummary bank debits", () => {
  it("reads PAD from the default payment method configuration", async () => {
    setStripeFetchForTests(async (url) => String(url).includes("/payment_method_configurations")
      ? json({ data: [{ is_default: true, acss_debit: { available: false, display_preference: { value: "off" } } }] })
      : json({ id: "acct_1", charges_enabled: true }));
    expect((await accountSummary(CFG)).acss_debit_enabled).toBe(false);
  });
  it("says on when PAD is available", async () => {
    setStripeFetchForTests(async (url) => String(url).includes("/payment_method_configurations")
      ? json({ data: [{ is_default: true, acss_debit: { available: true, display_preference: { value: "on" } } }] })
      : json({ id: "acct_1", charges_enabled: true }));
    expect((await accountSummary(CFG)).acss_debit_enabled).toBe(true);
  });
  it("keeps the account capability when Stripe sends one", async () => {
    setStripeFetchForTests(async () => json({ id: "acct_1", capabilities: { acss_debit_payments: "active" } }));
    expect((await accountSummary(CFG)).acss_debit_enabled).toBe(true);
  });
});
