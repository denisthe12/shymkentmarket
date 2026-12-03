'use client'

import { usePathname } from 'next/navigation'
import { useTranslation } from 'react-i18next'

const priceRoutes = new Set(['catalog', 'collections', 'dashboard', 'products', 'search', 'szpt'])

export function PriceProvenance() {
  const pathname = usePathname()
  const { t } = useTranslation()
  const route = pathname?.split('/')[2]
  if (!route || !priceRoutes.has(route)) return null

  return (
    <p className="mb-4 rounded-card bg-card px-4 py-3 text-sm">
      {t('priceProvenance.comparison')}
    </p>
  )
}
