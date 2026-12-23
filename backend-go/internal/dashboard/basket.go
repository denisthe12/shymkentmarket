package dashboard

// Slot selects the cheapest matching offer of a chain for one basket position in SQL (PostgreSQL ~*, case-insensitive).
// Patterns avoid \b, \m and \M: word boundaries are unreliable for Cyrillic, so they are spelled as the class [^а-яё].
// The position price is the cost of Quantity:
//   - Weighted: grams of goods sold by weight (offer_price_basis); other offers are skipped;
//   - SizeKey set: the package price is scaled from its size to Quantity (g or ml);
//   - otherwise: Quantity whole packages.
type Slot struct {
	Slug     string   `json:"slug"`
	Name     string   `json:"name"`
	Category string   `json:"category"`
	Include  string   `json:"include"`
	Exclude  string   `json:"exclude"` // empty means none
	Weighted bool     `json:"weighted"`
	SizeKey  string   `json:"size_key"`
	MinSize  float64  `json:"min_size"`
	MaxSize  float64  `json:"max_size"`
	FatMin   *float64 `json:"fat_min"`
	FatMax   *float64 `json:"fat_max"`
	Quantity float64  `json:"quantity"`
}

func pct(v float64) *float64 { return &v }

// ExcludedStores have no basket: Arbuz prices come from the Almaty storefront, not from Shymkent.
var ExcludedStores = []string{"ARBUZ"}

// NewYearBasket is a seasonal set for 4–6 people in fixed order; the regular basket returns after the holidays.
// Spec: docs/superpowers/specs/2026-12-23-new-year-basket-design.md.
var NewYearBasket = []Slot{
	{Slug: "basket-ny-chicken", Name: "Окорочка куриные, 2 кг", Category: "meat", Weighted: true, Quantity: 2000,
		Include: `^(окороч|четвертин)`, Exclude: `индейк|утк|утин|марин|соус|филе|бескост|копч|гриль`},
	{Slug: "basket-ny-beet", Name: "Свёкла, 1 кг", Category: "vegetables", Weighted: true, Quantity: 1000,
		Include: `^св[её]кла`, Exclude: `очищ|отвар|марин`},
	{Slug: "basket-ny-tomatoes", Name: "Помидоры, 1 кг", Category: "vegetables", Weighted: true, Quantity: 1000,
		Include: `^(помидор|томат)`, Exclude: `черри|cherry|огур|микс|mix|вялен|сушен`},
	{Slug: "basket-ny-mandarins", Name: "Мандарины, 2 кг", Category: "vegetables", Weighted: true, Quantity: 2000,
		Include: `^мандарин`, Exclude: `ящик`},
	{Slug: "basket-ny-apples", Name: "Яблоки, 1 кг", Category: "vegetables", Weighted: true, Quantity: 1000,
		Include: `^яблок`, Exclude: `сушен|чипс`},
	{Slug: "basket-ny-grapes", Name: "Виноград, 1 кг", Category: "vegetables", Weighted: true, Quantity: 1000,
		Include: `^виноград`, Exclude: `сушен|лист`},
	// The package count is often missing or replaced by the egg weight in attributes, so the name decides.
	{Slug: "basket-ny-eggs", Name: "Яйца куриные, 20 шт", Category: "eggs", Quantity: 2,
		Include: `^(яйц|куриные яйц).*[^0-9]10 ?шт`, Exclude: `перепел`},
	{Slug: "basket-ny-cheese", Name: "Сыр полутвёрдый, 400 г", Category: "dairy", SizeKey: "weightGrams", MinSize: 180, MaxSize: 350, Quantity: 400,
		FatMin: pct(40), Include: `^сыр `,
		// «0.27 - 0.350 кг»: the real weight of such a piece is unknown.
		Exclude: `плавл|творож|мягк|рассол|брынз|фет[аук]|моцар|mozz|сулуг|адыг|чечил|косич|рикот|ricot|маскарп|копч|колбас|пицц|т[её]рт|ломтик|слайс|cream|л[её]гк|кавказ|козь|абазин|страчат|0[.,][0-9]+ ?-`},
	// Brands listed here are spreads sold under butter names in other chains or priced far below butter.
	{Slug: "basket-ny-butter", Name: "Масло сливочное, 360 г", Category: "dairy", SizeKey: "weightGrams", MinSize: 180, MaxSize: 200, Quantity: 360,
		FatMin: pct(72.5), Include: `^масло`,
		Exclude: `спред|маргарин|топл|гхи|шокол|лосос|козь|(^|[^а-яё])сол[её]н|особое|маслодел |садовое|аку алатау|adal молочный мир|молочный мир сливоч|эколин`},
	{Slug: "basket-ny-sour-cream", Name: "Сметана 15–20%, 800 г", Category: "dairy", SizeKey: "weightGrams", MinSize: 350, MaxSize: 500, Quantity: 800,
		FatMin: pct(15), FatMax: pct(20), Include: `^сметана `},
	{Slug: "basket-ny-bread", Name: "Хлеб, 2 шт", Category: "bread", Quantity: 2,
		Include: `^хлеб `, Exclude: `тост|фруктов`},
	{Slug: "basket-ny-oil", Name: "Масло подсолнечное, 1 л", Category: "oil", SizeKey: "volumeMl", MinSize: 900, MaxSize: 1000, Quantity: 1000,
		Include: `подсолн`, Exclude: `нерафин|ароматн|оливк`},
	{Slug: "basket-ny-flour", Name: "Мука высший сорт, 2 кг", Category: "groats", SizeKey: "weightGrams", MinSize: 2000, MaxSize: 2000, Quantity: 2000,
		Include: `^мука.*(высш|в/с)`, Exclude: `ржан|блин|кукуруз|рисов|овсян`},
	{Slug: "basket-ny-tea", Name: "Чай чёрный, 250 г", Category: "tea-coffee", SizeKey: "weightGrams", MinSize: 200, MaxSize: 250, Quantity: 250,
		Include: `^чай`, Exclude: `зел[её]н|пакет|пирам|[0-9] ?шт|ройбуш|бергамот|травян|фрукт`},
}
