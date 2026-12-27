package chat

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Usage priced, and the owner's subscriptions beside it.
//
// The seat host counts every turn's tokens per model (GET /sessions/{id}/usage, GET
// /usage?since). This file prices them at API rates from llm-gateway's catalog (GET
// /v1/catalog: models.dev prices, the portfolio's one price table) and reads the owner's
// subscription windows from usage-monitor (GET /capacity). Both keys stay server-side.
//
// The agents run on subscriptions, so the API price is what the same tokens would have cost,
// not a bill. Subscription windows are account-wide (other use of the account counts too);
// a seat's share is its part of the seat host's own API-equivalent use in the window, an
// estimate the reply labels as such.
//
// Routes (under /api/m/chat):
//
//	GET /usage/sessions/{id}?seat=S   the session's usage, priced, and its runtime's subscription
//	GET /usage/seats?since=T          every seat's usage since T, priced
//	GET /usage/subscriptions          the owner's subscription windows

const (
	settingGatewayURL     = "gateway_url"
	settingGatewayKeyFile = "gateway_key_file"
	settingUsageURL       = "usage_monitor_url"
	settingUsageKeyFile   = "usage_monitor_key_file"
	priceTTL              = time.Hour
	capacityTTL           = time.Minute
	upstreamTimeout       = 8 * time.Second
)

// hostUsage is the seat host's usage reply (seat-host internal/host/usage.go).
type hostUsage struct {
	Turns       int           `json:"turns"`
	Cost        *float64      `json:"cost"`
	TurnCost    *float64      `json:"turn_cost"`
	Currency    string        `json:"currency,omitempty"`
	ContextUsed int64         `json:"context_used,omitempty"`
	ContextSize int64         `json:"context_size,omitempty"`
	Input       int64         `json:"input_tokens"`
	Output      int64         `json:"output_tokens"`
	CacheRead   int64         `json:"cache_read_tokens"`
	CacheWrite  int64         `json:"cache_write_tokens"`
	LastRunAt   string        `json:"last_run_at,omitempty"`
	Adapter     string        `json:"adapter,omitempty"`
	Models      []modelTokens `json:"models,omitempty"`
}

type modelTokens struct {
	Model      string `json:"model"`
	Turns      int    `json:"turns"`
	Input      int64  `json:"input_tokens"`
	Output     int64  `json:"output_tokens"`
	CacheRead  int64  `json:"cache_read_tokens"`
	CacheWrite int64  `json:"cache_write_tokens"`
}

// rates are USD per million tokens; a nil rate is unknown.
type rates struct {
	Input      *float64 `json:"input"`
	Output     *float64 `json:"output"`
	CacheRead  *float64 `json:"cache_read"`
	CacheWrite *float64 `json:"cache_write"`
}

// pricedModel is one model's API-equivalent cost.
type pricedModel struct {
	modelTokens
	USD    *float64 `json:"usd"`
	Rates  *rates   `json:"rates,omitempty"`
	Source string   `json:"source,omitempty"`
	// Partial is set when some of the tokens had no known rate and were left out.
	Partial bool `json:"partial,omitempty"`
}

// apiEquivalent is what a usage would have cost at API prices.
type apiEquivalent struct {
	USD    *float64      `json:"usd"`
	Models []pricedModel `json:"models"`
	// Priced is false when no model had a price (no gateway configured, or unknown models).
	Priced bool   `json:"priced"`
	Error  string `json:"error,omitempty"`
	Basis  string `json:"basis"`
}

type priceEntry struct {
	r      *rates
	source string
	at     time.Time
}

type capacityEntry struct {
	Provider             string           `json:"provider"`
	AccountID            string           `json:"account_id"`
	AccountLabel         string           `json:"account_label"`
	Plan                 string           `json:"plan,omitempty"`
	BillingType          string           `json:"billing_type"`
	ModelGroup           string           `json:"model_group"`
	Available            *bool            `json:"available"`
	ConstrainingWindowID string           `json:"constraining_window_id,omitempty"`
	EffectiveRemaining   *float64         `json:"effective_remaining_percent"`
	Windows              []capacityWindow `json:"windows"`
	Freshness            json.RawMessage  `json:"freshness,omitempty"`
}

