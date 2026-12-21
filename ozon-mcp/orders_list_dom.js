// Read-only order list extractor for the owner's Ozon session.
async (args) => {
    const origin = 'https://www.ozon.ru';
    if (location.origin !== origin) return {status: 'unavailable'};
    const clean = (v) => String(v ?? '').replace(/\s+/gu, ' ').trim();
    const priceRx = /^\d[\d\s\u00a0]*₽$/u;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    if (!document.querySelector('[data-widget="orderList"]')) {
        // Profile navigation can still be rendered while the list is loading;
        // treat a missing list as unavailable rather than an empty archive.
        await sleep(1200);
        if (!document.querySelector('[data-widget="orderList"]')) return {status: 'unavailable'};
    }

    const collect = () => {
        const root = document.querySelector('[data-widget="orderList"]');
        if (!root) return [];
        const cards = [...root.children].filter((el) => el.querySelector('a[href*="/my/orderdetails/"]'));
        const out = [];
        for (const card of cards) {
            const link = card.querySelector('a[href*="/my/orderdetails/"]');
            const href = link?.getAttribute('href') || '';
            const match = /[?&]orderNumber=([^&]+)/.exec(href);
            if (!match) continue;
            const orderNumber = decodeURIComponent(match[1]);
            const lines = (card.innerText || '').split(/\r?\n/u).map(clean).filter(Boolean);
            const firstLine = lines[0] || '';
            const total = [...lines].reverse().find((line) => priceRx.test(line)) || null;
            const delivery = lines.find((line) => /^(?:Доставка|Курьер|Пункт|Самовывоз|Отправили|Ожидается)/iu.test(line)) || null;
            out.push({
                order_number: orderNumber,
                status_line: firstLine,
                status: firstLine.split(/\s+/u)[0] || null,
                delivery,
                total,
                url: origin + href,
            });
        }
        return out;
    };

    const actual = collect();
    let clicked = false;
    try {
        const tabs = [...document.querySelectorAll('[data-widget="tabsSelector"] *, [role="tab"], button, a')]
            .filter((el) => clean(el.innerText) === 'Завершённые');
        if (tabs.length) {
            tabs[0].click();
            clicked = true;
            await sleep(2500);
        }
    } catch {
        // tab switch is best-effort; actual orders are still returned below
    }
    const completed = clicked ? collect() : [];
    const seen = new Set();
    const orders = [];
    for (const order of [...actual, ...completed]) {
        if (seen.has(order.order_number)) continue;
        seen.add(order.order_number);
        orders.push(order);
        if (orders.length >= (args.limit || 3)) break;
    }
    return {status: 'ok', orders, actual_count: actual.length, completed_count: completed.length, clicked_completed: clicked};
}
