package handlers

import (
	"database/sql"

	"github.com/gin-gonic/gin"
	"github.com/gitduppy/gitduppy/internal/database"
	"github.com/gitduppy/gitduppy/internal/metrics"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// MetricsHandler handles Prometheus metrics requests.
type MetricsHandler struct {
	registry *prometheus.Registry
}

// NewMetricsHandler creates a new metrics handler with registered metrics.
func NewMetricsHandler() *MetricsHandler {
	registry := prometheus.NewRegistry()
	metrics.Register(registry)
	// Expose the database connection-pool stats, read live on each scrape.
	registry.MustRegister(metrics.NewDBStatsCollector(dbPoolStats))
	return &MetricsHandler{
		registry: registry,
	}
}

// dbPoolStats reports the current database connection-pool statistics for the
// Prometheus collector, or ok=false when the pool is not available.
func dbPoolStats() (sql.DBStats, bool) {
	db := database.GetDB()
	if db == nil {
		return sql.DBStats{}, false
	}
	sqlDB, err := db.DB()
	if err != nil {
		return sql.DBStats{}, false
	}
	return sqlDB.Stats(), true
}

// GetRegistry returns the Prometheus registry.
func (h *MetricsHandler) GetRegistry() *prometheus.Registry {
	return h.registry
}

// MetricsHandlerFunc returns a gin handler that serves Prometheus metrics.
func (h *MetricsHandler) MetricsHandlerFunc() gin.HandlerFunc {
	handler := promhttp.HandlerFor(h.registry, promhttp.HandlerOpts{
		EnableOpenMetrics: true,
	})

	return func(c *gin.Context) {
		handler.ServeHTTP(c.Writer, c.Request)
	}
}

// GetMetrics handles GET /metrics.
func (h *MetricsHandler) GetMetrics(c *gin.Context) {
	handler := promhttp.HandlerFor(h.registry, promhttp.HandlerOpts{
		EnableOpenMetrics: true,
	})
	handler.ServeHTTP(c.Writer, c.Request)
}
