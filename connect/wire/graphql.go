package wire

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/hollis-labs/manifold-modules/connect"
)

// Graph selects a flat list or Relay-style connection with nodes + pageInfo.
// Explicit scalar field selection keeps unrelated data outside the application.
type Graph struct {
	Root   string   `json:"root"`
	Fields []string `json:"fields"`
	// Mutations map an explicitly chosen mutation name to its string argument.
	Mutations []connect.Action `json:"-"`
}

var identifier = regexp.MustCompile("^[_A-Za-z][_A-Za-z0-9]*$")

const introspection = `query ConnectSchema {
 __schema {
  queryType { name } mutationType { name }
  types { name fields {
   name args { name defaultValue type { kind name ofType { kind name } } }
   type { kind name ofType { kind name ofType { kind name ofType { kind name } } } }
  } }
 }
}`

type gqlType struct {
	Kind, Name string
	OfType     *gqlType
}
type argument struct {
	Name         string
	DefaultValue *string
	Type         gqlType
}
type field struct {
	Name string
	Args []argument
	Type gqlType
}
type object struct {
	Name   string
	Fields []field
}

func (o object) field(name string) (field, error) {
	for _, f := range o.Fields {
		if f.Name == name {
			return f, nil
		}
	}
	return field{}, fmt.Errorf("%w: unknown GraphQL field %q", connect.ErrSchema, name)
}
func (t *gqlType) base() *gqlType {
	if t == nil {
		return &gqlType{}
	}
	if t.Kind == "NON_NULL" {
		return t.OfType.base()
	}
	return t
}
func graphql(ctx context.Context, h connect.HTTP, query string, vars map[string]any, dst any) error {
	var resp struct {
		Data   json.RawMessage
		Errors []json.RawMessage
	}
	if err := h.DoJSON(ctx, "POST", "", map[string]any{"query": query, "variables": vars}, &resp); err != nil {
		return err
	}
	if len(resp.Errors) > 0 {
		return fmt.Errorf("GraphQL operation failed, partial data discarded")
	}
	if string(resp.Data) == "null" || json.Unmarshal(resp.Data, dst) != nil {
		return connect.ErrSchema
	}
	return nil
}

