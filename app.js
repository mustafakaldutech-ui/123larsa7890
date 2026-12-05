// LARSA admin panel -- single-file build (for App Inventor WebViewer).
// Classic script (no ES modules): modules don't load from file:// URLs.
// Requires, loaded in index.html BEFORE this file:
//   - @supabase/supabase-js UMD  (window.supabase)
//   - Cloudflare Turnstile api.js (window.turnstile)
(function () {
'use strict';

const SUPABASE_URL = 'https://frrqzyovmxkezscknohx.supabase.co';
// Publishable key: safe in client code. Access control is Postgres RLS.
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_OEEIfnBUrMFi8WyblqBhqw_3sOeBInT';

// ── Session persistence ─────────────────────────────────────────
// App Inventor's WebViewer often has DOM storage (localStorage) switched
// off, so Supabase silently falls back to memory and the login is lost
// every time the app closes. This adapter keeps using localStorage when
// it works, and ALSO hands the refresh token to the app through the
// WebViewString bridge (window.AppInventor), so the app can save it in
// TinyDB and give it back on the next launch.
const RT_PREFIX = 'LARSA_RT:';
const memStore = {};
const bridge = () => (window.AppInventor && typeof window.AppInventor.setWebViewString === 'function' ? window.AppInventor : null);

function publishRefreshToken(key, value) {
    if (!/-auth-token$/.test(key)) return;
    try {
        const b = bridge();
        if (!b) return;
        const rt = value ? (JSON.parse(value).refresh_token || '') : '';
        b.setWebViewString(RT_PREFIX + rt);
    } catch (_) { /* never break auth over the bridge */ }
}

const sessionStorageAdapter = {
    getItem(key) {
        try { const v = window.localStorage.getItem(key); if (v !== null) return v; } catch (_) {}
        return key in memStore ? memStore[key] : null;
    },
    setItem(key, value) {
        memStore[key] = value;
        try { window.localStorage.setItem(key, value); } catch (_) {}
        publishRefreshToken(key, value);
    },
    removeItem(key) {
        delete memStore[key];
        try { window.localStorage.removeItem(key); } catch (_) {}
        publishRefreshToken(key, null);
    },
};

const supabase = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { storage: sessionStorageAdapter, persistSession: true, autoRefreshToken: true },
});

// Token the app gave us at launch (read from TinyDB by the app's blocks).
async function restoreSessionFromApp() {
    try {
        const b = bridge();
        const raw = b && typeof b.getWebViewString === 'function' ? b.getWebViewString() : '';
        if (!raw || raw.indexOf(RT_PREFIX) !== 0) return null;
        const rt = raw.slice(RT_PREFIX.length).trim();
        if (!rt) return null;
        const { data, error } = await supabase.auth.refreshSession({ refresh_token: rt });
        if (error) return null;
        return data.session || null;
    } catch (_) { return null; }
}

// ── state ───────────────────────────────────────────────────────
// Simple shared state. Supabase realtime subscriptions in app.js keep
// these arrays up to date; every module reads from here instead of
// holding its own copy, so switching views never shows stale data.

const state = {
    products: [],
    categories: [],
    orders: [],
    ready: { products: false, categories: false, orders: false },
};

const LOW_STOCK_THRESHOLD = 5;

// Flat delivery fee (IQD) collected in cash on delivery, added on top of
// the order's product subtotal. Not stored in the database (orders.subtotal
// stays product-only, matching the storefront's checkout), so this lives
// here as a single place to update if the fee ever changes.
const DELIVERY_FEE = 5000;

// ── utils ───────────────────────────────────────────────────────
// ── Shared helpers ──────────────────────────────────────────────
// Mirrors the formatting conventions already used on the storefront
// (js/shop.js) so numbers/prices look identical in the admin panel.

// Iraqi Dinar formatting: "د.ع." suffix, ٫ as a thousands separator every 3
// digits, no decimal point, plain English digits.
const money = (n) => {
    const whole = Math.round(Number(n) || 0);
    const withSeparators = Math.abs(whole).toLocaleString('en-US').replace(/,/g, '٫');
    return `${whole < 0 ? '-' : ''}${withSeparators} د.ع.`;
};

// Formats a raw integer with ٫ thousands separators only (no "DI" prefix) --
// used while an admin is typing a price/discount into a form field.
const formatDigits = (n) => {
    const whole = Math.round(Number(n) || 0);
    return Math.abs(whole).toLocaleString('en-US').replace(/,/g, '٫');
};

// Strips everything but digits from a formatted price input, returning a
// plain integer (or 0). Used to read price/discount fields back out.
const parseDigits = (str) => {
    const digits = String(str || '').replace(/[^\d]/g, '');
    return digits ? parseInt(digits, 10) : 0;
};

// Attaches "live thousands-separator formatting" behavior to a text input:
// as the admin types digits, the field re-renders with ٫ separators while
// keeping the cursor at the end (simplest reliable behavior for this kind
// of field).
function attachDigitFormatter(input) {
    input.addEventListener('input', () => {
        const digits = parseDigits(input.value);
        input.value = digits ? formatDigits(digits) : '';
    });
}

const unitPriceOf = (p) => (p.discount > 0 && p.discount < p.price ? p.discount : p.price);

// Assumes Iraq (+964) numbers, matching the storefront's own assumption
// (js/shop.js normalizePhone).
function normalizePhone(local) {
    const digits = String(local || '').replace(/\D/g, '').replace(/^0+/, '');
    if (!digits) return null;
    return `+964${digits}`;
}

function formatDate(tsOrDate) {
    if (!tsOrDate) return '—';
    const d = typeof tsOrDate.toDate === 'function' ? tsOrDate.toDate() : new Date(tsOrDate);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('ar-IQ', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit',
    });
}

