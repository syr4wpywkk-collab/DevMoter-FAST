import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { ExternalAuth } from "../../server/external-auth.mjs";

// Synthetic session setup for a disposable, loopback integration server.
// Tests here exercise post-login routes, not the WebAuthn ceremony.
export async function createLocalFixtureOwnerCookie(home, origin) {
  const url = new URL(origin);
  assert.equal(url.protocol, "http:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.ok(url.port && url.origin === origin, "expect a dedicated loopback test server");
  const homePath = await realpath(home);
  const child = relative(await realpath(tmpdir()), homePath);
  assert.ok(child && !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`), "fixture HOME must be under the temporary directory");

  const auth = new ExternalAuth({ configDir: join(homePath, ".config", "opencode-pocket"), publicOrigin: origin });
  const session = await auth.createSession(
    { headers: { host: url.host }, socket: { encrypted: false } },
    { provider: "passkey", subject: `fixture-${randomUUID()}`, login: "fixture-owner", name: "Fixture owner" },
    { assurance: "passkey" }
  );
  return session.cookie.split(";", 1)[0];
}
