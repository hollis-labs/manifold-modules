package files

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

func TestFilesUsesCorePlacesRegistry(t *testing.T) {
	m := &mod{}
	h := moduletest.Start(t, m)
	dir := t.TempDir()

	// Adding a place via core Places immediately shows up in Files.
	added, err := h.PlaceStore.Add(context.Background(), module.PlaceAdd{ID: "shared-docs", Name: "Shared Docs", Path: dir})
	if err != nil {
		t.Fatal(err)
	}

	code, body := h.Do(http.MethodGet, "/places", "")
	if code != http.StatusOK {
		t.Fatalf("GET /places = %d: %s", code, body)
	}
	var listed []Place
	if err := json.Unmarshal([]byte(body), &listed); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, p := range listed {
		if p.ID == added.ID && p.Path == dir {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("core place %q not listed by Files: %+v", added.ID, listed)
	}

	// Adding via Files POST /places writes into core Places.
	dir2 := t.TempDir()
	code, body = h.Do(http.MethodPost, "/places", `{"name":"Second","path":`+mustJSON(t, dir2)+`}`)
	if code != http.StatusOK {
		t.Fatalf("POST /places = %d: %s", code, body)
	}
	if _, err := h.PlaceStore.Get(context.Background(), "second"); err != nil {
		t.Fatalf("expected core PlaceStore to hold \"second\": %v", err)
	}

	// Removing via Files DELETE /places/{id} removes from core Places.
	code, body = h.Do(http.MethodDelete, "/places/second", "")
	if code != http.StatusOK {
		t.Fatalf("DELETE /places/second = %d: %s", code, body)
	}
	if _, err := h.PlaceStore.Get(context.Background(), "second"); err == nil {
		t.Fatalf("expected \"second\" removed from core PlaceStore")
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
