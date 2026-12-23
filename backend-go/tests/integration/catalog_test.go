//go:build integration

package integration

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"adilbaga/backend-go/internal/catalog"
	"adilbaga/backend-go/internal/dashboard"
	"adilbaga/backend-go/internal/postgres"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

func localURL(value string) bool {
	u, err := url.Parse(value)
	if err != nil || !localHost(u.Hostname()) {
		return false
	}
	c, err := pgx.ParseConfig(value)
	if err != nil || !localHost(c.Host) {
		return false
	}
	for _, fallback := range c.Fallbacks {
		if !localHost(fallback.Host) {
			return false
		}
	}
	return true
}
func localHost(host string) bool { return host == "localhost" || host == "127.0.0.1" || host == "::1" }
func TestDestructiveTargetGuard(t *testing.T) {
	for _, v := range []string{"", "postgres://user:pass@db.example/db", "postgres://user:pass@127.0.0.1/db?host=remote.example", "postgres://user:pass@127.0.0.1/db?host=127.0.0.1,remote.example", "postgres://user:pass@%bad"} {
		if localURL(v) {
			t.Fatal("non-local or malformed target accepted")
		}
	}
	for _, v := range []string{"postgres://user:pass@127.0.0.1/db", "postgres://user:pass@localhost/db", "postgres://user:pass@[::1]/db"} {
		if !localURL(v) {
			t.Fatal("valid local URL rejected")
		}
	}
}

type countedDB struct {
	pool  *pgxpool.Pool
	count int
}

func (d *countedDB) Query(ctx context.Context, s string, a ...any) (pgx.Rows, error) {
	d.count++
	return d.pool.Query(ctx, s, a...)
}
func (d *countedDB) QueryRow(ctx context.Context, s string, a ...any) pgx.Row {
	d.count++
	return d.pool.QueryRow(ctx, s, a...)
}

type countedTx struct {
	pgx.Tx
	owner *countedDB
}

func (d *countedDB) BeginTx(ctx context.Context, options pgx.TxOptions) (pgx.Tx, error) {
	tx, err := d.pool.BeginTx(ctx, options)
	if err != nil {
		return nil, err
	}
	return &countedTx{Tx: tx, owner: d}, nil
}
func (tx *countedTx) Query(ctx context.Context, s string, a ...any) (pgx.Rows, error) {
	tx.owner.count++
	return tx.Tx.Query(ctx, s, a...)
}
func (tx *countedTx) QueryRow(ctx context.Context, s string, a ...any) pgx.Row {
	tx.owner.count++
	return tx.Tx.QueryRow(ctx, s, a...)
}
func ids(products []catalog.Product) []string {
	out := make([]string, 0, len(products))
	for _, p := range products {
		out = append(out, p.ID)
	}
	return out
}
func raw(values ...string) []json.RawMessage {
	out := make([]json.RawMessage, 0, len(values))
	for _, v := range values {
		out = append(out, json.RawMessage(v))
	}
	return out
}

