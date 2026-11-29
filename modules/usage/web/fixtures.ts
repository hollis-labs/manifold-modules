/** Deterministic populated and empty data for visual acceptance; never used by production views. */
import type { UsageNowPayload } from "./types"

export const usageNowFixture: UsageNowPayload = {
  fetched_at: "2026-11-29T12:00:00Z",
  live: true,
  use_it_or_lose_it: [],
  next_resets: [],
  sources: [],
  accounts: [
    {
      id: "fixture-subscription",
      provider: "anthropic",
      kind: "subscription",
      label: "Engineering subscription",
      plan: "Team",
      enabled: true,
      health: "ok",
      stale: false,
      observed_at: "2026-11-29T12:00:00Z",
      collector: "fixture",
      source_id: "fixture-source",
      windows: [
        {
          id: "weekly",
          model: "All models",
          unit: "percent",
          used: 84,
          limit: 100,
          remaining: 16,
          resets_at: "2026-12-01T12:00:00Z",
        },
        { id: "daily", model: "Interactive", unit: "percent", used: 30, limit: 100, remaining: 70 },
      ],
    },
    {
      id: "fixture-blocked",
      provider: "openai",
      kind: "subscription",
      label: "Parent exhausted subscription",
      enabled: true,
      health: "stale",
      stale: true,
      latest_error: "Collector request timed out; the last successful reading is shown.",
      windows: [
        {
          id: "child",
          unit: "percent",
          used: 20,
          limit: 100,
          remaining: 80,
          parent_blocked: true,
          blocked_by_window: "weekly",
        },
      ],
    },
    {
      id: "fixture-credit",
      provider: "openai",
      kind: "credit",
      label: "Research credits",
      enabled: true,
      health: "unknown",
      stale: false,
      windows: [{ id: "balance", kind: "balance", unit: "usd", remaining: null }],
    },
  ],
}
export const usageEmptyFixture: UsageNowPayload = { ...usageNowFixture, accounts: [] }
