package chat

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"time"
)

// In supervised Linux deployments, bind credentials to the service user,
// machine, and connection. Never fall back to plaintext on encryption failure.
func connectionCredential(ctx context.Context, id, op string, data []byte) ([]byte, error) {
	switch os.Getenv("SURFACE_CHAT_TOKEN_STORE") {
	case "":
		return data, nil
	case "systemd":
		ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "/usr/bin/systemd-creds", "--user", "--name=chat."+id, op, "-", "-")
		cmd.Stdin = bytes.NewReader(data)
		return cmd.Output()
	default:
		return nil, errors.New("unsupported chat token store")
	}
}
