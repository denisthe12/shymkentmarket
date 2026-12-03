import { CHEAPEST_WINS, PUBLISHED, SAME_ITEM_PRICES, SNAPSHOT, SRC, STORE_ORDER, STORES } from '../../data'
import type { Post } from '../../types'

const fmt = (n: number) => n.toLocaleString('ru-RU')
const magnumIdx = STORE_ORDER.indexOf(STORES.magnum)
const fmartIdx = STORE_ORDER.indexOf(STORES.fmart)

export const post: Post = {
  slug: 'magnum-ili-f-mart',
  lang: 'ru',
  published: PUBLISHED,
  updated: PUBLISHED,
  authorId: 'timur-li',
  category: 'prices',
  needsSnapshot: true,
  title: 'Magnum или F-Mart: где выгоднее покупать продукты в Шымкенте',
  shortTitle: 'Magnum или F-Mart',
  description: 'Сравниваем большую сеть Magnum и местную сеть F-Mart: цены на одинаковые товары, ассортимент, доставка и то, что влияет на итоговую сумму.',
  blocks: [
    {
      type: 'p',
      text: `В Шымкенте рядом работают сети разного масштаба. **${STORES.magnum}** — крупная казахстанская сеть с собственными марками и онлайн-доставкой Magnum Go. **${STORES.fmart}** — местная сеть магазинов у дома: четыре точки в городе и своё приложение с доставкой. Разбираем, где одинаковая корзина обходится дешевле и от чего зависит итог.`,
    },
    { type: 'h2', text: 'Чем отличаются сети' },
    {
      type: 'ul',
      items: [
        `**${STORES.magnum}** — большой ассортимент, много собственных марок сети, регулярные акции. Заказать можно в зале или через Magnum Go.`,
        `**${STORES.fmart}** — формат «у дома»: магазины на Аэровокзале, в Фиркан Сити, на Адырбекова и в Тулпаре, в каталоге больше 10 000 наименований. Доставка по Шымкенту ежедневно с 9:00 до 22:00, стоимость считается при оформлении и зависит от адреса и суммы заказа.`,
        'Условия доставки у обеих сетей меняются — проверяйте их в приложении перед заказом.',
      ],
    },
    { type: 'h2', text: 'Сравнение цен на одинаковые товары' },
    {
      type: 'table',
      caption: `Одинаковые товары, ₸ (${SNAPSHOT})`,
      head: ['Товар', STORES.magnum, STORES.fmart, 'Разница'],
      rows: SAME_ITEM_PRICES.rows.map((r) => {
        const m = r.prices[magnumIdx]
        const f = r.prices[fmartIdx]
        return [r.ru, fmt(m), fmt(f), `${fmt(Math.abs(m - f))} ₸`]
      }),
    },
    {
      type: 'chart',
      chart: {
        kind: 'bar',
        title: 'Сколько раз сеть дешевле всех среди общих товаров, шт.',
        unit: 'count',
        bars: [
          { label: STORES.magnum, value: CHEAPEST_WINS.magnum.wins },
          { label: STORES.fmart, value: CHEAPEST_WINS.fmart.wins },
        ],
        source: `Shymkent Market, ${SNAPSHOT}`,
      },
    },
    {
      type: 'p',
      text: `Учтите разницу в ассортименте: в ${STORES.magnum} товаров больше, поэтому общих позиций с ${STORES.fmart} меньше, чем товаров в каждой из сетей. Мы сравниваем только точные пары — тот же бренд и тот же вес.`,
    },
    { type: 'h2', text: 'Что ещё влияет на итоговую сумму' },
    {
      type: 'ol',
      items: [
        '**Доставка.** На небольшом заказе её стоимость может съесть всю разницу в ценах.',
        '**Собственные марки.** Аналог известного бренда под маркой сети часто дешевле — но это уже другой товар, и в наше сравнение пар он не попадает.',
        '**Замены при сборке.** Если товара нет, сборщик предложит замену — она бывает дороже. Отключайте автозамену для дорогих позиций.',
        '**Весовой товар.** Овощи, мясо и сыр взвешивают при сборке: итог может отличаться от суммы в корзине на 5–10%.',
      ],
    },
    { type: 'image', photo: 'grocery-delivery-bag' },
    { type: 'h2', text: 'Кому что подходит' },
    {
      type: 'p',
      text: `Если вам нужен широкий выбор и вы ловите акции, удобнее ${STORES.magnum}. Если магазин ${STORES.fmart} рядом с домом, а список — базовые продукты, сравните корзину: разница между сетями по нашим данным в среднем около **${CHEAPEST_WINS.medianSpreadPct}%**. Свежие овощи и фрукты в сезон часто выгоднее брать на базаре — об этом [базар или супермаркет](/ru/blog/bazar-ili-supermarket-shymkent). Цены по каждому товару — в [каталоге](/ru/catalog).`,
    },
    {
      type: 'callout',
      title: 'Совет',
      text: 'Соберите одну и ту же корзину в двух приложениях и сравните сумму **вместе с доставкой** — это честнее, чем сравнивать отдельные ценники.',
    },
    { type: 'sources', items: [SRC.fmartSite, SRC.fmartDelivery, SRC.protectRights] },
  ],
}
