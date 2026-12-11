// ===================================================================
//  فيكس إت — app.js (v3)
//  الكلاينت بيتكلم مع الجداول اللي في schema.sql. مفيش أي كتابة مباشرة
//  على حالة الطلب: الحالة بتتغير من الدالة transition_order بس.
//  جديد في v2: إشعارات Web Push للفني (service worker + VAPID).
//  جديد في v3: جرن إشعارات جوّه التطبيق (الجرس) + صفحة أدمن للإشعار الجماعي.
// ===================================================================

import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

// ---------------------------------------------------------------
//  ثوابت لازم تفضل مطابقة لـ schema.sql
// ---------------------------------------------------------------
const CATEGORIES = [
  { id: 'electrical', label: 'كهرباء' },
  { id: 'plumbing',   label: 'سباكة' },
  { id: 'ac',         label: 'تكييف وتبريد' },
  { id: 'appliances', label: 'أجهزة منزلية' },
  { id: 'carpentry',  label: 'نجارة' },
  { id: 'painting',   label: 'نقاشة ودهانات' },
  { id: 'locks',      label: 'أقفال وأبواب' },
  { id: 'other',      label: 'حاجة تانية' },
];

const STATUS_LABELS = {
  open: 'مفتوح',
  accepted: 'اتقبل',
  in_progress: 'جاري الشغل',
  done: 'خلص',
  cancelled: 'ملغي',
};

const PHOTO_BUCKET = 'order-photos';
const MAX_PHOTOS = 3;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const SIGNED_URL_SECONDS = 3600;

const ERROR_TEXT = {
  NOT_AUTHENTICATED: 'لازم تسجل دخول الأول.',
  ORDER_NOT_FOUND: 'الطلب مش موجود.',
  ORDER_NOT_OPEN: 'الطلب ده اتقبل من فني تاني. اعمل تحديث.',
  CANNOT_ACCEPT_OWN_ORDER: 'مش ممكن تقبل طلبك انت.',
  NOT_A_TECHNICIAN: 'الحساب ده حساب عميل مش فني.',
  CATEGORY_MISMATCH: 'نوع العطل ده مش من تخصصاتك.',
  NOT_YOUR_ORDER: 'الطلب ده مش بتاعك.',
  BAD_STATUS: 'حالة الطلب اتغيرت. اعمل تحديث وجرب تاني.',
  BAD_ACTION: 'إجراء غير معروف.',
  CANNOT_CHANGE_ROLE: 'مش ممكن تغيّر نوع الحساب.',
  CUSTOMER_HAS_NO_SPECIALTIES: 'حساب العميل مالوش تخصصات.',
  CANNOT_CHANGE_ID: 'مش مسموح بتغيير الحساب.',
};

// ---------------------------------------------------------------
//  الحالة
// ---------------------------------------------------------------
let supabase = null;
let profile = null;
let swRegistration = null;
const photoUrls = new Map();   // path -> signed url

const $ = (selector) => document.querySelector(selector);

// ---------------------------------------------------------------
//  أدوات صغيرة
// ---------------------------------------------------------------
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

function categoryLabel(id) {
  const found = CATEGORIES.find((c) => c.id === id);
  return found ? found.label : id;
}

function fmtDate(iso) {
  if (!iso) return '';
  return new Intl.DateTimeFormat('ar-EG', {
    weekday: 'short', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit',
  }).format(new Date(iso));
}

function fmtRelative(iso) {
  if (!iso) return '';
  const diffSeconds = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
  const abs = Math.abs(diffSeconds);
  if (abs < 60) return 'دلوقتي';
  const rtf = new Intl.RelativeTimeFormat('ar-EG', { numeric: 'auto' });
  if (abs < 3600) return rtf.format(Math.round(diffSeconds / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diffSeconds / 3600), 'hour');
  return rtf.format(Math.round(diffSeconds / 86400), 'day');
}

let toastTimer = null;
function toast(message, kind = 'ok') {
  const box = $('#toast');
  box.textContent = message;
  box.classList.remove('hidden');
  box.classList.toggle('is-error', kind === 'error');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.add('hidden'), 4000);
}