// openPart04Fixture guards the dedicated disposable fixture DB, loads one fixture file and truncates it on cleanup.
func openPart04Fixture(t *testing.T, ctx context.Context, fixture string) (*pgx.Conn, string) {
	t.Helper()
	value := os.Getenv("TEST_DATABASE_URL")
	if value == "" {
		t.Skip("explicit TEST_DATABASE_URL required")
	}
	if !localURL(value) {
		t.Fatal("destructive integration target must be loopback")
	}
	// Refuse arbitrary local databases too: this is a dedicated disposable fixture DB.
	u, _ := url.Parse(value)
	if u.Path != "/part04_fixture" {
		t.Fatal("dedicated part04_fixture database required")
	}
	apiURL := os.Getenv("TEST_API_DATABASE_URL")
	if !localURL(apiURL) {
		t.Fatal("explicit local restricted API URL required")
	}
	au, _ := url.Parse(apiURL)
	if au.Host != u.Host || au.Path != u.Path {
		t.Fatal("API target must match fixture database")
	}
	if au.User.Username() != "part04_api_login" {
		t.Fatal("fixture API must use the restricted part04_api_login")
	}
	admin, err := pgx.Connect(ctx, value)
	if err != nil {
		t.Fatal("local fixture connection failed")
	}
	t.Cleanup(func() { _ = admin.Close(context.Background()) })
	var tables int
	err = admin.QueryRow(ctx, `SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename<>'_prisma_migrations'`).Scan(&tables)
	if err != nil {
		t.Fatal("local inspection failed")
	}
	// Initialize from the existing Prisma init/bootstrap/security artifacts BEFORE
	// provisioning LOGIN membership. An activated reader must not bootstrap again.
	if tables != 11 {
		t.Fatal("prepare the dedicated fixture schema and security before activating LOGIN")
	}
	var products int
	if err = admin.QueryRow(ctx, `SELECT count(*) FROM canonical_products`).Scan(&products); err != nil || products != 0 {
		t.Fatal("fixture database must be empty")
	}
	// The taxonomy migration seeds production categories; the INSERT-only fixture needs a catalog with only its own rows.
	if _, err = admin.Exec(ctx, `TRUNCATE categories CASCADE`); err != nil {
		t.Fatal("seeded categories cleanup failed")
	}
	data, err := os.ReadFile(filepath.Join("..", "fixtures", fixture))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = admin.Exec(ctx, string(data)); err != nil {
		t.Fatal("fixture inserts failed")
	}
	t.Cleanup(func() {
		_, err := admin.Exec(context.Background(), `TRUNCATE offers,product_mappings,canonical_products,raw_products,source_runs,snapshots,store_locations,categories,stores CASCADE`)
		if err != nil {
			t.Error("local fixture cleanup failed")
		}
	})
	return admin, apiURL
}

