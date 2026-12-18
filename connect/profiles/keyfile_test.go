package profiles

import (
	"crypto/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWriteKeyFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "app.key")
	t.Setenv("KEY_PATH", path)
	first, second := "key_"+rand.Text(), "key_"+rand.Text()
	for _, key := range []string{first, second} {
		if err := WriteKeyFile(t.Context(), "", "KEY_PATH", strings.NewReader(key+"\n")); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(path)
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatal("key file not private", err)
		}
		if b, _ := os.ReadFile(path); string(b) != key {
			t.Fatal("unexpected key file content")
		}
	}
	for _, bad := range []string{"", " ", "two words"} {
		if WriteKeyFile(t.Context(), "", "KEY_PATH", strings.NewReader(bad)) == nil {
			t.Fatal("wrote an empty or malformed key")
		}
	}
	if b, _ := os.ReadFile(path); string(b) != second {
		t.Fatal("a refused write changed the key")
	}
	if WriteKeyFile(t.Context(), "", "file://not/a/variable", strings.NewReader(first)) == nil {
		t.Fatal("accepted a non-variable reference")
	}
	t.Setenv("KEY_PATH", "")
	if WriteKeyFile(t.Context(), "", "KEY_PATH", strings.NewReader(first)) == nil {
		t.Fatal("accepted an unset key path")
	}
	link := filepath.Join(dir, "link.key")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KEY_PATH", link)
	if WriteKeyFile(t.Context(), "", "KEY_PATH", strings.NewReader(first)) == nil {
		t.Fatal("replaced a symlink")
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 2 {
		t.Fatal("temporary files left behind", len(entries))
	}
}