function formatDateShort(tsOrDate) {
    if (!tsOrDate) return '—';
    const d = typeof tsOrDate.toDate === 'function' ? tsOrDate.toDate() : new Date(tsOrDate);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('ar-IQ', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

function isToday(tsOrDate) {
    if (!tsOrDate) return false;
    const d = typeof tsOrDate.toDate === 'function' ? tsOrDate.toDate() : new Date(tsOrDate);
    const now = new Date();
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

function isThisMonth(tsOrDate) {
    if (!tsOrDate) return false;
    const d = typeof tsOrDate.toDate === 'function' ? tsOrDate.toDate() : new Date(tsOrDate);
    const now = new Date();
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
}

// Order status vocabulary used across the whole admin panel. Matches the
// exact values allowed by the orders.status check constraint in
// 01_schema.sql.
const STATUS_LABELS = {
    pending: 'جديد',
    confirmed: 'قيد التجهيز',
    shipped: 'قيد الشحن',
    delivered: 'مكتمل',
    cancelled: 'ملغي',
    pending_verification: 'بانتظار التوثيق',
    verification_expired: 'انتهت صلاحية التوثيق',
};

const STATUS_COLORS = {
    pending: '#2f6fed',
    confirmed: '#b8860b',
    shipped: '#c9761f',
    delivered: '#1f9d55',
    cancelled: '#c73838',
    pending_verification: '#b8860b',
    verification_expired: '#9a9ea5',
};

function debounce(fn, wait) {
    let t;
    return (...args) => {
        clearTimeout(t);
        t = setTimeout(() => fn(...args), wait);
    };
}

function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
}

function toast(message, kind = 'info') {
    let host = document.getElementById('toastHost');
    if (!host) {
        host = document.createElement('div');
        host.id = 'toastHost';
        host.className = 'toast-host';
        document.body.appendChild(host);
    }
    const el = document.createElement('div');
    el.className = `toast toast-${kind}`;
    el.textContent = message;
    host.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => {
        el.classList.remove('show');
        setTimeout(() => el.remove(), 250);
    }, 3200);
}

// Only one modal should ever be visible at a time. Opening a modal via
// openModal() always hides every other one first, so two overlays can
// never stack on top of each other and trap the user.
function closeAllModals() {
    document.querySelectorAll('.modal-overlay').forEach((m) => { m.hidden = true; });
    if (pendingConfirm) { const r = pendingConfirm; pendingConfirm = null; r(false); }
}

// In-page replacement for window.confirm(): Android WebView (and so App
// Inventor's WebViewer) can silently ignore native confirm() dialogs.
// Stacks on top of any open modal (it is last in the DOM) instead of
// closing it, so e.g. deleting a category keeps the categories list open.
let pendingConfirm = null;
function askConfirm(message) {
    return new Promise((resolve) => {
        const modal = document.getElementById('confirmModal');
        document.getElementById('confirmMessage').textContent = message;
        const ok = document.getElementById('confirmOkBtn');
        const cancel = document.getElementById('confirmCancelBtn');
        const finish = (value) => {
            ok.onclick = null; cancel.onclick = null;
            pendingConfirm = null;
            modal.hidden = true;
            resolve(value);
        };
        pendingConfirm = finish;
        ok.onclick = () => finish(true);
        cancel.onclick = () => finish(false);
        modal.hidden = false;
    });
}

function openModal(modalEl) {
    closeAllModals();
    modalEl.hidden = false;
}

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllModals();
});

// ── modules ─────────────────────────────────────────────────────
const Invoice = (() => {
const invoiceEl = document.getElementById('invoicePrint');

const LOGO_SVG = `
<svg viewBox="0 0 240 210" xmlns="http://www.w3.org/2000/svg">
    <path d="M100,78 C78,45 45,18 12,14 C42,28 66,50 78,84 Z" fill="#16181d" />
    <path d="M140,78 C162,45 195,18 228,14 C198,28 174,50 162,84 Z" fill="#16181d" />
    <path d="M120,82 C168,82 200,104 202,138 C204,164 184,186 120,186 C56,186 36,164 38,138 C40,104 72,82 120,82 Z" fill="#16181d" />
    <rect x="98" y="112" width="44" height="44" rx="5" fill="#ffffff" />
    <text x="120" y="141" text-anchor="middle" font-size="24" font-weight="700" fill="#16181d">L</text>
</svg>`;

function buildInvoiceHtml(order) {
    const shortId = `#${order.id.slice(-6).toUpperCase()}`;
    const rows = (order.order_items || []).map((item) => `
        <tr>
            <td>${escapeHtml(item.product_name)}</td>
            <td>${item.quantity}</td>
            <td>${money(item.unit_price)}</td>
            <td>${money(item.unit_price * item.quantity)}</td>
        </tr>
    `).join('');

    return `
        <div class="inv-head">
            <div class="inv-brand">${LOGO_SVG}<b>LARSA</b></div>
            <div class="inv-meta">
                <div><strong>طلب ${shortId}</strong></div>
                <div>${formatDate(order.created_at)}</div>
            </div>
        </div>

        <div class="inv-customer">
            <div><span>الاسم:</span>${escapeHtml(order.customer_name || '—')}</div>
            <div><span>الهاتف:</span>${escapeHtml(order.customer_phone || '—')}</div>
            ${order.customer_alt_phone ? `<div><span>هاتف بديل:</span>${escapeHtml(order.customer_alt_phone)}</div>` : '<div></div>'}
            <div style="grid-column:1 / -1"><span>العنوان:</span>${escapeHtml(order.customer_address || '—')}</div>
            ${order.notes ? `<div style="grid-column:1 / -1"><span>ملاحظة:</span>${escapeHtml(order.notes)}</div>` : ''}
        </div>

        <table>
            <thead><tr><th>المنتج</th><th>الكمية</th><th>سعر الوحدة</th><th>الإجمالي</th></tr></thead>
            <tbody>${rows}</tbody>
            <tfoot>
                <tr><td colspan="3">مجموع المنتجات</td><td>${money(order.subtotal)}</td></tr>
                <tr><td colspan="3">أجور التوصيل</td><td>${money(DELIVERY_FEE)}</td></tr>
                <tr class="grand-total-row"><td colspan="3">الإجمالي الكلي (المطلوب تحصيله)</td><td>${money((Number(order.subtotal) || 0) + DELIVERY_FEE)}</td></tr>
            </tfoot>
        </table>

        <div class="inv-footer">LARSA — تم إنشاء هذا الإيصال آلياً من لوحة التحكم</div>
    `;
}

function printOrder(order) {
    invoiceEl.innerHTML = buildInvoiceHtml(order);
    window.print();
}

let scriptsLoadingPromise = null;
function loadPdfScripts() {
    if (window.jspdf && window.html2canvas) return Promise.resolve();
    if (scriptsLoadingPromise) return scriptsLoadingPromise;

    const load = (src) => new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.onload = resolve;
        s.onerror = () => reject(new Error(`Failed to load ${src}`));
        document.head.appendChild(s);
    });

    scriptsLoadingPromise = Promise.all([
        load('https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js'),
        load('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js'),
    ]);
    return scriptsLoadingPromise;
}

