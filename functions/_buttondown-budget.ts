import type { AppEnv } from './_utils'

export async function reserveDailyCampaignSend(env: AppEnv) {
  if (!env.DB) throw new Error('CAMPAIGN_BUDGET_DATABASE_UNAVAILABLE')
  const reserved = await env.DB.prepare(`INSERT INTO buttondown_send_guard (id, reserved_at)
    VALUES (1, unixepoch())
    ON CONFLICT(id) DO UPDATE SET reserved_at = excluded.reserved_at
    WHERE buttondown_send_guard.reserved_at <= unixepoch() - 86400
    RETURNING reserved_at`).bind().first<{ reserved_at: number }>()
  return reserved !== null
}
