import { notFound, redirect } from 'next/navigation'
import { connection } from 'next/server'
import { getSzptGroups } from '../../../../api/server'
import { EmptyState } from '../../../../components/ui/States'
import { getI18n, isLanguage } from '../../../../i18n'
import { localePath } from '../../../../lib/paths'

// When groups exist, redirect to the first group of the current snapshot.
// Runtime, not build time: the build never fetches the API
export default async function Page({ params }: PageProps<'/[lang]/szpt'>) {
  await connection()
  const { lang } = await params
  if (!isLanguage(lang)) notFound()
  const groups = await getSzptGroups()
  if (groups.length === 0) {
    const { t } = getI18n(lang)
    return (
      <>
        <h1 className="text-h1">{t('szpt.title')}</h1>
        <div className="mt-6"><EmptyState title={t('home.empty')} /></div>
      </>
    )
  }
  redirect(localePath(lang, `/szpt/${groups[0].slug}`))
}
