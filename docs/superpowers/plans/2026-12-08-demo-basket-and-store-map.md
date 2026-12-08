# Demo Basket and Store Map Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the dashboard demo basket find all 5 items in every Shymkent chain and put 47 verified store points on the map.

**Architecture:** Basket = edit of the fixed `slots` CTE in the Go dashboard SQL (response shape unchanged). Points = one Prisma SQL data migration into `store_locations` (the API already reads it). Frontend gets only a copy fix.

**Tech Stack:** Go 1.x + pgx, PostgreSQL via Prisma migrations, Next.js i18n JSON, Node CI scripts.

**Spec:** `docs/superpowers/specs/2026-12-08-demo-basket-and-store-map-design.md`

## Global Constraints

- Response shape of `/api/dashboard` must not change; only slot slugs/labels change.
- Slots: 1 `basket-milk` «Молоко 1 л», 2 `basket-pasta` «Макароны 400 г», 3 `basket-rice` «Рис 800 г» (unchanged); 4 `basket-kefir` «Кефир 1 л», `dairy`, `volumeMl` 1000..1000, pattern `^кефир`; 5 `basket-butter` «Масло сливочное 180 г», `dairy`, `weightGrams` 180..180, pattern `^масло сливочное`.
- Store UUIDs: MAGNUM `9bddfe39-c858-44d9-9518-5cfe66ec429c`, GRAMAD `10671cc4-9b83-48a4-bc8d-d1e3b510ab47`, FMART `d67ee826-aa9b-48f0-bd52-257369e41cca`. ARBUZ gets no points.
- Exactly 47 points: Magnum 25, F-Mart 4, Gramad 18. Gramad rows with `source` = `approximate` (10 rows, incl. №16 ShymCity) are NOT inserted.
- No Yandex/2GIS coordinates. Gramad coordinates: OSM Nominatim (ODbL) or manual placement on the OSM map by the Owner.
- Data sources (local, not committed): `.claude/handoff/official-stores.md` (Magnum, F-Mart; ignore its exploratory Gramad notes) and `.claude/handoff/gramad-placed.json` (Gramad) in this worktree, untracked.
- `name`: chain's own label («Magnum - РЕМЗОНА», «F-Mart Аэровокзал», «GraMad №2», «Гипермаркет GraMad»; 2GIS-only rows «GraMad, пр. Тауке хана» / «GraMad, Тамерлановское шоссе»). `address`: no «г. Шымкент» prefix, one style («ул. Акпан батыра, 111»), no «(сайт: …)/2ГИС:» notes. For №9 use «ул. Казиева, 98/3».
- Frontend copy: `dashboard.mapHint` RU «Магазины сетей в Шымкенте, цены которых мы сравниваем»; KK unchanged («Бағалары салыстырылатын Шымкенттегі желі дүкендері» already says this).
- Integration tests need Docker Desktop running (`node scripts/ci/run-db-integration.mjs`); plain `go test` needs `GOTOOLCHAIN=auto`.
- No production action: the Owner runs the migration and the API release later by runbook.

## Review Focus

1. Dashboard with a store that has offers but whose chain has points: locations appear only for stores visible in the current snapshot — the catalog integration subtest that adds MAGNUM offers must now see 2 fixture + 25 Magnum points.
2. Voice nearest-store (`voice.Service` → `ListLocations`, unfiltered) now gets 47 real points: voice parity/integration replays must still pass; if a recorded reference changes, stop and report instead of re-recording blindly.
3. Re-applying the migration on a DB that already has the rows must be a no-op (`ON CONFLICT (id) DO NOTHING`), and on a DB without a chain row it must insert nothing for that chain (`WHERE EXISTS` guard).
4. Ops checks that assumed an empty table (`verify.sh`, `bootstrap.test.mjs`, `ops/sync/shymkent/e2e.test.mjs`) must expect 47, or production verification will FAIL after rollout.
5. Coordinates inside Shymkent: every inserted point has latitude 42.25–42.48 and longitude 69.45–69.75 (guards against lat/lon swap).

---

### Task 1: Basket slots

**Files:**
- Modify: `backend-go/internal/postgres/dashboard.go:34-40` (slots 4 and 5)
- Modify: `backend-go/internal/postgres/dashboard_integration_test.go:38` (wantKeys)
- Modify: `backend-go/tests/integration/catalog_test.go:305-306, 385-412` (wantKeys/wantNames, basket fixture rows, expected slot ids and total)
- Modify: `backend-go/tests/integration/category_visibility_parity_test.go:112` (slot 5 label)
- Modify: `backend-go/tests/integration/testdata/reference/TestHTTPParity.json`, `TestLocalCategoryVisibilityParity.json` (slugs/labels of slots 4–5 only)
- Modify: `docs/production/API_V1_CONTRACT.md:89-92` (slot list, «slot 4–5 replaced 2026-12-08 for Shymkent»)

**Interfaces:**
- Produces: dashboard items with `categorySlug` order `basket-milk, basket-pasta, basket-rice, basket-kefir, basket-butter`.

