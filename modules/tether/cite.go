package tether

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/tetherlink"
)

// Cite: the references this module resolves, through the gateway. Each is a read, and only a
// read: the client cite uses may call the tools in citeAllowed and nothing else.
// Revisioned Tesseract items use history; workspace items have no history and use
// tesseract_get. That owner preview deliberately counts as a use of the workspace item.
//
// Ported from Basalisk's resolver (internal/api/cite.go).

// citeAllowed are the only gateway tools a reference is looked up with. All read.
var citeAllowed = tetherlink.Allowed{
	"torque_task_get": true, "torque_epic_get": true, "torque_project_get": true,
	"torque_sprint_get": true, "torque_plan_get": true,
	"tesseract_history":      true,
	"tesseract_get":          true,
	"tether_registry_lookup": true, "tether_message_trace": true,
	"caster_get": true,
}

// citeConcurrency bounds the gateway calls one batch makes at once.
const citeConcurrency = 6

var (
	ulidRe = regexp.MustCompile(`^[0-7][0-9A-HJKMNP-TV-Z]{25}$`)
	// A memory key's namespace starts with one of Tesseract's roots (app, org, project, session,
	// system, user, and the older agent, shared and global) and, but for system, the scope's id, as
	// the page reads it: a bare "owner/repo#12" stays a pull request and "app#41" is no key.
	tessKeyRe = regexp.MustCompile(`^([a-z]{3,16}@)?` + tessNamespace + `#[A-Za-z0-9_.:-]{1,160}$`)
	// The handoff form agents write for a workspace item: "workspace NAMESPACE, key KEY".
	tessHandoffRe = regexp.MustCompile(`(?i)^workspace\s+(` + tessNamespace + `),?\s+key\s+([A-Za-z0-9_.:-]{1,160})$`)
	urnRe         = regexp.MustCompile(`^msg://[a-z][a-z0-9-]{0,31}/[A-Za-z0-9_.@:/-]{1,300}$`)
	uuidRe        = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	casterRe      = regexp.MustCompile(`^caster://[A-Za-z0-9_.-]{1,128}/[A-Za-z0-9_.:-]{1,256}$`)
	// A message as the page writes it: tach:message/<uuid> (also tach://message/ and msg/).
	tachMessageRe = regexp.MustCompile(`(?i)^tach:/{0,2}(?:message|msg)/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`)
)

// tessNamespace is a Tesseract namespace: "system" alone or with more segments, or another root
// with its id ("project/surface/knowledge/designs").
const tessNamespace = `(?:system(?:/[A-Za-z0-9_.-]{1,64}){0,10}|(?:app|org|project|session|user|agent|shared|global)(?:/[A-Za-z0-9_.-]{1,64}){1,10})`

// tesseractKeyRef reads a written memory key: [domain@]namespace#key, or the handoff form
// "workspace NAMESPACE, key KEY" (a workspace item). "" when it is neither.
func tesseractKeyRef(ref string) string {
	ref = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(ref), "tesseract:"))
	if m := tessHandoffRe.FindStringSubmatch(strings.TrimSuffix(ref, ".")); m != nil {
		return "workspace@" + m[1] + "#" + m[2]
	}
	if tessKeyRe.MatchString(ref) {
		return ref
	}
	return ""
}

func torqueRe(prefix string) *regexp.Regexp {
	return regexp.MustCompile(`^` + prefix + `-\d{8}-\d{4}$`)
}