function mapError(error) {
  if (!error) return 'حصل خطأ غير متوقع.';
  const raw = String(error.message || error.error_description || error);
  for (const [code, text] of Object.entries(ERROR_TEXT)) {
    if (raw.includes(code)) return text;
  }
  if (raw.includes('Invalid login credentials')) return 'الإيميل أو كلمة السر غلط.';
  if (raw.includes('Email not confirmed')) return 'الإيميل لسه مش متأكد. افتح إيميلك واضغط على رابط التأكيد.';
  if (raw.includes('already registered') || raw.includes('User already registered')) return 'الإيميل ده متسجل قبل كده. سجل دخول.';
  if (raw.includes('Password should be at least')) return 'كلمة السر قصيرة، لازم 6 حروف على الأقل.';
  if (raw.includes('Unable to validate email') || raw.includes('invalid format')) return 'الإيميل مش مظبوط.';
  if (raw.includes('row-level security') || raw.includes('permission denied')) return 'مش مسموح لك بالعملية دي.';
  if (raw.includes('duplicate key')) return 'الحاجة دي متسجلة بالفعل.';
  if (raw.includes('Failed to fetch') || raw.includes('fetch failed') || raw.includes('NetworkError')) {
    return 'مش قادر أوصل للسيرفر. اتأكد من النت ومن config.js.';
  }
  if (raw.includes('check constraint') || raw.includes('violates')) return 'في خانة ناقصة أو مش مظبوطة.';
  if (raw.includes('JWT') || raw.includes('Invalid API key')) return 'الإعدادات في config.js غلط. راجع الرابط والمفتاح.';
  if (raw.includes('does not exist') || raw.includes('42P01')) return 'جدول الإشعارات لسه مش موجود. لازم يتشغّل ملف push_subscriptions.sql.';
  return raw || 'حصل خطأ غير متوقع.';
}

function showView(name) {
  ['setup-view', 'auth-view', 'customer-view', 'technician-view'].forEach((id) => {
    $(`#${id}`).classList.toggle('hidden', id !== name);
  });
  const loggedIn = name === 'customer-view' || name === 'technician-view';
  $('#topbar').classList.toggle('hidden', !loggedIn);
}

function statusBadge(status) {
  return `<span class="badge badge-${esc(status)}">${esc(STATUS_LABELS[status] || status)}</span>`;
}

// ---------------------------------------------------------------
//  الصور
// ---------------------------------------------------------------
async function collectPhotoUrls(orders) {
  const paths = [];
  for (const order of orders) {
    for (const photo of order.order_photos || []) {
      if (!photoUrls.has(photo.path)) paths.push(photo.path);
    }
  }
  if (!paths.length) return;
  const { data, error } = await supabase.storage.from(PHOTO_BUCKET).createSignedUrls(paths, SIGNED_URL_SECONDS);
  if (error) return;
  for (const item of data || []) {
    if (item.signedUrl) photoUrls.set(item.path, item.signedUrl);
  }
}

function photosHtml(order) {
  const urls = (order.order_photos || []).map((p) => photoUrls.get(p.path)).filter(Boolean);
  if (!urls.length) return '';
  return `<div class="photos">${urls.map((url) => (
    `<a href="${esc(url)}" target="_blank" rel="noopener"><img src="${esc(url)}" alt="صورة الطلب" loading="lazy"></a>`
  )).join('')}</div>`;
}

async function loadProfileNames(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return {};
  const { data, error } = await supabase.from('profiles').select('id, full_name, phone').in('id', unique);
  if (error) return {};
  return Object.fromEntries((data || []).map((row) => [row.id, row]));
}

function timelineHtml(order) {
  const events = (order.order_events || []).slice()
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  if (!events.length) return '';
  const rows = events.map((e) => (
    `<li>${esc(STATUS_LABELS[e.to_status] || e.to_status)} — ${esc(fmtDate(e.created_at))}</li>`
  )).join('');
  return `<details class="timeline"><summary>سجل الطلب</summary><ul>${rows}</ul></details>`;
}

// ---------------------------------------------------------------
//  الشاشة: عميل
// ---------------------------------------------------------------
function customerCard(order, names) {
  const technician = order.technician_id ? names[order.technician_id] : null;
  const canCancel = order.status === 'open' || order.status === 'accepted';
  return `
  <article class="card">
    <div class="card-head">
      <strong>${esc(categoryLabel(order.category))}</strong>
      ${statusBadge(order.status)}
    </div>
    <p class="desc">${esc(order.description)}</p>
    <ul class="meta">
      <li><b>العنوان:</b> ${esc(order.address)}</li>
      ${order.preferred_at ? `<li><b>الوقت المطلوب:</b> ${esc(fmtDate(order.preferred_at))}</li>` : ''}
      <li><b>اتعمل:</b> ${esc(fmtRelative(order.created_at))}</li>
      ${technician ? `<li><b>الفني:</b> ${esc(technician.full_name)}${technician.phone ? ` — <a href="tel:${esc(technician.phone)}">${esc(technician.phone)}</a>` : ''}</li>` : ''}
    </ul>
    ${photosHtml(order)}
    ${timelineHtml(order)}
    ${canCancel ? `<div class="card-actions"><button class="btn btn-ghost btn-sm" data-action="cancel" data-id="${esc(order.id)}" type="button">إلغاء الطلب</button></div>` : ''}
  </article>`;
}

