/// <reference types="node" />
// @vitest-environment node
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { afterEach, expect, it } from 'vitest'
import { reserveDailyCampaignSend } from './_buttondown-budget'
import type { AppEnv } from './_utils'

const databases: DatabaseSync[] = []
afterEach(() => databases.splice(0).forEach(db => db.close()))

it('reserva atomicamente no máximo um envio em qualquer janela de 24 horas', async () => {
  const db = new DatabaseSync(':memory:')
  databases.push(db)
  db.exec(readFileSync('migrations/0007_buttondown_send_guard.sql', 'utf8'))
  const adapter = {
    prepare: (sql: string) => ({
      first: async () => db.prepare(sql).get() || null,
      bind: (...args: SQLInputValue[]) => ({ first: async () => db.prepare(sql).get(...args) || null }),
    }),
  }
  const env = { DB: adapter } as unknown as AppEnv
  const concurrent = await Promise.all([reserveDailyCampaignSend(env), reserveDailyCampaignSend(env)])
  expect(concurrent.filter(Boolean)).toHaveLength(1)
  expect(await reserveDailyCampaignSend(env)).toBe(false)
  db.prepare('UPDATE buttondown_send_guard SET reserved_at = unixepoch() - 86401 WHERE id = 1').run()
  expect(await reserveDailyCampaignSend(env)).toBe(true)
})
