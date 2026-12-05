// @vitest-environment-options {"url":"https://shymkent.market/ru/catalog"}
import { act, render } from '@testing-library/react'
import Script from 'next/script'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { navigation } from '../../test/navigation'
import { nextScriptMock } from '../../test/next-script-mock'
import { Analytics, ANALYTICS_IDLE_DELAY } from './Analytics'

// Never load a third-party library or send a hit. Test only the command queues.
const ga = () => (window.dataLayer ?? []).map(args => Array.from(args))
const ym = () => (window.ym?.a ?? []).map(args => Array.from(args))
const views = () => ga().filter(args => args[0] === 'event')
const hits = () => ym().filter(args => args[1] === 'hit')
const loaders = () => vi.mocked(Script).mock.calls.map(call => call[0])
// Loaders are deferred until the first interaction (or an idle timeout after load)
const interact = () => act(() => { window.dispatchEvent(new Event('pointerdown')) })

describe('analytics initial/SPA pageviews without network', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://shymkent.market')
    vi.stubEnv('NEXT_PUBLIC_GA_ID', 'G-TEST123456')
    vi.stubEnv('NEXT_PUBLIC_YANDEX_METRIKA_ID', '12345678')
    delete window.dataLayer; delete window.gtag; delete window.ym; delete window.__aktauPageviews
    vi.clearAllMocks()
    navigation.setUrl('/ru/catalog?sessionId=private#private')
  })
  afterEach(() => vi.unstubAllEnvs())

  it('uses the shared Script spy even when earlier suites cached Analytics', () => {
    expect(vi.isMockFunction(Script)).toBe(true)
    expect(Script).toBe(nextScriptMock)
    render(<Analytics />)
    interact()
    expect(nextScriptMock.mock.calls.map(([props]) => props.src)).toEqual([
      'https://www.googletagmanager.com/gtag/js?id=G-TEST123456',
      'https://mc.yandex.ru/metrika/tag.js',
    ])
  })

  it('queues one init and initial view per provider before loading, including StrictMode', () => {
    render(<StrictMode><Analytics /></StrictMode>)
    interact()
    expect(views()).toHaveLength(1); expect(hits()).toHaveLength(1)
    expect(ga().filter(args => args[0] === 'config')).toHaveLength(1)
    expect(ga().find(args => args[0] === 'config')?.[2]).toMatchObject({ send_page_view: false, allow_google_signals: false, allow_ad_personalization_signals: false })
    expect(ym().filter(args => args[1] === 'init')).toHaveLength(1)
    expect(ym()[0][2]).toEqual({ defer: true, webvisor: false, clickmap: false, trackLinks: false, trackHash: false, accurateTrackBounce: false, ecommerce: false, sendTitle: false })
    expect(views()[0][2]).toMatchObject({ page_location: 'https://shymkent.market/ru/catalog', page_path: '/ru/catalog', page_title: 'Shymkent Market', page_referrer: '' })
    expect(hits()[0].slice(2)).toEqual(['https://shymkent.market/ru/catalog', { referer: '', title: 'Shymkent Market' }])
    expect(loaders().every(p => p.strategy === 'afterInteractive')).toBe(true)
    expect(new Set(loaders().map(p => p.src))).toEqual(new Set(['https://www.googletagmanager.com/gtag/js?id=G-TEST123456', 'https://mc.yandex.ru/metrika/tag.js']))
    expect(JSON.stringify([...ga(), ...ym()])).not.toContain('private')
    expect(window.ym?.l).toBeTypeOf('number')
  })
  it('one view on each RU/KK pathname transition, including history traversal; no query/hash/re-render/remount duplicates', () => {
    const tree = render(<Analytics />)
    for (const url of ['/ru/dashboard', '/kk/catalog', '/ru/dashboard', '/kk/catalog']) act(() => navigation.setUrl(url))
    expect(views()).toHaveLength(5); expect(hits()).toHaveLength(5)
    act(() => navigation.setUrl('/kk/catalog?q=private#private'))
    tree.rerender(<Analytics />); tree.unmount(); render(<Analytics />)
    expect(views()).toHaveLength(5); expect(hits()).toHaveLength(5)
    expect(views().map(v => (v[2] as { page_path: string }).page_path)).toEqual(['/ru/catalog', '/ru/dashboard', '/kk/catalog', '/ru/dashboard', '/kk/catalog'])
    expect(ga().filter(args => args[0] === 'config')).toHaveLength(1)
    expect(ym().filter(args => args[1] === 'init')).toHaveLength(1)
    expect(JSON.stringify([...ga(), ...ym()])).not.toContain('private')
  })
  it('tracks catalog, language switch and product with one initialization and explicit destinations', () => {
    render(<StrictMode><Analytics /></StrictMode>)
    act(() => navigation.setUrl('/kk/catalog?q=private#private'))
    act(() => navigation.setUrl('/kk/products/example?sessionId=private'))
    const paths = ['/ru/catalog', '/kk/catalog', '/kk/products/example']
    const urls = paths.map(path => 'https://shymkent.market' + path)
    expect(views()).toEqual(urls.map((url, i) => ['event', 'page_view', expect.objectContaining({
      send_to: 'G-TEST123456', page_location: url, page_path: paths[i], page_referrer: urls[i - 1] ?? '',
    })]))
    expect(hits()).toEqual(urls.map((url, i) => [
      12345678, 'hit', url, { referer: urls[i - 1] ?? '', title: 'Shymkent Market' },
    ]))
    expect(ga().filter(args => args[0] === 'config')).toHaveLength(1)
    expect(ym().filter(args => args[1] === 'init')).toHaveLength(1)
  })

  for (const [gaId, ymId, gaCount, ymCount] of [
    ['', '', 0, 0], ['G-TEST123456', '', 1, 0], ['', '12345678', 0, 1],
    ['<script>', 'invalid', 0, 0], ['G-TEST123456', 'invalid', 1, 0], ['invalid', '12345678', 0, 1],
  ] as const) it(`independent validated provider activation ${gaCount}/${ymCount}`, () => {
    vi.stubEnv('NEXT_PUBLIC_GA_ID', gaId); vi.stubEnv('NEXT_PUBLIC_YANDEX_METRIKA_ID', ymId)
    render(<Analytics />)
    interact()
    expect(views()).toHaveLength(gaCount); expect(hits()).toHaveLength(ymCount)
    expect(new Set(loaders().map(p => p.src)).size).toBe(gaCount + ymCount)
  })
  it('noncanonical origin never initializes or inserts scripts even with valid IDs', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://another.invalid')
    render(<Analytics />)
    interact()
    expect(views()).toHaveLength(0); expect(hits()).toHaveLength(0); expect(loaders()).toHaveLength(0)
  })
  it('queues the first view at once but inserts loaders only on interaction or after the idle delay', () => {
    vi.useFakeTimers()
    try {
      render(<Analytics />)
      expect(views()).toHaveLength(1); expect(hits()).toHaveLength(1)
      expect(loaders()).toHaveLength(0)
      act(() => { vi.advanceTimersByTime(ANALYTICS_IDLE_DELAY - 1) })
      expect(loaders()).toHaveLength(0)
      act(() => { vi.advanceTimersByTime(1) })
      expect(new Set(loaders().map(p => p.src)).size).toBe(2)
    } finally { vi.useRealTimers() }
  })
  it('a blocked script leaves queues intact; a throwing provider cannot break navigation or the other tracker', () => {
    const fail = vi.fn(() => { throw Error('blocked') }); window.gtag = fail
    const tree = render(<Analytics />)
    expect(hits()).toHaveLength(1)
    act(() => navigation.setUrl('/ru/dashboard'))
    tree.rerender(<Analytics />)
    expect(hits()).toHaveLength(2)
    expect(fail).toHaveBeenCalled()
  })
})