async function downloadOrderPdf(triggerBtn, order) {
    const originalLabel = triggerBtn.textContent;
    triggerBtn.disabled = true;
    triggerBtn.textContent = 'جارٍ التجهيز...';

    try {
        await loadPdfScripts();
        invoiceEl.innerHTML = buildInvoiceHtml(order);

        // Let the browser lay the (offscreen) invoice out before capturing it.
        await new Promise((r) => setTimeout(r, 30));

        const canvas = await window.html2canvas(invoiceEl, { scale: 2, backgroundColor: '#ffffff' });
        const imgData = canvas.toDataURL('image/png');

        const { jsPDF } = window.jspdf;
        const pdf = new jsPDF({ orientation: 'p', unit: 'pt', format: 'a4' });
        const pageWidth = pdf.internal.pageSize.getWidth();
        const pageHeight = pdf.internal.pageSize.getHeight();
        const imgWidth = pageWidth - 48;
        const imgHeight = (canvas.height * imgWidth) / canvas.width;

        let heightLeft = imgHeight;
        let position = 24;
        pdf.addImage(imgData, 'PNG', 24, position, imgWidth, imgHeight);
        heightLeft -= (pageHeight - 48);

        while (heightLeft > 0) {
            position = heightLeft - imgHeight + 24;
            pdf.addPage();
            pdf.addImage(imgData, 'PNG', 24, position, imgWidth, imgHeight);
            heightLeft -= (pageHeight - 48);
        }

        const shortId = order.id.slice(-6).toUpperCase();
        pdf.save(`order-${shortId}.pdf`);
    } catch (err) {
        console.error(err);
        toast('تعذّر إنشاء ملف PDF. تحقق من الاتصال بالإنترنت.', 'error');
    } finally {
        triggerBtn.disabled = false;
        triggerBtn.textContent = originalLabel;
    }
}

return { printOrder, downloadOrderPdf };
})();

const Orders = (() => {
const ordersList = document.getElementById('ordersList');
const ordersEmpty = document.getElementById('ordersEmpty');
const orderTabs = document.getElementById('orderTabs');
const orderSearch = document.getElementById('orderSearch');
const navOrdersBadge = document.getElementById('navOrdersBadge');

const orderModal = document.getElementById('orderModal');
const orderModalId = document.getElementById('orderModalId');
const orderModalBody = document.getElementById('orderModalBody');
const orderStatusSelect = document.getElementById('orderStatusSelect');
const saveOrderStatusBtn = document.getElementById('saveOrderStatusBtn');
const printOrderBtn = document.getElementById('printOrderBtn');
const downloadOrderPdfBtn = document.getElementById('downloadOrderPdfBtn');

let activeTab = 'all';
let searchTerm = '';
let currentOrder = null;

// A tab's "shipped" and "delivered" filters map onto the store's five
// possible statuses; "confirmed" (being prepared) isn't a primary tab but
// still shows up under "الكل" so nothing is ever hidden from the admin.
// pending_verification / verification_expired orders are excluded from
// every tab here entirely -- they aren't real orders yet, and live only
// in the dedicated "التحقق" view (verification.js) instead.
const NOT_A_REAL_ORDER = new Set(['pending_verification', 'verification_expired']);
const TAB_MATCHERS = {
    all: (o) => !NOT_A_REAL_ORDER.has(o.status),
    pending: (o) => o.status === 'pending',
    shipped: (o) => o.status === 'shipped',
    delivered: (o) => o.status === 'delivered',
};

function setOrdersFilter(tabKey) {
    activeTab = tabKey in TAB_MATCHERS ? tabKey : 'all';
    orderTabs.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.status === activeTab));
    renderOrders();
}

orderTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    setOrdersFilter(btn.dataset.status);
});

orderSearch.addEventListener('input', debounce(() => {
    searchTerm = orderSearch.value.trim().toLowerCase();
    renderOrders();
}, 200));

function renderOrders() {
    if (!state.ready.orders) return;

    const unshippedCount = state.orders.filter((o) => o.status === 'pending').length;
    navOrdersBadge.hidden = unshippedCount === 0;
    navOrdersBadge.textContent = unshippedCount;

    let filtered = state.orders.filter(TAB_MATCHERS[activeTab]);
    if (searchTerm) {
        filtered = filtered.filter((o) =>
            (o.customer_name || '').toLowerCase().includes(searchTerm)
            || (o.customer_phone || '').toLowerCase().includes(searchTerm)
            || (o.customer_alt_phone || '').toLowerCase().includes(searchTerm));
    }

    ordersEmpty.hidden = filtered.length !== 0;
    ordersList.innerHTML = filtered.map((o) => `
        <div class="order-row" data-order-id="${o.id}">
            <div class="order-row-main">
                <div class="order-row-name">${escapeHtml(o.customer_name || 'زبون')}</div>
                <div class="order-row-meta">${escapeHtml(o.customer_phone || '')} · ${formatDate(o.created_at)}</div>
            </div>
            <span class="order-row-count">${(o.order_items || []).length} منتج</span>
            <span class="status-badge status-${o.status}">${STATUS_LABELS[o.status] || o.status}</span>
            <div class="order-row-total">${money((Number(o.subtotal) || 0) + DELIVERY_FEE)}</div>
        </div>
    `).join('');

    ordersList.querySelectorAll('[data-order-id]').forEach((el) => {
        el.addEventListener('click', () => {
            const order = state.orders.find((o) => o.id === el.dataset.orderId);
            if (order) openOrderModal(order);
        });
    });

    Stats.renderHome();
}

function itemRow(item) {
    return `
        <tr>
            <td>
                <div class="item-name-cell">
                    ${item.image_url ? `<img src="${item.image_url}" alt="">` : ''}
                    <span>${escapeHtml(item.product_name)}</span>
                </div>
            </td>
            <td>${item.quantity}</td>
            <td>${money(item.unit_price)}</td>
            <td>${money(item.unit_price * item.quantity)}</td>
        </tr>
    `;
}

function openOrderModal(order) {
    currentOrder = order;
    orderModalId.textContent = `#${order.id.slice(-6).toUpperCase()}`;
    orderStatusSelect.value = order.status;

    orderModalBody.innerHTML = `
        <div class="detail-section">
            <h3>بيانات العميل</h3>
            <div class="detail-field"><span>الاسم</span><span>${escapeHtml(order.customer_name || '—')}</span></div>
            <div class="detail-field"><span>رقم الهاتف</span><span>${escapeHtml(order.customer_phone || '—')}</span></div>
            ${order.customer_alt_phone ? `<div class="detail-field"><span>رقم بديل</span><span>${escapeHtml(order.customer_alt_phone)}</span></div>` : ''}
            <div class="detail-field"><span>العنوان</span><span>${escapeHtml(order.customer_address || '—')}</span></div>
            ${order.notes ? `<div class="detail-field"><span>ملاحظة العميل</span><span>${escapeHtml(order.notes)}</span></div>` : ''}
            <div class="detail-field"><span>تاريخ الطلب</span><span>${formatDate(order.created_at)}</span></div>
        </div>

        <div class="detail-section">
            <h3>تفاصيل الطلب</h3>
            <table class="items-table">
                <thead>
                    <tr><th>المنتج</th><th>الكمية</th><th>سعر الوحدة</th><th>الإجمالي</th></tr>
                </thead>
                <tbody>${(order.order_items || []).map(itemRow).join('')}</tbody>
                <tfoot>
                    <tr><td colspan="3">مجموع المنتجات</td><td>${money(order.subtotal)}</td></tr>
                    <tr><td colspan="3">أجور التوصيل</td><td>${money(DELIVERY_FEE)}</td></tr>
                    <tr class="grand-total-row"><td colspan="3">الإجمالي الكلي (المطلوب تحصيله)</td><td>${money((Number(order.subtotal) || 0) + DELIVERY_FEE)}</td></tr>
                </tfoot>
            </table>
            <p class="field-hint">الأسعار المعروضة هي أسعار الوحدة الفعلية وقت الشراء (بعد أي خصم كان مطبقاً حينها). أجور التوصيل (${money(DELIVERY_FEE)}) تُضاف تلقائياً هنا وعند الطباعة، وليست مخزّنة ضمن بيانات الطلب.</p>
        </div>
    `;

    openModal(orderModal);
}

