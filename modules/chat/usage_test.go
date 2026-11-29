package chat

import (
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/hollis-labs/surface/module/moduletest"
)

// Session usage is priced per model at the catalog's rates, and its runtime's subscription
// window comes with the seat's share of the seat host's use in it.
func TestUsagePricedAndSubscription(t *testing.T) {
	var catalogCalls int
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/sessions/s1/usage":
			_, _ = w.Write([]byte(`{"turns":2,"adapter":"claude","input_tokens":10,"output_tokens":100,"models":[
				{"model":"claude-opus-5-5","turns":2,"input_tokens":1000000,"output_tokens":100000,"cache_read_tokens":2000000,"cache_write_tokens":0},
				{"model":"mystery-1","turns":1,"input_tokens":5}]}`))
		case "/usage":
			if !strings.HasPrefix(r.URL.Query().Get("since"), "2026-11-23T03:00:00") {
				t.Errorf("window start: %q", r.URL.Query().Get("since"))
			}
			_, _ = w.Write([]byte(`{"seats":{
				"skills":{"turns":1,"adapter":"claude","models":[{"model":"claude-opus-5-5","output_tokens":100000}]},
				"other":{"turns":1,"adapter":"claude","models":[{"model":"claude-opus-5-5","output_tokens":300000}]},
				"coder":{"turns":1,"adapter":"codex","models":[{"model":"gpt-6.2-sol","output_tokens":999999}]}}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer host.Close()
	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer gwkey" || r.URL.Path != "/v1/catalog" {
			w.WriteHeader(401)
			return
		}
		catalogCalls++
		switch r.URL.Query().Get("model") {
		case "claude-opus-5-5":
			_, _ = w.Write([]byte(`{"status":{"source":"models.dev"},"models":[{"id":"claude-opus-5-5","cost":{"input":4,"output":20,"cache_read":0.2,"cache_write":5}}]}`))
		case "gpt-6.2-sol":
			_, _ = w.Write([]byte(`{"models":[{"id":"gpt-6.2-sol","cost":{"input":2,"output":10}}]}`))
		default:
			_, _ = w.Write([]byte(`{"models":[]}`))
		}
	}))
	defer gw.Close()
	um := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer umkey" || r.URL.Path != "/capacity" {
			w.WriteHeader(401)
			return
		}
		_, _ = w.Write([]byte(`{"entries":[
			{"provider":"anthropic","account_id":"claude-personal","account_label":"Claude","plan":"max","billing_type":"subscription","model_group":"Fable","constraining_window_id":"weekly_all","windows":[{"id":"weekly_all","window_seconds":604800,"used_percent":4,"resets_at":"2026-11-30T03:00:00Z"}]},
			{"provider":"anthropic","account_id":"claude-personal","account_label":"Claude","plan":"max","billing_type":"subscription","model_group":"all","constraining_window_id":"weekly_all","windows":[{"id":"five_hour","window_seconds":18000,"used_percent":1,"resets_at":"2026-11-28T20:00:00Z"},{"id":"weekly_all","window_seconds":604800,"used_percent":4,"resets_at":"2026-11-30T03:00:00Z"}]},
			{"provider":"anthropic-work","billing_type":"api","model_group":"all","windows":[]}]}`))
	}))
	defer um.Close()
	dir := t.TempDir()
	write := func(name, v string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(v+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	h := moduletest.Start(t, &mod{})
	ctx := t.Context()
	_ = h.Settings.Set(ctx, settingURL, host.URL)
	_ = h.Settings.Set(ctx, settingKeyFile, "")

	// Unconfigured: usage still comes, unpriced, with no subscription.
	code, body := h.Do("GET", "/usage/sessions/s1?seat=skills", "")
	if code != 200 || !strings.Contains(body, `"priced":false`) || strings.Contains(body, `"subscription"`) {
		t.Fatalf("unconfigured: %d %s", code, body)
	}

	_ = h.Settings.Set(ctx, settingGatewayURL, gw.URL)
	_ = h.Settings.Set(ctx, settingGatewayKeyFile, write("gw", "gwkey"))
	_ = h.Settings.Set(ctx, settingUsageURL, um.URL)
	_ = h.Settings.Set(ctx, settingUsageKeyFile, write("um", "umkey"))
	code, body = h.Do("GET", "/usage/sessions/s1?seat=skills", "")
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	var got struct {
		API struct {
			USD    *float64 `json:"usd"`
			Priced bool     `json:"priced"`
			Models []struct {
				Model string   `json:"model"`
				USD   *float64 `json:"usd"`
			} `json:"models"`
		} `json:"api_equivalent"`
		Sub *struct {
			Account   string   `json:"account"`
			SeatShare *float64 `json:"seat_share"`
			Window    struct {
				ID string `json:"id"`
			} `json:"window"`
		} `json:"subscription"`
	}
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatal(err)
	}
	// 1M in × $4 + 0.1M out × $20 + 2M cache read × $0.2 = 4 + 2 + 0.4
	if !got.API.Priced || got.API.USD == nil || math.Abs(*got.API.USD-6.4) > 1e-9 || got.API.Models[1].USD != nil {
		t.Fatalf("priced: %s", body)
	}
	if got.Sub == nil || got.Sub.Account != "Claude" || got.Sub.Window.ID != "weekly_all" || got.Sub.SeatShare == nil || math.Abs(*got.Sub.SeatShare-0.25) > 1e-9 {
		t.Fatalf("subscription (codex use must not count toward Claude's): %s", body)
	}

	// Seats are priced too, and prices are cached.
	before := catalogCalls
	code, body = h.Do("GET", "/usage/seats?since=2026-11-23T03:00:00Z", "")
	if code != 200 || !strings.Contains(body, `"coder"`) || catalogCalls != before+0 && catalogCalls != before+1 {
		t.Fatalf("seats: %d %s (catalog %d→%d)", code, body, before, catalogCalls)
	}
	code, body = h.Do("GET", "/usage/subscriptions", "")
	if code != 200 || strings.Contains(body, "anthropic-work") || !strings.Contains(body, "claude-personal") {
		t.Fatalf("subscriptions: %d %s", code, body)
	}
}
