# Antigravity CLI planning UI

Open Integrations in standalone DevMoter-FAST and use the Antigravity CLI panel. Install and sign in to agy on the server host first. Select a registered project and submit a prompt. The server launches agy in headless planning mode with fixed arguments and a two-minute timeout. The current implementation returns bounded output after completion, keeps up to 20 transcript entries in memory in the browser, and cancels the HTTP request and CLI child on disconnect. No automatic permission bypass is used. Plan mode is not an OS sandbox; the host CLI configuration remains authoritative, so only enable access for trusted owners and projects. Existing Remote Control actions remain unchanged.

CLI reference: https://antigravity.google/docs/cli/reference/
Headless: https://antigravity.google/docs/cli/headless/
