package connect

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Postgres exposes one selected table or view. Only a single integer
// primary key provides a stable continuation in this adapter.
func Postgres(ctx context.Context, pool *pgxpool.Pool, schema, table string, p Policy) (*Source, error) {
	return PostgresTable(ctx, pool, schema, table, p, nil)
}

// PostgresTable lets application code explicitly opt into named text edits.
// Only use it for application-owned tables for which a direct UPDATE is valid.
// Neither a CLI flag nor a column discovered in the catalog enables writes.
func PostgresTable(ctx context.Context, pool *pgxpool.Pool, schema, table string, p Policy, edits []Action) (*Source, error) {
	if pool == nil || !safeName.MatchString(schema) || !safeName.MatchString(table) {
		return nil, ErrInvalid
	}
	relation := pgx.Identifier{schema, table}.Sanitize()
	d := Descriptor{ID: "postgres." + schema + "." + table, Label: table}
	rows, err := pool.Query(ctx, `select column_name,udt_name,is_nullable='YES',is_generated='NEVER' and is_updatable='YES'
 from information_schema.columns where table_schema=$1 and table_name=$2 order by ordinal_position`, schema, table)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var fields []string
	editable := map[string]bool{}
	for rows.Next() {
		var c Column
		var writable bool
		if err := rows.Scan(&c.Name, &c.Type, &c.Nullable, &writable); err != nil {
			return nil, err
		}
		fields = append(fields, pgx.Identifier{c.Name}.Sanitize())
		d.Columns = append(d.Columns, c)
		editable[c.Name] = writable && (c.Type == "text" || c.Type == "varchar")
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(fields) == 0 {
		return nil, fmt.Errorf("no visible columns for %s", d.ID)
	}
	cols := strings.Join(fields, ",")
	var key string
	err = pool.QueryRow(ctx, `select a.attname from pg_catalog.pg_index i
 join pg_catalog.pg_attribute a on a.attrelid=i.indrelid and a.attnum=i.indkey[0]
 where i.indrelid=to_regclass($1) and i.indisprimary and i.indnkeyatts=1
 and a.atttypid in ('int2'::regtype,'int4'::regtype,'int8'::regtype)
 and has_column_privilege(i.indrelid,a.attnum,'SELECT')`, relation).Scan(&key)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	projection := "select " + cols + " from " + relation
	var order, keySQL string
	if key != "" {
		d.Key = []string{key}
		d.Cursor = true
		keySQL = pgx.Identifier{key}.Sanitize()
		order = " order by " + keySQL
	}
	var apply Apply
	if len(edits) > 0 {
		if !d.Cursor {
			return nil, fmt.Errorf("%w: edits require a single integer primary key", ErrInvalid)
		}
		statements := map[string]string{}
		for _, a := range edits {
			if !editable[a.Field] {
				return nil, fmt.Errorf("%w: unsupported edit field %q", ErrInvalid, a.Field)
			}
			statements[a.ID] = "with changed as (update " + relation + " set " + pgx.Identifier{a.Field}.Sanitize() + "=$1 where " + keySQL + "=$2 returning " + cols + ") select row_to_json(changed) from changed"
		}
		d.Actions = edits
		apply = func(ctx context.Context, m Mutation) (json.RawMessage, error) {
			id, err := strconv.ParseInt(m.ID, 10, 64)
			if err != nil {
				return nil, ErrInvalid
			}
			var row json.RawMessage
			err = pool.QueryRow(ctx, statements[m.Action], m.Value, id).Scan(&row)
			return row, err
		}
	}
	if err := d.Validate(); err != nil {
		return nil, err
	}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		var page RawPage
		where := ""
		args := []any{q.Limit + 1}
		if q.Cursor != "" {
			last, err := strconv.ParseInt(q.Cursor, 10, 64)
			if err != nil {
				return page, ErrInvalid
			}
			where = " where " + keySQL + ">$2"
			args = append(args, last)
		}
		sql := "select row_to_json(r) from (" + projection + where + order + " limit $1) r"
		err := pgx.BeginTxFunc(ctx, pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
			rows, err := tx.Query(ctx, sql, args...)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				if len(page.Rows) == q.Limit {
					page.Truncated = true
					if d.Cursor {
						var last map[string]json.RawMessage
						if json.Unmarshal(page.Rows[q.Limit-1], &last) != nil || last[key] == nil {
							return ErrSchema
						}
						page.NextCursor = string(last[key])
					}
					break
				}
				var raw json.RawMessage
				if err := rows.Scan(&raw); err != nil {
					return err
				}
				page.Rows = append(page.Rows, raw)
			}
			return rows.Err()
		})
		return page, err
	}, apply), nil
}