func TestDeterministicCatalog(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	admin, apiURL := openPart04Fixture(t, ctx, "catalog.sql")
	value := os.Getenv("TEST_DATABASE_URL") // validated by openPart04Fixture
	pool, err := postgres.OpenReadOnly(ctx, apiURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	db := &countedDB{pool: pool}
	repo := postgres.NewRepository(db)
	t.Run("word search", func(t *testing.T) {
		if _, err := admin.Exec(ctx, `UPDATE canonical_products SET name='Творог 50%_\ Тест',brand='Dekmy' WHERE id='p1'; UPDATE canonical_products SET brand=NULL WHERE id='p2'`); err != nil {
			t.Fatal(err)
		}
		defer func() {
			if _, err := admin.Exec(ctx, `UPDATE canonical_products SET name='Молоко Альфа',brand='A' WHERE id='p1'; UPDATE canonical_products SET brand='B' WHERE id='p2'`); err != nil {
				t.Error(err)
			}
		}()
		for _, tc := range []struct {
			search string
			want   []string
		}{
			{"творог dekmy", []string{"p1"}}, {"dekmy творог", []string{"p1"}},
			{" DEKMY\u2003ТВОРОГ\t", []string{"p1"}}, {"dekmy", []string{"p1"}},
			{"творог missing", []string{}}, {"молоко", []string{"p2", "p3"}},
			{" \t", []string{"p4", "p1", "p2", "p3"}},
			{"%", []string{"p1"}}, {"_", []string{"p1"}}, {`\`, []string{"p1"}},
			{"50X", []string{}}, {"'; OR true --", []string{}},
		} {
			t.Run(tc.search, func(t *testing.T) {
				got, err := repo.ListProducts(ctx, catalog.ProductQuery{Search: tc.search})
				if err != nil || !reflect.DeepEqual(ids(got), tc.want) {
					t.Fatalf("got %v err %v want %v", ids(got), err, tc.want)
				}
			})
		}
		got, err := repo.ListProducts(ctx, catalog.ProductQuery{Search: "dekmy творог", Category: "milk", Limit: 1, Filters: catalog.DynamicFilter{"volumeMl": raw(`1000`)}})
		if err != nil || !reflect.DeepEqual(ids(got), []string{"p1"}) {
			t.Fatalf("filtered search: %v %v", ids(got), err)
		}
		got, err = repo.ListProducts(ctx, catalog.ProductQuery{Search: "dekmy творог", Offset: 1, Limit: 1, Sort: catalog.PriceDesc})
		if err != nil || len(got) != 0 {
			t.Fatalf("paged search: %v %v", ids(got), err)
		}
	})
	t.Run("approved security state", func(t *testing.T) { assertReaderSecurity(t, ctx, pool) })
	t.Run("categories and filters", func(t *testing.T) {
		categories, err := repo.ListCategories(ctx)
		if err != nil || len(categories) != 2 || categories[0].Slug != "milk" || categories[1].Slug != "oil" {
			t.Fatal("category order")
		}
		if _, err := repo.GetFilterSchema(ctx, "unknown"); !errors.Is(err, catalog.ErrNotFound) {
			t.Fatal("category not-found")
		}
		schema, err := repo.GetFilterSchema(ctx, "milk")
		if err != nil || len(schema.Filters) != 3 {
			t.Fatal("filter discovery")
		}
		if !reflect.DeepEqual(schema.Filters[0].Options, raw(`"A"`, `"B"`)) || !reflect.DeepEqual(schema.Filters[1].Options, raw(`500`, `1000`, `"1000"`)) {
			t.Fatal("actual typed options/order")
		}
	})
	cases := []struct {
		name string
		q    catalog.ProductQuery
		want []string
	}{
		{"default", catalog.ProductQuery{}, []string{"p4", "p1", "p2", "p3"}},
		{"category", catalog.ProductQuery{Category: "milk"}, []string{"p1", "p2", "p3"}},
		{"case insensitive", catalog.ProductQuery{Search: "молоко"}, []string{"p1", "p2", "p3"}},
		{"descending", catalog.ProductQuery{Sort: catalog.PriceDesc}, []string{"p3", "p1", "p2", "p4"}},
		{"Russian name", catalog.ProductQuery{Sort: catalog.NameAsc}, []string{"p4", "p1", "p2", "p3"}},
		{"page", catalog.ProductQuery{Limit: 2, Offset: 1}, []string{"p1", "p2"}},
		{"same key OR", catalog.ProductQuery{Category: "milk", Filters: catalog.DynamicFilter{"volumeMl": raw(`500`, `1000`)}}, []string{"p1", "p2"}},
		{"cross key AND", catalog.ProductQuery{Category: "milk", Filters: catalog.DynamicFilter{"volumeMl": raw(`500`, `1000`), "brand": raw(`"A"`)}}, []string{"p1"}},
		{"string not numeric", catalog.ProductQuery{Category: "milk", Filters: catalog.DynamicFilter{"volumeMl": raw(`"1000"`)}}, []string{"p3"}},
		{"boolean", catalog.ProductQuery{Category: "milk", Filters: catalog.DynamicFilter{"organic": raw(`false`)}}, []string{"p2"}},
		{"brand", catalog.ProductQuery{Category: "milk", Filters: catalog.DynamicFilter{"brand": raw(`"A"`)}}, []string{"p1", "p3"}},
		{"unknown category", catalog.ProductQuery{Category: "unknown"}, []string{}},
		{"injection search", catalog.ProductQuery{Search: `'; DROP TABLE offers; --`}, []string{}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			db.count = 0
			p, err := repo.ListProducts(ctx, c.q)
			if err != nil || !reflect.DeepEqual(ids(p), c.want) {
				t.Fatalf("query mismatch %v: %v", ids(p), err)
			}
			if db.count > 5 {
				t.Fatal("N+1 roundtrips")
			}
		})
	}
	t.Run("detail and offer semantics", func(t *testing.T) {
		p, err := repo.GetProductByID(ctx, "p1")
		if err != nil || p.MinPrice != 100 || len(p.Offers) != 2 || p.Offers[0].Price != 100 || p.Offers[1].Price != 120 || p.Offers[0].OldPrice != nil {
			t.Fatal("offer/min semantics")
		}
		if p.SnapshotAt.Format(time.RFC3339) != "2026-10-02T11:00:00Z" || string(p.Attributes["volumeMl"]) != "1000" || string(p.Attributes["organic"]) != "true" || len(p.Attributes) != 3 {
			t.Fatal("snapshot/scalars")
		}
		for _, id := range []string{"unknown", "zero", "out", "none", `' OR true --`} {
			if _, err := repo.GetProductByID(ctx, id); !errors.Is(err, catalog.ErrNotFound) {
				t.Fatal("detail not-found")
			}
		}
	})
	t.Run("invalid filters and pagination", func(t *testing.T) {
		for _, q := range []catalog.ProductQuery{
			{Limit: 101}, {Offset: 9007199254740992}, {Sort: `name; DROP TABLE stores`},
			{Category: "milk", Filters: catalog.DynamicFilter{`x'); DROP TABLE offers; --`: raw(`true`)}},
			{Filters: catalog.DynamicFilter{"brand": raw(`"A"`)}},
			{Category: "milk", Filters: catalog.DynamicFilter{"volumeMl": raw(`999`)}},
			{Category: "milk", Filters: catalog.DynamicFilter{"organic": raw(`"false"`)}},
		} {
			if _, err := repo.ListProducts(ctx, q); !errors.Is(err, catalog.ErrInvalidQuery) {
				t.Fatal("invalid query accepted")
			}
		}
	})
	t.Run("dashboard SQL aggregates", func(t *testing.T) {
		db.count = 0
		d, err := repo.GetDashboard(ctx)
		if err != nil || db.count != 1 {
			t.Fatal("one bounded dashboard SQL roundtrip required")
		}
		if d.Summary.CanonicalProducts != 4 || d.Summary.Stores != 3 || d.Summary.MatchedAcrossStores != 1 || d.Summary.SnapshotAt != "2026-10-02T11:00:00.000Z" {
			t.Fatal("usable summary")
		}
		if len(d.PriceSpreads) != 1 || d.PriceSpreads[0].ProductID != "p1" || d.PriceSpreads[0].DifferencePercent != 20 || len(d.Locations) != 2 {
			t.Fatal("spreads/locations")
		}
		if len(d.Baskets) != 3 || d.Baskets[0].Total != 0 || d.Baskets[1].Total != 0 || d.Baskets[2].Total != 50 {
			t.Fatal("store-specific basket prices")
		}
		for _, b := range d.Baskets {
			if len(b.Items) != len(dashboard.NewYearBasket) {
				t.Fatal("basket slots")
			}
			for i, item := range b.Items {
				if item.CategorySlug != dashboard.NewYearBasket[i].Slug || item.CategoryName != dashboard.NewYearBasket[i].Name {
					t.Fatal("basket slot order/labels")
				}
				if item.Price == nil && (item.ProductID != nil || item.Name != nil) {
					t.Fatal("missing null semantics")
				}
			}
		}
		if got := basketPicks(d.Baskets[2]); !reflect.DeepEqual(got, map[string]string{"basket-ny-oil": "p4:50"}) {
			t.Fatalf("STORE_C picks %v", got)
		}
	})
	t.Run("hides a store without data in the current snapshot", func(t *testing.T) {
		// The API role cannot read source_runs, so a store is visible only when the snapshot has an offer for it.
		// The MAGNUM row (sortOrder 10, no locations) comes from the baseline migration, as in production before the first publish.
		// Extra rows are committed (the read-only pool is another session) and removed again below.
		t.Cleanup(func() {
			_, err := admin.Exec(context.Background(), `DELETE FROM offers WHERE id='o-magnum'; DELETE FROM raw_products WHERE id='r-magnum'; UPDATE stores SET "sortOrder"=10 WHERE code='MAGNUM'`)
			if err != nil {
				t.Error("magnum fixture cleanup failed")
			}
		})
		d, err := repo.GetDashboard(ctx)
		if err != nil {
			t.Fatal("dashboard failed")
		}
		for _, b := range d.Baskets {
			if b.StoreCode == "MAGNUM" {
				t.Fatal("store without offers in the snapshot must not get a basket")
			}
		}
		if len(d.Baskets) != 3 || d.Summary.Stores != 3 || len(d.Locations) != 2 {
			t.Fatalf("hidden store leaked: %d baskets, %d stores, %d locations", len(d.Baskets), d.Summary.Stores, len(d.Locations))
		}
		if _, err = admin.Exec(ctx, `INSERT INTO raw_products (id,"storeId","sourceProductId","rawName","rawPrice","snapshotId") SELECT 'r-magnum',id,'1','Fixture',55,'fixture-internal-v1' FROM stores WHERE code='MAGNUM';
INSERT INTO offers (id,"canonicalProductId","rawProductId","storeId",price,"inStock","snapshotAt","snapshotId") SELECT 'o-magnum','p4','r-magnum',id,55,true,'2026-10-05 11:00:00','fixture-internal-v1' FROM stores WHERE code='MAGNUM'`); err != nil {
			t.Fatal("magnum offer fixture insert failed")
		}
		codes := func() []string {
			t.Helper()
			d, err := repo.GetDashboard(ctx)
			if err != nil {
				t.Fatal("dashboard failed")
			}
			// 2 fixture points + 25 Magnum points from the 20261208120000 migration; GRAMAD/FMART stay hidden (no offers).
			if len(d.Baskets) != 4 || d.Summary.Stores != 4 || len(d.Locations) != 27 {
				t.Fatalf("magnum must appear once the snapshot has its offers: %d baskets, %d stores, %d locations", len(d.Baskets), d.Summary.Stores, len(d.Locations))
			}
			out := []string{}
			for _, b := range d.Baskets {
				out = append(out, string(b.StoreCode))
			}
			return out
		}
		// Baskets follow stores."sortOrder" (MAGNUM 10, fixture stores the default 100), then code.
		if got := codes(); !reflect.DeepEqual(got, []string{"MAGNUM", "STORE_A", "STORE_B", "STORE_C"}) {
			t.Fatalf("basket order by sortOrder = %v", got)
		}
		if _, err = admin.Exec(ctx, `UPDATE stores SET "sortOrder"=200 WHERE code='MAGNUM'`); err != nil {
			t.Fatal("sortOrder update failed")
		}
		if got := codes(); !reflect.DeepEqual(got, []string{"STORE_A", "STORE_B", "STORE_C", "MAGNUM"}) {
			t.Fatalf("basket order after sortOrder change = %v", got)
		}
	})
	t.Run("basket slot filters and quantities", func(t *testing.T) {
		// Extra rows are committed (the read-only pool is another session) and removed again below.
		t.Cleanup(func() {
			_, err := admin.Exec(context.Background(), `DELETE FROM offers WHERE id LIKE 'o-bk-%'; DELETE FROM raw_products WHERE id LIKE 'raw-bk-%';
DELETE FROM canonical_products WHERE id LIKE 'bk-%'; DELETE FROM categories WHERE id LIKE 'bk-%'`)
			if err != nil {
				t.Error("basket fixture cleanup failed")
			}
		})
		// Weighted rows are MAGNUM offers with rawPayload.isWeighted = true (offer_price_basis), priced per 1 kg.
		if _, err := admin.Exec(ctx, `INSERT INTO categories (id,slug,name,"filterSchema") VALUES ('bk-veg','vegetables','Овощи',NULL),('bk-dairy','dairy','Кисломолочные',NULL),('bk-eggs','eggs','Яйца',NULL);
INSERT INTO canonical_products (id,name,brand,"categoryId",attributes) VALUES
('bk-mandarin','Мандарин Fixture',NULL,'bk-veg','{}'),
('bk-mandarin-pack','Мандарин Fixture в сетке',NULL,'bk-veg','{}'),
('bk-cherry','Томаты черри Fixture',NULL,'bk-veg','{}'),
('bk-tomato','ТОМАТЫ розовые',NULL,'bk-veg','{}'),
('bk-butter','Масло сливочное Fixture 72,5% 180 г',NULL,'bk-dairy','{"weightGrams":180,"fatPercent":72.5}'),
('bk-butter200','Масло сливочное Fixture 82,5% 200 г',NULL,'bk-dairy','{"weightGrams":200,"fatPercent":82.5}'),
('bk-lowfat','Масло сливочное Fixture 61% 180 г',NULL,'bk-dairy','{"weightGrams":180,"fatPercent":61}'),
('bk-nofat','Масло сливочное Fixture 180 г',NULL,'bk-dairy','{"weightGrams":180}'),
('bk-badfat','Масло сливочное Fixture жирное 180 г',NULL,'bk-dairy','{"weightGrams":180,"fatPercent":"abc"}'),
('bk-badsize','Масло сливочное Fixture 72,5%',NULL,'bk-dairy','{"weightGrams":"abc","fatPercent":72.5}'),
('bk-cheese','Сыр Fixture 45% 350 г',NULL,'bk-dairy','{"weightGrams":350,"fatPercent":45}'),
('bk-egg','Яйцо Fixture 10 шт',NULL,'bk-eggs','{}'),
('bk-egg1','Яйцо Fixture',NULL,'bk-eggs','{}');
INSERT INTO raw_products (id,"storeId","sourceProductId","rawName","rawPrice","snapshotId","rawPayload")
SELECT 'raw-'||p.id,s.id,p.id,'Fixture',1,'fixture-internal-v1',jsonb_build_object('isWeighted',p.id IN ('bk-mandarin','bk-cherry','bk-tomato'))
FROM canonical_products p CROSS JOIN stores s WHERE p.id LIKE 'bk-%' AND s.code='MAGNUM';
INSERT INTO offers (id,"canonicalProductId","rawProductId","storeId",price,"inStock","snapshotAt","snapshotId")
SELECT 'o-'||p.id,p.id,'raw-'||p.id,s.id,CASE p.id WHEN 'bk-mandarin' THEN 769 WHEN 'bk-tomato' THEN 1265 WHEN 'bk-butter' THEN 929
 WHEN 'bk-butter200' THEN 1000 WHEN 'bk-cheese' THEN 1999 WHEN 'bk-egg' THEN 737 ELSE 1 END,true,'2026-10-01 10:00:00','fixture-internal-v1'
FROM canonical_products p CROSS JOIN stores s WHERE p.id LIKE 'bk-%' AND s.code='MAGNUM'`); err != nil {
			t.Fatalf("basket fixture insert failed: %v", err)
		}
		d, err := repo.GetDashboard(ctx)
		if err != nil {
			t.Fatal("non-numeric attribute must not fail the dashboard")
		}
		// 200 g for 1000 is cheaper per gram than 180 g for 929; 1999*400/350 = 2284.57 is rounded.
		want := map[string]string{"basket-ny-mandarins": "bk-mandarin:1538", "basket-ny-tomatoes": "bk-tomato:1265",
			"basket-ny-butter": "bk-butter200:1800", "basket-ny-cheese": "bk-cheese:2285", "basket-ny-eggs": "bk-egg:1474"}
		if b := d.Baskets[0]; b.StoreCode != "MAGNUM" || !reflect.DeepEqual(basketPicks(b), want) || b.Total != 1538+1265+1800+2285+1474 {
			t.Fatalf("%s picks %v total %d", b.StoreCode, basketPicks(b), b.Total)
		}
	})
	t.Run("excluded store has no basket but stays in the summary", func(t *testing.T) {
		t.Cleanup(func() {
			if _, err := admin.Exec(context.Background(), `DELETE FROM offers WHERE id='o-arbuz'; DELETE FROM raw_products WHERE id='raw-arbuz'`); err != nil {
				t.Error("arbuz fixture cleanup failed")
			}
		})
		if _, err := admin.Exec(ctx, `INSERT INTO raw_products (id,"storeId","sourceProductId","rawName","rawPrice","snapshotId") SELECT 'raw-arbuz',id,'1','Fixture',10,'fixture-internal-v1' FROM stores WHERE code='ARBUZ';
INSERT INTO offers (id,"canonicalProductId","rawProductId","storeId",price,"inStock","snapshotAt","snapshotId") SELECT 'o-arbuz','p4','raw-arbuz',id,10,true,'2026-10-01 10:00:00','fixture-internal-v1' FROM stores WHERE code='ARBUZ'`); err != nil {
			t.Fatalf("arbuz fixture insert failed: %v", err)
		}
		d, err := repo.GetDashboard(ctx)
		if err != nil || d.Summary.Stores != 4 || len(d.Baskets) != 3 {
			t.Fatalf("stores %d baskets %d err %v", d.Summary.Stores, len(d.Baskets), err)
		}
	})
	t.Run("restricted role and read-only pool", func(t *testing.T) {
		for _, sql := range []string{`SELECT * FROM raw_products`, `SELECT * FROM product_mappings`} {
			assertDenied(t, pool.Exec, ctx, sql, "42501")
		}
		adminRO, err := postgres.OpenReadOnly(ctx, value)
		if err != nil {
			t.Fatal(err)
		}
		defer adminRO.Close()
		assertDenied(t, adminRO.Exec, ctx, `UPDATE stores SET name=name`, "25006")
		var readOnly string
		if err := pool.QueryRow(ctx, `SHOW default_transaction_read_only`).Scan(&readOnly); err != nil || readOnly != "on" {
			t.Fatal("pool read-only policy")
		}
		// Prove role permissions independently of read-only transaction policy.
		role, err := pgx.Connect(ctx, apiURL)
		if err != nil {
			t.Fatal("restricted role connect")
		}
		defer role.Close(context.Background())
		for _, sql := range []string{`UPDATE stores SET name=name`, `DELETE FROM stores WHERE false`, `INSERT INTO stores(id,code,name) VALUES('bad','STORE_A','bad')`, `CREATE TABLE public.bad(id int)`, `ALTER TABLE stores ADD COLUMN bad int`} {
			assertDenied(t, role.Exec, ctx, sql, "42501")
		}
	})
}

func assertDenied(t *testing.T, exec func(context.Context, string, ...any) (pgconn.CommandTag, error), ctx context.Context, sql, code string) {
	t.Helper()
	_, err := exec(ctx, sql)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != code {
		t.Fatal("expected explicit privilege/read-only denial, not an empty set or unrelated error")
	}
}

func TestBootstrapFailsClosed(t *testing.T) {
	value := os.Getenv("TEST_DATABASE_URL")
	if value == "" {
		t.Skip("explicit local fixture DB required")
	}
	if !localURL(value) {
		t.Fatal("bootstrap test must be local")
	}
	u, _ := url.Parse(value)
	if u.Path != "/part04_fixture" {
		t.Fatal("dedicated fixture database required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	admin, err := pgx.Connect(ctx, value)
	if err != nil {
		t.Fatal("local connect failed")
	}
	defer admin.Close(context.Background())
	bootstrap, err := os.ReadFile(filepath.Join("..", "..", "..", "backend", "prisma", "security", "aktau_api_reader_role.sql"))
	if err != nil {
		t.Fatal(err)
	}
	for _, attribute := range []string{"LOGIN", "BYPASSRLS", "CREATEROLE", "CREATEDB", "SUPERUSER", "REPLICATION", "NOINHERIT"} {
		t.Run(attribute, func(t *testing.T) {
			before := securitySnapshot(t, ctx, admin)
			tx, err := admin.Begin(ctx)
			if err != nil {
				t.Fatal("local transaction failed")
			}
			defer tx.Rollback(context.Background())
			// Isolate the attribute being tested from the new intentional refusal
			// of an already activated reader. All temporary revokes roll back.
			if _, err = tx.Exec(ctx, `REVOKE aktau_api_reader FROM part04_api_login; REVOKE SELECT ON stores,store_locations,categories,canonical_products,offers,snapshots,offer_price_basis FROM aktau_api_reader; REVOKE USAGE ON SCHEMA public FROM aktau_api_reader`); err != nil {
				t.Fatal("local attribute-test isolation failed")
			}
			if _, err = tx.Exec(ctx, string(bootstrap)); err != nil {
				t.Fatal("isolated safe group bootstrap failed")
			}
			if _, err = tx.Exec(ctx, "ALTER ROLE aktau_api_reader "+attribute); err != nil {
				t.Fatal("local negative-test setup failed")
			}
			_, err = tx.Exec(ctx, string(bootstrap))
			var pgErr *pgconn.PgError
			if !errors.As(err, &pgErr) || pgErr.Code != "P0001" {
				t.Fatal("unsafe existing group role accepted")
			}
			if err := tx.Rollback(ctx); err != nil {
				t.Fatal("local attribute-test rollback failed")
			}
			assertSameSnapshot(t, before, securitySnapshot(t, ctx, admin))
		})
	}
}

// basketPicks maps slot slug to "productId:price" for the found positions.
func basketPicks(b dashboard.Basket) map[string]string {
	out := map[string]string{}
	for _, item := range b.Items {
		if item.ProductID != nil {
			out[item.CategorySlug] = fmt.Sprintf("%s:%d", *item.ProductID, *item.Price)
		}
	}
	return out
}
