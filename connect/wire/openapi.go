// Package wire builds sources from selected HTTP operations. Only the app
// chooses the base URL. Specifications cannot redirect a connection.
package wire

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/hollis-labs/manifold-modules/connect"
)

// REST selects one static GET operation, optionally mapping a top-level
// array envelope and continuation token. No write is inferred from GET.
type REST struct {
	Path  string `json:"path"`
	Items string `json:"items,omitempty"`
	Next  string `json:"next,omitempty"`
}

func OpenAPI(h connect.HTTP, spec []byte, op REST, p connect.Policy) (*connect.Source, error) {
	loader := openapi3.NewLoader()
	doc, err := loader.LoadFromData(spec)
	if err != nil {
		return nil, fmt.Errorf("load OpenAPI: %w", err)
	}
	if doc.Paths == nil || !strings.HasPrefix(op.Path, "/") || path.Clean(op.Path) != op.Path || strings.ContainsAny(op.Path, "{}?#%\\") {
		return nil, fmt.Errorf("%w: select a static operation path", connect.ErrInvalid)
	}
	item := doc.Paths.Value(op.Path)
	if item == nil || item.Get == nil || item.Get.Responses == nil || item.Get.RequestBody != nil {
		return nil, fmt.Errorf("%w: expected GET without request body", connect.ErrSchema)
	}
	get := item.Get
	resp := get.Responses.Status(200)
	if resp == nil || resp.Value == nil {
		return nil, fmt.Errorf("%w: missing 200 response", connect.ErrSchema)
	}
	media := resp.Value.Content.Get("application/json")
	if media == nil || media.Schema == nil || media.Schema.Value == nil {
		return nil, fmt.Errorf("%w: expected JSON response schema", connect.ErrSchema)
	}
	arr := media.Schema
	if op.Items != "" {
		if op.Next != "" && arr.Value.Properties[op.Next] == nil {
			return nil, fmt.Errorf("%w: unknown cursor property", connect.ErrSchema)
		}
		arr = arr.Value.Properties[op.Items]
	} else if op.Next != "" {
		return nil, connect.ErrInvalid
	}
	if arr == nil || arr.Value == nil || arr.Value.Items == nil || arr.Value.Items.Value == nil {
		return nil, fmt.Errorf("%w: expected an array of objects", connect.ErrSchema)
	}
	obj := arr.Value.Items.Value
	name := get.OperationID
	if name == "" {
		name = strings.TrimPrefix(op.Path, "/")
	}
	d := connect.Descriptor{ID: "rest." + name, Label: get.Summary}
	if d.Label == "" {
		d.Label = name
	}
	for _, k := range slices.Sorted(maps.Keys(obj.Properties)) {
		ref := obj.Properties[k]
		if ref == nil || ref.Value == nil {
			return nil, connect.ErrSchema
		}
		col := ref.Value
		if col.WriteOnly {
			continue
		}
		c := connect.Column{Name: k, Optional: !slices.Contains(obj.Required, k), Nullable: col.Nullable || col.Type.Permits("null"), Type: "json"}
		if col.Type != nil {
			types := slices.DeleteFunc(slices.Clone(*col.Type), func(v string) bool { return v == "null" })
			if len(types) == 1 {
				switch types[0] {
				case "integer":
					c.Type = "int8"
				case "string":
					c.Type = "text"
				case "number":
					c.Type = "numeric"
				case "boolean":
					c.Type = "bool"
				}
			}
		}
		d.Columns = append(d.Columns, c)
	}
	limit, cursor := false, false
	for _, param := range slices.Concat(item.Parameters, get.Parameters) {
		if param == nil || param.Value == nil {
			return nil, connect.ErrSchema
		}
		a := param.Value
		if a.In == "query" && a.Name == "limit" {
			limit = true
			continue
		}
		if a.In == "query" && a.Name == "cursor" && !a.Required {
			cursor = true
			continue
		}
		if a.Required {
			return nil, fmt.Errorf("%w: unmapped required parameter %s", connect.ErrSchema, a.Name)
		}
	}
	if op.Next != "" && !cursor {
		return nil, fmt.Errorf("%w: no cursor parameter", connect.ErrSchema)
	}
	d.Cursor = op.Next != ""
	if err := d.Validate(); err != nil {
		return nil, err
	}
	return connect.Bind(d, p, func(ctx context.Context, q connect.Query) (connect.RawPage, error) {
		var page connect.RawPage
		v := url.Values{}
		if limit {
			v.Set("limit", strconv.Itoa(q.Limit))
		}
		if q.Cursor != "" {
			v.Set("cursor", q.Cursor)
		}
		endpoint := op.Path
		if len(v) > 0 {
			endpoint += "?" + v.Encode()
		}
		var raw json.RawMessage
		if err := h.DoJSON(ctx, "GET", endpoint, nil, &raw); err != nil {
			return page, err
		}
		if op.Items != "" {
			var obj map[string]json.RawMessage
			if json.Unmarshal(raw, &obj) != nil {
				return page, connect.ErrSchema
			}
			raw = obj[op.Items]
			if op.Next != "" && obj[op.Next] != nil && json.Unmarshal(obj[op.Next], &page.NextCursor) != nil {
				return page, connect.ErrSchema
			}
		}
		if json.Unmarshal(raw, &page.Rows) != nil || page.Rows == nil {
			return page, connect.ErrSchema
		}
		if len(page.Rows) > q.Limit {
			page.Rows = page.Rows[:q.Limit]
			page.Truncated = true
			page.NextCursor = ""
		} else if limit && op.Next == "" && len(page.Rows) == q.Limit {
			page.Truncated = true
		}
		return page, nil
	}, nil), nil
}
