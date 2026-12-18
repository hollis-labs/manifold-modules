package connect

import (
	"context"
	"encoding/json"
)

// ClientOps adapts an existing generated or bespoke Go SDK. The host
// supplies the mapping from its native request types to the selected source.
type ClientOps[T any] struct {
	List  func(context.Context, Query) (Page[T], error)
	Apply func(context.Context, Mutation) (T, error)
}

// BindClient publishes typed SDK operations to the same runtime as wire
// adapters. T should be an application projection containing only public fields.
func BindClient[T any](d Descriptor, p Policy, ops ClientOps[T]) (*Source, error) {
	if err := d.Validate(); err != nil {
		return nil, err
	}
	if ops.List == nil || len(d.Actions) > 0 && ops.Apply == nil {
		return nil, ErrInvalid
	}
	var apply Apply
	if ops.Apply != nil {
		apply = func(ctx context.Context, m Mutation) (json.RawMessage, error) {
			row, err := ops.Apply(ctx, m)
			if err != nil {
				return nil, err
			}
			return json.Marshal(row)
		}
	}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		r, err := ops.List(ctx, q)
		if err != nil {
			return RawPage{}, err
		}
		out := RawPage{ResumeCursor: r.ResumeCursor, Truncated: r.Truncated, NextCursor: r.NextCursor}
		for _, row := range r.Rows {
			raw, err := json.Marshal(row)
			if err != nil {
				return RawPage{}, err
			}
			out.Rows = append(out.Rows, raw)
		}
		return out, nil
	}, apply), nil
}
