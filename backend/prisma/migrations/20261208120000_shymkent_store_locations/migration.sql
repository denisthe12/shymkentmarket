-- Shymkent store points for the dashboard map: Magnum 25, F-Mart 4, Gramad 18 (47 rows).
-- Sources, checked 2026-12-08:
--   MAGNUM: the chain's own store list (magnum.kz/shops, city Shymkent), coordinates as published by the chain.
--   FMART:  the chain's own store map (f-mart.kz), coordinates as published by the chain.
--   GRAMAD: addresses from gramad.kz/markets and, as text only, from 2GIS listings; coordinates
--           © участники OpenStreetMap, ODbL — via Nominatim (building match) or placed manually on the OSM map.
--   No Yandex/2GIS coordinates. ARBUZ is online delivery only: no points.
-- 10 Gramad points with approximate coordinates are omitted; they are listed in
-- docs/production/reports/shymkent-demo-basket-and-store-map.md for a later migration.
-- Joined by store code: a database without a chain row inserts nothing for that chain.
-- Re-running is a no-op (fixed ids, ON CONFLICT DO NOTHING).

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

INSERT INTO public.store_locations (id, "storeId", name, address, latitude, longitude)
SELECT v.id, s.id, v.name, v.address, v.latitude, v.longitude
FROM (VALUES
    ('MAGNUM', '0f5057de-10b0-48ac-aeb6-1354f9fe7ef2', 'Magnum - РЕМЗОНА', 'ул. Акпан батыра, 111', 42.324077, 69.617562),
    ('MAGNUM', '17b85c68-5a89-41f0-8a85-9bf2310d6c80', 'Magnum - HYPER HOUSE', 'ул. Дулати, 202', 42.34582, 69.613458),
    ('MAGNUM', '079d7e7b-e789-4717-b0a7-02ab084267e2', 'Magnum - ЖАНГЕЛЬДИНА', 'ул. Жангельдина, 26/4', 42.305816, 69.581827),
    ('MAGNUM', '3dfecf6d-301d-4de3-9d24-495b60d89c41', 'Magnum - ТРЦ "DIAMOND PLAZA"', 'мкр. Нурсат-1, 177Б (ТРЦ Diamond Plaza)', 42.361433, 69.637241),
    ('MAGNUM', 'a1e64ccf-00bd-4564-9cbd-1a2bb1a26899', 'Magnum - ТЦ "NURSAT CITY"', 'мкр. Нурсат-1, 121А', 42.357437, 69.625675),
    ('MAGNUM', 'd4b28e0f-7bf9-4db3-aaac-29a2b753bf92', 'Magnum - мкр.ТУРКЕСТАН', 'ул. Адырбекова, 11/12 (мкр. Верхний Отырар)', 42.344987, 69.624865),
    ('MAGNUM', 'a97f2052-5d55-499d-a054-a112de4153ce', 'Magnum - САМАЛ-1', 'мкр. Самал-1, 745', 42.356961, 69.584803),
    ('MAGNUM', 'ec369d10-fdc9-4f33-859b-62bebc0b98c3', 'Magnum - ТД "РАХАТ"', 'пр. Тауке хана, 112', 42.31403, 69.614963),
    ('MAGNUM', '4d67c8d7-ef17-4573-8d8a-42078b5a61f0', 'Magnum - СМУ4', 'ул. Гагарина, 147/5 (СМУ-4)', 42.319713, 69.55103),
    ('MAGNUM', 'ecf6672b-aa6c-4020-a488-02db28f568e2', 'Magnum - ДРУЖБА', 'ул. Уалиханова, 217/1 (Дружба)', 42.32509, 69.640666),
    ('MAGNUM', 'acf5ee42-cf8f-4836-b771-212a777cc79a', 'Magnum - ТРЦ "NAURYZ PARK"', 'пр. Байдибек би, 25', 42.353806, 69.614444),
    ('MAGNUM', 'f8edbbea-6621-4ffe-9a2f-15ef285e1834', 'Magnum - ТД "АТЛАНТ"', 'ул. Сайрамская, 235/1 (мкр. Енбекшинский)', 42.331364, 69.644129),
    ('MAGNUM', '581bdf85-0b4a-4c1f-bc7a-c0858f70f5b1', 'Magnum - РЫНОК "БЕКЖАН"', 'ул. Жиделибайсын, 92', 42.349073, 69.530115),
    ('MAGNUM', 'e15d2fcb-c2af-4832-bc42-ae38dcb3b4bc', 'Magnum - КОЛОС', 'пр. Республики, 42', 42.307537, 69.575995),
    ('MAGNUM', '0ab08f3f-680a-4e4a-b33d-56aec8fb8069', 'Magnum - ТД "ЭВРИКА"', 'ул. Ж. Шаяхметова, 5а', 42.340312, 69.637183),
    ('MAGNUM', '77f241cd-c5fc-4895-b7d5-e6b21249653d', 'Magnum - на Торекулова', 'ул. Торекулова, 13а/2', 42.327495, 69.596744),
    ('MAGNUM', 'c4cb00e1-ad5d-4c6c-a6ec-6f6ac463ac6c', 'Магнум ОТЦ', 'ул. Адырбекова, 117 (ОТЦ)', 42.328854, 69.618344),
    ('MAGNUM', '38b7db27-5d5f-4563-b1c3-d5cee09f6744', 'Magnum - СТУД. ГОРОДОК', 'ул. Байтурсынова, 81', 42.339378, 69.601263),
    ('MAGNUM', 'ace8817a-d3d4-42ac-9606-9fff7fca927f', 'Magnum - ТД ДИНАРА', 'пр. Республики, 30а (ТД Динара)', 42.308887, 69.576569),
    ('MAGNUM', 'e6e58c49-b912-4b8c-99db-0ce2da198c26', 'Magnum - ХАТЫН КОПР', 'трасса Темирлан, 26/3', 42.334254, 69.559127),
    ('MAGNUM', 'e4fefd28-8e54-48f9-abcc-8aa697060970', 'Magnum - КАПАЛ БАТЫР', 'ул. Капал батыра, 4А', 42.297706, 69.616936),
    ('MAGNUM', 'ae8e88a1-a428-4a0d-92ba-3a25403245a2', 'Magnum - СТАРЫЙ АВТОВОКЗАЛ', 'ул. Айтике би, угол ул. Володарского (ТРЦ «Жамалбек-Кажы»)', 42.303244, 69.592853),
    ('MAGNUM', '5fbe7892-4e7e-4cd8-a85a-f1754d29f9cd', 'Magnum - Алтын дан', 'ул. Жандарбекова, 6А (мкр. 17)', 42.336072, 69.633135),
    ('MAGNUM', '4e3c00e0-ba89-4e33-8e73-f723125d3e81', 'Magnum - MEGA', 'пр. Тауке хана, 13', 42.319455, 69.595951),
    ('MAGNUM', 'a138cf10-8321-48fd-a035-d83076bda903', 'Magnum - КАФЕ "MADI"', 'пр. Аргынбекова, 82 (мкр. Астана)', 42.351279, 69.656238),
    ('FMART', '9c91ab36-5608-46f7-a296-7669b259a2a3', 'F-Mart Аэровокзал', 'ул. Желтоксан, 4', 42.32369, 69.58323),
    ('FMART', '417e2633-3dac-4542-82d5-8abd3fc7246d', 'F-Mart Фиркан Сити', 'пр. Тауке хана, 330', 42.3042, 69.64818),
    ('FMART', '6fb7e6c5-67c1-4b97-8d36-48992bb179ec', 'F-Mart Адырбекова', 'ул. Адырбекова, 39', 42.31551, 69.61238),
    ('FMART', '707dd4bf-21f4-4fc8-9e56-ac4f29d8aed2', 'F-Mart Тулпар', 'ул. Куаныш Тулеметова, 217А', 42.377633, 69.607955),
    ('GRAMAD', '0ae8127d-a28b-45dc-af23-eb68b61619a6', 'Гипермаркет GraMad', 'ул. Жибек жолы, 58 (Кабиско)', 42.344277, 69.679004),
    ('GRAMAD', 'ad378884-1054-43a4-8413-7281628f8b19', 'GraMad №2', 'пр. Момышулы, 6', 42.318498, 69.5895),
    ('GRAMAD', '3e7f656a-3cca-4b3f-99e5-9b1c5416ec14', 'GraMad №3', 'ул. Жангельдина, 3', 42.312236, 69.585133),
    ('GRAMAD', '76e8be93-3ffb-4e16-ad79-83e2baec09f2', 'GraMad №4', 'ул. Тулеметова, 69/42 (Buy Park, Акжайык)', 42.380104, 69.596624),
    ('GRAMAD', '8442c1b9-5fe9-4de6-ad58-99d1a28d4a44', 'GraMad №5', 'ул. Гани Иляева, 10', 42.322562, 69.59002),
    ('GRAMAD', 'df5aea58-9241-4b95-bbb6-b2e19f210c8b', 'GraMad №7', 'мкр. Самал-3, уч. 781', 42.369951, 69.542438),
    ('GRAMAD', '52dad09f-2351-45aa-b326-bf179949fd83', 'GraMad №8', 'мкр. Казыгурт, ул. Ермексу, 325', 42.292584, 69.558381),
    ('GRAMAD', '523faecf-2b53-4453-a529-1188fc340edc', 'GraMad №9', 'ул. Казиева, 98/3', 42.353527, 69.597889),
    ('GRAMAD', 'a61c2e0d-ee20-4431-95f4-cf6c713f819e', 'GraMad №11', 'мкр. Нурсат, 214', 42.360329, 69.645424),
    ('GRAMAD', 'a0e47df9-1202-417e-a81e-1ac85a470473', 'GraMad №12', 'ул. Аль-Фараби, 2/5 (мкр. Катын Копр)', 42.339733, 69.559362),
    ('GRAMAD', '739282cd-49ac-4a7c-98b8-c277165ff7af', 'GraMad №13', 'мкр. Туран, 192-й квартал, 389', 42.397158, 69.663845),
    ('GRAMAD', '8a1b8ac8-7cff-4ec2-a1c8-34213ef2cf4f', 'GraMad №15', 'пр. Н. Назарбаева, н.п. 11 (ж/м Нурсат)', 42.358601, 69.630522),
    ('GRAMAD', '461511c8-46b8-4a82-ab48-3452d0d94143', 'GraMad №17', 'ул. Аскарова, 34', 42.320778, 69.572649),
    ('GRAMAD', 'ef402b59-d87b-4869-9fe4-be268e20fb8c', 'GraMad №18', 'пр. Байдибек би, 9/8 (мкр. Туран, ЖК New City)', 42.409672, 69.634235),
    ('GRAMAD', 'd8e63040-8d07-4020-99de-6919311664ae', 'GraMad №20', 'ул. Сырым батыра, 2 (ЖК Tumar)', 42.381188, 69.611715),
    ('GRAMAD', '536e300f-c58f-40a2-8a2b-3c553ac29283', 'GraMad №27', 'пр. Республики, 28', 42.310226, 69.577053),
    ('GRAMAD', 'cb37ab33-218e-45bb-8db8-940eab12d0de', 'GraMad, пр. Тауке хана', 'пр. Тауке хана, 43а/1', 42.31662, 69.605318),
    ('GRAMAD', '54b607f8-6d0d-4f25-a8e5-e8ce467c8b34', 'GraMad, Тамерлановское шоссе', 'Тамерлановское шоссе, 19/17 (3-й мкр)', 42.326544, 69.576408)
) AS v(code, id, name, address, latitude, longitude)
JOIN public.stores s ON s.code = v.code
ON CONFLICT (id) DO NOTHING;

-- Guard against a latitude/longitude swap or a point outside Shymkent.
DO $guard$
BEGIN
    IF EXISTS (SELECT 1 FROM public.store_locations
               WHERE latitude NOT BETWEEN 42.25 AND 42.48 OR longitude NOT BETWEEN 69.45 AND 69.75) THEN
        RAISE EXCEPTION 'store_locations has a point outside Shymkent (lat 42.25-42.48, lon 69.45-69.75)';
    END IF;
END
$guard$;

COMMIT;
