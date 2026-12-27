package chat

import (
	"context"
	"database/sql"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

var listAsk = regexp.MustCompile(`(?m)^[ \t]*(?:[-*+]|[0-9]+[.)])[ \t]+`)
var joinedAsk = regexp.MustCompile(`(?i)\b(?:and|also|then)\s+(?:which|what|who|where|when|how|can|could|should|would|do|is|are)\b`)

// Only split explicit boundaries. A URL query string, quoted code or a choice
// within a question is not a new ask. Uncertain text stays together for review.
func splitAsks(text string) ([]string, bool) {
	text = strings.TrimSpace(text)
	if strings.ContainsRune(text, 96) || strings.Contains(text, "> ") {
		return []string{text}, strings.Count(text, "?") > 1
	}
	start := 0
	var units []string
	appendTo := func(end int) {
		if part := strings.TrimSpace(text[start:end]); part != "" {
			units = append(units, part)
		}
		start = end
	}
	lines := listAsk.FindAllStringIndex(text, 34)
	if len(lines) > 32 {
		return []string{text}, true
	}
	if len(lines) > 1 {
		for _, m := range lines[1:] {
			appendTo(m[0])
		}
		appendTo(len(text))
	} else {
		for i, r := range text {
			if r != '?' && r != '？' {
				continue
			}
			end := i + utf8.RuneLen(r)
			if end < len(text) {
				next, _ := utf8.DecodeRuneInString(text[end:])
				if !unicode.IsSpace(next) {
					continue
				}
			}
			appendTo(end)
			if len(units) > 32 {
				return []string{text}, true
			}
		}
		if len(units) < 2 {
			units = []string{text}
		} else if rest := strings.TrimSpace(text[start:]); rest != "" {
			units[len(units)-1] += "\n" + rest
		}
	}
	for _, part := range units {
		if joinedAsk.MatchString(part) || (len(lines) > 1 && strings.Count(part, "?") > 1) {
			return []string{text}, true
		}
	}
	return units, false
}

func previewText(text string) string {
	r := []rune(text)
	if len(r) > 1600 {
		return string(r[:1600]) + "…"
	}
	return text
}

// The store assigns a different immutable item ID before each proposal.
// Replaying a source message preserves IDs and per-item feedback. A shadow
// correction has no permission to answer an owner question.
func saveSample(ctx context.Context, tx *sql.Tx, viewer, origin string, v sample) error {
	var parent int64
	err := tx.QueryRowContext(ctx, `INSERT INTO chat_shadow_samples(viewer,origin,thread,message,observed,excerpt,proposal)
 VALUES(?,?,?,?,?,?,?) ON CONFLICT(viewer,origin,thread,message) DO NOTHING RETURNING id`,
		viewer, origin, v.Thread, v.Message, v.Observed, previewText(v.Excerpt), "source").Scan(&parent)
	if err == sql.ErrNoRows {
		return nil
	}
	if err != nil {
		return err
	}
	units, uncertain := splitAsks(v.Excerpt)
	for n, body := range units {
		var id int64
		err = tx.QueryRowContext(ctx, `INSERT INTO chat_shadow_items(sample,position,total,excerpt,proposal)
 VALUES(?,?,?,?, 'review') RETURNING id`, parent, n+1, len(units), previewText(body)).Scan(&id)
		if err != nil {
			return err
		}
		if uncertain || utf8.RuneCountInString(body) > 1600 {
			continue
		}
		if _, err = tx.ExecContext(ctx, `UPDATE chat_shadow_items SET proposal=? WHERE id=?`, proposal(v.kind, body), id); err != nil {
			return err
		}
	}
	return nil
}
