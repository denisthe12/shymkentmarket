import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { catalogApi } from '../api/catalogApi'
import { ApiError, type StoreLocationDto } from '../api/types'
import dashboardMock from '../mocks/dashboard.json'
import { renderPage } from '../test/render'
import { DashboardPage } from './DashboardPage'

// Leaflet в jsdom не рисуется — карту проверяет E2E, здесь только какие точки ей переданы
vi.mock('../components/dashboard/StoreMap', () => ({
  default: ({ locations }: { locations: StoreLocationDto[] }) => (
    <div data-testid="store-map">{locations.map((l) => l.storeCode).join(',')}</div>
  ),
}))

describe('DashboardPage', () => {
  afterEach(() => vi.restoreAllMocks())

  it.each([
    ['ru', 'Данные о ценах ещё не опубликованы'],
    ['kk', 'Баға деректері әлі жарияланған жоқ'],
  ])('shows the unpublished state without a snapshot date in %s', async (lang, message) => {
    vi.spyOn(catalogApi, 'getDashboard').mockRejectedValue(new ApiError(500, 'catalog data has not been published'))
    renderPage(<DashboardPage />, `/${lang}/dashboard`)
    expect(await screen.findByTestId('empty-state')).toHaveTextContent(message)
    expect(screen.queryByTestId('summary-card')).not.toBeInTheDocument()
  })

  it('shows summary cards from the dashboard', async () => {
    renderPage(<DashboardPage />, '/ru/dashboard')
    expect(await screen.findByRole('heading', { level: 1, name: 'Аналитика цен' })).toBeInTheDocument()

    const cards = (await screen.findAllByTestId('summary-card')).map((card) =>
      [...card.children].map((el) => el.textContent).join(' | '),
    )
    expect(cards).toEqual([
      'Товаров отслеживается | 30',
      'Сетей | 3',
      'Сопоставлено между сетями | 27 | 90% каталога',
      'Дата снимка цен | 24.09.2026',
    ])
  })

  it('lists price spreads in backend order with links to products', async () => {
    renderPage(<DashboardPage />, '/ru/dashboard')
    const rows = await screen.findAllByTestId('price-spread')
    expect(rows).toHaveLength(10)

    const first = rows[0]
    expect(within(first).getByRole('link', { name: 'Молоко Lactel безлактозное 1% 900 мл' })).toHaveAttribute(
      'href',
      '/ru/products/p0a1f000-0000-4000-8000-000000000005',
    )
    expect(first.textContent?.replace(/\s/g, ' ')).toMatch(/880 ₸ – 1 180 ₸$/)
    // Проценты и полосу убрали по просьбе пользователя — только цены
    expect(first.textContent).not.toMatch(/%\s*$|разница/)
  })

  it('shows price spreads in pages of 10 with a "show more" button', async () => {
    const spreads = Array.from({ length: 25 }, (_, i) => ({ ...dashboardMock.priceSpreads[0], productId: `p-${i}`, name: `Товар ${i}` }))
    vi.spyOn(catalogApi, 'getDashboard').mockResolvedValue({ ...dashboardMock, priceSpreads: spreads } as never)
    renderPage(<DashboardPage />, '/ru/dashboard')

    expect(await screen.findAllByTestId('price-spread')).toHaveLength(10)
    const more = screen.getByRole('button', { name: 'Показать ещё' })
    await userEvent.click(more)
    expect(screen.getAllByTestId('price-spread')).toHaveLength(20)
    await userEvent.click(more)
    expect(screen.getAllByTestId('price-spread')).toHaveLength(25)
    expect(screen.queryByRole('button', { name: 'Показать ещё' })).not.toBeInTheDocument()
  })

  it('has no "show more" button when all spreads fit', async () => {
    renderPage(<DashboardPage />, '/ru/dashboard')
    expect(await screen.findAllByTestId('price-spread')).toHaveLength(10)
    expect(screen.queryByTestId('load-more')).not.toBeInTheDocument()
  })

  it('groups store points by chain next to the map', async () => {
    renderPage(<DashboardPage />, '/ru/dashboard')
    const groups = await screen.findAllByTestId('store-group')
    expect(groups.map((g) => g.querySelector('p')?.textContent)).toEqual([
      'Magnum· 3 точки',
      'Store A· 3 точки',
      'Store B· 2 точки',
    ])
    expect(within(groups[2]).getByText('Демонстрационный адрес 8')).toBeInTheDocument()
    expect(await screen.findByTestId('store-map')).toHaveTextContent('MAGNUM,MAGNUM,MAGNUM,STORE_A,STORE_A,STORE_A,STORE_B,STORE_B')
  })

  it('shows the basket price per chain, the best complete one first', async () => {
    renderPage(<DashboardPage />, '/ru/dashboard')
    const baskets = await screen.findAllByTestId('basket')
    const text = (el: HTMLElement) => el.textContent?.replace(/\s/g, ' ')
    expect(baskets.map((b) => text(within(b).getByTestId('basket-total')))).toEqual(['2 750 ₸', '3 170 ₸', '2 250 ₸'])
    expect(baskets[0]).toHaveAttribute('data-best', 'true')
    expect(baskets[0]).toHaveTextContent('Magnum')
    expect(baskets[0]).toHaveTextContent('Выгоднее всего')
    expect(text(baskets[1])).toContain('дороже на 420 ₸')
    // Store B дешевле, но без яиц — выгоднейшей не считается
    expect(baskets[2]).not.toHaveAttribute('data-best')
    expect(baskets[2]).toHaveTextContent('Нет 1 из 5 позиций')
    expect(within(baskets[2]).getByTestId('basket-total')).toHaveClass('text-muted')
    expect(within(baskets[0]).getByTestId('basket-total')).not.toHaveClass('text-muted')
    expect(screen.getByRole('heading', { name: 'Новогодняя корзина' })).toBeInTheDocument()
  })

  it('opens the basket contents with links to products', async () => {
    renderPage(<DashboardPage />, '/ru/dashboard')
    const [magnum, , storeB] = await screen.findAllByTestId('basket')
    await userEvent.click(within(magnum).getByText('Состав корзины'))
    expect(within(magnum).getByRole('link', { name: /Молоко/ })).toHaveAttribute('href', expect.stringMatching(/^\/ru\/products\//))
    expect(within(storeB).getByText('нет в сети')).toBeInTheDocument()
  })

  it('shows the chain basket next to its store points', async () => {
    renderPage(<DashboardPage />, '/ru/dashboard')
    const lines = await screen.findAllByTestId('store-basket')
    expect(lines.map((l) => l.textContent?.replace(/\s/g, ' '))).toEqual([
      'Корзина: 2 750 ₸',
      'Корзина: 3 170 ₸',
      'Корзина: 2 250 ₸ · неполная',
    ])
  })

  it('shows "no data" instead of 0 ₸ when nothing was found in a chain', async () => {
    // Реальный ответ бэка (PART_05_REPORT.md): у MAGNUM нет ни одной позиции, total = 0
    const item = (categorySlug: string, price: number | null) => ({
      categorySlug,
      categoryName: categorySlug,
      productId: price === null ? null : `${categorySlug}-id`,
      name: price === null ? null : categorySlug,
      price,
    })
    vi.spyOn(catalogApi, 'getDashboard').mockResolvedValue({
      ...dashboardMock,
      baskets: [
        { storeCode: 'MAGNUM', storeName: 'Magnum', total: 0, items: [item('milk', null), item('sugar', null), item('oil', null)] },
        { storeCode: 'STORE_A', storeName: 'Store A', total: 2155, items: [item('milk', 752), item('sugar', 483), item('oil', 920)] },
        { storeCode: 'STORE_B', storeName: 'Store B', total: 2050, items: [item('milk', 650), item('sugar', 580), item('oil', 820)] },
      ],
    } as never)
    renderPage(<DashboardPage />, '/ru/dashboard')

    const baskets = await screen.findAllByTestId('basket')
    expect(baskets.map((b) => within(b).getByTestId('basket-total').textContent?.replace(/\s/g, ' '))).toEqual([
      '2 050 ₸',
      '2 155 ₸',
      'Нет данных',
    ])
    expect(baskets[0]).toHaveAttribute('data-best', 'true')
    expect(baskets[2]).not.toHaveTextContent('0 ₸')
    expect(within(baskets[2]).queryByText('Состав корзины')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('store-basket')[0]).toHaveTextContent('Корзина: нет данных')
  })

  it('hides the basket block when the backend sends no baskets', async () => {
    const { baskets: _, ...withoutBaskets } = dashboardMock
    vi.spyOn(catalogApi, 'getDashboard').mockResolvedValue(withoutBaskets as never)
    renderPage(<DashboardPage />, '/ru/dashboard')
    expect(await screen.findAllByTestId('summary-card')).toHaveLength(4)
    expect(screen.queryByTestId('basket')).not.toBeInTheDocument()
    expect(screen.queryByTestId('store-basket')).not.toBeInTheDocument()
  })

  it('shows a page-shaped skeleton while loading', async () => {
    renderPage(<DashboardPage />, '/ru/dashboard')
    expect(within(screen.getByTestId('loading-state')).getByTestId('dashboard-skeleton')).toBeInTheDocument()
    expect(await screen.findAllByTestId('summary-card')).toHaveLength(4)
  })
})
