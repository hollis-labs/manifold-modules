package wire

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	gql "github.com/graphql-go/graphql"
	"github.com/hollis-labs/manifold-modules/connect"
)

func TestGraphQLReadWrite(t *testing.T) {
	task := gql.NewObject(gql.ObjectConfig{Name: "Task", Fields: gql.Fields{
		"id": {Type: gql.NewNonNull(gql.ID)}, "title": {Type: gql.String},
	}})
	title := "Start"
	record := func() map[string]any { return map[string]any{"id": "a", "title": title} }
	query := gql.NewObject(gql.ObjectConfig{Name: "Query", Fields: gql.Fields{
		"tasks":  {Type: gql.NewList(task), Args: gql.FieldConfigArgument{"limit": {Type: gql.Int}}, Resolve: func(p gql.ResolveParams) (any, error) { return []any{record()}, nil }},
		"broken": {Type: gql.NewList(task), Resolve: func(p gql.ResolveParams) (any, error) { return nil, errors.New("fixture error") }},
	}})
	mut := gql.NewObject(gql.ObjectConfig{Name: "Mutation", Fields: gql.Fields{
		"rename": {Type: task, Args: gql.FieldConfigArgument{"id": {Type: gql.NewNonNull(gql.ID)}, "title": {Type: gql.NewNonNull(gql.String)}}, Resolve: func(p gql.ResolveParams) (any, error) {
			title = p.Args["title"].(string)
			return record(), nil
		}},
	}})
	schema, err := gql.NewSchema(gql.SchemaConfig{Query: query, Mutation: mut})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q struct {
			Query     string
			Variables map[string]any
		}
		if json.NewDecoder(r.Body).Decode(&q) != nil {
			w.WriteHeader(400)
			return
		}
		resp := gql.Do(gql.Params{Schema: schema, RequestString: q.Query, VariableValues: q.Variables, Context: r.Context()})
		json.NewEncoder(w).Encode(resp)
	}))
	defer srv.Close()
	h := connect.HTTP{Base: srv.URL, Client: srv.Client()}
	op := Graph{Root: "tasks", Fields: []string{"id", "title"}, Mutations: []connect.Action{{ID: "rename", Field: "title"}}}
	s, err := GraphQL(t.Context(), h, op, connect.Policy{TTL: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	check := func(want string) {
		r, err := s.Read(t.Context(), connect.Query{}, false)
		if err != nil {
			t.Fatal(err)
		}
		var v struct{ Title string }
		if json.Unmarshal(r.Rows[0], &v) != nil || v.Title != want {
			t.Fatal("unexpected record", v)
		}
	}
	check("Start")
	value := "new \"title\""
	if _, err := s.Run(t.Context(), connect.Mutation{Action: "rename", ID: "a", Value: value}); err != nil {
		t.Fatal(err)
	}
	check(value)
	broken, err := GraphQL(t.Context(), h, Graph{Root: "broken", Fields: op.Fields}, connect.Policy{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = broken.Read(t.Context(), connect.Query{}, false); err == nil {
		t.Fatal("accepted partial results")
	}
}

func TestRelay(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q struct {
			Query     string
			Variables map[string]any
		}
		json.NewDecoder(r.Body).Decode(&q)
		if q.Variables == nil {
			w.Write([]byte(`{"data":{"__schema":{"queryType":{"name":"Query"},"types":[
 {"name":"Query","fields":[{"name":"projects","args":[{"name":"first","type":{"kind":"SCALAR","name":"Int"}},{"name":"after","type":{"kind":"SCALAR","name":"String"}}],"type":{"kind":"OBJECT","name":"Connection"}}]},
 {"name":"Connection","fields":[{"name":"nodes","type":{"kind":"LIST","ofType":{"kind":"OBJECT","name":"Project"}}},{"name":"pageInfo","type":{"kind":"OBJECT","name":"Info"}}]},
 {"name":"Info","fields":[{"name":"hasNextPage"},{"name":"endCursor"}]},
 {"name":"Project","fields":[{"name":"id","type":{"kind":"SCALAR","name":"ID"}}]}]}}}`))
			return
		}
		if q.Variables["after"] == "checkpoint" {
			w.Write([]byte(`{"data":{"result":{"nodes":[{"id":"end"}],"pageInfo":{"hasNextPage":false}}}}`))
			return
		}
		w.Write([]byte(`{"data":{"result":{"nodes":[{"id":"start"}],"pageInfo":{"hasNextPage":true,"endCursor":"checkpoint"}}}}`))
	}))
	defer srv.Close()
	s, err := GraphQL(t.Context(), connect.HTTP{Base: srv.URL, Client: srv.Client()}, Graph{Root: "projects", Fields: []string{"id"}}, connect.Policy{})
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Walk(t.Context(), connect.Query{}, 3, func(connect.Result) error { return nil }); err != nil {
		t.Fatal(err)
	}
}

func TestOpenAPI(t *testing.T) {
	spec := []byte(`openapi: 3.0.3
info: {title: Device API, version: "1"}
paths:
  /devices:
    get:
      operationId: devices
      parameters:
        - {name: cursor, in: query, schema: {type: string}}
      responses:
        '200':
          description: Device list
          content:
            application/json:
              schema:
                type: object
                properties:
                  next: {type: string}
                  items: {type: array, items: {$ref: '#/components/schemas/Device'}}
components:
  schemas:
    Device:
      type: object
      required: [id]
      properties:
        id: {type: integer}
        name: {type: string}
        private: {type: string, writeOnly: true}
`)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("cursor") == "next" {
			w.Write([]byte(`{"items":[{"id":2}]}`))
			return
		}
		w.Write([]byte(`{"items":[{"id":1,"name":"A","private":"hidden"}],"next":"next"}`))
	}))
	defer srv.Close()
	s, err := OpenAPI(connect.HTTP{Base: srv.URL, Client: srv.Client()}, spec, REST{Path: "/devices", Items: "items", Next: "next"}, connect.Policy{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := connect.Generate(s.Describe()); err != nil {
		t.Fatal(err)
	}
	var last int
	err = s.Walk(context.Background(), connect.Query{}, 3, func(r connect.Result) error {
		var row struct {
			ID      int
			Private string
		}
		if json.Unmarshal(r.Rows[0], &row) != nil || row.Private != "" {
			t.Fatal("invalid projection")
		}
		last = row.ID
		return nil
	})
	if err != nil || last != 2 {
		t.Fatal(last, err)
	}
}
