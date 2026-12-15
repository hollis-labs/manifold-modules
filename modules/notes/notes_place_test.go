package notes

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

func TestNotesBackedByCorePlace(t *testing.T) {
	m := &mod{}
	h := moduletest.Start(t, m)

	root := t.TempDir()
	notesSub := filepath.Join(root, "vault")
	if err := os.MkdirAll(notesSub, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(notesSub, "diagram.txt"), []byte("asset-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}

	pl, err := h.PlaceStore.Add(context.Background(), module.PlaceAdd{ID: "docs", Name: "Docs", Path: root})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.Settings.Set(context.Background(), "place", pl.ID); err != nil {
		t.Fatal(err)
	}
	if err := h.Settings.Set(context.Background(), "folder", "vault"); err != nil {
		t.Fatal(err)
	}

	// Create notes via HTTP API.
	code, body := h.Do(http.MethodPost, "/notes", `{"path":"surface","text":"# Surface\n\nCore places note.\n"}`)
	if code != http.StatusOK || !strings.Contains(body, `"path":"surface.md"`) {
		t.Fatalf("POST /notes = %d: %s", code, body)
	}
	code, body = h.Do(http.MethodPost, "/notes", `{"path":"daily/today","text":"# Today\n\nSee [[Surface]] for details.\n"}`)
	if code != http.StatusOK {
		t.Fatalf("POST /notes daily = %d: %s", code, body)
	}

	// List notes.
	code, body = h.Do(http.MethodGet, "/notes", "")
	if code != http.StatusOK || !strings.Contains(body, "surface.md") || !strings.Contains(body, "daily/today.md") {
		t.Fatalf("GET /notes = %d: %s", code, body)
	}

	// Search notes.
	code, body = h.Do(http.MethodGet, "/search?q=Core+places", "")
	if code != http.StatusOK || !strings.Contains(body, "surface.md") {
		t.Fatalf("GET /search = %d: %s", code, body)
	}

	// Backlinks on surface.md should include daily/today.md.
	code, body = h.Do(http.MethodGet, "/note?path=surface.md", "")
	if code != http.StatusOK || !strings.Contains(body, "daily/today.md") {
		t.Fatalf("GET /note = %d: %s", code, body)
	}

	// Asset serving through core Place.
	code, body = h.Do(http.MethodGet, "/asset?path=diagram.txt", "")
	if code != http.StatusOK || body != "asset-bytes" {
		t.Fatalf("GET /asset = %d: %q", code, body)
	}

	// POST /locate resolves a file inside the configured place + subpath directly.
	code, body = h.Do(http.MethodPost, "/locate", `{"place":"docs","path":"vault/surface.md"}`)
	if code != http.StatusOK {
		t.Fatalf("POST /locate = %d: %s", code, body)
	}
	var locOut struct{ Path string }
	if err := json.Unmarshal([]byte(body), &locOut); err != nil || locOut.Path != "surface.md" {
		t.Fatalf("locate decoded = %+v, err=%v", locOut, err)
	}

	// Rename + delete to trash.
	code, body = h.Do(http.MethodPost, "/rename", `{"from":"surface.md","to":"core-places.md"}`)
	if code != http.StatusOK || !strings.Contains(body, "core-places.md") {
		t.Fatalf("POST /rename = %d: %s", code, body)
	}
	code, body = h.Do(http.MethodDelete, "/note?path=core-places.md", "")
	if code != http.StatusOK || !strings.Contains(body, ".trash/") {
		t.Fatalf("DELETE /note = %d: %s", code, body)
	}
}

func TestNotesPlacePrefixInFolderSetting(t *testing.T) {
	m := &mod{}
	h := moduletest.Start(t, m)

	root := t.TempDir()
	if _, err := h.PlaceStore.Add(context.Background(), module.PlaceAdd{ID: "remote-notes", Name: "Notes", Path: root}); err != nil {
		t.Fatal(err)
	}
	if err := h.Settings.Set(context.Background(), "folder", "place:remote-notes"); err != nil {
		t.Fatal(err)
	}
	code, body := h.Do(http.MethodPost, "/notes", `{"path":"welcome","text":"# Welcome\n\nHi\n"}`)
	if code != http.StatusOK || !strings.Contains(body, "welcome.md") {
		t.Fatalf("POST /notes via place: prefix = %d: %s", code, body)
	}
}
