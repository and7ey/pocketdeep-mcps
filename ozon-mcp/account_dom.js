// Executed only in the owner's Ozon tab. All reads and actions use rendered controls.
async (args) => {
    const origin = 'https://www.ozon.ru';
    const unavailable = {status: 'unavailable'};
    if (location.origin !== origin) return unavailable;
    if (args.action === 'add' || args.action === 'remove') {
        // Server-rendered buttons are visible before Ozon attaches the cart's click handlers.
        const until = performance.now() + 6500;
        while (document.readyState !== 'complete' && performance.now() < until) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (document.readyState !== 'complete') return unavailable;
        const loaded = performance.getEntriesByType('navigation')[0]?.domComplete || 0;
        const settle = loaded ? Math.max(0, 1400 - (performance.now() - loaded)) : 1400;
        if (settle) await new Promise(resolve => setTimeout(resolve, settle));
    }
    const path = location.pathname.replace(/\/+$/, '');
    const clean = (v) => String(v ?? '').replace(/\s+/gu, ' ').trim();
    const text = (e) => clean(e?.innerText);
    const label = (e) => clean(e.getAttribute('aria-label') || e.innerText || e.title);
    const visible = (e) => !!e?.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
    const all = (el, sel) => [...el.querySelectorAll(sel)].filter(visible);
    const lines = (el) => (el?.innerText || '').split(/\r?\n/u).map(clean).filter(Boolean);
    const url = (el) => {
        try {
            const u = new URL(el.getAttribute('href'), location.href);
            return u.origin === origin ? u : null;
        } catch { return null; }
    };
    const skuFromPath = (p) => /^\/product\/(?:[^/]*-)?([1-9]\d{0,16})\/?$/iu.exec(p)?.[1];
    const product = (el) => skuFromPath(url(el)?.pathname || '');
    const controls = 'button, [role="button"], a[href], [aria-label], [title]';
    const disabled = (el) => el.closest('[disabled], [aria-disabled="true"], [inert]') !== null;
    const boundedText = (root, chars) => {
        if (!root) return '';
        const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let output = '', node, visited = 0;
        while (output.length < chars && visited++ < 160 && (node = walk.nextNode())) {
            if (node.parentElement && !node.parentElement.closest('script,style,noscript,[hidden],[aria-hidden="true"]'))
                output += ' ' + node.nodeValue.trim().slice(0, chars - output.length);
        }
        return clean(output);
    };
    const cartState = args.action === 'cart_state';
    const scopedRead = cartState || ['set_quantity','resolve_line'].includes(args.action) || Number.isInteger(args.limit) && (args.action === 'cart' || args.action === 'favorites');
    const inSuggested = (el) => {
        for (let p = el; p; p = p.parentElement) {
            const widget = p.getAttribute('data-widget') || '';
            if (/(?:recommend|similar|shelf|carousel|searchresult)/iu.test(widget)) return true;
            if (/^(?:paginator|island)$/iu.test(widget) &&
                /^(?:подобрали|рекомендуем|может понравиться|вам (?:также )?понравится|похожие товары|недавно смотрели)/iu.test(boundedText(p, 125))) return true;
        }
        return false;
    };
    const buttons = (box, pattern) => {
        const hits = all(box, controls).filter(el => !disabled(el) && pattern.test(label(el)));
        // A nested label can repeat the accessible name of the same button.
        return hits.filter(el => !hits.some(outer => outer !== el && outer.contains(el)));
    };
    const head = all(document, 'h1, h2, [role="heading"]').map(text);
    const body = scopedRead ? [boundedText(document.body, 1200),
        ...all(document,'[role="dialog"],[data-widget*="auth" i],[data-widget*="login" i],[data-widget*="captcha" i]').map(el=>boundedText(el,350))].join(' ')
        : document.body?.innerText || '';
    if (head.some(s => /^(?:доступ ограничен|подтвердите, что вы (?:человек|не робот)|проверка безопасности)/iu.test(s)) ||
        /(?:подтвердите, что вы (?:человек|не робот)|вы прошли проверку, но доступ)/iu.test(body.slice(0, 650))) {
        return {status: 'needs_human'};
    }
    if (/\/(?:login|auth)(?:\/|$)/iu.test(path) ||
        /(?:войдите (?:в (?:личный кабинет|аккаунт),? )?чтобы (?:посмотреть|увидеть|открыть) (?:избранное|ваши заказы|корзину)|введите номер телефона,? чтобы войти)/iu.test(body)) {
        return {status: 'needs_login'};
    }
    const sku = args.sku;
    const main = document.querySelector('main, [role="main"], #layoutPage') || document.body;
    const isCart = path === '/cart';
    const isFavorite = /^\/my\/favorites(?:\/products)?$/u.test(path);
    const productLink = 'a[href*="/product/"]';
    const roots = (rx) => [...document.querySelectorAll('[data-widget]')].filter(el => rx.test(el.getAttribute('data-widget')) && visible(el) && !inSuggested(el));
    const productRoots = () => isCart
        ? roots(/(?:^cart(?:split|item|product|list|content|desktop|bucket)|^split(?:cart|item|container)|^cart$)/iu)
        : roots(/(?:favorite(?:s|product|item|list|tile)|^tileGridDesktop$|^tileGrid$)/iu);
    const sameSkuLinks = (el, id) => all(el, productLink).filter(a => product(a) === id && !inSuggested(a));
    const productRow = (anchor, root, id) => {
        let last = anchor;
        for (let p = anchor.parentElement; p && root.contains(p); p = p.parentElement) {
            const other = all(p, productLink).some(a => product(a) && product(a) !== id);
            if (other) break;
            // For single-item carts the whole cart also contains global selection and bulk actions.
            if (isCart && (p === root || /выбрать все|удалить выбранные/iu.test(text(p)))) break;
            last = p;
            const named = p.getAttribute('data-widget') || '';
            if (/^(?:cartItem(?:Desktop)?|tileCard|productTile)$/iu.test(named)) break;
        }
        return last;
    };
    const productRows = (limit = Infinity, seen = new Set(), skip = 0) => {
        const rows = new Map();
        // Inner nested product widgets offer a more precise bound on the add/remove controls.
        const boxes = productRoots().sort((a, b) => a.contains(b) ? 1 : b.contains(a) ? -1 : 0);
        for (const box of boxes) {
            for (const a of box.querySelectorAll(productLink)) {
                const id = product(a);
                if (!id || seen.has(id) || rows.has(id) || !visible(a) || inSuggested(a)) continue;
                const root = isCart && /^cartItem(?:Desktop)?$/iu.test(box.getAttribute('data-widget') || '')
                    ? box.parentElement : box;
                rows.set(id, rows.size < skip ? null : productRow(a, root, id));
                if (rows.size >= limit) return rows;
            }
        }
        return rows;
    };
    const thumbnail = img => {
        if (!img) return null;
        const source = img.closest('picture')?.querySelector('source[srcset]');
        const variants = [img.getAttribute('data-srcset'), img.getAttribute('srcset'), source?.getAttribute('srcset')]
            .filter(Boolean).flatMap(set => set.split(',').map(entry => {
                const [url, width] = entry.trim().split(/\s+/u);
                return {url, size:parseFloat(width) || Infinity};
            })).sort((a, b) => a.size - b.size).map(candidate => candidate.url);
        const declared = [...variants, img.getAttribute('data-src'), img.getAttribute('data-original'), img.getAttribute('src')].filter(Boolean);
        for (const src of declared.length ? declared : [img.currentSrc]) {
            if (!src) continue;
            try {
                const u = new URL(src, location.href);
                if (u.protocol === 'https:' && !u.username && !u.password &&
                    /(?:^|\.)ozone?\.ru$/iu.test(u.hostname) && !/\/ds_image_default_image_[^/]+$/iu.test(u.pathname)) return u.href;
            } catch {}
        }
        return null;
    };
    const scanNodes = new WeakMap();
    let nextNode = 0;
    const nodeId = el => {
        if (!scanNodes.has(el)) scanNodes.set(el, ++nextNode);
        return scanNodes.get(el);
    };
    const imageKey = img => {
        const src = thumbnail(img);
        return src ? new URL(src).pathname.split('/').pop() || null : null;
    };
    const cartLineRef = async (title,imagePath) => {
        const bytes = new TextEncoder().encode(JSON.stringify([title,imagePath]));
        const hash = await crypto.subtle.digest('SHA-256',bytes);
        return 'cart-'+Array.from(new Uint8Array(hash,0,12),b=>b.toString(16).padStart(2,'0')).join('');
    };
    const nativeCartRows = async (limit = Infinity, allowMissingImage = false) => {
        const grouped = new Map();
        if (!isCart || limit <= 0) return grouped;
        let count = 0;
        for (const root of roots(/^cartSplit$/iu)) {
            for (const marker of root.querySelectorAll('[quantity]')) {
                if (!visible(marker)) continue;
                let row = marker.parentElement;
                while (row && row !== root && !((row.querySelector('img') || allowMissingImage && row.querySelector('span.tsCompact500Medium, [data-testid="product-name"], [itemprop="name"]')) &&
                        row.querySelector('input[inputmode],input[type="number"]'))) row = row.parentElement;
                if (!row || row === root || all(row, '[quantity]').length !== 1) continue;
                if (all(row, productLink).some(a => product(a))) continue;
                const name = all(row, 'span.tsCompact500Medium, [data-testid="product-name"], [itemprop="name"]');
                const title = name.length === 1 && text(name[0]);
                const image = row.querySelector('img');
                if (!title || (!image && !allowMissingImage)) continue;
                // Match the row that the user actually saw, even on Ozon's layout without SKU links.
                const imagePath = imageKey(image);
                if (!imagePath) {
                    if (allowMissingImage) {
                        grouped.set(null, [...(grouped.get(null) || []), {row, title, imagePath:null}]);
                        if (++count >= limit) return grouped;
                    }
                    continue;
                }
                const ref = await cartLineRef(title,imagePath);
                const entries = grouped.get(ref) || [];
                entries.push({row, title, imagePath});
                grouped.set(ref, entries);
                if (++count >= limit) return grouped;
            }
        }
        return grouped;
    };
    const countSelector = 'input[type="number"],input[inputmode="numeric"],input[inputmode="decimal"],[role="spinbutton"],select';
    const positive = value => /^[1-9]\d{0,3}$/u.test(String(value ?? '')) ? Number(value) : null;
    const countFields = row => all(row,countSelector).filter(el => !el.closest('[hidden],[aria-hidden="true"],[inert]') &&
        (el.tagName!=='SELECT' || [...el.options].length && [...el.options].every(o=>positive(o.text) || !o.value)));
    const fieldCount = el => positive(el.tagName==='SELECT'? el.selectedOptions[0]?.text : el.value || el.getAttribute('aria-valuenow'));
    const quantity = row => {
        const fields=countFields(row);
        return fields.length===1 ? fieldCount(fields[0]) ?? undefined : undefined;
    };
    const productItem = (row, id) => {
        const productAnchors = sameSkuLinks(row, id);
        const names = productAnchors.flatMap(a => [text(a), clean(a.getAttribute('title')),
            ...all(a, 'img[alt]').map(i => clean(i.alt))]);
        const titled = all(row, '[itemprop="name"], [data-testid="product-name"], .tsBody500Medium, .tsCompact500Medium')
            .map(text);
        const validTitle = n => n && n.length > 3 && !/₽|^\d+$|^купить$/iu.test(n);
        const titledTitle = titled.find(validTitle);
        const anchorTitle = names.filter(validTitle).sort((a, b) => b.length - a.length)[0];
        const title = titledTitle || anchorTitle || [...names, ...titled].find(validTitle);
        const parts = lines(row);
        const prices = [...new Set(parts.flatMap(v => v.match(/\d[\d\s]*(?:[.,]\d{1,2})?\s*₽/gu) || [])
            .map(clean))].slice(0, 6);
        const image_url = thumbnail(productAnchors.map(a => a.querySelector('img')).find(Boolean) || row.querySelector('img'));
        return {image_url, ...(image_url ? {} : {image_status:'unavailable'}), sku: id, url: origin + '/product/' + id + '/', title: title?.slice(0, 260),
            displayed_prices: prices, quantity: quantity(row)};
    };
    const emptyState = (patterns) => {
        const candidates = all(main, 'h1, h2, h3, p, span, [role="heading"], [data-widget*="Empty" i]');
        return candidates.some(el => !inSuggested(el) && patterns.test(text(el)));
    };
    const readProducts = async (checkout = false) => {
        const scanning = args.action === 'cart' || args.action === 'checkout_cart_context';
        const bounded = scanning || !checkout && Number.isInteger(args.limit) && args.limit > 0;
        const limit = scanning ? 1001 : bounded ? Math.min(args.limit, 1001) : 200;
        const skip = bounded && !scanning ? Math.max(0, Math.min(args.skip || 0, 1000)) : 0;
        const seen = isFavorite && Array.isArray(args.seen) ? new Set(args.seen) : new Set();
        const rows = productRows(bounded ? limit + skip : Infinity, seen, skip);
        const native = await nativeCartRows(bounded ? limit - rows.size : Infinity, bounded);
        const items = [];
        for (const [id, el] of rows) {
            if (!el) continue; // page offset placeholder (favorites page > 1)
            if (cartState) { items.push({sku:id, quantity:quantity(el)}); continue; }
            const item = productItem(el, id);
            if (scanning) {
                item.selected = el.querySelector('input[type="checkbox"]')?.checked;
                item.scan_node = nodeId(el);
            }
            if (checkout) {
                item.image_key = imageKey(el.querySelector('img'));
                item.selected = el.querySelector('input[type="checkbox"]')?.checked;
            }
            items.push(item);
        }
        for (const [line_ref, entries] of native) {
            for (const {row, title, imagePath} of entries) {
                if (items.length < skip) { items.push({}); continue; }
                if (cartState) {
                    items.push({line_ref:entries.length === 1 ? line_ref : null, quantity:quantity(row)});
                    continue;
                }
                const item = productItem(row, '');
                const selected = row.querySelector('input[type="checkbox"]');
                items.push({...(scanning ? {scan_node:nodeId(row)} : {}), line_ref: line_ref && entries.length === 1 ? line_ref : undefined, title, selected: selected?.checked,
                    quantity: item.quantity, displayed_prices: item.displayed_prices, image_key: checkout ? imagePath : undefined,
                    image_url:item.image_url, image_status:item.image_status});
            }
        }
        if (items.length || seen.size) {
            const capped = bounded && items.length >= limit;
            const duplicateSku = (cartState || scanning) && ([...rows.values()].some(row=>row && countFields(row).length>1) ||
                productRoots().some(box=>[...box.querySelectorAll(productLink)].some(a=>{
                    const row=rows.get(product(a));
                    return row && !row.contains(a) && visible(a) && !inSuggested(a);
                })));
            const parsedRows = [...rows.values(), ...[...native.values()].flat().map(entry => entry.row)].filter(Boolean);
            const missing = isCart && !capped && !skip && roots(/^cartSplit$/iu).some(root =>
                all(root, '[quantity]').some(marker => !parsedRows.some(row => row.contains(marker))));
            return {status: 'ok', items: items.slice(0, limit), scope: 'rendered_items',
                truncated: capped || items.length > limit, partial: Boolean(missing || duplicateSku)};
        }
        const empty = isCart
            ? /^(?:(?:ваша )?корзина (?:пока |сейчас )?пуста|в (?:вашей )?корзине пока (?:нет товаров|ничего нет|пусто))[.!]?$/iu
            : /^(?:в избранном (?:пока )?(?:ничего нет|нет товаров|пусто)|(?:у вас )?пока нет избранных товаров|(?:здесь )?(?:пока )?нет избранных товаров|вы пока ничего не добавили в избранное)[.!]?$/iu;
        return emptyState(empty) ? {status: 'ok', items: [], scope: 'rendered_items', empty: true} : unavailable;
    };
    if (args.action === 'favorites_advance' && isFavorite) {
        const boxes = productRoots().filter(box => all(box, productLink).some(a => product(a) && !inSuggested(a)));
        const grid = boxes.at(-1);
        if (!grid) return {status: 'no_grid'};
        const region = grid.closest('[data-widget="paginator"]') || grid;
        const endText = /^(?:вы (?:уже )?посмотрели все (?:избранные )?товары|все избранные товары (?:показаны|загружены))[.!]?$/iu;
        if (all(region, 'p, span, [role="status"]').some(el => !inSuggested(el) && endText.test(text(el)))) {
            return {status: 'end'};
        }
        const more = buttons(region, /^(?:показать|загрузить)(?: товары)? ещё(?: товары)?$|^(?:показать|загрузить) еще$/iu)
            .filter(el => (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') && !inSuggested(el));
        const next = all(region, 'a[rel="next"][href]').filter(el => {
            const u = url(el);
            return u && u.pathname.replace(/\/+$/, '') === path && !inSuggested(el) &&
                /^[1-9]\d{0,3}$/u.test(u.searchParams.get('page') || '');
        });
        const controls = [...new Set([...more, ...next])];
        if (controls.length === 1 && args.allow_button) {
            controls[0].click();
            return {status: 'advanced', visible_next: true};
        }
        const anchor = all(grid, productLink).filter(a => product(a) && !inSuggested(a)).at(-1);
        if (anchor) anchor.scrollIntoView({block: 'end', behavior: 'instant'});
        return {status: 'scrolled', visible_next: controls.length > 0};
    }
    const singleRemovalDialogs = () => all(document, '[role="dialog"], dialog[open], [aria-modal="true"], [data-widget*="confirm" i], .vue-portal-target section')
            .filter(el => /удалить (?:этот )?товар(?: из корзины)?[?\s]|удаление товара|вы точно хотите удалить выбранный товар\?/iu.test(text(el)) &&
                !/удалить (?:все|выбранные)|очистить корзину/iu.test(text(el)));
    if (cartState && isCart) {
        const state = await readProducts();
        // During hydration a temporarily invisible row cannot prove removal.
        const zones = productRoots();
        const loading = document.readyState !== 'complete' || zones.some(zone =>
            zone.closest('[aria-busy="true"]') || all(zone,'[aria-busy="true"],[role="progressbar"],[data-widget*="skeleton" i]').length);
        const overlay = all(document,'[role="dialog"],dialog[open],[aria-modal="true"],[data-widget*="confirm" i],.vue-portal-target section').length > 0;
        const more = zones.some(zone => all(zone,'button,[role="button"],a[rel="next"]').some(el =>
            /^(?:показать (?:все|ещ[её])(?: \d+)? (?:товары|товаров)|загрузить ещ[её] товары)$/iu.test(label(el)) ||
            el.matches('a[rel="next"]')));
        return {...state, partial:!!state.partial || more, loading, overlay,
            remove_dialog:overlay && singleRemovalDialogs().length > 0};
    }
    if (isCart && (args.action === 'cart' || args.action === 'checkout_cart_context')) {
        const checkout = args.action === 'checkout_cart_context';
        const deadline = performance.now() + 5500;
        const collected = new Map();
        const original = new Map();
        const aliases = new Map();
        let snapshot = unavailable, expected = null, complete = false;
        let stable = 0, signature = '', changed = false;
        const cartCount = () => {
            const counts = new Set();
            for (const header of all(document, '[data-widget="header"],[data-widget="cartHeader"],h1')) {
                const match = /^корзина\s*[(]?\s*(\d{1,5})\s*[)]?$/iu.exec(text(header));
                if (match) counts.add(Number(match[1]));
            }
            return counts.size === 1 ? [...counts][0] : null;
        };
        const target = document.scrollingElement;
        try {
            for (let pass = 0; pass < 40 && performance.now() < deadline; pass++) {
                if (location.pathname.replace(/\/+$/, '') !== '/cart') return unavailable;
                const prev = expected;
                expected = cartCount();
                if (prev !== null && expected !== null && prev !== expected) changed = true;
                snapshot = await readProducts(checkout);
                const current = new Set();
                for (const item of snapshot.items || []) {
                    const nodeKey = item.scan_node + '/' + item.title;
                    delete item.scan_node;
                    const strong = item.sku || item.line_ref;
                    const previousKey = aliases.get(nodeKey);
                    const key = strong || previousKey || nodeKey;
                    if (strong && previousKey === nodeKey) {
                        if (collected.has(nodeKey) && !collected.has(strong)) collected.set(strong, collected.get(nodeKey));
                        collected.delete(nodeKey);
                    }
                    aliases.set(nodeKey, key);
                    const old = collected.get(key);
                    if (current.has(key) || old && (old.quantity != null && item.quantity != null &&
                        old.quantity !== item.quantity || typeof old.selected === 'boolean' &&
                        typeof item.selected === 'boolean' && old.selected !== item.selected)) changed = true;
                    current.add(key);
                    if (old && !item.image_url && old.title === item.title) {
                        item.image_url = old.image_url;
                        item.image_key = old.image_key;
                        item.line_ref = old.line_ref;
                        if (item.image_url) delete item.image_status;
                    }
                    collected.set(key, item);
                }
                // A fully materialized viewport is authoritative even when hydration
                // replaced DOM nodes seen earlier in the walk.
                if (expected !== null && current.size === expected && snapshot.items?.length === expected &&
                    !snapshot.partial && !snapshot.truncated) {
                    for (const key of collected.keys()) if (!current.has(key)) collected.delete(key);
                }
                const boxes = productRoots();
                const loading = document.readyState !== 'complete' || boxes.some(box =>
                    box.closest('[aria-busy="true"]') || all(box,'[aria-busy="true"],[role="progressbar"],[data-widget*="skeleton" i]').length);
                const next = boxes.some(box => all(box,'button,[role=button],a[rel=next]').some(el =>
                    el.matches('a[rel=next]') || /^(?:показать|загрузить) (?:все|ещ[её])(?: \d+)? товар/iu.test(label(el))));
                if (snapshot.empty && expected === null && !collected.size) expected = 0;
                const matches = expected !== null && collected.size === expected;
                // Walk the cart's scrollable containers in viewport-sized steps. Once the
                // count agrees, the last cart section is the end; recommendations are outside it.
                const scrollers = new Map();
                for (const box of boxes) {
                    let scroller = box;
                    while (scroller !== target && scroller && !(scroller.scrollHeight > scroller.clientHeight + 2 &&
                           /^(?:auto|scroll)$/u.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
                    if (!scroller) scroller = target;
                    const rect = box.getBoundingClientRect();
                    const bottom = scroller === box ? scroller.scrollHeight :
                        scroller.scrollTop + rect.bottom - (scroller === target ? 0 : scroller.getBoundingClientRect().top);
                    scrollers.set(scroller, Math.max(scrollers.get(scroller) || 0, bottom));
                }
                let moved = false;
                for (const [el, bottom] of scrollers) {
                    if (!original.has(el)) {
                        original.set(el, el.scrollTop);
                        if (el.scrollTop > 1) { el.scrollTop = 0; moved = true; continue; }
                    }
                    const end = Math.min(el.scrollHeight, bottom + (matches ? 0 : el.clientHeight * 0.5)) - el.clientHeight;
                    if (end > el.scrollTop + 2) {
                        const before = el.scrollTop;
                        el.scrollTop = Math.min(end, before + Math.max(100, el.clientHeight * 0.85));
                        moved ||= el.scrollTop > before + 1;
                    }
                }
                const sig = JSON.stringify([expected, collected.size, [...current], !!snapshot.empty]);
                stable = sig === signature && !moved && !loading ? stable + 1 : 0;
                signature = sig;
                const identified = current.size === collected.size ||
                    [...collected.values()].every(item => item.sku || item.line_ref);
                const settled = !moved && !loading && (stable >= 1 ||
                    pass > 0 && prev === expected && current.size === expected);
                if (settled && identified && matches && snapshot.status === 'ok' && !snapshot.partial &&
                    !snapshot.truncated && !changed && !next) { complete = true; break; }
                if (collected.size >= 1001 || changed) break;
                // Firefox throttles timers in background tabs. Wake promptly when Ozon
                // hydrates the next split; the timer also handles a quiet, settled page.
                await new Promise(resolve => {
                    let timer;
                    const observer = new MutationObserver(() => done());
                    const done = () => { observer.disconnect(); clearTimeout(timer); resolve(); };
                    observer.observe(main, {childList:true, subtree:true});
                    timer = setTimeout(done, 100);
                });
            }
        } finally {
            for (const [el, top] of original) el.scrollTop = top;
        }
        const items = [...collected.values()];
        const start = checkout ? 0 : args.skip || 0;
        const end = checkout ? 200 : args.limit || 50;
        const more = items.length > end;
        return {status: snapshot.status === 'ok' || items.length ? 'ok' : snapshot.status,
            scope:'cart', items:items.slice(start, end), expected_count:expected, collected_count:items.length,
            empty:complete && expected === 0, partial:!complete, truncated:more || !!snapshot.truncated,
            has_more:more ? true : complete ? false : null,
            ...(!complete ? {reason: changed ? 'cart_changed' : expected === null ? 'cart_count_unknown' :
                collected.size !== expected ? 'cart_count_mismatch' : 'cart_not_verified'} : {})};
    }
    if (args.action === 'favorites' && isFavorite) return readProducts();

    if (args.action === 'card_identity' && skuFromPath(path) === sku) {
        const titles = all(main, 'h1').map(text).filter(Boolean);
        const galleries = roots(/(?:webGallery|productGallery|galleryDesktop)/iu);
        const pictures = [...new Set(galleries.flatMap(el => all(el, 'img')
            .map(imageKey).filter(Boolean)))];
        if (titles.length !== 1 || !pictures.length) return unavailable;
        const first=pictures.slice(0,40);
        return {status:'ok',title:titles[0],pictures:first,...(args.include_line_refs===true ? {
            line_refs:await Promise.all(first.map(image=>cartLineRef(titles[0],image))),
            line_refs_truncated:pictures.length>first.length} : {})};
    }
    if (args.action === 'resolve_line' && isCart) {
        const hits = [];
        for (const [ref, entries] of await nativeCartRows()) {
            for (const entry of entries) {
                if (entry.title === args.title && args.pictures.includes(entry.imagePath)) hits.push(ref);
            }
        }
        if (hits.length===1) return {status:'ok',ref:hits[0]};
        if (args.distinguish_missing && !hits.length && args.title && args.pictures?.length) {
            const state = await readProducts();
            const rootsReady = productRoots().every(box=>!box.closest('[aria-busy="true"]') &&
                !all(box,'[aria-busy="true"],[role="progressbar"],[data-widget*="skeleton" i],a[rel="next"]').length &&
                !buttons(box,/^(?:показать|загрузить) (?:все|ещ[её]) (?:товары|\d+ товаров)$/iu).length);
            if (rootsReady && !all(document,'dialog[open],[role="dialog"],[aria-modal="true"],.vue-portal-target section').length &&
                document.readyState==='complete' && state.status==='ok' && !state.partial && !state.truncated &&
                state.items.every(item=>item.sku || item.line_ref)) return {status:'not_found'};
        }
        return unavailable;
    }
    if (args.action === 'set_quantity' && isCart) {
        const target=args.quantity, expected=args.expected_quantity;
        if (!Number.isInteger(target) || positive(target)!==target || !Number.isInteger(expected) || positive(expected)!==expected ||
            typeof sku!=='string' || !/^(?:[1-9]\d{0,16}|cart-[a-f\d]{24})$/u.test(sku)) return unavailable;
        if (document.readyState!=='complete' || all(document,'dialog[open],[role="dialog"],[aria-modal="true"],.vue-portal-target section').length) return unavailable;
        let row;
        if (sku.startsWith('cart-')) {
            const native=(await nativeCartRows()).get(sku) || [];
            if (native.length===1) row=native[0].row;
        } else {
            const boxes = productRoots().sort((a,b)=>a.contains(b)?1:b.contains(a)?-1:0);
            const anchors = [...new Set(boxes.flatMap(box=>sameSkuLinks(box,sku)))];
            if (!anchors.length) return unavailable;
            const box = boxes.find(el=>el.contains(anchors[0]));
            const bound = /^cartItem(?:Desktop)?$/iu.test(box.getAttribute('data-widget')||'')?box.parentElement:box;
            row=productRow(anchors[0],bound,sku);
            if (anchors.some(a=>!row.contains(a))) return unavailable;
        }
        if (!row?.isConnected || inSuggested(row) || row.closest('[aria-busy="true"]') || all(row,'[aria-busy="true"],[role="progressbar"]').length) return unavailable;
        const fields=countFields(row);
        if (fields.length!==1 || !fields[0].isConnected) return unavailable;
        const field=fields[0], actual=fieldCount(field);
        if (!actual) return unavailable;
        const result=status=>({status,quantity:actual,actual_quantity:actual});
        if (actual===target) return result('at_target');
        if (actual!==expected) return result('quantity_changed');
        const min=positive(field.getAttribute('min') || field.getAttribute('aria-valuemin'));
        const fieldMax=positive(field.getAttribute('max') || field.getAttribute('aria-valuemax'));
        const stock=new Set(lines(row).map(line=>/^Осталось\s+([1-9]\d{0,3})\s*шт\.?$/iu.exec(line)?.[1]).filter(Boolean));
        const stockMax=stock.size===1 ? Number([...stock][0]) : null;
        const bounds=[fieldMax,stockMax].filter(n=>n!==null);
        const max=bounds.length ? Math.min(...bounds) : null;
        if ((min && target<min) || (max && target>max)) return {...result('quantity_limit'),
            ...(min?{min_quantity:min}:{}),...(max?{max_quantity:max}:{})};
        if (disabled(field) || field.closest('a[href]')) return unavailable;
        const dispatched=(method,after)=>({...result('dispatched'),method,expected_after:after});
        const localHit = el => {
            el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
            const r=el.getBoundingClientRect();
            const hit=document.elementFromPoint((Math.max(r.left,0)+Math.min(r.right,innerWidth))/2,
                (Math.max(r.top,0)+Math.min(r.bottom,innerHeight))/2);
            return !!hit && el.contains(hit) && !disabled(el) && el.isConnected;
        };
        if (field.tagName==='SELECT') {
            const choices=[...field.options].filter(o=>!o.disabled&&!o.closest('optgroup[disabled]'));
            const matches=choices.filter(o=>positive(o.text)===target);
            const values=choices.map(o=>positive(o.text)).filter(Boolean);
            if (!matches.length && values.length && (target<Math.min(...values) || target>Math.max(...values))) {
                return {...result('quantity_limit'),min_quantity:Math.min(...values),max_quantity:Math.max(...values)};
            }
            if (matches.length!==1 || !localHit(field)) return unavailable;
            field.selectedIndex=matches[0].index;
            field.dispatchEvent(new Event('input',{bubbles:true}));
            field.dispatchEvent(new Event('change',{bubbles:true}));
            return dispatched('direct',target);
        }
        const plus='M8 1.333c.69 0 1.25.56 1.25 1.25V6.75h4.166a1.25 1.25 0 0 1 0 2.5H9.25v4.166a1.25 1.25 0 0 1-2.5 0V9.25H2.583a1.25 1.25 0 0 1 0-2.5H6.75V2.583c0-.69.56-1.25 1.25-1.25';
        const minus='M13.416 6.75a1.25 1.25 0 0 1 0 2.5H2.583a1.25 1.25 0 1 1 0-2.5z';
        const increment=target>actual;
        const direction=increment ? /^(?:\+|увеличить(?: количество(?: товара)?)?|добавить (?:одну штуку|единицу))$/iu
            : /^(?:[-−]|уменьшить(?: количество(?: товара)?)?|убрать (?:одну штуку|единицу))$/iu;
        const direct=field instanceof HTMLInputElement && !field.readOnly && ['number','text','tel'].includes(field.type);
        if (Math.abs(target-actual)===1 || !direct) {
            for (let group=field.parentElement; group && row.contains(group); group=group.parentElement) {
                const controls=all(group,'button,[role="button"]').filter(b=>!b.closest('a[href]') &&
                    !(b.form && b.type!=='button'));
                const choices=controls.filter(b=>{
                    const value=label(b);
                    if (value) return direction.test(value);
                    const paths=b.querySelectorAll('svg path');
                    return paths.length===1 && paths[0].getAttribute('d')===(increment?plus:minus);
                });
                if (choices.length) {
                    if (choices.length!==1 || !localHit(choices[0])) return unavailable;
                    choices[0].click();
                    return dispatched('step',actual+(increment?1:-1));
                }
                if (group===row) break;
            }
        }
        if (!direct || !localHit(field)) return unavailable;
        field.focus({preventScroll:true});
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,String(target));
        field.dispatchEvent(new Event('input',{bubbles:true}));
        field.dispatchEvent(new Event('change',{bubbles:true}));
        field.blur();
        return dispatched('direct',target);
    }
    if (args.action === 'remove' && isCart) {
        const native = (await nativeCartRows()).get(sku);
        const row = native?.length === 1 ? native[0].row : productRows().get(sku);
        if (!row) return unavailable;
        let hits = buttons(row, /^(?:удалить(?: (?:товар|из корзины))?|убрать из корзины)$/iu);
        // Ozon renders its 16px trash icon without an accessible label on desktop cartSplit.
        // A changed drawing is an unknown control. Never guess by button order.
        if (!hits.length && native?.length === 1) {
            const binShape = 'M13 6.333c.417 0 .833.235.833.834 0 6.666-.416 8.333-5.833 8.333s-5.834-1.667-5.834-8.333c0-.6.418-.834.834-.834zm-6.667 2.5a.834.834 0 0 0-.833.834v1.666a.834.834 0 1 0 1.666 0V9.667a.834.834 0 0 0-.833-.834m3.333 0a.834.834 0 0 0-.833.834v1.666a.834.834 0 1 0 1.667 0V9.667a.834.834 0 0 0-.834-.834M8.466.5a2.5 2.5 0 0 1 2.371 1.709l.276.826c2.266.09 3.553.406 3.553 1.527 0 .938-.416.938-1.25.938H2.583c-.833 0-1.25 0-1.25-.937 0-1.122 1.288-1.438 3.555-1.528l.274-.826A2.5 2.5 0 0 1 7.535.5zm-.931 1.667a.83.83 0 0 0-.79.57l-.09.265Q7.297 3 8 3q.706 0 1.345.002l-.089-.266a.83.83 0 0 0-.79-.569z';
            hits = all(row, '[quantity] button').filter(b => !disabled(b) && !label(b) &&
                b.querySelectorAll('svg path').length === 1 && b.querySelector('svg path').getAttribute('d') === binShape);
        }
        if (hits.length !== 1) return unavailable;
        hits[0].click();
        return {status: 'clicked'};
    }
    if (args.action === 'confirm_remove' && isCart) {
        const dialogs = singleRemovalDialogs();
        const hits = [...new Set(dialogs.flatMap(el => {
            const others = all(el, productLink).map(product).filter(Boolean);
            if (others.some(id => id !== sku)) return [];
            return buttons(el, /^удалить(?: товар)?$/iu);
        }))];
        if (hits.length !== 1) return {status: 'no_confirmation'};
        hits[0].click();
        return {status: 'clicked'};
    }
    if (['add','added_state','choose_cart_address'].includes(args.action) && skuFromPath(path) === sku) {
        const boxes = all(document, '[data-widget="commonAddressBook"]').filter(box => {
            const modal = box.closest('[data-widget="modalLayout"],[role="dialog"],.vue-portal-target');
            return modal && lines(modal).includes('Выберите адрес доставки');
        });
        if (boxes.length) {
            const required = {status:'delivery_address_required', sku, retryable:false,
                message:'Ozon просит выбрать адрес курьерской доставки до добавления товара. Уточните сохранённый адрес у владельца и передайте его в delivery_address.'};
            if (args.action !== 'choose_cart_address' || boxes.length !== 1) return required;
            const wanted = clean(args.delivery_address);
            if (!wanted || wanted.length > 180) return required;
            const headers = all(boxes[0], 'header').filter(h => {
                const card = h.parentElement;
                if (!card || card.querySelectorAll('header').length !== 1) return false;
                return (text(h)===wanted && !/^Доставка по адресу$/iu.test(wanted)) ||
                    lines(card).some(line=>line===wanted && line!==text(h) && /[а-яё]/iu.test(line));
            });
            if (headers.length !== 1) return {...required, reason:'address_not_unique_or_not_visible'};
            const header = headers[0];
            header.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
            const r=header.getBoundingClientRect(), hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
            if (!hit || !header.contains(hit) || header.closest('a,button,form,[inert]')) return required;
            header.click();
            return {status:'address_dispatched'};
        }
        if (args.action === 'choose_cart_address') return unavailable;
    }
    if (['add', 'added_state'].includes(args.action) && skuFromPath(path) === sku) {
        const boxes = roots(/^(?:webAddToCart|addToCart|webSale|webSticky(?:Product|AddToCart)|webPrice)(?:Desktop)?$/iu);
        const already = boxes.some(box => {
            const hasCartLink = all(box, 'a[href]').some(a => url(a)?.pathname.replace(/\/+$/, '') === '/cart' &&
                /^(?:в корзине|перейти в корзину)(?:\s|$)/iu.test(label(a)));
            return hasCartLink || all(box, 'button, [role="button"]').some(el => !el.closest('a[href]') && !el.hasAttribute('href') &&
                /^(?:в корзине|перейти в корзину)$/iu.test(clean((el.innerText || '').split('\n')[0]) || label(el)));
        });
        const hits = [...new Set(boxes.flatMap(box => buttons(box, /^(?:в корзину|добавить в корзину)(?:\s+(?:доставим|доставка)(?:\s.*)?)?$/iu)))];
        if (already && !hits.length) return {status:'already_present', sku};
        if (already || args.action === 'added_state') return {status:'pending'};
        // Duplicate sticky panels are deliberately not acted on if both are visible.
        if (hits.length !== 1 || all(document,'dialog[open],[role="dialog"],[aria-modal="true"]').length) return unavailable;
        const button=hits[0].closest('button,[role="button"]');
        if (!button || !boxes.some(box=>box.contains(button)) || button.closest('a[href],[hidden],[aria-hidden="true"],[aria-busy="true"]') ||
            disabled(button) || button.form && button.type!=='button') return unavailable;
        button.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
        const r=button.getBoundingClientRect();
        const hit=document.elementFromPoint((Math.max(r.left,0)+Math.min(r.right,innerWidth))/2,
            (Math.max(r.top,0)+Math.min(r.bottom,innerHeight))/2);
        if (!hit || !button.contains(hit) || !button.isConnected) return unavailable;
        if (args.ticket) {
            if (!/^[0-9a-f]{32}$/u.test(args.ticket)) return unavailable;
            button.dataset.ozonMcpCartTicket = args.ticket;
            return {status:'prepared'};
        }
        button.click();
        return {status:'clicked'};
    }

    return unavailable;
}
