package profiles

import (
	"github.com/hollis-labs/manifold-modules/connect"
)

type readAdapter func(connect.HTTP, connect.Policy) *connect.Source

// Only fixed, read-only schemas belong here. A factory creates a separate
// source (including its cache) for each provider installation.
var services = map[string][]readAdapter{
	"cerberus":          {connect.Cerberus, connect.CerberusHosts, connect.CerberusFleetSnapshot},
	"registry":          {connect.RegistryRecords},
	"ops":               {connect.OpsItems},
	"tether":            {connect.TetherSessions, connect.TetherSeats, connect.TetherSession, connect.TetherEvents},
	"events":            {connect.EventsActivity},
	"fleet":             {connect.FleetPresence},
	"pipeline":          {connect.PipelineItems},
	"tesseract":         {connect.TesseractNamespaces, connect.TesseractQueue},
	"artifacts":         {connect.ArtifactsRecent},
	"code-intelligence": {connect.CodeIntelligenceRepos},
	"model-intel":       {connect.ModelIntelOfferings},
	"diff-service":      {connect.DiffServiceCapabilities},
	"usage-monitor":     {connect.UsageMonitorSources, connect.UsageMonitorCapacity},
	"transcripts":       {connect.TranscriptStats},
	"llm-gateway":       {connect.LLMGatewayStatus, connect.LLMGatewayRevisions},
	"mcp-gateway":       {connect.MCPGatewayUpstreams},
}

// BuiltinCatalog describes fixed read-only HTTP services without resolving
// a URL, loading a credential or opening a connection. Dynamic contracts and
// providers whose available actions depend on the binding use Config.Open.
func BuiltinCatalog() (connect.Catalog, error) {
	var sources []*connect.Source
	for _, adapters := range services {
		for _, makeSource := range adapters {
			sources = append(sources, makeSource(connect.HTTP{}, connect.Policy{}))
		}
	}
	reg, err := connect.NewRegistry(sources...)
	if err != nil {
		return connect.Catalog{}, err
	}
	return reg.Catalog(), nil
}