type capacityWindow struct {
	ID               string   `json:"id"`
	Kind             string   `json:"kind"`
	Group            string   `json:"group"`
	Unit             string   `json:"unit"`
	WindowSeconds    *int64   `json:"window_seconds"`
	UsedPercent      *float64 `json:"used_percent"`
	RemainingPercent *float64 `json:"remaining_percent"`
	ResetsAt         string   `json:"resets_at,omitempty"`
	Active           *bool    `json:"active,omitempty"`
}

type usageCache struct {
	mu       sync.Mutex
	prices   map[string]priceEntry
	capacity []capacityEntry
	capAt    time.Time
}

// adapterProviders maps a seat-host adapter to the usage-monitor provider of its subscription.
var adapterProviders = map[string]string{"claude": "anthropic", "codex": "openai", "agy": "antigravity"}

func (m *mod) mountUsage() {
	m.uc = &usageCache{prices: map[string]priceEntry{}}
	m.h.Handle("GET /usage/sessions/{id}", http.HandlerFunc(m.sessionUsage))
	m.h.Handle("GET /usage/seats", http.HandlerFunc(m.seatsUsage))
	m.h.Handle("GET /usage/subscriptions", http.HandlerFunc(m.subscriptions))
}

func (m *mod) sessionUsage(w http.ResponseWriter, r *http.Request) {
	var u hostUsage
	if err := m.hostGet(r.Context(), r.PathValue("source"), "/sessions/"+url.PathEscape(r.PathValue("id"))+"/usage", &u); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"code": "seat_host", "message": err.Error()})
		return
	}
	out := map[string]any{"usage": u, "api_equivalent": m.price(r.Context(), u.Models)}
	if id := r.PathValue("source"); id == "" || id == m.primaryID() {
		if sub := m.subscriptionFor(r.Context(), u.Adapter, strings.TrimSpace(r.URL.Query().Get("seat"))); sub != nil {
			out["subscription"] = sub
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (m *mod) seatsUsage(w http.ResponseWriter, r *http.Request) {
	since := strings.TrimSpace(r.URL.Query().Get("since"))
	seats, err := m.hostSeatsUsage(r.Context(), r.PathValue("source"), since)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"code": "seat_host", "message": err.Error()})
		return
	}
	out := map[string]any{}
	for id, u := range seats {
		out[id] = map[string]any{"usage": u, "api_equivalent": m.price(r.Context(), u.Models)}
	}
	writeJSON(w, http.StatusOK, map[string]any{"since": since, "seats": out})
}

func (m *mod) subscriptions(w http.ResponseWriter, r *http.Request) {
	entries, err := m.capacityEntries(r.Context())
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"configured": !errorsIsNotConfigured(err), "error": err.Error(), "subscriptions": []any{}})
		return
	}
	subs := []capacityEntry{}
	for _, e := range entries {
		if e.BillingType == "subscription" {
			subs = append(subs, e)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"configured": true, "subscriptions": subs})
}

// subscription is a runtime's subscription window and a seat's estimated share of it.
type subscription struct {
	Account string         `json:"account"`
	Plan    string         `json:"plan,omitempty"`
	Window  capacityWindow `json:"window"`
	// SeatShare is the seat's part (0..1) of the seat host's API-equivalent use in the
	// window: an estimate, since the account's other use is not seen here.
	SeatShare *float64 `json:"seat_share,omitempty"`
	// SeatUSD is the seat's API-equivalent use in the window.
	SeatUSD *float64 `json:"seat_usd,omitempty"`
	Basis   string   `json:"basis"`
}

