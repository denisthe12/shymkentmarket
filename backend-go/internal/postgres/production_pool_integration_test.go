//go:build integration

package postgres

import (
	"context"
	"errors"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"adilbaga/backend-go/internal/catalog"
	"adilbaga/backend-go/internal/dashboard"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestLocalProductionIdentity(t *testing.T) {
	value := os.Getenv("PART10_ADMIN_DATABASE_URL")
	if value == "" {
		t.Skip("explicit disposable Part10 identity profile required")
	}
	u, err := url.Parse(value)
	if err != nil || os.Getenv("PART10_DISPOSABLE_CONFIRM") != "1" || u.User == nil || u.User.Username() != "postgres" || u.Path != "/part10_security" || (u.Hostname() != "127.0.0.1" && u.Hostname() != "::1") || u.RawQuery != "sslmode=disable" {
		t.Fatal("refusing non-disposable/non-loopback identity profile")
	}
	c, err := pgx.ParseConfig(value)
	if err != nil || c.Host != u.Hostname() || len(c.Fallbacks) != 0 {
		t.Fatal("invalid local target")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	admin, err := pgx.ConnectConfig(ctx, c)
	if err != nil {
		t.Fatal("local admin connection failed")
	}
	defer admin.Close(context.Background())
	var version int
	if admin.QueryRow(ctx, "SELECT current_setting('server_version_num')::int").Scan(&version) != nil || version < 170000 || version >= 180000 {
		t.Fatal("disposable PostgreSQL17 required")
	}
	var existing int
	if admin.QueryRow(ctx, "SELECT count(*) FROM pg_roles WHERE rolname IN ('aktau_api_runtime','part10_switch')").Scan(&existing) != nil || existing != 0 {
		t.Fatal("identity profile requires absent local probe roles")
	}
	if _, err := admin.Exec(ctx, `CREATE ROLE aktau_api_runtime LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'local-part10-test';
GRANT aktau_api_reader TO aktau_api_runtime WITH ADMIN FALSE, INHERIT TRUE, SET FALSE;
CREATE ROLE part10_switch NOLOGIN`); err != nil {
		t.Fatal("local identity provisioning failed")
	}
	defer func() {
		if _, err := admin.Exec(context.Background(), "DROP ROLE aktau_api_runtime; DROP ROLE part10_switch"); err != nil {
			t.Error("local identity cleanup failed")
		}
	}()
	u.User = url.UserPassword("aktau_api_runtime", "local-part10-test")
	acquire := func(pool *pgxpool.Pool, accepted bool) *pgxpool.Conn {
		t.Helper()
		op, done := context.WithTimeout(ctx, 3*time.Second)
		defer done()
		conn, err := pool.Acquire(op)
		if (err == nil) != accepted {
			if conn != nil {
				conn.Release()
			}
			t.Fatal("unexpected production identity admission")
		}
		if err != nil && strings.Contains(err.Error(), "local-part10-test") {
			t.Fatal("identity error leaked credentials")
		}
		return conn
	}
	pool, err := OpenProductionReadOnly(ctx, u.String())
	if err != nil {
		t.Fatal("production pool creation failed")
	}
	defer pool.Close()
	held := []*pgxpool.Conn{}
	defer func() {
		for _, conn := range held {
			if conn.Conn() != nil {
				_ = conn.Conn().Close(context.Background())
				conn.Release()
			}
		}
	}()
	pids := map[uint32]bool{}
	for range 4 {
		conn := acquire(pool, true)
		pids[conn.Conn().PgConn().PID()] = true
		held = append(held, conn)
		var ro, timeout string
		if conn.QueryRow(ctx, "SHOW default_transaction_read_only").Scan(&ro) != nil || ro != "on" || conn.QueryRow(ctx, "SHOW statement_timeout").Scan(&timeout) != nil || timeout != "5s" {
			t.Fatal("physical session policy missing")
		}
	}
	if len(pids) != 4 {
		t.Fatal("four distinct physical connections required")
	}
	for _, conn := range held {
		_ = conn.Conn().Close(ctx)
		conn.Release()
	}
	held = nil // Released pgxpool handles must not be accessed by deferred cleanup.
	for _, tt := range []struct{ name, change, restore string }{
		{"unsafe bypass", "ALTER ROLE aktau_api_runtime BYPASSRLS", "ALTER ROLE aktau_api_runtime NOBYPASSRLS"},
		{"unsafe create role", "ALTER ROLE aktau_api_runtime CREATEROLE", "ALTER ROLE aktau_api_runtime NOCREATEROLE"},
		{"no inheritance", "ALTER ROLE aktau_api_runtime NOINHERIT", "ALTER ROLE aktau_api_runtime INHERIT"},
		{"role switching", "GRANT aktau_api_reader TO aktau_api_runtime WITH SET TRUE", "GRANT aktau_api_reader TO aktau_api_runtime WITH SET FALSE"},
		{"extra parent", "GRANT part10_switch TO aktau_api_runtime", "REVOKE part10_switch FROM aktau_api_runtime"},
		{"reader inherits another role", "GRANT part10_switch TO aktau_api_reader WITH INHERIT TRUE, SET FALSE", "REVOKE part10_switch FROM aktau_api_reader"},
		{"unexpected ownership", "CREATE TABLE public.part10_owned(id int); ALTER TABLE public.part10_owned OWNER TO aktau_api_runtime", "DROP TABLE public.part10_owned"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if _, err := admin.Exec(ctx, tt.change); err != nil {
				t.Fatal("local unsafe fixture failed")
			}
			defer func() {
				if _, err := admin.Exec(ctx, tt.restore); err != nil {
					t.Error("local fixture restoration failed")
				}
			}()
			acquire(pool, false)
		})
		if t.Failed() {
			return
		}
	}
	conn := acquire(pool, true)
	if pids[conn.Conn().PgConn().PID()] {
		t.Fatal("new physical initialization required")
	}
	conn.Release()
	owner, err := OpenProductionReadOnly(ctx, value)
	if err != nil {
		t.Fatal("lazy owner pool parse failed")
	}
	acquire(owner, false)
	owner.Close()
	development, err := OpenReadOnly(ctx, value)
	if err != nil {
		t.Fatal("explicit local development role failed")
	}
	acquire(development, true).Release()
	development.Close()
}

func TestLocalShymkentIdentity(t *testing.T) {
	adminURL, apiURL := os.Getenv("PART10_SHYMKENT_ADMIN"), os.Getenv("PART10_SHYMKENT_API")
	if adminURL == "" && apiURL == "" {
		t.Skip("explicit disposable Shymkent identity fixture required")
	}
	adminConfig, err := pgx.ParseConfig(adminURL)
	if err != nil || adminConfig.Host != "127.0.0.1" || adminConfig.Database != "shymkent" ||
		adminConfig.User != "postgres" || len(adminConfig.Fallbacks) != 0 || adminConfig.TLSConfig != nil {
		t.Fatal("refusing non-disposable test database")
	}
	apiConfig, err := pgx.ParseConfig(apiURL)
	if err != nil || apiConfig.Host != adminConfig.Host || apiConfig.Port != adminConfig.Port ||
		apiConfig.Database != "shymkent" || apiConfig.User != "shymkent_api" ||
		len(apiConfig.Fallbacks) != 0 || apiConfig.TLSConfig != nil {
		t.Fatal("refusing mismatched test database")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	admin, err := pgx.ConnectConfig(ctx, adminConfig)
	if err != nil {
		t.Fatal("fixture connection failed")
	}
	defer admin.Close(context.Background())
	var disposable bool
	if err := admin.QueryRow(ctx, `SELECT current_database()='shymkent' AND current_user='postgres'
		AND current_setting('server_version_num')::int BETWEEN 170000 AND 179999
		AND NOT EXISTS (SELECT 1 FROM snapshots) AND EXISTS (SELECT 1 FROM pg_database WHERE datname='part10_security')
		AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname='shymkent_api')`).Scan(&disposable); err != nil || !disposable {
		t.Fatal("not the empty CI Shymkent fixture")
	}

	pool, err := OpenShymkentProductionReadOnly(ctx, apiURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	var initialPID uint32
	for range 2 {
		conn, err := pool.Acquire(ctx)
		if err != nil {
			t.Fatal("restricted Shymkent login was rejected")
		}
		pid := conn.Conn().PgConn().PID()
		var readOnly, timeout string
		if pid == initialPID || conn.QueryRow(ctx, "SHOW default_transaction_read_only").Scan(&readOnly) != nil ||
			readOnly != "on" || conn.QueryRow(ctx, "SHOW statement_timeout").Scan(&timeout) != nil || timeout != "5s" {
			t.Error("read-only policy did not hold on a fresh connection")
		}
		initialPID = pid
		repo := NewRepository(conn)
		if _, err := repo.GetDashboard(ctx); !errors.Is(err, dashboard.ErrNotPublished) {
			t.Error("empty database did not report unpublished dashboard")
		}
		if categories, err := repo.ListCategories(ctx); err != nil || categories == nil || len(categories) != 0 {
			t.Error("empty snapshot must have no visible categories")
		}
		if schema, err := repo.GetFilterSchema(ctx, "milk"); err != nil || schema.Filters == nil || len(schema.Filters) != 0 {
			t.Error("known category must have empty filter discovery")
		}
		if products, err := repo.ListProducts(ctx, catalog.ProductQuery{}); err != nil || products == nil || len(products) != 0 {
			t.Error("empty snapshot must have no visible products")
		}
		if _, err := repo.GetProductByID(ctx, "missing"); !errors.Is(err, catalog.ErrNotFound) {
			t.Error("empty product lookup must return not found")
		}
		if groups, err := (SzptRepository{Repository: repo}).ListGroups(ctx); err != nil || groups == nil || len(groups) != 0 {
			t.Error("empty snapshot must have no visible SZPT groups")
		}
		_ = conn.Conn().Close(ctx)
		conn.Release()
	}
	wrong, err := url.Parse(apiURL)
	if err != nil {
		t.Fatal("invalid API test route")
	}
	wrong.Path = "/part10_security"
	checkRefused := func(factory func(context.Context, string) (*pgxpool.Pool, error), value string) {
		t.Helper()
		p, err := factory(ctx, value)
		if err != nil {
			t.Fatal("unexpected URL validation error")
		}
		defer p.Close()
		op, stop := context.WithTimeout(ctx, 2*time.Second)
		defer stop()
		if err := p.Ping(op); err == nil {
			t.Error("unsafe role/database was accepted")
		}
	}
	checkRefused(OpenShymkentProductionReadOnly, wrong.String())
	checkRefused(OpenShymkentProductionReadOnly, adminURL)
	checkRefused(OpenProductionReadOnly, apiURL)
	for _, tc := range []struct{ grant, revoke string }{
		{"GRANT UPDATE(price) ON offers TO shymkent_api", "REVOKE UPDATE(price) ON offers FROM shymkent_api"},
		{"GRANT aktau_api_reader TO shymkent_api WITH SET TRUE", "GRANT aktau_api_reader TO shymkent_api WITH SET FALSE"},
		{"ALTER ROLE shymkent_api BYPASSRLS", "ALTER ROLE shymkent_api NOBYPASSRLS"},
	} {
		if _, err := admin.Exec(ctx, tc.grant); err != nil {
			t.Fatal("failed preparing unsafe fixture")
		}
		checkRefused(OpenShymkentProductionReadOnly, apiURL)
		if _, err := admin.Exec(ctx, tc.revoke); err != nil {
			t.Fatal("failed restoring fixture")
		}
	}
}