func (m *mod) refs() []module.RefKind {
	// A kind is ready when its service is read over HTTP or the gateway is set.
	ready := func(kind string) func(context.Context, module.Host) bool {
		return func(_ context.Context, h module.Host) bool {
			if m.link != nil {
				return true
			}
			c := h.Config()
			return gatewaySet(c) || recordURLSet(c, kind)
		}
	}
	kind := func(id, label string, re *regexp.Regexp, one func(ctx context.Context, c tetherlink.Caller, id string, full bool) (module.RefEntity, error)) module.RefKind {
		return module.RefKind{Parse: func(ref, hint string) (string, bool) {
			if id == "tesseract.item" || id == "tesseract.key" {
				if value, ok := strings.CutPrefix(ref, "tesseract.item:"); ok && id == "tesseract.item" {
					return strings.ToUpper(value), value != ""
				}
				if key := tesseractKeyRef(ref); key != "" && id == "tesseract.key" && strings.HasPrefix(strings.ToLower(strings.TrimSpace(ref)), "workspace") {
					return key, true
				}
				if value, ok := module.RefPrefixes("tesseract")(ref, hint); ok {
					return value, strings.Contains(value, "#") == (id == "tesseract.key")
				}
			}
			// Recognize syntax before ID validation, so malformed written references
			// still receive Cite's unsupported answer. CW in prose always names a task, also
			// written with a leading # as in an issue tracker.
			torque := strings.TrimPrefix(ref, "#")
			switch id {
			case "torque.task":
				return torque, strings.HasPrefix(torque, "CW-")
			case "torque.epic":
				return torque, strings.HasPrefix(torque, "EP-")
			case "torque.project":
				return torque, strings.HasPrefix(torque, "PRJ-")
			case "torque.sprint":
				return torque, strings.HasPrefix(torque, "SP-")
			case "torque.plan":
				return torque, strings.HasPrefix(torque, "PL-")
			case "caster.doc":
				return ref, strings.HasPrefix(ref, "caster://")
			case "tether.agent":
				return ref, strings.HasPrefix(ref, "msg://")
			case "tether.message":
				if m := tachMessageRe.FindStringSubmatch(ref); m != nil {
					return strings.ToLower(m[1]), true
				}
			}
			return ref, re.MatchString(ref)
		}, Kind: id, Label: label, ID: re, Ready: ready(id), Normalize: normalize(id),
			Resolve: func(ctx context.Context, _ module.Host, ids []string) (map[string]module.RefEntity, error) {
				c, err := m.citeClient()
				if err != nil {
					return nil, err
				}
				return resolveEach(ctx, ids, func(ctx context.Context, id string) (module.RefEntity, error) { return one(ctx, c, id, false) })
			},
			Record: func(ctx context.Context, _ module.Host, id string) (module.RefEntity, error) {
				c, err := m.citeClient()
				if err != nil {
					return module.RefEntity{}, err
				}
				e, err := one(ctx, c, id, true)
				if notFound(err) {
					return e, module.ErrRefNotFound
				}
				return e, err
			}}
	}
	return []module.RefKind{
		kind("torque.task", "Torque task", torqueRe("CW"), torqueTask),
		kind("torque.epic", "Torque epic", torqueRe("EP"), torqueContainer("torque_epic_get", "Epic")),
		kind("torque.project", "Torque project", torqueRe("PRJ"), torqueContainer("torque_project_get", "Project")),
		kind("torque.sprint", "Torque sprint", torqueRe("SP"), torqueContainer("torque_sprint_get", "Sprint")),
		kind("torque.plan", "Torque plan", regexp.MustCompile(`^(CW|PL)-\d{8}-\d{4}$`), torquePlan),
		kind("tesseract.item", "Tesseract item", ulidRe, tesseractItem),
		kind("tesseract.key", "Tesseract key", tessKeyRe, tesseractKey),
		kind("tether.agent", "Tether agent", urnRe, tetherAgent),
		kind("tether.message", "Tether message", uuidRe, tetherMessage),
		kind("caster.doc", "Caster document", casterRe, casterDoc),
	}
}

// normalize maps a written form of a Tesseract reference to its canonical id; other kinds keep
// theirs.
func normalize(kind string) func(context.Context, module.Host, string) string {
	switch kind {
	case "tesseract.item":
		return func(_ context.Context, _ module.Host, id string) string {
			id = strings.TrimSpace(id)
			id = strings.TrimPrefix(strings.TrimPrefix(id, "tesseract.item:"), "tesseract:")
			return strings.ToUpper(id)
		}
	case "tesseract.key":
		return func(_ context.Context, _ module.Host, id string) string {
			if key := tesseractKeyRef(id); key != "" {
				return key
			}
			return id
		}
	}
	return nil
}

// citeClient is a client that may call the read tools in citeAllowed only: Torque's and
// Tesseract's over their HTTP APIs when their URLs are set, the rest through the gateway.
func (m *mod) citeClient() (tetherlink.Caller, error) {
	if m.link != nil {
		return m.link, nil
	}
	cfg := m.h.Config()
	var gateway tetherlink.Caller
	if c := tetherlink.New("tether", tetherlink.Config{URL: cfg.String("tether_url"), TokenFile: cfg.String("tether_token_file"), Command: cfg.String("tether_command")}, citeAllowed); c != nil {
		gateway = c
	}
	r := newRecords(cfg, gateway)
	if r.torque == nil && r.tesseract == nil {
		if gateway == nil {
			return nil, errNotConfigured
		}
		return gateway, nil
	}
	return r, nil
}

