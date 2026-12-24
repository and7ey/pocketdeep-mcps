# Ozon MCP в PocketDeep

Локальный плагин `ozon-mcp` (Node.js, без npm-
зависимостей) даёт ассистенту 21 инструмент Ozon:

| Инструмент | Что делает |
| --- | --- |
| `ozon_search` | Поиск по каталогу Ozon: sku, название, цена ₽, рейтинг, отзывы, остаток, фото, ссылка |
| `ozon_search_pages` | Пакетное чтение нескольких последовательных страниц поиска (уникальные SKU, сводка по страницам, partial/next_page) |
| `ozon_smart_search` | Умный подбор: фильтры цены/рейтинга/отзывов/объёма (мл)/слов, сортировка, режимы auto/fast/standard/deep; standard/deep — фоновое задание |
| `ozon_search_status` | Статус фонового задания поиска (прогресс, страницы, partial, stop_reason) |
| `ozon_search_results` | Результаты фонового задания по `job_id` |
| `ozon_search_cancel` | Отмена фонового задания с сохранением найденного |
| `ozon_cart_add` | Добавить товар в корзину / изменить количество с проверкой в корзине (меняет состояние; требует входа) |
| `ozon_cart_remove` | Удалить товар из корзины с подтверждением диалога и проверкой (меняет состояние; требует входа) |
| `ozon_order_status` | Статус и детали конкретного заказа по номеру |
| `ozon_checkout` | Открыть оформление и вернуть снимок: итог, способы оплаты, кнопки, нехватка средств, `review_id`; ничего не оплачивает |
| `ozon_checkout_choose` | Выбрать вариант оформления (например способ оплаты) по `option_id`, вернуть новый `review_id` |
| `ozon_checkout_continue` | Продолжить по `flow_id`: `awaiting_ozon_card` / `order_placed` / новый `review` |
| `ozon_topup` | Проверить необходимость пополнения: `bank_choice_required` + `suggested_amount` или `funding_request_review` + `confirmation_token` |
| `ozon_topup_confirm` | Подтвердить пополнение/оплату по `confirmation_token` и `confirmed: true`; открывает банковское подтверждение |
| `ozon_order_confirm` | Подтвердить оплату заказа по токену; при нехватке средств `topup_required`, PIN вводит пользователь |
| `ozon_card` | Карточка товара: цена/цена с Ozon Картой, старая цена, наличие, рейтинг, продавец, характеристики, фото |
| `ozon_reviews` | Рейтинг, распределение звёзд, отзывы с пагинацией |
| `ozon_cart` | Корзина аккаунта (требуется вход в Ozon; только чтение) |
| `ozon_favorites` | Избранное аккаунта (требуется вход в Ozon; только чтение) |
| `ozon_orders` | Полная история заказов: обходит все годовые фильтры «Завершённые» (2019…2026+), пагинация `limit`/`offset`/`page`, поиск по всей истории `query` (номер, дата/месяц, год, статус, доставка, сумма, текст), `year`, `count_only`, кэш 120 с; для первого заказа — состав/итоги/оплата (требуется вход; только чтение) |
| `ozon_session_status` | Статус входа, cookie (только имена), direct/antibot-состояние и WebKit-страницы |

## Архитектура: плагин и generic plugin host

Вся Ozon-логика находится в плагине; в Swift нет Ozon-констант, URL,
заголовков, парсинга или антибот-кода.

```
Ozon MCP plugin (NodeMobile worker, ozon-mcp)
  server.mjs        MCP-протокол, инструменты, парсинг, direct-клиент, cooldown
  parse.mjs         парсеры widgetStates (поиск/карточка/отзывы)
  account_dom.js    DOM-экстрактор корзины/избранного (из форка ru-marketplace-mcp)
  antibot/          локальный ABT JS-challenge солвер (см. ниже)
  plugin.json       манифест: webSession capability (origin, cookie domain, login URL, UA)

        │ Node fetch (прямой HTTPS) + cookie sync          │ HTTP loopback 127.0.0.1
        ▼                                                   ▼ (X-Bridge-Token)
  https://www.ozon.ru                                 PluginBridgeServer (Swift)
                                                        ├─ /cookies GET/POST    cookie store
                                                        ├─ /fetch /action       in-page WKWebView fetch
                                                        ├─ /navigate /eval      DOM-экстракторы
                                                        └─ /status /reload
                                                               │
                                                        WebSessionService (скрытая WKWebView,
                                                        WKWebsiteDataStore.default())
                                                               ▲
                                                        WebSessionLoginView (видимая WKWebView,
                                                        вход/капча в Settings → «Открыть Ozon»)
```