- [ ] **Step 1: Update tests first**
  - wantKeys everywhere → `{"basket-milk","basket-pasta","basket-rice","basket-kefir","basket-butter"}`; wantNames → `{…,"Кефир 1 л","Масло сливочное 180 г"}`; parity check `Items[4].CategoryName == "Масло сливочное 180 г"`.
  - catalog fixture: replace yogurt/doshirak rows with `('bk-kefir','Кефир Fixture 2,5% 1 л','A','dairy','{"volumeMl":1000}')`, `('bk-kefir500','Кефир Fixture 500 мл','A','dairy','{"volumeMl":500}')` (must not match), `('bk-butter','Масло сливочное Fixture 72,5% 180 г','A','dairy','{"weightGrams":180}')`, `('bk-spread','Спред растительно-сливочный 180 г','A','dairy','{"weightGrams":180}')` (must not match). Prices: kefir 231, butter 341 (keeps total `120+185+636+231+341`). Expected ids `{"p1","bk-pasta","bk-rice","bk-kefir","bk-butter"}`. Update the cleanup id list.
  - reference JSONs: replace `basket-yogurt`→`basket-kefir`, `Йогурт Fruttis 115 г`→`Кефир 1 л`, `basket-noodles`→`basket-butter`, `Лапша Доширак 120 г`→`Масло сливочное 180 г`; nothing else.

- [ ] **Step 2: Run, expect FAIL**
  Run (Docker up): `node scripts/ci/run-db-integration.mjs`
  Expected: FAIL on slot order/labels.

- [ ] **Step 3: Change slots 4–5 in `dashboardSQL`** exactly as in Global Constraints.

- [ ] **Step 4: Run, expect PASS**
  Run: `node scripts/ci/run-checks.mjs go` then `node scripts/ci/run-db-integration.mjs`
  Expected: all PASS.

- [ ] **Step 5: Update contract doc, commit**
  `git commit -m "feat(api): Shymkent demo basket slots kefir 1 l and butter 180 g"`

### Task 2: Store locations migration

**Files:**
- Create: `backend/prisma/migrations/20261208120000_shymkent_store_locations/migration.sql`
- Modify: `scripts/ci/postgres.mjs:53` (append `\n20261208120000_shymkent_store_locations` to the expected chain)
- Modify: `backend-go/tests/integration/catalog_test.go` MAGNUM subtest (`len(d.Locations) != 2` → 27 after MAGNUM offers are added; stays 2 before)
- Modify: `ops/postgres/vps/verify.sh:25` (`store-locations-count`, `= 47`), `ops/postgres/vps/bootstrap.test.mjs:18` (`'47'`), `ops/sync/shymkent/e2e.test.mjs:77` (`47`)

**Interfaces:**
- Consumes: store UUIDs (Global Constraints).
- Produces: 47 `store_locations` rows; nothing else reads new names.

- [ ] **Step 1: Update the tests/checks above to expect the points** (catalog subtest 2→27 after MAGNUM offers; ops 0→47; CI chain).

- [ ] **Step 2: Run, expect FAIL**
  Run: `node scripts/ci/run-checks.mjs ops`
  Expected: FAIL (count 0 ≠ 47 / migration chain mismatch).

- [ ] **Step 3: Write the migration**
  Header comment: purpose; sources per chain (magnum.kz/shops, f-mart.kz, Gramad: gramad.kz + 2GIS addresses as text, coordinates «© участники OpenStreetMap, ODbL» via Nominatim or placed manually on the OSM map, checked 2026-12-08); «10 Gramad points with approximate coordinates are omitted, listed in the task report». Body like Aktau `store_anvar_rows`: `BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';` then one `INSERT INTO public.store_locations (id,"storeId",name,address,latitude,longitude) SELECT v.id, s.id, v.name, v.address, v.latitude, v.longitude FROM (VALUES …) v(code,id,name,address,latitude,longitude) JOIN public.stores s ON s.code = v.code ON CONFLICT (id) DO NOTHING;` and a `DO` block that raises if any inserted row is outside lat 42.25–42.48 / lon 69.45–69.75; `COMMIT;`. UUIDs generated once (`node -e "crypto.randomUUID()"`) and fixed in the file. Use the code join (not hard-coded storeId) so a missing chain inserts nothing.

- [ ] **Step 4: Run, expect PASS**
  Run: `node scripts/ci/run-checks.mjs schema`, `node scripts/ci/run-checks.mjs ops`, `node scripts/ci/run-db-integration.mjs`
  Expected: PASS. Then on the local disposable DB: `SELECT s.code, count(*) FROM store_locations l JOIN stores s ON s.id=l."storeId" GROUP BY 1` → FMART 4, GRAMAD 18, MAGNUM 25; re-run of the migration SQL inserts 0 rows.

- [ ] **Step 5: Commit**
  `git commit -m "feat(data): 47 Shymkent store locations for the dashboard map"`

### Task 3: Map hint copy

**Files:**
- Modify: `frontend/src/i18n/ru.json:124`
- Test: `frontend/src/views/DashboardPage.test.tsx` (only if it asserts the old hint)

- [ ] **Step 1: Change `dashboard.mapHint`** to the Global Constraints text.
- [ ] **Step 2: Run** `node scripts/ci/run-checks.mjs frontend` → PASS.
- [ ] **Step 3: Commit** `git commit -m "fix(frontend): map hint matches how prices are collected"`

### Task 4: Report and full checks

**Files:**
- Create: `docs/production/reports/shymkent-demo-basket-and-store-map.md`

- [ ] **Step 1: Write the report**: baseline/HEAD SHAs, changed files, decisions (slots, sources, licence), the 10 omitted Gramad points (name, address, why), checks with PASS/FAIL/SKIP/NOT_RUN, rollout steps for the Owner (migration by runbook; Go API release; `verify.sh` now expects 47), follow-up for Frontend (Arbuz «онлайн-доставка», long address list).
- [ ] **Step 2: Run local CI** from the checkout in Git Bash: `MSYS_NO_PATHCONV=1 node C:/Development/AdilBaga-local-ci/run-local.mjs` (all 10 groups, ~4 min, run in background) → all PASS; record results in the report.
- [ ] **Step 3: Commit** `git commit -m "docs: report for Shymkent demo basket and store map"`
