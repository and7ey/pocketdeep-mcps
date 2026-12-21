// Read-only order details extractor for the owner's Ozon session.
async (args) => {
    const origin = 'https://www.ozon.ru';
    if (location.origin !== origin) return {status: 'unavailable'};
    if (!/^\/my\/orderdetails\/?$/u.test(location.pathname)) return {status: 'unavailable'};
    const clean = (v) => String(v ?? '').replace(/\s+/gu, ' ').trim();
    const visible = (e) => !!e?.getClientRects().length;
    const priceRx = /^\d[\d\s\u00a0]*₽$/u;
    const labelRx = /^(?:оценить|оставить|связаться|написать|похожие товары|вернуть|вопросы|чеки)/iu;

    const params = new URLSearchParams(location.search);
    let orderNumber = params.get('orderNumber');
    const totalsEl = document.querySelector('[data-widget="orderDoneTotal"]');
    const totalsText = clean(totalsEl?.innerText);
    if (!orderNumber) {
        const m = /№\s*([\w-]+)/u.exec(totalsText);
        if (m) orderNumber = m[1];
    }
    const titleEl = document.querySelector('[data-widget="titleWithTimer"]');
    const titleText = clean(titleEl?.innerText);
    const orderDate = titleText.replace(/^Заказ\s+от\s+/iu, '') || null;

    const items = [];
    const seenTitles = new Set();
    let orderStatus = null;
    for (const sw of document.querySelectorAll('[data-widget="shipmentWidget"]')) {
        const leaves = [...sw.querySelectorAll('*')]
            .filter((e) => e.children.length === 0 && visible(e) && !e.closest('button,[role="button"],a[href]'))
            .map((e) => ({el: e, text: clean(e.innerText)}))
            .filter((x) => x.text);
        if (!orderStatus) {
            const st = leaves.find((x) => x.text.length < 30 && !priceRx.test(x.text) && !labelRx.test(x.text));
            if (st) orderStatus = st.text;
        }
        const titleCands = leaves.filter((x) =>
            x.text.length >= 25 && !priceRx.test(x.text) && !labelRx.test(x.text));
        for (const tc of titleCands) {
            if (seenTitles.has(tc.text)) continue;
            let box = tc.el;
            while (box.parentElement && box.parentElement !== sw) {
                const cand = box.parentElement;
                const texts = [...cand.querySelectorAll('*')]
                    .filter((e) => e.children.length === 0 && visible(e))
                    .map((e) => clean(e.innerText)).filter(Boolean);
                const long = texts.filter((t) => t.length >= 25 && !priceRx.test(t));
                if (long.length > 1) break;
                box = cand;
                if (texts.some((t) => priceRx.test(t))) break;
            }
            const texts = [...box.querySelectorAll('*')]
                .filter((e) => e.children.length === 0 && visible(e))
                .map((e) => clean(e.innerText)).filter(Boolean);
            const priceIdx = texts.findIndex((t) => priceRx.test(t));
            const titleIdx = texts.findIndex((t) => t === tc.text);
            const price = priceIdx >= 0 ? texts[priceIdx] : null;
            const variant = titleIdx >= 0
                ? (texts.slice(titleIdx + 1).find((t) => !labelRx.test(t)) || null)
                : null;
            items.push({title: tc.text, price, variant});
            seenTitles.add(tc.text);
        }
    }

    const totals = {};
    if (totalsText) {
        const money = '(\\d{1,3}(?:[\\s\\u00a0]\\d{3})*(?:[.,]\\d{2})?\\s*₽)';
        const goods = new RegExp('Товары\\s+' + money, 'u').exec(totalsText);
        if (goods) totals.items_total = clean(goods[1]);
        const discount = new RegExp('Скидки и доставка\\s+([–\\-−]?' + money + ')', 'u').exec(totalsText);
        if (discount) totals.discount = clean(discount[1]);
        const paid = new RegExp('Оплачено\\s+(.*?)\\s*' + money + '\\s*$', 'u').exec(totalsText);
        if (paid) {
            totals.payment_method = clean(paid[1]) || null;
            totals.paid = clean(paid[2]);
        }
    }

    if (!orderNumber && !items.length && !totalsText) return {status: 'unavailable'};
    return {
        status: 'ok',
        order_number: orderNumber,
        order_date: orderDate,
        order_status: orderStatus,
        items,
        totals,
        totals_text: totalsText || null,
    };
}
