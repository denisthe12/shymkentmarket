package dashboard

import (
	"regexp"
	"testing"
)

func slot(t *testing.T, slug string) Slot {
	t.Helper()
	for _, s := range NewYearBasket {
		if s.Slug == slug {
			return s
		}
	}
	t.Fatalf("no slot %s", slug)
	return Slot{}
}

func TestNewYearBasketShape(t *testing.T) {
	if len(NewYearBasket) != 14 {
		t.Fatalf("slots = %d, want 14", len(NewYearBasket))
	}
	seen := map[string]bool{}
	for _, s := range NewYearBasket {
		if seen[s.Slug] || s.Name == "" || s.Category == "" || s.Include == "" || s.Quantity <= 0 {
			t.Errorf("%s: duplicate or incomplete", s.Slug)
		}
		seen[s.Slug] = true
		if (s.SizeKey != "") != (s.MinSize > 0 && s.MaxSize >= s.MinSize) || s.Weighted && s.SizeKey != "" {
			t.Errorf("%s: inconsistent size rule", s.Slug)
		}
	}
}

// Real catalogue names seen on 2026-12-23: wrong goods that used to win as the cheapest.
func TestNewYearBasketNames(t *testing.T) {
	for _, c := range []struct {
		slug, name string
		want       bool
	}{
		{"basket-ny-chicken", "Окорочок Chicodelli со спинкой", true},
		{"basket-ny-chicken", "Четвертина цыпленка бройлера УКПФ замороженная", true},
		{"basket-ny-chicken", "Печень Алель замороженная", false},
		{"basket-ny-chicken", "Окорочок QAZ ET бескостный замороженный кг", false},
		{"basket-ny-tomatoes", "Томаты розовые", true},
		{"basket-ny-tomatoes", "Томаты черри Китай", false},
		{"basket-ny-tomatoes", "Томаты Огурцы Mix", false},
		{"basket-ny-beet", "Свекла Agro fresh очищенная, отварная, в/у 350 г", false},
		{"basket-ny-apples", "ЯБЛОКО САЛТАНАТ КГ", true},
		{"basket-ny-eggs", "Яйцо Шымкент Кус Суперотборное Фас 10 Шт", true},
		{"basket-ny-eggs", "Яйцо куриное Lo Lo 10 шт 65-70 гр", true},
		{"basket-ny-eggs", "Яйцо куриное С1 Шымкент Кус", false},
		{"basket-ny-eggs", "Яйцо куриное Шымкент Кус отборное 30 шт", false},
		{"basket-ny-cheese", "Сыр Комо сметанковый 50% 350 гр", true},
		{"basket-ny-cheese", "Сыр Моцарелла Sveza мини 45% 250 гр", false},
		{"basket-ny-cheese", "Сыр Эмир творожный 200 гр", false},
		{"basket-ny-cheese", "Сыр Савушкин полутвердый Тильзиттер 45% 0.27 - 0.350 кг", false},
		{"basket-ny-butter", "Масло Иртыш сливочное 82,5% 180 гр", true},
		{"basket-ny-butter", "Масло Борте Милка сладко-сливочное несоленое 82,5% 200 гр", true},
		{"basket-ny-butter", "Масло President сливочное соленое 80% 180 гр", false},
		{"basket-ny-butter", "Масло Маслодел деревенское сливочное 82,5% 180 г", false},
		{"basket-ny-butter", "Спред Златые Горы Закрома 82,5% 180 гр", false},
		{"basket-ny-sour-cream", "Сметанный продукт Аку Алатау домашняя 15% 500 гр", false},
		{"basket-ny-bread", "Хлебцы Здорово вафельные гречневые 70 гр", false},
		{"basket-ny-oil", "Масло Царь подсолнечное нерафинированное 1 л", false},
		{"basket-ny-flour", "Мука пшеничная Granum первый сорт 2 кг", false},
		{"basket-ny-flour", "Мука Дихан баба нан в/с 2кг бум/уп Казахстан", true},
		{"basket-ny-tea", "Чай ройбуш Aroma Tea с ванилью 202 г", false},
		{"basket-ny-tea", "Чай Наурыз Вечерний гранулированный 250 гр", true},
	} {
		s := slot(t, c.slug)
		got := regexp.MustCompile("(?i)"+s.Include).MatchString(c.name) &&
			(s.Exclude == "" || !regexp.MustCompile("(?i)"+s.Exclude).MatchString(c.name))
		if got != c.want {
			t.Errorf("%s / %s = %v, want %v", c.slug, c.name, got, c.want)
		}
	}
}