async function loadCustomerOrders() {
  const box = $('#customer-orders');
  box.innerHTML = '<p class="muted">بيتحمّل...</p>';
  const { data, error } = await supabase
    .from('orders')
    .select('id, category, description, address, preferred_at, status, created_at, technician_id, order_photos(path), order_events(from_status, to_status, created_at)')
    .eq('customer_id', profile.id)
    .order('created_at', { ascending: false });

  if (error) {
    box.innerHTML = '';
    toast(mapError(error), 'error');
    return;
  }
  await collectPhotoUrls(data);
  if (!data.length) {
    box.innerHTML = '<div class="empty">لسه مفيش طلبات. ابعت أول طلب من الفورم فوق.</div>';
    return;
  }
  const names = await loadProfileNames(data.map((o) => o.technician_id));
  box.innerHTML = data.map((order) => customerCard(order, names)).join('');
}

async function createOrder(event) {
  event.preventDefault();
  const errorBox = $('#order-error');
  const submit = $('#order-submit');
  errorBox.textContent = '';

  const category = $('#order-category').value;
  const description = $('#order-description').value.trim();
  if (!category) {
    errorBox.textContent = 'اختار نوع العطل الأول.';
    return;
  }
  const address = $('#order-address').value.trim();
  const preferredRaw = $('#order-preferred').value;
  const files = Array.from($('#order-photos').files || []);

  if (description.length < 10) {
    errorBox.textContent = 'اكتب وصف للعطل 10 حروف على الأقل.';
    return;
  }
  if (address.length < 5) {
    errorBox.textContent = 'اكتب العنوان بالتفصيل.';
    return;
  }
  if (files.length > MAX_PHOTOS) {
    errorBox.textContent = `أقصى عدد صور ${MAX_PHOTOS}.`;
    return;
  }
  const tooBig = files.find((file) => file.size > MAX_PHOTO_BYTES);
  if (tooBig) {
    errorBox.textContent = 'الصورة أكبر من 5 ميجا. صغّرها وجرب تاني.';
    return;
  }

  submit.disabled = true;
  submit.textContent = 'بيبعت...';

  const { data: order, error } = await supabase
    .from('orders')
    .insert({
      customer_id: profile.id,
      category,
      description,
      address,
      preferred_at: preferredRaw ? new Date(preferredRaw).toISOString() : null,
    })
    .select('id')
    .single();

  if (error) {
    submit.disabled = false;
    submit.textContent = 'ابعت الطلب';
    errorBox.textContent = mapError(error);
    return;
  }

  let failedPhotos = 0;
  for (const file of files) {
    const extension = (file.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
    const path = `${order.id}/${crypto.randomUUID()}.${extension}`;
    const { error: uploadError } = await supabase.storage
      .from(PHOTO_BUCKET)
      .upload(path, file, { contentType: file.type || 'image/jpeg', upsert: false });
    if (uploadError) {
      failedPhotos += 1;
      continue;
    }
    const { error: rowError } = await supabase.from('order_photos').insert({ order_id: order.id, path });
    if (rowError) failedPhotos += 1;
  }

  submit.disabled = false;
  submit.textContent = 'ابعت الطلب';
  event.target.reset();
  $('#order-photos-note').textContent = 'مفيش صور مختارة';
  await loadCustomerOrders();
  toast(failedPhotos ? 'الطلب اتعمل، بس فيه صورة معرفتش تترفع.' : 'الطلب اتعمل، مستنيين فني.');
}

// ---------------------------------------------------------------
//  الشاشة: فني
// ---------------------------------------------------------------
function openOrderCard(order) {
  return `
  <article class="card">
    <div class="card-head">
      <strong>${esc(categoryLabel(order.category))}</strong>
      ${statusBadge(order.status)}
    </div>
    <p class="desc">${esc(order.description)}</p>
    <ul class="meta">
      <li><b>العنوان:</b> ${esc(order.address)}</li>
      ${order.preferred_at ? `<li><b>الوقت المطلوب:</b> ${esc(fmtDate(order.preferred_at))}</li>` : ''}
      <li><b>اتعمل:</b> ${esc(fmtRelative(order.created_at))}</li>
    </ul>
    ${photosHtml(order)}
    <div class="card-actions">
      <button class="btn btn-primary btn-sm" data-action="accept" data-id="${esc(order.id)}" type="button">اقبل الطلب</button>
    </div>
  </article>`;
}

function jobCard(order, customer) {
  const buttons = [];
  if (order.status === 'accepted') {
    buttons.push(`<button class="btn btn-primary btn-sm" data-action="start" data-id="${esc(order.id)}" type="button">بدأت الشغل</button>`);
  }
  if (order.status === 'in_progress') {
    buttons.push(`<button class="btn btn-primary btn-sm" data-action="finish" data-id="${esc(order.id)}" type="button">خلصت</button>`);
  }
  if (order.status === 'accepted') {
    buttons.push(`<button class="btn btn-ghost btn-sm" data-action="cancel" data-id="${esc(order.id)}" type="button">اعتذر عن الطلب</button>`);
  }
  return `
  <article class="card">
    <div class="card-head">
      <strong>${esc(categoryLabel(order.category))}</strong>
      ${statusBadge(order.status)}
    </div>
    <p class="desc">${esc(order.description)}</p>
    <ul class="meta">
      <li><b>العنوان:</b> ${esc(order.address)}</li>
      ${order.preferred_at ? `<li><b>الوقت المطلوب:</b> ${esc(fmtDate(order.preferred_at))}</li>` : ''}
      ${customer ? `<li><b>العميل:</b> ${esc(customer.full_name)}${customer.phone ? ` — <a href="tel:${esc(customer.phone)}">${esc(customer.phone)}</a>` : ''}</li>` : ''}
    </ul>
    ${photosHtml(order)}
    ${timelineHtml(order)}
    ${buttons.length ? `<div class="card-actions">${buttons.join('')}</div>` : ''}
  </article>`;
}

async function loadOpenOrders() {
  const box = $('#tech-open-orders');
  const specialties = profile.specialties || [];
  if (!specialties.length) {
    box.innerHTML = '<div class="empty">اختار تخصصك من فوق عشان تشوف الطلبات اللي تناسبك.</div>';
    return;
  }
  box.innerHTML = '<p class="muted">بيتحمّل...</p>';
  const { data, error } = await supabase
    .from('orders')
    .select('id, category, description, address, preferred_at, created_at, status, order_photos(path)')
    .eq('status', 'open')
    .in('category', specialties)
    .order('created_at', { ascending: false })
    .limit(50);

  if (error) {
    box.innerHTML = '';
    toast(mapError(error), 'error');
    return;
  }
  await collectPhotoUrls(data);
  if (!data.length) {
    box.innerHTML = '<div class="empty">مفيش طلبات متاحة دلوقتي في تخصصك. جرّب تحديث بعد شوية.</div>';
    return;
  }
  box.innerHTML = data.map(openOrderCard).join('');
}

async function loadMyJobs() {
  const box = $('#tech-my-jobs');
  box.innerHTML = '<p class="muted">بيتحمل...</p>';
  const { data, error } = await supabase
    .from('orders')
    .select('id, category, description, address, preferred_at, created_at, status, customer_id, order_photos(path), order_events(from_status, to_status, created_at)')
    .eq('technician_id', profile.id)
    .in('status', ['accepted', 'in_progress', 'done'])
    .order('created_at', { ascending: false })
    .limit(50);

  if (error) {
    box.innerHTML = '';
    toast(mapError(error), 'error');
    return;
  }
  if (!data.length) {
    box.innerHTML = '<div class="empty">مفيش شغل ماسكه دلوقتي.</div>';
    return;
  }
  await collectPhotoUrls(data);
  const names = await loadProfileNames(data.map((o) => o.customer_id));
  box.innerHTML = data.map((order) => jobCard(order, names[order.customer_id])).join('');
}

function renderSpecialtiesForm() {
  const mine = profile.specialties || [];
  $('#tech-specialties').innerHTML = CATEGORIES.map((c) => (
    `<label class="chk"><input type="checkbox" value="${esc(c.id)}"${mine.includes(c.id) ? ' checked' : ''}> ${esc(c.label)}</label>`
  )).join('');
  $('#tech-specialties-current').textContent = mine.length
    ? mine.map(categoryLabel).join('، ')
    : 'مفيش تخصص محدد';
}

async function saveSpecialties(event) {
  event.preventDefault();
  const picked = Array.from(document.querySelectorAll('#tech-specialties input:checked')).map((i) => i.value);
  if (!picked.length) {
    toast('اختار تخصص واحد على الأقل.', 'error');
    return;
  }
  const { data, error } = await supabase
    .from('profiles')
    .update({ specialties: picked })
    .eq('id', profile.id)
    .select()
    .single();

  if (error) {
    toast(mapError(error), 'error');
    return;
  }
  profile = data;
  renderSpecialtiesForm();
  await loadOpenOrders();
  toast('التخصصات اتحدثت.');
}

// ---------------------------------------------------------------
//  تغيير حالة الطلب — من الـ RPC بس
// ---------------------------------------------------------------
const ACTION_SUCCESS = {
  accept: 'تمام، الطلب بقى باسمك. العميل شايفك دلوقتي.',
  start: 'الطلب بقى جاري الشغل.',
  finish: 'تمام، الطلب اتقفل كمكتمل.',
  cancel: 'الطلب اتلغى.',
};

async function runAction(action, id, button) {
  if (action === 'cancel' && !window.confirm('متأكد إنك عايز تلغي الطلب؟')) return;
  button.disabled = true;
  const { error } = await supabase.rpc('transition_order', { p_order_id: id, p_action: action });
  if (error) {
    toast(mapError(error), 'error');
    button.disabled = false;
    return;
  }
  toast(ACTION_SUCCESS[action] || 'تمام.');
  await refreshCurrentView();
}

async function refreshCurrentView() {
  if (!profile) return;
  if (profile.role === 'technician') {
    await Promise.all([loadOpenOrders(), loadMyJobs()]);
  } else {
    await loadCustomerOrders();
  }
}

// ---------------------------------------------------------------
//  الإشعارات (Web Push) — v2
//  المتصفح بيسأل المستخدم مرة واحدة بس، وبزرار من شاشة الفني.
//  الاشتراك بيتحفظ في جدول push_subscriptions، والسيرفر (Edge Function)
//  هو اللي بيبعت الإشعار. مفيش أي مفتاح سري هنا.
// ---------------------------------------------------------------
const PUSH_SUPPORT = (() => {
  const hasServiceWorker = 'serviceWorker' in navigator;
  const hasPush = 'PushManager' in window;
  const hasNotification = 'Notification' in window;
  const ua = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
    || navigator.standalone === true;
  return {
    hasApi: hasServiceWorker && hasPush && hasNotification,
    isIOS,
    standalone,
    get usable() { return this.hasApi && (!this.isIOS || this.standalone); },
  };
})();

// المفتاح العام بتاع الإشعارات بييجي من الداتابيز (الدالة بتعمله أول مرة
// لوحده). مش موجود في أي ملف، ومفيش أي مفتاح خاص هنا خالص.
let vapidKeyPromise = null;
async function getVapidPublicKey() {
  if (!vapidKeyPromise) {
    vapidKeyPromise = (async () => {
      try {
        const { data, error } = await supabase.rpc('get_vapid_public_key');
        if (!error && typeof data === 'string' && data.length > 20) return data;
      } catch (error) {
        // نكمل على الطريقة التانية.
      }
      try {
        const response = await fetch(`${SUPABASE_URL}/functions/v1/notify-new-order?action=public-key`);
        if (!response.ok) return null;
        const payload = await response.json();
        return typeof payload.publicKey === 'string' ? payload.publicKey : null;
      } catch (error) {
        return null;
      }
    })();
  }
  const key = await vapidKeyPromise;
  if (!key) vapidKeyPromise = null;   // نحاول تاني في المرة الجاية
  return key;
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    swRegistration = await navigator.serviceWorker.register('sw.js');
    return swRegistration;
  } catch (error) {
    return null;
  }
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

async function readyRegistration() {
  if (swRegistration) return swRegistration;
  const registration = await withTimeout(navigator.serviceWorker.ready, 3000);
  return registration || null;
}

async function currentPushSubscription() {
  try {
    const registration = await readyRegistration();
    if (!registration) return null;
    return await registration.pushManager.getSubscription();
  } catch (error) {
    return null;
  }
}

async function savePushSubscription(subscription, silent = false) {
  if (!supabase || !profile || !subscription) return false;
  const json = subscription.toJSON ? subscription.toJSON() : subscription;
  const keys = json.keys || {};
  if (!json.endpoint || !keys.p256dh || !keys.auth) return false;
  const { error } = await supabase.from('push_subscriptions').upsert({
    user_id: profile.id,
    endpoint: json.endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    created_at: new Date().toISOString(),
  }, { onConflict: 'user_id,endpoint' });
  if (error) {
    if (!silent) toast(mapError(error), 'error');
    return false;
  }
  return true;
}

async function deletePushRow(endpoint) {
  if (!supabase || !profile || !endpoint) return;
  await supabase.from('push_subscriptions').delete().eq('user_id', profile.id).eq('endpoint', endpoint);
}

function pushHint() {
  if (!PUSH_SUPPORT.hasApi) {
    return 'المتصفح ده مش بيدعم الإشعارات. جرّب Chrome على أندرويد، أو على الآيفون ضيف التطبيق للشاشة الرئيسية الأول.';
  }
  if (PUSH_SUPPORT.isIOS && !PUSH_SUPPORT.standalone) {
    return 'على الآيفون: من Safari اضغط زرار المشاركة ← «إضافة إلى الشاشة الرئيسية»، وبعدها افتح «فيكس إت» من الأيقونة اللي على الشاشة وفعّل الإشعارات من هنا.';
  }
  if (Notification.permission === 'denied') {
    return 'الإشعارات مقفولة من إعدادات المتصفح. افتح إعدادات الموقع في المتصفح واسمح بالإشعارات، وبعدين اعمل تحديث للصفحة.';
  }
  return 'فعّل الإشعارات عشان تعرف بالطلبات الجديدة من غير ما تفضل تفتح التطبيق.';
}

async function renderPushState() {
  const stateBox = $('#notif-state');
  if (!stateBox) return;
  const enableBtn = $('#notif-enable');
  const disableBtn = $('#notif-disable');
  const hintBox = $('#notif-hint');

  const supported = PUSH_SUPPORT.usable;
  const permission = PUSH_SUPPORT.hasApi ? Notification.permission : 'default';
  const subscription = supported && permission === 'granted' ? await currentPushSubscription() : null;
  const on = Boolean(subscription) && permission === 'granted';

  stateBox.textContent = on ? 'مفعّلة' : 'مقفولة';
  stateBox.classList.toggle('is-on', on);
  stateBox.classList.toggle('is-off', !on);
  hintBox.textContent = on
    ? 'هيوصلك تنبيه على الموبايل أول ما ينزل طلب في تخصصك.'
    : pushHint();
  enableBtn.classList.toggle('hidden', on || !supported || permission === 'denied');
  disableBtn.classList.toggle('hidden', !on);
}

async function enablePush() {
  if (!profile || profile.role !== 'technician') return;
  if (!PUSH_SUPPORT.usable) {
    toast(pushHint(), 'error');
    await renderPushState();
    return;
  }
  const button = $('#notif-enable');
  button.disabled = true;
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      await renderPushState();
      toast('الإشعارات لسه مقفولة. لازم تسمح للمتصفح الأول.', 'error');
      return;
    }
    const publicKey = await getVapidPublicKey();
    if (!publicKey) {
      toast('الإشعارات لسه مش متظبطة على السيرفر. جرّب تاني بعد شوية.', 'error');
      return;
    }
    const registration = await readyRegistration();
    if (!registration) {
      toast('الإشعارات مش جاهزة على المتصفح ده. اعمل تحديث للصفحة وجرب تاني.', 'error');
      return;
    }
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }
    const saved = await savePushSubscription(subscription);
    await renderPushState();
    if (saved) toast('الإشعارات اتفعلت. هتوصلك أول ما يجي طلب في تخصصك.');
  } catch (error) {
    toast('مش قادر أفعّل الإشعارات على المتصفح ده.', 'error');
  } finally {
    button.disabled = false;
  }
}

