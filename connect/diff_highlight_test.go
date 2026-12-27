package connect

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const highlightAnswer = `{"schema":"diff.highlight.response/1","stylesheetId":"diff-service-v1","blocks":[
 {"id":"a","ok":true,"resolvedLanguage":"typescript","lineCount":3,"tokens":[
  {"lineNumber":1,"tokens":[{"content":"const","styles":{"--shiki-light":"#D73A49","--shiki-dark":"#F97583"}},{"content":" ","styles":{"--shiki-light":"#24292E"}},{"content":"a","styles":{"--shiki-light":"#005CC5"}},{"content":" = ","styles":{"--shiki-light":"#24292E"}},{"content":"\"x\"","styles":{"--shiki-light":"#032F62"}}]},
  {"lineNumber":3,"tokens":[{"content":"// note","styles":{"--shiki-light":"#6A737D"}}]}]},
 {"id":"b","ok":false,"error":{"code":"too_large","message":"x"}}]}`

func TestHighlightBlocks(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Schema                                 string
			IncludeHTML, IncludeCSS, IncludeTokens *bool
			Blocks                                 []struct{ ID, Language, Text string }
		}
		if r.Method != "POST" || r.URL.RequestURI() != "/v1/highlight" || json.NewDecoder(r.Body).Decode(&req) != nil ||
			req.Schema != "diff.highlight.request/1" || req.IncludeHTML == nil || *req.IncludeHTML || req.IncludeCSS == nil || *req.IncludeCSS ||
			req.IncludeTokens == nil || !*req.IncludeTokens || len(req.Blocks) != 2 || req.Blocks[0].Language != "ts" || req.Blocks[1].Language != "text" {
			t.Errorf("unexpected highlight request")
		}
		fmt.Fprint(w, highlightAnswer)
	}))
	defer srv.Close()
	got, err := HighlightBlocks(t.Context(), HTTP{Base: srv.URL, Client: srv.Client()}, []HighlightBlock{
		{ID: "a", Language: "TS", Text: "const a = \"x\"\n\n// note"},
		{ID: "b", Text: "big"},
	})
	if err != nil || len(got) != 2 {
		t.Fatal(got, err)
	}
	a := got[0]
	if !a.OK || a.Language != "typescript" || len(a.Lines) != 3 || len(a.Lines[1]) != 0 || a.Lines[1] == nil {
		t.Fatalf("%+v", a)
	}
	want := []HighlightToken{{"const", "keyword"}, {" ", ""}, {"a", "type"}, {" = ", ""}, {`"x"`, "string"}}
	if fmt.Sprint(a.Lines[0]) != fmt.Sprint(want) || fmt.Sprint(a.Lines[2]) != fmt.Sprint([]HighlightToken{{"// note", "comment"}}) {
		t.Fatalf("%v %v", a.Lines[0], a.Lines[2])
	}
	if got[1].OK || got[1].Lines != nil {
		t.Fatalf("%+v", got[1])
	}
}

func TestHighlightBlocksRefusesBadInputAndAnswers(t *testing.T) {
	h := HTTP{Base: "http://127.0.0.1:1", Client: http.DefaultClient}
	for _, blocks := range [][]HighlightBlock{
		nil,
		{{ID: "", Text: "x"}},
		{{ID: "a", Text: strings.Repeat("x", MaxHighlightBlockBytes+1)}},
		{{ID: "a", Text: "\xff"}},
		make([]HighlightBlock, MaxHighlightBlocks+1),
	} {
		if _, err := HighlightBlocks(t.Context(), h, blocks); !errors.Is(err, ErrInvalid) {
			t.Fatal("accepted", len(blocks), err)
		}
	}
	for _, answer := range []string{
		`{"schema":"other","blocks":[{"id":"a","ok":true}]}`,
		`{"schema":"diff.highlight.response/1","blocks":[]}`,
		`{"schema":"diff.highlight.response/1","blocks":[{"id":"z","ok":true}]}`,
		`{"schema":"diff.highlight.response/1","blocks":[{"id":"a"}]}`,
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, answer) }))
		_, err := HighlightBlocks(t.Context(), HTTP{Base: srv.URL, Client: srv.Client()}, []HighlightBlock{{ID: "a", Text: "x"}})
		srv.Close()
		if !errors.Is(err, ErrSchema) {
			t.Fatal("accepted", answer, err)
		}
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusForbidden) }))
	defer srv.Close()
	if _, err := HighlightBlocks(t.Context(), HTTP{Base: srv.URL, Client: srv.Client()}, []HighlightBlock{{ID: "a", Text: "x"}}); !errors.Is(err, ErrDenied) {
		t.Fatal("403 is not denied", err)
	}
}

func TestShikiRole(t *testing.T) {
	if ShikiRole("#d73a49") != "keyword" || ShikiRole("#6A737D") != "comment" || ShikiRole("#123456") != "" {
		t.Fatal("roles")
	}
}

// A 200 whose tokens are missing, out of range, repeated or do not give back the text fails that
// block only (OK false, no lines), never the batch.
func TestHighlightBlocksMismatchedTokensFailTheBlock(t *testing.T) {
	tok := func(line int, content string) string {
		return fmt.Sprintf(`{"lineNumber":%d,"tokens":[{"content":%q,"styles":{"--shiki-light":"#D73A49"}}]}`, line, content)
	}
	good := `{"id":"g","ok":true,"lineCount":1,"tokens":[` + tok(1, "x") + `]}`
	for name, block := range map[string]string{
		"no tokens":      `{"id":"a","ok":true,"lineCount":1}`,
		"wrong text":     `{"id":"a","ok":true,"lineCount":1,"tokens":[` + tok(1, "y = 2") + `]}`,
		"line too far":   `{"id":"a","ok":true,"lineCount":1,"tokens":[` + tok(5, "x = 1") + `]}`,
		"line twice":     `{"id":"a","ok":true,"lineCount":1,"tokens":[` + tok(1, "x = 1") + `,` + tok(1, "x = 1") + `]}`,
		"wrong count":    `{"id":"a","ok":true,"lineCount":2,"tokens":[` + tok(1, "x = 1") + `]}`,
		"missing a line": `{"id":"a","ok":true,"lineCount":1,"tokens":[]}`,
	} {
		answer := `{"schema":"diff.highlight.response/1","blocks":[` + block + `,` + good + `]}`
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, answer) }))
		got, err := HighlightBlocks(t.Context(), HTTP{Base: srv.URL, Client: srv.Client()},
			[]HighlightBlock{{ID: "a", Text: "x = 1"}, {ID: "g", Text: "x"}})
		srv.Close()
		if err != nil || len(got) != 2 {
			t.Fatalf("%s: %v", name, err)
		}
		if got[0].OK || got[0].Lines != nil {
			t.Fatalf("%s: accepted %+v", name, got[0])
		}
		if !got[1].OK || len(got[1].Lines) != 1 || got[1].Lines[0][0].Text != "x" {
			t.Fatalf("%s: the good block failed too: %+v", name, got[1])
		}
	}
	// CRLF and a final newline are line ends, not text.
	answer := `{"schema":"diff.highlight.response/1","blocks":[{"id":"a","ok":true,"lineCount":2,"tokens":[` + tok(1, "a") + `,` + tok(2, "b") + `]}]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, answer) }))
	defer srv.Close()
	got, err := HighlightBlocks(t.Context(), HTTP{Base: srv.URL, Client: srv.Client()}, []HighlightBlock{{ID: "a", Text: "a\r\nb\n"}})
	if err != nil || !got[0].OK {
		t.Fatalf("%v %+v", err, got)
	}
}
