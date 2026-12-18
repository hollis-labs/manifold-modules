package management

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

// FileStore is a local, single-instance settings backend. Use an app-owned
// directory. The adjacent advisory lock coordinates competing local writers.
type FileStore string

const maxSettings = 16 << 20

func (f FileStore) Load() ([]byte, error) {
	path := string(f)
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil || !info.Mode().IsRegular() {
		return nil, ErrStore
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	b, err := io.ReadAll(io.LimitReader(file, maxSettings+1))
	if err != nil || len(b) == 0 || len(b) > maxSettings {
		return nil, ErrStore
	}
	return b, nil
}

func (f FileStore) CompareAndSwap(previous, next []byte) error {
	if len(next) == 0 || len(next) > maxSettings {
		return ErrStore
	}
	path := string(f)
	lock, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	current, err := f.Load()
	if err != nil {
		return err
	}
	if !bytes.Equal(current, previous) {
		return ErrConflict
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".connect-settings-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err = tmp.Write(next); err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
