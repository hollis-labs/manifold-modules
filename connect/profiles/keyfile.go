package profiles

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/hollis-labs/manifold-modules/connect"
)

// ReadKey reads one provider key from r. It is bounded and rejects an empty
// or malformed value, so an anonymous credential can never be staged.
func ReadKey(r io.Reader) (string, error) {
	if r == nil {
		return "", connect.ErrInvalid
	}
	b, err := io.ReadAll(io.LimitReader(r, 16<<10+2))
	if err != nil {
		return "", connect.ErrInvalid
	}
	key := strings.TrimSpace(string(b))
	if !validKey(key) {
		return "", connect.ErrInvalid
	}
	return key, nil
}

// WriteKeyFile is the KeyWriter for a local-key profile without a KeySource.
// ref names the environment variable holding the key file path, as at read
// time. The file is replaced atomically with mode 0600 (private temporary file
// in the same directory, sync, rename, directory sync), so a concurrent reader
// sees the previous key or the new one. The directory must exist. A
// non-regular file at the path is refused rather than replaced.
func WriteKeyFile(ctx context.Context, _ string, ref string, secret io.Reader) error {
	return putKeyFile(ctx, ref, secret, true)
}

// CreateKeyFile installs the first key without replacing a file another
// writer supplied during pairing. Requires hard links in the key directory.
func CreateKeyFile(ctx context.Context, _ string, ref string, secret io.Reader) error {
	return putKeyFile(ctx, ref, secret, false)
}

func putKeyFile(ctx context.Context, ref string, secret io.Reader, replace bool) error {
	if !variable.MatchString(ref) {
		return connect.ErrInvalid
	}
	path := os.Getenv(ref)
	if path == "" {
		return errors.New("local key file path is not configured")
	}
	key, err := ReadKey(secret)
	if err != nil {
		return err
	}
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		return errors.New("expected regular local key file")
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".connect-key-*") // created 0600
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err = tmp.Chmod(0600); err == nil {
		if _, err = tmp.WriteString(key); err == nil {
			err = tmp.Sync()
		}
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	if replace {
		err = os.Rename(tmp.Name(), path)
	} else {
		err = os.Link(tmp.Name(), path)
	}
	if err != nil {
		return err
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync() // best effort: the rename is already atomic
		d.Close()
	}
	return nil
}