// resolveEach looks the ids up a few at a time. One that is not there is left out; when every
// lookup failed for another reason, that is the batch's error.
func resolveEach(ctx context.Context, ids []string, one func(context.Context, string) (module.RefEntity, error)) (map[string]module.RefEntity, error) {
	var (
		mu     sync.Mutex
		wg     sync.WaitGroup
		out    = map[string]module.RefEntity{}
		failed error
		ok     int
		sem    = make(chan struct{}, citeConcurrency)
	)
	for _, id := range ids {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			e, err := one(ctx, id)
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err == nil:
				out[id] = e
				ok++
			case notFound(err):
				ok++
			default:
				failed = err
			}
		}()
	}
	wg.Wait()
	if failed != nil && ok == 0 {
		return nil, failed
	}
	return out, nil
}

var errMissing = errors.New("not found")

// notFound reports whether a tool's failure says the record is not there (or may not be read,
// which the tools do not tell apart).
func notFound(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, errMissing) || errors.Is(err, module.ErrRefNotFound) {
		return true
	}
	var r *tetherlink.RefusedError
	if errors.As(err, &r) {
		d := strings.ToLower(r.Detail)
		return strings.Contains(d, "not_found") || strings.Contains(d, "not found") || strings.Contains(d, "deleted") ||
			strings.Contains(d, "no such") || strings.Contains(d, "unknown")
	}
	return false
}

// ---- Projections ----

func excerpt(s string, n int) string {
	s = strings.TrimSpace(s)
	if r := []rune(s); len(r) > n {
		cut := strings.LastIndexAny(string(r[:n]), " \n")
		if cut < n/2 {
			cut = len(string(r[:n]))
		}
		return strings.TrimSpace(string(r[:n])[:cut]) + "…"
	}
	return s
}

// firstLine is a note's title from its first non-blank line: a Markdown heading's text, or the
// line itself. A line indented four spaces or a tab is code, never a heading, so its "#" stays.
func firstLine(s string) string {
	for _, line := range strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		if indented(line) {
			return strings.TrimSpace(line)
		}
		return strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(line), "# "))
	}
	return ""
}

// indented reports whether a Markdown line is an indented code line: four spaces or a tab first.
func indented(line string) bool {
	return strings.HasPrefix(line, "\t") || strings.HasPrefix(line, "    ")
}

func addField(fields []module.RefField, label, value string, mono bool) []module.RefField {
	if strings.TrimSpace(value) == "" {
		return fields
	}
	return append(fields, module.RefField{Label: label, Value: value, Mono: mono})
}

func status(s string) *module.RefStatus {
	if s == "" {
		return nil
	}
	return &module.RefStatus{Label: s, Tone: module.StatusTone(s)}
}

// pick returns the first non-empty string among the keys, whichever case the tool used.
func pick(m map[string]any, keys ...string) string {
	for _, k := range keys {
		for _, name := range []string{k, strings.ToUpper(k[:1]) + k[1:]} {
			switch v := m[name].(type) {
			case string:
				if v != "" {
					return v
				}
			case map[string]any: // a sql.Null wrapper: {String, Valid}
				if s, _ := v["String"].(string); s != "" {
					return s
				}
			}
		}
	}
	return ""
}

