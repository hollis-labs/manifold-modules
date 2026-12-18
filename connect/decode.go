package connect

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
)

// ErrSchema indicates a provider response that cannot be used as declared.
var ErrSchema = errors.New("unexpected provider response shape")

// DecodeField is used by generated clients. Only an explicit null satisfies
// a nullable column without a value. Match names exactly and omit input
// values from diagnostics, including on a type mismatch.
func DecodeField(fields map[string]json.RawMessage, name string, nullable bool, dst any) error {
	raw, ok := fields[name]
	if !ok {
		return fmt.Errorf("%w: missing column %q", ErrSchema, name)
	}
	if !nullable && bytes.Equal(raw, []byte("null")) {
		return fmt.Errorf("%w: null in column %q", ErrSchema, name)
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return fmt.Errorf("%w: invalid value for column %q", ErrSchema, name)
	}
	return nil
}

// project keeps only declared top-level fields before a row reaches the
// shared cache, browser or mutation response. Unknown wire types stay raw.
func (d Descriptor) project(row json.RawMessage) (json.RawMessage, error) {
	if len(d.Columns) == 0 {
		return row, nil
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(row, &fields) != nil || fields == nil {
		return nil, ErrSchema
	}
	out := make(map[string]json.RawMessage, len(d.Columns))
	for _, c := range d.Columns {
		raw, ok := fields[c.Name]
		if !ok && c.Optional {
			continue
		}
		if !ok || !c.Nullable && string(raw) == "null" {
			return nil, fmt.Errorf("%w: missing or null %q", ErrSchema, c.Name)
		}
		if string(raw) != "null" {
			var dst any
			switch c.Type {
			case "text", "varchar", "date", "timestamptz", "uuid":
				dst = new(string)
			case "bool":
				dst = new(bool)
			case "int2":
				dst = new(int16)
			case "int4":
				dst = new(int32)
			case "int8":
				dst = new(int64)
			case "float4":
				dst = new(float32)
			case "float8":
				dst = new(float64)
			case "numeric":
				dst = new(json.Number)
			}
			if dst != nil && json.Unmarshal(raw, dst) != nil {
				return nil, fmt.Errorf("%w: invalid %q", ErrSchema, c.Name)
			}
		}
		out[c.Name] = raw
	}
	return json.Marshal(out)
}