- **Generic plugin host** в Swift (`PluginManifest`, `PluginBridgeServer`,
  `WebSessionService`, `WebSessionLoginView`) умеет только предоставлять
  web-сессию плагину по манифесту. Capabilities принимаются только из
  бандла (`Bundle/Plugins/<id>/plugin.json`); копия плагина в `Documents/MCP`
  не может сама выдать себе доступ к cookie store. Токен моста подставляется
  только доверенному плагину с `webSession` capability.
- **Вход и капча** проходятся вручную один раз в видимом окне
  **Settings → «Открыть Ozon»** (`WebSessionLoginView`, тот же
  `WKWebsiteDataStore.default()`, что и у скрытого сервиса). Пароль и OTP
  приложение не хранит; сессия сохраняется между запусками.
- **Cookie** не выводятся в ответах инструментов и не пишутся в логи. Плагин
  получает их значения только через loopback `/cookies` с токеном, чтобы
  отправить собственный прямой запрос; `Set-Cookie` возвращаются в `/cookies`
  и сохраняются в WebKit cookie store.
- **Fallback**: если прямой путь недоступен/заблокирован/в cooldown, плагин
  вызывает `/fetch` — `fetch` composer-api внутри загруженной страницы
  WKWebView (`tier_used: webkit`). Успешный прямой ответ помечается
  `tier_used: direct`.

## Direct-клиент и антибот (`abt_data` + fingerprint)

- Прямые запросы (`GET /api/composer-api.bx/page/json/v2?url=...`) делает
  Node `fetch` с заголовками web-клиента (`x-o3-app-name: dweb_client`,
  `sec-ch-ua`, `sec-fetch-*`, referer) и UA профиля fingerprint
  (Edge 151 / Windows). Cookie подбираются под URL (host/path/secure/expiry).
- `307 __rr`-редиректы обрабатываются вручную (до 3 шагов): `Set-Cookie`
  каждого шага сохраняется в cookie store и подставляется в следующий запрос.
  Разрешены только хосты `*.ozon.ru` (в DEBUG loopback mock — только его
  origin).