async function disablePush() {
  try {
    const subscription = await currentPushSubscription();
    if (subscription) {
      await deletePushRow(subscription.endpoint);
      await subscription.unsubscribe();
    }
  } catch (error) {
    // لو فشل، بنكمل عادي — الحالة هتظهر مقفولة تحت.
  }
  await renderPushState();
  toast('الإشعارات اتقفلت.');
}

// بيتنادى مع كل دخول: لو الإشعارات مسموحة، بيتأكد إن الاشتراك متسجل
// (بيمسك حالة تغيّر الاشتراك من المتصفح من غير ما يزعج المستخدم).
async function syncPushOnBoot() {
  if (!profile || profile.role !== 'technician') return;
  if (!PUSH_SUPPORT.usable || Notification.permission !== 'granted') return;
  try {
    const publicKey = await getVapidPublicKey();
    if (!publicKey) return;
    const registration = await readyRegistration();
    if (!registration) return;
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }
    await savePushSubscription(subscription, true);
  } catch (error) {
    // صامت: الزرار في الشاشة هو اللي بيوري المشكلة لو فيه مشكلة.
  }
}

// ---------------------------------------------------------------
//  جرن الإشعارات جوّه التطبيق — v3
//  كل إشعار بيتسجل في جدول notifications، والجرس بيعرضهم.
// ---------------------------------------------------------------
let notifications = [];
let notifPoll = null;

