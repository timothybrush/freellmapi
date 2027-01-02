import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { Dialog, DialogClose, DialogDescription, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { useI18n } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { SEARCH_PROVIDERS } from '@/lib/search'
import { toast } from '@/lib/toast'
import type { ApiKey } from '../../../../shared/types'
import { CUSTOM_GROUP, PLATFORMS } from './shared'

interface CheckIntervals {
  defaultMs: number
  /** Only the providers with a time of their own. */
  platforms: Record<string, number>
  /** Providers that are never checked on a schedule (#1599). */
  neverPolled: string[]
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** "Only when I click". */
const MANUAL = 0
const TIMES = [5 * MINUTE, 15 * MINUTE, HOUR, 6 * HOUR, DAY, MANUAL]

const LABELS = new Map<string, string>([...SEARCH_PROVIDERS, ...PLATFORMS, CUSTOM_GROUP].map(p => [p.value, p.label]))
// The list names a provider; what its free tier gives is on the page behind it.
const providerName = (platform: string) => (LABELS.get(platform) ?? platform).replace(/\s*\(.*\)$/, '')

/** How often the keys of each provider are checked (#2752): one default, and a
 *  time of its own for any provider. A choice is saved at once. */
export function KeyCheckTimesDialog({ keys, onOpenChange }: { keys: ApiKey[]; onOpenChange: (open: boolean) => void }) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const { data } = useQuery<CheckIntervals>({
    queryKey: ['check-intervals'],
    queryFn: () => apiFetch('/api/health/check-intervals'),
  })
  const save = useMutation({
    mutationFn: (patch: { defaultMs?: number; platforms?: Record<string, number | null> }) =>
      apiFetch<CheckIntervals>('/api/health/check-intervals', { method: 'PUT', body: JSON.stringify(patch) }),
    onSuccess: saved => queryClient.setQueryData(['check-intervals'], saved),
    onError: (err: Error) => toast.error(err.message),
  })

  const timeLabel = (ms: number) => {
    if (ms === MANUAL) return t('keys.checkTimesManual')
    const [value, unit] = ms % DAY === 0 ? [ms / DAY, 'day'] : ms % HOUR === 0 ? [ms / HOUR, 'hour'] : [ms / MINUTE, 'minute']
    return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long', maximumFractionDigits: 1 }).format(value)
  }
  const timeOptions = (current?: number) => {
    // A time from HEALTH_CHECK_INTERVAL_MS or the API may not be in the list.
    const times = current === undefined || TIMES.includes(current) ? TIMES : [...TIMES.slice(0, -1), current].sort((a, b) => a - b).concat(MANUAL)
    return times.map(ms => <option key={ms} value={ms}>{timeLabel(ms)}</option>)
  }
  const selectClass = 'w-40 shrink-0 text-ellipsis rounded-lg border bg-background px-2 py-1.5 text-xs text-foreground disabled:opacity-60 sm:w-52'

  const providers = [...new Set(keys.map(k => k.platform as string))]
    .map(platform => ({ platform, name: providerName(platform) }))
    .sort((a, b) => a.name.localeCompare(b.name, locale))

  return (
    <Dialog open onOpenChange={onOpenChange}>
      {/* Only the list scrolls: with many providers the title, the default and
          the note stay in view. */}
      <DialogPopup maxWidth="max-w-md" className="flex flex-col overflow-hidden">
        <div className="mb-1 flex items-center justify-between gap-4">
          <DialogTitle>{t('keys.checkTimes')}</DialogTitle>
          <DialogClose
            aria-label={t('common.dismiss')}
            className="-mr-1 rounded-lg p-1 text-muted-foreground/70 transition-colors outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <X className="size-4" />
          </DialogClose>
        </div>
        <DialogDescription className="mb-4">{t('keys.checkTimesHint')}</DialogDescription>

        {data && (
          <>
            <label className="mb-2 flex shrink-0 items-center justify-between gap-3 rounded-2xl bg-muted/60 px-3 py-2.5 text-sm font-medium">
              {t('analytics.allProviders')}
              <select
                className={selectClass}
                value={data.defaultMs}
                disabled={save.isPending}
                onChange={e => save.mutate({ defaultMs: Number(e.target.value) })}
              >
                {timeOptions(data.defaultMs)}
              </select>
            </label>
            <div className="-mx-1 min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain px-4 py-1" data-slot="check-times-list">
              {providers.map(({ platform, name }) => {
                const own = data.platforms[platform]
                const fixed = data.neverPolled.includes(platform)
                return (
                  <label key={platform} className="flex items-center justify-between gap-3 text-sm">
                    <span className="min-w-0 break-words">{name}</span>
                    <select
                      className={selectClass}
                      value={fixed ? MANUAL : own ?? ''}
                      disabled={fixed || save.isPending}
                      onChange={e => save.mutate({ platforms: { [platform]: e.target.value === '' ? null : Number(e.target.value) } })}
                    >
                      <option value="">{t('keys.checkTimesDefault', { time: timeLabel(data.defaultMs) })}</option>
                      {timeOptions(own)}
                    </select>
                  </label>
                )
              })}
            </div>
          </>
        )}
        <p className="mt-4 px-3 text-xs text-muted-foreground">{t('keys.checkTimesNote')}</p>
      </DialogPopup>
    </Dialog>
  )
}