func (m *mod) subscriptionFor(ctx context.Context, adapter, seat string) *subscription {
	provider := adapterProviders[adapter]
	if provider == "" {
		return nil
	}
	entries, err := m.capacityEntries(ctx)
	if err != nil {
		return nil
	}
	var e *capacityEntry
	for i := range entries {
		x := &entries[i]
		if x.Provider == provider && x.BillingType == "subscription" && (e == nil || x.ModelGroup == "all") {
			e = x
		}
	}
	if e == nil || len(e.Windows) == 0 {
		return nil
	}
	win := e.Windows[0]
	for _, x := range e.Windows {
		if x.ID == e.ConstrainingWindowID {
			win = x
		}
	}
	sub := &subscription{Account: firstNonEmpty(e.AccountLabel, e.AccountID), Plan: e.Plan, Window: win,
		Basis: "This agent’s share is based on the connected service’s estimated API usage during the account window."}
	if seat == "" || win.WindowSeconds == nil || win.ResetsAt == "" {
		return sub
	}
	reset, err := time.Parse(time.RFC3339Nano, win.ResetsAt)
	if err != nil {
		return sub
	}
	start := reset.Add(-time.Duration(*win.WindowSeconds) * time.Second)
	seats, err := m.hostSeatsUsage(ctx, m.primaryID(), start.UTC().Format(time.RFC3339))
	if err != nil {
		return sub
	}
	var total, mine float64
	for id, u := range seats {
		if u.Adapter != adapter && u.Adapter != "" {
			continue
		}
		p := m.price(ctx, u.Models)
		if p.USD == nil {
			continue
		}
		total += *p.USD
		if id == seat {
			mine = *p.USD
		}
	}
	sub.SeatUSD = &mine
	if total > 0 {
		share := mine / total
		sub.SeatShare = &share
	}
	return sub
}

// price prices each model's tokens at the gateway's catalog rates.
func (m *mod) price(ctx context.Context, models []modelTokens) apiEquivalent {
	out := apiEquivalent{Models: []pricedModel{}, Basis: "API list prices (llm-gateway catalog, models.dev) for the same tokens; base rates, long-context tiers not applied."}
	var total float64
	for _, mt := range models {
		pm := pricedModel{modelTokens: mt}
		r, source, err := m.modelRates(ctx, mt.Model)
		if err != nil && out.Error == "" {
			out.Error = err.Error()
		}
		if r != nil {
			usd, partial := cost(mt, r)
			pm.USD, pm.Rates, pm.Source, pm.Partial = &usd, r, source, partial
			total += usd
			out.Priced = true
		}
		out.Models = append(out.Models, pm)
	}
	if out.Priced {
		out.USD = &total
	}
	return out
}

// cost is the USD for the tokens; partial when a token kind with tokens has no rate. Cache
// reads and writes without a rate of their own are left out (not priced as input).
func cost(mt modelTokens, r *rates) (float64, bool) {
	usd, partial := 0.0, false
	add := func(n int64, rate *float64) {
		if n == 0 {
			return
		}
		if rate == nil {
			partial = true
			return
		}
		usd += float64(n) / 1e6 * *rate
	}
	add(mt.Input, r.Input)
	add(mt.Output, r.Output)
	add(mt.CacheRead, r.CacheRead)
	add(mt.CacheWrite, r.CacheWrite)
	return usd, partial
}

// modelRates is the catalog's price for a model, cached for an hour (a miss, too).
func (m *mod) modelRates(ctx context.Context, model string) (*rates, string, error) {
	model = strings.TrimSpace(model)
	if model == "" {
		return nil, "", nil
	}
	m.uc.mu.Lock()
	if e, ok := m.uc.prices[model]; ok && time.Since(e.at) < priceTTL {
		m.uc.mu.Unlock()
		return e.r, e.source, nil
	}
	m.uc.mu.Unlock()
	base, key, err := m.service(settingGatewayURL, settingGatewayKeyFile)
	if err != nil {
		return nil, "", err
	}
	var reply struct {
		Models []struct {
			ID   string `json:"id"`
			Cost rates  `json:"cost"`
		} `json:"models"`
		Status struct {
			Source string `json:"source"`
		} `json:"status"`
	}
	if err := getJSON(ctx, base+"/v1/catalog?model="+url.QueryEscape(model), key, &reply); err != nil {
		return nil, "", fmt.Errorf("price catalog: %w", err)
	}
	var r *rates
	for _, x := range reply.Models {
		if x.ID == model && (x.Cost.Input != nil || x.Cost.Output != nil) {
			c := x.Cost
			r = &c
			break
		}
	}
	source := firstNonEmpty(reply.Status.Source, "llm-gateway catalog")
	m.uc.mu.Lock()
	m.uc.prices[model] = priceEntry{r: r, source: source, at: time.Now()}
	m.uc.mu.Unlock()
	return r, source, nil
}