func torqueTask(ctx context.Context, c tetherlink.Caller, id string, full bool) (module.RefEntity, error) {
	args := map[string]any{"id": id, "format": "typed", "comments": "false"}
	if full {
		args["comments"], args["comments_limit"] = "true", "25"
	}
	raw, err := c.Call(ctx, "torque_task_get", args)
	if err != nil {
		return module.RefEntity{}, err
	}
	var out struct {
		Data struct {
			ID          string `json:"id"`
			Title       string `json:"title"`
			Status      string `json:"status"`
			Priority    int    `json:"priority"`
			Description string `json:"description"`
			ProjectID   string `json:"project_id"`
			EpicID      string `json:"epic_id"`
			SprintID    string `json:"sprint_id"`
			Kind        string `json:"kind"`
			UpdatedAt   string `json:"updated_at"`
			Tags        []struct {
				Name string `json:"name"`
			} `json:"tags"`
			Comments []struct {
				Author    string `json:"author"`
				Content   string `json:"content"`
				CreatedAt string `json:"created_at"`
			} `json:"comments"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out.Data.Title == "" {
		return module.RefEntity{}, errors.New("unreadable task")
	}
	t := out.Data
	tags := make([]string, len(t.Tags))
	for i, tag := range t.Tags {
		tags[i] = tag.Name
	}
	e := module.RefEntity{
		Title: t.Title, Subtitle: "Torque task", Description: excerpt(t.Description, 320),
		Status: status(t.Status), UpdatedAt: t.UpdatedAt, ChipLabel: "Task: " + t.Title,
	}
	e.Fields = addField(e.Fields, "Priority", fmt.Sprintf("P%d", t.Priority), false)
	e.Fields = addField(e.Fields, "Project", t.ProjectID, true)
	e.Fields = addField(e.Fields, "Epic", t.EpicID, true)
	e.Fields = addField(e.Fields, "Sprint", t.SprintID, true)
	e.Fields = addField(e.Fields, "Kind", t.Kind, false)
	e.Fields = addField(e.Fields, "Tags", strings.Join(tags, ", "), false)
	if full {
		var b strings.Builder
		b.WriteString(strings.TrimSpace(t.Description))
		if len(t.Comments) > 0 {
			b.WriteString("\n\n---\n\n## Comments\n")
			for _, cm := range t.Comments {
				fmt.Fprintf(&b, "\n**%s** · %s\n\n%s\n", cm.Author, cm.CreatedAt, strings.TrimSpace(cm.Content))
			}
		}
		e.Body = b.String()
	}
	return e, nil
}

// Torque plans are tasks (CW IDs), with phases beside the task in the plan envelope.
func torquePlan(ctx context.Context, c tetherlink.Caller, id string, full bool) (module.RefEntity, error) {
	raw, err := c.Call(ctx, "torque_plan_get", map[string]any{"plan_id": id})
	if err != nil {
		return module.RefEntity{}, err
	}
	var out struct {
		Data struct {
			Task struct{ ID, Title, Status, Description, UpdatedAt string } `json:"task"`
		} `json:"data"`
	}
	if json.Unmarshal([]byte(raw), &out) != nil || out.Data.Task.ID != id {
		return module.RefEntity{}, errors.New("unreadable plan")
	}
	task := out.Data.Task
	entity := module.RefEntity{Title: task.Title, Subtitle: "Torque plan", ChipLabel: "Plan: " + task.Title,
		Description: excerpt(task.Description, 320), Status: status(task.Status), UpdatedAt: task.UpdatedAt}
	if full {
		entity.Body = task.Description
	}
	return entity, nil
}

func torqueContainer(tool, label string) func(context.Context, tetherlink.Caller, string, bool) (module.RefEntity, error) {
	return func(ctx context.Context, c tetherlink.Caller, id string, full bool) (module.RefEntity, error) {
		raw, err := c.Call(ctx, tool, map[string]any{"id": id})
		if err != nil {
			return module.RefEntity{}, err
		}
		var out struct {
			Data map[string]any `json:"data"`
		}
		if err := json.Unmarshal([]byte(raw), &out); err != nil || out.Data == nil {
			return module.RefEntity{}, fmt.Errorf("unreadable %s", strings.ToLower(label))
		}
		title := pick(out.Data, "title", "name")
		if title == "" {
			title = id
		}
		description := pick(out.Data, "description", "goal", "summary")
		e := module.RefEntity{
			Title: title, Subtitle: "Torque " + strings.ToLower(label), Description: excerpt(description, 320),
			UpdatedAt: pick(out.Data, "updated_at", "updatedAt"), ChipLabel: label + ": " + title,
			Status: status(pick(out.Data, "status")),
		}
		e.Fields = addField(e.Fields, "Project", pick(out.Data, "project_id", "projectID"), true)
		if full {
			e.Body = description
		}
		return e, nil
	}
}

// tesseractRevision is one revision as tesseract_history answers it.
type tesseractRevision struct {
	RevisionID   string   `json:"revision_id"`
	ItemID       string   `json:"item_id"`
	MemoryID     string   `json:"memory_id"`
	Domain       string   `json:"domain"`
	Namespace    string   `json:"namespace"`
	Key          string   `json:"key"`
	MemoryKey    string   `json:"memory_key"`
	VersionToken string   `json:"version_token"`
	Status       string   `json:"status"`
	UpdatedAt    string   `json:"updated_at"`
	CreatedAt    string   `json:"created_at"`
	Tags         []string `json:"tags"`
	Author       struct {
		AgentID string `json:"agent_id"`
	} `json:"author"`
	Payload struct {
		Summary string `json:"summary"`
		Body    string `json:"body"`
	} `json:"payload"`
}

// historyLimit bounds the revisions a record's History lists.
const historyLimit = 10

// historyArgs is a tesseract_history call's limit: the newest revision for a preview, a few for a
// record's History.
func historyArgs(args map[string]any, full bool) map[string]any {
	args["limit"] = 1
	if full {
		args["limit"] = historyLimit
	}
	return args
}

// revisions reads every revision out of a tesseract_history answer, newest first.
func revisions(raw string) []tesseractRevision {
	var page struct {
		Results []tesseractRevision `json:"results"`
	}
	var list []tesseractRevision
	if err := json.Unmarshal([]byte(raw), &page); err == nil && len(page.Results) > 0 {
		return page.Results
	}
	_ = json.Unmarshal([]byte(raw), &list)
	return list
}

// withHistory is a record's entity with its revisions as "Revision" fields, newest first: when
// each was made and by whom (time · author), for the card's History.
func withHistory(e module.RefEntity, revs []tesseractRevision) module.RefEntity {
	for _, r := range revs {
		when := r.CreatedAt
		if when == "" {
			when = r.UpdatedAt
		}
		value := strings.TrimSpace(strings.Join(nonEmpty(when, r.Author.AgentID), " · "))
		if value != "" {
			e.Fields = append(e.Fields, module.RefField{Label: "Revision", Value: value})
		}
	}
	return e
}

func nonEmpty(xs ...string) []string {
	out := xs[:0:0]
	for _, x := range xs {
		if strings.TrimSpace(x) != "" {
			out = append(out, x)
		}
	}
	return out
}

// newestRevision reads the newest revision out of a tesseract_history answer: a bare array, or
// {results, manifest} when a limit was given.
func newestRevision(raw string) (tesseractRevision, error) {
	var page struct {
		Results []tesseractRevision `json:"results"`
	}
	var list []tesseractRevision
	if err := json.Unmarshal([]byte(raw), &page); err == nil && len(page.Results) > 0 {
		list = page.Results
	} else if err := json.Unmarshal([]byte(raw), &list); err != nil {
		return tesseractRevision{}, errors.New("unreadable Tesseract history")
	}
	if len(list) == 0 {
		return tesseractRevision{}, errMissing
	}
	return list[0], nil
}

// tesseractType names the kind of note from where it lives: ".../workspace/design" is a
// Design, ".../memory/handoffs" a Handoff.
func tesseractType(namespace string) string {
	seg := namespace
	if i := strings.LastIndexByte(namespace, '/'); i >= 0 {
		seg = namespace[i+1:]
	}
	seg = strings.TrimSuffix(seg, "s")
	if seg == "" {
		return "Note"
	}
	return strings.ToUpper(seg[:1]) + seg[1:]
}

func tesseractEntity(r tesseractRevision, full bool) module.RefEntity {
	key := r.Key
	if key == "" {
		key = r.MemoryKey
	}
	title := firstLine(r.Payload.Body)
	if title == "" || len(title) > 140 {
		title = excerpt(r.Payload.Summary, 140)
	}
	if title == "" {
		title = key
	}
	if title == "" {
		title = r.ItemID
	}
	updated := r.UpdatedAt
	if updated == "" {
		updated = r.CreatedAt
	}
	e := module.RefEntity{
		Title: title, Subtitle: strings.TrimSpace("Tesseract " + r.Domain), Description: excerpt(r.Payload.Summary, 320),
		UpdatedAt: updated, ChipLabel: tesseractType(r.Namespace) + ": " + title, Status: status(r.Status),
	}
	e.Fields = addField(e.Fields, "Kind", tesseractType(r.Namespace), false)
	e.Fields = addField(e.Fields, "Namespace", r.Namespace, true)
	e.Fields = addField(e.Fields, "Key", key, true)
	e.Fields = addField(e.Fields, "Tags", strings.Join(r.Tags, ", "), false)
	e.Fields = addField(e.Fields, "Author", r.Author.AgentID, true)
	e.Fields = addField(e.Fields, "Version", r.VersionToken, true)
	e.Preview = markdownPreview(r.Payload.Body)
	if full {
		e.Body = r.Payload.Body
		if e.Body == "" {
			e.Body = r.Payload.Summary
		}
	}
	return e
}

// blankTrimmed drops blank lines before and after the text, and nothing else: never a line's
// indentation (code, in Markdown) or its trailing spaces (a line break).
func blankTrimmed(lines []string) []string {
	blank := func(l string) bool { return strings.TrimSpace(l) == "" }
	for len(lines) > 0 && blank(lines[0]) {
		lines = lines[1:]
	}
	for len(lines) > 0 && blank(lines[len(lines)-1]) {
		lines = lines[:len(lines)-1]
	}
	return lines
}

// previewLines bounds the Markdown a Tesseract preview carries.
const previewLines = 8

// markdownPreview is the start of a note's Markdown body, for the card: its first lines (blank
// lines between paragraphs kept), nil when there is no body.
func markdownPreview(body string) *module.RefPreview {
	lines := blankTrimmed(strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n"))
	if len(lines) == 0 {
		return nil
	}
	p := &module.RefPreview{Kind: "text", Start: 1, Total: len(lines)}
	if len(lines) > previewLines {
		lines, p.Truncated = lines[:previewLines], true
	}
	for i, l := range lines {
		if r := []rune(l); len(r) > 240 {
			lines[i] = string(r[:240]) + "…"
		}
	}
	p.Lines = lines
	return p
}

func tesseractItem(ctx context.Context, c tetherlink.Caller, id string, full bool) (module.RefEntity, error) {
	raw, err := c.Call(ctx, "tesseract_history", historyArgs(map[string]any{"item_id": id}, full))
	if historyUnavailable(err) {
		return tesseractCurrent(ctx, c, map[string]any{"item_id": id}, full)
	}
	if err != nil {
		return module.RefEntity{}, err
	}
	r, err := newestRevision(raw)
	if err != nil {
		return module.RefEntity{}, err
	}
	if full {
		return withHistory(tesseractEntity(r, full), revisions(raw)), nil
	}
	return tesseractEntity(r, full), nil
}

func historyUnavailable(err error) bool {
	var refused *tetherlink.RefusedError
	return errors.As(err, &refused) && strings.Contains(refused.Detail, "history_unavailable")
}

// Workspace has a mutable current value, not a revision. Fetching it reinforces
// activation; that is intentional when the owner previews a citation.
func tesseractCurrent(ctx context.Context, c tetherlink.Caller, selector map[string]any, full bool) (module.RefEntity, error) {
	raw, err := c.Call(ctx, "tesseract_get", selector)
	if err != nil {
		return module.RefEntity{}, err
	}
	var item tesseractRevision
	if err := json.Unmarshal([]byte(raw), &item); err != nil || item.ItemID == "" || item.Domain != "workspace" {
		return module.RefEntity{}, errors.New("unreadable Tesseract workspace item")
	}
	return tesseractEntity(item, full), nil
}

// tesseractKey resolves "[domain@]namespace#key", including workspace drafts.
func tesseractKey(ctx context.Context, c tetherlink.Caller, ref string, full bool) (module.RefEntity, error) {
	domains := []string{"knowledge", "memory", "workspace"}
	if at := strings.IndexByte(ref, '@'); at > 0 && at < strings.IndexByte(ref, '#') {
		domains, ref = []string{ref[:at]}, ref[at+1:]
	}
	namespace, key, _ := strings.Cut(ref, "#")
	last := errMissing
	for _, domain := range domains {
		if domain == "workspace" {
			return tesseractCurrent(ctx, c, map[string]any{"domain": domain, "namespace": namespace, "key": key}, full)
		}
		raw, err := c.Call(ctx, "tesseract_history", historyArgs(map[string]any{"domain": domain, "namespace": namespace, "key": key}, full))
		if historyUnavailable(err) {
			return tesseractCurrent(ctx, c, map[string]any{"domain": "workspace", "namespace": namespace, "key": key}, full)
		}
		if err == nil {
			r, rerr := newestRevision(raw)
			if rerr == nil {
				if full {
					return withHistory(tesseractEntity(r, full), revisions(raw)), nil
				}
				return tesseractEntity(r, full), nil
			}
			last = rerr
			continue
		}
		last = err
		// A namespace that does not hold this domain answers a validation error: keep looking.
		var refused *tetherlink.RefusedError
		if !errors.As(err, &refused) {
			return module.RefEntity{}, err
		}
	}
	if !notFound(last) {
		var refused *tetherlink.RefusedError
		if errors.As(last, &refused) {
			return module.RefEntity{}, errMissing
		}
	}
	return module.RefEntity{}, last
}

func tetherAgent(ctx context.Context, c tetherlink.Caller, urn string, full bool) (module.RefEntity, error) {
	raw, err := c.Call(ctx, "tether_registry_lookup", map[string]any{"urn": urn})
	if err != nil {
		return module.RefEntity{}, err
	}
	var p map[string]any
	if err := json.Unmarshal([]byte(raw), &p); err != nil {
		return module.RefEntity{}, errors.New("unreadable registry profile")
	}
	if inner, ok := p["profile"].(map[string]any); ok {
		p = inner
	}
	name := pick(p, "display_name", "name", "handle", "title")
	if name == "" {
		name = urn[strings.LastIndexByte(urn, '/')+1:]
	}
	e := module.RefEntity{
		Title: name, Subtitle: "Tether " + strings.TrimSpace(pick(p, "kind")), Description: excerpt(pick(p, "description", "about", "summary"), 320),
		ChipLabel: "Agent: " + name, Status: status(pick(p, "status")), UpdatedAt: pick(p, "updated_at"),
	}
	e.Fields = addField(e.Fields, "Handle", pick(p, "handle"), true)
	if full {
		e.Body = prettyJSON(p) // a JSON document: the page draws it as fields
	}
	return e, nil
}

func tetherMessage(ctx context.Context, c tetherlink.Caller, id string, full bool) (module.RefEntity, error) {
	raw, err := c.Call(ctx, "tether_message_trace", map[string]any{"message_id": id})
	if err != nil {
		return module.RefEntity{}, err
	}
	var t map[string]any
	if err := json.Unmarshal([]byte(raw), &t); err != nil {
		return module.RefEntity{}, errors.New("unreadable message trace")
	}
	msg := t
	for _, k := range []string{"message", "envelope"} {
		if inner, ok := t[k].(map[string]any); ok {
			msg = inner
			break
		}
	}
	from, to := pick(msg, "from", "sender"), pick(msg, "to", "recipient")
	subject := pick(msg, "subject", "title", "kind")
	title := subject
	if title == "" {
		title = "Message " + id[:8]
	}
	e := module.RefEntity{
		Title: title, Subtitle: "Tether message", ChipLabel: "Message: " + title,
		Status: status(pick(msg, "state", "status")), UpdatedAt: pick(msg, "updated_at", "created_at"),
	}
	e.Fields = addField(e.Fields, "From", from, true)
	e.Fields = addField(e.Fields, "To", to, true)
	if full {
		// The delivery trace, as a JSON document (the message's text is read in its mailbox).
		e.Subtitle = "Tether message · delivery trace"
		e.Body = prettyJSON(t)
	}
	return e, nil
}

// casterMaxBytes bounds the text a Caster record is read with.
const casterMaxBytes = 256 << 10

// casterPreviewBytes is what a preview reads first: enough for a Markdown excerpt.
const casterPreviewBytes = 4096

// casterSummaryBytes is what a preview reads, once more, of a JSON document cut short at
// casterPreviewBytes, to summarize it. A document longer than this is not summarized.
const casterSummaryBytes = 64 << 10

type casterAnswer struct {
	Content   string `json:"content"`
	State     string `json:"state"`
	Revision  any    `json:"revision"`
	Title     string `json:"title"`
	UpdatedAt string `json:"updated_at"`
	Truncated bool   `json:"truncated"`
}

func casterRead(ctx context.Context, c tetherlink.Caller, ref string, limit int) (casterAnswer, error) {
	raw, err := c.Call(ctx, "caster_get", map[string]any{"ref": ref, "max_bytes": limit})
	if err != nil {
		return casterAnswer{}, err
	}
	var d casterAnswer
	if err := json.Unmarshal([]byte(raw), &d); err != nil {
		return casterAnswer{}, errors.New("unreadable Caster document")
	}
	return d, nil
}

// casterDoc projects a Caster document. Its content is Markdown (front matter left out of the
// preview) or a JSON document: then the preview is a summary of it (summaryOfJSON), never a
// fragment of the text, and the record's Body is the JSON itself, which the page draws as
// fields (module.RefEntity.Body).
func casterDoc(ctx context.Context, c tetherlink.Caller, ref string, full bool) (module.RefEntity, error) {
	limit := casterPreviewBytes
	if full {
		limit = casterMaxBytes
	}
	d, err := casterRead(ctx, c, ref, limit)
	if err != nil {
		return module.RefEntity{}, err
	}
	// The text past any front matter (a collab/v1 document has one) is Markdown or JSON.
	text := stripFrontMatter(d.Content)
	if !full && d.Truncated && looksLikeJSON(text) {
		if more, err := casterRead(ctx, c, ref, casterSummaryBytes); err == nil {
			d, text = more, stripFrontMatter(more.Content)
		}
	}
	doc, isJSON := parseJSONDoc(text)
	// JSON that does not parse because it was cut short; text that only starts like JSON
	// ("[Spec](…)", "[ ] a task") and was not cut is Markdown.
	cutJSON := !isJSON && d.Truncated && looksLikeJSON(text)
	title := strings.TrimSpace(d.Title)
	if title == "" && isJSON {
		if m, ok := doc.(map[string]any); ok {
			title = pick(m, "title", "name", "subject")
		}
	}
	if title == "" && !isJSON && !cutJSON {
		title = firstLine(text)
	}
	if title == "" {
		title = ref[strings.LastIndexByte(ref, '/')+1:]
	}
	e := module.RefEntity{
		Title: title, Subtitle: "Caster document", ChipLabel: "Caster: " + title,
		Status: status(d.State), UpdatedAt: d.UpdatedAt, Open: casterOpen(ref),
	}
	switch {
	case isJSON:
		e.Description = summaryOfJSON(doc)
	case cutJSON:
		e.Description = "A JSON document, too long to summarize here."
	default:
		e.Description = excerpt(text, 320)
	}
	if d.Revision != nil {
		e.Fields = addField(e.Fields, "Revision", fmt.Sprint(d.Revision), false)
	}
	if isJSON || cutJSON {
		e.Fields = addField(e.Fields, "Format", "JSON", false)
	}
	if full {
		switch {
		case isJSON:
			e.Body = strings.TrimSpace(d.Content) // front matter and all: the page lays out both
		case cutJSON: // no longer JSON, so shown as code
			e.Body = "```json\n" + strings.TrimRight(text, "\n") + "\n```\n\n…(cut short)"
		default:
			e.Body = d.Content
			if d.Truncated {
				e.Body += "\n\n…(cut short)"
			}
		}
	}
	return e, nil
}

// casterOpen is the module that shows a Caster document as its own, by its namespace: a collab
// diagram in Diagram, a collab draft in Drafts, Work's index ("work") and workspace namespaces
// ("w-<slug>") in Work (work.open-ref). The page runs the command when the app has it and falls
// back to the record window when it fails; scratch items and anything else with no window of
// its own are shown in the record window.
func casterOpen(ref string) *module.RefOpen {
	rest := strings.TrimPrefix(ref, "caster://")
	rest, _, _ = strings.Cut(rest, "@")
	ns, name, _ := strings.Cut(rest, "/")
	switch ns {
	case "collab":
		switch {
		case strings.HasPrefix(name, "diagram.") && !strings.HasSuffix(name, ".marks"):
			return &module.RefOpen{Command: "diagram.open", Args: map[string]any{"id": name}}
		case strings.HasPrefix(name, "draft.") && !strings.HasSuffix(name, ".marks"):
			return &module.RefOpen{Command: "drafts.open", Args: map[string]any{"id": name}}
		}
		return nil
	case "work":
		return &module.RefOpen{Command: "work.open-ref", Args: map[string]any{"ref": ref}}
	}
	if strings.HasPrefix(ns, "w-") { // a Work workspace's own namespace
		return &module.RefOpen{Command: "work.open-ref", Args: map[string]any{"ref": ref}}
	}
	return nil
}

func stripFrontMatter(s string) string {
	t := strings.TrimLeft(s, "\n")
	if !strings.HasPrefix(t, "---\n") {
		return s
	}
	if end := strings.Index(t[4:], "\n---"); end >= 0 {
		return strings.TrimSpace(t[4+end+4:])
	}
	return s
}

func prettyJSON(v any) string {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return ""
	}
	return clip(string(b), 20000)
}
