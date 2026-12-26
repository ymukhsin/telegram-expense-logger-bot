const GAS_WEB_APP_URL = "YOUR_GOOGLE_APPS_SCRIPT_EXEC_URL";

export default {
  async fetch(request, env, ctx) {
    if (request.method !== "POST") {
      return new Response("Pocket Ledger Relay is active.", { status: 200 });
    }

    const body = await request.text();

    // Shared-secret authentication: when WEBHOOK_SECRET is set on the Worker
    // (and the same value is stored as the Script Property WEBHOOK_SECRET),
    // append it as ?s=... so Apps Script's doPost() can reject forged updates.
    let target = GAS_WEB_APP_URL;
    const secret = (env && env.WEBHOOK_SECRET) || "";
    if (secret) {
      target += (target.indexOf("?") === -1 ? "?" : "&") + "s=" + encodeURIComponent(secret);
    }

    ctx.waitUntil(
      fetch(target, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body,
        redirect: "follow"
      })
        .then((res) => res.text())
        .catch((err) => console.error("Relay error:", err))
    );

    return new Response("OK", { status: 200 });
  }
};