package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"time"

	"adilbaga/backend-go/internal/catalog"
	"adilbaga/backend-go/internal/config"
	"adilbaga/backend-go/internal/dashboard"
	"adilbaga/backend-go/internal/middleware"
	"adilbaga/backend-go/internal/szpt"
	"github.com/go-chi/chi/v5"
)

const (
	ReadHeaderTimeout = 5 * time.Second
	ReadTimeout       = 15 * time.Second
	WriteTimeout      = 20 * time.Second
	IdleTimeout       = 60 * time.Second
	MaxHeaderBytes    = 64 << 10
	ShutdownTimeout   = 10 * time.Second
	// End-to-end acquire/initialization/Ping budget; below the monitor's 8s GET cap.
	ReadinessTimeout = 5 * time.Second
)

type Pinger interface{ Ping(context.Context) error }

type Dependencies struct {
	DB         Pinger
	Categories catalog.CategoryRepository
	Products   catalog.ProductRepository
	Dashboard  dashboard.Repository
	Szpt       szpt.Repository
	Voice      VoiceService
}

func Router(c config.Config, logger *slog.Logger, d Dependencies) http.Handler {
	r := chi.NewRouter()
	tcpLimit := middleware.NewLimiter(c.RateRPS, c.RateBurst).Middleware
	limit := tcpLimit
	if c.ProxyUnixSocket {
		unixLimit := middleware.NewLimiter(c.RateRPS, c.RateBurst).Middleware
		limit = func(next http.Handler) http.Handler {
			unixHandler, tcpHandler := unixLimit(next), tcpLimit(next)
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if middleware.IsProxyConn(r.Context()) {
					unixHandler.ServeHTTP(w, r)
					return
				}
				tcpHandler.ServeHTTP(w, r)
			})
		}
	}
	r.Use(middleware.SecurityHeaders, middleware.RequestID, middleware.NewIPResolver(c.TrustedProxies).Middleware, middleware.AccessLog(logger), middleware.Recover(logger), middleware.Timeout, middleware.Limits, middleware.CORS(c.CORSOrigins), limit)
	r.NotFound(func(w http.ResponseWriter, _ *http.Request) { middleware.WriteError(w, 404) })
	r.MethodNotAllowed(func(w http.ResponseWriter, _ *http.Request) { middleware.WriteError(w, 405) })
	r.Get("/health/live", func(w http.ResponseWriter, _ *http.Request) { health(w, 200, "ok") })
	var readiness readinessGate
	r.Get("/health/ready", func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		ready, err := readiness.check(r.Context(), d.DB)
		if err != nil {
			// Driver errors can contain DSNs, SQL or hostnames. Never log the error.
			logger.WarnContext(r.Context(), "readiness_failed", "error_class", readinessErrorClass(err), "duration_ms", time.Since(start).Milliseconds())
		}
		if !ready {
			health(w, 503, "not_ready")
			return
		}
		health(w, 200, "ready")
	})
	r.Get("/api/categories", d.categories)
	r.Get("/api/categories/{slug}/filters", d.filters)
	r.Get("/api/products", d.products)
	r.Get("/api/products/{id}", d.product)
	r.Get("/api/dashboard", d.dashboard)
	r.Get("/api/szpt", d.szptGroups)
	r.Get("/api/szpt/{group}/products", d.szptProducts)
	rps, burst, concurrency := c.VoiceRateRPS, c.VoiceRateBurst, c.VoiceConcurrency
	if rps == 0 {
		rps = 2
	}
	if burst == 0 {
		burst = 4
	}
	if concurrency == 0 {
		concurrency = 4
	}
	r.Group(func(r chi.Router) {
		r.Use(middleware.VoiceGate(rps, burst, concurrency))
		r.Post("/api/voice/start", d.voiceStart)
		r.Post("/api/voice/continue", d.voiceContinue)
	})
	return r
}

func readinessErrorClass(err error) string {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "context_deadline"
	case errors.Is(err, context.Canceled):
		return "context_cancelled"
	}
	var network net.Error
	if errors.As(err, &network) {
		return "connection_unavailable"
	}
	return "readiness_failed"
}

func health(w http.ResponseWriter, status int, value string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(struct {
		Status string `json:"status"`
	}{value})
}

func Server(c config.Config, handler http.Handler, logger *slog.Logger) *http.Server {
	return &http.Server{Addr: ":" + strconv.Itoa(c.Port), Handler: handler, ReadHeaderTimeout: ReadHeaderTimeout, ReadTimeout: ReadTimeout, WriteTimeout: WriteTimeout, IdleTimeout: IdleTimeout, MaxHeaderBytes: MaxHeaderBytes, ErrorLog: slog.NewLogLogger(logger.Handler(), slog.LevelError)}
}