saveOrderStatusBtn.addEventListener('click', async () => {
    if (!currentOrder) return;
    const newStatus = orderStatusSelect.value;
    if (newStatus === currentOrder.status) return toast('لم يتغيّر شيء.');

    saveOrderStatusBtn.disabled = true;
    saveOrderStatusBtn.textContent = 'جارٍ التحديث...';
    try {
        const { error } = await supabase.from('orders').update({ status: newStatus }).eq('id', currentOrder.id);
        if (error) throw error;
        toast('تم تحديث حالة الطلب.', 'success');
        closeAllModals();
    } catch (err) {
        console.error(err);
        toast('تعذّر تحديث الحالة.', 'error');
    } finally {
        saveOrderStatusBtn.disabled = false;
        saveOrderStatusBtn.textContent = 'تحديث الحالة';
    }
});

printOrderBtn.addEventListener('click', () => { if (currentOrder) Invoice.printOrder(currentOrder); });
downloadOrderPdfBtn.addEventListener('click', () => { if (currentOrder) Invoice.downloadOrderPdf(downloadOrderPdfBtn, currentOrder); });

return { renderOrders, setOrdersFilter, openOrderModal };
})();

const Stats = (() => {
const todayDateEl = document.getElementById('todayDate');
const statLowStock = document.getElementById('statLowStock');
const statTodayUnshipped = document.getElementById('statTodayUnshipped');
const statMonthShipped = document.getElementById('statMonthShipped');
const statTotalOrders = document.getElementById('statTotalOrders');
const statTotalSales = document.getElementById('statTotalSales');
const statPendingVerification = document.getElementById('statPendingVerification');
const statPendingVerificationCard = document.getElementById('statPendingVerificationCard');
const recentOrdersList = document.getElementById('recentOrdersList');

if (todayDateEl) {
    todayDateEl.textContent = new Date().toLocaleDateString('ar-IQ', {
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    });
}

function renderHome() {
    if (!state.ready.products || !state.ready.orders) return;

    const realOrders = state.orders.filter((o) => o.status !== 'pending_verification' && o.status !== 'verification_expired');
    const pendingVerificationCount = state.orders.filter((o) => o.status === 'pending_verification').length;

    const lowStockCount = state.products.filter((p) => p.stock <= LOW_STOCK_THRESHOLD).length;
    const todayUnshipped = realOrders.filter((o) => isToday(o.created_at) && (o.status === 'pending' || o.status === 'confirmed')).length;
    const monthShipped = realOrders.filter((o) => isThisMonth(o.created_at) && (o.status === 'shipped' || o.status === 'delivered')).length;
    const totalOrders = realOrders.length;
    const activeOrders = realOrders.filter((o) => o.status !== 'cancelled');
    // Total sales = products only; delivery fee is excluded (it stays in order details / per-order totals).
    const totalSales = activeOrders.reduce((sum, o) => sum + (Number(o.subtotal) || 0), 0);

    statLowStock.textContent = lowStockCount;
    statTodayUnshipped.textContent = todayUnshipped;
    statMonthShipped.textContent = monthShipped;
    statTotalOrders.textContent = totalOrders;
    statTotalSales.textContent = money(totalSales);
    if (statPendingVerification) {
        statPendingVerification.textContent = pendingVerificationCount;
        statPendingVerificationCard.hidden = pendingVerificationCount === 0;
    }

    const recent = realOrders.slice(0, 6);
    recentOrdersList.innerHTML = recent.length
        ? recent.map((o) => `
            <div class="recent-order-row" data-order-id="${o.id}">
                <div class="order-row-main">
                    <div class="order-row-name">${escapeHtml(o.customer_name || 'زبون')}</div>
                    <div class="order-row-meta">${formatDate(o.created_at)} · ${(o.order_items || []).length} منتج</div>
                </div>
                <span class="status-badge status-${o.status}">${STATUS_LABELS[o.status] || o.status}</span>
                <div class="order-row-total">${money((Number(o.subtotal) || 0) + DELIVERY_FEE)}</div>
            </div>
        `).join('')
        : '<p style="color:var(--text-light); font-size:13.5px; padding:10px 0;">لا توجد طلبات بعد.</p>';

    recentOrdersList.querySelectorAll('[data-order-id]').forEach((el) => {
        el.addEventListener('click', () => {
            const order = state.orders.find((o) => o.id === el.dataset.orderId);
            if (order) Orders.openOrderModal(order);
        });
    });
}

return { renderHome };
})();

