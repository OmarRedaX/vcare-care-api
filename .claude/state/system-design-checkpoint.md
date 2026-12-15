# Resume checkpoint — help-articles (updated 2026-10-29)

## State
- availability is complete and merged (care #46..#51, hub #30 merged or mergeable; nothing left there).
- **help-articles** is the last unbuilt module. Open PRs (user merges; do not merge them): care **#53** (system design, ADRs 0027/0028, shard `docs/architecture/help-articles.md`), care **#54** (brainstorm brief), hub **#31** (capacity row, data-ownership, landscape, TODO).
- Working branch **`feature/help-articles`**, cut from `origin/main` with `docs/help-articles-design` and `docs/help-articles-brainstorm` merged in (neither was on main). PR targets `main`; it shrinks once #53/#54 merge. Never stack on a docs branch.
- Decisions fixed (do not re-ask): body = Markdown verbatim, 50,000-char cap, no new dependency; in-place edits, no revision table; `published_at` set on first publish and kept; start empty (no seed); two audiences (duplicate rows); no `GET /internal/help-articles` this iteration.
- After the module merges: `cd ../vcare-hub && bash scripts/sync-from-spoke.sh care-service ../vcare-care-api`, hub PR, and flip `help-articles` to built in the `CLAUDE.md` Status block.

## Env
Postgres 18 on 5499 (trust auth; data dir C:/Users/power tech/AppData/Local/Temp/care-pg/data; start with `pg_ctl -o "-p 5499"`, backgrounded: pg_ctl hangs the foreground shell).
Redis: Memurai service is Stopped and needs admin. Start a user process: `"/c/Program Files/Memurai/memurai.exe" --port 6380 --save "" --appendonly no` (background).
Always: MIGRATION_DATABASE_URL=postgres://care:care@127.0.0.1:5499/care_test DATABASE_URL=postgres://care_app:care_app@127.0.0.1:5499/care_test REDIS_URL=redis://127.0.0.1:6380/14. Use `npm test` / `npm run test:integration` (never bare npx jest, never port 5432).
Memory is tight: run integration suites in batches of about 10 files, never two jest processes at once, no QA servers at the same time.
No `gh` CLI: use the GitHub MCP tools. Hub repo is `OmarRedaX/Vcare`; care repo is `OmarRedaX/vcare-care-api`.

## Workflow progress (help-articles)
- [x] system-design, brainstorm
- [x] /construct-spec help-articles (docs/help-articles/spec.md v0.1.0, ready)
- [x] /develop (commits 64dadad..327c606; typecheck+lint clean; migration applied to care_test)
- [x] /write-tests (commits 4b05ff1..7632a79; npm test 209 suites/3790 tests verified; help-articles integration 5 suites/254 tests)
- [ ] /manual-qa, /review-code, /update-docs
- [ ] PR to main, hub sync, CLAUDE.md Status

## ▶ NEXT STEP
All planned Care modules are built and merged (care #53, #54, #55 merged 2026-11-02; hub #31 closed).
Done: hub sync branch `chore/sync-care-help-articles` pushed (commit 09bda57) - hub PR open for the user to merge; CLAUDE.md Status flipped (this branch `docs/claude-md-help-articles-built`).
UPDATE 2026-11-16: OWNER DECISIONS SETTLED (user agreed). Doctor discovery routes keep `Cache-Control: private, no-cache` (423e693); no-store stays for clinical/consultation prefixes only. #14 (no idempotency on clinical/record/download routes) and #16 (`trust_proxy_hops_unset` boot warn, production value 2) are resolved in code and closed. All GitHub issues are closed. Resend and LiveKit branches are merged to main (PRs #63-#65). Bucket IaC is built (infra/, not deployed); the 7 env failures were env, not code. Nothing is pending for the MVP except the optional hub sync branch `chore/sync-care-livekit-and-resend`, the real-LiveKit sessions route test and a verified Resend domain (user deferred the last two). Phase-2 AI service: user will do it later; needs /system-design first (token model for booking tools, AI draft storage, Identity `help:read` + `ai-service` client, Care /internal routes).
(Older note, now superseded:) Remaining before MVP: user merges the hub sync PR and the care CLAUDE.md PR; hub TODO: bucket IaC + web CSP.
Session 2026-11-02 (MVP audit): step 1 DONE - identity audited, feature-complete (5 modules; typecheck/lint clean; unit 65/807; integration 34 suites 524 pass + 2 win32 skips; contract == hub copy). Identity branch `docs/claude-md-status-built` (380c81b) PUSHED, PR NOT opened (create_pull_request denied by classifier) - user opens it or grants permission. Step 2 DONE - no Vcare web/frontend repo exists on disk or on GitHub (biggest MVP gap). Care #27 and #38 are STALE (verification, admin-doctors, consultations, sessions built and merged). Step 3 (bucket IaC + web CSP) BLOCKED: user's message was cut off at "ask me where the infrast...", need it resent. Stale GitHub issues to close in web UI: care #6 #10-#17 #27 #38, identity #2 #3 #4. Minor: care docs/verification/tasks.md line 42 still `[~]` (hub deltas handed to lead).
Not in MVP: Phase-2 AI service (`GET /internal/help-articles`, `help:read`), events/RabbitMQ, admin MFA, PII erasure, follow-up booking.