- **Rate limit:** не чаще одного логического direct-запроса раз в 2.5 с.
- **ABT JS-challenge (`antibot/`):**
  1. `page.mjs` находит `id="challenge"`, достаёт VM-байткод из inline-скрипта
     или внешнего CDN `abt-challenge/script_*.js` (разрешены только https
     `*.ozone.ru`/`*.ozon.ru`; в DEBUG mock — loopback), читает шаблон
     `browser_2` (`ChromiumEdge************312`) и 5 позиций stack-frame;
  2. `pow.mjs` решает PoW: минимальное `n`, при котором `md5(pzs + n)` имеет
     `pz` ведущих нулевых бит; `browser_2` = имя + 3 байта
     `crc32(user_agent + version)`;
  3. `dynamic.mjs` собирает 28 таймингов (включая реальное время PoW),
     согласованный navigation timeline, rtt/downlink/effectiveType, память;
  4. `fingerprint.mjs` + `fp_base.json` (реальный захват Edge 151 / Windows)
     собирают 32-ключевой объект fp в фиксированном порядке;
  5. `crypto.mjs`: XOR JSON с токеном → OpenSSL KDF (MD5) → AES-256-CBC
     (PKCS#7, `Salted__`) → вставка 4-символьного маркера в середину base64;
  6. `solver.mjs` отдаёт payload `{token, fp, info:"{\"cookie_enabled\":\"true\"}",
     error:"", timings}`; `server.mjs` отправляет `POST /abt/result`, сохраняет
     полученные cookie (`abt_data` и др.) через `/cookies` и один раз повторяет
     исходный запрос.
- **Cooldown / circuit breaker:** `403/429`, `incidentId`, `challengeURL`,
  `captchaURL`, `blockURL`, `captcha-input`, ошибка/неудача солвера →
  `cooldown(timeoutSec или 180 с, max 900 с)`. На время cooldown direct
  пропускается, все запросы идут через WebKit.
- **Наблюдаемость:** `ozon_session_status` возвращает `direct_state`
  (`ready`/`cooldown(Ns,reason)`/`disabled`), `direct_last_status/reason` и
  `antibot: { solver, profile, last_solve, stats }`. В `last_solve` нет
  token/fp — только `ok`, `status`, `total_ms`, `pow_ms`, `browser_2`,
  `external_script`, `error`.
- **Осознанные ограничения (2026-12-20):**
  - слайдер-капча (`captchaURL`/`captcha-input`) автоматически не решается:
    нужен ручной проход в окне «Открыть Ozon», затем повторить запрос;
  - живой challenge `v50_5` (наблюдался 2026-12-18/20) имеет другой формат:
    версия `50_5`, токен без `pz`, внешний `script_v50_5.js`. Эталонный
    офлайн-солвер такие страницы помечает `unsupported_challenge_format` →
    cooldown + WebKit-fallback. Для `v50_5` нужна отдельная адаптация под
    новый VM/fingerprint;
  - случайный `abt_data`, подделка `x-o3-fp` и авто-обход капчи не делаются.
    `x-o3-fp`/`MOBILE-GAID` остаются только в исследовательских заметках
    private app docs (`ozon-native-api.md`).

## Debug-хуки

Сборка DEBUG:

- `POCKETDEEP_PLUGIN_BASE=http://127.0.0.1:PORT` — loopback mock-сайт вместо
  `https://www.ozon.ru` (передаётся плагину как `PLUGIN_WEB_ORIGIN`; прямой и
  WebKit-пути идут на mock). Безопасно только для loopback.
- `POCKETDEEP_PLUGIN_PROXY=127.0.0.1:PORT` — HTTP CONNECT proxy для WebKit
  (`WKWebsiteDataStore.proxyConfigurations`).
- `POCKETDEEP_PLUGIN_MOBILE=1` — мобильный UA/вьюпорт WKWebView.
- `POCKETDEEP_PLUGIN_LOGIN_URL` — стартовый URL окна входа (по умолчанию из
  `plugin.json`).
- `POCKETDEEP_PLUGIN_CLEAR_SESSION=1` — при старте удалить cookie из
  `WKWebsiteDataStore.default()` (для чистых интеграционных тестов).
- `POCKETDEEP_OPEN_WEBSESSION=1` — сразу открыть Settings.
- `Documents/mcp-debug-calls.json` (`[{"tool":"ozon_search","arguments":{...}}]`)
  → при старте выполняет инструменты через реальный MCP superviser и пишет
  `Documents/mcp-debug-results.json`.
- Env переменные сервера (поле env в конфиге MCP): `PLUGIN_DIRECT=0` —
  отключить прямой путь; `PLUGIN_DIRECT_MIN_GAP_MS` — переопределить интервал
  (для тестов).

## Результаты проверки

### Симулятор iPhone 17 Pro (iOS 26.5), NodeMobile 24.20.0

- Плагин загружается из `Bundle/Plugins` → `Documents/MCP/ozon-mcp`; MCP
  `tools/list` возвращает 7 инструментов Ozon (+2 Demo MCP). `node:crypto`
  (MD5/AES-256-CBC) и внешний `fetch` работают в worker-потоке.
- **Юнит-дифф солвера (host Node):** парсинг challenge, `browser_2`/CRC32,
  PoW и итоговый `fp` совпали байт-в-байт с эталонной JS-реализацией на 6
  фиксированных кейсах (random key + KDF salt зафиксированы); реальный
  внешний `script_v50_5.js` успешно парсится (шаблон
  `ChromiumEdge************312` найден), но его токен без `pz` даёт
  `unsupported_challenge_format` — ожидаемо.
- **Mock-Ozon (loopback, реальная WKWebView + NodeMobile):**
  - `direct`: `ozon_search` → `tier_used=direct`, WebKit не запускался;
  - `307 __rr`-редирект: первый ответ 307, `Set-Cookie __Secure-ETC`
    сохранён, повтор с `__rr=1` → 200 (`tier_used=direct`);
  - `challenge` (inline JS): 403 HTML → солвер (PoW, fp 27 КБ) →
    `POST /abt/result` (token совпал, `fp` base64, 23 timing-поля) →
    `Set-Cookie abt_data=ok` → повтор 200 → `tier_used=direct`,
    `challenges_solved=1`, `last_solve.ok=true`;
  - `challengeext` (внешний скрипт): солвер скачал `script_mock.js`,
    `external_script=true`, `/abt/result` 200, повтор 200 → `tier_used=direct`;
  - `challengefail` (`/abt/result` 500): cooldown(challenge_failed) → WebKit
    fallback (`tier_used=webkit`), следующий запрос в cooldown тоже через
    WebKit;
  - `captcha` (403 JSON `captchaURL`, `timeoutSec=60`): cooldown(59s,
    captchaURL) → WebKit fallback 200 → `tier_used=webkit`;
  - `block` (403 JSON `blockURL`, `timeoutSec=120`): cooldown(119s, blockURL)
    → WebKit fallback → `tier_used=webkit`;
  - rate limit: два direct-запроса подряд — интервал по событиям mock 2505 мс.
- **Живой Ozon (2026-12-20, один пробный запрос с хоста):** на текущем
  выходном IP `www.ozon.ru/api/composer-api.bx/...` отдал `307 __rr` →
  `403 application/json` с `incidentId`, `captchaURL` (слайдер) и
  `set-cookie: abt_data=...` прямо в 403-ответе. Т.е. `abt_data` сервер выдаёт,
  но он не даёт доступа без прохождения капчи; живой JS-challenge на этом IP не
  выдаётся. Повторные live-пробы не выполнялись (риск временной блокировки).


### Live-проверка после отключения VPN (2026-12-21)

- `ozon_session_status` теперь сразу видит сохранённые cookie (`currentSessionCookies`
  инициализирует WKWebView и перечитывает store) — до первой загрузки страницы
  больше не бывает ложного `logged_in=false`.
- `ozon_card` (SKU и URL, `tier=direct`): одинаковые title, `price=1643`,
  `card_price=1478`, `price_original=4950`, продавец, 5 характеристик, фото.
- `ozon_reviews` (`sort=worst`, `tier=direct`): `score_asc`, 5 отзывов со
  score=1, авторов нет; 3/5 отзывов своего SKU, остальные — пул вариантов,
  помечены warning и `item_id`.
- `ozon_favorites`: стр. 1 — 5 товаров, `has_more=true`; стр. 2 — 5 других
  товаров с корректными названиями (исправлены пагинация и выбор title вместо
  бейджа «Вау-цены»).
- `ozon_cart`: `expected_count=collected_count=1`, `partial=false`,
  `truncated=false`, `has_more=false`.
- `ozon_orders`: 3 последних заказа + детали свежего (1 товар, итоги, оплата).
- Общий интервал 2.5 с теперь применяется и к WebKit-fallback/навигации —
  последовательные вызовы не провоцируют капчу.
- Полная карта 100 кейсов из `Ozon-MCP-Test-Cases.md`: the private test report
  (PASS 8, PARTIAL 11, BLOCKED 7, FAIL 74 — основной FAIL из-за отсутствия
  14 инструментов/подсистем эталонного 20-инструментного MCP).


## Расширение 2026-12-21: 8 из 14 недостающих инструментов

Добавлены и проверены: `ozon_search_pages`, `ozon_smart_search`,
`ozon_search_status`, `ozon_search_results`, `ozon_search_cancel`,
`ozon_cart_add`, `ozon_cart_remove`, `ozon_order_status` (всего 15 инструментов).

- `ozon_search_pages`: live — 2 страницы по 5 товаров, 10 уникальных SKU,
  `sum(pages[].added) == count`; валидация `page=9, pages=3` отклоняется.
- `ozon_smart_search`: live/мок — фильтры по словам/цене/рейтингу/отзывам,
  сортировка `price_asc`, объём (`parseVolumeMl`: мл/л/0,4 л/3 шт по 400 мл,
  смешанные наборы исключаются); фоновые задания `standard/deep` проверены на
  мок-мосте (прогресс, статус, результаты, отмена, TTL/лимит 8 заданий).
  Ограничение: фильтры `delivery_on`/`delivery_method` пока не проверяются по
  карточке — возвращается warning `delivery_filter_unverified`.
- `ozon_order_status`: live — заказ по номеру, дата/статус/товары/итоги.
- `ozon_cart_add`/`ozon_cart_remove`: реализованы поверх DOM-действий
  `account_dom.js` (`add`, `choose_cart_address`, `set_quantity`, `remove`,
  `confirm_remove`) с проверкой результата в корзине и защитой от
  неопределённого исхода (`unverified`, `retryable: false`). **На живом
  аккаунте не запускались** (не меняем корзину без явного согласия).
- Оформление/оплата (2026-12-21): реализованы все 6 инструментов
  (`ozon_checkout*`, `ozon_topup*`, `ozon_order_confirm`, всего 21 инструмент).
  Сценарий проверен live на покупке «Яндекс Плюс подписка на 1 месяц» за 1 ₽:
  корзина → `/gocheckout` → «Оплатить онлайн» → `finance.ozon.ru` запрос
  код-пароля Ozon Банка (PIN ввёл пользователь в видимом окне) → заказ
  `<номер заказа>` оплачен. Инструменты используют `review_id` и
  `confirmation_token`, при изменении условий возвращают `checkout_changed`/
  `order_terms_changed`, PIN банка никогда не вводят автоматически; выбор
  способа оплаты и пополнение требуют подтверждения пользователя.


### Проверка checkout-инструментов и выбора доставки (2026-12-21)

- Повторная покупка «Яндекс Плюс подписка на 1 месяц» за 1 ₽ через MCP
  (`ozon_cart_add` → `ozon_checkout` → `ozon_order_confirm`) **невозможна**:
  после первой покупки товар помечен «Закончился» / «Недоступны для заказа»
  (лимит промо-позиции на аккаунт). `ozon_cart_add` корректно вернул
  `unverified`, `ozon_checkout` — `unavailable`; недоступная позиция удалена из
  корзины.
- На физическом товаре (USB-адаптер 184 ₽, без оплаты) проверено:
  `ozon_checkout` возвращает `options` с видами `payment` (маски карт, «Новой
  картой», «Расчётный счёт»), `delivery` («Самовывоз», «По клику»,
  «Курьером»), `address_change` («Изменить»), `date` («Доставим 8 – 19
  января»); `ozon_checkout_choose` открывает модалку выбора адреса/ПВЗ,
  выбирает адрес и возвращает новый `review_id`; `ozon_checkout_choose` с
  `search_text` заполняет поиск в модалке. Выбор пункта выдачи/даты зависит от
  метода доставки и DOM Ozon; для цифровых товаров (Яндекс Плюс) блока доставки
  нет. Товар после проверки удалён из корзины, оплата не проводилась.


## Полная история заказов и поиск по архиву (2026-12-24)

Проблема: `ozon_orders` ограничивал `limit` десятью заказами и читал только
первую видимую порцию вкладки «Завершённые», поэтому ИИ отвечал по последним
10 заказам и не видел старую покупку.

Что изменено:
- `orders_list_dom.js` открывает вкладку «Завершённые» (`selectedTab=archive`)
  и проходит **все** годовые фильтры-чипы (в живом аккаунте: 2026, 2025, 2024,
  2022, 2021, 2020, 2019). Внутри года Ozon показывает полный список года;
  карточки собираются по всем годам, дедуплицируются по ключу
  `номер+год+дата+статус+цены` (один номер заказа может иметь несколько
  доставок/карточек), сортируются по дате.
- В живом аккаунте собрано **102 карточки** (93 с номером, 9 групповых карточек
  без номера), **86 уникальных номеров заказов**; проверены запросы по годам
  (2019 — 5, 2024 — 13, 2026 — 37 карточек) и поиск по цене/году.
- `server.mjs`: `ozon_orders` поддерживает `limit` 1..100, `offset` или
  `page`, `next_offset`, `year`, `query`/`product_query`, `count_only`,
  `refresh`, `include_items`/`include_details`. Полный скан кэшируется в
  памяти процесса Node на 120 с (на диск не пишется); `refresh=true` —
  пересканировать.
- `query` нормализует регистр, `ё`, пробелы и падежи русских месяцев
  («декабрь» = «декабря»), ищет по номеру, дате, году, статусу, доставке,
  суммам и тексту карточки. При `offset=0` дополнительно открывается
  `ozon_order_status`-подобные детали первого найденного заказа с номером
  (товары, итоги, оплата).
- Ограничение: в карточках списка Ozon не отображает названия товаров (только
  превью-изображения, дату, статус, доставку и цены). Поиск по названию товара
  в `query` матчит только текст карточки; для состава конкретного заказа
  используйте `ozon_order_status` по номеру. 9 групповых карточек без номера
  возвращаются с `grouped: true`, `order_number: null` (номер Ozon в DOM не
  отдаёт).
- В живом окне проверено: `ozon_orders` за один вызов проходит 7 лет и
  возвращает карточки от 2026 до 2019 года; повторные вызовы берут кэш.
