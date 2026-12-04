package main

import (
	"context"
	"os"
	"os/signal"
	"syscall"
	"testing"

	"adilbaga/backend-go/internal/catalog"
	"adilbaga/backend-go/internal/config"
	"adilbaga/backend-go/internal/httpapi"
	"adilbaga/backend-go/internal/middleware"
	"adilbaga/backend-go/internal/observability"
)

type edgeFixture struct{}

func (edgeFixture) Ping(context.Context) error { return nil }
func (edgeFixture) ListCategories(context.Context) ([]catalog.Category, error) {
	return []catalog.Category{}, nil
}
func (edgeFixture) GetFilterSchema(context.Context, string) (catalog.FilterSchema, error) {
	return catalog.FilterSchema{}, nil
}

// Run by the disposable Docker smoke. No database or real catalog is used.
func TestProxyFixture(t *testing.T) {
	if os.Getenv("SHYMKENT_EDGE_TEST_FIXTURE") != "1" {
		t.Skip("Docker fixture")
	}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM)
	defer cancel()
	c := config.Config{Port: 8080, RateRPS: 20, RateBurst: 40, ProxyUnixSocket: true}
	logger := observability.New(os.Stdout, "error")
	handler := httpapi.Router(c, logger, httpapi.Dependencies{DB: edgeFixture{}, Categories: edgeFixture{}})
	server := httpapi.Server(c, handler, logger)
	server.ConnContext = middleware.ProxyConnContext
	listener, release, err := openProxySocket("/run/shymkent-proxy")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if err := serve(ctx, server, logger, listener); err != nil {
		t.Fatal(err)
	}
}