const Products = (() => {
const productsGrid = document.getElementById('productsGrid');
const productsEmpty = document.getElementById('productsEmpty');
const productSearchInput = document.getElementById('productSearch');
const categoryFilterSelect = document.getElementById('categoryFilter');
const lowStockFilterCheckbox = document.getElementById('lowStockFilter');
const addProductBtn = document.getElementById('addProductBtn');
const manageCategoriesBtn = document.getElementById('manageCategoriesBtn');

const productModal = document.getElementById('productModal');
const productModalTitle = document.getElementById('productModalTitle');
const productForm = document.getElementById('productForm');
const productImageUrlInput = document.getElementById('productImageUrl');
const imagePreview = document.getElementById('imagePreview');
const productNameInput = document.getElementById('productName');
const productPriceInput = document.getElementById('productPrice');
const productDiscountInput = document.getElementById('productDiscount');
const productCategorySelect = document.getElementById('productCategory');
const productStockInput = document.getElementById('productStock');
const productDescriptionInput = document.getElementById('productDescription');
const productPopularInput = document.getElementById('productPopular');
const productFormError = document.getElementById('productFormError');
const saveProductBtn = document.getElementById('saveProductBtn');
const deleteProductBtn = document.getElementById('deleteProductBtn');
const galleryList = document.getElementById('galleryList');
const addGalleryImageBtn = document.getElementById('addGalleryImageBtn');

const categoriesModal = document.getElementById('categoriesModal');
const categoriesList = document.getElementById('categoriesList');
const addCategoryForm = document.getElementById('addCategoryForm');
const newCategoryIconInput = document.getElementById('newCategoryIcon');
const newCategoryNameInput = document.getElementById('newCategoryName');
const categoryFormError = document.getElementById('categoryFormError');

attachDigitFormatter(productPriceInput);
attachDigitFormatter(productDiscountInput);

let searchTerm = '';
let categoryFilter = 'all';
let lowStockOnly = false;
let editingProductId = null;
let galleryUrls = []; // extra images for the product currently open in the form

// ── Filters ──────────────────────────────────────────────────────

productSearchInput.addEventListener('input', debounce(() => {
    searchTerm = productSearchInput.value.trim().toLowerCase();
    renderProducts();
}, 200));
categoryFilterSelect.addEventListener('change', () => { categoryFilter = categoryFilterSelect.value; renderProducts(); });
lowStockFilterCheckbox.addEventListener('change', () => { lowStockOnly = lowStockFilterCheckbox.checked; renderProducts(); });

function setProductsFilter({ lowStock } = {}) {
    if (lowStock) { lowStockOnly = true; lowStockFilterCheckbox.checked = true; }
    renderProducts();
}

// ── Rendering ────────────────────────────────────────────────────

function categoryLabel(categoryId) {
    const c = state.categories.find((c) => c.id === categoryId);
    if (!c) return '—';
    return c.icon ? `${c.icon} ${c.name}` : c.name;
}

function renderCategorySelects() {
    const options = state.categories.map((c) => `<option value="${c.id}">${escapeHtml(categoryLabel(c.id))}</option>`).join('');
    categoryFilterSelect.innerHTML = '<option value="all">كل التصنيفات</option>' + options;
    categoryFilterSelect.value = categoryFilter;
    productCategorySelect.innerHTML = options || '<option value="">أضف تصنيفاً أولاً</option>';
}

function renderProducts() {
    if (!state.ready.products || !state.ready.categories) return;

    let filtered = state.products;
    if (categoryFilter !== 'all') filtered = filtered.filter((p) => p.category_id === categoryFilter);
    if (lowStockOnly) filtered = filtered.filter((p) => p.stock <= LOW_STOCK_THRESHOLD);
    if (searchTerm) filtered = filtered.filter((p) => (p.name || '').toLowerCase().includes(searchTerm));

    productsEmpty.hidden = filtered.length !== 0;
    productsGrid.innerHTML = filtered.map((p) => {
        const hasDiscount = p.discount > 0 && p.discount < p.price;
        const low = p.stock <= LOW_STOCK_THRESHOLD;
        return `
            <div class="product-card" data-product-id="${p.id}">
                <div class="product-card-img">
                    ${p.image_url ? `<img src="${p.image_url}" alt="">` : '<span class="no-image">لا توجد صورة</span>'}
                </div>
                <div class="product-card-body">
                    <div class="product-card-name">${escapeHtml(p.name)}</div>
                    <div class="product-card-cat">${escapeHtml(categoryLabel(p.category_id))}</div>
                    <div class="product-card-price">${money(hasDiscount ? p.discount : p.price)}${hasDiscount ? `<del>${money(p.price)}</del>` : ''}</div>
                    <div class="product-card-stock ${low ? 'low' : ''}">المخزون: ${p.stock}${low ? ' ⚠' : ''}</div>
                </div>
            </div>
        `;
    }).join('');

    productsGrid.querySelectorAll('[data-product-id]').forEach((el) => {
        el.addEventListener('click', () => {
            const product = state.products.find((p) => p.id === el.dataset.productId);
            if (product) openProductModal(product);
        });
    });
}

// ── Product add/edit modal ──────────────────────────────────────

function resetProductForm() {
    editingProductId = null;
    productForm.reset();
    productPriceInput.value = '';
    productDiscountInput.value = '';
    productImageUrlInput.value = '';
    imagePreview.innerHTML = '<span class="no-image">لا توجد صورة</span>';
    productFormError.hidden = true;
    deleteProductBtn.hidden = true;
    galleryUrls = [];
    renderGalleryRows();
}

function renderGalleryRows() {
    galleryList.innerHTML = galleryUrls.map((url, i) => `
        <div class="gallery-row" data-index="${i}">
            <input type="url" value="${escapeHtml(url)}" placeholder="https://example.com/image2.jpg" data-role="gallery-url">
            <button type="button" class="btn-danger" data-role="gallery-remove">×</button>
        </div>
    `).join('');

    galleryList.querySelectorAll('.gallery-row').forEach((row) => {
        const i = Number(row.dataset.index);
        row.querySelector('[data-role="gallery-url"]').addEventListener('input', (e) => {
            galleryUrls[i] = e.target.value;
        });
        row.querySelector('[data-role="gallery-remove"]').addEventListener('click', () => {
            galleryUrls.splice(i, 1);
            renderGalleryRows();
        });
    });
}

addGalleryImageBtn.addEventListener('click', () => {
    galleryUrls.push('');
    renderGalleryRows();
});

addProductBtn.addEventListener('click', () => {
    if (!state.categories.length) {
        toast('أضف تصنيفاً واحداً على الأقل أولاً.', 'error');
        openModal(categoriesModal);
        return;
    }
    resetProductForm();
    productModalTitle.textContent = 'إضافة منتج';
    openModal(productModal);
});

function openProductModal(product) {
    resetProductForm();
    editingProductId = product.id;
    productModalTitle.textContent = 'تعديل المنتج';
    productNameInput.value = product.name || '';
    productPriceInput.value = formatDigits(product.price || 0);
    productDiscountInput.value = product.discount ? formatDigits(product.discount) : '';
    productCategorySelect.value = product.category_id || '';
    productStockInput.value = product.stock ?? 0;
    productDescriptionInput.value = product.description || '';
    productPopularInput.checked = !!product.is_popular;
    productImageUrlInput.value = product.image_url || '';
    if (product.image_url) imagePreview.innerHTML = `<img src="${product.image_url}" alt="">`;
    galleryUrls = (product.product_images || [])
        .slice()
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((img) => img.image_url);
    renderGalleryRows();
    deleteProductBtn.hidden = false;
    openModal(productModal);
}

// Live preview as the admin pastes/types an image link. A broken/invalid
// link just falls back to the "no image" placeholder instead of showing a
// broken-image icon.
productImageUrlInput.addEventListener('input', debounce(() => {
    const url = productImageUrlInput.value.trim();
    if (!url) {
        imagePreview.innerHTML = '<span class="no-image">لا توجد صورة</span>';
        return;
    }
    const img = new Image();
    img.onload = () => { imagePreview.innerHTML = ''; imagePreview.appendChild(img); };
    img.onerror = () => { imagePreview.innerHTML = '<span class="no-image">تعذّر تحميل الصورة</span>'; };
    img.src = url;
    img.alt = '';
}, 400));

function showProductFormError(message) {
    productFormError.textContent = message;
    productFormError.hidden = false;
}

productForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    productFormError.hidden = true;

    const name = productNameInput.value.trim();
    const price = parseDigits(productPriceInput.value);
    const discount = parseDigits(productDiscountInput.value);
    const category_id = productCategorySelect.value;
    const stock = parseInt(productStockInput.value, 10);
    const description = productDescriptionInput.value.trim();
    const is_popular = productPopularInput.checked;
    const image_url = productImageUrlInput.value.trim();

    if (!name) return showProductFormError('اسم المنتج مطلوب.');
    if (!price || price <= 0) return showProductFormError('أدخل سعراً صحيحاً أكبر من صفر.');
    if (discount >= price) return showProductFormError('يجب أن يكون الخصم أقل من السعر.');
    if (!category_id) return showProductFormError('اختر تصنيفاً.');
    if (Number.isNaN(stock) || stock < 0) return showProductFormError('أدخل كمية مخزون صحيحة.');
    if (!image_url) return showProductFormError('رابط الصورة مطلوب.');
    if (!/^https?:\/\/.+/i.test(image_url)) return showProductFormError('رابط الصورة يجب أن يبدأ بـ http:// أو https://');

    const cleanGalleryUrls = galleryUrls.map((u) => u.trim()).filter(Boolean);
    const badGalleryUrl = cleanGalleryUrls.find((u) => !/^https?:\/\/.+/i.test(u));
    if (badGalleryUrl) return showProductFormError('كل رابط صورة إضافية يجب أن يبدأ بـ http:// أو https://');

    saveProductBtn.disabled = true;
    saveProductBtn.textContent = 'جارٍ الحفظ...';

    try {
        const payload = { name, price, discount, description, category_id, stock, is_popular, image_url };
        let productId = editingProductId;
        if (editingProductId) {
            const { error } = await supabase.from('products').update(payload).eq('id', editingProductId);
            if (error) throw error;
        } else {
            const { data, error } = await supabase.from('products').insert(payload).select('id').single();
            if (error) throw error;
            productId = data.id;
        }

        // Simplest correct way to sync the gallery: replace it wholesale
        // rather than diffing row-by-row. This list is small and low-stakes,
        // so a delete-then-reinsert on every save keeps the code simple.
        const { error: deleteImagesError } = await supabase.from('product_images').delete().eq('product_id', productId);
        if (deleteImagesError) throw deleteImagesError;
        if (cleanGalleryUrls.length) {
            const rows = cleanGalleryUrls.map((url, i) => ({ product_id: productId, image_url: url, sort_order: i }));
            const { error: insertImagesError } = await supabase.from('product_images').insert(rows);
            if (insertImagesError) throw insertImagesError;
        }

        toast('تم حفظ المنتج.', 'success');
        closeAllModals();
    } catch (err) {
        console.error(err);
        showProductFormError('تعذّر حفظ المنتج. حاول مرة أخرى.');
    } finally {
        saveProductBtn.disabled = false;
        saveProductBtn.textContent = 'حفظ المنتج';
    }
});

