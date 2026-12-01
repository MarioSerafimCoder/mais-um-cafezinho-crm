/// <reference types="node" />
// @vitest-environment node
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { onRequestGet, onRequestPost } from './api/editorial-test'
import { onRequestGet as campaignGet, onRequestPost as campaignPost } from './api/campaign-delivery'
import type { AppEnv } from './_utils'

const databases: DatabaseSync[] = []
afterEach(() => { vi.unstubAllGlobals(); databases.splice(0).forEach(db => db.close()) })
function setup({ draftTemplate = 'classic', remoteTemplate = 'classic' }: { draftTemplate?: 'classic' | 'modern'; remoteTemplate?: string | null } = {}) {
  const db = new DatabaseSync(':memory:'); databases.push(db)
  for (const name of ['0001_editorial_documents', '0002_editorial_tests', '0003_campaign_send_attempts', '0004_editorial_test_results', '0006_campaign_reconciliation', '0007_buttondown_send_guard']) db.exec(readFileSync(`migrations/${name}.sql`, 'utf8'))
  const body = '<p>Teste</p>'
  const draft = { id: 'test-draft', subject: 'Uma newsletter nova', document: { type: 'doc' }, buttondownId: 'em_test', buttondownTemplate: draftTemplate, revision: 2, syncedRevision: 2, cloudSavedRevision: 2, syncedBodyHash: createHash('sha256').update(body).digest('hex') }
  db.prepare('INSERT INTO editorial_documents (kind, id, payload, version, updated_at) VALUES (?, ?, ?, ?, ?)').run('draft', draft.id, JSON.stringify(draft), 4, new Date().toISOString())
  const adapter = {
    prepare: (sql: string) => ({
      bind: (...args: SQLInputValue[]) => ({
        first: async () => db.prepare(sql).get(...args) || null,
        all: async () => ({ results: db.prepare(sql).all(...args) }),
        run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
      }),
    }),
  }
  const env = { DB: adapter, BUTTONDOWN_API_KEY: 'mock', EDITORIAL_TEST_RECIPIENTS: 'owner@example.com' } as unknown as AppEnv
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: 'em_test', status: 'draft', body, subject: draft.subject, template: remoteTemplate })))
  const post = (input: object) => onRequestPost({ env, request: new Request('https://example.com/api/editorial-test', { method: 'POST', body: JSON.stringify({ draftId: draft.id, cloudRevision: 4, ...input }) }) })
  const prepare = async () => (await (await post({ recipientIndex: 0 })).json()) as { attemptId: string }
  const history = async () => (await (await onRequestGet({ env, request: new Request(`https://example.com/api/editorial-test?draftId=${draft.id}`) })).json()).attempts as Array<{ id: string; state: string; provider_status: number }>
  return { db, env, post, prepare, history }
}
it('preserva histórico e permite novo teste explícito da mesma revisão após aceitação', async () => {
  const { post, prepare, history } = setup()
  const first = await prepare()
  expect((await post({ attemptId: first.attemptId, confirm: true })).status).toBe(200)
  expect((await post({ attemptId: first.attemptId, confirm: true })).status).toBe(409)
  const second = await prepare()
  expect(second.attemptId).toBeTruthy(); expect(second.attemptId).not.toBe(first.attemptId)
  expect((await history()).map(row => row.state).sort()).toEqual(['accepted', 'prepared'])
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/send-draft'))).toHaveLength(1)
})
it('prepara e confirma destinatário manual sem allowlist quando a flag está ativa', async () => {
  const { env, post } = setup()
  env.EDITORIAL_TEST_RECIPIENTS = ''
  env.EDITORIAL_TEST_ENABLED = 'true'
  const prepared = await (await post({ recipient: 'manual@example.com' })).json() as { attemptId: string }
  expect(prepared.attemptId).toBeTruthy()
  expect((await post({ recipient: 'manual@example.com', attemptId: prepared.attemptId, confirm: true })).status).toBe(200)
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/send-draft'))).toHaveLength(1)
})
it('recusa destinatário alterado entre preparação e confirmação', async () => {
  const { env, post } = setup()
  env.EDITORIAL_TEST_RECIPIENTS = ''
  env.EDITORIAL_TEST_ENABLED = 'true'
  const prepared = await (await post({ recipient: 'manual@example.com' })).json() as { attemptId: string }
  expect((await post({ recipient: 'outro@example.com', attemptId: prepared.attemptId, confirm: true })).status).toBe(409)
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/send-draft'))).toHaveLength(0)
})
it('bloqueia a confirmação de uma tentativa expirada', async () => {
  const { db, post, prepare } = setup(); const prepared = await prepare()
  db.prepare('UPDATE editorial_tests SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 600001).toISOString(), prepared.attemptId)
  expect((await post({ attemptId: prepared.attemptId, confirm: true })).status).toBe(409)
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/send-draft'))).toHaveLength(0)
})
it.each([403, 422, 429])('registra recusa HTTP %s e permite nova preparação', async status => {
  const { post, prepare, history } = setup(); const first = await prepare()
  vi.mocked(fetch).mockImplementation(async url => String(url).endsWith('/send-draft') ? new Response('{}', { status }) : Response.json({ status: 'draft', body: '<p>Teste</p>', subject: 'Uma newsletter nova', template: 'classic' }))
  expect((await post({ attemptId: first.attemptId, confirm: true })).status).toBe(502)
  expect(await history()).toEqual([expect.objectContaining({ state: 'rejected', provider_status: status })])
  expect((await prepare()).attemptId).toBeTruthy()
})
it.each([409, 500, 504])('preserva resultado incerto HTTP %s e bloqueia nova tentativa', async status => {
  const { post, prepare, history } = setup(); const first = await prepare()
  vi.mocked(fetch).mockImplementation(async url => String(url).endsWith('/send-draft') ? new Response('{}', { status }) : Response.json({ status: 'draft', body: '<p>Teste</p>', subject: 'Uma newsletter nova', template: 'classic' }))
  await post({ attemptId: first.attemptId, confirm: true })
  expect((await post({ recipientIndex: 0 })).status).toBe(409)
  expect(await history()).toEqual([expect.objectContaining({ state: 'attempted', provider_status: status })])
})
it('preparações concorrentes geram apenas um registro; cancelamento não remove histórico', async () => {
  const { post, prepare, history } = setup()
  const responses = await Promise.all([post({ recipientIndex: 0 }), post({ recipientIndex: 0 })])
  expect(responses.map(r => r.status).sort()).toEqual([200, 409])
  const [row] = await history()
  expect((await post({ attemptId: row.id, cancel: true })).status).toBe(200)
  expect((await prepare()).attemptId).toBeTruthy()
  expect((await history()).map(row => row.state).sort()).toEqual(['cancelled', 'prepared'])
})
it('conteúdo remoto alterado impede envio mesmo com revisão local igual', async () => {
  const { post, prepare } = setup(); const first = await prepare()
  vi.mocked(fetch).mockResolvedValue(Response.json({ status: 'draft', body: '<p>Alterado</p>', subject: 'Uma newsletter nova', template: 'classic' }))
  expect((await post({ attemptId: first.attemptId, confirm: true })).status).toBe(409)
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/send-draft'))).toHaveLength(0)
})
it('bloqueia campanhas quando a flag do servidor não está ativa', async () => {
  const { env } = setup()
  const response = await campaignPost({ env, request: new Request('https://example.com/api/campaign-delivery', { method: 'POST', body: JSON.stringify({ action: 'confirm', confirm: true }) }) })
  expect(response.status).toBe(403); expect(fetch).not.toHaveBeenCalled()
})
it('habilita o painel de campanhas apenas com a flag explícita', async () => {
  const { env } = setup()
  env.CAMPAIGN_SENDING_ENABLED = 'true'
  vi.mocked(fetch).mockImplementation(async () => Response.json({ count: 6, results: [] }))
  const response = await campaignGet({ env, request: new Request('https://example.com/api/campaign-delivery') })
  expect(await response.json()).toEqual({ enabled: true, activeCount: 6, selectedLimit: 500 })
  expect(fetch).toHaveBeenCalledTimes(1)
})
it('prepara a campanha quando Buttondown retorna template nulo para usar o padrão da newsletter', async () => {
  const { env } = setup({ draftTemplate: 'classic', remoteTemplate: null })
  env.CAMPAIGN_SENDING_ENABLED = 'true'
  vi.mocked(fetch).mockImplementation(async url => String(url).includes('/subscribers?')
    ? Response.json({ count: 1, results: [] })
    : Response.json({ id: 'em_test', status: 'draft', body: '<p>Teste</p>', subject: 'Uma newsletter nova', template: null, filters: { filters: [], groups: [] }, email_type: 'public' }))
  const response = await campaignPost({ env, request: new Request('https://example.com/api/campaign-delivery', { method: 'POST', body: JSON.stringify({ action: 'prepare', draftId: 'test-draft', cloudRevision: 4, audience: { mode: 'all_active' } }) }) })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ audienceMode: 'all_active', recipientCount: 1 })
  expect(vi.mocked(fetch).mock.calls.every(([url]) => !String(url).endsWith('/publish') && !String(url).endsWith('/send-draft'))).toBe(true)
})

