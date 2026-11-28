(() => {
  "use strict";
  const message = document.getElementById("message");
  const code = document.getElementById("code");
  const button = document.getElementById("connect");
  document.getElementById("origin").textContent = location.origin;
  const match = /^#devmoter-connect=([A-Za-z0-9_-]{43})$/.exec(location.hash);
  history.replaceState(null, "", "/pair.html");
  let token = match?.[1] || "";
  if (location.protocol !== "https:" || !token) {
    message.textContent = "有効なQRコードを読み取り直してください。";
    return;
  }
  async function request(action, body) {
    const response = await fetch("/api/mobile-login/" + action, {
      method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store",
      headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error("Pairing failed");
    return response.json();
  }
  button.disabled = false;
  button.addEventListener("click", async () => {
    button.disabled = true;
    let claim = "";
    try {
      const pending = await request("begin", { token });
      token = "";
      if (typeof pending.claim !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(pending.claim) ||
          typeof pending.code !== "string" || !/^\d{6}$/.test(pending.code)) throw new Error("Invalid response");
      claim = pending.claim;
      code.textContent = pending.code;
      code.hidden = false;
      message.textContent = "この確認コードをホストのターミナルに入力してください。";
      const deadline = Date.now() + 300000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        const result = await request("redeem", { claim });
        if (result.state === "connected") {
          claim = "";
          code.textContent = "";
          location.replace("/");
          return;
        }
        if (result.state !== "pending") throw new Error("Unexpected response");
      }
      throw new Error("Expired");
    } catch {
      message.textContent = "接続できませんでした。ホストからQRコードを再発行してください。";
    } finally {
      token = "";
      claim = "";
      code.textContent = "";
      code.hidden = true;
    }
  }, { once: true });
})();
