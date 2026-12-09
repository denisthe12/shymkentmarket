import type { CategorySlug } from '../../../agent/taxonomy.js'
import type { GramadPageCategory } from './parse.js'

export type GramadScopeCategory = GramadPageCategory & { slug: CategorySlug }

/** Source names carry stray spaces and trailing dots; paths keep them clean. */
const clean = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/\.$/, '')

const row = (id: string, slug: CategorySlug, group: string, collection: string, leaf: string): GramadScopeCategory => ({
  id,
  slug,
  path: [clean(group), clean(collection), clean(leaf)],
})

const DAIRY = 'Молоко и яйцо'

/** Section ids of the point's catalogue; order = seed priority. The salt slug has no own leaf: it shares «Соль и сахар». */
export const GRAMAD_SCOPE: readonly GramadScopeCategory[] = [
  row('45857678', 'milk', DAIRY, 'Молоко', 'Свежее молоко'),
  row('48373409', 'milk', DAIRY, 'Молоко', 'Молоко ультрапастеризованное'),
  row('48382612', 'milk', DAIRY, 'Молоко', 'Молоко Пастеризованное'),
  row('45857841', 'dairy', DAIRY, 'Сыры', 'Мягкие и творожные'),
  row('45857851', 'dairy', DAIRY, 'Сыры', 'Твердые и полутвердые'),
  row('45857774', 'dairy', DAIRY, 'Сыры', 'Плавленые'),
  row('45857854', 'dairy', DAIRY, 'Сыры', 'Рассольные'),
  row('45857772', 'dairy', DAIRY, 'Сыры', 'Копченые'),
  row('45857786', 'dairy', DAIRY, 'Сметана и сливки.', 'Сметана и сливки'),
  row('48359447', 'dairy', DAIRY, 'Сметана и сливки.', 'Сливки'),
  row('48384444', 'dairy', DAIRY, 'Творог.', 'Творог'),
  row('45857756', 'dairy', DAIRY, 'Творог.', 'Творожные сырки'),
  row('45857904', 'dairy', DAIRY, 'Масло и Маргарин', 'Сливочное масло и маргарин'),
  row('48361843', 'dairy', DAIRY, 'Масло и Маргарин', 'Масло'),
  row('48361844', 'dairy', DAIRY, 'Масло и Маргарин', 'Спреды'),
  row('45857684', 'dairy', DAIRY, 'Кисломолочные продукты', 'Кефир и ряженка'),
  row('45857828', 'dairy', DAIRY, 'Кисломолочные продукты', 'Национальные напитки'),
  row('45857835', 'eggs', DAIRY, 'Яйца', 'Куриные яйца'),
  row('45857682', 'bread', 'Хлеб и Выпечка', 'Лепешки и лаваши', 'Лепешки и лаваши.'),
  // «Батоны, багеты и булочки» (id 45857871) пропала у источника 2026-12-09 («Section not found»): не собирается, пока не найден новый id.
  row('45857736', 'bread', 'Хлеб и Выпечка', 'Хлебобулочные изделия', 'Свежая выпечка, сухари и сушки'),
  row('45857947', 'meat', 'Из морозилки', 'Мясо и  птица', 'Замороженное мясо'),
  // «Замороженная птица» (id 45857931) пропала у источника 2026-12-09 («Section not found»): не собирается, пока не найден новый id.
  row('45857633', 'vegetables', 'Фрукты и Овощи', 'Овощи и травы', 'Овощи'),
  row('45857680', 'vegetables', 'Фрукты и Овощи', 'Фрукты', 'Яблоки и груши'),
  row('45857720', 'vegetables', 'Фрукты и Овощи', 'Фрукты', 'Экзотика'),
  row('45857643', 'groats', 'Бакалея', 'Макароны и Крупы', 'Макароны'),
  row('45857754', 'groats', 'Бакалея', 'Макароны и Крупы', 'Рис и гречка'),
  row('45857689', 'groats', 'Бакалея', 'Макароны и Крупы', 'Прочие крупы'),
  row('45857778', 'groats', 'Бакалея', 'Макароны и Крупы', 'Бобовые и зерновые'),
  row('45857673', 'groats', 'Бакалея', 'Соль, специи и приправы', 'Для выпечки'),
  row('45857917', 'sugar', 'Бакалея', 'Соль, специи и приправы', 'Соль и сахар'),
  row('47431088', 'oil', 'Бакалея', 'Масла и соусы', 'Растительные масла'),
  row('45857903', 'tea-coffee', 'Чай и Кофе', 'Чай', 'Чай черный пакетированный'),
  row('48543146', 'tea-coffee', 'Чай и Кофе', 'Чай', 'Чай черный листовой'),
  row('45857654', 'fish', 'Из морозилки', 'Рыба и морепродукты.', 'Замороженные морепродукты'),
]