it.each(['all_active', 'selected'] as const)('publica campanha %s uma única vez e nunca usa send-draft', async mode => {
  const { env } = setup()
  env.CAMPAIGN_SENDING_ENABLED = 'true'
  let metadata: Record<string, string> = { existing: 'preserved' }
  const original = vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (new URL(String(url)).searchParams.has('ids')) return Response.json({ results: [{ id: 'sub_one', email_address: 'chosen@example.com', type: 'regular', metadata }], count: 1, next: null })
    if (String(url).includes('/subscribers?')) return Response.json({ count: 1, results: [] })
    if (String(url).endsWith('/bulk_actions')) {
      const payload = JSON.parse(String(init?.body))
      expect(payload).toMatchObject({ type: 'apply_metadata', metadata: { action: 'add', ids: ['sub_one'] } })
      metadata = { ...metadata, ...payload.metadata.metadata }
      return Response.json({ id: 'bulk_one', status: 'processed' })
    }
    if (String(url).endsWith('/publish')) {
      const fields = JSON.parse(String(init?.body)).filters.filters.map((filter: { field: string }) => filter.field)
      // Contract from the provider's actual 422: neither email_address nor type is supported.
      if (fields.some((field: string) => !/^subscriber\.metadata\..+$/.test(field))) return Response.json({ detail: [] }, { status: 422 })
      return Response.json({ id: 'em_test', status: 'about_to_send' })
    }
    return original(url, init)
  })
  const call = (input: object) => campaignPost({ env, request: new Request('https://example.com/api/campaign-delivery', { method: 'POST', body: JSON.stringify({ draftId: 'test-draft', cloudRevision: 4, ...input }) }) })
  const response = await call({ action: 'prepare', audience: mode === 'selected' ? { mode, subscriberIds: ['sub_one'] } : { mode } })
  expect(response.status).toBe(200)
  const prepared = await response.json() as { attemptId: string }
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/publish'))).toBe(false)
  expect((await call({ action: 'confirm', attemptId: prepared.attemptId, confirm: true })).status).toBe(200)
  expect((await call({ action: 'confirm', attemptId: prepared.attemptId, confirm: true })).status).toBe(409)
  const publishes = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/publish'))
  expect(publishes).toHaveLength(1)
  const payload = JSON.parse(publishes[0][1]!.body as string)
  if (mode === 'selected') {
    expect(payload.filters).toEqual({ predicate: 'and', groups: [], filters: [{ field: expect.stringMatching(/^subscriber\.metadata\.crm_audience_[a-f0-9]{64}$/), operator: 'equals', value: 'included' }] })
    expect(metadata.existing).toBe('preserved')
  } else expect(payload).toEqual({ filters: { predicate: 'and', groups: [], filters: [] } })
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/send-draft'))).toBe(false)
})

