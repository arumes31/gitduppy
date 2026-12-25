package handlers

import (
	"html/template"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
)

// Regression: the raw :id and :sha segments reached app.js, which builds API
// paths and innerHTML from them, so an encoded payload in a link ran as script.
func TestRepoPagesRejectInvalidIDs(t *testing.T) {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.SetHTMLTemplate(template.Must(template.New("repo_detail.html").Parse(`{{.repoID}}{{define "repo_commit.html"}}{{.repoID}} {{.sha}}{{end}}`)))
	h := NewWebHandler("test")
	r.GET("/repos/:id", h.RepoDetail)
	r.GET("/repos/:id/commit/:sha", h.RepoCommit)

	const id = "0b5c2f5e-7a4b-4c53-9a57-6a4f0f0c8f11"
	for path, want := range map[string]int{
		"/repos/" + id:                      http.StatusOK,
		"/repos/" + id + "/commit/b2f0529c": http.StatusOK,
		"/repos/" + id + "%5Ccommits%3Fx=%22%3E%3Cimg%20src=x%20onerror=alert(1)%3E": http.StatusNotFound,
		"/repos/" + id + "/commit/%22%3E%3Cimg%3E":                                   http.StatusNotFound,
		"/repos/not-a-uuid/commit/b2f0529c":                                          http.StatusNotFound,
	} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, http.NoBody))
		if w.Code != want {
			t.Errorf("GET %s: got %d, want %d", path, w.Code, want)
		}
	}
}
