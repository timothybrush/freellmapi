// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { KeyCheckTimesDialog } from './key-check-times-dialog'
import type { ApiKey } from '../../../../shared/types'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))

// #2752: one default for all providers, and a time of its own for any provider.
const key = (id: number, platform: string): ApiKey => ({
  id, platform, label: '', maskedKey: '', baseUrl: null, status: 'healthy', enabled: true, keyless: false,
  exportable: true, createdAt: '', lastCheckedAt: null, lastHealthError: null,
} as unknown as ApiKey)
const keys = [key(1, 'groq'), key(2, 'groq'), key(3, 'ainative'), key(4, 'exa')]

let root: Root
let container: HTMLDivElement
let client: QueryClient
let stored: { defaultMs: number; platforms: Record<string, number>; neverPolled: string[] }

beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
beforeEach(() => {
  stored = { defaultMs: 300_000, platforms: {}, neverPolled: ['exa'] }
  vi.mocked(apiFetch).mockReset().mockImplementation(async (_path, init) => {
    if (init?.method === 'PUT') {
      const patch = JSON.parse(String(init.body))
      const platforms = { ...stored.platforms, ...patch.platforms }
      for (const [p, ms] of Object.entries(platforms)) if (ms === null) delete platforms[p]
      stored = { ...stored, ...(patch.defaultMs === undefined ? {} : { defaultMs: patch.defaultMs }), platforms }
    }
    return stored as never
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); client.clear(); container.remove() })

async function flush() { for (let i = 0; i < 5; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) }) }
async function mount() {
  act(() => root.render(
    <QueryClientProvider client={client}><I18nProvider><KeyCheckTimesDialog keys={keys} onOpenChange={() => {}} /></I18nProvider></QueryClientProvider>,
  ))
  await flush()
}
const row = (name: string) => {
  const label = [...document.querySelectorAll('label')].find(l => l.textContent?.startsWith(name))
  return label!.querySelector('select')!
}
async function choose(name: string, value: string) {
  const select = row(name)
  act(() => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })) })
  await flush()
}
const shown = (name: string) => row(name).selectedOptions[0].textContent

it('lists each provider once, on the default', async () => {
  await mount()
  expect(document.querySelectorAll('[data-slot="check-times-list"] label')).toHaveLength(3)
  expect(shown('All providers')).toBe('5 minutes')
  expect(shown('Groq')).toBe('Default (5 minutes)')
})

it('saves one provider, follows a new default, and goes back to it', async () => {
  await mount()
  await choose('AINative', '0')
  expect(stored.platforms).toEqual({ ainative: 0 })
  expect(shown('AINative')).toBe('Only when I click')
  await choose('All providers', '3600000')
  expect(shown('Groq')).toBe('Default (1 hour)')
  expect(shown('AINative')).toBe('Only when I click')
  await choose('AINative', '')
  expect(stored).toMatchObject({ defaultMs: 3_600_000, platforms: {} })
})

it('offers no time for a provider that is never checked on a schedule', async () => {
  await mount()
  expect(row('Exa').disabled).toBe(true)
  expect(shown('Exa')).toBe('Only when I click')
})

it('shows a time from the server that is not in the list', async () => {
  stored.defaultMs = 1_800_000
  await mount()
  expect(shown('All providers')).toBe('30 minutes')
})