function notifItemHtml(row) {
  const unread = !row.read_at;
  return `
    <div class="notif-item ${unread ? 'is-unread' : ''}">
      <div class="notif-item-top">
        <strong>${esc(row.title)}</strong>
        <span class="notif-when">${esc(fmtRelative(row.created_at))}</span>
      </div>
      <p class="notif-body">${esc(row.body)}</p>
    </div>`;
}

function renderNotifs() {
  const badge = $('#bell-count');
  if (badge) {
    const unread = notifications.filter((row) => !row.read_at).length;
    badge.textContent = unread > 9 ? '9+' : String(unread);
    badge.classList.toggle('hidden', unread === 0);
  }
  const list = $('#notif-list');
  if (!list) return;
  if (!notifications.length) {
    list.innerHTML = '<p class="muted notif-empty">مفيش إشعارات لحد دلوقتي.</p>';
    return;
  }
  list.innerHTML = notifications.map(notifItemHtml).join('');
}

async function loadNotifications() {
  if (!profile) return;
  const { data, error } = await supabase
    .from('notifications')
    .select('id,title,body,kind,order_id,read_at,created_at')
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) return;
  notifications = data || [];
  renderNotifs();
}

function openNotifs() {
  $('#notif-drawer').classList.remove('hidden');
  loadNotifications();
}

