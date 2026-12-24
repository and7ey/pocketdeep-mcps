// Read-only order history extractor for the owner's Ozon session.
// Opens the "Завершённые" tab and walks every year filter chip so the full
// archive (not just the first visible page) is collected. Returns raw cards;
// filtering/pagination happens in server.mjs.
async (args) => {
    const origin = 'https://www.ozon.ru';
    if (location.origin !== origin) return {status: 'unavailable'};
    const clean = (v) => String(v ?? '').replace(/\s+/gu, ' ').trim();
    const priceRx = /^\d[\d\s\u00a0]*(?:[.,]\d{1,2})?\s*₽$/u;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const clickLikeUser = (el) => {
        if (!el) return false;
        const target = el;
        for (const type of ['mousedown', 'mouseup', 'click']) {
            target.dispatchEvent(new MouseEvent(type, {bubbles: true, cancelable: true, view: window}));
        }
        return true;
    };
    const waitFor = async (predicate, attempts, interval) => {
        for (let i = 0; i < attempts; i += 1) {
            if (predicate()) return true;
            await sleep(interval);
        }
        return predicate();
    };

    // Never report an empty order list for a login/challenge page.
    const path = location.pathname.replace(/\/+$/u, '');
    const bodyText = (document.body?.innerText || '').slice(0, 3000);
    const heads = [...document.querySelectorAll('h1, h2, [role="heading"]')].map((e) => clean(e.innerText)).filter(Boolean);
    if (heads.some((s) => /^(?:доступ ограничен|подтвердите, что вы (?:человек|не робот)|проверка безопасности)/iu.test(s)) ||
        /(?:подтвердите, что вы (?:человек|не робот)|вы прошли проверку, но доступ)/iu.test(bodyText.slice(0, 650))) {
        return {status: 'needs_human'};
    }
    if (/\/(?:login|auth)(?:\/|$)/iu.test(path) ||
        /(?:войдите (?:в (?:личный кабинет|аккаунт),? )?чтобы (?:посмотреть|увидеть|открыть) (?:избранное|ваши заказы|корзину)|введите номер телефона,? чтобы войти)/iu.test(bodyText)) {
        return {status: 'needs_login'};
    }
    const orderRoot = () => document.querySelector('[data-widget="orderList"]');
    if (!orderRoot()) {
        // Profile navigation can still be rendered while the list is loading;
        // treat a missing list as unavailable rather than an empty archive.
        await sleep(1200);
        if (!orderRoot()) return {status: 'unavailable'};
    }

    // Open the completed/archive tab. The default page is "Актуальные".
    if (!/[?&]selectedTab=archive/u.test(location.search)) {
        const tabCandidates = [...document.querySelectorAll('span, div, button, a, [role="tab"]')]
            .filter((el) => clean(el.innerText || el.textContent) === 'Завершённые' && el.getClientRects().length > 0)
            .sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length);
        const tab = tabCandidates[0];
        if (!tab) return {status: 'unavailable'};
        clickLikeUser(tab);
        await waitFor(() => /[?&]selectedTab=archive/u.test(location.search) || orderRoot()?.children.length > 0, 20, 500);
        await sleep(1800);
    }

    const currentYear = new Date().getFullYear();
    const monthMap = {
        январ: 1, феврал: 2, март: 3, апрел: 4, ма: 5, июн: 6,
        июл: 7, август: 8, сентябр: 9, октябр: 10, ноябр: 11, декабр: 12,
    };
    const monthValue = (word) => {
        const lower = clean(word).toLowerCase();
        for (const [stem, value] of Object.entries(monthMap)) {
            if (lower.startsWith(stem)) return value;
        }
        return null;
    };
    const parseDate = (text) => {
        const match = /(\d{1,2})\s+([а-яё]+)(?:\s+(\d{4}))?/iu.exec(text || '');
        if (!match) return {iso: null, ts: 0};
        const month = monthValue(match[2]);
        if (!month) return {iso: null, ts: 0};
        const day = Number(match[1]);
        const year = match[3] ? Number(match[3]) : currentYear;
        const ts = Date.UTC(year, month - 1, day);
        if (!Number.isFinite(ts)) return {iso: null, ts: 0};
        const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        return {iso, ts};
    };

    const collect = (year) => {
        const root = orderRoot();
        if (!root) return [];
        const cards = [];
        for (const card of root.children) {
            const link = [...card.querySelectorAll('a[href*="/my/orderdetails/"]')]
                .find((a) => /[?&]orderNumber=/u.test(a.getAttribute('href') || ''));
            const href = link?.getAttribute('href') || '';
            const orderMatch = /[?&]orderNumber=([^&]+)/u.exec(href);
            const orderNumber = orderMatch ? decodeURIComponent(orderMatch[1]) : null;
            const lines = (card.innerText || '').split(/\r?\n/u).map(clean).filter(Boolean);
            const deduped = [];
            for (const line of lines) {
                if (deduped[deduped.length - 1] !== line) deduped.push(line);
            }
            if (!deduped.length) continue;
            const statusLine = deduped.find((line) =>
                /^(?:Получено|Отменено|Доставлено|Ожидается|Отправлено|Готовится|В пути|Доставляется|Приостановлено|Возврат|Утеряно|Не доставлено)/iu.test(line)
            ) || deduped[0];
            const prices = deduped.filter((line) => priceRx.test(line));
            const delivery = deduped.find((line) =>
                line !== statusLine && !priceRx.test(line) &&
                /^(?:Доставка|Курьер|Пункт|Постамат|Самовывоз|Отправили|Ожидается|Курьер оставил|Курьер доставил|Не доставлен)/iu.test(line)
            ) || null;
            const status = statusLine ? statusLine.split(/\s+/u)[0] : null;
            const parsed = parseDate(statusLine);
            const key = `${orderNumber || 'group'}|${year}|${deduped.join('|')}`;
            cards.push({
                key,
                order_number: orderNumber,
                grouped: !orderNumber,
                status_line: statusLine,
                status,
                delivery,
                date_text: statusLine,
                date_iso: parsed.iso,
                date_ts: parsed.ts,
                order_year: year,
                prices,
                total: prices.length ? prices[prices.length - 1] : null,
                url: orderNumber ? origin + href : null,
                text: clean(card.innerText).slice(0, 500),
            });
        }
        return cards;
    };

    // Year filter chips (2026, 2025, ...). Each chip loads the complete archive
    // for that year, including orders older than the first visible page.
    const findYearLeaf = (year) => {
        const target = String(year);
        return [...document.querySelectorAll('span, div')]
            .filter((el) => el.children.length === 0 && clean(el.textContent) === target)
            .sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0] || null;
    };
    const discoverYears = () => {
        const years = new Set();
        for (const el of document.querySelectorAll('span, div')) {
            if (el.children.length > 1) continue;
            const text = clean(el.textContent);
            if (/^20\d\d$/u.test(text)) {
                const n = Number(text);
                if (n >= 2010 && n <= currentYear + 1) years.add(n);
            }
        }
        return [...years].sort((a, b) => b - a);
    };

    const availableYears = discoverYears();
    const requestedYear = Number.isFinite(Number(args?.year)) && Number(args.year) >= 2010 ? Number(args.year) : null;
    const yearsToScan = requestedYear ? (availableYears.includes(requestedYear) ? [requestedYear] : []) : availableYears;
    const all = new Map();
    let seq = 0;
    const merge = (items) => {
        for (const item of items) {
            if (!all.has(item.key)) {
                item._seq = seq++;
                all.set(item.key, item);
            }
        }
    };

    const yearsScanned = [];
    if (!yearsToScan.length) {
        // No year chips (layout change or a year with zero orders): fall back
        // to whatever archive cards are currently rendered.
        merge(collect(requestedYear || currentYear));
    } else {
        for (const year of yearsToScan) {
            const leaf = findYearLeaf(year);
            if (!leaf) continue;
            if (!new RegExp(`[?&]selectedYear=${year}(?:&|$)`, 'u').test(location.search)) {
                clickLikeUser(leaf);
                await waitFor(() => new RegExp(`[?&]selectedYear=${year}(?:&|$)`, 'u').test(location.search), 20, 500);
                await sleep(2000);
            } else {
                await sleep(600);
            }
            // Wait until the list reflects this year when possible.
            await waitFor(() => {
                const text = clean(orderRoot()?.innerText || '');
                return text.length > 0;
            }, 6, 300);
            merge(collect(year));
            yearsScanned.push(year);
        }
    }

    const items = [...all.values()].sort((a, b) => {
        const byDate = (b.date_ts || 0) - (a.date_ts || 0);
        if (byDate !== 0) return byDate;
        return (a._seq || 0) - (b._seq || 0);
    }).map(({_seq, ...rest}) => rest);

    return {
        status: 'ok',
        url: location.href,
        years_available: availableYears,
        years_scanned: yearsScanned,
        total_collected: items.length,
        orders: items,
    };
}
