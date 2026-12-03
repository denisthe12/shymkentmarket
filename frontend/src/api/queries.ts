import { infiniteQueryOptions, queryOptions, useInfiniteQuery, useQueries, useQuery } from '@tanstack/react-query'
import { catalogApi, getDashboardSnapshot } from './catalogApi'
import type { DashboardDto, ProductCardDto, ProductQuery, SzptProductDto, SzptQuery } from './types'

export const PAGE_SIZE = 24

// Данные — статичный snapshot, поэтому кэшируем надолго
const STATIC = { staleTime: Infinity } as const

type PagedQuery = Omit<ProductQuery, 'limit' | 'offset'>
type SzptPagedQuery = Omit<SzptQuery, 'limit' | 'offset'>

export const queryKeys = {
  categories: ['categories'] as const,
  filters: (slug: string) => ['filters', slug] as const,
  productPages: (query: PagedQuery) => ['products', query] as const,
  product: (id: string) => ['product', id] as const,
  dashboard: ['dashboard'] as const,
  dealIds: ['deal-ids'] as const,
  szptGroups: ['szpt-groups'] as const,
  szptPages: (query: SzptPagedQuery) => ['szpt-products', query] as const,
}

/** Опции запросов — общие для хуков и серверного prefetch (страницы с данными в HTML) */
export const categoriesQuery = () =>
  queryOptions({ queryKey: queryKeys.categories, queryFn: catalogApi.getCategories, ...STATIC })

export const productQuery = (id: string) =>
  queryOptions({ queryKey: queryKeys.product(id), queryFn: () => catalogApi.getProduct(id), ...STATIC })

/** slug неизвестен (страница товара ещё грузится) — запрос не отправляем */
export const categoryFiltersQuery = (slug: string | undefined) =>
  queryOptions({
    queryKey: queryKeys.filters(slug ?? ''),
    queryFn: () => catalogApi.getCategoryFilters(slug ?? ''),
    enabled: Boolean(slug),
    ...STATIC,
  })

/** Список с «Показать ещё». limit/offset подставляет пагинация. Сервер кладёт в кэш первую страницу */
export const productPagesQuery = (query: PagedQuery) =>
  infiniteQueryOptions({
    queryKey: queryKeys.productPages(query),
    queryFn: ({ pageParam }) => catalogApi.getProducts({ ...query, limit: PAGE_SIZE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: getNextOffset,
    ...STATIC,
  })

export const dashboardQuery = () =>
  queryOptions({ queryKey: queryKeys.dashboard, queryFn: getDashboardSnapshot, ...STATIC })

export const szptGroupsQuery = () =>
  queryOptions({ queryKey: queryKeys.szptGroups, queryFn: catalogApi.getSzptGroups, ...STATIC })

/** Товары группы СЗПТ с «Показать ещё»; сервер кладёт в кэш первую страницу */
export const szptProductPagesQuery = (query: SzptPagedQuery) =>
  infiniteQueryOptions({
    queryKey: queryKeys.szptPages(query),
    queryFn: ({ pageParam }) => catalogApi.getSzptProducts({ ...query, limit: PAGE_SIZE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (lastPage: SzptProductDto[], allPages: SzptProductDto[][]) =>
      lastPage.length < PAGE_SIZE ? undefined : allPages.length * PAGE_SIZE,
    ...STATIC,
  })

export const useSzptGroups = () => useQuery(szptGroupsQuery())

/** При смене фасовки или сортировки держим прежний список, но товары другой группы не показываем */
export const useSzptPages = (query: SzptPagedQuery, enabled = true) =>
  useInfiniteQuery({
    ...szptProductPagesQuery(query),
    enabled,
    placeholderData: (previous, previousQuery) =>
      (previousQuery?.queryKey[1] as SzptPagedQuery | undefined)?.group === query.group ? previous : undefined,
  })

export const useCategories = () => useQuery(categoriesQuery())

export const useCategoryFilters = (slug: string | undefined) => useQuery(categoryFiltersQuery(slug))

/** Бэк отдаёт массив без total: страница короче PAGE_SIZE — значит, она последняя */
export function getNextOffset(lastPage: ProductCardDto[], allPages: ProductCardDto[][]): number | undefined {
  return lastPage.length < PAGE_SIZE ? undefined : allPages.length * PAGE_SIZE
}

export const useProductPages = (query: PagedQuery, { enabled = true }: { enabled?: boolean } = {}) =>
  useInfiniteQuery({
    ...productPagesQuery(query),
    enabled,
    // При смене фильтров/сортировки держим прежний список, но товары другой категории не показываем
    placeholderData: (previous, previousQuery) =>
      (previousQuery?.queryKey[1] as PagedQuery | undefined)?.category === query.category ? previous : undefined,
  })

/** Несколько товаров по id (главная: товары с наибольшим разбросом цен из дашборда) */
export const useProductsByIds = (ids: string[]) =>
  useQueries({
    queries: ids.map(productQuery),
    combine: (results) => ({
      data: results.flatMap((r) => (r.data ? [r.data] : [])),
      isPending: results.some((r) => r.isPending),
      isError: results.length > 0 && results.every((r) => r.isError),
      refetch: () => results.forEach((r) => void r.refetch()),
    }),
  })

export const useProduct = (id: string) => useQuery(productQuery(id))

export const useDashboard = () => useQuery(dashboardQuery())

/** Товары с наибольшим разбросом цен в каталоге: по столько за раз («Показать ещё»). Выбор и порядок делает бэк */
export const TOP_DEALS = 8

export const dealIds = (dashboard: DashboardDto): string[] => dashboard.priceSpreads.map((s) => s.productId)

/**
 * Каталогу из дашборда нужен только порядок id «выгодных» товаров. Отдельный ключ, чтобы сервер клал в HTML
 * этот список (~6 КБ), а не весь дашборд (~100 КБ: ~600 разбросов с названиями и ценами) — меньше HTML
 * и меньше работы главному потоку при гидрации на телефоне
 */
export const dealIdsQuery = () =>
  queryOptions({ queryKey: queryKeys.dealIds, queryFn: () => getDashboardSnapshot().then(snapshot => snapshot ? dealIds(snapshot) : []), ...STATIC })

export const useDealIds = () => useQuery(dealIdsQuery())

export const topDealIds = (ids: string[] | undefined, count = TOP_DEALS): string[] => ids?.slice(0, count) ?? []