it('informa o campo recusado pela Buttondown sem expor os valores nem republicar', async () => {
  const { env, db } = setup()
  env.CAMPAIGN_SENDING_ENABLED = 'true'
  const original = vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (String(url).includes('/subscribers?')) return Response.json({ count: 1, results: [] })
    if (String(url).endsWith('/publish')) {
      return Response.json({ detail: [{ loc: ['body', 'payload', 'filters', 'filters', 0, 'field'], input: 'private@example.com' }] }, { status: 422 })
    }
    return original(url, init)
  })
  const call = (input: object) => campaignPost({ env, request: new Request('https://example.com/api/campaign-delivery', { method: 'POST', body: JSON.stringify({ draftId: 'test-draft', cloudRevision: 4, ...input }) }) })
  const { attemptId } = await (await call({ action: 'prepare', audience: { mode: 'all_active' } })).json() as { attemptId: string }
  const confirm = { action: 'confirm', attemptId, confirm: true }
  const response = await call(confirm)
  expect(response.status).toBe(422)
  expect(await response.json()).toEqual({ state: 'rejected', error: 'A Buttondown recusou a solicitação de publicação (HTTP 422). Campos recusados: filters.' })
  expect(db.prepare('SELECT state FROM campaign_send_attempts WHERE id = ?').get(attemptId)?.state).toBe('rejected')
  expect((await call(confirm)).status).toBe(409)
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/publish'))).toHaveLength(1)
})

