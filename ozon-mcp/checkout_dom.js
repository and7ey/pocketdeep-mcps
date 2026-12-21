// Read-only checkout snapshot / payment-confirm state extractor.
async (args) => {
    const clean = (v) => String(v ?? '').replace(/\s+/gu, ' ').trim();
    const visible = (e) => !!e?.getClientRects().length;
    const url = location.href;
    const text = clean(document.body?.innerText || '');
    if (location.hostname === 'finance.ozon.ru' || /\/apps\/payments\/payment-confirm/iu.test(location.pathname)) {
        const pin = /код-пароль/iu.test(text);
        return {status: 'awaiting_ozon_card', url, text: text.slice(0, 400), pin_required: pin};
    }
    if (/Спасибо за заказ/iu.test(text)) {
        return {status: 'order_placed', url, text: text.slice(0, 400)};
    }
    if (!/^\/gocheckout\/?$/u.test(location.pathname)) {
        return {status: 'unavailable', url, path: location.pathname};
    }
    const buttons = [...document.querySelectorAll('button,[role="button"]')]
        .filter(visible)
        .map((e) => ({text: clean(e.innerText), disabled: Boolean(e.disabled)}))
        .filter((b) => b.text);
    const payButtons = buttons.filter((b) => /^(?:Оплатить онлайн|Пополнить и оплатить|Оформить заказ|Заказать)$/iu.test(b.text));
    const totalMatch = /Итого\s+([\d\s\u00a0]+₽)/u.exec(text);
    const total = totalMatch ? clean(totalMatch[1]) : null;
    const shortMatch = /Не хватает\s+([\d\s\u00a0]+₽)/u.exec(text);
    const shortfall = shortMatch ? clean(shortMatch[1]) : null;
    const paymentRoot = document.querySelector('[data-widget="paymentInfoV2"]');
    const paymentText = clean(paymentRoot?.innerText || '').slice(0, 700);

    const options = [];
    const seen = new Set();
    const addOption = (kind, label, extra = {}) => {
        const cleanLabel = clean(label).slice(0, 140);
        if (!cleanLabel) return;
        const key = kind + '|' + cleanLabel;
        if (seen.has(key)) return;
        seen.add(key);
        options.push({id: `opt-${options.length + 1}`, kind, label: cleanLabel, ...extra});
    };
    if (paymentRoot) {
        for (const el of paymentRoot.querySelectorAll('button,[role="button"],label,[role="radio"],[role="option"],span,div')) {
            if (!visible(el)) continue;
            if (el.children.length > 0 && el.tagName !== 'BUTTON' && el.getAttribute('role') !== 'button') continue;
            const label = clean(el.getAttribute('aria-label') || el.innerText).slice(0, 100);
            if (!label) continue;
            const isCard = /^\*\*\s*\d{4}$/u.test(label);
            const isMethod = /^(?:Новой картой|Расчётный счёт|Оплатить после получения|СБП|Банковской картой|Ozon Картой|Другой картой)/iu.test(label);
            if (isCard || isMethod) addOption('payment', label);
        }
    }
    const inPayment = (el) => paymentRoot && paymentRoot.contains(el);
    const clickable = [...document.querySelectorAll('button,[role="button"],[role="radio"],[role="option"],label,a,span,div')]
        .filter((el) => visible(el) && !inPayment(el) &&
            !el.closest('[data-widget="header"],[data-widget="footer"],[data-widget="footerSimple"],[data-widget="catalogMenu"]') &&
            (el.children.length === 0 || /^(?:BUTTON|A|LABEL)$/u.test(el.tagName) || el.getAttribute('role')));
    const deliveryPatterns = [
        ['delivery', /^(?:Самовывоз|Курьером|По клику|Пункт выдачи|Почта|Постамат)$/iu],
        ['address_change', /^Изменить$/iu],
        ['date', /^(?:Доставим\s|Сегодня|Завтра|Послезавтра|\d{1,2}\s+(?:янв|фев|мар|апр|мая|июн|июл|авг|сен|окт|ноя|дек))/iu],
        ['time', /^\d{1,2}:\d{2}\s*[–\-−]\s*\d{1,2}:\d{2}/u],
    ];
    for (const el of clickable) {
        const label = clean(el.getAttribute('aria-label') || el.innerText);
        if (!label || label.length > 160) continue;
        for (const [kind, rx] of deliveryPatterns) {
            if (rx.test(label)) { addOption(kind, label); break; }
        }
    }
    // Address / option modal (opened by "Изменить" or delivery method).
    const modals = [...document.querySelectorAll('[role="dialog"],dialog[open],[aria-modal="true"],[data-widget*="modal" i],.vue-portal-target')]
        .filter((el) => visible(el) && clean(el.innerText).length > 10);
    let addressSearchAvailable = false;
    for (const modal of modals) {
        const modalText = clean(modal.innerText);
        if (!/адрес|пункт|доставк|пвз|выберите|получател/iu.test(modalText)) continue;
        if ([...modal.querySelectorAll('input[type="text"],input[type="search"],input:not([type])')].some(visible)) {
            addressSearchAvailable = true;
        }
        const modalClickable = [...modal.querySelectorAll('button,[role="button"],[role="radio"],label,header,[data-widget*="address" i],span,div')]
            .filter((el) => visible(el) && (el.children.length === 0 || /^(?:BUTTON|HEADER|LABEL)$/u.test(el.tagName) || el.getAttribute('role')));
        for (const el of modalClickable) {
            const label = clean(el.innerText || el.getAttribute('aria-label'));
            if (!label || label.length < 4 || label.length > 220) continue;
            if (/^(?:Отмена|Закрыть|Назад|Применить|Готово|Условия|Узнать условия)$/iu.test(label)) continue;
            const kind = /^(?:Сегодня|Завтра|Послезавтра|\d{1,2}\s+(?:янв|фев|мар|апр|мая|июн|июл|авг|сен|окт|ноя|дек)|\d{1,2}:\d{2})/iu.test(label) ? 'date' : 'address';
            addOption(kind, label);
        }
    }
    const hasTopupButton = buttons.some((b) => /^Пополнить и оплатить$/iu.test(b.text) && !b.disabled);
    const hasPayButton = buttons.some((b) => /^Оплатить онлайн$/iu.test(b.text) && !b.disabled);
    const numberFrom = (s) => (s ? Number(s.replace(/[^\d]/gu, '')) : null);
    return {
        status: 'ok',
        url,
        path: location.pathname,
        total,
        total_value: numberFrom(total),
        shortfall,
        shortfall_value: numberFrom(shortfall),
        buttons: payButtons,
        methods: options.filter((o) => o.kind === 'payment'),
        options,
        address_search_available: addressSearchAvailable,
        payment_text: paymentText,
        digital_goods: /ЦИФРОВЫЕ ТОВАРЫ/iu.test(text),
        has_topup_button: hasTopupButton,
        has_pay_button: hasPayButton,
        snippet: text.slice(0, 1000),
    };
}
