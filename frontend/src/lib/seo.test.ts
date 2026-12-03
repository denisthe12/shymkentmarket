import { describe, expect, it } from 'vitest'
import type { ProductCardDto } from '../api/types'
import { localeAlternates, pageMetadata, productDescription } from './seo'

const product: ProductCardDto = {
  id: 'p1',
  name: 'Молоко 3,2% 1 л',
  brand: 'FoodMaster',
  category: { slug: 'milk', name: 'Молоко' },
  imageUrl: null,
  attributes: {},
  minPrice: 570,
  offers: [
    { storeCode: 'MAGNUM', storeName: 'MAGNUM', price: 570, oldPrice: null },
    { storeCode: 'STORE_A', storeName: 'STORE_A', price: 650, oldPrice: null },
  ],
  snapshotAt: '2026-09-24T06:00:00Z',
}

describe('seo', () => {
  it('points canonical to the page in its own language and lists every language plus x-default', () => {
    expect(localeAlternates('kk', '/collections/milk')).toEqual({
      canonical: '/kk/collections/milk',
      languages: { ru: '/ru/collections/milk', kk: '/kk/collections/milk', 'x-default': '/ru/collections/milk' },
    })
    expect(localeAlternates('kk', '/').canonical).toBe('/kk')
  })

  it('builds page metadata with Open Graph in the page language and the default image', () => {
    const metadata = pageMetadata({ lang: 'kk', path: '/catalog', title: 'Каталог', description: 'Сипаттама' })
    expect(metadata.title).toBe('Каталог')
    expect(metadata.description).toBe('Сипаттама')
    expect(metadata.openGraph).toMatchObject({
      locale: 'kk_KZ',
      alternateLocale: ['ru_KZ'],
      url: '/kk/catalog',
      images: [{ url: '/og/kk.png', width: 1200, height: 630 }],
    })
  })

  it('uses the brand title on pages without their own and the product photo when there is one', () => {
    expect(pageMetadata({ lang: 'ru', path: '/', description: '' }).title).toEqual({
      absolute: 'Shymkent Market — сравнение цен в Шымкенте',
    })
    const metadata = pageMetadata({ lang: 'ru', path: '/products/p1', title: 'Молоко', description: '', image: 'https://cdn/1.jpg' })
    expect(metadata.openGraph?.images).toEqual([{ url: 'https://cdn/1.jpg', alt: 'Молоко' }])
  })

  it('gives a single-language article a canonical without hreflang and article Open Graph', () => {
    const metadata = pageMetadata({
      lang: 'kk',
      path: '/blog/zhumyrtqa-bagasy',
      title: 'Жұмыртқа',
      description: '',
      image: '/blog/og/kk/zhumyrtqa-bagasy.png',
      singleLanguage: true,
      article: { publishedTime: '2026-10-06', modifiedTime: '2026-11-06', authors: ['Данияр Өтебаев'], section: 'Бағалар' },
    })
    expect(metadata.alternates).toEqual({ canonical: '/kk/blog/zhumyrtqa-bagasy' })
    expect(metadata.openGraph).toMatchObject({ type: 'article', publishedTime: '2026-10-06', modifiedTime: '2026-11-06' })
    expect(metadata.openGraph).not.toHaveProperty('alternateLocale')
  })

  it('describes a product by its lowest price, store and snapshot date', () => {
    expect(productDescription('ru', product)).toBe(
      'Молоко 3,2% 1 л — от 570 ₸ в MAGNUM. Сравнение цен в магазинах Шымкента на 24.09.2026.',
    )
    expect(productDescription('ru', { ...product, offers: product.offers.slice(0, 1) })).toBe(
      'Молоко 3,2% 1 л — 570 ₸ в MAGNUM. Цена в магазинах Шымкента на 24.09.2026.',
    )
  })
})
