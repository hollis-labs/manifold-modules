// Package demo provides disposable loopback HTTP fixtures for Connect clients.
package demo

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"

	"github.com/hollis-labs/manifold-modules/connect"
)

func New() *httptest.Server {
	mux := http.NewServeMux()
	catalog := []connect.Report{
		{Table: "q_llm_cost_daily", Description: "Daily model costs", Key: []string{"source", "provider", "model", "cost_kind"}, Columns: []connect.Column{
			{Name: "day", Type: "date", Nullable: true}, {Name: "source", Type: "text", Nullable: true}, {Name: "provider", Type: "text", Nullable: true}, {Name: "model", Type: "text", Nullable: true}, {Name: "cost_kind", Type: "text", Nullable: true}, {Name: "events", Type: "int8", Nullable: true}, {Name: "cost_usd", Type: "numeric", Nullable: true}, {Name: "input_tokens", Type: "int8", Nullable: true}, {Name: "output_tokens", Type: "int8", Nullable: true}}},
	}
	mux.HandleFunc("GET /v1/queries", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"queries": catalog})
	})
	mux.HandleFunc("GET /v1/tables", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"tables": []connect.Report{{Table: "demo_runs", Description: "Pipeline runs", Key: []string{"id"}, Columns: []connect.Column{{Name: "id", Type: "text"}, {Name: "source", Type: "text"}, {Name: "status", Type: "text"}}}}})
	})
	mux.HandleFunc("GET /v1/rows/demo_runs", func(w http.ResponseWriter, r *http.Request) {
		data := []map[string]string{{"id": "run-185", "source": "build", "status": "done"}, {"id": "run-184", "source": "deploy", "status": "review"}}
		n, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		json.NewEncoder(w).Encode(map[string]any{"rows": data[:min(n, len(data))], "truncated": n < len(data)})
	})
	mux.HandleFunc("GET /v1/queries/q_llm_cost_daily", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		n, _ := strconv.Atoi(q.Get("limit"))
		rows := []map[string]any{}
		for i, cost := range []float64{12.42, 10.85, 14.14, 7.31, 6.62, 8.90, 5.44} {
			day := "2026-12-" + strconv.Itoa(17-i)
			if day < q.Get("from") || q.Get("to") != "" && day > q.Get("to") {
				continue
			}
			rows = append(rows, map[string]any{"day": day, "source": "tachyon", "provider": "demo", "model": "sample", "cost_kind": "estimated", "events": 82 - i*7, "cost_usd": cost, "input_tokens": 154030 - i*5000, "output_tokens": 12450 - i*450})
		}
		json.NewEncoder(w).Encode(map[string]any{"rows": rows[:min(n, len(rows))], "truncated": n < len(rows)})
	})
	tasks := []map[string]any{
		{"id": "DEMO-41", "title": "Review the reporting catalog", "priority": 1, "status": "review"},
		{"id": "DEMO-42", "title": "Connect the daily cost chart", "priority": 2, "status": "doing"},
		{"id": "DEMO-43", "title": "Check the deployment log", "priority": 2, "status": "todo"},
		{"id": "DEMO-44", "title": "Select dashboard sources", "priority": 3, "status": "done"},
		{"id": "DEMO-45", "title": "Verify the hourly export", "priority": 1, "status": "doing"},
		{"id": "DEMO-46", "title": "Group resources by project", "priority": 3, "status": "todo"},
		{"id": "DEMO-47", "title": "Test key rotation on staging", "priority": 2, "status": "review"},
		{"id": "DEMO-48", "title": "Update the runbook", "priority": 3, "status": "done"},
	}
	var mu sync.Mutex
	mux.HandleFunc("GET /api/v1/tasks", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		n, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		start := 0
		if token := r.URL.Query().Get("cursor"); token != "" {
			var err error
			start, err = strconv.Atoi(token)
			if err != nil || start < 0 || start > len(tasks) {
				w.WriteHeader(400)
				return
			}
		}
		end := min(start+n, len(tasks))
		next := ""
		if end < len(tasks) {
			next = strconv.Itoa(end)
		}
		json.NewEncoder(w).Encode(map[string]any{"items": tasks[start:end], "meta": map[string]any{"has_more": next != "", "next_cursor": next}})
	})
	mux.HandleFunc("GET /api/v1/tasks/{id}", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		for _, t := range tasks {
			if t["id"] == r.PathValue("id") {
				json.NewEncoder(w).Encode(t)
				return
			}
		}
		w.WriteHeader(http.StatusNotFound)
	})
	update := func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		var body map[string]string
		key := "title"
		if r.Method == "POST" {
			key = "status"
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || body[key] == "" {
			w.WriteHeader(400)
			return
		}
		for _, row := range tasks {
			if row["id"] == r.PathValue("id") {
				row[key] = body[key]
				json.NewEncoder(w).Encode(row)
				return
			}
		}
		w.WriteHeader(404)
	}
	mux.HandleFunc("PUT /api/v1/tasks/{id}", update)
	mux.HandleFunc("POST /api/v1/tasks/{id}/transition", update)
	resources := []map[string]any{
		{"id": "demo-reports", "name": "Reporting", "project": "shared-services", "type": "process", "connector": "local", "status": "running", "supervisor": "systemd"},
		{"id": "demo-tasks", "name": "Torque", "project": "work", "type": "process", "connector": "local", "status": "running", "supervisor": "systemd"},
		{"id": "demo-sync", "name": "Sync worker", "project": "pipeline", "type": "process", "connector": "local", "status": "stopped", "operator_stopped": true, "supervisor": "systemd"},
		{"id": "demo-events", "name": "Event relay", "project": "shared-services", "type": "process", "connector": "local", "status": "running", "supervisor": "systemd"},
		{"id": "demo-assets", "name": "Asset store", "project": "artifacts", "type": "process", "connector": "local", "status": "running", "supervisor": "systemd"},
		{"id": "demo-node", "name": "Build host", "project": "infrastructure", "type": "server", "connector": "ssh", "status": "unsupervised"},
	}
	mux.HandleFunc("GET /api/resources", func(w http.ResponseWriter, r *http.Request) { json.NewEncoder(w).Encode(resources) })
	mux.HandleFunc("GET /api/resources/{id}/status", func(w http.ResponseWriter, r *http.Request) {
		for _, resource := range resources {
			if resource["id"] == r.PathValue("id") {
				json.NewEncoder(w).Encode(resource)
				return
			}
		}
		w.WriteHeader(http.StatusNotFound)
	})
	return httptest.NewServer(mux)
}