deleteProductBtn.addEventListener('click', async () => {
    if (!editingProductId) return;
    if (!(await askConfirm('حذف هذا المنتج نهائياً؟ لا يمكن التراجع عن هذا الإجراء.'))) return;

    deleteProductBtn.disabled = true;
    try {
        const { error } = await supabase.from('products').delete().eq('id', editingProductId);
        if (error) throw error;
        toast('تم حذف المنتج.', 'success');
        closeAllModals();
    } catch (err) {
        console.error(err);
        toast('تعذّر حذف المنتج.', 'error');
    } finally {
        deleteProductBtn.disabled = false;
    }
});

// ── Categories modal ─────────────────────────────────────────────

manageCategoriesBtn.addEventListener('click', () => { renderCategoriesList(); openModal(categoriesModal); });

function renderCategoriesList() {
    categoriesList.innerHTML = state.categories.map((c) => `
        <div class="category-row" data-category-id="${c.id}">
            <input type="text" class="category-icon-input" value="${escapeHtml(c.icon || '')}" maxlength="4" placeholder="🏷️" data-role="icon">
            <input type="text" value="${escapeHtml(c.name)}" data-role="name">
            <button type="button" class="btn-secondary" data-role="rename">حفظ</button>
            <button type="button" class="btn-danger" data-role="delete">حذف</button>
        </div>
    `).join('') || '<p class="field-hint">لا توجد تصنيفات بعد.</p>';

    categoriesList.querySelectorAll('.category-row').forEach((row) => {
        const categoryId = row.dataset.categoryId;
        const nameInput = row.querySelector('[data-role="name"]');
        const iconInput = row.querySelector('[data-role="icon"]');
        row.querySelector('[data-role="rename"]').addEventListener('click', async () => {
            const newName = nameInput.value.trim();
            const newIcon = iconInput.value.trim();
            if (!newName) return;
            try {
                const { error } = await supabase
                    .from('categories')
                    .update({ name: newName, icon: newIcon || null })
                    .eq('id', categoryId);
                if (error) throw error;
                toast('تم تحديث التصنيف.', 'success');
            } catch (err) {
                console.error(err);
                toast('تعذّر تحديث التصنيف.', 'error');
            }
        });
        row.querySelector('[data-role="delete"]').addEventListener('click', async () => {
            const inUse = state.products.some((p) => p.category_id === categoryId);
            if (inUse && !(await askConfirm('هذا التصنيف مستخدم في منتجات حالية. حذفه سيترك تلك المنتجات بدون تصنيف ظاهر. متابعة؟'))) return;
            if (!inUse && !(await askConfirm('حذف هذا التصنيف؟'))) return;
            try {
                const { error } = await supabase.from('categories').delete().eq('id', categoryId);
                if (error) throw error;
                toast('تم حذف التصنيف.', 'success');
            } catch (err) {
                console.error(err);
                toast('تعذّر حذف التصنيف.', 'error');
            }
        });
    });
}

addCategoryForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    categoryFormError.hidden = true;
    const name = newCategoryNameInput.value.trim();
    const icon = newCategoryIconInput.value.trim();
    if (!name) return;
    try {
        const nextOrder = state.categories.reduce((max, c) => Math.max(max, c.sort_order ?? 0), 0) + 1;
        const { error } = await supabase.from('categories').insert({ name, icon: icon || null, sort_order: nextOrder });
        if (error) throw error;
        newCategoryNameInput.value = '';
        newCategoryIconInput.value = '';
        toast('تمت إضافة التصنيف.', 'success');
    } catch (err) {
        console.error(err);
        categoryFormError.textContent = 'تعذّرت إضافة التصنيف.';
        categoryFormError.hidden = false;
    }
});

