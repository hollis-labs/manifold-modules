package connect

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"time"
)

// Pipeline typed reads: shared-services pipeline at
// 744728c3d688f87134380522a739996fe98eff98 (see PIPELINE.md). Each read is its
// own named Source with a fixed provider route. Selection (state, stage, ...)
// is fixed when the source is bound, validated here and never taken from a
// caller, and no caller supplies a path or URL: only an ID is accepted, and
// only after it matches pipelineID. Every row is projected onto declared
// columns; titles, content, notes, free-text errors, locations and
// configuration paths or URLs are not declared and so never leave Connect.
//
// Scopes: pipeline.read for all sources except PipelineAdminStatus and
// PipelineAdminConfig, which need pipeline.admin (a separate credential).
// Pagination: the provider's opaque cursor is passed through (limit 1-200).
// A 404 is an *HTTPError with Status 404; 401/403 is ErrDenied; 5xx is
// ErrUnavailable. Nothing is retried here.

var (
	pipelineID   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:~-]{0,254}$`)
	pipelineWord = regexp.MustCompile(`^[a-z0-9][a-z0-9._:/-]{0,127}$`)
	pipelineRef  = regexp.MustCompile(`^[a-z]+/[A-Za-z0-9._:~-]{1,200}$`)
)

const pipelineMaxLimit = 200

// pipelineGet performs one GET and decodes the JSON body.
func pipelineGet(ctx context.Context, h HTTP, path string, v url.Values, out any) error {
	if len(v) > 0 {
		path += "?" + v.Encode()
	}
	return h.DoJSON(ctx, http.MethodGet, path, nil, out)
}

func pipelineLimit(q Query) url.Values {
	return url.Values{"limit": {strconv.Itoa(min(q.Limit, pipelineMaxLimit))}}
}

// pipelineObject decodes a JSON object answer into one row.
func pipelineObject(ctx context.Context, h HTTP, path string, v url.Values) (RawPage, error) {
	var row json.RawMessage
	if err := pipelineGet(ctx, h, path, v, &row); err != nil {
		return RawPage{}, err
	}
	if len(row) == 0 || row[0] != '{' {
		return RawPage{}, ErrSchema
	}
	return RawPage{Rows: []json.RawMessage{row}}, nil
}

// pipelineRows decodes {key:[...], next_cursor} into a page. A page longer
// than the limit asked for, or without the array, is a schema failure.
func pipelineRows(ctx context.Context, h HTTP, path string, v url.Values, key string, limit int) (RawPage, error) {
	var raw map[string]json.RawMessage
	if err := pipelineGet(ctx, h, path, v, &raw); err != nil {
		return RawPage{}, err
	}
	var rows []json.RawMessage
	if json.Unmarshal(raw[key], &rows) != nil || rows == nil || len(rows) > limit {
		return RawPage{}, ErrSchema
	}
	var next string
	if c, ok := raw["next_cursor"]; ok && json.Unmarshal(c, &next) != nil {
		return RawPage{}, ErrSchema
	}
	return RawPage{Rows: rows, NextCursor: next}, nil
}

// pipelineSubject requires q.ID for sources that read one subject.
func pipelineSubject(q Query) (string, error) {
	if !pipelineID.MatchString(q.ID) {
		return "", fmt.Errorf("%w: a valid id is required", ErrInvalid)
	}
	return url.PathEscape(q.ID), nil
}

func ptext(name string) Column    { return Column{Name: name, Type: "text"} }
func otext(name string) Column    { return Column{Name: name, Type: "text", Optional: true} }
func ptime(name string) Column    { return Column{Name: name, Type: "timestamptz"} }
func otime(name string) Column    { return Column{Name: name, Type: "timestamptz", Optional: true} }
func pjson(name string) Column    { return Column{Name: name, Type: "json", Optional: true} }
func pint4(name string) Column    { return Column{Name: name, Type: "int4"} }
func pint8(name string) Column    { return Column{Name: name, Type: "int8"} }
func pbool(name string) Column    { return Column{Name: name, Type: "bool"} }
func oint4(name string) Column    { return Column{Name: name, Type: "int4", Optional: true} }
func oint8(name string) Column    { return Column{Name: name, Type: "int8", Optional: true} }
func obool(name string) Column    { return Column{Name: name, Type: "bool", Optional: true} }
func pnames(c ...Column) []Column { return c }

// PipelineCapabilities reads GET /v1/capabilities: one row of what the
// provider serves (contracts, operation readiness, capture limits, providers).
// The Reader block and optional-tool list are not declared. Scope pipeline.read.
func PipelineCapabilities(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "pipeline.capabilities", Label: "Pipeline capabilities",
		Columns: pnames(ptext("schema_version"), ptext("server_version"), pjson("contracts"), pjson("operations"), pjson("capture"), pjson("providers"))}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		return pipelineObject(ctx, h, "/v1/capabilities", nil)
	}, nil)
}

// PipelineReaderItem reads one item's Reader metadata with GET
// /v1/reader/items/{id} (the current revision; no revision selector is
// offered). Query.ID is required and is an item ID, legacy ID or alias. Only
// identifiers, the renderer and the capture count are declared: the article,
// display text, media, annotations and notes stay out. Scope pipeline.read.
func PipelineReaderItem(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "pipeline.reader_item", Label: "Pipeline reader item", Filters: []string{"id"}, Key: []string{"fragment_id"},
		Columns: pnames(ptext("fragment_id"), ptext("fragment_revision_id"), pint4("revision"), ptext("renderer"), pint4("capture_count"))}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		id, err := pipelineSubject(q)
		if err != nil {
			return RawPage{}, err
		}
		return pipelineObject(ctx, h, "/v1/reader/items/"+id, nil)
	}, nil)
}

// PipelineItemStages reads one item's recorded stage outcomes with GET
// /v1/items/{id}/stages, one row per attempt, newest revision first. The item
// is fixed at construction (a multi-row read cannot use Query.ID, which the
// Source limits to one row). Stage detail and error text are not
// declared. The provider returns the whole answer: the page is not paginated
// and Truncated is set only when the answer exceeds the limit. Rerun is the
// opt-in management write (EnablePipelineManagement). Scope pipeline.read.
func PipelineItemStages(h HTTP, p Policy, itemID string) (*Source, error) {
	if !pipelineID.MatchString(itemID) {
		return nil, fmt.Errorf("%w: item id", ErrInvalid)
	}
	id := url.PathEscape(itemID)
	d := Descriptor{ID: "pipeline.item_stages", Label: "Pipeline item stages", Key: []string{"revision_id", "stage", "attempt"},
		Columns: pnames(ptext("item_id"), ptext("item_status"), ptext("revision_id"), ptext("stage"), pint4("attempt"), ptext("status"),
			otext("error_class"), otext("producer"), otext("producer_version"), ptime("started_at"), otime("finished_at")),
		Operations: pipelineStageOperations()}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		var st struct {
			ItemID   string            `json:"item_id"`
			Status   string            `json:"status"`
			Outcomes []json.RawMessage `json:"outcomes"`
		}
		if err := pipelineGet(ctx, h, "/v1/items/"+id+"/stages", nil, &st); err != nil {
			return RawPage{}, err
		}
		if st.ItemID == "" || st.Outcomes == nil {
			return RawPage{}, ErrSchema
		}
		rows := make([]json.RawMessage, 0, min(len(st.Outcomes), q.Limit))
		for _, o := range st.Outcomes[:min(len(st.Outcomes), q.Limit)] {
			var m map[string]json.RawMessage
			if json.Unmarshal(o, &m) != nil || m == nil {
				return RawPage{}, ErrSchema
			}
			m["item_id"], _ = json.Marshal(st.ItemID)
			m["item_status"], _ = json.Marshal(st.Status)
			b, _ := json.Marshal(m)
			rows = append(rows, b)
		}
		return RawPage{Rows: rows, Truncated: len(st.Outcomes) > q.Limit}, nil
	}, nil), nil
}

// PipelineItemDeliveries reads one item's deliveries with GET
// /v1/items/{id}/deliveries for the item fixed at construction. Receipts and
// last_error text (which can describe destinations) are not declared; the
// error class is. Not paginated; Truncated when the answer exceeds the limit.
// Replay is the opt-in management write. Scope pipeline.read.
func PipelineItemDeliveries(h HTTP, p Policy, itemID string) (*Source, error) {
	if !pipelineID.MatchString(itemID) {
		return nil, fmt.Errorf("%w: item id", ErrInvalid)
	}
	id := url.PathEscape(itemID)
	d := Descriptor{ID: "pipeline.item_deliveries", Label: "Pipeline item deliveries", Key: []string{"id"},
		Columns: pnames(ptext("id"), ptext("item_id"), ptext("revision_id"), ptext("destination"), ptext("state"), pint4("attempts"), pint4("replays"),
			otext("last_error_class"), ptime("created_at"), ptime("updated_at"), otime("delivered_at"), otime("dead_at")),
		Operations: pipelineDeliveryOperations()}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		var r struct {
			Deliveries []json.RawMessage `json:"deliveries"`
		}
		if err := pipelineGet(ctx, h, "/v1/items/"+id+"/deliveries", nil, &r); err != nil {
			return RawPage{}, err
		}
		if r.Deliveries == nil {
			return RawPage{}, ErrSchema
		}
		return RawPage{Rows: r.Deliveries[:min(len(r.Deliveries), q.Limit)], Truncated: len(r.Deliveries) > q.Limit}, nil
	}, nil), nil
}

// PipelineInboxSelection fixes what a PipelineInbox source lists.
type PipelineInboxSelection struct {
	State  string // open (default), resolved or all
	Reason string // optional exact reason code
}

var pipelineInboxColumns = pnames(ptext("id"), ptext("item_id"), ptext("fragment_id"), ptext("source"), ptext("source_type"),
	pjson("reasons"), ptext("state"), otext("resolution"), otext("resolved_by"), otime("resolved_at"), ptime("created_at"), ptime("updated_at"))

// PipelineInbox lists the review inbox with GET /v1/inbox (newest first,
// cursor, limit 200) and reads one entry by revision ID with GET /v1/inbox/{id}
// (Query.ID). The selection is bound at construction. Titles, URLs, free-text
// notes, decision detail and facet probabilities are not declared. The entry
// key is the revision ID. correct and resolve are opt-in writes
// (EnablePipelineManagement). Scope pipeline.read.
func PipelineInbox(h HTTP, p Policy, sel PipelineInboxSelection) (*Source, error) {
	if sel.State == "" {
		sel.State = "open"
	}
	if sel.State != "open" && sel.State != "resolved" && sel.State != "all" || sel.Reason != "" && !pipelineWord.MatchString(sel.Reason) {
		return nil, fmt.Errorf("%w: inbox selection", ErrInvalid)
	}
	d := Descriptor{ID: "pipeline.inbox", Label: "Pipeline inbox", Filters: []string{"id"}, Key: []string{"id"}, Cursor: true,
		Columns: pipelineInboxColumns, Operations: pipelineInboxOperations()}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		if q.ID != "" {
			id, err := pipelineSubject(q)
			if err != nil {
				return RawPage{}, err
			}
			return pipelineObject(ctx, h, "/v1/inbox/"+id, nil)
		}
		v := pipelineLimit(q)
		v.Set("state", sel.State)
		if sel.Reason != "" {
			v.Set("reason", sel.Reason)
		}
		if q.Cursor != "" {
			v.Set("cursor", q.Cursor)
		}
		return pipelineRows(ctx, h, "/v1/inbox", v, "items", min(q.Limit, pipelineMaxLimit))
	}, nil), nil
}

// PipelineLedgerSelection fixes what a PipelineLedger source queries.
type PipelineLedgerSelection struct {
	Stage     string     // optional ledger stage (classifier, rule, ...)
	Subject   string     // optional subject ref, e.g. revision/<id>
	Corrected *bool      // optional
	Since     *time.Time // optional
}

// PipelineLedger reads the decision ledger with GET /v1/ledger/decisions,
// newest first, limit 200. The provider has no cursor: Truncated is set when
// the page is full. Rows are flattened to the decision's identity, stage,
// subject, disposition, time and event count; the decision's input, output,
// alternatives and envelope are not exposed. Scope pipeline.read.
func PipelineLedger(h HTTP, p Policy, sel PipelineLedgerSelection) (*Source, error) {
	if sel.Stage != "" && !pipelineWord.MatchString(sel.Stage) || sel.Subject != "" && !pipelineID.MatchString(sel.Subject) && !pipelineRef.MatchString(sel.Subject) {
		return nil, fmt.Errorf("%w: ledger selection", ErrInvalid)
	}
	d := Descriptor{ID: "pipeline.ledger", Label: "Pipeline ledger decisions", Key: []string{"decision_id"},
		Columns: pnames(ptext("decision_id"), ptext("stage"), ptext("subject_ref"), ptext("disposition"), ptime("created_at"), pint4("events"))}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		limit := min(q.Limit, pipelineMaxLimit)
		v := url.Values{"limit": {strconv.Itoa(limit)}}
		if sel.Stage != "" {
			v.Set("stage", sel.Stage)
		}
		if sel.Subject != "" {
			v.Set("subject", sel.Subject)
		}
		if sel.Corrected != nil {
			v.Set("corrected", strconv.FormatBool(*sel.Corrected))
		}
		if sel.Since != nil {
			v.Set("since", sel.Since.UTC().Format(time.RFC3339))
		}
		var r struct {
			Items []struct {
				Record struct {
					DecisionID  string `json:"decision_id"`
					Stage       string `json:"stage"`
					SubjectRef  string `json:"subject_ref"`
					Disposition string `json:"disposition"`
					CreatedAt   string `json:"created_at"`
				} `json:"record"`
				Events []json.RawMessage `json:"events"`
			} `json:"items"`
		}
		if err := pipelineGet(ctx, h, "/v1/ledger/decisions", v, &r); err != nil {
			return RawPage{}, err
		}
		if r.Items == nil || len(r.Items) > limit {
			return RawPage{}, ErrSchema
		}
		rows := make([]json.RawMessage, len(r.Items))
		for i, e := range r.Items {
			b, err := json.Marshal(map[string]any{"decision_id": e.Record.DecisionID, "stage": e.Record.Stage, "subject_ref": e.Record.SubjectRef,
				"disposition": e.Record.Disposition, "created_at": e.Record.CreatedAt, "events": len(e.Events)})
			if err != nil {
				return RawPage{}, err
			}
			rows[i] = b
		}
		return RawPage{Rows: rows, Truncated: len(rows) == limit}, nil
	}, nil), nil
}

// PipelineAdminStatus reads GET /v1/admin/status: app, version, store name,
// database reachability and delivery counters (dead letters, drainer
// sessions). Scope pipeline.admin, which is separate from pipeline.read;
// bind it only with an admin credential.
func PipelineAdminStatus(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "pipeline.admin_status", Label: "Pipeline admin status",
		Columns: pnames(ptext("app"), ptext("version"), ptext("store"), ptext("database"), pjson("delivery"))}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		return pipelineObject(ctx, h, "/v1/admin/status", nil)
	}, nil)
}

// PipelineAdminConfig reads GET /v1/admin/config as an allow-list: the
// generation in force, when it loaded, the route rule count/version and
// destination names, and keys pending a restart. The provider's answer also
// carries file digests and paths, service URLs, base directories, fetch and
// reload settings and the last reload error; none is declared, so none is
// returned. There is no reload (POST /v1/admin/config/reload is not
// offered). Scope pipeline.admin.
func PipelineAdminConfig(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "pipeline.admin_config", Label: "Pipeline admin config",
		Columns: pnames(pint8("generation"), otime("loaded_at"), pjson("route"), pjson("pending_restart"))}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		return pipelineObject(ctx, h, "/v1/admin/config", nil)
	}, nil)
}

// PipelinePullSources lists configured pull sources with GET
// /v1/pull/sources, or one by name with GET /v1/pull/sources/{name}
// (Query.ID). Cursors, checkpoints, schedule detail and the last run (which can
// carry error text) are not declared. Not paginated. Scope pipeline.read.
func PipelinePullSources(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "pipeline.pull_sources", Label: "Pipeline pull sources", Filters: []string{"id"}, Key: []string{"name"},
		Columns: pnames(ptext("name"), ptext("kind"), pbool("enabled"), ptext("source"), pint4("streams"), pint4("streams_with_errors"),
			pint8("records"), pint8("dead_letters"))}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		if q.ID != "" {
			id, err := pipelineSubject(q)
			if err != nil {
				return RawPage{}, err
			}
			return pipelineObject(ctx, h, "/v1/pull/sources/"+id, nil)
		}
		pg, err := pipelineRows(ctx, h, "/v1/pull/sources", nil, "items", 1<<20)
		if err != nil {
			return pg, err
		}
		if len(pg.Rows) > q.Limit {
			pg.Rows, pg.Truncated = pg.Rows[:q.Limit], true
		}
		return pg, nil
	}, nil)
}

// PipelinePullRuns lists recent pull runs, newest first, with GET
// /v1/pull/runs (limit 200). source optionally selects one pull source and is
// fixed at construction. Run error text and detail are not declared. No
// cursor; Truncated when the page is full. Scope pipeline.read.
func PipelinePullRuns(h HTTP, p Policy, source string) (*Source, error) {
	if source != "" && !pipelineID.MatchString(source) {
		return nil, fmt.Errorf("%w: pull source", ErrInvalid)
	}
	d := Descriptor{ID: "pipeline.pull_runs", Label: "Pipeline pull runs", Key: []string{"id"},
		Columns: pnames(ptext("id"), ptext("source"), ptext("trigger"), pbool("dry_run"), ptext("status"), ptime("started_at"), otime("finished_at"),
			pint4("streams"), pint4("batches"), pint4("records"), pint4("delivered"), pint4("duplicates"), pint4("rejected"), otext("error_class"))}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		limit := min(q.Limit, pipelineMaxLimit)
		v := url.Values{"limit": {strconv.Itoa(limit)}}
		if source != "" {
			v.Set("source", source)
		}
		pg, err := pipelineRows(ctx, h, "/v1/pull/runs", v, "items", limit)
		pg.Truncated = err == nil && len(pg.Rows) == limit
		return pg, err
	}, nil), nil
}
