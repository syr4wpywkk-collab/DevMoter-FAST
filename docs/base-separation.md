# Base product boundary

FAST's Base integration is a local HTTP client for optional sign-in history, not an in-process database engine. Configure `DEVMOTER_BASE_URL`, `DEVMOTER_BASE_API_KEY` and optionally `DEVMOTER_BASE_DATABASE` only if you have installed a compatible Base service. Sign-in remains available when Base is absent or unavailable. See [Auth v2](auth-v2.md).

This change removes only the embedded Base implementation and its Base-specific CI/dependency updates. It deliberately leaves the FAST HTTP client, authorization checks, and its tests intact. Other product implementations have not yet been separated.

The source originally embedded in FAST is recorded at public FAST commit `2c7e1a738fb16124ccdccb82556cedcc34f221b4`, subtree `base/` (Git tree `cc04a961014e0a2c7aa1a141e1695aae11ecc44f`). Historical source and license notices remain in that commit. No history rewrite or private repository dependency is required.

Before merging the cutover, maintainers must reconcile the divergent Base implementation and verify its own checks and the FAST sign-in-history contract against a real separately installed service. A matching preservation snapshot alone does not prove that standalone main has feature parity.

FAST's CI and security audit reject reintroduction of the old embedded root (including a gitlink), without excluding any tracked files from the existing secret-scan policy.
