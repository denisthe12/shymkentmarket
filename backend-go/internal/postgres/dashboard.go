package postgres

import (
	"adilbaga/backend-go/internal/dashboard"
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"
)

var _ dashboard.Repository = (*Repository)(nil)

// One roundtrip, final aggregates only. No Product DTO hydration or N+1.
// A store is visible only when the current snapshot has an offer for it: the API role cannot read source_runs,
// and a store row without data (before the first publish, after a rollback) must not show an empty basket.
// Basket rules arrive as one JSON parameter ($1, dashboard.NewYearBasket), chains without a basket as $2.
// An item price is the cost of the slot quantity, so it can differ from the offer price.
const dashboardSQL = `WITH current_snapshot AS (
 SELECT id FROM public.snapshots WHERE status='published' AND "publishedAt" IS NOT NULL ORDER BY "publishedAt" DESC,id DESC LIMIT 1
), visible_stores AS (
 SELECT s.id,s.code,s.name,s."sortOrder" FROM public.stores s WHERE EXISTS (
 SELECT 1 FROM public.offers o WHERE o."snapshotId"=(SELECT id FROM current_snapshot) AND o."storeId"=s.id)
), usable AS MATERIALIZED (
 SELECT p.id,p.name,p."categoryId",p.attributes,o.id AS "offerId",o."storeId",o.price,o."snapshotAt"
 FROM public.canonical_products p JOIN public.offers o ON o."canonicalProductId"=p.id
 WHERE o."snapshotId"=(SELECT id FROM current_snapshot) AND o."inStock" AND o.price>0
), aggregates AS (
 SELECT id,name,min(price) min_price,max(price) max_price,
 count(DISTINCT "storeId") chains,max("snapshotAt") snapshot_at
 FROM usable GROUP BY id,name
), spreads AS (
 SELECT id,name,min_price,max_price,
 floor(((max_price-min_price)::float8/min_price)*10000+0.5)/100 difference
 FROM aggregates WHERE chains>=2
), slots AS (
 SELECT * FROM ROWS FROM (jsonb_to_recordset($1::jsonb) AS (slug text,name text,category text,include text,exclude text,
  weighted boolean,size_key text,min_size numeric,max_size numeric,fat_min numeric,fat_max numeric,quantity numeric))
  WITH ORDINALITY AS t(slug,name,category,include,exclude,weighted,size_key,min_size,max_size,fat_min,fat_max,quantity,ord)
), matched AS (
 SELECT u."storeId",slots.ord,u.id,u.name,
 CASE WHEN slots.weighted THEN u.price*slots.quantity/b."basisGrams"
  WHEN slots.size_key<>'' THEN u.price*slots.quantity/(u.attributes->>slots.size_key)::numeric
  ELSE u.price*slots.quantity END AS cost
 FROM usable u JOIN public.categories c ON c.id=u."categoryId"
 JOIN slots ON slots.category=c.slug AND u.name ~* slots.include AND (slots.exclude='' OR NOT u.name ~* slots.exclude)
 LEFT JOIN public.offer_price_basis b ON b."offerId"=u."offerId" AND b."snapshotId"=(SELECT id FROM current_snapshot)
 WHERE slots.weighted=coalesce(b."soldByWeight",false)
 AND CASE WHEN slots.size_key='' THEN true WHEN jsonb_typeof(u.attributes->slots.size_key)='number'
  THEN (u.attributes->>slots.size_key)::numeric BETWEEN slots.min_size AND slots.max_size ELSE false END
 AND CASE WHEN slots.fat_min IS NULL AND slots.fat_max IS NULL THEN true
  WHEN jsonb_typeof(u.attributes->'fatPercent')='number' THEN (u.attributes->>'fatPercent')::numeric
  BETWEEN coalesce(slots.fat_min,0) AND coalesce(slots.fat_max,100) ELSE false END
), candidates AS (
 SELECT "storeId",ord,id,name,floor(cost+0.5)::int price,
 row_number() OVER (PARTITION BY "storeId",ord ORDER BY cost,id COLLATE "C") choice FROM matched
), baskets AS (
 SELECT s.code,s.name,s."sortOrder",sum(coalesce(best.price,0)) total,
 jsonb_agg(jsonb_build_object('categorySlug',slots.slug,'categoryName',slots.name,
 'productId',best.id,'name',best.name,'price',best.price) ORDER BY slots.ord) items
 FROM visible_stores s CROSS JOIN slots
 LEFT JOIN candidates best ON best."storeId"=s.id AND best.ord=slots.ord AND best.choice=1
 WHERE s.code<>ALL($2::text[])
 GROUP BY s.id,s.code,s.name,s."sortOrder"
)
SELECT jsonb_build_object(
 'summary',jsonb_build_object('canonicalProducts',(SELECT count(*) FROM aggregates),
 'stores',(SELECT count(*) FROM visible_stores),
 'matchedAcrossStores',(SELECT count(*) FROM spreads),
 'snapshotAt',coalesce((SELECT to_char(max(snapshot_at),'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM aggregates),'')),
 'priceSpreads',coalesce((SELECT jsonb_agg(jsonb_build_object('productId',id,'name',name,
 'minPrice',min_price,'maxPrice',max_price,'differencePercent',difference)
 ORDER BY difference DESC,id COLLATE "ru-x-icu") FROM spreads),'[]'::jsonb),
 'locations',coalesce((SELECT jsonb_agg(jsonb_build_object('storeCode',s.code,'storeName',s.name,
 'name',l.name,'address',l.address,'latitude',l.latitude,'longitude',l.longitude)
 ORDER BY s.code COLLATE "C",l.name,l.id) FROM public.store_locations l JOIN visible_stores s ON s.id=l."storeId"),'[]'::jsonb),
 'baskets',coalesce((SELECT jsonb_agg(jsonb_build_object('storeCode',code,'storeName',name,'total',total,'items',items)
 ORDER BY "sortOrder",code COLLATE "C")
 FROM baskets),'[]'::jsonb)) FROM current_snapshot`

func dashboardArgs() ([]any, error) {
	slots, err := json.Marshal(dashboard.NewYearBasket)
	return []any{string(slots), dashboard.ExcludedStores}, err
}

func (r *Repository) GetDashboard(ctx context.Context) (dashboard.Dashboard, error) {
	var result dashboard.Dashboard
	var raw []byte
	args, err := dashboardArgs()
	if err != nil {
		return result, err
	}
	if err := r.db.QueryRow(ctx, dashboardSQL, args...).Scan(&raw); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return result, dashboard.ErrNotPublished
		}
		return result, databaseError(err)
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return result, databaseError(err)
	}
	return result, nil
}
