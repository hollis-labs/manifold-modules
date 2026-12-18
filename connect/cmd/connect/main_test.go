package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/hollis-labs/manifold-modules/connect/internal/demo"
)

func buildCLI(t *testing.T) func(...string) []byte {
	dir := t.TempDir()
	exe := filepath.Join(dir, "connect")
	run := func(command string, args ...string) []byte {
		t.Helper()
		out, err := exec.CommandContext(t.Context(), command, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s %v: %v\n%s", command, args, err, out)
		}
		return out
	}
	run("go", "build", "-o", exe, ".")
	return func(args ...string) []byte { t.Helper(); return run(exe, args...) }
}

func TestOfflineGeneration(t *testing.T) {
	dir := t.TempDir()
	cli := buildCLI(t)
	catalog := filepath.Join(dir, "catalog.json")
	if err := os.WriteFile(catalog, cli("catalog"), 0600); err != nil {
		t.Fatal(err)
	}
	client := filepath.Join(dir, "client.go")
	if err := os.WriteFile(client, cli("-catalog", catalog, "generate", "torque.tasks"), 0600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.CommandContext(t.Context(), "go", "test", client).CombinedOutput()
	if err != nil {
		t.Fatalf("generated client: %v\n%s", err, out)
	}
	cli("test", "reporting.queries.q_llm_cost_daily")
	cli("-limit", "1", "read", "reporting.tables.demo_runs")
	cli("-limit", "2", "walk", "torque.tasks")
}

func TestProvisionCLI(t *testing.T) {
	cli := buildCLI(t)
	dir := t.TempDir()
	reports := demo.New()
	defer reports.Close()
	t.Setenv("REPORTS", reports.URL)
	cli("-url-env", "REPORTS", "discover")
	cli("-provider", "reporting", "-url-env", "REPORTS", "inspect")
	cli("-provider", "reporting", "-url-env", "REPORTS", "-sources", "reporting.tables.demo_runs", "provision", filepath.Join(dir, "reports.json"))
	cli("-config", filepath.Join(dir, "reports.json"), "test", "reporting.tables.demo_runs")

	mux := http.NewServeMux()
	mux.HandleFunc("GET /devices", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"items":[{"id":1,"name":"Sample"}]}`))
	})
	mux.HandleFunc("POST /graphql", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Query string }
		if json.NewDecoder(r.Body).Decode(&body) != nil {
			w.WriteHeader(400)
			return
		}
		if strings.Contains(body.Query, "__schema") {
			w.Write([]byte(`{"data":{"__schema":{"queryType":{"name":"Query"},"types":[
 {"name":"Query","fields":[{"name":"tasks","args":[],"type":{"kind":"LIST","ofType":{"kind":"OBJECT","name":"Task"}}}]},
 {"name":"Task","fields":[{"name":"id","type":{"kind":"SCALAR","name":"ID"}},{"name":"title","type":{"kind":"SCALAR","name":"String"}}]}]}}}`))
			return
		}
		w.Write([]byte(`{"data":{"result":[{"id":"a","title":"Task"}]}}`))
	})
	api := httptest.NewServer(mux)
	defer api.Close()
	t.Setenv("DEVICES_URL", api.URL)
	t.Setenv("GRAPHQL_URL", api.URL+"/graphql")
	for provider, source := range map[string]string{"openapi": "rest.devices", "graphql": "graphql.tasks"} {
		template := filepath.Join("..", "..", "examples", "profiles", provider+".json")
		path := filepath.Join(dir, provider+".json")
		cli("-config", template, "provision", path)
		cli("-config", path, "test", source)
	}
}

func TestCerberusDiscoveryWithoutCredentials(t *testing.T) {
	cli := buildCLI(t)
	profile := filepath.Join(t.TempDir(), "inventory.json")
	if err := os.WriteFile(profile, []byte(`{"provider":"cerberus","version":"manifold.connect/v1","url_env":"NO_URL","local_key_ref":"NO_KEY","cerberus_operations":["GET /api/hosts"]}`), 0600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"-builtins"}, {"-config", profile}} {
		var result []struct{ Operation, Scope string }
		if err := json.Unmarshal(cli(append(args, "operations", "cerberus")...), &result); err != nil {
			t.Fatal(err)
		}
		found := false
		for _, item := range result {
			if item.Operation == "GET /api/hosts" && item.Scope == "cerberus.read" {
				found = true
			}
			if args[0] == "-config" && item.Operation != "GET /api/hosts" {
				t.Fatal("unexpected profile operation", item.Operation)
			}
		}
		if !found {
			t.Fatal("missing host discovery")
		}
	}
}
