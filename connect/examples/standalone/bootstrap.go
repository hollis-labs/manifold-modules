package standalone

import (
	"context"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/management"
	"github.com/hollis-labs/substrate/module"
)

// StartConnections runs once after Substrate boot, before accepting requests.
// The caller owns the service and closes it after draining readers.
func StartConnections(ctx context.Context, app *module.App, store management.Store) (*management.Service, []management.StartupIssue, error) {
	cfg, _ := app.Config[app.Name].(map[string]any)
	targets, err := management.TargetsFromConfig(cfg["connect"])
	if err != nil {
		return nil, nil, err
	}
	return management.Bootstrap(ctx, targets, connect.Policy{TTL: 30 * time.Second, MaxEntries: 32}, store)
}
