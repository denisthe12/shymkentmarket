-- Disposable CI fixture. Exercise the actual migrated view.
BEGIN;
DO $fixture$
DECLARE
  arbuz_id text;
  test_case record;
  actual boolean;
  grams numeric;
BEGIN
  SELECT id INTO STRICT arbuz_id FROM public.stores
    WHERE code = 'ARBUZ' AND name = 'Arbuz' AND "sortOrder" = 40;
  IF EXISTS (SELECT 1 FROM public.store_locations WHERE "storeId" = arbuz_id)
      OR NOT has_table_privilege('aktau_api_reader', 'public.offer_price_basis', 'SELECT')
      OR EXISTS (SELECT 1 FROM information_schema.table_privileges
                WHERE table_schema = 'public' AND table_name = 'offer_price_basis'
                  AND grantee IN ('PUBLIC', 'anon', 'authenticated')) THEN
    RAISE EXCEPTION 'Invalid Arbuz registry or view grants';
  END IF;
  FOR test_case IN SELECT * FROM (VALUES
    ('{"isWeighted":true,"priceUnit":"kg"}', true),
    ('{"isWeighted":true,"priceUnit":null}', false),
    ('{"isWeighted":true}', false),
    ('{"isWeighted":true,"priceUnit":"piece"}', false),
    ('{"isWeighted":false,"priceUnit":"kg"}', false),
    ('{"isWeighted":"true","priceUnit":"kg"}', false),
    ('{"isWeighted":null,"priceUnit":"kg"}', false),
    ('{"priceUnit":"kg"}', false),
    ('{"isWeighted":1,"priceUnit":"kg"}', false),
    ('{"isWeighted":true,"priceUnit":"KG"}', false),
    ('{"isWeighted":true,"priceUnit":""}', false),
    ('{"isWeighted":true,"priceUnit":{}}', false),
    (NULL, false)
  ) AS cases(payload, weighted) LOOP
    INSERT INTO public.raw_products (id,"storeId","sourceProductId","rawName","rawPrice","snapshotId","rawPayload")
      VALUES ('arbuz-weight-raw',arbuz_id,'arbuz-weight-fixture','Synthetic',950,'fixture-internal-v1',test_case.payload::jsonb)
      ON CONFLICT (id) DO UPDATE SET "rawPayload" = EXCLUDED."rawPayload";
    INSERT INTO public.offers (id,"canonicalProductId","rawProductId","storeId",price,"inStock","snapshotAt","snapshotId")
      VALUES ('arbuz-weight-offer','p1','arbuz-weight-raw',arbuz_id,950,true,now(),'fixture-internal-v1')
      ON CONFLICT (id) DO NOTHING;
    SELECT "soldByWeight", "basisGrams" INTO STRICT actual, grams
      FROM public.offer_price_basis WHERE "offerId" = 'arbuz-weight-offer';
    IF actual IS DISTINCT FROM test_case.weighted OR
       grams IS DISTINCT FROM (CASE WHEN test_case.weighted THEN 1000::numeric ELSE NULL END)
       OR (SELECT price FROM public.offers WHERE id = 'arbuz-weight-offer') <> 950 THEN
      RAISE EXCEPTION 'Arbuz weight or price differs from fixture contract';
    END IF;
  END LOOP;
END
$fixture$;
ROLLBACK;