function closeNotifs() {
  $('#notif-drawer').classList.add('hidden');
}

async function markAllNotifsRead() {
  const ids = notifications.filter((row) => !row.read_at).map((row) => row.id);
  if (!ids.length) {
    closeNotifs();
    return;
  }
  const stamp = new Date().toISOString();
  const { error } = await supabase.from('notifications').update({ read_at: stamp }).in('id', ids);
  if (error) {
    toast(mapError(error), 'error');
    return;
  }
  notifications = notifications.map((row) => (row.read_at ? row : { ...row, read_at: stamp }));
  renderNotifs();
  closeNotifs();
}

function startNotifPolling() {
  if (notifPoll) clearInterval(notifPoll);
  notifPoll = setInterval(() => {
    if (document.hidden) return;
    loadNotifications().catch(() => {});
  }, 60000);
}

// ---------------------------------------------------------------
//  الأدمن: إشعار جماعي
// ---------------------------------------------------------------
async function sendBroadcast(event) {
  event.preventDefault();
  const button = $('#broadcast-submit');
  const errorBox = $('#broadcast-error');
  const title = $('#broadcast-title').value.trim();
  const body = $('#broadcast-body').value.trim();
  const audience = $('#broadcast-audience').value;

  errorBox.textContent = '';
  if (title.length < 2 || body.length < 2) {
    errorBox.textContent = 'اكتب عنوان ورسالة.';
    return;
  }

  button.disabled = true;
  button.textContent = 'بيبعت...';
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const response = await fetch(`${SUPABASE_URL}/functions/v1/smart-responder?action=broadcast`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session ? session.access_token : ''}`,
      },
      body: JSON.stringify({ title, body, audience }),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result || !result.ok) {
      errorBox.textContent = (result && result.error === 'not_admin')
        ? 'الحساب ده مش أدمن.'
        : 'الارسال مكنش ناجح، جرب تاني.';
      return;
    }
    toast(`اتبعت لـ ${result.users} حساب — ${result.sent} إشعار وصل.`);
    $('#broadcast-title').value = '';
    $('#broadcast-body').value = '';
  } catch (error) {
    errorBox.textContent = 'الشبكة مش مظبوطة، جرب تاني.';
  } finally {
    button.disabled = false;
    button.textContent = 'ابعت';
  }
}

// ---------------------------------------------------------------
//  الدخول والتسجيل
// ---------------------------------------------------------------
function switchTab(name) {
  const isSignin = name === 'signin';
  $('#tab-signin').classList.toggle('active', isSignin);
  $('#tab-signup').classList.toggle('active', !isSignin);
  $('#pane-signin').classList.toggle('hidden', !isSignin);
  $('#pane-signup').classList.toggle('hidden', isSignin);
}

function selectedSignupRole() {
  const checked = document.querySelector('input[name="signup-role"]:checked');
  return checked ? checked.value : 'customer';
}

function renderSignupSpecialties() {
  $('#signup-specialties').innerHTML = CATEGORIES.map((c) => (
    `<label class="chk"><input type="checkbox" value="${esc(c.id)}"> ${esc(c.label)}</label>`
  )).join('');
}

async function signIn(event) {
  event.preventDefault();
  const errorBox = $('#signin-error');
  const submit = $('#signin-submit');
  errorBox.textContent = '';

  const email = $('#signin-email').value.trim();
  const password = $('#signin-password').value;

  if (!email || !password) {
    errorBox.textContent = 'اكتب الإيميل وكلمة السر.';
    return;
  }

  submit.disabled = true;
  submit.textContent = 'بيدخل...';
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  submit.disabled = false;
  submit.textContent = 'دخول';

  if (error) {
    errorBox.textContent = mapError(error);
    return;
  }
  await boot();
}

async function signUp(event) {
  event.preventDefault();
  const errorBox = $('#signup-error');
  const submit = $('#signup-submit');
  errorBox.textContent = '';

  const fullName = $('#signup-name').value.trim();
  const email = $('#signup-email').value.trim();
  const password = $('#signup-password').value;
  const phoneRaw = $('#signup-phone').value.trim();
  const role = selectedSignupRole();

  if (fullName.length < 2) {
    errorBox.textContent = 'اكتب اسمك.';
    return;
  }
  if (!email) {
    errorBox.textContent = 'اكتب الإيميل.';
    return;
  }
  if (password.length < 6) {
    errorBox.textContent = 'كلمة السر 6 حروف على الأقل.';
    return;
  }
  const phone = phoneRaw ? phoneRaw.replace(/[\s-]/g, '') : null;
  if (phone && !/^\+?[0-9]{8,15}$/.test(phone)) {
    errorBox.textContent = 'رقم الموبايل مش مظبوط. اكتبه زي 01012345678.';
    return;
  }

  const specialties = role === 'technician'
    ? Array.from(document.querySelectorAll('#signup-specialties input:checked')).map((i) => i.value)
    : [];
  if (role === 'technician' && !specialties.length) {
    errorBox.textContent = 'اختار تخصص واحد على الأقل للفني.';
    return;
  }

  submit.disabled = true;
  submit.textContent = 'بيعمل الحساب...';
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: { data: { full_name: fullName, phone, role, specialties } },
  });
  submit.disabled = false;
  submit.textContent = 'اعمل الحساب';

  if (error) {
    errorBox.textContent = mapError(error);
    return;
  }
  if (!data.session) {
    toast('اتعمل الحساب. افتح إيميلك، اضغط على رابط التأكيد، وبعدها سجل دخول.');
    switchTab('signin');
    return;
  }
  await boot();
}

async function signOut() {
  // نشيل اشتراك الإشعارات بتاع الحساب ده قبل الخروج،
  // عشان محدش تاني على نفس الجهاز يوصله إشعارات حد تاني.
  try {
    const subscription = await currentPushSubscription();
    if (subscription) {
      await deletePushRow(subscription.endpoint);
      await subscription.unsubscribe();
    }
  } catch (error) {
    // مش مشكلة، بنكمل خروج.
  }
  await supabase.auth.signOut();
  profile = null;
  photoUrls.clear();
  notifications = [];
  if (notifPoll) clearInterval(notifPoll);
  notifPoll = null;
  $('#bell-count').classList.add('hidden');
  $('#admin-card').classList.add('hidden');
  closeNotifs();
  showView('auth-view');
}

// ---------------------------------------------------------------
//  الإقلاع
// ---------------------------------------------------------------
async function boot() {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    profile = null;
    showView('auth-view');
    return;
  }

  const { data, error } = await supabase.from('profiles').select('*').eq('id', session.user.id).maybeSingle();
  if (error) {
    toast(mapError(error), 'error');
    showView('auth-view');
    return;
  }
  if (!data) {
    await supabase.auth.signOut();
    toast('الحساب مش مكتمل. اعمل حساب جديد.', 'error');
    showView('auth-view');
    return;
  }

  profile = data;
  $('#user-name').textContent = profile.full_name;
  $('#user-role').textContent = profile.role === 'technician' ? 'فني' : 'عميل';

  if (profile.role === 'technician') {
    renderSpecialtiesForm();
    showView('technician-view');
    await Promise.all([loadOpenOrders(), loadMyJobs()]);
    renderPushState().catch(() => {});
    syncPushOnBoot().then(() => renderPushState()).catch(() => {});
  } else {
    showView('customer-view');
    await loadCustomerOrders();
  }

  if (profile.is_admin) $('#admin-card').classList.remove('hidden');
  loadNotifications().catch(() => {});
  startNotifPolling();
}

// ---------------------------------------------------------------
//  الأحداث
// ---------------------------------------------------------------
function wireEvents() {
  $('#tab-signin').addEventListener('click', () => switchTab('signin'));
  $('#tab-signup').addEventListener('click', () => switchTab('signup'));
  $('#form-signin').addEventListener('submit', signIn);
  $('#form-signup').addEventListener('submit', signUp);
  $('#btn-signout').addEventListener('click', signOut);
  $('#form-new-order').addEventListener('submit', createOrder);
  $('#form-specialties').addEventListener('submit', saveSpecialties);
  $('#notif-enable').addEventListener('click', enablePush);
  $('#notif-disable').addEventListener('click', disablePush);
  $('#btn-bell').addEventListener('click', openNotifs);
  $('#notif-mark-read').addEventListener('click', markAllNotifsRead);
  $('#form-broadcast').addEventListener('submit', sendBroadcast);
  document.querySelectorAll('[data-action="close-notifs"]').forEach((el) => {
    el.addEventListener('click', closeNotifs);
  });

  $('#order-photos').addEventListener('change', () => {
    const count = ($('#order-photos').files || []).length;
    $('#order-photos-note').textContent = count ? `${count} صورة مختارة` : 'مفيش صور مختارة';
  });

  document.querySelectorAll('input[name="signup-role"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      $('#signup-specialties-box').classList.toggle('hidden', selectedSignupRole() !== 'technician');
    });
  });

  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const action = button.dataset.action;
    if (action === 'refresh') {
      refreshCurrentView();
      return;
    }
    if (['accept', 'start', 'finish', 'cancel'].includes(action)) {
      runAction(action, button.dataset.id, button);
    }
  });

  // الـ service worker بيبلغنا لو المتصفح جدّد الاشتراك لوحده.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      const data = event.data || {};
      if (data.type !== 'push-subscription-changed') return;
      if (!profile || profile.role !== 'technician') return;
      savePushSubscription(data.subscription, true).then(renderPushState);
    });
  }
}

// ---------------------------------------------------------------
//  تشغيل
// ---------------------------------------------------------------
function start() {
  const notConfigured = !SUPABASE_URL
    || !SUPABASE_ANON_KEY
    || SUPABASE_URL.includes('YOUR-')
    || SUPABASE_ANON_KEY.includes('YOUR-');

  if (notConfigured) {
    showView('setup-view');
    return;
  }

  supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

  $('#order-category').innerHTML = '<option value="">اختار نوع العطل</option>' + CATEGORIES.map((c) => (
    `<option value="${esc(c.id)}">${esc(c.label)}</option>`
  )).join('');
  renderSignupSpecialties();
  wireEvents();
  registerServiceWorker();

  supabase.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT') {
      profile = null;
      photoUrls.clear();
      showView('auth-view');
    }
  });

  boot();
}

start();