func GraphQL(ctx context.Context, h connect.HTTP, op Graph, p connect.Policy) (*connect.Source, error) {
	if !identifier.MatchString(op.Root) || len(op.Fields) == 0 {
		return nil, connect.ErrInvalid
	}
	var data struct {
		Schema struct {
			QueryType, MutationType object
			Types                   []object
		} `json:"__schema"`
	}
	if err := graphql(ctx, h, introspection, nil, &data); err != nil {
		return nil, err
	}
	types := map[string]object{}
	for _, o := range data.Schema.Types {
		types[o.Name] = o
	}
	root, err := types[data.Schema.QueryType.Name].field(op.Root)
	if err != nil {
		return nil, err
	}
	shape := root.Type.base()
	relay := shape.Kind == "OBJECT"
	if relay {
		nodes, e := types[shape.Name].field("nodes")
		if e != nil {
			return nil, e
		}
		info, e := types[shape.Name].field("pageInfo")
		if e != nil {
			return nil, e
		}
		for _, k := range []string{"endCursor", "hasNextPage"} {
			if _, e = types[info.Type.base().Name].field(k); e != nil {
				return nil, e
			}
		}
		shape = nodes.Type.base()
	}
	if shape.Kind != "LIST" || shape.OfType.base().Kind != "OBJECT" {
		return nil, fmt.Errorf("%w: expected a list of objects", connect.ErrSchema)
	}
	node := types[shape.OfType.base().Name]
	d := connect.Descriptor{ID: "graphql." + op.Root, Label: op.Root, Cursor: relay}
	for _, name := range op.Fields {
		if !identifier.MatchString(name) {
			return nil, connect.ErrInvalid
		}
		f, err := node.field(name)
		if err != nil {
			return nil, err
		}
		t := f.Type.base()
		if len(f.Args) > 0 || t.Kind != "SCALAR" && t.Kind != "ENUM" {
			return nil, fmt.Errorf("%w: expected plain scalar %q", connect.ErrSchema, name)
		}
		typ := map[string]string{"ID": "text", "String": "text", "Int": "int4", "Float": "float8", "Boolean": "bool"}[t.Name]
		if t.Kind == "ENUM" {
			typ = "text"
		}
		if typ == "" {
			typ = "json"
		}
		d.Columns = append(d.Columns, connect.Column{Name: name, Type: typ, Nullable: f.Type.Kind != "NON_NULL"})
	}
	d.Actions = op.Mutations
	apply, err := graphMutations(h, types[data.Schema.MutationType.Name], node.Name, op)
	if err != nil {
		return nil, err
	}
	if err := d.Validate(); err != nil {
		return nil, err
	}
	size := ""
	after := false
	for _, a := range root.Args {
		switch {
		case (a.Name == "limit" || a.Name == "first") && a.Type.base().Name == "Int" && size == "":
			size = a.Name
		case relay && a.Name == "after" && a.Type.Kind == "SCALAR" && a.Type.Name == "String":
			after = true
		case a.Type.Kind == "NON_NULL" && a.DefaultValue == nil:
			return nil, fmt.Errorf("%w: unmapped required argument %q", connect.ErrInvalid, a.Name)
		}
	}
	if relay && (size != "first" || !after) {
		return nil, fmt.Errorf("%w: expected first and after", connect.ErrSchema)
	}
	params, args := "", ""
	fields := strings.Join(op.Fields, " ")
	if size != "" {
		params = "($n:Int!)"
		args = "(" + size + ":$n)"
	}
	if relay {
		params = "($n:Int!,$after:String)"
		args = "(first:$n,after:$after)"
		fields = "nodes { " + fields + " } pageInfo { hasNextPage endCursor }"
	}
	query := "query ConnectRead" + params + " { result: " + op.Root + args + " { " + fields + " } }"
	return connect.Bind(d, p, func(ctx context.Context, q connect.Query) (connect.RawPage, error) {
		var page connect.RawPage
		vars := map[string]any{}
		if size != "" {
			vars["n"] = q.Limit
		}
		if relay && q.Cursor != "" {
			vars["after"] = q.Cursor
		}
		var res struct{ Result json.RawMessage }
		if err := graphql(ctx, h, query, vars, &res); err != nil {
			return page, err
		}
		if relay {
			var conn struct {
				Nodes    []json.RawMessage
				PageInfo struct {
					HasNextPage *bool
					EndCursor   string
				}
			}
			if json.Unmarshal(res.Result, &conn) != nil || conn.PageInfo.HasNextPage == nil {
				return page, connect.ErrSchema
			}
			page.Rows = conn.Nodes
			if *conn.PageInfo.HasNextPage {
				page.NextCursor = conn.PageInfo.EndCursor
				if page.NextCursor == "" {
					return page, connect.ErrSchema
				}
			}
		} else {
			if json.Unmarshal(res.Result, &page.Rows) != nil {
				return page, connect.ErrSchema
			}
			if size != "" && len(page.Rows) == q.Limit {
				page.Truncated = true
			}
			if size == "" && len(page.Rows) > q.Limit {
				page.Rows = page.Rows[:q.Limit]
				page.Truncated = true
			}
		}
		if page.Rows == nil {
			return page, connect.ErrSchema
		}
		return page, nil
	}, apply), nil
}

func graphMutations(h connect.HTTP, root object, resultType string, op Graph) (connect.Apply, error) {
	if len(op.Mutations) == 0 {
		return nil, nil
	}
	docs := map[string]string{}
	for _, a := range op.Mutations {
		if !identifier.MatchString(a.ID) || !identifier.MatchString(a.Field) || a.Field == "id" {
			return nil, connect.ErrInvalid
		}
		f, err := root.field(a.ID)
		if err != nil {
			return nil, err
		}
		if f.Type.base().Name != resultType {
			return nil, fmt.Errorf("%w: expected %s result", connect.ErrSchema, resultType)
		}
		idType := ""
		mapped := false
		for _, arg := range f.Args {
			typ := arg.Type.base().Name
			switch {
			case arg.Name == "id" && (typ == "ID" || typ == "String"):
				idType = typ
			case arg.Name == a.Field && typ == "String":
				mapped = true
			case arg.Type.Kind == "NON_NULL" && arg.DefaultValue == nil:
				return nil, fmt.Errorf("%w: unmapped argument %s", connect.ErrSchema, arg.Name)
			}
		}
		if !mapped || idType == "" {
			return nil, fmt.Errorf("%w: mutation needs id and string argument %s", connect.ErrSchema, a.Field)
		}
		docs[a.ID] = fmt.Sprintf("mutation ConnectWrite($id:%s!,$value:String!){ result:%s(id:$id,%s:$value){ %s } }", idType, a.ID, a.Field, strings.Join(op.Fields, " "))
	}
	return func(ctx context.Context, m connect.Mutation) (json.RawMessage, error) {
		var res struct{ Result json.RawMessage }
		if err := graphql(ctx, h, docs[m.Action], map[string]any{"id": m.ID, "value": m.Value}, &res); err != nil {
			return nil, err
		}
		if len(res.Result) == 0 || string(res.Result) == "null" {
			return nil, connect.ErrSchema
		}
		return res.Result, nil
	}, nil
}