func (m *mod) capacityEntries(ctx context.Context) ([]capacityEntry, error) {
	m.uc.mu.Lock()
	if m.uc.capacity != nil && time.Since(m.uc.capAt) < capacityTTL {
		c := m.uc.capacity
		m.uc.mu.Unlock()
		return c, nil
	}
	m.uc.mu.Unlock()
	base, key, err := m.service(settingUsageURL, settingUsageKeyFile)
	if err != nil {
		return nil, err
	}
	var reply struct {
		Entries []capacityEntry `json:"entries"`
	}
	if err := getJSON(ctx, base+"/capacity", key, &reply); err != nil {
		return nil, fmt.Errorf("usage-monitor: %w", err)
	}
	m.uc.mu.Lock()
	m.uc.capacity, m.uc.capAt = reply.Entries, time.Now()
	m.uc.mu.Unlock()
	return reply.Entries, nil
}

func (m *mod) hostSeatsUsage(ctx context.Context, source, since string) (map[string]hostUsage, error) {
	path := "/usage"
	if since != "" {
		path += "?since=" + url.QueryEscape(since)
	}
	var reply struct {
		Seats map[string]hostUsage `json:"seats"`
	}
	if err := m.hostGet(ctx, source, path, &reply); err != nil {
		return nil, err
	}
	return reply.Seats, nil
}

// hostGet reads a seat-host route with the host's token.
func (m *mod) hostGet(ctx context.Context, source, path string, into any) error {
	u, token, kind, err := m.sourceTarget(ctx, source)
	if kind == "app" || exoKind(kind) {
		return errSourceUnavailable
	}
	if err != nil {
		return err
	}
	return getJSONAs(ctx, strings.TrimRight(u.String(), "/")+path, token, m.consumer(), into)
}

// errUsageNotConfigured: the service's key file is not set.
type errUsageNotConfigured struct{ setting string }

func (e errUsageNotConfigured) Error() string {
	return "not configured: set chat." + e.setting
}

func errorsIsNotConfigured(err error) bool {
	_, ok := err.(errUsageNotConfigured) //nolint:errorlint // returned unwrapped
	return ok
}

// service is a usage service's base URL and key; off until both are set.
func (m *mod) service(urlSetting, keySetting string) (string, string, error) {
	cfg := m.h.Config()
	base := strings.TrimRight(strings.TrimSpace(cfg.String(urlSetting)), "/")
	if base == "" {
		return "", "", errUsageNotConfigured{urlSetting}
	}
	f := strings.TrimSpace(cfg.String(keySetting))
	if f == "" {
		return "", "", errUsageNotConfigured{keySetting}
	}
	if strings.HasPrefix(f, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			f = filepath.Join(home, f[2:])
		}
	}
	b, err := os.ReadFile(f) //nolint:gosec // owner-configured key file path
	if err != nil {
		return "", "", fmt.Errorf("read chat.%s: %w", keySetting, err)
	}
	if u, err := url.Parse(base); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", "", fmt.Errorf("chat.%s: bad URL %q", urlSetting, base)
	}
	return base, strings.TrimSpace(string(b)), nil
}

func getJSON(ctx context.Context, rawURL, token string, into any) error {
	return getJSONAs(ctx, rawURL, token, "", into)
}

// getJSONAs is getJSON for a Tether host: with this app's consumer identity.
func getJSONAs(ctx context.Context, rawURL, token, consumer string, into any) error {
	ctx, cancel := context.WithTimeout(ctx, upstreamTimeout)
	defer cancel()
	// rawURL is an owner-configured service base (setting) plus an escaped path.
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil) //nolint:gosec // owner-configured URL
	if err != nil {
		return err
	}
	if token != "" {
		req.Header.Set(proxyHeaderAuth, "Bearer "+token)
	}
	if consumer != "" {
		stampConsumerHeader(req.Header, consumer)
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req) //nolint:gosec // owner-configured URL
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		var e struct {
			Message string `json:"message"`
		}
		_ = json.NewDecoder(http.MaxBytesReader(nil, resp.Body, 1<<16)).Decode(&e)
		return fmt.Errorf("%s answered %d %s", hostOf(rawURL), resp.StatusCode, e.Message)
	}
	return json.NewDecoder(http.MaxBytesReader(nil, resp.Body, maxSeatsBody)).Decode(into)
}

func hostOf(raw string) string {
	if u, err := url.Parse(raw); err == nil {
		return u.Host
	}
	return "upstream"
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}
