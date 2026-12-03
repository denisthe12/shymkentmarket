import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { renderPage } from '../../test/render'
import { PriceProvenance } from './PriceProvenance'

const { route } = vi.hoisted(() => ({ route: { value: '/ru/dashboard' } }))
vi.mock('next/navigation', async (importOriginal) => ({
  ...await importOriginal<typeof import('next/navigation')>(),
  usePathname: () => route.value,
}))

describe('PriceProvenance', () => {
  it.each(['catalog', 'products/item', 'dashboard', 'szpt/rice', 'collections/sale', 'search'])(
    'explains mixed-city prices on /%s', (path) => {
      route.value = `/ru/${path}`
      renderPage(<PriceProvenance />, route.value)
      expect(screen.getByText(/Arbuz относятся к Алматы.*Шымкенту/)).toBeInTheDocument()
    },
  )

  it('explains mixed-city prices in Kazakh', () => {
    route.value = '/kk/szpt'
    renderPage(<PriceProvenance />, route.value)
    expect(screen.getByText(/Arbuz бағалары Алматыға.*Шымкентке/)).toBeInTheDocument()
  })

  it('keeps the blog clear of price notices', () => {
    route.value = '/ru/blog'
    renderPage(<PriceProvenance />, route.value)
    expect(screen.queryByText(/Arbuz/)).not.toBeInTheDocument()
  })
})
