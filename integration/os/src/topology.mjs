// Standalone FAST: retain the OS default OIDC origin without importing other products.
const fast = Object.freeze({ baseUrl: "http://127.0.0.1:8787" });
export function getProductTopology(id) { return id === "fast" ? fast : null; }
