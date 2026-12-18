package connect

import (
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// The smoke script supplies a private cluster. All writes target a temporary
// table created by this test and dropped when the connection closes.
func TestPostgresLocal(t *testing.T) {
	dsn := os.Getenv("CONNECT_TEST_TEMP_DSN")
	if dsn == "" {
		t.Skip("run sh verify-postgres.sh")
	}
	ctx := t.Context()
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	cfg.MaxConns = 1
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if _, err = pool.Exec(ctx, `create temporary table connect_trial(id bigint primary key,title text not null);insert into connect_trial values (10,'One'),(42,'Two')`); err != nil {
		t.Fatal(err)
	}
	var schema string
	if err = pool.QueryRow(ctx, "select pg_my_temp_schema()::regnamespace::text").Scan(&schema); err != nil {
		t.Fatal(err)
	}
	s, err := PostgresTable(ctx, pool, schema, "connect_trial", Policy{TTL: time.Hour}, []Action{{ID: "rename", Field: "title"}})
	if err != nil {
		t.Fatal(err)
	}
	first, err := s.Read(ctx, Query{Limit: 1}, false)
	if err != nil || first.NextCursor != "10" {
		t.Fatal(first, err)
	}
	second, err := s.Read(ctx, Query{Limit: 1, Cursor: first.NextCursor}, false)
	if err != nil || second.Truncated {
		t.Fatal(second, err)
	}
	var record struct {
		ID    int
		Title string
	}
	if err = json.Unmarshal(second.Rows[0], &record); err != nil || record.ID != 42 {
		t.Fatal(record, err)
	}
	if _, err = s.Run(ctx, Mutation{"rename", "10", "O'Brien"}); err != nil {
		t.Fatal(err)
	}
	fresh, err := s.Read(ctx, Query{Limit: 1}, false)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(fresh.Rows[0], &record); err != nil || record.Title != "O'Brien" {
		t.Fatal(record, err)
	}
}
