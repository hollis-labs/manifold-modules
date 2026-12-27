package connect

import (
	"context"
	"net/http"
	"strings"
	"unicode/utf8"
)

// Highlighting through the Diff Service (POST /v1/highlight, scope diff-service.read). The
// service highlights with Shiki; this client returns each block's lines as tokens with a role
// (keyword, string, number, comment, function, type, plain) for the caller's own palette to
// colour, never HTML. The source text goes only to the configured service.

// Bounds a caller can rely on: the service's own defaults are wider (64 blocks, 512 KiB each).
const (
	MaxHighlightBlocks     = 64
	MaxHighlightBlockBytes = 256 << 10
	MaxHighlightBatchBytes = 1 << 20
)

// HighlightBlock is one piece of code to highlight. Language is a Shiki or common name ("ts",
// "go", "json"); the service falls back to plain text for one it does not know.
type HighlightBlock struct {
	ID       string
	Language string
	Text     string
}

// HighlightToken is a run of text and what it is.
type HighlightToken struct {
	Text string `json:"text"`
	Role string `json:"role,omitempty"`
}

// HighlightResult is one block's answer, in the order asked. OK is false for a block the service
// refused or failed (the caller highlights it another way); Lines holds one slice per line.
type HighlightResult struct {
	ID       string
	OK       bool
	Language string
	Lines    [][]HighlightToken
}

// shikiRoles maps the pinned github-light theme's token colours (the dual theme's --shiki-light)
// to roles. A colour not listed is plain.
var shikiRoles = map[string]string{
	"#D73A49": "keyword",  // keywords, storage, operators that are words
	"#6F42C1": "function", // function and class names
	"#005CC5": "type",     // constants, support, property names, numbers in some grammars
	"#032F62": "string",   // strings, regular expressions
	"#6A737D": "comment",  // comments
	"#22863A": "keyword",  // markup tag names
	"#E36209": "number",   // parameters and variables in some grammars, numbers in others
	"#B31D28": "keyword",  // invalid
	"#24292E": "",         // plain
}

// ShikiRole is the role of a token by its github-light colour ("" for plain).
func ShikiRole(color string) string { return shikiRoles[strings.ToUpper(strings.TrimSpace(color))] }

// HighlightBlocks asks the Diff Service to highlight a batch. An error fails the whole batch (the
// service is down, refused the key, or answered in a shape this version does not read); a block it
// could not highlight comes back with OK false.
func HighlightBlocks(ctx context.Context, h HTTP, blocks []HighlightBlock) ([]HighlightResult, error) {
	if len(blocks) == 0 || len(blocks) > MaxHighlightBlocks {
		return nil, ErrInvalid
	}
	type inBlock struct {
		ID           string `json:"id"`
		Language     string `json:"language"`
		Text         string `json:"text"`
		LineNumbers  bool   `json:"lineNumbers"`
		IncludeHTML  bool   `json:"includeHtml"`
		IncludeToken bool   `json:"includeTokens"`
	}
	in := make([]inBlock, len(blocks))
	total := 0
	for i, b := range blocks {
		total += len(b.Text)
		if b.ID == "" || len(b.Text) > MaxHighlightBlockBytes || total > MaxHighlightBatchBytes || !utf8.ValidString(b.Text) || len(b.Language) > 64 {
			return nil, ErrInvalid
		}
		lang := strings.ToLower(strings.TrimSpace(b.Language))
		if lang == "" {
			lang = "text"
		}
		in[i] = inBlock{ID: b.ID, Language: lang, Text: b.Text, IncludeToken: true}
	}
	req := map[string]any{
		"schema": "diff.highlight.request/1", "theme": "dual",
		"includeCss": false, "includeHtml": false, "includeTokens": true, "blocks": in,
	}
	var resp struct {
		Schema string `json:"schema"`
		Blocks []struct {
			ID               string          `json:"id"`
			OK               *bool           `json:"ok"`
			ResolvedLanguage string          `json:"resolvedLanguage"`
			LineCount        int             `json:"lineCount"`
			Tokens           []highlightLine `json:"tokens"`
		} `json:"blocks"`
	}
	if err := h.DoJSON(ctx, http.MethodPost, "/v1/highlight", req, &resp); err != nil {
		return nil, err
	}
	if resp.Schema != "diff.highlight.response/1" || len(resp.Blocks) != len(blocks) {
		return nil, ErrSchema
	}
	out := make([]HighlightResult, len(blocks))
	for i, b := range resp.Blocks {
		if b.ID != blocks[i].ID || b.OK == nil {
			return nil, ErrSchema
		}
		out[i] = HighlightResult{ID: b.ID, OK: *b.OK, Language: b.ResolvedLanguage}
		if !*b.OK {
			continue
		}
		lines, ok := blockLines(b.LineCount, b.Tokens, blocks[i].Text)
		if !ok {
			// The service said it highlighted the block but its tokens do not give back the text:
			// that block failed, the rest stand.
			out[i].OK = false
			continue
		}
		out[i].Lines = lines
	}
	return out, nil
}

type highlightLine struct {
	LineNumber int `json:"lineNumber"`
	Tokens     []struct {
		Content string            `json:"content"`
		Styles  map[string]string `json:"styles"`
	} `json:"tokens"`
}

// blockLines builds a block's token lines and checks they give back its text exactly (line ends
// aside: the service reads CRLF as a line end, and a final newline is no line of its own). Missing
// tokens, a line out of range or a line given twice, or text that differs: not ok.
func blockLines(count int, tokens []highlightLine, text string) ([][]HighlightToken, bool) {
	want := strings.Split(strings.TrimSuffix(strings.ReplaceAll(text, "\r\n", "\n"), "\n"), "\n")
	if count != len(want) || (len(tokens) == 0 && text != "") {
		return nil, false
	}
	lines := make([][]HighlightToken, count)
	seen := make([]bool, count)
	for _, l := range tokens {
		if l.LineNumber < 1 || l.LineNumber > count || seen[l.LineNumber-1] {
			return nil, false
		}
		seen[l.LineNumber-1] = true
		line := []HighlightToken{}
		var got strings.Builder
		for _, t := range l.Tokens {
			if t.Content == "" {
				continue
			}
			got.WriteString(t.Content)
			role := ShikiRole(t.Styles["--shiki-light"])
			if k := len(line) - 1; k >= 0 && line[k].Role == role {
				line[k].Text += t.Content
				continue
			}
			line = append(line, HighlightToken{Text: t.Content, Role: role})
		}
		if got.String() != want[l.LineNumber-1] {
			return nil, false
		}
		lines[l.LineNumber-1] = line
	}
	for k := range lines {
		if lines[k] == nil {
			if want[k] != "" {
				return nil, false
			}
			lines[k] = []HighlightToken{}
		}
	}
	return lines, true
}