return { renderProducts, renderCategorySelects, setProductsFilter };
})();

const Verification = (() => {
const verificationList = document.getElementById('verificationList');
const verificationEmpty = document.getElementById('verificationEmpty');
const navVerificationBadge = document.getElementById('navVerificationBadge');

const verifyCustomerModal = document.getElementById('verifyCustomerModal');
const verifyOrderSummary = document.getElementById('verifyOrderSummary');
const confirmVerifyBtn = document.getElementById('confirmVerifyBtn');

let currentOrder = null;

function renderVerificationQueue() {
    if (!state.ready.orders) return;

    const pending = state.orders.filter((o) => o.status === 'pending_verification');
    navVerificationBadge.hidden = pending.length === 0;
    navVerificationBadge.textContent = pending.length;

    verificationEmpty.hidden = pending.length !== 0;
    verificationList.innerHTML = pending.map((o) => `
        <div class="order-row" data-order-id="${o.id}">
            <div class="order-row-main">
                <div class="order-row-name">${escapeHtml(o.customer_name || 'زبون')}</div>
                <div class="order-row-meta">
                    ${escapeHtml(o.customer_phone || '')} · رمز: <strong>${escapeHtml(o.verification_code || '')}</strong> · ${formatDate(o.created_at)}
                </div>
            </div>
            <button type="button" class="btn-danger" data-reject-id="${o.id}">رفض</button>
        </div>
    `).join('');

    verificationList.querySelectorAll('[data-reject-id]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const order = state.orders.find((o) => o.id === btn.dataset.rejectId);
            if (order) rejectVerification(order);
        });
    });

    verificationList.querySelectorAll('[data-order-id]').forEach((el) => {
        el.addEventListener('click', () => {
            const order = state.orders.find((o) => o.id === el.dataset.orderId);
            if (order) openVerifyModal(order);
        });
    });
}

function openVerifyModal(order) {
    currentOrder = order;
    verifyOrderSummary.innerHTML = `
        <div class="detail-field"><span>رقم الطلب</span><span>#${order.id.slice(-6).toUpperCase()}</span></div>
        <div class="detail-field"><span>الاسم</span><span>${escapeHtml(order.customer_name || '—')}</span></div>
        <div class="detail-field"><span>رقم الهاتف</span><span>${escapeHtml(order.customer_phone || '—')}</span></div>
        <div class="detail-field"><span>رمز التحقق</span><span>${escapeHtml(order.verification_code || '—')}</span></div>
    `;
    openModal(verifyCustomerModal);
}

confirmVerifyBtn.addEventListener('click', async () => {
    if (!currentOrder) return;
    const method = document.querySelector('input[name="verifyMethod"]:checked')?.value || 'whatsapp';

    confirmVerifyBtn.disabled = true;
    confirmVerifyBtn.textContent = 'جارٍ التوثيق...';
    try {
        const { error } = await supabase.rpc('admin_verify_customer', { p_order_id: currentOrder.id, p_method: method });
        if (error) throw error;
        toast('تم توثيق العميل — أصبح الطلب ضمن الطلبات العادية.', 'success');
        closeAllModals();
    } catch (err) {
        console.error(err);
        toast(err.message || 'تعذّر التوثيق.', 'error');
    } finally {
        confirmVerifyBtn.disabled = false;
        confirmVerifyBtn.textContent = '✓ توثيق العميل';
    }
});

// Exposed for a "reject" button injected inline (kept simple: a confirm()
// dialog rather than a whole second modal, since it's a rare action).
async function rejectVerification(order) {
    if (!(await askConfirm(`رفض طلب التحقق من "${order.customer_name || 'هذا العميل'}"؟ سيُعاد المخزون المحجوز تلقائياً.`))) return;
    try {
        const { error } = await supabase.rpc('admin_reject_verification', { p_order_id: order.id });
        if (error) throw error;
        toast('تم رفض الطلب.', 'success');
    } catch (err) {
        console.error(err);
        toast(err.message || 'تعذّر الرفض.', 'error');
    }
}

return { renderVerificationQueue };
})();


// ═══════════════════════════════════════════════════════════════
//  Auth (login + Cloudflare Turnstile), views, data + realtime
// ═══════════════════════════════════════════════════════════════

const authGate = document.getElementById('authGate');
const loginView = document.getElementById('loginView');
const appShell = document.getElementById('appShell');
const navLinks = document.querySelectorAll('.nav-link');
const views = document.querySelectorAll('.view');
const logoutBtn = document.getElementById('logoutBtn');

const loginForm = document.getElementById('loginForm');
const emailInput = document.getElementById('emailInput');
const passwordInput = document.getElementById('passwordInput');
const signInBtn = document.getElementById('signInBtn');
const loginError = document.getElementById('loginError');

// ── Turnstile ─────────────────────────────────────────────────────
// Site key is public by design. The secret key lives in Supabase
// (Authentication -> Attack Protection -> CAPTCHA), which verifies the
// token on every sign-in.
const TURNSTILE_SITE_KEY = '0x4AAAAAAFKf7na2VlMqvOUP';
let captchaToken = null;
let turnstileWidgetId = null;

function initTurnstile() {
    if (turnstileWidgetId !== null) return;
    if (!window.turnstile) { setTimeout(initTurnstile, 150); return; }
    turnstileWidgetId = window.turnstile.render('#turnstileBox', {
        sitekey: TURNSTILE_SITE_KEY,
        language: 'ar',
        theme: 'auto',
        callback: (token) => { captchaToken = token; },
        'expired-callback': () => { captchaToken = null; },
        'error-callback': () => {
            captchaToken = null;
            showLoginError('تعذّر تحميل التحقق الأمني. تحقق من الاتصال وأعد تحميل الصفحة.');
        },
    });
}

function resetCaptcha() {
    captchaToken = null;
    if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
}

function showLoginError(message) { loginError.textContent = message; loginError.hidden = false; }
function clearLoginError() { loginError.hidden = true; }

function loginErrorMessage(error) {
    const msg = error.message || '';
    if (msg === 'Invalid login credentials') return 'البريد الإلكتروني أو كلمة المرور غير صحيحة.';
    if (/email not confirmed/i.test(msg)) return 'البريد الإلكتروني غير مؤكَّد. فعّل تأكيد البريد يدوياً من Supabase → Authentication → Users.';
    if (/captcha/i.test(msg)) return 'فشل التحقق الأمني. أعد المحاولة بعد إكمال التحقق من جديد.';
    if (/rate limit/i.test(msg)) return 'محاولات كثيرة جداً. انتظر قليلاً وحاول مرة أخرى.';
    return `تعذّر تسجيل الدخول: ${msg || 'خطأ غير معروف'}`;
}