it.each(['timeout', 'null', 'wrong-id', 'draft', 'missing-status'])('reconcilia publicação com resposta %s sem repetir POST publish', async kind => {
  const { env, db } = setup(); env.CAMPAIGN_SENDING_ENABLED = 'true'
  const campaign = { id: 'em_test', status: 'draft', body: '<p>Teste</p>', subject: 'Uma newsletter nova', template: 'classic' }
  let remote: Record<string, unknown> = campaign
  let publishes = 0
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (String(url).includes('/subscribers?')) return Response.json({ results: [], count: 1 })
    if (String(url).endsWith('/publish')) {
      publishes++
      remote = { ...campaign, ...JSON.parse(init!.body as string), status: 'sent' }
      if (kind === 'timeout') throw new TypeError('timeout')
      return Response.json(kind === 'null' ? null : kind === 'wrong-id' ? { id: 'em_other', status: 'sent' } : kind === 'missing-status' ? { id: 'em_test' } : { id: 'em_test', status: 'draft' })
    }
    return Response.json(remote)
  })
  const call = (input: object) => campaignPost({ env, request: new Request('https://example.com/api/campaign-delivery', { method: 'POST', body: JSON.stringify({ draftId: 'test-draft', cloudRevision: 4, ...input }) }) })
  const prepared = await (await call({ action: 'prepare', audience: { mode: 'all_active' } })).json() as { attemptId: string }
  expect((await call({ action: 'confirm', attemptId: prepared.attemptId, confirm: true })).status).toBe(502)
  expect(db.prepare('SELECT state FROM campaign_send_attempts WHERE id = ?').get(prepared.attemptId)?.state).toBe('attempted')
  env.CAMPAIGN_SENDING_ENABLED = 'false'
  const reconciled = await call({ action: 'reconcile', attemptId: prepared.attemptId })
  expect((await reconciled.json()).attempt).toMatchObject({ state: 'accepted', provider_status: 'sent' })
  const history = await campaignGet({ env, request: new Request('https://example.com/api/campaign-delivery?history=1&draftId=test-draft') })
  expect((await history.json()).attempts).toHaveLength(1)
  expect(publishes).toBe(1)
})
it.each(['draft', 'changed', '404'])('não desbloqueia nem aceita uma tentativa incerta com remoto %s', async kind => {
  const { env, db } = setup(); env.CAMPAIGN_SENDING_ENABLED = 'true'
  const campaign = { id: 'em_test', status: 'draft', body: '<p>Teste</p>', subject: 'Uma newsletter nova', template: 'classic' }
  let remote: Record<string, unknown> = campaign
  let sent = false
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (String(url).includes('/subscribers?')) return Response.json({ results: [], count: 1 })
    if (String(url).endsWith('/publish')) { remote = { ...campaign, ...JSON.parse(init!.body as string), status: 'sent' }; sent = true; throw new TypeError('timeout') }
    return sent && kind === '404' ? Response.json({}, { status: 404 }) : Response.json(sent ? { ...remote, ...(kind === 'draft' ? { status: 'draft' } : { body: '<p>Outra edição</p>' }) } : campaign)
  })
  const call = (input: object) => campaignPost({ env, request: new Request('https://example.com/api/campaign-delivery', { method: 'POST', body: JSON.stringify({ draftId: 'test-draft', cloudRevision: 4, ...input }) }) })
  const prepared = await (await call({ action: 'prepare', audience: { mode: 'all_active' } })).json() as { attemptId: string }
  await call({ action: 'confirm', attemptId: prepared.attemptId, confirm: true })
  await call({ action: 'reconcile', attemptId: prepared.attemptId })
  expect(db.prepare('SELECT state FROM campaign_send_attempts WHERE id = ?').get(prepared.attemptId)?.state).toBe('attempted')
  expect((await call({ action: 'confirm', attemptId: prepared.attemptId, confirm: true })).status).toBe(409)
})

