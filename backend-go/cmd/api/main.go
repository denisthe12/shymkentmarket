package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"

	"adilbaga/backend-go/internal/config"
	"adilbaga/backend-go/internal/gemini"
	"adilbaga/backend-go/internal/httpapi"
	"adilbaga/backend-go/internal/middleware"
	"adilbaga/backend-go/internal/observability"
	"adilbaga/backend-go/internal/postgres"
	"adilbaga/backend-go/internal/redis"
	"adilbaga/backend-go/internal/voice"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	logger := observability.New(os.Stdout, "info")
	if err := run(ctx, os.Getenv); err != nil {
		logger.Error("startup_or_shutdown_failed", "error", err.Error())
		os.Exit(1)
	}
}

func run(ctx context.Context, getenv func(string) string) error {
	c, err := config.Load(getenv)
	if err != nil {
		return err
	}
	logger := observability.New(os.Stdout, c.LogLevel)
	openPool := postgres.OpenReadOnly
	if c.AppEnv == "production" {
		openPool = postgres.OpenProductionReadOnly
		if c.DatabaseProfile == "shymkent" {
			openPool = postgres.OpenShymkentProductionReadOnly
		}
	}
	pool, err := openPool(ctx, c.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	repo := postgres.NewRepository(pool)
	deps := httpapi.Dependencies{DB: pool, Categories: repo, Products: repo, Dashboard: repo, Szpt: postgres.SzptRepository{Repository: repo}}
	if c.VoiceEnabled {
		nlp := voice.NLP{}
		if len(c.GeminiKeys) > 0 {
			nlp.Provider = gemini.New(c.GeminiKeys, c.GeminiModel, logger)
		}
		sessions := redis.New(c.UpstashURL, c.UpstashToken, logger)
		deps.Voice = &voice.Service{Parser: nlp, Sessions: sessions, Categories: repo, Vocabulary: repo, Products: repo, Locations: repo}
	}
	server := httpapi.Server(c, httpapi.Router(c, logger, deps), logger)
	logger.Info("starting", "port", c.Port, "app_env", c.AppEnv)
	if !c.ProxyUnixSocket {
		return serve(ctx, server, logger)
	}
	listener, release, err := openProxySocket("/run/shymkent-proxy")
	if err != nil {
		return err
	}
	defer release()
	server.ConnContext = middleware.ProxyConnContext
	return serve(ctx, server, logger, listener)
}

func serve(ctx context.Context, server *http.Server, logger *slog.Logger, listeners ...net.Listener) error {
	tcp, err := net.Listen("tcp", server.Addr)
	if err != nil {
		return errors.New("TCP listener failed")
	}
	listeners = append(listeners, tcp)
	defer func() {
		for _, listener := range listeners {
			_ = listener.Close()
		}
	}()
	errorsCh := make(chan error, len(listeners))
	for _, listener := range listeners {
		go func() { errorsCh <- server.Serve(listener) }()
	}
	var firstErr error
	remaining := len(listeners)
	select {
	case firstErr = <-errorsCh:
		remaining--
	case <-ctx.Done():
	}
	shutdown, cancel := context.WithTimeout(context.Background(), httpapi.ShutdownTimeout)
	defer cancel()
	if err := server.Shutdown(shutdown); err != nil {
		_ = server.Close()
		return errors.New("HTTP shutdown failed")
	}
	for range remaining {
		if err := <-errorsCh; err != nil && !errors.Is(err, http.ErrServerClosed) {
			firstErr = err
		}
	}
	if firstErr != nil && !errors.Is(firstErr, http.ErrServerClosed) {
		return errors.New("HTTP server failed")
	}
	logger.Info("shutdown_complete")
	return nil
}