// RLS on public.admins only lets admins read that table, so a non-admin's
// query simply returns no rows.
async function isAuthorizedAdmin(userId) {
    const { data, error } = await supabase.from('admins').select('user_id').eq('user_id', userId).maybeSingle();
    if (error) throw error;
    return !!data;
}

// ── Screen switching (login <-> dashboard) ─────────────────────────

function showLogin() {
    authGate.hidden = true;
    appShell.hidden = true;
    loginView.hidden = false;
    passwordInput.value = '';
    resetCaptcha();
    initTurnstile();
}

let realtimeStarted = false;
function showApp() {
    authGate.hidden = true;
    loginView.hidden = true;
    appShell.hidden = false;
    if (!realtimeStarted) { realtimeStarted = true; startRealtime(); }
}

// ── View switching ────────────────────────────────────────────────

function showView(viewKey) {
    views.forEach((v) => { v.hidden = v.id !== `view-${viewKey}`; });
    navLinks.forEach((l) => l.classList.toggle('active', l.dataset.view === viewKey));
    window.scrollTo({ top: 0 });
}

navLinks.forEach((link) => link.addEventListener('click', () => showView(link.dataset.view)));

document.querySelectorAll('[data-goto]').forEach((el) => {
    el.addEventListener('click', () => {
        const viewKey = el.dataset.goto;
        showView(viewKey);
        const filter = el.dataset.filter;
        if (viewKey === 'orders' && filter) Orders.setOrdersFilter(filter === 'pending' ? 'pending' : filter === 'shipped' ? 'shipped' : 'all');
        if (viewKey === 'products' && filter === 'lowstock') Products.setProductsFilter({ lowStock: true });
    });
});

// ── Modal close wiring (× buttons + overlay click) ─────────────────

document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => { closeAllModals(); });
});
document.querySelectorAll('.modal-overlay').forEach((overlay) => {
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeAllModals(); });
});

// ── Login submit ────────────────────────────────────────────────────

loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearLoginError();

    const email = emailInput.value.trim();
    const password = passwordInput.value;
    if (!email || !password) return showLoginError('أدخل البريد الإلكتروني وكلمة المرور.');
    if (!captchaToken) return showLoginError('أكمل التحقق الأمني (أنا لست روبوتاً) أولاً.');

    signInBtn.disabled = true;
    signInBtn.textContent = 'جارٍ الدخول...';

    let success = false;
    try {
        const { data, error } = await supabase.auth.signInWithPassword({ email, password, options: { captchaToken } });
        if (error) { showLoginError(loginErrorMessage(error)); return; }

        if (await isAuthorizedAdmin(data.user.id)) {
            success = true;
            showApp();
            return;
        }
        await supabase.auth.signOut();
        showLoginError('هذا الحساب غير مصرّح له بالدخول إلى لوحة التحكم. تأكد من إضافة الـ UID إلى جدول admins.');
    } catch (err) {
        console.error(err);
        await supabase.auth.signOut().catch(() => {});
        showLoginError(`تعذّر التحقق من الصلاحية: ${err.message || err}`);
    } finally {
        signInBtn.disabled = false;
        signInBtn.textContent = 'تسجيل الدخول';
        resetCaptcha(); // tokens are single-use
        if (success) passwordInput.value = '';
    }
});

// ── Logout ───────────────────────────────────────────────────────

logoutBtn.addEventListener('click', async () => {
    if (!(await askConfirm('تسجيل الخروج من لوحة التحكم؟'))) return;
    await supabase.auth.signOut();
});

// ── Data loading + realtime ─────────────────────────────────────────
// Realtime only says that a table changed, so on any change we refetch
// the whole table. Simple and fine for a store this size.

async function fetchProducts() {
    const { data, error } = await supabase
        .from('products')
        .select('*, product_images(*)')
        .order('created_at', { ascending: false })
        .order('sort_order', { foreignTable: 'product_images' });
    if (error) { console.error(error); toast('تعذّر تحميل المنتجات.', 'error'); return; }
    state.products = data;
    state.ready.products = true;
    Products.renderProducts();
    Stats.renderHome();
}

async function fetchCategories() {
    const { data, error } = await supabase.from('categories').select('*').order('sort_order');
    if (error) { console.error(error); toast('تعذّر تحميل التصنيفات.', 'error'); return; }
    state.categories = data;
    state.ready.categories = true;
    Products.renderCategorySelects();
    Products.renderProducts();
}

async function fetchOrders() {
    const { data, error } = await supabase
        .from('orders')
        .select('*, order_items(*)')
        .order('created_at', { ascending: false });
    if (error) { console.error(error); toast('تعذّر تحميل الطلبات.', 'error'); return; }
    state.orders = data;
    state.ready.orders = true;
    Orders.renderOrders();
    Stats.renderHome();
    Verification.renderVerificationQueue();
}

function startRealtime() {
    fetchProducts(); fetchCategories(); fetchOrders();

    supabase.channel('admin-products')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'products' }, fetchProducts)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'product_images' }, fetchProducts)
        .subscribe();

    supabase.channel('admin-categories')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'categories' }, fetchCategories)
        .subscribe();

    supabase.channel('admin-orders')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, fetchOrders)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'order_items' }, fetchOrders)
        .subscribe();
}

// ── Boot ────────────────────────────────────────────────────────────

// Signed out (here or elsewhere): drop live subscriptions and go back to
// the login screen. Kept synchronous on purpose -- awaiting Supabase calls
// inside this callback can deadlock the auth client.
supabase.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT') {
        supabase.removeAllChannels();
        realtimeStarted = false;
        state.ready = { products: false, categories: false, orders: false };
        closeAllModals();
        showLogin();
    }
});

async function init() {
    let session = null;
    try {
        ({ data: { session } } = await supabase.auth.getSession());
        if (!session) session = await restoreSessionFromApp();
    } catch (err) { console.error(err); }

    if (!session) { showLogin(); return; }

    try {
        if (await isAuthorizedAdmin(session.user.id)) { showApp(); return; }
        await supabase.auth.signOut(); // signed in, but not an admin
    } catch (err) {
        // Network hiccup etc.: keep the saved session (don't sign out),
        // just ask the admin to log in / retry.
        console.error(err);
        showLogin();
        showLoginError('تعذّر الاتصال بالخادم. تحقق من الإنترنت ثم سجّل الدخول.');
        return;
    }
    showLogin();
}

init();

})();