it.each(['zero', 'delivered', 'unavailable', 'invalid'])('reconcilia estado sem inventar métricas: %s', async kind => {
  const { env, db } = setup(); env.CAMPAIGN_SENDING_ENABLED = 'true'
  let remote: Record<string, unknown> = { id: 'em_test', status: 'draft', body: '<p>Teste</p>', subject: 'Uma newsletter nova', template: 'classic' }
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (String(url).includes('/subscribers?')) return Response.json({ results: [], count: 1 })
    if (String(url).endsWith('/analytics')) {
      if (kind === 'unavailable') return Response.json({}, { status: 403 })
      return Response.json(kind === 'invalid' ? { recipients: '0', deliveries: -1 } : { recipients: kind === 'zero' ? 0 : 1, deliveries: kind === 'zero' ? 0 : 1 })
    }
    if (String(url).endsWith('/publish')) { remote = { ...remote, ...JSON.parse(init!.body as string), status: 'sent' }; return Response.json(remote) }
    return Response.json(remote)
  })
  const call = (input: object) => campaignPost({ env, request: new Request('https://example.com/api/campaign-delivery', { method: 'POST', body: JSON.stringify({ draftId: 'test-draft', cloudRevision: 4, ...input }) }) })
  const { attemptId } = await (await call({ action: 'prepare', audience: { mode: 'all_active' } })).json()
  await call({ action: 'confirm', attemptId, confirm: true })
  const result = await (await call({ action: 'reconcile', attemptId })).json()
  expect(result.attempt).toMatchObject({ state: 'accepted', provider_status: 'sent', publication_verified: true, delivery: ['unavailable', 'invalid'].includes(kind) ? null : { recipients: kind === 'zero' ? 0 : 1, deliveries: kind === 'zero' ? 0 : 1 } })
  expect(db.prepare('SELECT state FROM campaign_send_attempts WHERE id = ?').get(attemptId)?.state).toBe('accepted')
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/publish'))).toHaveLength(1)
})
