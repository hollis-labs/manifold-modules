package chat

import "strings"

// Browser routes are deliberately closed. Server policy pushes and replays use
// their own client; adding an upstream endpoint must not expose the host token.
var browserProxyRoutes = map[string][]string{
	"GET": {
		"/seats", "/grants", "/approvals", "/seats/{id}/archived",
		"/sessions/{id}", "/sessions/{id}/usage", "/sessions/{id}/logs",
		"/chat/v1/conversations/{id}", "/chat/v1/conversations/{id}/events",
		"/chat/v1/conversations/{id}/history", "/chat/v1/conversations/{id}/search",
		"/decisions", "/decisions/{id}", "/decisions/export", "/decisions/events",
		"/policy", "/policy/effective", "/denials",
		// The roster's Agency > Division > Cell structure, kept by the seat host.
		"/agencies",
	},
	"POST": {
		"/approvals/answer", "/seats/{id}/send", "/seats/{id}/sessions",
		"/sessions/{id}/start", "/sessions/{id}/stop", "/sessions/{id}/restart",
		"/sessions/{id}/reset", "/sessions/{id}/restore",
		"/chat/v1/agents/{id}/conversation", "/chat/v1/agents/{id}/conversation/reset",
		"/chat/v1/conversations/{id}/attachments", "/chat/v1/conversations/{id}/lease",
		"/chat/v1/conversations/{id}/lease/takeover", "/chat/v1/conversations/{id}/turns",
		"/chat/v1/conversations/{id}/runs/{id}/cancel", "/chat/v1/conversations/{id}/approvals/{id}",
		"/decisions/{id}/feedback",
		"/agencies", "/agencies/{id}/divisions", "/divisions/{id}/cells",
	},
	"PATCH": {"/seats/{id}", "/sessions/{id}", "/agencies/{id}", "/divisions/{id}", "/cells/{id}"},
	"DELETE": {
		"/sessions/{id}", "/sessions/{id}/queue/{id}", "/seats/{id}/grants/{id}",
		"/chat/v1/conversations/{id}/attachments/{id}",
		"/agencies/{id}", "/divisions/{id}", "/cells/{id}",
	},
}

func browserProxyAllowed(method, path string) bool {
	parts := strings.Split(path, "/")
	for _, part := range parts[1:] {
		if part == "" || part == "." || part == ".." || strings.ContainsAny(part, `\%`) {
			return false
		}
	}
	for _, route := range browserProxyRoutes[method] {
		want := strings.Split(route, "/")
		if len(want) != len(parts) {
			continue
		}
		matches := true
		for i, part := range want {
			if part != "{id}" && part != parts[i] {
				matches = false
				break
			}
		}
		if matches {
			return true
		}
	}
	return false
}
