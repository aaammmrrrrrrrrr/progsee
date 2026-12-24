// ===================================================================
//  فيكس إت — app.js (v3)
//  الكلاينت بيتكلم مع الجداول اللي في schema.sql. مفيش أي كتابة مباشرة
//  على حالة الطلب: الحالة بتتغير من الدالة transition_order بس.
//  جديد في v2: إشعارات Web Push للفني (service worker + VAPID).
//  جديد في v3: جرن إشعارات جوّه التطبيق (الجرس) + صفحة أدمن للإشعار الجماعي.
// ===================================================================

// مكتبة سوبابيز بقت محلية (supabase.js) بدل الـ CDN،
// عشان التطبيق يفتح حتى لو الشبكة بطيئة أو الـ CDN مقفول.
const { createClient } = window.supabase;
if (!createClient) {
  document.body.innerHTML = '<p style="padding:2rem;font-family:sans-serif">مكتبة سوبابيز مش اتحمّلت. اتأكد إن ملف supabase.js موجود جنب index.html.</p>';
  throw new Error('supabase.js missing');
}
import { SUPABASE_URL, SUPABASE_ANON_KEY, GEO_AUTOFILL } from './config.js';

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
  open: 'بانتظار التنفيذ',
  accepted: 'اتقبل',
  in_progress: 'قيد التنفيذ',
  done: 'تم التنفيذ',
  cancelled: 'ملغي',
};

const PHOTO_BUCKET = 'order-photos';
// صور الفنيين: bucket خاص، والمسار بيتخزن في profiles.avatar_path
const AVATAR_BUCKET = 'avatars';
const AVATAR_URL_SECONDS = 3600;
const AVATAR_MAX_PX = 512;
// صورة الفني مطلوبة، وبنرفض الصور الصغيرة أو اللي مش صور
const AVATAR_MIN_PX = 200;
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
// v461 — كاش لبيانات الفنيين: نفس الفني بيتقرا مرة واحدة في الجلسة بدل كل مرة يتفتح فيها طلب.
const techProfileCache = new Map();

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
  if (found) return found.label;
  const hit = specialtyChoices().find((sp) => sp.slug === id);
  return hit ? hit.name : 'طلب';
}

// التخصصات بقت جاية من الداتابيز (service_categories): أول مستوى تحت
// صيانة/تركيب. لو الداتابيز لسه ما اتحمّلتش، بنرجع للقايمة القديمة.
// v416 — كل تخصصات الفني (18) بترتيب شبكة تخصصات العميل، مش بس اللي موجود في الداتابيز.
// السلاج بيفضل زي ما الداتابيز بترجّعه لو التخصص موجود، وغير كده بنستخدم الاسم العربي نفسه
// (نفس شكل سلاجات service_categories) عشان المطابقة بين طلب العميل وتخصص الفني تفضل مظبوطة.
function specialtyChoices() {
  // v648 — شيبس تسجيل الفني بتاخد كل التخصصات اللي في الجدول (حتى لو is_active = false)،
  // عشان مايغيبش تخصص من الشاشة. كتالوج العميل و«قريباً» بيفضلوا على النشط بس.
  const cats = (catalog.allCategories && catalog.allCategories.length ? catalog.allCategories : catalog.categories) || [];
  const rootIds = new Set(cats.filter((c) => !c.parent_id).map((c) => c.id));
  const bySlug = new Map();
  const byName = new Map();
  cats.forEach((c) => {
    if (!c.parent_id || !rootIds.has(c.parent_id)) return;
    // الـ id في الداتابيز شكله صيانة/دش، والطلب بيتخزن بآخر جزء بس (دش).
    const slug = String(c.id).split('/').pop();
    if (!slug || bySlug.has(slug)) return;
    bySlug.set(slug, { slug, name: c.name });
    const key = normAr(c.name);
    if (key && !byName.has(key)) byName.set(key, { slug, name: c.name });
  });
  // v645 — ممنوع نرجّع الاسم العربي كقيمة: الداتابيز بترفض أي تخصص مش من قايمتها
  // (profiles_specialties_check)، وكانت دي سبب «في خانة ناقصة أو مش مظبوطة».
  const byLoose = (label) => {
    const key = normAr(label);
    if (!key) return null;
    const hits = [];
    bySlug.forEach((item, slug) => {
      const dbKey = normAr(item.name);
      if (!dbKey) return;
      if (dbKey === key || dbKey.indexOf(key) !== -1 || key.indexOf(dbKey) !== -1) hits.push({ slug, name: item.name });
    });
    return hits.length === 1 ? hits[0] : null;
  };
  const full = [];
  SPECIALTIES.forEach(({ label }) => {
    const hit = bySlug.get(label) || byName.get(normAr(label)) || byLoose(label);
    if (hit) full.push({ slug: hit.slug, name: label });
  });
  // أي تخصص في الداتابيز مش في القايمة بيتحط في الآخر بدل ما يضيع
  const have = new Set(full.map((item) => item.slug));
  bySlug.forEach((item, slug) => {
    if (have.has(slug)) return;
    have.add(slug);
    full.push({ slug, name: item.name });
  });
  return full;
}

function fmtDate(iso) {
  if (!iso) return '';
  return new Intl.DateTimeFormat('ar-EG', {
    weekday: 'short', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit',
  }).format(new Date(iso));
}

const AR_WEEKDAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

// موعد الزيارة النهارده أو بكرة بس، والتاريخ الحقيقي بيتخزن في order_offers.visit_date.
function dayAt(offset) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  const n = Number(offset);
  d.setDate(d.getDate() + (Number.isFinite(n) ? n : 0));
  return d;
}

function isoDay(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function visitDateFor(day) {
  return isoDay(dayAt(day));
}

// تلات اختيارات: انهارده / بكرة / بعده، واسم اليوم بيتحسب من التاريخ كل مرة.
function visitChoiceLabel(day) {
  const d = dayAt(day);
  return `${visitShortLabel(day)} ${AR_WEEKDAYS[d.getDay()]}`;
}

function parseIsoDay(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
}

// «النهارده الثلاثاء» / «بكرة الأربعاء» / «الخميس 18 ديسمبر» لأي تاريخ تاني.
function visitLabel(value) {
  const d = parseIsoDay(value);
  if (!d) return '';
  const iso = isoDay(d);
  if (iso === isoDay(dayAt(0))) return `النهارده ${AR_WEEKDAYS[d.getDay()]}`;
  if (iso === isoDay(dayAt(1))) return `بكرة ${AR_WEEKDAYS[d.getDay()]}`;
  const rest = new Intl.DateTimeFormat('ar-EG', { day: 'numeric', month: 'long' }).format(d);
  return `${AR_WEEKDAYS[d.getDay()]} ${rest}`;
}

// عمود visit_date ممكن يكون لسه مش متضاف في قاعدة البيانات، فالتطبيق يفضل شغال من غيره.
function isMissingVisitColumn(error) {
  if (!error) return false;
  const msg = String(error.message || '');
  return error.code === '42703' || (msg.includes('visit_date') && msg.toLowerCase().includes('column'));
}

// محافظة ومدينة الفني من كتالوج المناطق اللي التطبيق حمّله بالفعل.
function techAreaLabel(t) {
  if (!t) return '';
  const area = t.area_id == null ? null : (catalog.areas || []).find((a) => String(a.id) === String(t.area_id));
  const govId = t.governorate_id ?? area?.governorate_id;
  const gov = govId == null ? null : (catalog.governorates || []).find((g) => String(g.id) === String(govId));
  const areaName = area && String(area.governorate_id) === String(govId) ? area.name : '';
  return [gov?.name, areaName].filter(Boolean).join('، ');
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
  const msg = $('#toast-msg');
  if (msg) msg.textContent = message; else box.textContent = message;
  box.classList.remove('hidden');
  box.classList.toggle('is-error', kind === 'error');
  document.body.classList.add('toast-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    box.classList.add('hidden');
    document.body.classList.remove('toast-on');
  }, 4000);
}

// كل رسالة خطأ بتظهر في بيل اللوجو فوق، مش تحت
function setErr(box, message) {
  const el = typeof box === 'string' ? $(box) : box;
  if (el) el.textContent = message || '';
  if (message) toast(message, 'error');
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

// «رجوع» ملهوش لازمة في الصفحة الرئيسية للعميل أو للفني — بيفضل مكانه ومقفول
// v487 — «رجوع» في وضع الفني: مقفول على شاشة الفني الرئيسية («الطلبات») وبيشتغل
// بس لما يكون فيه شاشة فنية أعمق (تفاصيل طلب) يرجع منها
function techBackDead() {
  if (!isTechMode() || !isTechScreen()) return false;
  const detail = document.getElementById('tech-order-detail-view');
  const detailOpen = !!(detail && !detail.classList.contains('hidden'));
  return !detailOpen;
}

function isBackDead() {
  if (techBackDead()) return true;
  const cv = document.getElementById('customer-view');
  const dv = document.getElementById('dash-view');
  if (cv && !cv.classList.contains('hidden') && dv && !dv.classList.contains('hidden')) return true;
  // v470 — «رجوع» مبقاش بيقفل في شاشة الفني: لو مفيش خطوة قبلها بيرجع للرئيسية (navBack)
  // آخر خطوة في وضع العميل: مفيش شاشة ورا (الفل لو مفتوح ليه رجوع لوحده)
  const flowEl = document.getElementById('order-flow');
  const flowOpen = !!(flowEl && !flowEl.classList.contains('hidden'));
  if (cv && !cv.classList.contains('hidden') && !flowOpen && navHistory.length <= 1) return true;
  return false;
}

// v438 — الشاشة الإدارية الظاهرة فعلاً على الشاشة (مش من سجل التنقل).
const ADMIN_SCREEN_IDS = ['admin-home', 'admin-settings', 'admin-orders', 'admin-areas', 'admin-messages', 'admin-technicians', 'admin-customers', 'admin-banned', 'admin-detail'];
function currentAdminScreen() {
  const shown = ADMIN_SCREEN_IDS.filter((id) => {
    const el = document.getElementById(id);
    return !!(el && !el.classList.contains('hidden'));
  });
  const other = shown.find((id) => id !== 'admin-home');
  return other || 'admin-home';
}

function syncBackBtn() {
  const back = document.querySelector('#bottom-nav [data-nav="back"]');
  if (!back) return;
  // نفس سلوك الفني والعميل: جوه لوحة الإدارة «رجوع» بيرجع شاشة ورا شاشة،
  // وعلى شاشة اللوحة الرئيسية بيبقى مقفول — مش بيخرج من اللوحة للرئيسية
  back.classList.remove('hidden');
  // v438 — بيتقفل بس على شاشة اللوحة نفسها. أي شاشة إدارية ظاهرة يبقى «رجوع» شغال،
  // حتى لو الشاشة دي مفتوحة من غير ما تتسجل في السجل (بعد ريفريش أو رجوع من تفاصيل)
  const adminHomeOnly = adminActive && adminStack.length <= 1 && currentAdminScreen() === 'admin-home';
  back.classList.toggle('is-off', adminActive ? adminHomeOnly : isBackDead());
}

function showView(name) {
  hideBusy();
  ['setup-view', 'auth-view', 'admin-auth-view', 'customer-view', 'technician-view', 'admin-view'].forEach((id) => {
    $(`#${id}`).classList.toggle('hidden', id !== name);
  });
  const loggedIn = name === 'customer-view' || name === 'technician-view' || name === 'admin-view';
  $('#topbar').classList.toggle('hidden', !(loggedIn || name === 'auth-view' || name === 'admin-auth-view'));
  document.body.classList.toggle('on-home', name === 'customer-view');
  if (name !== 'customer-view') document.body.classList.remove('on-home');
  document.body.classList.toggle('is-auth', name === 'auth-view' || name === 'admin-auth-view');
  const signoutBtn = $('#btn-signout');
  if (signoutBtn) signoutBtn.classList.toggle('hidden', !profile);
  if (name === 'auth-view' || name === 'admin-auth-view' || name === 'technician-view' || name === 'admin-view') {
    $('#bottom-nav').classList.remove('hidden');
    document.body.classList.add('has-nav');
    padForNav();
  }
  syncBackBtn();
  if (typeof layoutAuthBottom === 'function') layoutAuthBottom();
}

function isTechScreen() {
  const v = $('#technician-view');
  return !!(v && !v.classList.contains('hidden'));
}

// ---------------------------------------------------------------
//  سجل التنقل — زر «رجوع» بيرجع خطوة خطوة، مش للصفحة الأولى على طول
// ---------------------------------------------------------------
let navHistory = ['home'];
let suppressNavPush = false;

// سجل شاشات الإدارة: «رجوع» اللي تحت بيرجع شاشة ورا شاشة، ولما نوصل لأول شاشة
// جوه اللوحة (لوحة الإدارة نفسها) الزرار بيفضل مكانه بس مقفول ومش بيتضغط.
let adminActive = false;
let adminStack = [{ screen: 'admin-home' }];
let adminSilentNav = false;

function pushNav(state) {
  if (suppressNavPush) return;
  // v589 — بنحفظ الشاشة عشان الفتح الجاي يرجع لنفس المكان
  saveLastScreen({ screen: state });
  if (navHistory[navHistory.length - 1] === state) return;
  navHistory.push(state);
  if (navHistory.length > 40) navHistory.shift();
}

function resetNav(state) {
  navHistory = [state];
}

const TECH_TAB_LISTS = { open: 'tech-open-orders', offers: 'tech-my-offers', active: 'tech-active-orders', done: 'tech-done-orders' };

// v467 — الشريط بقى ظاهر دايمًا، فمفيش «شاشة قايمة»: الدخول بيفتح أول دايرة «طلبات»
function showTechMenu() {
  applyTechTab('open');
}

function applyTechTab(key) {
  // v617 — تبديل التاب = خروج من الشاشة اللي عليها النقط
  if (lastTechTab && lastTechTab !== key) flushPendingReads();
  lastTechTab = key;
  hideTechOrderDetail();
  const menu = document.getElementById('tech-orders-menu');
  if (menu) menu.classList.remove('hidden');
  Object.entries(TECH_TAB_LISTS).forEach(([k, id]) => {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('hidden', k !== key);
  });
  // v467 — الدايرة المفتوحة بتتعلم، وباقي الدواير بتترجع عادي
  document.querySelectorAll('#tech-orders-menu [data-tech-tab]').forEach((btn) => {
    const on = btn.dataset.techTab === key;
    btn.classList.toggle('is-open', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  // v466 — «عروضي» بتتحمّل أول ما تتفتح
  if (key === 'offers') loadMyOffers().catch(() => {});
  if (typeof syncBackBtn === 'function') syncBackBtn();
}

function restoreNav(state) {
  suppressNavPush = true;
  try {
    const name = String(state);
    if (name === 'admin') {
      showView('admin-view');
    } else if (name.indexOf('techorder:') === 0) {
      showView('technician-view');
      const backId = name.slice(10);
      // v568 — لو راجعين من صفحة بيانات العميل، نرجّع نفس الخانة اللي كان واقف عليها
      const backStep = (custProfileReturnStep >= 0 && String(techDetailOrderId) === String(backId)) ? custProfileReturnStep : undefined;
      openTechOrderDetail(backId, backStep);
      custProfileReturnStep = -1;
    } else if (name === 'tech' || name.indexOf('tech:') === 0) {
      showView('technician-view');
      if (name.indexOf('tech:') === 0) applyTechTab(name.slice(5)); else showTechMenu();
    } else if (name.indexOf('orders:') === 0) {
      ordersFilter = name.slice(7);
      showView('customer-view');
      showHomePart('orders');
    } else if (name.indexOf('techprofile:') === 0) {
      techProfileId = name.slice(11);
      showView('customer-view');
      showHomePart('techprofile');
    } else if (name.indexOf('custprofile:') === 0) {
      custProfileId = name.slice(12);
      showView('customer-view');
      showHomePart('custprofile');
    } else if (name.indexOf('order:') === 0) {
      // v616 — رجوع بالتاريخ لنفس الطلب: زيارة جديدة، فالنقطة بتتحسب من جديد
      offerCauseVisit = { id: '', on: false };
      detailOrderId = name.slice(6);
      showView('customer-view');
      showHomePart('order');
    } else {
      if (name === 'orders') ordersFilter = 'all';
      showView('customer-view');
      showHomePart(name);
    }
  } finally {
    suppressNavPush = false;
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// v589 — التطبيق بيفتح على آخر شاشة كان فيها بدل ما يبدأ من الأول كل مرة
function lastScreenKey() {
  const uid = profile && profile.id ? String(profile.id) : '';
  return uid ? `fixit-last-screen:${uid}` : '';
}

function readLastScreen() {
  const key = lastScreenKey();
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (!saved || !saved.screen) return null;
    // لوحة قديمة أكتر من ١٢ ساعة بنرميها
    if (saved.at && Date.now() - Number(saved.at) > 12 * 3600 * 1000) return null;
    return saved;
  } catch (e) { return null; }
}

function saveLastScreen(patch) {
  const key = lastScreenKey();
  if (!key) return;
  try {
    const next = Object.assign({}, readLastScreen() || {}, patch, { at: Date.now() });
    localStorage.setItem(key, JSON.stringify(next));
  } catch (e) { /* ignore */ }
}

function clearLastScreen() {
  const key = lastScreenKey();
  if (!key) return;
  try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
}

// اللي اتكتب في فورم الطلب لحد دلوقتي (شرائح + خانات)
function snapshotFormValues() {
  const out = {};
  document.querySelectorAll('#flow-form [data-chip-group]').forEach((group) => {
    const on = group.querySelector('.chip.is-on');
    const key = group.getAttribute('data-chip-group');
    if (on && key && on.dataset.chip) out[key] = on.dataset.chip;
  });
  document.querySelectorAll('#flow-form [data-field]').forEach((el) => {
    const key = el.getAttribute('data-field');
    const val = el.value ? String(el.value).trim() : '';
    if (key && val) out[key] = val;
  });
  document.querySelectorAll('#flow-form [data-dish-other]').forEach((el) => {
    const key = el.getAttribute('data-dish-other');
    const val = el.value ? String(el.value).trim() : '';
    if (key && val) out[key] = val;
  });
  return out;
}

function applyFormValues(values) {
  if (!values) return;
  Object.entries(values).forEach(([key, val]) => {
    const group = document.querySelector(`#flow-form [data-chip-group="${key}"]`);
    const chip = group ? Array.from(group.querySelectorAll('.chip')).find((c) => String(c.dataset.chip) === String(val)) : null;
    if (chip) { chip.click(); return; }
    const other = document.querySelector(`#flow-form [data-dish-other="${key}"]`);
    if (other) {
      other.value = val;
      other.classList.remove('hidden');
      other.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    const input = document.querySelector(`#flow-form [data-field="${key}"]`);
    if (input) {
      input.value = val;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
}

let formDraftTimer = null;

function saveFormDraftNow() {
  formDraftTimer = null;
  // الفورم بيفضل في الصفحة مخفي بعد الخروج من الفلو، فبنحفظ بس وهو مفتوح فعلاً
  const flowEl = document.getElementById('order-flow');
  if (!flowEl || flowEl.classList.contains('hidden')) return;
  if (!document.getElementById('flow-form')) return;
  saveLastScreen({
    screen: 'flow',
    flow: {
      root: flow.root,
      specialty: flow.specialty,
      service: flow.service,
      specLabel: flow.specLabel,
      specOrig: flow.specOrig,
      familyLabel: flow.familyLabel,
      entryLabel: flow.entryLabel,
      dishKind: flow.dishKind,
    },
    values: snapshotFormValues(),
  });
}

function scheduleFormDraftSave() {
  if (formDraftTimer) clearTimeout(formDraftTimer);
  formDraftTimer = setTimeout(saveFormDraftNow, 250);
}

function restoreFlowDraft(saved) {
  const f = (saved && saved.flow) || {};
  if (!f.service) return false;
  try {
    flow.root = f.root || null;
    flow.specialty = f.specialty || null;
    flow.service = f.service;
    flow.specLabel = f.specLabel || null;
    flow.specOrig = f.specOrig || null;
    flow.familyLabel = f.familyLabel || null;
    flow.entryLabel = f.entryLabel || null;
    flow.dishKind = f.dishKind || null;
    // الفلو جوه شاشة العميل، فلازم الشاشة نفسها تكون ظاهرة قبل ما نفتحه
    showView('customer-view');
    document.body.classList.remove('on-home');
    setBottomNav(true);
    const home = document.getElementById('home-view');
    if (home) home.classList.add('hidden');
    const flowEl = document.getElementById('order-flow');
    if (flowEl) flowEl.classList.remove('hidden');
    openForm(f.service);
    setTimeout(() => applyFormValues(saved.values || {}), 60);
    setTimeout(() => applyFormValues(saved.values || {}), 800);
    return true;
  } catch (e) { return false; }
}

function restoreLastScreen() {
  const saved = readLastScreen();
  if (!saved) return false;
  if (saved.screen === 'flow') return restoreFlowDraft(saved);
  let state = String(saved.screen);
  // شاشات التفاصيل بترجع لقايمتها، لأن بياناتها بتتحمّل بعد الفتح
  if (state.indexOf('order:') === 0) state = 'orders:all';
  else if (state.indexOf('techorder:') === 0) state = 'tech';
  if (!state || state === 'home' || state === 'spec') return false;
  try {
    resetNav(state);
    restoreNav(state);
    return true;
  } catch (e) { return false; }
}

document.addEventListener('click', (event) => {
  if (event.target.closest && event.target.closest('#flow-form')) scheduleFormDraftSave();
}, true);
document.addEventListener('input', (event) => {
  if (event.target.closest && event.target.closest('#flow-form')) scheduleFormDraftSave();
}, true);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) saveFormDraftNow();
});

function navBack() {
  // v617 — الرجوع = خروج من الشاشة الحالية
  flushPendingReads();
  if (isBackDead()) return;
  // v468 — مفيش رجوع من طلب «تم التنفيذ» قبل تقييم العميل
  if (techMustRateOrderId()) { toast('لازم تقيّم العميل الأول.'); return; }
  // v413 — «رجوع» من صفحة «إنشاء حساب» بيرجع لكارت الدخول
  const authEl = document.getElementById('auth-view');
  if (authEl && !authEl.classList.contains('hidden')) {
    const upPane = document.getElementById('pane-signup');
    const techUpPane = document.getElementById('pane-signup-tech');
    if ((upPane && !upPane.classList.contains('hidden')) || (techUpPane && !techUpPane.classList.contains('hidden'))) {
      switchTab('signin');
      window.scrollTo({ top: 0 });
      return;
    }
  }
  const flowEl = document.getElementById('order-flow');
  if (flowEl && !flowEl.classList.contains('hidden')) { flowBack(); return; }
  if (navHistory.length > 1) {
    navHistory.pop();
    restoreNav(navHistory[navHistory.length - 1]);
    return;
  }
  // جوه شاشة الفني: «رجوع» بيرجع خطوة جوه الشاشة، ومش بيخرج للصفحة الرئيسية
  if (isTechScreen()) {
    const menu = document.getElementById('tech-orders-menu');
    if (menu && menu.classList.contains('hidden')) { showTechMenu(); return; }
    // v487 — «رجوع» مبيخرجش من شاشات الفني خالص (لا لداشبورد العميل ولا لصفحة البداية)
    syncBackBtn();
    return;
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

let authMode = 'customer';

// جلسة منفصلة لكل وضع
let clientCustomer = null;
let clientTech = null;
// جلسة الإدارة منفصلة تماماً: مفتاح تخزين تالت، فمبتلمسش جلسة العميل ولا الفني
let clientAdmin = null;

function clientForMode(mode) {
  if (mode === 'admin') return clientAdmin;
  return mode === 'technician' ? clientTech : clientCustomer;
}

function authStorageKey(mode) {
  if (mode === 'admin') return 'fixit-auth-admin';
  return mode === 'technician' ? 'fixit-auth-technician' : 'fixit-auth-customer';
}

function useModeClient(mode) {
  if (!clientCustomer || !clientTech) return;
  supabase = clientForMode(mode);
}

// الوضع اللي دخل بيه المستخدم: عميل ولا فني
let sessionMode = null;
try { sessionMode = localStorage.getItem('fixit-mode'); } catch (e) { sessionMode = null; }

function setSessionMode(mode) {
  // v617 — تبديل الحساب (عميل/فني) = خروج من الشاشة
  flushPendingReads();
  sessionMode = mode === 'technician' ? 'technician' : 'customer';
  try { localStorage.setItem('fixit-mode', sessionMode); } catch (e) { /* مش مشكلة */ }
  useModeClient(sessionMode);
}

function currentMode() {
  if (sessionMode === 'technician' || sessionMode === 'customer') return sessionMode;
  return profile && profile.role === 'technician' ? 'technician' : 'customer';
}

// ---------------------------------------------------------------
//  دخول الإدارة: مخفي ورا صورة الفني (10 ضغطات ورا بعض)، جلسة لوحدها
//  بمفتاح تخزين تالت، الدخول بإيميل وكلمة سر، وبروفايلات is_admin بس.
// ---------------------------------------------------------------
let adminPrev = null;
let adminTapCount = 0;
let adminTapTimer = null;
const ADMIN_TAP_TARGET = 10;
const ADMIN_TAP_WINDOW_MS = 1600;

// الضغط العادي على الصورة مبيعملش أي حاجة. 10 ضغطات متتالية كل واحدة
// في أقل من 1.6 ثانية من اللي قبلها هي اللي بتفتح الشاشة، ومفيش أي أثر بصري.
function adminTapTick() {
  if (adminActive) return;
  adminTapCount += 1;
  if (adminTapTimer) clearTimeout(adminTapTimer);
  adminTapTimer = setTimeout(() => { adminTapCount = 0; adminTapTimer = null; }, ADMIN_TAP_WINDOW_MS);
  if (adminTapCount >= ADMIN_TAP_TARGET) {
    adminTapCount = 0;
    clearTimeout(adminTapTimer);
    adminTapTimer = null;
    openAdminEntry();
  }
}

async function adminProfileFromSession() {
  if (!clientAdmin) return null;
  const { data: { session } } = await clientAdmin.auth.getSession();
  if (!session) return null;
  const { data, error } = await clientAdmin.from('profiles').select('*').eq('id', session.user.id).maybeSingle();
  if (error || !data || data.is_admin !== true) return null;
  return data;
}

async function openAdminEntry() {
  setErr($('#admin-auth-error'), '');
  showView('admin-auth-view');
  const existing = await adminProfileFromSession();
  if (existing) { enterAdminPanel(existing); return; }
  const email = $('#admin-auth-email');
  if (email) setTimeout(() => email.focus(), 80);
}

function enterAdminPanel(row) {
  if (!adminActive) adminPrev = { mode: sessionMode, profile };
  adminActive = true;
  document.body.classList.add('in-admin');
  adminStack = [{ screen: 'admin-home' }];
  supabase = clientAdmin;
  profile = row;
  showView('admin-view');
  pushNav('admin');
  watchLegacyAdminExit();
  loadAdminDashboard();
}

// v406 — شبكة أمان: زرار «رجوع لوضع العميل» اتشال من الكود من v400،
// بس لو المتصفح لسه شايل index.html قديم متخزن، الزرار بيرجع يظهر من الماركب القديم.
// الدالة دي بتمسحه من الشاشة ومن أي حتة في لوحة الإدارة، ومراقبة التغييرات بتمسحه
// لو ظهر تاني في أي قائمة أو حالة فاضية أو رسالة خطأ.
function purgeLegacyAdminExit() {
  document.querySelectorAll('#btn-admin-exit').forEach((el) => {
    const wrap = el.closest('.admin-foot');
    (wrap || el).remove();
  });
  document.querySelectorAll('.admin-foot').forEach((el) => {
    if (!el.querySelector('button')) el.remove();
  });
  document.querySelectorAll('#admin-view button, .admin-foot button').forEach((el) => {
    if ((el.textContent || '').trim() === 'رجوع لوضع العميل') {
      const wrap = el.closest('.admin-foot');
      (wrap || el).remove();
    }
  });
}

function watchLegacyAdminExit() {
  purgeLegacyAdminExit();
  const root = document.getElementById('admin-view');
  if (!root || root.dataset.exitWatch) return;
  root.dataset.exitWatch = '1';
  new MutationObserver(() => purgeLegacyAdminExit())
    .observe(root, { childList: true, subtree: true });
}

// الخروج بيرجّع جلسة العميل/الفني زي ما كانت بالظبط.
async function exitAdminPanel() {
  adminActive = false;
  document.body.classList.remove('in-admin');
  adminStack = [{ screen: 'admin-home' }];
  const mode = adminPrev && adminPrev.mode === 'technician' ? 'technician' : 'customer';
  adminPrev = null;
  profile = null;
  setSessionMode(mode);
  // نرجع للرئيسية فورًا، وبعدها نقرا جلسة العميل/الفني زي ما كانت
  goHome();
  try {
    await boot();
  } catch (error) {
    /* لو الجلسة القديمة اتلغت، الرئيسية زي ما هي */
  }
}

// «الرئيسية» من جوه لوحة الإدارة: بيخرج من اللوحة وبينزل على الرئيسية
async function exitAdminToHome() {
  await exitAdminPanel();
  goHome();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function submitAdminLogin(event) {
  event.preventDefault();
  const errBox = $('#admin-auth-error');
  const btn = $('#admin-auth-submit');
  const email = String($('#admin-auth-email').value || '').trim();
  const password = String($('#admin-auth-password').value || '');
  setErr(errBox, '');
  if (!email || !email.includes('@')) { setErr(errBox, 'اكتب إيميل الإدارة.'); return; }
  if (password.length < 6) { setErr(errBox, 'كلمة السر 6 حروف على الأقل.'); return; }
  if (!clientAdmin) { setErr(errBox, 'الإعدادات لسه مش مظبوطة.'); return; }
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'بيدخل...';
  try {
    const { error } = await clientAdmin.auth.signInWithPassword({ email, password });
    if (error) { setErr(errBox, mapError(error)); return; }
    const { data: { session } } = await clientAdmin.auth.getSession();
    const { data: row, error: rowErr } = await clientAdmin
      .from('profiles').select('*').eq('id', session.user.id).maybeSingle();
    if (rowErr || !row || row.is_admin !== true) {
      await clientAdmin.auth.signOut();
      setErr(errBox, 'الحساب ده مش حساب إدارة.');
      return;
    }
    $('#admin-auth-password').value = '';
    enterAdminPanel(row);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

function openAuth(mode) {
  authMode = mode === 'technician' ? 'technician' : 'customer';
  const tech = authMode === 'technician';
  const radio = document.querySelector(`input[name="signup-role"][value="${tech ? 'technician' : 'customer'}"]`);
  if (radio) radio.checked = true;
  const box = $('#signup-specialties-box');
  if (box) box.classList.toggle('hidden', !tech);
  const title = $('#auth-title');
  if (title) title.textContent = tech ? 'دخول كفني' : 'دخول كعميل';
  document.body.classList.toggle('tech-auth', tech);
  switchTab('signin');
  showView('auth-view');
  window.scrollTo({ top: 0 });
}

// بنقرا الجلسة المحفوظة على الجهاز على طول، من غير أي انتظار
function hasStoredSession(mode) {
  try {
    const raw = localStorage.getItem(authStorageKey(mode));
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!parsed) return false;
    if (parsed.access_token) return true;
    const inner = parsed.currentSession || parsed.session;
    return !!(inner && inner.access_token);
  } catch (error) {
    return false;
  }
}

// كروت الرئيسية بتقول «أنا عميل / أنا فني» لو انت داخل بالفعل — فوراً من غير انتظار
function refreshHomeCards() {
  const custCard = document.getElementById('btn-start-order');
  if (custCard) {
    const label = custCard.querySelector('strong');
    if (label) label.textContent = hasStoredSession('customer') ? 'أنا عميل' : 'تسجيل الدخول ك.عميل';
  }
  const techCard = document.querySelector('[data-home="tech"]');
  if (techCard) {
    const label = techCard.querySelector('strong');
    if (label) label.textContent = hasStoredSession('technician') ? 'أنا فني' : 'تسجيل الدخول ك.فني';
  }
  // v609 — النص بيتكتب من الأول فبيمسح النقطة، فبنرسمها تاني بعد الكتابة
  paintModeDots().catch(() => {});
}

function goHome() {
  endRestoreGate();
  showView('customer-view');
  showHomePart('home');
  resetNav('home');
  window.scrollTo({ top: 0 });
  refreshHomeCards();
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

// صور الفنيين: المسارات في profiles.avatar_path، والقراءة بلينكات موقّعة لأن الـ bucket خاص.
// لو العمود أو الـ bucket لسه مش موجودين، بنرجع لأيقونة العدة عادي من غير ما نكسر حاجة.
const avatarUrls = new Map(); // path -> { url, at }
const AVATAR_URL_TTL_MS = 50 * 60 * 1000;

function avatarUrlFor(path) {
  if (!path) return '';
  const raw = String(path);
  // v510 — لو المخزّن رابط كامل (أو data:) بنستخدمه زي ما هو من غير توقيع
  if (/^(https?:|data:|blob:)/i.test(raw)) return raw;
  const hit = avatarUrls.get(raw);
  if (!hit) return '';
  return (Date.now() - hit.at < AVATAR_URL_TTL_MS) ? hit.url : '';
}

// v510 — لو التوقيع فشل (بكت عام أو صلاحية ناقصة) بنجيب اللينك العام، ولو الصورة نفسها
// ما اتحمّلتش الصورة بتتشال وبترجع أيقونة العدة زي الأول.
function collectPublicAvatarUrls(paths) {
  if (!supabase || !supabase.storage) return;
  for (const path of paths || []) {
    try {
      const res = supabase.storage.from(AVATAR_BUCKET).getPublicUrl(path);
      const url = res && res.data && res.data.publicUrl;
      if (url) avatarUrls.set(path, { url, at: Date.now() });
    } catch (err) { /* البكت مش موجود */ }
  }
}

async function collectAvatarUrls(items) {
  if (!supabase || !supabase.storage) return;
  const paths = [];
  for (const item of items || []) {
    const path = item && item.avatar_path;
    if (!path) continue;
    if (/^(https?:|data:|blob:)/i.test(String(path))) continue;
    const hit = avatarUrls.get(path);
    if (!hit || Date.now() - hit.at > AVATAR_URL_TTL_MS) paths.push(path);
  }
  const unique = [...new Set(paths)];
  if (!unique.length) return;
  try {
    const { data, error } = await supabase.storage.from(AVATAR_BUCKET).createSignedUrls(unique, AVATAR_URL_SECONDS);
    if (error) { collectPublicAvatarUrls(unique); return; }
    const got = new Set();
    for (const row of data || []) {
      if (row && row.path && row.signedUrl) { avatarUrls.set(row.path, { url: row.signedUrl, at: Date.now() }); got.add(row.path); }
    }
    collectPublicAvatarUrls(unique.filter((path) => !got.has(path)));
  } catch (err) { collectPublicAvatarUrls(unique); }
}

// أيقونة الفني: صورة لو عنده، وإلا أيقونة العدة زي ما هي.
function avatarCoinHtml(path, extraClass, name, icon) {
  const url = avatarUrlFor(path);
  const cls = `oc-avatar${extraClass ? ' ' + extraClass : ''}${url ? ' has-photo' : ''}`;
  // v510 — الأيقونة بتفضل تحت الصورة، والصورة بتتفتح كبيرة بالضغط عليها،
  // ولو التحميل فشل الصورة بتتشال والأيقونة تبان (بدل خانة فاضية).
  const label = name ? ` data-avatar-name="${esc(String(name))}"` : '';
  const img = url
    ? `<img class="oc-avatar-img" src="${esc(url)}" alt="" data-avatar-view="${esc(url)}"${label} onerror="this.closest('.oc-avatar').classList.remove('has-photo');this.remove();">`
    : '';
  return `<span class="${cls}">${icon || OFFER_TOOLS_ICON}${img}</span>`;
}

// v573 — رقم التليفون في التطبيق كله: الرقم أزرق جوه صندوق صغير مدوّر،
// والضغط عليه بيفتح الاتصال، وجنبه أيقونة واتس بتفتح واتساب على نفس الرقم.
const WA_ICON = `<svg class="phone-wa-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 2.2A9.8 9.8 0 0 0 3.6 17l-1.4 4.9 5-1.3A9.8 9.8 0 1 0 12 2.2zm0 1.9a7.9 7.9 0 1 1-4 14.7l-.4-.2-2.8.7.8-2.7-.2-.4A7.9 7.9 0 0 1 12 4.1zm-3.2 4c-.2 0-.5.1-.7.4-.3.3-.9.9-.9 2s.9 2.3 1 2.5c.1.2 1.7 2.7 4.2 3.7 2 .8 2.5.7 2.9.6.5-.1 1.5-.6 1.7-1.2.2-.6.2-1.1.1-1.2-.1-.1-.3-.2-.6-.3l-2-1c-.3-.1-.5-.1-.7.1l-.9 1.1c-.2.2-.3.2-.6.1-.3-.1-1.1-.4-2.1-1.3-.8-.7-1.3-1.6-1.4-1.9-.1-.3 0-.4.1-.6l.6-.7c.2-.2.2-.4.1-.6l-.8-1.9c-.2-.4-.4-.5-.6-.5z"/></svg>`;

function waNumber(phone) {
  let digits = String(phone || '').replace(/[^\d]/g, '');
  // أرقام مصرية محلية 01xxxxxxxxx → 201xxxxxxxxx
  if (/^0\d{10}$/.test(digits)) digits = '20' + digits.slice(1);
  return digits;
}

// v632 — رسالة تعريفية جاهزة على واتساب: بيانات الطلب كل سطر لوحده.
// المستخدم هو اللي بيدوس إرسال، مفيش أي إرسال تلقائي.
// v642 — نوع الطلب بالعربي: اسم النوع من الكتالوج، ولو الكتالوج لسه ما اتحمّلش
// بنستخدم الاسم العربي الثابت بدل الـslug الإنجليزي (maintenance).
const ROOT_LABELS = { maintenance: 'صيانة', installation: 'تركيب' };

function orderTypeText(order) {
  if (!order) return '';
  const spec = String(order.service_name || '').trim() || categoryLabel(order.category) || '';
  const rootId = String(order.service_root || '').trim();
  let rootName = '';
  if (rootId) {
    const fromCatalog = (catalog.categories || []).find((c) => String(c.id) === rootId);
    rootName = String((fromCatalog && fromCatalog.name) || '').trim() || ROOT_LABELS[rootId] || '';
  }
  const parts = [rootName, spec].filter(Boolean);
  if (!parts.length) return '';
  if (parts.length === 2 && normAr(spec).startsWith(normAr(rootName))) return spec;
  return parts.join(' ');
}

// v642 — رسالة واتساب جاهزة فيها تفاصيل الطلب كلها، بيان في كل سطر.
// النص بيتشفّر بالكامل بـencodeURIComponent وقت بناء اللينك (مفيش # ولا سطر خام).
function waIntroText(order, name, orderNo, price) {
  if (!order) return '';
  const who = String(name || '').trim();
  const no = orderNo === null || orderNo === undefined || orderNo === '' ? '' : String(orderNo);
  // v643 — نص عمرو بالحرف: الترحيب باسم اللي بنكلّمه، وبعده رقم الطلب
  const hello = `السلام عليكم${who ? ` استاذ ${who}` : ''}، بكلمك `;
  const lines = [no ? `${hello}بخصوص طلب رقم (${no}) على تطبيق Fixit` : `${hello}بخصوص طلبك على تطبيق Fixit`];
  const type = orderTypeText(order);
  if (type) lines.push(`الخدمة: ${type}`);
  const addr = addressParts(order.address);
  const area = [addr.head, addr.rest].filter(Boolean).join(' — ');
  if (area) lines.push(`المنطقة: ${area}`);
  const from = String(order.time_from || '').trim();
  const to = String(order.time_to || '').trim();
  let when = '';
  if (from && to) when = `من ${timeText(from)} إلى ${timeText(to)}`;
  else if (from) when = `من ${timeText(from)}`;
  else if (to) when = `إلى ${timeText(to)}`;
  else if (order.preferred_at) when = fmtDate(order.preferred_at);
  if (when && when.indexOf('null') === -1) lines.push(`الموعد: ${when}`);
  const priceNum = Number(price);
  if (Number.isFinite(priceNum) && priceNum > 0) lines.push(`السعر المتفق عليه: ${fmtPrice(priceNum)} ج.م`);
  return lines.join('\n').trim();
}

function phoneChipHtml(phone, waText) {
  const num = String(phone || '').trim();
  if (!num) return '';
  const wa = waNumber(num);
  // v632 — لو فيه نص جاهز، بيتبعت في اللينك URL-encoded ويظهر في الشات مكتوب
  const q = waText ? `?text=${encodeURIComponent(String(waText))}` : '';
  const waLink = wa
    ? `<a class="phone-wa" href="https://wa.me/${esc(wa)}${esc(q)}" target="_blank" rel="noopener" aria-label="واتساب ${esc(num)}">${WA_ICON}</a>`
    : '';
  return `<span class="phone-chip"><a class="phone-num" href="tel:${esc(num)}" dir="ltr">${esc(num)}</a>${waLink}</span>`;
}

function techAvatarHtml(t, extraClass) {
  return avatarCoinHtml(t ? t.avatar_path : '', extraClass, t ? techCardName(t) : '');
}

// تصغير الصورة قبل الرفع (صورة الموبايل 3-5 ميجا).
function resizeImageFile(file, maxPx, quality) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, maxPx / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
        const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('resize'))), 'image/jpeg', quality);
      } catch (err) { URL.revokeObjectURL(url); reject(err); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image')); };
    img.src = url;
  });
}

function photosHtml(order) {
  const urls = (order.order_photos || []).map((p) => photoUrls.get(p.path)).filter(Boolean);
  if (!urls.length) return '';
  return `<div class="photos">${urls.map((url) => (
    `<a href="${esc(url)}" target="_blank" rel="noopener"><img src="${esc(url)}" alt="صورة الطلب" loading="lazy"></a>`
  )).join('')}</div>`;
}

// v456 — صور الطلب في صفحة التفاصيل: كارت كبير + صف مصغّرات + عارض ملء الشاشة (بدون أي مكتبة)
const orderPhotoSets = new Map();

function detailPhotosHtml(order) {
  const urls = (order.order_photos || []).map((p) => photoUrls.get(p.path)).filter(Boolean);
  if (!urls.length) return '';
  orderPhotoSets.set(String(order.id), urls);
  const thumbs = urls.length > 1
    ? `<div class="order-photo-thumbs">${urls.map((u, i) => `
        <button class="order-photo-thumb${i === 0 ? ' is-on' : ''}" type="button" data-photo-order="${esc(order.id)}" data-photo-index="${i}" aria-label="صورة ${i + 1}">
          <img src="${esc(u)}" alt="" loading="lazy">
        </button>`).join('')}</div>`
    : '';
  return `<div class="order-photo-card">
    <button class="order-photo-main" type="button" data-photo-order="${esc(order.id)}" data-photo-index="0" aria-label="افتح صورة الطلب">
      <img src="${esc(urls[0])}" alt="صورة الطلب" loading="lazy">
    </button>
    ${thumbs}
  </div>`;
}

const photoViewer = { el: null, img: null, count: null, stage: null, urls: [], index: 0,
  scale: 1, tx: 0, ty: 0, tx0: 0, ty0: 0, pointers: new Map(), startX: 0, startY: 0,
  startDist: 0, startScale: 1, lastTap: 0 };

function applyPhotoTransform() {
  const v = photoViewer;
  if (v.img) v.img.style.transform = `translate(${v.tx}px, ${v.ty}px) scale(${v.scale})`;
}

function setPhotoZoom(next) {
  const v = photoViewer;
  v.scale = Math.min(4, Math.max(1, next));
  if (v.scale === 1) { v.tx = 0; v.ty = 0; }
  applyPhotoTransform();
}

function photoPinchDistance() {
  const pts = [...photoViewer.pointers.values()];
  if (pts.length < 2) return 0;
  return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
}

function photoViewerShow(index) {
  const v = photoViewer;
  if (!v.el || !v.urls.length) return;
  v.index = (index + v.urls.length) % v.urls.length;
  v.scale = 1; v.tx = 0; v.ty = 0;
  v.img.src = v.urls[v.index];
  applyPhotoTransform();
  v.count.textContent = v.urls.length > 1 ? `${v.index + 1} / ${v.urls.length}` : '';
}

function photoViewerStageHandlers() {
  const v = photoViewer;
  v.stage.addEventListener('pointerdown', (e) => {
    v.stage.setPointerCapture(e.pointerId);
    v.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (v.pointers.size === 1) {
      v.startX = e.clientX; v.startY = e.clientY; v.tx0 = v.tx; v.ty0 = v.ty;
    } else if (v.pointers.size === 2) {
      v.startDist = photoPinchDistance();
      v.startScale = v.scale;
    }
  });
  v.stage.addEventListener('pointermove', (e) => {
    if (!v.pointers.has(e.pointerId)) return;
    v.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (v.pointers.size === 2) {
      const d = photoPinchDistance();
      if (v.startDist > 0) setPhotoZoom(v.startScale * (d / v.startDist));
      return;
    }
    if (v.scale > 1) {
      v.tx = v.tx0 + (e.clientX - v.startX);
      v.ty = v.ty0 + (e.clientY - v.startY);
      applyPhotoTransform();
    }
  });
  const end = (e) => {
    const wasOne = v.pointers.size === 1;
    v.pointers.delete(e.pointerId);
    if (!v.pointers.size) v.startDist = 0;
    if (!wasOne) return;
    const dx = e.clientX - v.startX;
    const dy = e.clientY - v.startY;
    if (v.scale === 1 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) {
      photoViewerShow(v.index + (dx < 0 ? 1 : -1));
      return;
    }
    if (Math.abs(dx) < 12 && Math.abs(dy) < 12) {
      const now = Date.now();
      if (now - v.lastTap < 320) { setPhotoZoom(v.scale > 1 ? 1 : 2.5); v.lastTap = 0; }
      else v.lastTap = now;
    }
  };
  v.stage.addEventListener('pointerup', end);
  v.stage.addEventListener('pointercancel', end);
}

function photoViewerBuild() {
  const v = photoViewer;
  if (v.el) return v.el;
  const wrap = document.createElement('div');
  wrap.id = 'photo-viewer';
  wrap.className = 'photo-viewer hidden';
  wrap.innerHTML = `<button class="photo-viewer-close" type="button" aria-label="قفل">✕</button>
    <div class="photo-viewer-stage"><img class="photo-viewer-img" alt="صورة الطلب"></div>
    <p class="photo-viewer-count"></p>`;
  document.body.appendChild(wrap);
  v.el = wrap;
  v.img = wrap.querySelector('.photo-viewer-img');
  v.count = wrap.querySelector('.photo-viewer-count');
  v.stage = wrap.querySelector('.photo-viewer-stage');
  wrap.querySelector('.photo-viewer-close').addEventListener('click', closePhotoViewer);
  v.stage.addEventListener('click', (e) => { if (e.target === v.stage) closePhotoViewer(); });
  photoViewerStageHandlers();
  return wrap;
}

function openPhotoViewer(orderId, index) {
  const urls = orderPhotoSets.get(String(orderId)) || [];
  if (!urls.length) return;
  photoViewerBuild();
  photoViewer.urls = urls;
  photoViewer.el.classList.remove('hidden');
  document.body.classList.add('photo-open');
  photoViewerShow(Number(index) || 0);
}

function closePhotoViewer() {
  const v = photoViewer;
  if (!v.el) return;
  v.el.classList.add('hidden');
  v.urls = [];
  v.pointers.clear();
  v.scale = 1; v.tx = 0; v.ty = 0;
  document.body.classList.remove('photo-open');
}

document.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-photo-order]');
  if (!btn) return;
  event.preventDefault();
  openPhotoViewer(btn.dataset.photoOrder, btn.dataset.photoIndex);
});

// v510 — فتح صورة أي بروفايل كبيرة في نفس عارض صور الطلب (زووم/سحب/قفل)،
// من غير ما يفتح بروفايل الفني اللي الصورة جواه.
function openPhotoViewerUrls(urls, index) {
  const list = (urls || []).filter(Boolean);
  if (!list.length) return;
  photoViewerBuild();
  photoViewer.urls = list;
  photoViewer.el.classList.remove('hidden');
  document.body.classList.add('photo-open');
  photoViewerShow(Number(index) || 0);
}

document.addEventListener('click', (event) => {
  const hit = event.target.closest('[data-avatar-view]');
  if (!hit) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  openPhotoViewerUrls([hit.dataset.avatarView]);
});
document.addEventListener('keydown', (event) => {
  if (!photoViewer.el || photoViewer.el.classList.contains('hidden')) return;
  if (event.key === 'Escape') closePhotoViewer();
  else if (event.key === 'ArrowLeft') photoViewerShow(photoViewer.index + 1);
  else if (event.key === 'ArrowRight') photoViewerShow(photoViewer.index - 1);
});

async function loadProfileNames(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return {};
  let { data, error } = await supabase.from('profiles').select('id, full_name, phone, governorate_id, area_id, avatar_path, is_verified').in('id', unique);
  if (error) {
    ({ data, error } = await supabase.from('profiles').select('id, full_name, phone, governorate_id, area_id, avatar_path').in('id', unique));
  }
  if (error) {
    ({ data, error } = await supabase.from('profiles').select('id, full_name, phone, governorate_id, area_id').in('id', unique));
  }
  if (error) {
    ({ data, error } = await supabase.from('profiles').select('id, full_name, phone').in('id', unique));
  }
  if (error) return {};
  await collectAvatarUrls(data || []);
  (data || []).forEach((row) => { if (row && row.id) techProfileCache.set(String(row.id), row); });
  return Object.fromEntries((data || []).map((row) => [row.id, row]));
}

const TIMELINE_LABELS = {
  open: 'تم الطلب',
  accepted: 'قبلت عرض',
  in_progress: 'قيد التنفيذ',
  done: 'تم الإصلاح',
  cancelled: 'تم الإلغاء',
};

let offerTimesCache = {};
let offerTimesLoaded = new Set();

async function loadOfferTimes(orderId) {
  if (offerTimesLoaded.has(orderId)) return false;
  offerTimesLoaded.add(orderId);
  const { data, error } = await supabase
    .from('order_offers')
    .select('created_at')
    .eq('order_id', orderId)
    .order('created_at', { ascending: true });
  if (error) return false;
  offerTimesCache[orderId] = (data || []).map((r) => r.created_at).filter(Boolean);
  return true;
}

// v524 — «سجل الطلب» بيتبني من كل مصدر فيه تاريخ: إنشاء الطلب، أحداث الحالة،
// عرض الفني، وأعمدة الوقت الزيادة لو موجودة — من غير تكرار ومرتب بالتاريخ.
// v524 — أي عمود مش موجود في الداتابيز بيتشال من الاستعلام وبنكمّل، بدل ما القايمة تفضل فاضية
function dropMissingCols(cols, message) {
  const msg = String(message || '');
  const m = msg.match(/column\s+(?:"?[\w]+"?\.)?"?([a-z_]+)"?\s+does not exist/i)
    || msg.match(/Could not find the '([a-z_]+)' column/i);
  if (!m) return '';
  const name = m[1];
  const next = cols
    .replace(new RegExp('(^|,\\s*)' + name + '\\s*(?=[,)]|$)', 'g'), '$1')
    .replace(/,\s*,/g, ', ')
    .replace(/,\s*\)/g, ')')
    .replace(/,\s*$/, '');
  return next === cols ? '' : next;
}

function timelineHtml(order, openByDefault, mode) {
  const rows = buildOrderLogRows(order, mode === 'tech' ? 'tech' : 'customer');
  if (!rows.length) return '';
  const items = rows.map((r) => `<li>${esc(r.label)} — ${esc(fmtDate(r.when))}</li>`).join('');
  return `<details class="timeline"${openByDefault ? ' open' : ''}><summary>سجل الطلب</summary><ul>${items}</ul></details>`;
}

// ---------------------------------------------------------------
//  الشاشة: عميل
// ---------------------------------------------------------------
// الموعد بقى النهارده أو بكرة بس (visit_date)، وكارت العرض أربع سطور بالمحافظة والموعد.
// كارت العرض زي الموكاب (أفاتار وبروفايل وسعر، كلمة، موعد، تقييم، قبول/رفض)، والفني لازم يختار اليوم بنفسه.
// شيلنا شيب البروفايل، والكارت بقى بألوان التطبيق (أزرق وأبيض) وكل صندوق فيه 3D.
// الخانات الأربعة هي اللي بتبدّل المحتوى، وكارت بيانات الطلب جوّه «تم الطلب».
// اتشال شريط التابات وخانة العروض من صفحة تفاصيل الطلب.
// ملاحظة العميل بتتكتب مع التقييم في order_ratings.note، والتقييم بقى له خانة ملاحظة وزر إرسال.
// اختيار النجوم الأول، وبعدين الإرسال مع الملاحظة. نجمة ١ على اليمين.
function selectRating(button) {
  const box = button.closest('.rating-box');
  if (!box) return;
  const stars = Number(button.dataset.rate) || 0;
  box.dataset.selected = String(stars);
  box.querySelectorAll('.star-btn').forEach((b) => {
    b.classList.toggle('is-selected', Number(b.dataset.rate) <= stars);
  });
  const send = box.querySelector('[data-rating-send]');
  if (send) send.disabled = false;
}

// عمود note لسه مش متضاف في قاعدة البيانات قبل ما يتشغل ملف الـSQL،
// فالتقييم لازم يفضل شغال من غيره لحد ما يتضاف.
function isMissingNoteColumn(error) {
  if (!error) return false;
  const msg = String(error.message || '');
  return error.code === '42703' || (msg.includes('note') && msg.toLowerCase().includes('column'));
}

// التقييم بيتكتب ويتقرأ من دوال في قاعدة البيانات (security definer)،
// والتحقق كله جوه القاعدة: الطلب «تم الإصلاح»، الكاتب طرف فيه، والتاني هو الطرف التاني.
function isMissingRatingRpc(error) {
  if (!error) return false;
  const msg = String(error.message || '');
  return error.code === '42883' || error.code === 'PGRST202'
    || /Could not find the function|function .* does not exist/i.test(msg);
}

function mapRatingError(error) {
  const msg = String(error.message || '');
  if (msg.includes('already_rated')) return 'انت قيّمت الطلب ده قبل كده.';
  if (msg.includes('not_done')) return 'التقييم بيتفتح بعد ما الإصلاح يتم.';
  if (msg.includes('not_your_order')) return 'الطلب ده مش بتاعك.';
  if (msg.includes('bad_stars')) return 'اختار من نجمة لخمس نجوم.';
  if (msg.includes('order_not_found')) return 'الطلب مش موجود.';
  return mapError(error);
}

// مجاميع النجوم بس (عدد لكل نجمة) — جاية من الدالة، من غير أي ملاحظات.
function countsFromStats(rows, techId) {
  const mine = (rows || []).filter((r) => !techId || r.technician_id === techId);
  return RATING_LEVELS.map((level) => mine
    .filter((r) => Number(r.stars) === level)
    .reduce((sum, r) => sum + Number(r.cnt || 0), 0));
}

async function loadMyRatings(orders) {
  const ids = orders.filter((o) => o.status === 'done').map((o) => o.id);
  if (!ids.length) return;
  // v603 — القراءة المباشرة من order_ratings ممنوعة بصلاحيات الداتابيز (42501)،
  // فالتقييم كان بيتحفظ فعلاً ومش بيتقرأ تاني: النقطة الحمرا وشيت التقييم بيرجعوا كل مرة.
  // بنقرا من دالة order_ratings_pair (مفتوحة للطرفين)، والقراءة القديمة fallback بس.
  try {
    await loadRatingsPair(ids, { force: true });
    const known = {};
    ids.forEach((id) => {
      const pair = ratingsPair[id];
      if (pair && pair.tech_stars) known[id] = { order_id: id, stars: pair.tech_stars, note: pair.tech_note || '' };
    });
    if (Object.keys(known).length) {
      myRatings = { ...myRatings, ...known };
      return;
    }
  } catch (error) {
    // نكمل بالقراءة القديمة تحت.
  }
  let { data, error } = await supabase
    .from('order_ratings')
    .select('order_id,stars,note')
    .in('order_id', ids);
  if (error && isMissingNoteColumn(error)) {
    ({ data, error } = await supabase
      .from('order_ratings')
      .select('order_id,stars')
      .in('order_id', ids));
  }
  if (error) return;
  myRatings = Object.fromEntries((data || []).map((r) => [r.order_id, r]));
}

// v547 — التقييمين (العميل قيّم الفني + الفني قيّم العميل) من دالة واحدة في الداتابيز،
// مربوطة بالطلب وبتتفتح للطرفين بس، عشان كل طرف يشوف تقييم التاني.
let ratingsPair = {};
const ratingsPairTried = new Set();

async function loadRatingsPair(orderIds, opts) {
  const force = !!(opts && opts.force);
  const ids = [...new Set((orderIds || []).filter(Boolean).map(String))];
  const need = ids.filter((id) => force || !ratingsPairTried.has(id));
  if (!need.length) return;
  need.forEach((id) => ratingsPairTried.add(id));
  for (const id of need) {
    const { data, error } = await supabase.rpc('order_ratings_pair', { p_order_id: id });
    if (error) {
      if (isMissingRatingRpc(error)) return; // الدالة لسه مش متشغّلة — بنكمل بالقراءة القديمة
      continue;
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) continue;
    ratingsPair[id] = {
      order_no: row.order_no,
      tech_stars: row.tech_stars,
      tech_note: row.tech_note,
      cust_stars: row.cust_stars,
      cust_note: row.cust_note,
    };
  }
}

async function rateOrder(orderId, stars, note, button) {
  lockLastTap();
  const order = (customerOrders || []).find((o) => o.id === orderId);
  if (!order || !order.technician_id) return;
  button.disabled = true;
  const text = String(note || '').trim().slice(0, 200);
  const payload = {
    order_id: orderId,
    customer_id: profile.id,
    technician_id: order.technician_id,
    stars,
  };
  let { error } = await supabase.rpc('rate_technician', { p_order_id: orderId, p_stars: stars, p_note: text || null });
  let noteDropped = false;
  if (error && isMissingRatingRpc(error)) {
    // الدالة لسه مش متشغّلة: بنكتب في الجدول زي الأول
    ({ error } = await supabase.from('order_ratings').insert({ ...payload, note: text || null }));
    if (error && isMissingNoteColumn(error)) {
      noteDropped = true;
      ({ error } = await supabase.from('order_ratings').insert(payload));
    }
  }
  if (error) {
    toast(mapRatingError(error), 'error');
    button.disabled = false;
    return;
  }
  toast(noteDropped ? 'شكرًا على التقييم. ملاحظتك هتتحفظ بعد تحديث قاعدة البيانات.' : 'شكرًا على التقييم.');
  await loadCustomerOrders();
}

// ---------------------------------------------------------------
// شيت تقييم إجباري على الرئيسية (العميل يقيّم الفني / الفني يقيّم العميل)
//  مفيش إغلاق: لا X ولا «بعدين» ولا ضغط بره ولا Esc. ميقفلش غير بعد الإرسال.
// ---------------------------------------------------------------
let rateSheet = null;
let techDoneOrdersCache = [];
// كاش الذاكرة لقوايم الفني، عشان الشاشة تفتح فورًا بدل ما تستنى السيرفر.
let techActiveOrdersCache = [];
let techCustomerNames = {};
let techRatedOrders = new Set();
let ratingSheetNoticeShown = false;
// لو قاعدة البيانات رفضت كتابة تقييم العميل (صلاحيات)، بنعلّم على الجهاز
// عشان الشيت الإجباري ما يفضلش يرجع في وشه كل مرة.
function customerLocalRatedKey(id) { return `fixit.rating-skipped.${id}`; }
function customerLocalRatedHas(id) {
  try { return window.localStorage.getItem(customerLocalRatedKey(id)) === '1'; } catch { return false; }
}
function markCustomerLocalRated(id) {
  try { window.localStorage.setItem(customerLocalRatedKey(id), '1'); } catch { /* ignore */ }
} // v376: رسالة تنبيه خاصة بالشيت متتغطاش برسالة «شكرًا»

function techRatedKey(id) { return `fixit.customer-rated.${id}`; }
function techRatedLocally(id) {
  try { return window.localStorage.getItem(techRatedKey(id)) === '1'; } catch { return false; }
}
function markTechRated(id) {
  techRatedOrders.add(id);
  try { window.localStorage.setItem(techRatedKey(id), '1'); } catch { /* ignore */ }
}

async function loadTechRatedOrders(ids) {
  techRatedOrders = new Set((ids || []).filter(techRatedLocally));
  if (!ids || !ids.length) return;
  await loadRatingsPair(ids, { force: true }).catch(() => {});
  let { data, error } = await supabase
    .from('order_customer_ratings')
    .select('order_id, stars, note')
    .eq('technician_id', profile.id)
    .in('order_id', ids);
  if (error) {
    // عمود الملاحظة ممكن يكون لسه مش متشغّل
    ({ data, error } = await supabase
      .from('order_customer_ratings')
      .select('order_id, stars')
      .eq('technician_id', profile.id)
      .in('order_id', ids));
  }
  if (error) return; // الجدول لسه مش متشغّل — بنعتمد على علامة الجهاز
  (data || []).forEach((row) => {
    techRatedOrders.add(row.order_id);
    if (row.stars) techMyRatings[row.order_id] = { order_id: row.order_id, stars: row.stars, note: row.note || '' };
  });
}

function ratingSheetOrderLabel(order) {
  const no = orderNumberValue(order, 0);
  const title = orderTitle(order);
  return [title, no ? `طلب رقم (${no})` : ''].filter(Boolean).join(' — ');
}

function openRatingSheet(role, order) {
  closeRatingSheet();
  const isCustomer = role === 'customer';
  const wrap = document.createElement('div');
  wrap.className = 'rate-sheet';
  wrap.id = 'rate-sheet';
  wrap.innerHTML = `
    <div class="rate-sheet-backdrop"></div>
    <div class="rate-card" role="dialog" aria-modal="true" aria-labelledby="rate-sheet-title">
      <p class="rate-sheet-title" id="rate-sheet-title">${isCustomer ? 'قيّم الفني' : 'قيّم العميل'}</p>
      <p class="rate-sheet-order">${esc(ratingSheetOrderLabel(order))}</p>
      <div class="rate-sheet-stars" data-rate-stars>
        ${[1, 2, 3, 4, 5].map((n) => `<button class="star-btn" data-sheet-rate="${n}" type="button" aria-label="${n} من 5">★</button>`).join('')}
      </div>
      <textarea class="rate-sheet-note" data-rate-note maxlength="200" rows="2" placeholder="${isCustomer ? 'ملاحظتك عن الفني' : 'ملاحظتك عن العميل'}"></textarea>
      <button class="btn btn-primary btn-sm rate-sheet-send" data-rate-submit type="button" disabled>إرسال التقييم</button>
    </div>`;
  document.body.appendChild(wrap);
  document.body.classList.add('rate-open');
  rateSheet = { role, order, stars: 0 };
  ratingSheetNoticeShown = false;
  wrap.querySelectorAll('[data-sheet-rate]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!rateSheet) return;
      rateSheet.stars = Number(btn.dataset.sheetRate) || 0;
      wrap.querySelectorAll('[data-sheet-rate]').forEach((b) => {
        b.classList.toggle('is-selected', Number(b.dataset.sheetRate) <= rateSheet.stars);
      });
      const send = wrap.querySelector('[data-rate-submit]');
      if (send) send.disabled = false;
    });
  });
  const submit = wrap.querySelector('[data-rate-submit]');
  if (submit) submit.addEventListener('click', submitRatingSheet);
}

function closeRatingSheet() {
  const wrap = document.getElementById('rate-sheet');
  if (wrap) wrap.remove();
  document.body.classList.remove('rate-open');
  rateSheet = null;
}

async function saveCustomerRating(order, stars, note) {
  lockLastTap();
  const text = note || null;
  const payload = {
    order_id: order.id,
    customer_id: profile.id,
    technician_id: order.technician_id,
    stars,
  };
  let { error } = await supabase.rpc('rate_technician', { p_order_id: order.id, p_stars: stars, p_note: text });
  if (error && isMissingRatingRpc(error)) {
    ({ error } = await supabase.from('order_ratings').insert({ ...payload, note: text }));
    if (error && isMissingNoteColumn(error)) {
      ({ error } = await supabase.from('order_ratings').insert(payload));
    }
  }
  if (error) {
    const msg = String(error.message || '');
    if (msg.includes('already_rated')) {
      myRatings[order.id] = { order_id: order.id, stars, note: text };
      return true;
    }
    if (error.code === '42501' || /row-level security|permission denied/i.test(msg)) {
      // صلاحية الكتابة مش مظبوطة: منقفلش الشيت الإجباري في وش العميل.
      markCustomerLocalRated(order.id);
      ratingSheetNoticeShown = true;
      toast('التقييم مش متخزن: صلاحية الإدخال في جدول order_ratings — كلّم الإدارة.');
      return true;
    }
    toast(mapRatingError(error), 'error');
    return false;
  }
  myRatings[order.id] = { order_id: order.id, stars, note: text };
  ratingsPair[order.id] = { ...(ratingsPair[order.id] || {}), tech_stars: stars, tech_note: text || null };
  return true;
}

async function saveTechRating(order, stars, note) {
  lockLastTap();
  const payload = {
    order_id: order.id,
    technician_id: profile.id,
    customer_id: order.customer_id || null,
    stars,
  };
  let { error } = await supabase.rpc('rate_customer', { p_order_id: order.id, p_stars: stars, p_note: note || null });
  if (error && isMissingRatingRpc(error)) {
    ({ error } = await supabase.from('order_customer_ratings').insert({ ...payload, note: note || null }));
    if (error && isMissingNoteColumn(error)) {
      ({ error } = await supabase.from('order_customer_ratings').insert(payload));
    }
  }
  if (error) {
    const msg = String(error.message || '');
    if (msg.includes('already_rated')) {
      markTechRated(order.id);
      return true;
    }
    if (error.code === '42P01' || /relation .* does not exist/i.test(msg)) {
      // الجدول لسه مش متشغّل: منقفلش الشيت في وش الفني للأبد.
      markTechRated(order.id);
      ratingSheetNoticeShown = true;
      toast('تقييم العميل محتاج جدول order_customer_ratings — كلّم الإدارة تشغّل الـSQL.');
      return true;
    }
    if (error.code === '42501' || /row-level security|permission denied/i.test(msg)) {
      // صلاحية الإدخال في الجدول مش مظبوطة: منقفلش الشيت في وش الفني للأبد.
      markTechRated(order.id);
      ratingSheetNoticeShown = true;
      toast('تقييم العميل محتاج إذن في قاعدة البيانات — كلّم الإدارة.');
      return true;
    }
    toast(mapRatingError(error), 'error');
    return false;
  }
  markTechRated(order.id);
  ratingsPair[order.id] = { ...(ratingsPair[order.id] || {}), cust_stars: stars, cust_note: note || null };
  return true;
}

async function submitRatingSheet() {
  if (!rateSheet) return;
  const { role, order, stars } = rateSheet;
  // v431 — التقييم إجباري: مفيش إرسال من غير نجمة
  if (!stars) {
    toast('اختار النجوم الأول.', 'error');
    return;
  }
  const wrap = document.getElementById('rate-sheet');
  const btn = wrap ? wrap.querySelector('[data-rate-submit]') : null;
  const noteEl = wrap ? wrap.querySelector('[data-rate-note]') : null;
  const note = noteEl ? noteEl.value.trim().slice(0, 200) : '';
  if (btn) btn.disabled = true;
  // v641 — بنعلّمه «اتقيّم» على الجهاز قبل الإغلاق، عشان مفيش أي رسم تاني
  // يعيد فتح الشيت الفاضي بعد الإرسال (الطلب نفسه بقى مكتمل في نفس اللحظة).
  if (role === 'technician') markTechRated(order.id);
  else markCustomerLocalRated(order.id);
  // v641 — الشيت بيقفل في نفس اللحظة والتقييم بيتبعت في الخلفية؛
  // لو الإرسال فشل بتظهر رسالة فوق زي أي عملية تانية.
  closeRatingSheet();
  if (!ratingSheetNoticeShown) toast('شكرًا على التقييم.');
  const saving = role === 'customer'
    ? saveCustomerRating(order, stars, note)
    : saveTechRating(order, stars, note);
  saving.then((ok) => {
    if (!ok) return; // الدالتين دول بيطلّعوا رسالتهم بنفسهم
    refreshRatingDots();
    if (role === 'customer') renderOrderDetail();
    else renderTechOrderDetail();
  }).catch((err) => {
    toast(isOfflineError(err) ? 'النت قطع — التقييم هيتبعت لما يرجع.' : mapError(err), 'error');
  });
}

// v294: الطلب في «طلباتي» بقى كارت الحالة نفسه (النوع + رقم الطلب + شريط الحالات)
// وزرار «تفاصيل» بيفتح صفحة تفاصيل الطلب.
function customerCard(order, names, orderNo, offerCount) {
  // v628 — الطلب اللي لسه ما اترفعش مبقاش له رقم على السيرفر
  const noLabel = order._queued ? 'رقم الطلب' : (orderNo ? `رقم الطلب (${esc(String(orderNo))})` : 'رقم الطلب');
  const cancelled = order.status === 'cancelled';
  // الكارت كله بيتضغط ويفتح التفاصيل: التخصص على اليمين ورقم الطلب على الشمال، ومفيش زرار «تفاصيل».
  return `
  <article class="card order-head-card order-row" data-order-card="${esc(order.id)}" data-order-open="${esc(order.id)}" role="button" tabindex="0" aria-label="تفاصيل الطلب: ${esc(orderTitle(order))}">
    <div class="order-head-top">
      <strong class="order-row-title">${esc(orderTitle(order))}</strong>
      <span class="order-row-no">${noLabel}</span>
    </div>
    ${order._queued ? `<div class="order-queued-note">${esc(order._queuedMsg || 'بإنتظار توصيل الانترنت')}</div>` : ''}
    ${cancelled ? `<div class="order-head-cancel">${statusBadge(order.status)}</div>` : stepsHtml(order, offerCount, 'list')}
  </article>`;
}

let detailOrderId = '';

function openOrderDetail(id, step) {
  if (!id) return;
  // لو على الطلب عرض جديد لسه ما اتفتحش، الصفحة بتفتح على خانة «وصل عرض» على طول
  const freshOffer = newOfferOrderIds.has(id) || computeNewOffers(offerLatestCache).has(id);
  const wanted = Number(step);
  if (Number.isInteger(wanted) && wanted >= 0 && wanted <= 3) {
    // v464 — الدوسة على دايرة في «طلباتي» بتفتح الطلب على نفس الخانة
    detailOpenStep = wanted;
  } else if (detailOrderId !== id || freshOffer) {
    detailOpenStep = freshOffer ? 1 : 0;
  }
  detailOrderId = id;
  // v616 — نقطة كارت العرض بتتحسب هنا قبل ما إشعارات الطلب تتعلّم مقروءة،
  // عشان تظهر في الزيارة دي وتختفي في الزيارة اللي بعدها.
  offerCauseVisit = { id: String(id), on: offerCauseUnread(id) };
  // v617 — فتح الطلب = خروج من اللستة، فنقط اللستة بتتعلّم مقروءة هنا
  flushPendingReads();
  showHomePart('order');
  markOrderNotifsRead(id);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// v540 — اسم خطوة العميل بقى «جار التنفيذ» زي اسم الخانة بالحرف
const STEP_LABELS = ['تم الطلب', 'وصل عرض', 'جار التنفيذ', 'تم الإصلاح'];

// رقم الطلب الحقيقي من orders.order_no، ولو لسه null بنرجع لترتيب القايمة
function orderNumberValue(order, fallback) {
  const raw = order && order.order_no;
  if (raw === null || raw === undefined || raw === '') return fallback;
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}

// v636 — صف الطلب ممكن يفضل «مفتوح» في الداتابيز بعد ما العميل يختار عرض (صف قديم/متأخر).
// العرض اللي حالته «مختار» هو الدليل الحقيقي إن العميل اختار، فالطلب بيتقرا مقبول في
// الشريط والكارت والعدادات، ومش بنستنى صف الطلب يتحدّث.
const chosenOfferTech = {};
// v642 — سعر العرض المختار لكل طلب، عشان رسالة الواتساب فيها «السعر المتفق عليه»
const chosenOfferPrice = {};
let chosenOfferOrderIds = new Set();
// v637 — الطلبات اللي العميل دوس عليها «قبول» على الجهاز ده. مفيش حاجة بتمسحها،
// فالشريط بيمشي على «جار التنفيذ» في نفس لحظة الدوسة حتى لو القايمة لسه ما وصلتش.
const acceptedOrderIds = new Set();

// v637 — تغيير الحالة على الشاشة فورًا، والنداء للسيرفر بعدها
function markOrderAccepted(orderId, extra) {
  const id = String(orderId || '');
  if (!id) return;
  acceptedOrderIds.add(id);
  customerOrders = (customerOrders || []).map((o) => (String(o.id) === id ? Object.assign({}, o, { status: 'accepted' }, extra || {}) : o));
  paintCustomerOrders(customerOrders);
  if (String(detailOrderId) === id) renderOrderDetail();
}

function unmarkOrderAccepted(orderId, prevStatus) {
  const id = String(orderId || '');
  if (!id) return;
  acceptedOrderIds.delete(id);
  customerOrders = (customerOrders || []).map((o) => (String(o.id) === id ? Object.assign({}, o, { status: prevStatus || 'open' }) : o));
  paintCustomerOrders(customerOrders);
  if (String(detailOrderId) === id) renderOrderDetail();
}

function orderHasChosenOffer(order) {
  if (!order) return false;
  const id = String(order.id || '');
  if (!id) return false;
  if (acceptedOrderIds.has(id)) return true;
  return chosenOfferOrderIds.has(id);
}

function orderStep(order, offerCount) {
  const s = String(order.status || '');
  if (s === 'done') return 3;
  if (s === 'accepted' || s === 'in_progress') return 2;
  if (s === 'open' && orderHasChosenOffer(order)) return 2;
  if (offerCount > 0) return 1;
  return 0;
}

function stepsHtml(order, offerCount, tap) {
  const now = orderStep(order, offerCount);
  const tag = tap ? 'button' : 'div';
  // v464 — في كارت «طلباتي» كل دايرة بقت زرار لوحده بيفتح الطلب على خانتها
  const listTap = tap === 'list';
  return `<div class="steps${tap ? ' is-tap' : ''}">${STEP_LABELS.map((label, i) => {
    const cls = i < now ? 'is-done' : (i === now ? 'is-now' : '');
    const inner = i <= now ? '✓' : String(i + 1);
    const a = listTap
      ? ` type="button" data-order-step="${i}" aria-label="${label}"`
      : (tap ? ` type="button" data-step="${i}" aria-controls="step-panel" aria-expanded="false"` : '');
    return `<${tag} class="step ${cls}"${a}><span class="step-dot">${inner}</span><span class="step-label">${label}</span></${tag}>`;
  }).join('')}</div>`;
}

// الضغط على أي خطوة في كارت التفاصيل بيفتح تحتها بياناتها
let detailOpenStep = -1;
let stepPanelRequest = 0;

// Labels reuse the wording of the technician's own orders screen (قيد/تم التنفيذ).
// That screen has no cancellation cell, so red uses the app's existing status label.
const TECH_ORDER_COUNT_STATES = [
  { key: 'cancelled', label: STATUS_LABELS.cancelled },
  { key: 'in_progress', label: STATUS_LABELS.in_progress },
  { key: 'done', label: STATUS_LABELS.done },
];

function techOrderCountsHtml(counts) {
  if (!counts || !TECH_ORDER_COUNT_STATES.every(({ key }) => Number.isSafeInteger(counts[key]) && counts[key] >= 0)) return '';
  return `<span class="step-tech-counts" dir="rtl" role="list" aria-label="طلبات الفني حسب الحالة">
    ${TECH_ORDER_COUNT_STATES.map(({ key, label }) => `<span class="step-tech-count" data-status="${key}" role="listitem" aria-label="${label}: ${counts[key]}"><span class="step-tech-count-label" aria-hidden="true">${esc(label)}</span><span class="step-tech-count-number" aria-hidden="true">${counts[key]}</span></span>`).join('')}
  </span>`;
}

// عدادات كارت الفني: تم الإلغاء / قيد التنفيذ / تم التنفيذ (مفيش حالة «تحت التنفيذ» عند الفني).
const CARD_COUNT_STATES = [
  { key: 'cancelled', label: 'تم الإلغاء' },
  { key: 'in_progress', label: 'قيد التنفيذ' },
  { key: 'done', label: 'تم التنفيذ' },
];

function cardCountTilesHtml(counts) {
  if (!counts || !CARD_COUNT_STATES.every(({ key }) => Number.isSafeInteger(counts[key]) && counts[key] >= 0)) return '';
  return `<span class="step-count-tiles" dir="rtl" role="list" aria-label="حالات طلبات الفني">
    ${CARD_COUNT_STATES.map(({ key, label }) => `<span class="step-count-tile" data-status="${key}" role="listitem" aria-label="${label}: ${counts[key]}"><span class="step-count-tile-number" aria-hidden="true">${counts[key]}</span><span class="step-count-tile-label" aria-hidden="true">${esc(label)}</span></span>`).join('')}
  </span>`;
}

// نفس مصدر الملف الشخصي (order_counts) لو موجود، وبعده دالة tech_job_counts، وبعدها عدّ من جدول الطلبات.
async function loadTechJobCounts(techId, known) {
  if (known && CARD_COUNT_STATES.every(({ key }) => Number.isSafeInteger(known[key]) && known[key] >= 0)) return known;
  if (!techId) return null;
  // العدادات من الدالة (security definer) فمش بتتأثر بصلاحيات القراءة.
  let res = null;
  try {
    res = await supabase.rpc('tech_job_counts', { p_tech_ids: [techId] });
  } catch (error) {
    res = null;
  }
  if (res && !res.error && Array.isArray(res.data) && res.data.length) {
    const row = res.data.find((item) => String(item.technician_id) === String(techId)) || res.data[0];
    // الدالة بترجّع cancelled_count بدل open_count. لو النسخة القديمة لسه متشغّلة،
    // القيمة بتبقى NaN فبنروح للعدّ من الجدول بدل ما نعرض رقم غلط.
    const fromRpc = {
      cancelled: Number(row.cancelled_count),
      in_progress: Number(row.active_count),
      done: Number(row.done_count),
    };
    if (CARD_COUNT_STATES.every(({ key }) => Number.isSafeInteger(fromRpc[key]) && fromRpc[key] >= 0)) return fromRpc;
  }
  // الدالة لسه مش متشغّلة أو رجّعت خطأ: بنعدّ من جدول الطلبات زي الأول.
  const groups = [['cancelled'], ['accepted', 'in_progress'], ['done']];
  try {
    const values = await Promise.all(groups.map(async (list) => {
      const { count, error } = await supabase.from('orders')
        .select('*', { count: 'exact', head: true })
        .eq('technician_id', techId)
        .in('status', list);
      return error || !Number.isInteger(count) ? null : count;
    }));
    if (values.some((value) => value === null)) return null;
    return { cancelled: values[0], in_progress: values[1], done: values[2] };
  } catch (error) {
    return null;
  }
}

function stepRowsHtml(rows, extraClass) {
  if (!rows.length) return '<p class="muted">مفيش بيانات هنا لسه.</p>';
  return `<ul class="step-list${extraClass ? ' ' + extraClass : ''}">${rows.map((r) => {
    if (r[3] === 'order-counts') return `<li class="step-order-count-row"><b>طلبات الفني</b>${r[1]}</li>`;
    // v430 — مربع عنوان «عروض الفنيين» فوق كروت العروض
    if (r[3] === 'offers') return `<li class="step-offers-row"><p class="detail-block-head">عروض الفنيين</p>${r[1]}</li>`;
    if (r[3] === 'rating-chip') return `<li class="step-rating-row"><b>التقييم</b>${r[1]}</li>`;
    if (r[3] === 'counts-tiles') return `<li class="step-counts-row">${r[1]}</li>`;
    if (r[3] === 'rating-line') return `<li class="step-rating-line"><b>${esc(r[0])}</b><span>${r[1]}</span></li>`;
    if (r[3] === 'order-log') return `<li class="step-log-row"><b>${esc(r[0])}</b>${r[1]}</li>`;
    // v549 — كارت المبلغ المتفق عليه: نفس الشكل عند الفني والعميل، أعرض وأطول شوية
    if (r[3] === 'money') return `<li class="step-money-row"><b>${esc(r[0])}</b><span>${r[1]}</span></li>`;
    if (r[3] === 'block') return `<li class="step-block-row"><b>${esc(r[0])}</b><span>${r[1]}</span></li>`;
    // v526 — صف الملاحظة: بيكبر مع النص بدل ما يتقص في سطر
    if (r[3] === 'note') return `<li class="step-note-row"><b>${esc(r[0])}</b><span>${r[1]}</span></li>`;
    return `<li><b>${esc(r[0])}${r[2] || ''}</b><span>${r[1]}</span></li>`;
  }).join('')}</ul>`;
}

const RATING_LEVELS = [1, 2, 3, 4, 5];

async function loadTechRatingBreakdown(techId) {
  // مجاميع من الدالة: عدد لكل نجمة، من غير أي ملاحظات ولا صفوف.
  const { data, error } = await supabase.rpc('tech_rating_stats', { p_tech_ids: [techId] });
  if (!error && data) return countsFromStats(data, techId);
  if (!isMissingRatingRpc(error)) return null;
  // الدالة لسه مش متشغّلة: العد المباشر زي الأول
  const counts = await Promise.all(RATING_LEVELS.map(async (stars) => {
    const { count, error: countError } = await supabase.from('order_ratings')
      .select('*', { count: 'exact', head: true })
      .eq('technician_id', techId)
      .eq('stars', stars);
    return countError || !Number.isInteger(count) ? null : count;
  })).catch(() => null);
  return counts && counts.every((count) => count !== null) ? counts : null;
}


function ratingBreakdownHtml(counts) {
  if (!counts) return 'التقييم مش متاح دلوقتي';
  return `<span class="step-rating-breakdown" dir="rtl" role="list" aria-label="عدد تقييمات العملاء حسب النجوم">
    ${RATING_LEVELS.map((level, i) => `<span class="step-rating-level" data-level="${level}" role="listitem" aria-label="${level} من 5 نجوم: ${counts[i]} تقييم">
      <svg viewBox="0 0 24 24" aria-hidden="true">${level === 5 ? '<defs><linearGradient id="step-star-gold" x1="0%" y1="0%" x2="85%" y2="100%"><stop offset="0%" stop-color="#fff5b3"/><stop offset="36%" stop-color="#ffd84a"/><stop offset="68%" stop-color="#f5ae13"/><stop offset="100%" stop-color="#ce7f08"/></linearGradient></defs>' : ''}<path d="M12 2.6l2.8 5.7 6.3.9-4.55 4.43 1.07 6.27L12 16.93l-5.62 2.97 1.07-6.27L2.9 9.2l6.3-.9z"/></svg>
      <span aria-hidden="true">${counts[i]}</span>
    </span>`).join('')}
  </span>`;
}

// بيانات الفني في صفوف واحدة: نفسها بتغذّي صفحة بيانات الفني وخانة «جاري التنفيذ».
// options: { callablePhone, linkName } — الرقم في صفحة الفني معطّل، وفي «جاري التنفيذ» بيتصل.
async function techDetailRows(techId, options) {
  const opts = options || {};
  if (!techId) return [];
  const known = (customerOrderNames || {})[techId] || null;
  let t = known;
  // أسماء الطلبات مش بتيجي معاها التخصصات، فبنجيبها من نفس استعلام الفنيين اللي كارت العرض بيستخدمه.
  if (!t || !Array.isArray(t.specialties)) {
    const fetched = await loadOfferTechs([techId]);
    t = { ...(fetched[techId] || {}), ...(t || {}) };
  }
  // v616 — قبل كده كان بيرجع صف واحد باسم «فني» وباقي الصفحة فاضية
  const hasData = !!t && (String(t.full_name || '').trim() !== ''
    || t.governorate_id != null || t.area_id != null
    || (Array.isArray(t.specialties) && t.specialties.length > 0) || !!t.phone);
  if (!hasData) return [];
  // Only registered service-area IDs from the approved technician data for this order.
  // Do not fall back to a profile address, order address, or location coordinates.
  const area = t.area_id == null ? null : catalog.areas.find((item) => String(item.id) === String(t.area_id));
  const govId = t.governorate_id ?? area?.governorate_id;
  const gov = govId == null ? null : catalog.governorates.find((item) => String(item.id) === String(govId));
  const areaName = area && String(area.governorate_id) === String(govId) ? area.name : '';
  const coverage = [areaName, gov?.name].filter(Boolean).join('، ');
  const knownSpecialties = new Map(specialtyChoices().map(({ slug, name }) => [slug, name]));
  const specs = Array.isArray(t.specialties) ? [...new Set(t.specialties.map((key) =>
    CATEGORIES.find(({ id }) => id === key)?.label || knownSpecialties.get(key)).filter(Boolean))] : [];
  // Use only pre-authorized aggregates supplied for this technician.
  const nameInner = `<span class="step-tech-name">${esc(techCardName(t))}${verifiedBadgeHtml(t && t.is_verified)}${techAvatarHtml(t, 'is-sm')}</span>`;
  const nameHtml = opts.linkName
    ? `<button class="step-tech-open" type="button" data-tech-open="${esc(techId)}">${nameInner}</button>`
    : nameInner;
  // كارت «جاري التنفيذ»: نفس البيانات لكن بترتيب وتسميات الملف الشخصي المرجعي.
  if (opts.cardStyle) {
    const rows = [['الاسم', nameHtml]];
    if (t.phone && !opts.hidePhone) {
      rows.push(['رقم الفون', opts.callablePhone === false
        ? `<span class="step-tech-phone-off">${esc(t.phone)}</span>`
        : phoneChipHtml(t.phone, opts.order ? waIntroText(opts.order, techCardName(t), opts.orderNo, opts.price) : '')]);
    }
    rows.push(['نوع الحساب', 'فني']);
    if (specs.length) rows.push(['التخصص', esc(specs.join(' · '))]);
    if (opts.withRating !== false) {
      const counts = await loadTechRatingBreakdown(techId);
      rows.push(['التقييم', counts ? `<div class="step-star-chip is-plain">${ratingBreakdownHtml(counts)}</div>` : ratingBreakdownHtml(null), '', 'rating-chip']);
    }
    const tiles = cardCountTilesHtml(await loadTechJobCounts(techId, t.order_counts));
    if (tiles) rows.push(['', tiles, '', 'counts-tiles']);
    return rows;
  }
  const rows = [['الفني', nameHtml]];
  if (t.phone && !opts.hidePhone) {
    rows.push(['الجوال', opts.callablePhone === false
      ? `<span class="step-tech-phone-off">${esc(t.phone)}</span>`
      : phoneChipHtml(t.phone)]);
  }
  if (coverage) rows.push(['منطقة العمل', esc(coverage)]);
  if (specs.length) rows.push(['تخصص الفني', esc(specs.join(' · '))]);
  // التقييم في مربع لوحده: «التقييم» على اليمين والنجوم وعددها على الشمال.
  // في شاشة الطلب بيظهر بس في خانة «تم الإصلاح» (withRating: false قبل كده).
  if (opts.withRating !== false) {
    const counts = await loadTechRatingBreakdown(techId);
    rows.push(['التقييم', counts ? `<div class="step-star-chip">${ratingBreakdownHtml(counts)}</div>` : ratingBreakdownHtml(null), '', 'rating-chip']);
  }
  // v494 — عدادات الأعمال تحت التقييم بنفس شكل كارت «جاري التنفيذ»: 3 صناديق جنب بعض
  // (تم الإلغاء / قيد التنفيذ / تم التنفيذ)، الرقم فوق والليبل تحته، وكل رقم بلونه.
  const tiles = cardCountTilesHtml(await loadTechJobCounts(techId, t.order_counts));
  if (tiles) rows.push(['', tiles, '', 'counts-tiles']);
  return rows;
}

async function stepPanelRows(order, i) {
  if (i === 0) {
    const rows = [['نوع العطل', esc(orderTitle(order))]];
    const a = order.answers || {};
    Object.entries(a).forEach(([k, v]) => {
      if (!v || k === 'photo') return;
      rows.push([FIELD_LABELS[k] || k, esc(String(v))]);
    });
    rows.push(...addressRows(order.address));
    rows.push(['اتعمل', esc(fmtDate(order.created_at))]);
    return rows;
  }
  if (i === 1) {
    const pendingQuery = (cols) => supabase
      .from('order_offers')
      .select(cols)
      .eq('order_id', order.id)
      .eq('status', 'pending')
      .order('created_at', { ascending: true });
    let pendingRes = await pendingQuery('id,price,note,technician_id,visit_date,updated_at,technician_name,technician_avatar_path');
    if (pendingRes.error && isMissingOfferSnapshotColumn(pendingRes.error)) {
      pendingRes = await pendingQuery('id,price,note,technician_id,visit_date,updated_at');
    }
    if (pendingRes.error && isMissingVisitColumn(pendingRes.error)) {
      pendingRes = await pendingQuery('id,price,note,technician_id,updated_at');
    }
    const { data, error } = pendingRes;
    // v429 — لو قراءة العروض نفسها فشلت، منقولش «مفيش عروض»؛ بنقول إن فيه مشكلة قراءة.
    if (error) return [['العروض', 'مقدرتش أجيب العروض — جرّب تحديث الصفحة.', '', 'block']];
    // v427 — العرض اللي العميل رفضه بيتشال من الشاشة على طول.
    // v429 — ولو السيرفر رجّعه pending بسعر جديد (الفني بعته تاني)، العلامة بتتفك والعرض بيظهر.
    const offers = (data || []).filter((o) => {
      const markAt = rejectedOfferMarks.get(String(o.id));
      if (!markAt) return true;
      const updatedAt = o.updated_at ? new Date(o.updated_at).getTime() : 0;
      if (updatedAt && updatedAt > markAt - 5000) {
        rejectedOfferMarks.delete(String(o.id));
        return true;
      }
      return false;
    });
    if (offers.length) {
      const techs = await loadOfferTechs(offers.map((o) => o.technician_id));
      const cards = offers.map((o) => {
        const t = techs[o.technician_id];
        const view = offerTechView(t, o);
        return {
          id: o.id,
          techId: o.technician_id,
          avatarPath: view.avatarPath,
          verified: view.verified,
          name: view.name,
          area: techAreaLabel(t),
          price: o.price,
          note: o.note,
          visit: visitLabel(o.visit_date),
        };
      });
      await collectOfferAvatarUrls(cards);
      return [['', offerListHtml(cards), '', 'offers']];
    }
    // بعد ما العميل يختار: الخانة تعرض العرض المختار بدل رسالة «لسه مفيش عروض».
    const chosenQuery = (cols) => supabase
      .from('order_offers')
      .select(cols)
      .eq('order_id', order.id)
      .eq('status', 'chosen')
      .order('created_at', { ascending: true })
      .limit(1);
    let chosenRes = await chosenQuery('id,price,note,technician_id,visit_date,technician_name,technician_avatar_path');
    if (chosenRes.error && isMissingOfferSnapshotColumn(chosenRes.error)) {
      chosenRes = await chosenQuery('id,price,note,technician_id,visit_date');
    }
    if (chosenRes.error && isMissingVisitColumn(chosenRes.error)) {
      chosenRes = await chosenQuery('id,price,note,technician_id');
    }
    const { data: chosen, error: chosenErr } = chosenRes;
    if (chosenErr || !chosen || !chosen.length) return [];
    const pick = chosen[0];
    // v495 — بنجيب كل عروض الطلب: المختار عادي والباقي مطموس، مش بيتشال من القايمة.
    const allQuery = (cols) => supabase
      .from('order_offers')
      .select(cols)
      .eq('order_id', order.id)
      .order('created_at', { ascending: true });
    let allRes = await allQuery('id,price,note,technician_id,visit_date,status,technician_name,technician_avatar_path');
    if (allRes.error && isMissingOfferSnapshotColumn(allRes.error)) {
      allRes = await allQuery('id,price,note,technician_id,visit_date,status');
    }
    if (allRes.error && isMissingVisitColumn(allRes.error)) {
      allRes = await allQuery('id,price,note,technician_id,status');
    }
    const allOffers = (allRes && !allRes.error && Array.isArray(allRes.data) && allRes.data.length)
      ? allRes.data
      : [pick];
    const techIds = allOffers.map((o) => o.technician_id);
    const techs = await loadOfferTechs(techIds);
    const cards = allOffers.map((o) => {
      const t = techs[o.technician_id];
      const view = offerTechView(t, o);
      return {
        id: o.id,
        techId: o.technician_id,
        avatarPath: view.avatarPath,
        verified: view.verified,
        name: view.name,
        area: techAreaLabel(t),
        price: o.price,
        note: o.note,
        visit: visitLabel(o.visit_date),
        chosen: String(o.id) === String(pick.id) || o.status === 'chosen',
      };
    });
    await collectOfferAvatarUrls(cards);
    return [['', offerListHtml(cards), '', 'offers']];
  }
  if (i === 2) {
    if (!order.technician_id) return [];
    // v642 — رقم الطلب والسعر المتفق عليه بيدخلوا في رسالة الواتساب الجاهزة
    const byAge = (customerOrders || []).slice().sort((x, y) => new Date(x.created_at) - new Date(y.created_at));
    const idx = byAge.findIndex((o) => o.id === order.id);
    const no = idx >= 0 ? orderNumberValue(order, idx + 1) : (order.order_no || '');
    return techDetailRows(order.technician_id, {
      callablePhone: true, linkName: true, cardStyle: true,
      order, orderNo: no, price: chosenOfferPrice[String(order.id)],
    });
  }
  // الترتيب: المبلغ المتفق عليه، الملاحظة، سجل الطلب، وبعدين التقييمين.
  if (order.status !== 'done') return [];
  if (!techRatingsLoaded.has(order.id)) {
    techRatingsLoaded.add(order.id);
    await loadTechRatingsToCustomer([order]);
  }
  await loadRatingsPair([order.id], { force: true });
  if (!chosenOfferLoaded.has(order.id)) {
    chosenOfferLoaded.add(order.id);
    await loadChosenOffer(order.id);
  }
  const pair = ratingsPair[order.id] || {};
  const mine = pair.tech_stars ? { stars: pair.tech_stars, note: pair.tech_note } : myRatings[order.id];
  const theirs = pair.cust_stars ? { stars: pair.cust_stars, note: pair.cust_note } : techRatingsForCustomer[order.id];
  const deal = chosenOfferCache[order.id] || {};
  const dealNote = String(deal.note || '').trim();
  const hasPrice = deal.price !== null && deal.price !== undefined && deal.price !== '';
  const rows = [];
  if (hasPrice) rows.push(['المبلغ المتفق عليه', `${esc(fmtPrice(deal.price))} ج.م`, '', 'money']);
  if (dealNote) rows.push(['الملاحظة', `<p class="step-rate-note step-deal-note">${esc(dealNote)}</p>`, '', 'block']);
  rows.push(
    ['سجل الطلب', orderLogHtml(order), '', 'order-log'],
    ['تقييمك للفني', mine ? ratingWithNoteHtml(mine) : '<span class="step-rate-empty">لسه ما قيّمتش الفني.</span>', '', 'rating-line'],
    ['تقييم الفني ليك', theirs ? ratingWithNoteHtml(theirs) : '<span class="step-rate-empty">الفني لسه ما قيّمكش.</span>', '', 'rating-line'],
  );
  return rows;
}

// العرض المختار للطلب: المبلغ المتفق عليه والملاحظة اللي معاه.
let chosenOfferCache = {};
let chosenOfferLoaded = new Set();

async function loadChosenOffer(orderId) {
  const { data, error } = await supabase
    .from('order_offers')
    .select('price,note')
    .eq('order_id', orderId)
    .eq('status', 'chosen')
    .order('created_at', { ascending: true })
    .limit(1);
  if (error) return false;
  chosenOfferCache[orderId] = (data && data[0]) || {};
  return true;
}

// نجوم التقييم وتحتها الملاحظة لو موجودة.
function ratingWithNoteHtml(rating) {
  const stars = mineStarsHtml(rating.stars);
  const note = String(rating.note || '').trim();
  return `${stars}${note ? `<p class="step-rate-note">${esc(note)}</p>` : ''}`;
}

const ORDER_LOG_LABELS = {
  open: 'تم الطلب',
  accepted: 'قبلت العرض',
  in_progress: 'بدأ التنفيذ',
  done: 'تم الإصلاح',
  cancelled: 'تم الإلغاء',
};

// سجل الطلب: وقت الطلب، وقت وصول العرض، وقت القبول، ووقت التنفيذ — من بيانات الطلب نفسها.
// v529 — سجل الطلب: أربع خطوات بكلمات ثابتة، وكل سطر من بيانات حقيقية موجودة بس.
const ORDER_LOG_STEPS = {
  order: 'تم الطلب',
  offer: 'تم العرض',
  accept: 'تم الموافقه',
  done: 'تم الإصلاح',
  cancel: 'تم الإلغاء',
};

// عروض الطلب (كلها) — بنقراها لكل طلب في صفحة التفاصيل، مش معتمدين على كاش القوايم
let orderOffersLogCache = {};
const orderOffersLogPending = new Map();

async function loadOrderOffersLog(orderId) {
  if (!orderId) return [];
  if (orderOffersLogCache[orderId]) return orderOffersLogCache[orderId];
  if (orderOffersLogPending.has(orderId)) return orderOffersLogPending.get(orderId);
  const job = (async () => {
    let cols = 'id, created_at, updated_at, status, technician_id';
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const { data, error } = await supabase
        .from('order_offers')
        .select(cols)
        .eq('order_id', orderId)
        .order('created_at', { ascending: true });
      if (!error) return data || [];
      const next = dropMissingCols(cols, error.message);
      if (!next) break;
      cols = next;
    }
    return [];
  })().then((rows) => {
    orderOffersLogCache[orderId] = rows;
    orderOffersLogPending.delete(orderId);
    return rows;
  }).catch(() => {
    orderOffersLogCache[orderId] = [];
    orderOffersLogPending.delete(orderId);
    return [];
  });
  orderOffersLogPending.set(orderId, job);
  return job;
}

// أعمدة وقت الطلب اللي ممكن تكون موجودة (اللي مش موجود بيتشال وبنكمّل)
let orderTimesCache = {};

async function loadOrderTimes(orderId) {
  if (!orderId) return {};
  if (orderTimesCache[orderId]) return orderTimesCache[orderId];
  let cols = 'id, updated_at, accepted_at, started_at, completed_at, cancelled_at';
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const { data, error } = await supabase.from('orders').select(cols).eq('id', orderId).limit(1);
    if (!error) {
      orderTimesCache[orderId] = (data && data[0]) || {};
      return orderTimesCache[orderId];
    }
    const next = dropMissingCols(cols, error.message);
    if (!next) break;
    cols = next;
  }
  orderTimesCache[orderId] = {};
  return orderTimesCache[orderId];
}

function buildOrderLogRows(order, mode) {
  if (!order) return [];
  const offers = orderOffersLogCache[order.id] || [];
  const times = orderTimesCache[order.id] || {};
  const events = order.order_events || [];
  const myId = profile && profile.id ? String(profile.id) : '';
  const mineOffers = mode === 'tech' && myId
    ? offers.filter((o) => String(o.technician_id) === myId)
    : [];
  const rows = [];
  const seen = new Set();
  const add = (label, when) => {
    if (!when || seen.has(label)) return;
    const t = new Date(when).getTime();
    if (!Number.isFinite(t)) return;
    seen.add(label);
    rows.push({ t, label, when });
  };
  const eventTime = (status) => {
    const hit = events.find((e) => e && e.to_status === status);
    return hit ? hit.created_at : '';
  };
  // 1) تم الطلب
  add(ORDER_LOG_STEPS.order, order.created_at);
  // 2) بعت عرض — عند الفني عرضه هو، وعند العميل أول عرض وصل للطلب
  const firstOffer = (mineOffers.length ? mineOffers : offers)[0];
  add(ORDER_LOG_STEPS.offer, firstOffer && firstOffer.created_at);
  // 3) العميل وافق — وقت اختيار العرض
  const chosen = offers.find((o) => String(o.status) === 'chosen');
  add(ORDER_LOG_STEPS.accept,
    eventTime('accepted')
    || (chosen && (chosen.updated_at || chosen.created_at))
    || times.accepted_at);
  // 4) تم الإصلاح — وقت ما الطلب اتقفل
  add(ORDER_LOG_STEPS.done, eventTime('done') || times.completed_at);
  // 5) الإلغاء لو حصل
  if (String(order.status) === 'cancelled') add(ORDER_LOG_STEPS.cancel, eventTime('cancelled') || times.cancelled_at);
  // الترتيب بترتيب الخطوات نفسه (تم الطلب ← بعت عرض ← العميل وافق ← تم الإصلاح)،
  // وبالوقت جوه نفس الخطوة — عشان السجل يفضل مفهوم حتى لو وقتين متقاربين أو متعارضين.
  const rank = (label) => Object.values(ORDER_LOG_STEPS).indexOf(label);
  rows.sort((a, b) => (rank(a.label) - rank(b.label)) || (a.t - b.t));
  return rows;
}

function orderLogRows(order) {
  return buildOrderLogRows(order, 'customer');
}

// v549 — سجل الطلب بنفس شكل كارت العميل بالظبط (عنوان في شريط + كل خطوة في صندوق)
function orderLogHtmlTech(order) {
  const rows = buildOrderLogRows(order, 'tech');
  if (!rows.length) return '<span class="step-rate-empty">مفيش سجل متاح.</span>';
  return `<ul class="step-log">${rows.map((row) => `<li><b>${esc(row.label)}</b><time>${esc(fmtDate(row.when))}</time></li>`).join('')}</ul>`;
}

function orderLogHtml(order) {
  const rows = orderLogRows(order);
  if (!rows.length) return '<span class="step-rate-empty">مفيش سجل متاح.</span>';
  return `<ul class="step-log">${rows.map((row) => `<li><b>${esc(row.label)}</b><time>${esc(fmtDate(row.when))}</time></li>`).join('')}</ul>`;
}

// كارت العرض: أفاتار واسم ومنطقة وسعر، كلمة الفني، والموعد. تقييم الفني اتشال من الكارت،
// والضغط على الاسم أو الأفاتار بيفتح ورقة بيانات الفني (نفس مربعات خانة «جاري التنفيذ»).
const OFFER_TOOLS_ICON = `<svg class="oc-avatar-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M22.7 19l-9.1-9.1c.9-2.3.4-5-1.5-6.9-2-2-5-2.4-7.4-1.3L9 6 6 9 1.6 4.7C.4 7.1.9 10.1 2.9 12.1c1.9 1.9 4.6 2.4 6.9 1.5l9.1 9.1c.4.4 1 .4 1.4 0l2.3-2.3c.5-.4.5-1.1.1-1.4z"/>
    </svg>`;

// v511 — العميل عند الفني: الاسم والصورة من أول لحظة (قبل ما يقبل أي حاجة)،
// والموبايل لسه مخفي لحد ما الطلب يتقبل. صورة العميل بتيجي من profiles.avatar_path.
const CUSTOMER_PERSON_ICON = `<svg class="oc-avatar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <circle cx="12" cy="8" r="3.4"/><path d="M5 20c0-3.3 3.1-5.4 7-5.4s7 2.1 7 5.4"/>
    </svg>`;

let techCustomerProfiles = {};
const techCustomerProfilePending = new Map(); // id -> الطلب الشغال (عشان مفيش طلب مكرر)

async function loadTechCustomerProfiles(ids) {
  const wanted = [...new Set((ids || []).filter(Boolean).map(String))]
    .filter((id) => !techCustomerProfiles[id]);
  if (!wanted.length) return;
  const fresh = wanted.filter((id) => !techCustomerProfilePending.has(id));
  if (fresh.length) {
    const job = loadProfileNames(fresh).then((rows) => {
      Object.keys(rows || {}).forEach((id) => { techCustomerProfiles[id] = rows[id]; });
    }).catch(() => {});
    fresh.forEach((id) => techCustomerProfilePending.set(id, job));
    await job;
  }
  await Promise.all(wanted.map((id) => techCustomerProfilePending.get(id)).filter(Boolean));
}

// الاسم من بروفايل العميل، ولو مش متاح بنرجع لاسم الطلب نفسه (متخزن على الطلب دايماً).
function customerDisplay(order) {
  const id = order && order.customer_id ? String(order.customer_id) : '';
  const p = (id && (techCustomerProfiles[id] || techCustomerNames[order.customer_id])) || null;
  const name = String((p && p.full_name) || (order && order.customer_name) || '').trim() || 'عميل';
  return { name, avatarPath: (p && p.avatar_path) || '' };
}

function customerWhoHtml(order) {
  const d = customerDisplay(order);
  // v596 — تحت اسم العميل على طول: سطر المحافظة والحي الباهت (نفس شكل الكروت التانية)
  const place = orderPlaceText(order);
  const lines = `<span class="who-lines"><span class="who-txt">${esc(d.name)}</span>${place ? `<span class="tech-offer-place">${esc(place)}</span>` : ''}</span>`;
  const inner = `<span class="step-tech-name">${lines}${avatarCoinHtml(d.avatarPath, 'is-sm', d.name, CUSTOMER_PERSON_ICON)}</span>`;
  // v598 — الضغط على الاسم أو الصورة يفتح بروفايل العميل
  const custId = order && order.customer_id ? String(order.customer_id) : '';
  if (!custId) return inner;
  return `<button class="tech-offer-who" type="button" data-cust-profile="${esc(custId)}">${inner}</button>`;
}

// أيقونة شخص (رأس وكتفين) لمكان الصورة الفاضي في فورم تسجيل الفني
const PROFILE_PERSON_ICON = `<svg class="profile-photo-icon" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <circle cx="12" cy="8.2" r="3.7"/>
      <path d="M12 14c-4.1 0-7.4 2.6-7.4 5.8 0 .9.7 1.7 1.6 1.7h11.6c.9 0 1.6-.8 1.6-1.7 0-3.2-3.3-5.8-7.4-5.8z"/>
    </svg>`;

const OFFER_CALENDAR_ICON = `<svg class="oc-visit-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
      <rect x="3.2" y="5" width="17.6" height="15.6" rx="3.2"/>
      <path d="M7.6 3.2v3.4M16.4 3.2v3.4M3.2 9.6h17.6"/>
      <path d="M7.8 13h2.4M13.8 13h2.4M7.8 16.6h2.4M13.8 16.6h2.4" stroke-width="1.5"/>
    </svg>`;

// الضغط على الأفاتار أو اسم الفني (نفس الهدف) بيفتح صفحة بيانات الفني.
function offerWhoHtml(o) {
  const inner = `${avatarCoinHtml(o.avatarPath, '', o.name)}
        <span class="oc-who">
          <span class="oc-name">${esc(o.name)}${verifiedBadgeHtml(o.verified)}</span>
          ${o.area ? `<span class="oc-area">${esc(o.area)}</span>` : ''}
        </span>`;
  if (!o.techId) return `<span class="oc-who-btn is-static">${inner}</span>`;
  return `<button class="oc-who-btn" type="button" data-tech-open="${esc(o.techId)}" aria-label="بيانات الفني ${esc(o.name)}">${inner}</button>`;
}

// صفحة بيانات الفني (صفحة جوة التطبيق، مش شيت)، بتفتح من أي مكان بيظهر فيه اسم الفني.
let techProfileId = '';

function openTechProfile(techId) {
  if (!techId) return;
  techProfileId = techId;
  // v568 — صفحة بيانات الفني جوه شاشة العميل، فلو اللي فاتح فني بنقفل صفحة تفاصيل
  // الطلب بتاعته ونروح للشاشة اللي فيها الصفحة، و«رجوع» بترجع لتفاصيل الطلب زي ما كانت.
  if (isTechMode()) {
    const techDetail = document.getElementById('tech-order-detail-view');
    if (techDetail) techDetail.classList.add('hidden');
    showView('customer-view');
  }
  showHomePart('techprofile');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function renderTechProfile() {
  const box = $('#tech-profile-body');
  if (!box) return;
  if (!techProfileId) { box.innerHTML = '<div class="empty">مفيش فني محدد.</div>'; return; }
  box.innerHTML = '<p class="muted">بيتحمّل...</p>';
  // v493 — صفحة بيانات الفني من غير رقم الفون خالص: الاسم والصورة والمدينة والتخصص
  // والتقييم وعدد الأعمال بس. الرقم يفضل في كارت «جاري التنفيذ» زي ما هو.
  const rows = await techDetailRows(techProfileId, { callablePhone: false, hidePhone: true }).catch(() => []);
  if (!box.isConnected) return;
  box.innerHTML = rows.length
    ? `<div class="card tech-profile-card">${stepRowsHtml(rows, 'step-list-boxed')}</div>`
    : '<div class="empty">بيانات الفني مش متاحة دلوقتي.</div>';
}

// v568 — صفحة بيانات العميل عند الفني: الاسم والتقييم و3 مربعات (اللي لغاه / اللي نفذه / اللي معلق)
let custProfileId = '';
let custProfileOrderId = '';
let custProfileReturnStep = -1;

function openCustProfile(custId) {
  if (!custId) return;
  custProfileId = String(custId);
  // v571 — بنفتكر الطلب اللي فتحنا منه، عشان نجيب منه المحافظة والحي
  custProfileOrderId = techDetailOrderId ? String(techDetailOrderId) : '';
  // نفتكر الفني كان واقف على أنهي خانة عشان «رجوع» ترجّعه لنفس المكان
  custProfileReturnStep = Number.isInteger(techDetailStep) && techDetailStep >= 0 ? techDetailStep : -1;
  // الصفحة جوه شاشة العميل، فلو اللي فاتح فني بنقفل صفحة تفاصيل الطلب و«رجوع» بترجع لها
  if (isTechMode()) {
    const techDetail = document.getElementById('tech-order-detail-view');
    if (techDetail) techDetail.classList.add('hidden');
    showView('customer-view');
  }
  showHomePart('custprofile');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// نفس مصدر عدادات الفني: دالة بترجّع الأعداد لكل عميل (لغاه / نفذه / معلق)
async function loadCustomerJobCounts(custId) {
  if (!custId) return null;
  try {
    const { data, error } = await supabase.rpc('customer_job_counts', { p_customer_ids: [String(custId)] });
    if (error) return null;
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return null;
    const out = {
      cancelled: Number(row.cancelled_count),
      in_progress: Number(row.active_count),
      done: Number(row.done_count),
    };
    return CARD_COUNT_STATES.every(({ key }) => Number.isSafeInteger(out[key]) && out[key] >= 0) ? out : null;
  } catch (e) {
    return null;
  }
}

async function customerRatingRowHtml(custId) {
  if (!custId) return '';
  if (!customerRatingsCache[custId]) await loadCustomerRatings([custId]).catch(() => {});
  const info = customerRatingsCache[custId];
  if (!info || info.missing) return '';
  if (!info.count) return '<span class="cust-rate-new">عميل جديد، لسه متقيّمش</span>';
  return `<div class="step-star-chip">${mineStarsHtml(Math.round(info.avg))}<span class="cust-rate-count">(${esc(String(info.count))})</span></div>`;
}

// v569 — نجوم تقييم العميل بعدد اللي قيّموا كل نجمة (زي تقييم الفني بالظبط)،
// من دالة customer_rating_stats (صف لكل نجمة وعددها).
async function loadCustomerRatingCounts(custId) {
  if (!custId) return null;
  try {
    const { data, error } = await supabase.rpc('customer_rating_stats', { p_customer_ids: [custId] });
    if (error || !Array.isArray(data)) return null;
    const counts = RATING_LEVELS.map(() => 0);
    data.forEach((row) => {
      if (String(row.customer_id) !== String(custId)) return;
      const idx = RATING_LEVELS.indexOf(Number(row.stars));
      if (idx >= 0) counts[idx] += Number(row.cnt || 0);
    });
    return counts;
  } catch (e) {
    return null;
  }
}

// v571 — «المحافظة / الحي» بصيغة «القاهرة / المرج».
// الأولوية لبيانات الطلب (الصفحة بتتفتح منه)، ولو مفيش بنستخدم محافظة/حي العميل نفسه.
function custProfileAreaText(custId) {
  const order = custProfileOrderId ? techOrderById(custProfileOrderId) : null;
  const prof = techCustomerProfiles[custId] || {};
  const govId = (order && order.governorate_id != null) ? order.governorate_id : prof.governorate_id;
  const areaId = (order && order.area_id != null) ? order.area_id : prof.area_id;
  const g = govId == null ? null : (catalog.governorates || []).find((x) => String(x.id) === String(govId));
  const a = areaId == null ? null : (catalog.areas || []).find((x) => String(x.id) === String(areaId));
  const text = [g && g.name, a && a.name].filter(Boolean).join(' / ');
  return text || '—';
}

async function renderCustProfile() {
  const box = $('#cust-profile-body');
  if (!box) return;
  if (!custProfileId) { box.innerHTML = '<div class="empty">مفيش عميل محدد.</div>'; return; }
  box.innerHTML = '<p class="muted">بيتحمّل...</p>';
  await loadTechCustomerProfiles([custProfileId]).catch(() => {});
  const p = techCustomerProfiles[custProfileId] || {};
  const name = String(p.full_name || '').trim() || 'عميل';
  // v569 — النجوم بصفوفها ورقم كل نجمة تحتاها، بدل سطر «عميل جديد، لسه متقيّمش».
  const ratingCounts = await loadCustomerRatingCounts(custProfileId).catch(() => null);
  const ratingRow = ratingCounts
    ? `<div class="step-star-chip">${ratingBreakdownHtml(ratingCounts)}</div>`
    : await customerRatingRowHtml(custProfileId);
  const tiles = cardCountTilesHtml(await loadCustomerJobCounts(custProfileId));
  const rows = [['العميل', `<span class="step-tech-name">${esc(name)}${avatarCoinHtml(p.avatar_path || '', 'is-sm', name, CUSTOMER_PERSON_ICON)}</span>`]];
  // v571 — تحت اسم العميل على طول: المحافظة / الحي
  rows.push(['المحافظة / الحي', esc(custProfileAreaText(custProfileId))]);
  if (ratingRow) rows.push(['التقييم', ratingRow, '', 'rating-chip']);
  if (tiles) rows.push(['', tiles, '', 'counts-tiles']);
  if (!box.isConnected) return;
  box.innerHTML = `<div class="card tech-profile-card">${stepRowsHtml(rows, 'step-list-boxed')}</div>`;
}

function offerListHtml(items) {
  // v495 — بعد ما العميل يختار عرض، باقي العروض بتفضل في القايمة لكن مطموسة (مش واضحة)
  // ومن غير أزرار قبول/رفض. قبل الاختيار الشكل زي ما هو بالظبط.
  const hasChosen = items.some((o) => o.chosen);
  return `<div class="step-offer-list" role="list">
    ${items.map((o) => `<div class="step-offer${o.chosen ? ' is-chosen' : (hasChosen ? ' is-faded' : '')}" role="listitem">
      <div class="oc-head">
        ${offerWhoHtml(o)}
        <span class="oc-price">${esc(fmtPrice(o.price))} ج.م</span>
      </div>
      ${o.note ? `<p class="oc-note">${esc(o.note)}</p>` : ''}
      ${o.visit ? `<div class="oc-visit">${OFFER_CALENDAR_ICON}<span>هجيك ${esc(o.visit)}</span></div>` : ''}
      ${(o.chosen || hasChosen)
        ? ''
        : `<div class="oc-actions">
        <button class="btn btn-primary oc-accept" data-offer-choose="${esc(o.id)}" type="button"><span aria-hidden="true">✓</span> قبول العرض</button>
        <button class="btn btn-quiet oc-reject" data-offer-reject="${esc(o.id)}" type="button">رفض</button>
      </div>`}
    </div>`).join('')}
  </div>`;
}

// رفض العرض: بيتشال من قايمة العميل بحالة rejected، وسجل الفني بيفضل زي ما هو.
// v427 — الكارت بيتشال من الشاشة فورًا، والطلب بيتعلّم محليًا فميرجعش في أي رسم تاني.
// v429 — علامة الرفض بوقتها: العرض بيتشال فورًا، لكن لو السيرفر رجّعه pending بسعر جديد
// (الفني عدّل وبعت تاني) العلامة بتتفك والعرض بيظهر للعميل. والعلامة بتنتهي لوحدها بعد دقيقة.
const rejectedOfferMarks = new Map();

function markOfferRejected(offerId) {
  const key = String(offerId);
  const at = Date.now();
  rejectedOfferMarks.set(key, at);
  window.setTimeout(() => {
    if (rejectedOfferMarks.get(key) === at) rejectedOfferMarks.delete(key);
  }, 60000);
}

async function rejectOffer(offerId, button) {
  lockLastTap();
  if (!offerId) return;
  if (button) button.disabled = true;
  const { error } = await supabase
    .from('order_offers')
    .update({ status: 'rejected', updated_at: new Date().toISOString() })
    .eq('id', offerId)
    .eq('status', 'pending');
  if (button) button.disabled = false;
  if (error) {
    toast(mapError(error), 'error');
    return;
  }
  markOfferRejected(offerId);
  // 1) كارت العرض بيتشال من الشاشة في نفس اللحظة
  const card = button ? button.closest('.step-offer') : null;
  if (card) card.remove();
  // 2) عدّاد العروض بيقل، فخطوة «وصل عرض» بترجع «تم الطلب» لو مفيش عروض باقية
  if (detailOrderId && offerCountsCache[detailOrderId] > 0) offerCountsCache[detailOrderId] -= 1;
  const list = document.querySelector('#step-panel .step-offer-list');
  if (list && !list.querySelector('.step-offer')) {
    const panel = $('#step-panel');
    if (panel) panel.innerHTML = '<p class="muted">لسه مفيش عروض على الطلب ده.</p>';
  }
  toast('العرض اتشال من القايمة.');
  // 3) الرسم بيتعاد من الحالة المحلية، والتحديث من السيرفر في الخلفية من غير ما يوقف الشاشة
  renderOrderDetail();
  // بعد ما السيرفر يرجّع الحقيقة، بنفكّ العلامة المحلية: لو الفني بعت عرض جديد على نفس الطلب، العميل يشوفه.
  loadCustomerOrders().then(() => { rejectedOfferMarks.clear(); }).catch(() => {});
}

// نفس قاعدة النجوم: نجمة ١ على اليمين مطفية، ونجمة ٥ على الشمال.
function mineStarsHtml(stars) {
  const n = Math.max(0, Math.min(5, Number(stars) || 0));
  // v492 — النجوم بتتقرا من اليمين للشمال زي الصفحة: أول نجمة (المليانة) على اليمين
  // والفاضية بعدها على الشمال، فبنكتب المليانة الأول في الـDOM والـdir=rtl بيحطها يمين.
  return `<span class="step-mine-stars" dir="rtl" aria-label="${n} من 5 نجوم"><span class="is-on">${'★'.repeat(n)}</span><span class="is-off">${'★'.repeat(5 - n)}</span></span>`;
}

async function stepPanelHtml(order, i) {
  // الخانة الأولى «تم الطلب» محتواها كارت بيانات الطلب نفسه.
  if (i === 0) return orderFieldsCardHtml(order);
  const rows = await stepPanelRows(order, i).catch(() => []);
  if (i === 1 && !rows.length) return '<p class="muted">لسه مفيش عروض على الطلب ده.</p>';
  if (i === 2 && !rows.length) return '<p class="muted">لسه ما اتحددش فني على الطلب ده.</p>';
  // v430 — سجل الطلب بقى في آخر خانة (اتشال من خانة «تم الطلب»)
  if (i === 3 && !rows.length) return `<p class="muted">الطلب لسه ما اتقفلش.</p>${timelineHtml(order)}`;
  // الخانة التالتة: كل بيان في مربع 3D لوحده.
  const list = stepRowsHtml(rows, i === 2 ? 'step-list-boxed' : '');
  // عنوان صغير فوق بيانات الفني في «جاري التنفيذ».
  if (i === 2) return `<p class="step-panel-title is-lifted">بيانات الفني</p>${list}`;
  // مفيش صندوق تقييم جوه الخانة: التقييم بيفتح في الشيت الخارجي العادي.
  return list;
}

async function toggleStepPanel(i) {
  const panel = $('#step-panel');
  const order = (customerOrders || []).find((o) => o.id === detailOrderId);
  if (!panel || !order) return;
  const request = ++stepPanelRequest;
  // الخانات هي اللي بتبدّل المحتوى، فمفيش قفل: الضغط على خانة بيفتح محتواها دايماً.
  detailOpenStep = i;
  // «وصل عرض» اتفتح: النقطة الحمرا بتطفي
  if (i === 1) markOffersSeen(order.id);
  document.querySelectorAll('#order-detail-body .steps.is-tap .step').forEach((btn) => {
    const expanded = Number(btn.dataset.step) === detailOpenStep;
    btn.classList.toggle('is-open', expanded);
    btn.setAttribute('aria-expanded', String(expanded));
  });
  panel.style.setProperty('--step-pointer', `${12.5 + 25 * i}%`);
  panel.classList.remove('hidden');
  panel.innerHTML = '';
  const loadingTimer = setTimeout(() => {
    if (request === stepPanelRequest && panel.isConnected && !panel.firstChild) {
      panel.innerHTML = '<p class="muted">بيتحمّل...</p>';
    }
  }, 150);
  const html = await stepPanelHtml(order, i);
  clearTimeout(loadingTimer);
  if (request === stepPanelRequest && panel.isConnected) panel.innerHTML = html;
  // v613 — نقطة سبب الإشعار على كارت العرض
  paintCauseDots();
  // خانة «تم الإصلاح» بتفتح شيت التقييم العادي لنفس الطلب (لو لسه ما اتقيّمش).
  if (i === 3 && order.status === 'done' && order.technician_id
    && !myRatings[order.id] && !customerLocalRatedHas(order.id)) {
    openRatingSheet('customer', order);
  }
}

// v424 — كارت بيانات الطلب عند العميل: كل خانة في صف لوحدها بسطر واحد، بنفس شكل تفاصيل الفني
// v482 — نفس ترتيب شاشة الفني: رقم الطلب ← اسم العميل ← رقم الموبايل ← خانات الطلب ←
// اللوكيشن ← العنوان ← تفاصيل العنوان ← الوقت ← اتعمل ← الفني
function customerOrderDetailRows(order) {
  const rows = [];
  const addr = addressParts(order.address);
  const names = customerOrderNames || {};
  const technician = order.technician_id ? names[order.technician_id] : null;
  // رقم الطلب: نفس الرقم اللي في الكارت فوق
  const byAge = (customerOrders || []).slice().sort((x, y) => new Date(x.created_at) - new Date(y.created_at));
  const idx = byAge.findIndex((o) => o.id === order.id);
  const no = idx >= 0 ? orderNumberValue(order, idx + 1) : (order.order_no || '');
  rows.push(['رقم الطلب', no === '' || no === null || no === undefined ? '—' : `(${esc(no)})`]);
  // v482 — الاسم والرقم من بيانات الطلب/الحساب مرة واحدة بس، وخانات الخدمة اللي اسمها
  // «اسم العميل» أو «رقم الموبايل/الهاتف» مش بتتعرض في الجدول (زي شاشة الفني)
  const custName = order.customer_name || (profile && profile.full_name) || 'عميل';
  const custPhone = (profile && profile.phone) || '';
  rows.push(['اسم العميل', esc(custName)]);
  rows.push(['رقم الموبايل', custPhone ? phoneChipHtml(custPhone, waIntroText(order, custName, no, chosenOfferPrice[String(order.id)])) : '—']);
  // v483 — «تفاصيل» آخر خانة في مجموعة الخانات (فوق اللوكيشن)
  orderedAnswerEntries(order.answers)
    .filter(([k, v]) => v && k !== 'photo' && !isContactAnswer(k))
    .forEach(([k, v]) => rows.push([FIELD_LABELS[k] || k, esc(String(v))]));
  if (order.lat && order.lng) {
    rows.push(['اللوكيشن', `<a class="tech-map-link" href="https://maps.google.com/?q=${esc(order.lat)},${esc(order.lng)}" target="_blank" rel="noopener">افتح على الخريطة ↗</a>`]);
  }
  rows.push(['العنوان', esc(addr.head)]);
  if (addr.rest) rows.push(['تفاصيل العنوان', esc(addr.rest)]);
  if (order.time_from || order.time_to) {
    rows.push(['الوقت', `من ${esc(timeText(order.time_from))} إلى ${esc(timeText(order.time_to))}`]);
  } else if (order.preferred_at) {
    rows.push(['الوقت المطلوب', esc(fmtDate(order.preferred_at))]);
  }
  rows.push(['اتعمل', esc(fmtRelative(order.created_at))]);
  if (technician) {
    rows.push(['الفني', `<button class="step-tech-open" type="button" data-tech-open="${esc(order.technician_id)}">${esc(technician.full_name)}${verifiedBadgeHtml(technician.is_verified)}</button>${technician.phone ? ` — ${phoneChipHtml(technician.phone, waIntroText(order, technician.full_name, no, chosenOfferPrice[String(order.id)]))}` : ''}`]);
  }
  return rows;
}

// كارت بيانات الطلب بقى هو محتوى خانة «تم الطلب» بدل ما يبقى تحت الخانات على الطول.
function orderFieldsCardHtml(order) {
  const canCancel = order.status === 'open' && !orderHasChosenOffer(order);
  return `<div id="order-details-box">
    <article class="card">
      ${Object.keys(order.answers || {}).length ? '' : `<p class="desc">${esc(order.description)}</p>`}
      <p class="detail-block-head">تفاصيل الطلب</p>
      ${stepRowsHtml(customerOrderDetailRows(order), 'step-list-boxed')}
      ${detailPhotosHtml(order)}
      ${canCancel ? `<div class="card-actions"><button class="btn btn-ghost btn-sm" data-action="cancel" data-id="${esc(order.id)}" type="button">إلغاء الطلب</button></div>` : ''}
    </article>
  </div>`;
}

function renderOrderDetail() {
  const box = $('#order-detail-body');
  if (!box) return;
  const order = (customerOrders || []).find((o) => o.id === detailOrderId);
  if (!order) {
    box.innerHTML = '<div class="empty">الطلب مش موجود.</div>';
    return;
  }
  // v529 — عروض الطلب وأوقاته لسجل الطلب (مرة واحدة، وبعدها إعادة رسم)
  {
    const needOffers = !orderOffersLogCache[order.id];
    const needTimes = !orderTimesCache[order.id];
    if (needOffers || needTimes) {
      Promise.all([
        needOffers ? loadOrderOffersLog(order.id) : null,
        needTimes ? loadOrderTimes(order.id) : null,
      ]).then(() => {
        if (detailOrderId === order.id) renderOrderDetail();
      }).catch(() => {});
    }
  }
  const names = customerOrderNames || {};
  const technician = order.technician_id ? names[order.technician_id] : null;
  const canCancel = order.status === 'open' && !orderHasChosenOffer(order);
  const byAge = (customerOrders || []).slice().sort((x, y) => new Date(x.created_at) - new Date(y.created_at));
  const idx = byAge.findIndex((o) => o.id === order.id);
  const no = idx >= 0 ? `(${orderNumberValue(order, idx + 1)})` : '';
  const offers = offerCountsCache[order.id] || 0;
  const cancelled = order.status === 'cancelled';
  box.innerHTML = `
  <article class="card order-head-card">
    <div class="order-head-top">
      <strong>${esc(orderTitle(order))}</strong>
      <span class="order-num-pill">رقم الطلب ${esc(no)}</span>
    </div>
    ${cancelled ? `<div class="order-head-cancel">${statusBadge(order.status)}</div>` : `${stepsHtml(order, offers, true)}<div class="step-panel hidden" id="step-panel" aria-live="polite"></div>`}
  </article>
  ${cancelled ? orderFieldsCardHtml(order) : ''}`;
  box.querySelectorAll('.steps.is-tap .step').forEach((btn) => {
    btn.addEventListener('click', () => toggleStepPanel(Number(btn.dataset.step)));
  });
  if (detailOpenStep >= 0) { const keep = detailOpenStep; detailOpenStep = -1; toggleStepPanel(keep); }
  // v461 — مفيش إعادة رسم كاملة للصفحة بعد ما أوقات العروض توصل: بنحدّث خانة
  // «تم الإصلاح» بس لو هي المفتوحة (هي الوحيدة اللي بتعرض السجل)، فالصفحة متترسمش مرتين.
  loadOfferTimes(order.id).then((got) => {
    if (got && detailOrderId === order.id && detailOpenStep === 3) toggleStepPanel(3);
  }).catch(() => {});
}

let offerCountsCache = {};
let offerLatestCache = {};

// v636 — عروض الطلبات اللي العميل اختارها (status = chosen) لكل طلبات القايمة في قراءة واحدة.
// لو القراءة فشلت منلغيش اللي معروف: العرض المختار عمره ما بيرجع pending.
async function loadChosenOfferOrders(orderIds) {
  const ids = (orderIds || []).filter(Boolean);
  if (!ids.length) { chosenOfferOrderIds = new Set(); return chosenOfferOrderIds; }
  const { data, error } = await supabase
    .from('order_offers')
    .select('order_id, technician_id, price')
    .in('order_id', ids)
    .eq('status', 'chosen');
  if (error) return chosenOfferOrderIds;
  const out = new Set();
  (data || []).forEach((row) => {
    if (!row || !row.order_id) return;
    out.add(String(row.order_id));
    if (row.technician_id) chosenOfferTech[String(row.order_id)] = row.technician_id;
    if (row.price !== undefined && row.price !== null) chosenOfferPrice[String(row.order_id)] = row.price;
  });
  chosenOfferOrderIds = out;
  return out;
}

async function loadOfferCounts(orderIds) {
  if (!orderIds || !orderIds.length) return {};
  // v465 — بنقرا updated_at كمان: الفني لما يعدّل العرض ويعيد إرساله بيتغير updated_at
  // بس، وcreated_at بيفضل زي ما هو، فالنقطة الحمرا مكانت بترجع تظهر تاني.
  let { data, error } = await supabase
    .from('order_offers')
    .select('order_id, created_at, updated_at')
    .in('order_id', orderIds)
    .eq('status', 'pending');
  if (error) {
    // عمود updated_at لسه مش موجود؟ بنكمل بcreated_at زي الأول.
    ({ data, error } = await supabase
      .from('order_offers')
      .select('order_id, created_at')
      .in('order_id', orderIds)
      .eq('status', 'pending'));
  }
  if (error) {
    ({ data, error } = await supabase
      .from('order_offers')
      .select('order_id')
      .in('order_id', orderIds)
      .eq('status', 'pending'));
  }
  if (error) return {};
  const out = {};
  const latest = {};
  (data || []).forEach((row) => {
    out[row.order_id] = (out[row.order_id] || 0) + 1;
    // آخر تعديل على العرض (أو وقت إنشائه لو updated_at مش موجود)
    const at = row.updated_at || row.created_at;
    if (at) {
      const cur = latest[row.order_id];
      if (!cur || new Date(at) > new Date(cur)) latest[row.order_id] = at;
    }
  });
  offerCountsCache = out;
  offerLatestCache = latest;
  return out;
}

// ---------------------------------------------------------------
// النقطة الحمرا: عرض جديد على طلب لسه ما اتفتحش.
//  «شافه» بيتخزن لكل مستخدم في المتصفح: آخر وقت عرض اتشاف لكل طلب.
// ---------------------------------------------------------------
let newOfferOrderIds = new Set();
let newOfferTimer = null;

function seenOffersKey() {
  return `fixit-offers-seen:${(profile && profile.id) || 'guest'}`;
}

function readSeenOffers() {
  try {
    const raw = window.localStorage.getItem(seenOffersKey());
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) { return {}; }
}

function writeSeenOffers(map) {
  try { window.localStorage.setItem(seenOffersKey(), JSON.stringify(map || {})); } catch (err) { /* مش مشكلة */ }
}

// النقطة بتظهر لو آخر عرض على الطلب أحدث من آخر مرة فتح فيه العروض.
function computeNewOffers(latest) {
  const seen = readSeenOffers();
  const out = new Set();
  Object.entries(latest || {}).forEach(([orderId, at]) => {
    const seenAt = seen[orderId];
    if (!seenAt || new Date(at) > new Date(seenAt)) out.add(orderId);
  });
  return out;
}

function setNewDot(el, on) {
  if (!el) return;
  const dot = el.querySelector(':scope > .new-dot');
  if (on) {
    el.classList.add('has-new');
    if (!dot) {
      const span = document.createElement('span');
      span.className = 'new-dot';
      span.setAttribute('aria-label', 'عرض جديد');
      el.appendChild(span);
    }
  } else {
    el.classList.remove('has-new');
    if (dot) dot.remove();
  }
}

// نقطة حمرا على أي طلب واقف عند «تم الإصلاح» لحد ما صاحب الدور يقيّم فعلاً.
// المصدر بيانات (myRatings للعميل / techRatedOrders للفني)، فبتفضل بعد الريفريش وبتطفي بعد التقييم.
function setRatingDot(el, on) {
  if (!el) return;
  const dot = el.querySelector(':scope > .rate-dot');
  if (on) {
    el.classList.add('has-rate');
    if (!dot) {
      const span = document.createElement('span');
      span.className = 'rate-dot';
      span.setAttribute('aria-label', 'محتاج تقييم');
      el.appendChild(span);
    }
  } else {
    el.classList.remove('has-rate');
    if (dot) dot.remove();
  }
}

// v644 — العميل لسه ما قيّمش طلب خلص؟ (نفس شرط شيت التقييم في خانة «تم الإصلاح»)
function customerRatingPending(order) {
  if (!order) return false;
  if (String(order.status) !== 'done') return false;
  const id = String(order.id);
  if (myRatings[id]) return false;
  if (customerLocalRatedHas(id)) return false;
  return true;
}

// v647 — العميل قيّم الفني؟ نقطة حمرا على «تم الإصلاح» عنده لحد ما يفتح الطلب ويشوف التقييم.
function readTechRateSeen() {
  try { return JSON.parse(localStorage.getItem('fixit-tech-rate-seen-v1') || '{}') || {}; } catch (e) { return {}; }
}
function writeTechRateSeen(map) {
  try { localStorage.setItem('fixit-tech-rate-seen-v1', JSON.stringify(map || {})); } catch (e) { /* ignore */ }
}
function techRateSeen(id) { return !!readTechRateSeen()[String(id)]; }
function markTechRateSeen(id) {
  const map = readTechRateSeen();
  map[String(id)] = new Date().toISOString();
  writeTechRateSeen(map);
}

// الطلب خلص والعميل قيّم الفني والفني لسه ما فتحش الطلب من بعد التقييم
function techRatingPending(order) {
  if (!order) return false;
  if (String(order.status) !== 'done') return false;
  const id = String(order.id);
  const pair = ratingsPair[id] || {};
  if (!pair.tech_stars) return false;
  if (techRateSeen(id)) return false;
  return true;
}

function paintCustomerRatingDots() {
  // v615 — نقطة ركن الكارت (جنب رقم الطلب) اتشالت خلاص. التذكير بالتقييم بيفتح شيت
  // التقييم نفسه لما تفتح خانة «تم الإصلاح»، ومفيش نقطة على الكارت غير نقطة الخطوة.
  document.querySelectorAll('[data-order-card]').forEach((card) => {
    setRatingDot(card, false);
  });
}

function paintTechRatingDots() {
  // v615 — زي العميل: مفيش نقطة على ركن كارت الفني
  document.querySelectorAll('[data-tech-job-open]').forEach((card) => {
    setRatingDot(card, false);
  });
  document.querySelectorAll('[data-open-toggle]').forEach((card) => {
    setRatingDot(card, false);
  });
}

function refreshRatingDots() {
  paintCustomerRatingDots();
  paintTechRatingDots();
  paintNotifStepDots();
  // زرار «قيّم العميل» بيختفي بعد ما الفني يقيّم
  document.querySelectorAll('[data-tech-rate]').forEach((btn) => {
    if (!techRatedOrders.has(btn.dataset.techRate)) return;
    const row = btn.closest('.card-actions');
    btn.remove();
    if (row && !row.children.length) row.remove();
  });
}

// v604 — النقطة الحمرا بقت على الخطوة اللي ليها إشعار جديد غير مقروء (مش على الكارت).
// offer_new → «وصل عرض»، accepted/started → «جار التنفيذ»، order_done → «تم الإصلاح».
const NOTIF_STEP_BY_KIND = {
  offer_new: 1, new_offer: 1, offer: 1,
  accepted: 2, offer_accepted: 2, offer_chosen: 2,
  started: 2, in_progress: 2, progress: 2,
  order_done: 3, done: 3, finished: 3,
};

// خطوات كارت الفني: طلب جديد / ابعت عرض / جاري التنفيذ / تم الإصلاح
const NOTIF_TECH_STEP_BY_KIND = {
  // v618 — «طلب جديد» عند الفني = الخطوة اللي المفروض يعملها (يبعت عرض)، مش خطوة الاستلام
  order_new: 1, new_order: 1, offer_new: 1,
  offer_accepted: 2, offer_chosen: 2, accepted: 2,
  started: 2, in_progress: 2, progress: 2,
  order_done: 3, done: 3, finished: 3,
};

function notifStepIndex(row) {
  const kind = String((row && row.kind) || '').toLowerCase();
  const title = String((row && row.title) || '');
  if (currentMode() === 'technician') {
    // v619 — «العميل رفض عرضك» بقت نقطة على خطوة «ابعت عرض» زي أي إشعار تاني
    if (kind === 'offer_rejected' || kind === 'rejected') return 1;
    if (title.indexOf('رفض') !== -1) return 1;
    if (Object.prototype.hasOwnProperty.call(NOTIF_TECH_STEP_BY_KIND, kind)) return NOTIF_TECH_STEP_BY_KIND[kind];
    // v611 — الترتيب مهم: «العميل اختار عرضك» فيها كلمة «عرض» فبتتفحص قبلها
    // v622 — «بدأ» اتشالت: خطوة «بدأت الشغل» مبقتش موجودة، وأي صف قديم منها مابيدّيش نقطة
    if (title.indexOf('اختار') !== -1) return 2;
    if (title.indexOf('طلب جديد') !== -1) return 1;
    if (title.indexOf('عرض') !== -1) return 1;
    if (title.indexOf('خلص') !== -1 || title.indexOf('تم الإصلاح') !== -1) return 3;
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(NOTIF_STEP_BY_KIND, kind)) return NOTIF_STEP_BY_KIND[kind];
  // v611 — الإشعارات بقت بتتكتب بنوع 'order' (قيد في الداتابيز)، فالعنوان هو اللي بيفرق
  // v622 — «بدأ الشغل» مابقتش خطوة خالص، فصفوفها القديمة مابتدّيش نقطة على أي خطوة
  if (title.indexOf('قبل طلبك') !== -1) return 2;
  if (title.indexOf('عرض') !== -1) return 1;
  if (title.indexOf('خلص') !== -1 || title.indexOf('تم الإصلاح') !== -1) return 3;
  return null;
}

let notifStepByOrder = {};
// v614 — أي نقطة ظهرت على الشاشة بقت «متشافه»: بنعلّم إشعارها مقروء في الداتابيز،
// وبنفضل نرسم النقطة في الجلسة الحالية بس (بعد الخروج والدخول مش بترجع).
// v617 — النقط بتترسم وتفضل ظاهرة طول ما هو على الشاشة، والقراءة بتتأجل لحد ما يسيبها.
// أي طلب ظهرت نقطته بيتسجل هنا، ولما يخرج من الشاشة (أو يفتح الطلب) بيتعلّم مقروء في الداتابيز.
// v622 — بقى Map بعدد المحاولات: الصف مايتشالش من الطابور غير لما السيرفر يأكد التحديث،
// عشان النقطة ماترجعش بعد الريفريش لما التحديث يضيع.
const pendingReadOrders = new Map();
// v622 — إشارات القبول اللي اترسمت نقطتها: بتتعلّم «متشافه» لما يسيب الشاشة
const pendingSignalSeen = new Map();
// v622 — طلبات ظهرت نقطة «عرض جديد» عليها: بتتعلّم متشافه لما يسيب الشاشة
const pendingOfferSeen = new Set();
// v622 — آخر وقت ظهرت فيه نقطة على كل طلب (عشان إشعار أقدم مايرجّعهاش)
const pendingDotSeen = new Map();

function dotSeenKey() {
  return `fixit-dot-seen:${(profile && profile.id) || 'guest'}`;
}
function readDotSeen() {
  try {
    const raw = window.localStorage.getItem(dotSeenKey());
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) { return {}; }
}
function writeDotSeen(map) {
  try { window.localStorage.setItem(dotSeenKey(), JSON.stringify(map || {})); } catch (e) { /* ignore */ }
}
function flushPendingDotSeen() {
  if (!pendingDotSeen.size) return;
  const seen = readDotSeen();
  pendingDotSeen.forEach((stamp, id) => {
    if (!seen[id] || new Date(stamp) > new Date(seen[id])) seen[id] = stamp;
  });
  pendingDotSeen.clear();
  writeDotSeen(seen);
}
let lastHomePart = '';

function queueReadOnLeave(orderId) {
  const id = String(orderId || '');
  if (!id) return;
  const nid = notifIdByOrder[id];
  if (nid) {
    if (!pendingReadOrders.has(nid)) pendingReadOrders.set(nid, 0);
    // v622 — بنسجّل آخر إشعار رسم نقطة على الطلب ده. أي إشعار أقدم منه (لسه غير مقروء)
    // مابيرسمش نقطة تاني، عشان النقطة ماترجعش بعد الريفريش من صف تاني على نفس الطلب.
    const row = (notifications || []).find((n) => n.id === nid);
    if (row && row.created_at) pendingDotSeen.set(id, String(row.created_at));
  }
  // v622 — نقطة «عرض جديد» اللي بتيجي من العروض نفسها كمان بتتعلّم متشافه عند الخروج
  if (currentMode() === 'customer') pendingOfferSeen.add(id);
}

function flushPendingOfferSeen() {
  if (!pendingOfferSeen.size) return;
  const seen = readSeenOffers();
  pendingOfferSeen.forEach((id) => {
    seen[id] = (offerLatestCache || {})[id] || new Date().toISOString();
    newOfferOrderIds.delete(String(id));
  });
  pendingOfferSeen.clear();
  writeSeenOffers(seen);
  paintOfferDots();
}

function flushPendingSignalSeen() {
  if (!pendingSignalSeen.size) return;
  const seen = readOrderSeen();
  pendingSignalSeen.forEach((sig, id) => { seen[id] = sig; });
  pendingSignalSeen.clear();
  writeOrderSeen(seen);
}

// v622 — تحديث القراءة على السيرفر مع إعادة محاولة (٣ مرات) لو ماوصلش
function pushReadWithRetry(ids, stamp) {
  if (!ids || !ids.length) return;
  pushReadToServer(ids, stamp).then((ok) => {
    if (ok) return;
    ids.forEach((id) => {
      const tries = (pendingReadOrders.get(id) || 0) + 1;
      if (tries <= 3) pendingReadOrders.set(id, tries);
    });
  }).catch(() => {});
}

function flushPendingReads() {
  flushPendingSignalSeen();
  flushPendingOfferSeen();
  flushPendingDotSeen();
  if (!pendingReadOrders.size) return;
  const ids = [...pendingReadOrders.keys()].filter((nid) => {
    const row = (notifications || []).find((n) => n.id === nid);
    return !!row;
  });
  pendingReadOrders.clear();
  if (!ids.length) return;
  const stamp = new Date().toISOString();
  applyLocalRead(ids, stamp);
  pushReadWithRetry(ids, stamp);
}

// v617 — الشاشات اللي بترسم كروت طلبات. النقل بينها مش «خروج» من الشاشة.
const CARD_SCREENS = new Set(['home', 'dash', 'orders', 'order']);
let lastTechTab = '';
function leavingCardScreen(part) {
  return !!lastHomePart && CARD_SCREENS.has(lastHomePart) && !CARD_SCREENS.has(part);
}

document.addEventListener('visibilitychange', () => { if (document.hidden) flushPendingReads(); });
window.addEventListener('pagehide', () => flushPendingReads());
// v616 — نقطة كارت العرض: بتتحسب مرة واحدة عند دخول الطلب، وبتفضل في الزيارة دي بس.
// الخروج والرجوع بيعيدوا الحساب من حالة القراءة، فمش بترجع تاني.
let offerCauseVisit = { id: '', on: false };

// أحدث إشعار غير مقروء لكل طلب هو اللي بيحدد الخطوة (الإشعارات مرتبة تنازلياً).
// v619 — بنسجّل كمان الإشعار اللي النقطة طلعت منه، عشان عند الخروج يتعلّم هو بس مقروء،
// وأي إشعار تاني على نفس الطلب (مالوش نقطة) يفضل غير مقروء ويبان في الجرس بنقطته.
let notifIdByOrder = {};

function computeNotifSteps() {
  const map = {};
  notifIdByOrder = {};
  // v622 — أي إشعار أقدم من آخر نقطة ظهرت على الطلب مابيرسمش نقطة تاني
  const dotSeen = readDotSeen();
  (notifications || []).forEach((row) => {
    if (!row || row.read_at) return;
    const oid = row.order_id ? String(row.order_id) : '';
    if (!oid || oid in map) return;
    if (dotSeen[oid] && row.created_at && new Date(row.created_at) <= new Date(dotSeen[oid])) return;
    const step = notifStepIndex(row);
    if (step === null) return;
    map[oid] = step;
    notifIdByOrder[oid] = row.id;
  });
  return map;
}

// آخر وقت فتحت فيه الطلب — بنخزنه من غير ما نعتمد على مفاتيح قديمة
function offerSeenKey(id) { return `fixit.offer-seen.${id}`; }
function readOfferSeen(id) {
  try { return window.localStorage.getItem(offerSeenKey(id)) || ''; } catch (e) { return ''; }
}
function markOfferSeen(id) {
  const at = (offerLatestCache || {})[id];
  if (!id || !at) return;
  try { window.localStorage.setItem(offerSeenKey(id), String(at)); } catch (e) { /* ignore */ }
}

function hasFreshOffer(id) {
  if (!id) return false;
  const order = (customerOrders || []).find((o) => String(o.id) === String(id));
  if (!order || String(order.status) !== 'open') return false;
  const latest = (offerLatestCache || {})[id];
  if (!latest) return false;
  const seen = readOfferSeen(id);
  if (!seen) return true;
  return new Date(latest) > new Date(seen);
}

function paintStepDotIn(card, want) {
  if (!card) return;
  card.querySelectorAll('.step').forEach((el, i) => {
    const on = want !== undefined && Number(want) === i;
    const circle = el.querySelector('.step-dot') || el;
    circle.classList.toggle('has-notif-dot', on);
    const dot = circle.querySelector(':scope > .step-notif-dot');
    if (on && !dot) {
      const span = document.createElement('span');
      span.className = 'step-notif-dot';
      span.setAttribute('aria-label', 'إشعار جديد');
      circle.appendChild(span);
    } else if (!on && dot) {
      dot.remove();
    }
  });
}

// v613 — نقطة على «سبب الإشعار» نفسه (شيب السعر في كارت العرض)، زيادة على نقطة الخطوة
function hasUnreadNotif(orderId, test) {
  if (!orderId) return false;
  return (notifications || []).some((n) => !n.read_at
    && n.order_id && String(n.order_id) === String(orderId)
    && (!test || test(n)));
}

function setCauseDot(el, on) {
  if (!el) return;
  el.classList.toggle('has-cause-dot', on);
  const dot = el.querySelector(':scope > .oc-cause-dot');
  if (on && !dot) {
    const span = document.createElement('span');
    span.className = 'oc-cause-dot';
    span.setAttribute('aria-label', 'سبب الإشعار');
    el.appendChild(span);
  } else if (!on && dot) {
    dot.remove();
  }
}

const offerNotifTest = (n) => {
  const t = String((n && n.title) || '');
  return t.indexOf('عرض') !== -1;
};
const offerDecisionTest = (n) => {
  const t = String((n && n.title) || '');
  return t.indexOf('اختار') !== -1 || t.indexOf('رفض') !== -1 || t.indexOf('قبل') !== -1;
};

// v616 — هل كارت العرض لسه محتاج نقطة؟ (طلب مفتوح + عرض، والإشعار لسه متقرأش
// أو العرض نفسه لسه ما اتشافش). بعد أول رسم كل ده بيتعلّم مقروء ومش بيرجع.
function offerCauseUnread(id) {
  if (!id) return false;
  const order = (customerOrders || []).find((o) => String(o.id) === String(id));
  if (!order || String(order.status) !== 'open') return false;
  if (!(offerLatestCache || {})[id]) return false;
  if (hasUnreadNotif(id, offerNotifTest)) return true;
  return hasFreshOffer(id) || newOfferOrderIds.has(String(id)) || computeNewOffers(offerLatestCache).has(String(id));
}

function paintCauseDots() {
  // العميل: النقطة على كارت العرض — سببها إشعار عرض مش متقرأ، مش مجرد وجود عرض مستني
  const panel = document.querySelector('#step-panel .step-offer-list');
  if (panel) {
    const cards = [...panel.querySelectorAll('.step-offer')];
    const target = cards.find((cd) => !cd.classList.contains('is-chosen') && !cd.classList.contains('is-faded')) || cards[0];
    const price = target ? target.querySelector('.oc-price') : null;
    const id = String(detailOrderId || '');
    // v616 — الحساب مرة واحدة في الزيارة؛ بعد ما الإشعار يتعلّم مقروء النقطة مش بترجع
    if (offerCauseVisit.id !== id) {
      offerCauseVisit = { id, on: offerCauseUnread(id) };
      // v617 — مش بنعلّم مقروء وهى بتترسم: بنسجّلها وبتتعلّم لما يسيب الشاشة
      if (offerCauseVisit.on) queueReadOnLeave(id);
    }
    setCauseDot(price, offerCauseVisit.on);
  }
  // الفني: النقطة على كارت عرضه لما العميل يقبله أو يرفضه — برضه من الإشعار غير المقروء
  const techState = (id) => {
    const mine = techMyOffers[id] || techOffers[id];
    const st = mine ? String(mine.status || '') : '';
    return st === 'chosen' || st === 'rejected';
  };
  const techCause = (id) => {
    const key = String(id || '');
    if (!key) return false;
    return techState(key) && hasUnreadNotif(key, offerDecisionTest);
  };
  const paintTechCause = (id, price) => {
    const key = String(id || '');
    const on = techCause(key);
    setCauseDot(price, on);
    // v617 — زي نقطة الخطوة: تفضل ظاهرة وبتتعلّم مقروءة لما يسيب الشاشة
    if (on) queueReadOnLeave(key);
  };
  document.querySelectorAll('[data-open-toggle]').forEach((card) => {
    const price = card.querySelector('.oc-price');
    if (!price) return;
    paintTechCause(card.dataset.openToggle, price);
  });
  // وكمان جوه تفاصيل الطلب عند الفني (نفس كارت العرض)
  if (typeof techDetailOrderId !== 'undefined' && techDetailOrderId) {
    document.querySelectorAll('#tech-order-detail-view .oc-price').forEach((price) => {
      paintTechCause(techDetailOrderId, price);
    });
  }
}

// v622 — ممنوع نقطة على خطوة قديمة لطلب خلص (زي «جاري التنفيذ» على طلب تم إصلاحه)
function stepDotAllowed(order, step) {
  if (step === undefined || step === null) return true;
  if (!order) return true;
  if (String(order.status) === 'done' && Number(step) < 3) return false;
  return true;
}

function paintNotifStepDots() {
  notifStepByOrder = computeNotifSteps();
  paintModeDots().catch(() => {});
  document.querySelectorAll('[data-order-card]').forEach((card) => {
    const id = card.dataset.orderCard;
    let want = notifStepByOrder[id];
    // v610 — لو مفيش إشعار مسجّل (زي العروض القديمة قبل ما الـtrigger يتسطّب)،
    // النقطة بتتحسب من العروض نفسها: طلب مفتوح عليه عرض أحدث من آخر مرة فتحت الطلب.
    if (want === undefined && hasFreshOffer(id)) want = 1;
    const orderRow = (customerOrders || []).find((o) => String(o.id) === String(id));
    // v644 — طلب خلص والعميل لسه ما قيّمش: النقطة على خطوة «تم الإصلاح»
    if (want === undefined && customerRatingPending(orderRow)) want = 3;
    // v622 — لو الطلب خلص، النقطة مبتظهرش على خطوة قديمة
    if (!stepDotAllowed(orderRow, want)) want = undefined;
    // v617 — النقطة بتفضل مرسومة، والقراءة بتتأجل لحد ما يسيب الشاشة
    if (want !== undefined && notifStepByOrder[id] !== undefined) queueReadOnLeave(id);
    paintStepDotIn(card, want);
  });
  // v605 — نفس السلوك عند الفني على كروت طلباته (الطلبات الجديدة/عروضي/قيد وتم التنفيذ)
  const techWant = (id) => {
    const order = techOrderById(id);
    if (notifStepByOrder[id] !== undefined) {
      // v622 — لو الطلب خلص، مفيش نقطة على خطوة قديمة
      return stepDotAllowed(order, notifStepByOrder[id]) ? notifStepByOrder[id] : undefined;
    }
    // v612 — لو العرض اتقبل ومفيش إشعار مسجّل، النقطة على «جاري التنفيذ»
    // v622 — للطلب اللي لسه «مقبول» بس (الطلب الخلص مكانش بيطفيها أبدًا)،
    // وبعد ما تتشاف مرة واحدة مابترجعش.
    // v647 — العميل قيّم الفني: النقطة على «تم الإصلاح» لحد ما يفتح الطلب
    if (techRatingPending(order)) return 3;
    const sig = typeof techOrderSignal === 'function' ? techOrderSignal(order) : '';
    if (!sig || sig.indexOf('acc:') !== 0) return undefined;
    if (!order || String(order.status) !== 'accepted') return undefined;
    if (readOrderSeen()[String(id)] === sig) return undefined;
    pendingSignalSeen.set(String(id), sig);
    return 2;
  };
  document.querySelectorAll('[data-tech-job-open]').forEach((card) => {
    const id = card.dataset.techJobOpen;
    const want = techWant(id);
    if (want !== undefined && notifStepByOrder[id] !== undefined) queueReadOnLeave(id);
    paintStepDotIn(card, want);
  });
  document.querySelectorAll('[data-open-toggle]').forEach((card) => {
    const id = card.dataset.openToggle;
    const want = techWant(id);
    if (want !== undefined && notifStepByOrder[id] !== undefined) queueReadOnLeave(id);
    paintStepDotIn(card, want);
  });
  paintCauseDots();
}

// v609 — نقطة الإشعار على زرار «أنا عميل / أنا فني» حسب الحساب اللي ليه إشعارات غير مقروءة
function setLabelDot(card, on) {
  if (!card) return;
  const label = card.querySelector('strong') || card;
  const old = label.querySelector('.mode-dot');
  if (on && !old) {
    const span = document.createElement('span');
    span.className = 'mode-dot';
    span.setAttribute('aria-label', 'إشعارات جديدة');
    label.appendChild(span);
  } else if (!on && old) {
    old.remove();
  }
}

async function paintModeDots() {
  const sides = [['cust', clientCustomer, document.getElementById('btn-start-order')],
    ['tech', clientTech, document.querySelector('[data-home="tech"]')]];
  for (const [side, client, card] of sides) {
    if (!card) continue;
    let unread = 0;
    if (client) {
      try {
        const { data: { session } } = await client.auth.getSession();
        if (session && session.user) {
          const { data } = await client.from('notifications').select('id,read_at');
          unread = (data || []).filter((row) => !row.read_at).length;
        }
      } catch (error) { unread = 0; }
    }
    if (side === (currentMode() === 'technician' ? 'tech' : 'cust')) {
      const fromCache = (notifications || []).filter((row) => !row.read_at).length;
      unread = Math.max(unread, fromCache);
    }
    setLabelDot(card, unread > 0);
  }
}

// v623 — نقطة «طلباتي» في الرئيسية: بتظهر لو فيه إشعار غير مقروء على طلباته أو عرض جديد،
// وبتتشال أول ما يفتح «طلباتي»، وماترجش بعد الريفريش لحد ما يجي جديد.
function ordersDashSeenKey() {
  return `fixit-orders-dash-seen:${(profile && profile.id) || 'guest'}`;
}
function readOrdersDashSeen() {
  try { return window.localStorage.getItem(ordersDashSeenKey()) || ''; } catch (e) { return ''; }
}
function markOrdersDashSeen(stamp) {
  try { window.localStorage.setItem(ordersDashSeenKey(), String(stamp || new Date().toISOString())); } catch (e) { /* ignore */ }
}

// أحدث حاجة لسه متشافتش عند العميل: إشعار غير مقروء على طلب، أو عرض جديد
function unseenOrdersStamp() {
  let best = 0;
  (notifications || []).forEach((row) => {
    if (!row || row.read_at || !row.order_id) return;
    if (notifAudience(row) !== 'cust') return;
    const t = new Date(row.created_at || 0).getTime();
    if (Number.isFinite(t) && t > best) best = t;
  });
  newOfferOrderIds.forEach((id) => {
    const t = new Date((offerLatestCache || {})[id] || 0).getTime();
    if (Number.isFinite(t) && t > best) best = t;
  });
  return best;
}

function paintOrdersDashDot() {
  const el = document.querySelector('[data-dash-orders]');
  if (!el) return;
  const best = unseenOrdersStamp();
  const seen = readOrdersDashSeen();
  const seenT = seen ? new Date(seen).getTime() : 0;
  setNewDot(el, best > 0 && (!seenT || best > seenT));
}

function paintOfferDots() {
  const any = newOfferOrderIds.size > 0;
  // v604 — نقطة الكارت اتشالت: بقى فيه نقطة على الخطوة نفسها (paintNotifStepDots).
  // v623 — «طلباتي» في الرئيسية بقت من الإشعارات غير المقروءة كمان، مش من العروض بس
  paintOrdersDashDot();
  setNewDot(document.querySelector('[data-cust-tab="open"]'), any);
  // v609 — نقطة الهوم في الشريط اتشالت: بقت على زرار «أنا عميل / أنا فني»
}

// بيقرا العروض الحقيقية على طلبات العميل ويحدّث النقط في كل مكان.
async function syncNewOfferDots() {
  if (!profile || currentMode() !== 'customer') { newOfferOrderIds = new Set(); paintOfferDots(); return; }
  let ids = (customerOrders || []).map((o) => o.id);
  if (!ids.length) {
    const { data, error } = await supabase.from('orders').select('id').eq('customer_id', profile.id);
    if (error) return;
    ids = (data || []).map((o) => o.id);
  }
  if (!ids.length) { newOfferOrderIds = new Set(); paintOfferDots(); return; }
  await loadOfferCounts(ids).catch(() => {});
  newOfferOrderIds = computeNewOffers(offerLatestCache);
  paintOfferDots();
}

// فتح «وصل عرض» على طلب = الطلب ده اتشاف، فالنقطة بتطفي.
function markOffersSeen(orderId) {
  if (!orderId) return;
  const latest = offerLatestCache[orderId];
  const seen = readSeenOffers();
  seen[orderId] = latest || new Date().toISOString();
  writeSeenOffers(seen);
  newOfferOrderIds.delete(orderId);
  paintOfferDots();
}

// v429 — لو العميل سايب خانة «وصل عرض» مفتوحة، الخانة بتتحدّث لوحدها لما يرجع للتطبيق
// أو مع الفحص الدوري، فالعرض الجديد اللي الفني بعته بيبان من غير ما يقفل ويفتح.
function refreshOpenOffersPanel() {
  if (!detailOrderId || detailOpenStep !== 1) return;
  const panel = $('#step-panel');
  const order = (customerOrders || []).find((o) => o.id === detailOrderId);
  if (!panel || !order) return;
  const orderId = order.id;
  stepPanelHtml(order, 1).then((html) => {
    if (!panel.isConnected || detailOpenStep !== 1 || detailOrderId !== orderId) return;
    if (html !== panel.innerHTML) panel.innerHTML = html;
  }).catch(() => {});
}

function startNewOfferWatch() {
  if (newOfferTimer) return;
  newOfferTimer = window.setInterval(() => {
    if (document.hidden) return;
    if (!profile || currentMode() !== 'customer') return;
    syncNewOfferDots().then(refreshOpenOffersPanel).catch(() => {});
  }, 60000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) syncNewOfferDots().then(refreshOpenOffersPanel).catch(() => {});
  });
}


// v512 — لو قراءة profiles محجوبة بالـ RLS، بنقرا الـ view العامة public_profiles
// (id, full_name, avatar_path, role) لو موجودة. لو مش موجودة، الاستعلام بيرجع خطأ وبنكمل بالفولباك.
let publicProfilesBroken = false;

async function readPublicProfiles(ids) {
  const unique = [...new Set((ids || []).filter(Boolean))];
  if (!unique.length || publicProfilesBroken) return [];
  // v616 — الـview العامة بقت مصدر المحافظة والحي والتخصص كمان (لو الأعمدة موجودة)
  const tries = ['id, full_name, avatar_path, role, is_verified, governorate_id, area_id, specialties',
    'id, full_name, avatar_path, role, governorate_id, area_id',
    'id, full_name, avatar_path, role', 'id, full_name, avatar_path', 'id, full_name'];
  for (const cols of tries) {
    const { data, error } = await supabase.from('public_profiles').select(cols).in('id', unique);
    if (!error) return data || [];
  }
  publicProfilesBroken = true;
  return [];
}

// v587 (فرع أ) — لقطة اسم الفني وصورته على العرض نفسه، عشان لو الحساب اتمسح
// أو صف البروفايل مش راجع، الكارت يفضل بيعرض الاسم بدل «فني».
function isMissingOfferSnapshotColumn(error) {
  const msg = String((error && error.message) || '');
  return /technician_name|technician_avatar_path/.test(msg);
}

// v587 — صور الفنيين اللي جاية من لقطة العرض محتاجة لينكات موقّعة زي أي صورة بروفايل
async function collectOfferAvatarUrls(items) {
  const paths = (items || [])
    .map((i) => (i && i.avatarPath ? String(i.avatarPath) : ''))
    .filter((p) => p && !/^(https?:|data:|blob:)/i.test(p));
  if (!paths.length) return;
  await collectAvatarUrls([...new Set(paths)].map((p) => ({ avatar_path: p }))).catch(() => {});
}

function offerTechView(t, offer) {
  // v588 — اللقطة (اللي الـtrigger بيكتبها من profiles) هي المرجع الأول،
  // وبعدها صف البروفايل/الـview. مفيش أي قيمة بتيجي من العميل نفسه.
  const snapName = String((offer && offer.technician_name) || '').trim();
  const liveName = t && typeof t.full_name === 'string' ? t.full_name.trim() : '';
  return {
    name: snapName || liveName || 'فني',
    avatarPath: (offer && offer.technician_avatar_path) || (t && t.avatar_path) || '',
    verified: !!(t && t.is_verified),
  };
}

async function loadOfferTechs(ids) {
  const unique = [...new Set((ids || []).filter(Boolean))];
  if (!unique.length) return {};
  // v461 — اللي معروف من كاش الجلسة مبيتطلبش تاني (نفس الفني بيتكرر في كل طلب).
  const out = {};
  const missing = [];
  unique.forEach((id) => {
    const hit = techProfileCache.get(String(id));
    if (hit) out[id] = hit;
    else missing.push(id);
  });
  if (!missing.length) return out;
  const attempt = async (cols) => {
    const { data, error } = await supabase.from('profiles').select(cols).in('id', missing);
    return error ? null : (data || []);
  };
  // الأعمدة الجديدة لسه مش متضافة: بننزل درجة درجة بدل ما الصفحة تقف
  let rows = await attempt('id, full_name, phone, specialties, governorate_id, area_id, avatar_path, is_verified');
  if (!rows) rows = await attempt('id, full_name, phone, specialties, governorate_id, area_id, avatar_path');
  let columnError = !rows;
  if (!rows) rows = await attempt('id, full_name, phone, specialties, governorate_id, area_id');
  if (!rows) rows = await attempt('id, full_name, phone, specialties');
  if (!rows) rows = await attempt('id, full_name, phone');
  (rows || []).forEach((row) => {
    if (!row || !row.id) return;
    out[row.id] = row;
    techProfileCache.set(String(row.id), row);
  });
  // لو الجلسة لسه مش جاهزة أول ما الصفحة تترسم، profiles بترجع فاضية والاسم يبقى «فني».
  // محاولة تانية بعد لحظة — بس لما الاستعلام نفسه ما رجعش حاجة، مش لما صف واحد ناقص.
  if (!(rows || []).length) {
    await new Promise((resolve) => setTimeout(resolve, 900));
    const again = (await attempt('id, full_name, phone, specialties, governorate_id, area_id, avatar_path, is_verified'))
      || (await attempt('id, full_name, phone, specialties, governorate_id, area_id, avatar_path'))
      || (await attempt('id, full_name, phone, avatar_path'))
      || (await attempt('id, full_name, phone'));
    (again || []).forEach((row) => {
      if (!row || !row.id) return;
      if (!out[row.id]) out[row.id] = row;
      techProfileCache.set(String(row.id), row);
    });
  }
  // أي فني لسه مش راجع (RLS أو صف ناقص): استعلام واحد بالحد الأدنى لكل الناقصين،
  // بدل 3 استعلامات متتالية لكل فني على حدة.
  // استعلام تاني للناقصين بس لو كان فيه خطأ أعمدة (يعني ممكن يكونوا اتلغوا مع الاستعلام)،
  // مش لما الاستعلام نجح ورجع كل الموجود فعلاً.
  const stillMissing = columnError ? missing.filter((id) => !out[id]) : [];
  if (stillMissing.length) {
    const { data, error } = await supabase.from('profiles').select('id, full_name, phone').in('id', stillMissing);
    if (!error) {
      (data || []).forEach((row) => {
        if (!row || !row.id) return;
        out[row.id] = row;
        techProfileCache.set(String(row.id), row);
      });
    }
  }
  // v512 — اللي لسه من غير اسم (RLS): بنجيب الاسم والصورة من الـ view العامة
  const needView = unique.filter((id) => {
    const row = out[id];
    return !row || !String(row.full_name || '').trim();
  });
  if (needView.length) {
    const viewRows = await readPublicProfiles(needView).catch(() => []);
    (viewRows || []).forEach((row) => {
      if (!row || !row.id) return;
      const prev = out[row.id] || {};
      // v616 — المحافظة والحي والتخصص كانت ناقصة هنا، عشان كده كارت العرض مكنش
      // بيعرض «المحافظة، الحي» تحت اسم الفني وصفحة بياناته كانت فاضية.
      out[row.id] = Object.assign({}, prev, {
        id: row.id,
        full_name: row.full_name || prev.full_name || '',
        avatar_path: row.avatar_path === undefined ? prev.avatar_path : row.avatar_path,
        role: row.role || prev.role,
        is_verified: row.is_verified === undefined ? prev.is_verified : row.is_verified,
        governorate_id: row.governorate_id === undefined ? prev.governorate_id : row.governorate_id,
        area_id: row.area_id === undefined ? prev.area_id : row.area_id,
        specialties: Array.isArray(row.specialties) ? row.specialties : prev.specialties,
      });
      techProfileCache.set(String(row.id), out[row.id]);
    });
  }
  await collectAvatarUrls(Object.values(out)).catch(() => {});
  return out;
}

// v512 — اسم الفني في كارت العرض: الاسم الحقيقي بس، ومفيش رقم فون قبل القبول.
function techCardName(t) {
  const name = t && typeof t.full_name === 'string' ? t.full_name.trim() : '';
  return name || 'فني';
}

// v546 — العلامة الزرقا «فني معتمد»: دايرة زرقا بعلامة صح، بتتحط جنب اسم الفني
// v550 — الحجم مكتوب جوه العنصر نفسه (مش معتمد على ملف الستايل) عشان مستحيل تكبر
// لو الستايل القديم اتحفظ في الكاش، وبتفضل 16px في كل مكان.
function verifiedBadgeHtml(on) {
  if (!on) return '';
  const box = 'display:inline-flex;align-items:center;justify-content:center;'
    + 'width:16px;height:16px;min-width:16px;min-height:16px;max-width:16px;max-height:16px;'
    + 'margin:0 .3rem;padding:0;border-radius:50%;background:#1a63e0;color:#fff;'
    + 'vertical-align:middle;flex:0 0 auto;line-height:0;overflow:hidden;';
  const mark = 'width:10px;height:10px;display:block;';
  return `<span class="verified-badge" title="فني معتمد" aria-label="فني معتمد" style="${box}"><svg width="10" height="10" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" style="${mark}"><path d="m5 12.6 4.4 4.4L19 7.4"/></svg></span>`;
}

// v293: العميل بيتصل بالفني، والطلب بيتقفل عليه في نفس اللحظة
async function assignFromCall(offerId) {
  lockLastTap();
  if (!offerId) return;
  const { error } = await supabase.rpc('choose_offer', { p_offer_id: offerId });
  if (error) {
    toast(mapError(error), 'error');
    return;
  }
  await loadCustomerOrders();
  renderOrderDetail();
}

// مودال من جوه التطبيق بدل رسايل المتصفح (confirm/alert/prompt).
let appModalEl = null;

function appModal() {
  if (appModalEl) return appModalEl;
  const wrap = document.createElement('div');
  wrap.className = 'app-modal';
  wrap.innerHTML = `
    <div class="app-modal-backdrop" data-modal-backdrop></div>
    <div class="app-modal-card" role="dialog" aria-modal="true">
      <p class="app-modal-text" data-modal-text></p>
      <input class="app-modal-input" type="text" data-modal-input hidden>
      <div class="app-modal-actions">
        <button class="btn btn-primary btn-sm" type="button" data-modal-ok>حسنًا</button>
        <button class="btn btn-quiet btn-sm" type="button" data-modal-cancel>إلغاء</button>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  appModalEl = wrap;
  return wrap;
}

function appAsk(message, opts = {}) {
  return new Promise((resolve) => {
    const wrap = appModal();
    const textEl = wrap.querySelector('[data-modal-text]');
    const inputEl = wrap.querySelector('[data-modal-input]');
    const okBtn = wrap.querySelector('[data-modal-ok]');
    const cancelBtn = wrap.querySelector('[data-modal-cancel]');
    const withInput = Boolean(opts.input);
    textEl.textContent = message;
    inputEl.hidden = !withInput;
    inputEl.value = withInput ? String(opts.value || '') : '';
    okBtn.textContent = opts.okText || 'حسنًا';
    cancelBtn.textContent = opts.cancelText || 'إلغاء';
    const done = (value) => {
      wrap.classList.remove('is-open');
      document.removeEventListener('keydown', onKey);
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      resolve(value);
    };
    const submit = () => done(withInput ? inputEl.value.trim() : true);
    const onKey = (event) => {
      if (event.key === 'Escape') done(withInput ? null : false);
      if (event.key === 'Enter' && withInput) submit();
    };
    okBtn.onclick = submit;
    cancelBtn.onclick = () => done(withInput ? null : false);
    wrap.querySelector('[data-modal-backdrop]').onclick = () => done(withInput ? null : false);
    document.addEventListener('keydown', onKey);
    wrap.classList.add('is-open');
    setTimeout(() => (withInput ? inputEl.focus() : okBtn.focus()), 30);
  });
}

function appConfirm(message, opts = {}) {
  return appAsk(message, opts);
}

// رسالة فيها زرار واحد، بتفضل على الشاشة لحد ما المشرف يقفلها
function appAlert(message, okText = 'تمام') {
  const wrap = appModal();
  const cancel = wrap.querySelector('[data-modal-cancel]');
  const before = cancel ? cancel.style.display : '';
  if (cancel) cancel.style.display = 'none';
  return appAsk(message, { okText }).finally(() => {
    if (cancel) cancel.style.display = before;
  });
}

function appPrompt(message, value) {
  return appAsk(message, { input: true, value, okText: 'حفظ', cancelText: 'إلغاء' });
}

async function chooseOffer(offerId, button) {
  lockLastTap();
  if (!(await appConfirm('تختار العرض ده؟ باقي العروض هتتشال والطلب هيبقى على الفني ده.'))) return;
  const orderId = String(detailOrderId || '');
  const prevRow = (customerOrders || []).find((o) => String(o.id) === orderId);
  const prevStatus = prevRow ? prevRow.status : 'open';
  // v639 — الفني اللي اتختار من كارت العرض، عشان خانة «جار التنفيذ» تفتح ببياناته فورًا
  const card = button && button.closest ? button.closest('.step-offer') : null;
  const whoBtn = card ? card.querySelector('[data-tech-open]') : null;
  const techId = (whoBtn && whoBtn.dataset.techOpen) || chosenOfferTech[orderId] || '';
  // v642 — سعر العرض اللي اتضغط، عشان الرسالة تبقى فيها السعر المتفق عليه فورًا
  const priceEl = card ? card.querySelector('.oc-price') : null;
  const priceNum = priceEl ? Number(String(priceEl.textContent || '').replace(/[^0-9.]/g, '')) : NaN;
  if (orderId && Number.isFinite(priceNum)) chosenOfferPrice[orderId] = priceNum;
  // v637 — الشريط والكارت بيتغيّروا في نفس لحظة الدوسة، والنداء للسيرفر بعدها.
  // لو السيرفر رفض، بنرجّع الحالة زي ما كانت ونطلّع الرسالة فوق.
  if (orderId) markOrderAccepted(orderId, techId ? { technician_id: techId } : null);
  // v639 — نفس الشاشة: الخانة المفتوحة بتبقى «جار التنفيذ» وببيانات الفني بدل العروض
  if (orderId) toggleStepPanel(2);
  if (button) button.disabled = true;
  const { error } = await supabase.rpc('choose_offer', { p_offer_id: offerId });
  if (error) {
    if (orderId) unmarkOrderAccepted(orderId, prevStatus);
    if (orderId) toggleStepPanel(1);
    if (button) button.disabled = false;
    toast(mapError(error), 'error');
    return;
  }
  toast('تمام، الفني ده هو اللي هيشتغل على طلبك.');
  if (orderId) applyOrderLocally(orderId, 'accepted', techId ? { technician_id: techId } : null);
  loadCustomerOrders().catch(() => {});
}

function onOfferClick(event) {
  // v516 — أزرار الصفحات في «طلبات جديدة» (بدل «شوف المزيد»)
  const pageBtn = event.target.closest('#tech-open-orders [data-page]');
  if (pageBtn) {
    // v631 — كل صفحة بتتجاب من السيرفر لما تفتحها
    const pages = Math.max(1, Math.ceil((techOpenTotal || (techOpenOrdersCache || []).length) / TECH_PAGE_SIZE));
    const value = pageBtn.dataset.page;
    let next = techOpenPage;
    if (value === 'prev') next -= 1;
    else if (value === 'next') next += 1;
    else if (value === 'last') next = pages;
    else next = Number(value) || 1;
    techOpenPage = Math.min(Math.max(1, next), pages);
    techOpenOrdersCache = [];
    const box = $('#tech-open-orders');
    if (box) box.innerHTML = '<p class="muted">بيتحمّل...</p>';
    loadOpenOrders().catch(() => {});
    const wrap = techOrdersCardEl();
    if (wrap) wrap.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return;
  }
  // v466 — سطر «عرضك ما اتقبلش» بيفتح «عروضي» وبيتسجل إنه اتشاف
  const banner = event.target.closest('#tech-offer-banner');
  if (banner) {
    const offerId = banner.dataset.offerId;
    if (offerId) {
      const seen = readLostOfferSeen();
      seen[offerId] = new Date().toISOString();
      writeLostOfferSeen(seen);
    }
    applyTechTab('offers');
    pushNav('tech:offers');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  // v523 — نقطة جوه شاشة التفاصيل: بتبدّل الخانة من غير ما تخرج من الشاشة
  const panelStep = event.target.closest('[data-tech-panel-step]');
  if (panelStep) {
    event.preventDefault();
    techDetailStep = Number(panelStep.dataset.techPanelStep);
    renderTechOrderDetail();
    return;
  }
  // v598 — الاسم أو الصورة اللي جوه كارت قابل للضغط: بيفتح البروفايل، مش الطلب
  const custProfileBtn = event.target.closest('[data-cust-profile]');
  if (custProfileBtn) { openCustProfile(custProfileBtn.dataset.custProfile); return; }
  const techProfileBtn = event.target.closest('[data-tech-open]');
  if (techProfileBtn) { openTechProfile(techProfileBtn.dataset.techOpen); return; }
  // كل نقطة في شريط الخطوات بتفتح شاشة التفاصيل على خانتها
  const techStep = event.target.closest('[data-open-toggle] [data-tech-step]');
  if (techStep) {
    const card = techStep.closest('[data-open-toggle]');
    if (card) {
      event.preventDefault();
      openTechOrderDetail(card.dataset.openToggle, Number(techStep.dataset.techStep));
      return;
    }
  }
  // «تفاصيل» بتفتح بيانات الطلب وتقفلها
  const toggleBtn = event.target.closest('[data-open-toggle]');
  if (toggleBtn) { openTechOrderDetail(toggleBtn.dataset.openToggle); return; }
  const jobBtn = event.target.closest('[data-tech-job-open]');
  if (jobBtn) { openTechOrderDetail(jobBtn.dataset.techJobOpen); return; }
  const callBtn = event.target.closest('[data-offer-call]');
  if (callBtn) { assignFromCall(callBtn.dataset.offerCall); return; }
  const visitOpen = event.target.closest('[data-visit-open]');
  if (visitOpen) {
    const wrap = visitOpen.closest('[data-visit-choice]');
    const menu = wrap && wrap.querySelector('[data-visit-menu]');
    if (wrap && menu) {
      const open = !wrap.classList.contains('is-open');
      document.querySelectorAll('[data-visit-choice].is-open').forEach((w) => {
        w.classList.remove('is-open');
        const b = w.querySelector('[data-visit-open]');
        if (b) b.setAttribute('aria-expanded', 'false');
      });
      wrap.classList.toggle('is-open', open);
      visitOpen.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    return;
  }
  const visitBtn = event.target.closest('button[data-visit-day]');
  if (visitBtn) {
    const wrap = visitBtn.closest('[data-visit-choice]');
    if (wrap) {
      const day = String(visitBtn.dataset.visitDay || '');
      wrap.dataset.visitDay = ['0', '1', '2'].includes(day) ? day : '';
      wrap.querySelectorAll('[data-visit-day]').forEach((b) => b.classList.toggle('is-on', b === visitBtn));
      const current = wrap.querySelector('[data-visit-input]');
      if (current) current.value = visitChoiceLabel(day);
      wrap.classList.remove('is-open');
      const trigger = wrap.querySelector('[data-visit-open]');
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
    }
    return;
  }
  const newBtn = event.target.closest('[data-offer-new], [data-offer-edit]');
  if (newBtn) {
    const id = newBtn.dataset.offerNew || newBtn.dataset.offerEdit;
    const form = offerFormFor(id);
    if (form) {
      form.classList.remove('hidden');
      offerFormOpenOrderId = String(id);
      newBtn.classList.add('hidden');
      const cta = newBtn.closest('.tech-offer-cta');
      if (cta) cta.classList.add('is-open');
      const priceEl = form.querySelector('[data-offer-price]');
      if (priceEl) priceEl.focus();
    }
    return;
  }
  const closeBtn = event.target.closest('[data-offer-close]');
  if (closeBtn) {
    const id = closeBtn.dataset.offerClose;
    const form = offerFormFor(id);
    if (form) form.classList.add('hidden');
    offerFormOpenOrderId = '';
    const trigger = document.querySelector(`[data-offer-new="${id}"], [data-offer-edit="${id}"]`);
    if (trigger) {
      trigger.classList.remove('hidden');
      const cta = trigger.closest('.tech-offer-cta');
      if (cta) cta.classList.remove('is-open');
    }
    return;
  }
  const saveBtn = event.target.closest('[data-offer-save]');
  if (saveBtn) { saveOffer(saveBtn.dataset.offerSave, saveBtn); return; }
  const withBtn = event.target.closest('[data-offer-withdraw]');
  if (withBtn) { withdrawOffer(withBtn.dataset.offerWithdraw, withBtn); return; }
  const rejectBtn = event.target.closest('[data-offer-reject]');
  if (rejectBtn) { rejectOffer(rejectBtn.dataset.offerReject, rejectBtn); return; }
  const chooseBtn = event.target.closest('[data-offer-choose]');
  if (chooseBtn) { chooseOffer(chooseBtn.dataset.offerChoose, chooseBtn); }
}

function onOrderOpen(event) {
  // v464 — كل دايرة في شريط الخطوات بقت لوحدها: بتفتح الطلب على خانتها
  const stepBtn = event.target.closest('[data-order-step]');
  if (stepBtn) {
    const card = stepBtn.closest('[data-order-open]');
    if (!card) return;
    event.preventDefault();
    openOrderDetail(card.dataset.orderOpen, stepBtn.dataset.orderStep);
    return;
  }
  const btn = event.target.closest('[data-order-open]');
  if (!btn) return;
  openOrderDetail(btn.dataset.orderOpen);
}

let customerOrdersPage = 1;

// v533 — أرقام الأعمدة عند العميل تحت عنوان «طلباتي» (نفس شكل صف الفني)
// v533 — صف العدادات بيتأكد إنه موجود؛ لو index.html قديم مش فيه الديف، بيتضاف لوحده
function ensureCountsRow(id, anchor, className) {
  let box = document.getElementById(id);
  if (box) return box;
  box = document.createElement('div');
  box.id = id;
  box.className = className || 'tech-orders-counts';
  box.setAttribute('dir', 'rtl');
  box.setAttribute('role', className === 'tech-count-cells' ? 'group' : 'list');
  box.setAttribute('aria-label', 'عدد الطلبات في كل حالة');
  const a = document.querySelector(anchor);
  if (a && a.parentNode) a.parentNode.insertBefore(box, a.nextSibling);
  else return null;
  return box;
}

// v537 — خانات «طلباتي» عند العميل بنفس شكل ومقاس خانات الفني:
// «تم الطلب / وصل عرض / جاري التنفيذ / تم الإصلاح» + صف «الكل» فوقهم.
// المرحلة بتتاخد من نفس دالة الكارت (orderStep) عشان كل طلب يبقى في خانة واحدة بس.
// v538/v539 — أسماء خانات العميل: «طلباتي» و«عروض»
const CUST_COUNT_COLS = [
  { key: 'ordered', label: 'طلباتي' },
  { key: 'offer', label: 'عروض' },
  { key: 'active', label: 'جار التنفيذ' },
  { key: 'done', label: 'تم الإصلاح' },
];

// الافتراضي «تم الطلب»
function custFilterKey() {
  return ordersFilter || 'all';
}

function custStageOf(order) {
  if (orderStatusKey(order) === 'cancelled') return 'cancelled';
  const offers = offerCountsCache[String((order && order.id) || '')] || 0;
  const step = orderStep(order, offers);
  const col = CUST_COUNT_COLS[step];
  return col ? col.key : 'ordered';
}

function custStageMatch(order, key) {
  if (!key || key === 'all') return true;
  if (key === 'cancelled') return orderStatusKey(order) === 'cancelled';
  return custStageOf(order) === key;
}

function paintCustOrderCounts(data) {
  const box = ensureCountsRow('cust-orders-counts', '#orders-view .tech-orders-head', 'tech-count-cells');
  if (!box) return;
  const rows = data || [];
  const count = (key) => rows.filter((o) => custStageMatch(o, key)).length;
  const active = custFilterKey();
  const allOn = active === 'all';
  const allRow = `<button class="tech-order-row tech-count-cell tech-count-all${allOn ? ' is-on' : ''}" type="button" data-cust-count="all" aria-pressed="${allOn ? 'true' : 'false'}" aria-label="الكل: ${rows.length}"><span class="tech-count-label">الكل</span><span class="count-pill">${rows.length}</span></button>`;
  box.innerHTML = allRow + CUST_COUNT_COLS.map((c) => {
    const on = active === c.key;
    const n = count(c.key);
    return `<button class="tech-order-row tech-count-cell${on ? ' is-on' : ''}" type="button" data-cust-count="${c.key}" aria-pressed="${on ? 'true' : 'false'}" aria-label="${esc(c.label)}: ${n}"><span class="tech-count-label">${esc(c.label)}</span><span class="count-pill">${n}</span></button>`;
  }).join('');
}

function paintCustomerOrders(data) {
  // v559: الطلب الملغي بيختفي من قايمة العميل (بيفضل في الداتابيز ولوحة الإدارة شايفاه)
  data = (data || []).filter((o) => String(o && o.status) !== 'cancelled');
  // v484 — العدادات بتتحدث قبل أي رسم، حتى لو صندوق القايمة مش موجود في الشاشة
  updateDashCounts(data);
  paintCustOrderCounts(data);
  const box = $('#customer-orders');
  if (!box) return;
  // v537 — القايمة بتعرض الخانة المختارة بس (و«الكل» بتعرض كل حاجة)
  const shown = data.filter((o) => custStageMatch(o, custFilterKey()));
  // v290: رقم الطلب — ترتيب ثابت من الأقدم للأحدث، أول طلب #1
  const byAge = data.slice().sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  const numbers = new Map(byAge.map((o, i) => [o.id, orderNumberValue(o, i + 1)]));
  // v531 — العمود بيتقص على 100 طلب، وبيتقسم 5 صفحات × 20
  const columnRows = shown.slice(0, ORDERS_COLUMN_MAX);
  const pages = Math.max(1, Math.ceil(columnRows.length / ORDERS_PAGE_SIZE));
  const page = Math.min(Math.max(1, customerOrdersPage), pages);
  customerOrdersPage = page;
  const pageRows = columnRows.slice((page - 1) * ORDERS_PAGE_SIZE, page * ORDERS_PAGE_SIZE);
  box.innerHTML = shown.length
    ? pageRows.map((order) => customerCard(order, customerOrderNames, numbers.get(order.id), offerCountsCache[order.id])).join('') + pagerHtml('cust-orders', page, pages, columnRows.length, 'طلب', true)
    : (data.length ? '<div class="empty">مفيش طلبات في الحالة دي.</div>' : '');
  // نقط العروض الجديدة على الكروت والخانات
  newOfferOrderIds = computeNewOffers(offerLatestCache);
  paintOfferDots();
  paintCustomerRatingDots();
  paintNotifStepDots();
  startNewOfferWatch();
  // الإشعارات بتتقرا بعد رسم القايمة كمان، عشان النقط تتحط على الخطوة الصح
  loadNotifications().catch(() => {});
}

let custOrdersLoading = false;

// v537 — الضغط على أي خانة بيعمل تحديث من السيرفر؛ الحارس ده بيمنع طلبات متكررة لو دوس بسرعة
async function loadCustomerOrders() {
  if (custOrdersLoading) return;
  custOrdersLoading = true;
  try { await loadCustomerOrdersInner(); } finally { custOrdersLoading = false; }
}

async function loadCustomerOrdersInner() {
  const box = $('#customer-orders');
  if (!box) return;
  // القايمة المحفوظة بتترسم فورًا، والتحديث بيحصل بعدها من غير ما الشاشة تستنى.
  if (customerOrders.length) paintCustomerOrders(customerOrders);
  else box.innerHTML = '<p class="muted">بيتحمّل...</p>';
  // v628 — الطلبات اللي لسه ما اترفعتش بتظهر فوق على طول
  paintQueuedOrders();
  flushSyncQueue();
  // v482 — محتاجين customer_name و lat/lng و time_from/time_to كمان عشان سطور
  // «اسم العميل» و«اللوكيشن» و«الوقت» في تفاصيل الطلب
  // v524 — بنجيب كمان أعمدة الوقت اللي بتغذّي «سجل الطلب» (اللي موجود منها بس)
  let cols = 'id, category, service_root, description, address, preferred_at, status, created_at, technician_id, answers, service_name, order_no, customer_name, lat, lng, time_from, time_to, updated_at, accepted_at, started_at, completed_at, cancelled_at, order_photos(path), order_events(from_status, to_status, created_at)';
  let data = null;
  let error = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    ({ data, error } = await supabase
      .from('orders')
      .select(cols)
      .eq('customer_id', profile.id)
      .order('created_at', { ascending: false }));
    if (!error) break;
    const next = dropMissingCols(cols, error.message);
    if (!next) break;
    cols = next;
  }

  if (error) {
    box.innerHTML = '';
    // v484 — فشل التحميل ميصفرّش العدادات: بنعدّ من آخر قايمة معروفة
    updateDashCounts(customerOrders || []);
    paintCustOrderCounts(customerOrders || []);
    toast(mapError(error), 'error');
    return;
  }
  customerOrders = data;
  // v628 — الطلبات اللي لسه ما اترفعتش بتفضل فوق بعد ما بيانات السيرفر توصل
  paintQueuedOrders();
  updateDashCounts(customerOrders);
  // الأربع طلبات اللي كانوا ورا بعض بقوا متوازيين (طلب واحد زمن بدل أربعة).
  const ids = data.map((o) => o.id);
  // v636 — قبل أي رسم: مين الطلبات اللي فيها عرض مختار، ونكمّل رقم الفني لو صف الطلب ناقصه
  await loadChosenOfferOrders(ids);
  data.forEach((o) => {
    if (o && o.status === 'open' && orderHasChosenOffer(o) && !o.technician_id) {
      o.technician_id = chosenOfferTech[String(o.id)] || null;
    }
  });
  await Promise.all([
    collectPhotoUrls(data),
    loadMyRatings(data),
    loadTechRatingsToCustomer(data),
    loadProfileNames(data.map((o) => o.technician_id)).then((names) => { customerOrderNames = names; }),
    loadOfferCounts(ids).then((counts) => { offerCountsCache = counts; }),
  ]);
  if (!data.length) {
    box.innerHTML = '';
    updateDashCounts(data);
    paintQueuedOrders();
    return;
  }
  paintCustomerOrders(data);
  // v628 — الطلبات اللي لسه ما اترفعتش بتتضاف بعد رسم بيانات السيرفر
  paintQueuedOrders();
  // التقييم مبقاش يفتح لوحده خالص: مكانه جوه خانة «تم الإصلاح» بس.
}

// تقييم الفني للعميل (العميل بيقرا صفوفه هو بس حسب سياسة order_customer_ratings).
let techRatingsForCustomer = {};
const techRatingsLoaded = new Set();

async function loadTechRatingsToCustomer(orders) {
  const ids = (orders || []).filter((o) => o.status === 'done').map((o) => o.id);
  if (!ids.length) return;
  ids.forEach((id) => techRatingsLoaded.add(id));
  const { data, error } = await supabase
    .from('order_customer_ratings')
    .select('order_id, stars, note')
    .in('order_id', ids);
  if (error) return;
  const out = {};
  (data || []).forEach((row) => { if (row && row.order_id) out[row.order_id] = row; });
  techRatingsForCustomer = { ...techRatingsForCustomer, ...out };
}

let customerOrderNames = {};
// v543 — «طلباتي» بتفتح على «الكل»
let ordersFilter = 'all';

// v484 — حالة الطلب بتتنضّف قبل المقارنة (مسافات/حروف كبيرة) عشان أي قيمة غريبة
// متخليش العدادات تطلع صفر والطلب ظاهر في القايمة.
function orderStatusKey(order) {
  return String((order && order.status) || '').trim().toLowerCase();
}

// v484 — الطلب اللي اتقبل عرضه بقى «قيد التنفيذ» (زي شريط الخطوات)، مش «بانتظار التنفيذ».
// العدادات والقايمة بيقروا من نفس الدالة دي، فمستحيل يختلفوا.
function matchesOrdersFilter(order, filter) {
  const s = orderStatusKey(order);
  // v636 — الطلب اللي عرضه مختار بيتحسب «قيد التنفيذ» حتى لو صفه لسه open
  if (filter === 'open') return s === 'open' && !orderHasChosenOffer(order);
  if (filter === 'active') return s === 'accepted' || s === 'in_progress' || (s === 'open' && orderHasChosenOffer(order));
  if (filter === 'done') return s === 'done';
  return true;
}

function updateDashCounts(list) {
  // v484 — لو مفيش قايمة متبعتة، بنعدّ من نفس اللي القايمة بتعرضه (customerOrders)
  const source = Array.isArray(list) ? list : (customerOrders || []);
  const count = (fn) => source.filter(fn).length;
  const set = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(value);
  };
  set('dash-count-open', count((o) => matchesOrdersFilter(o, 'open')));
  set('dash-count-active', count((o) => matchesOrdersFilter(o, 'active')));
  set('dash-count-done', count((o) => matchesOrdersFilter(o, 'done')));
  set('cust-count-open', count((o) => matchesOrdersFilter(o, 'open')));
  set('cust-count-active', count((o) => matchesOrdersFilter(o, 'active')));
  set('cust-count-done', count((o) => matchesOrdersFilter(o, 'done')));
}

// ---------------------------------------------------------------
//  v7 — فلو الطلب: أقسام ← خدمة ← فورم
// ---------------------------------------------------------------
const catalog = { categories: [], allCategories: [], governorates: [], areas: [], fields: {} };
const flow = { root: null, specialty: null, service: null, specLabel: null, specOrig: null, familyLabel: null, entryLabel: null, dishKind: null };
const FORM_MEM_KEY = 'fixit-form-memory';

// v585 — ذاكرة المكان بقت لكل حساب لوحده (كانت واحدة مشتركة بين كل الحسابات على نفس الجهاز)
function formMemKey() {
  const uid = profile && profile.id ? String(profile.id) : '';
  return uid ? `${FORM_MEM_KEY}:${uid}` : FORM_MEM_KEY;
}

function readFormMemory() {
  try {
    const key = formMemKey();
    const raw = localStorage.getItem(key);
    if (raw) return JSON.parse(raw);
    // ترحيل الذاكرة القديمة (المشتركة) لأول حساب يفتح، عشان مفيش حاجة تضيع
    // v586 — الذاكرة القديمة المشتركة (fixit-form-memory) بتتجاهل تمامًا وبتتمسح،
    // عشان مكانش ينتقل عنوان حساب لحساب تاني على نفس الجهاز
    if (key !== FORM_MEM_KEY) {
      try { localStorage.removeItem(FORM_MEM_KEY); } catch (e) { /* ignore */ }
    }
    return null;
  } catch (e) { return null; }
}

function saveFormMemory(patch) {
  try {
    const next = Object.assign({}, readFormMemory() || {}, patch);
    localStorage.setItem(formMemKey(), JSON.stringify(next));
  } catch (e) { /* التخزين مش متاح */ }
}

// v586 — المحافظة والحي على profiles (بيانات عامة أصلاً زي منطقة العمل)،
// وأماكن السكن واللوكيشن والتواجد في جدول خاص بالمالك profile_private — مش مقروء لأي حد تاني.
let myPlace = null;
let myPlaceLoaded = false;

async function loadMyPlace() {
  if (!profile || !profile.id) return null;
  if (myPlaceLoaded) return myPlace;
  const { data, error } = await supabase
    .from('profile_private')
    .select('address, lat, lng, available_from, available_to')
    .eq('user_id', profile.id)
    .maybeSingle();
  if (!error) {
    myPlace = data || {};
  } else {
    // الجدول لسه مش متشغّل: بنرجع لأعمدة profiles لو موجودة (نسخة v585)
    myPlace = {
      address: profile.address,
      lat: profile.lat,
      lng: profile.lng,
      available_from: profile.available_from,
      available_to: profile.available_to,
    };
  }
  myPlaceLoaded = true;
  return myPlace;
}

async function saveMyPlace(place) {
  if (!profile || !profile.id) return;
  const row = {
    user_id: profile.id,
    address: place.address || null,
    lat: place.lat != null ? place.lat : null,
    lng: place.lng != null ? place.lng : null,
    available_from: place.available_from || null,
    available_to: place.available_to || null,
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from('profile_private').upsert(row, { onConflict: 'user_id' });
  if (!error) { myPlace = row; myPlaceLoaded = true; }
}

async function savePlaceToAccount(place) {
  lockLastTap();
  if (!profile || !profile.id) return;
  const fromEl = document.getElementById('order-from');
  const toEl = document.getElementById('order-to');
  const govId = place.govId ? Number(place.govId) : null;
  const areaId = place.areaId ? Number(place.areaId) : null;
  // المحافظة/الحي: نفس الأعمدة الموجودة على profiles
  const { error } = await supabase.from('profiles').update({ governorate_id: govId, area_id: areaId }).eq('id', profile.id);
  if (!error) Object.assign(profile, { governorate_id: govId, area_id: areaId });
  // الباقي: جدول خاص بالمالك
  await saveMyPlace({
    address: place.addressText || null,
    lat: draftCoords ? draftCoords.lat : null,
    lng: draftCoords ? draftCoords.lng : null,
    available_from: fromEl && fromEl.dataset ? (fromEl.dataset.value || null) : null,
    available_to: toEl && toEl.dataset ? (toEl.dataset.value || null) : null,
  }).catch(() => {});
}

let draftValues = {};
let draftPhotos = [];
let draftCoords = null;
let dishPhotoFiles = [];

async function loadAreas() {
  // is_open بييجي مع v19. لو الملف لسه ما اتشغّلش بنرجع للاستعلام القديم.
  let res = await supabase.from('areas').select('id,governorate_id,name,is_open').order('name');
  if (res.error) res = await supabase.from('areas').select('id,governorate_id,name').order('name');
  return res;
}

let catalogLoadedAt = 0;

// كاش على الجهاز: الكتالوج والفيلدز ثابتين، فبنحفظهم عشان الفتح يبقى فوري بدون انتظار.
const CATALOG_CACHE_KEY = 'fixit.catalog.v1';
const FIELDS_CACHE_KEY = 'fixit.fields.v1';

function readJsonCache(key) {
  try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
}

function writeJsonCache(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* مش مشكلة */ }
}

function readCachedFields(serviceId) {
  const all = readJsonCache(FIELDS_CACHE_KEY) || {};
  return all[serviceId] || null;
}

function writeCachedFields(serviceId, rows) {
  const all = readJsonCache(FIELDS_CACHE_KEY) || {};
  all[serviceId] = rows;
  writeJsonCache(FIELDS_CACHE_KEY, all);
}

async function loadCatalog(force) {
  // أول ما التطبيق يفتح: نقرا الكتالوج المحفوظ على الجهاز فورًا (صفر انتظار).
  if (!catalog.categories.length) {
    const saved = readJsonCache(CATALOG_CACHE_KEY);
    if (saved && Array.isArray(saved.categories) && saved.categories.length) {
      catalog.categories = saved.categories;
      // v648 — كل التخصصات (نشطة أو لأ) لتسجيل الفني، والعميل لسه بيشوف النشط بس
      catalog.allCategories = Array.isArray(saved.allCategories) ? saved.allCategories : saved.categories;
      catalog.governorates = saved.governorates || [];
      catalog.areas = saved.areas || [];
      catalogLoadedAt = Date.now() - 540000; // يعتبر شبه قديم، فبيتجدد في الخلفية
      renderSpecGrid();
    }
  }
  // الكتالوج بيتحمل مرة واحدة وبيفضل في الذاكرة (بنحدّثه كل ١٠ دقايق)
  if (!force && catalog.categories.length && Date.now() - catalogLoadedAt < 600000) {
    renderSpecGrid();
    return;
  }
  const [cats, allCats, govs, areas] = await Promise.all([
    supabase.from('service_categories').select('id,parent_id,name,kind,icon,sort_order').eq('is_active', true).order('sort_order'),
    // v648 — القايمة الكاملة لتخصصات تسجيل الفني (من غير فلتر is_active) — العميل مش بيستخدمها
    supabase.from('service_categories').select('id,parent_id,name,kind,icon,sort_order,is_active').order('sort_order'),
    supabase.from('governorates').select('id,name').order('sort_order'),
    loadAreas(),
  ]);
  catalog.categories = cats.data || [];
  catalog.allCategories = (allCats && allCats.data && allCats.data.length) ? allCats.data : catalog.categories;
  catalog.governorates = govs.data || [];
  catalog.areas = areas.data || [];
  catalogLoadedAt = Date.now();
  writeJsonCache(CATALOG_CACHE_KEY, {
    categories: catalog.categories,
    allCategories: catalog.allCategories,
    governorates: catalog.governorates,
    areas: catalog.areas,
  });
  renderSpecGrid();
}

function childrenOf(parentId) {
  return catalog.categories.filter((c) => (c.parent_id || null) === parentId);
}

// ---------------------------------------------------------------
//  شبكة التخصصات في الرئيسية
// ---------------------------------------------------------------
const ICO = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;

const SPECIALTIES = [
  { label: 'دش',             family: true, names: ['دش', 'دشوش', 'طبق دش'],       ico: ICO('<path d="M4 5a10 10 0 0 0 10 10Z"/><path d="M4 5 14 15"/><path d="m9 10 6-6"/><circle cx="17" cy="2.5" r="1.4"/><path d="M11 15v5M8.5 20h5"/>') },
  { label: 'شاشة',           names: ['شاشة', 'شاشات'],              ico: ICO('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>') },
  { label: 'كاميرات مراقبة', names: ['كاميرات مراقبة', 'كاميرات'], ico: ICO('<path d="M3 8h3l2-2h6l2 2h5v11H3z"/><circle cx="12" cy="13" r="3.2"/>') },
  { label: 'كهرباء',         names: ['كهرباء'],                     ico: ICO('<path d="M13 2 4 14h6l-1 8 9-12h-6l1-8Z"/>') },
  { label: 'ساوند سيستم',    names: ['ساوند سيستم', 'ساوند'],       ico: ICO('<path d="M11 5 6 9H3v6h3l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/>') },
  { label: 'انتركم',         names: ['انتركم', 'إنتركم'],           ico: ICO('<path d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8"/><path d="M10.3 21a2 2 0 0 0 3.4 0"/>') },
  { label: 'كمبيوتر ولابتوب', names: ['كمبيوتر ولابتوب', 'كمبيوتر'], ico: ICO('<rect x="4" y="5" width="16" height="10" rx="2"/><path d="M2 19h20"/>') },
  { label: 'صيانة موبايلات', names: ['صيانة موبايلات', 'موبايلات'], lock: true, ico: ICO('<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>') },
  { label: 'طاقة شمسية',     names: ['طاقة شمسية'],                 ico: ICO('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M19 5l-1.5 1.5M6.5 17.5 5 19"/>') },
  { label: 'أسانسير',        names: ['أسانسير', 'اسانسير'],         ico: ICO('<rect x="6" y="3" width="12" height="18" rx="2"/><path d="M12 7v10M9.5 9.5 12 7l2.5 2.5M9.5 14.5 12 17l2.5-2.5"/>') },
  { label: 'تكييف وتبريد',   names: ['تكييف وتبريد', 'تكييف'],      ico: ICO('<path d="M12 3v18M4.5 7.5l15 9M19.5 7.5l-15 9"/>') },
  { label: 'فلاتر مياه',     names: ['فلاتر مياه', 'فلاتر'],        ico: ICO('<path d="M12 3s6 6.5 6 10a6 6 0 0 1-12 0c0-3.5 6-10 6-10Z"/>') },
  { label: 'سباكة',          names: ['سباكة'],                      ico: ICO('<path d="M14.7 6.3a4 4 0 0 0 5 5l-1.6 1.6-3.4-3.4 1.6-1.6a4 4 0 0 1-1.6-1.6Z"/><path d="M13.1 8.9 4.6 17.4a2 2 0 1 0 2.8 2.8l8.5-8.5"/>') },
  { label: 'نجارة',          names: ['نجارة'],                      ico: ICO('<path d="M15 3l6 6-3 3-6-6z"/><path d="M12 6 3 15v6h6l9-9"/>') },
  { label: 'أجهزة منزلية',   names: ['أجهزة منزلية', 'اجهزة منزلية'], ico: ICO('<rect x="4" y="3" width="16" height="18" rx="2"/><circle cx="12" cy="14" r="4"/><path d="M7.5 7h.01"/>') },
  { label: 'دهانات',         names: ['دهانات', 'نقاشة ودهانات'],   ico: ICO('<rect x="3" y="4" width="12" height="6" rx="2"/><path d="M15 7h4v5h-6v3"/><rect x="11" y="15" width="4" height="6" rx="1"/>') },
  { label: 'تنظيف منازل',    names: ['تنظيف منازل', 'تنظيف'],       ico: ICO('<path d="M15 3l6 6"/><path d="M13 5l6 6-9 9H4v-6z"/>') },
  { label: 'مكافحة حشرات',   names: ['مكافحة حشرات'],               ico: ICO('<circle cx="12" cy="13" r="4"/><path d="M12 9V5M8 11 5 9M16 11l3-2M8 15l-3 2M16 15l3 2M12 17v3"/>') },
];

function normAr(text) {
  return String(text || '')
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, '')
    .replace(/[أإآا]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/\s+/g, '')
    .trim();
}

const CAIRO_AREA_ORDER = [
  'المرج',
  'المطرية',
  'النزهة',
  'عين شمس',
  'مصر الجديدة',
  'مدينة نصر',
  'الزيتون',
  'حدائق القبة',
  'الأميرية',
  'السلام',
  'الشروق',
  'بدر',
  'شبرا',
  'الزاوية الحمراء',
  'روض الفرج',
  'الشرابية',
  'الوايلي',
  'الزمالك',
  'الظاهر',
  'بولاق',
  'الأزبكية',
  'باب الشعرية',
  'الساحل',
  'الجمالية',
  'الموسكي',
  'عابدين',
  'قصر النيل',
  'منشأة ناصر',
  'الدرب الأحمر',
  'القاهرة الجديدة',
  'السيدة زينب',
  'المقطم',
  'الخليفة',
  'مصر القديمة',
  'البساتين',
  'دار السلام',
  'المعادي',
  'طره',
  'المعصرة',
  'حلوان',
  '15 مايو',
  'التبين',
];
const CAIRO_AREA_RANK = (function () {
  const map = {};
  CAIRO_AREA_ORDER.forEach((n, i) => { map[normAr(n)] = i; });
  return map;
})();

// مفتاح المقارنة: يشيل «أول/ثان/ثالث/رابع» والرقم في الآخر عشان يشتغل قبل الدمج وبعده
function areaKey(name) {
  let x = String(name || '').trim();
  x = x.replace(/^(أول|اول|أولى|اولى|ثان|ثاني|ثالث|رابع|خامس)\s+/, '');
  x = x.replace(/\s*[١٢٣٤٥1-5]$/, '').trim();
  return normAr(x);
}

// ترتيب مناطق القاهرة من المرج (شمال) لحلوان (جنوب)؛ أي اسم مش في القايمة بيروح الآخر
function sortAreasFor(govId, list) {
  const g = (catalog.governorates || []).find((x) => String(x.id) === String(govId));
  if (!g || normAr(g.name).indexOf(normAr('القاهرة')) === -1) return list;
  const rank = (name) => {
    const k = CAIRO_AREA_RANK[areaKey(name)];
    return k === undefined ? 9999 : k;
  };
  return list.slice().sort((a, b) => rank(a.name) - rank(b.name) || String(a.name).localeCompare(String(b.name), 'ar'));
}


// بندوّر على التخصص في كتالوج الداتابيز بالاسم؛ اللي مش موجود بنعرضه "قريباً".
// أقرب قسم للاسم: المطابقة الكاملة الأول، وبعدها أطول اسم بيطابق —
// عشان «دش» مياكلش «دش قمر صناعي» ولا «دش شبكة هوائي»
function bestNameMatch(list, names) {
  const wanted = names.map(normAr).filter(Boolean);
  let best = null;
  let bestScore = 0;
  list.forEach((c) => {
    const n = normAr(c.name);
    if (!n) return;
    let score = 0;
    wanted.forEach((w) => {
      if (n === w) score = Math.max(score, 1000 + w.length);
      else if (n.includes(w) || w.includes(n)) score = Math.max(score, Math.min(n.length, w.length));
    });
    if (score > bestScore) { bestScore = score; best = c; }
  });
  return best;
}

function findSpecialtyCategory(names) {
  return bestNameMatch(catalog.categories, names);
}

function renderSpecGrid() {
  const grid = document.getElementById('spec-grid');
  if (!grid) return;
  grid.innerHTML = SPECIALTIES.map((sp) => {
    // العيلة (زي «دش») مابتفتحش تخصص واحد لوحدها — المستخدم يختار جواها
    const cat = (sp.lock || sp.family) ? null : findSpecialtyCategory(sp.names);
    const soon = !cat && !sp.family;
    return `<button class="spec-tile${soon ? ' is-soon' : ''}" type="button"
        ${soon ? 'data-soon="1" aria-disabled="true"' : `data-spec-name="${esc(sp.label)}" data-spec-id="${esc(sp.family || !cat ? '' : cat.id)}"`}>
        <span class="spec-ico">${sp.ico}</span>
        <span class="spec-name">${esc(sp.label)}</span>
        ${soon ? '<span class="spec-soon">قريباً</span>' : ''}
      </button>`;
  }).join('');
}

// يبدأ الفلو من التخصص نفسه بدل ما يبدأ من صيانة/تركيب
function startFlowAt(catId, label) {
  flow.root = null; flow.specialty = null; flow.service = null;
  flow.dishKind = null;
  flow.specLabel = label || null;
  // اسم التخصص اللي دخل منه — بنحتفظ بيه عشان مايضيعش في أي خطوة
  flow.entryLabel = label || null;
  // دخلنا من عيلة (زي «دش») — بعد صيانة/تركيب نعرض تخصصات العيلة بس
  flow.familyLabel = catId ? null : (label || null);
  draftValues = {}; draftPhotos = []; draftCoords = null;
  const cat = catId ? catalog.categories.find((c) => String(c.id) === String(catId)) : null;
  flow.specOrig = cat ? cat.id : null;
  if (cat) flow.specialty = cat.id;
  document.body.classList.remove('on-home');
  setBottomNav(true);
  const home = $('#home-view'); if (home) home.classList.add('hidden');
  const dash = $('#dash-view'); if (dash) dash.classList.add('hidden');
  const spec = $('#spec-view'); if (spec) spec.classList.add('hidden');
  $('#order-flow').classList.remove('hidden');
  renderFlow();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

let deferredInstallPrompt = null;
let customerOrders = [];
let myRatings = {};

const MOON_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>';
const SUN_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';

function applyTheme(dark) {
  document.documentElement.classList.toggle('dark', dark);
  const btn = $('#btn-theme');
  if (btn) btn.innerHTML = dark ? SUN_SVG : MOON_SVG;
  const accBtn = $('#account-theme');
  if (accBtn) accBtn.textContent = dark ? 'إيقاف' : 'تشغيل';
  try { localStorage.setItem('fixit-theme-v2', dark ? 'dark' : 'light'); } catch (e) { /* مش مشكلة */ }
}

function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem('fixit-theme-v2'); } catch (e) { saved = null; }
  applyTheme(saved ? saved === 'dark' : true);
}


// ===== شاشات الترحيب: تظهر أول مرة بس، بسحب وضغط =====
const ONB_KEY = 'fixit-onboard-v1';
function initOnboarding() {
  const el = document.getElementById('onboarding');
  if (!el) return;
  let seen = null;
  try { seen = localStorage.getItem(ONB_KEY); } catch (e) { seen = null; }
  if (seen) { el.remove(); return; }

  const slides = Array.from(el.querySelectorAll('.onb-slide'));
  const dots = Array.from(el.querySelectorAll('.onb-dots i'));
  const nextBtn = document.getElementById('onb-next');
  const skipBtn = document.getElementById('onb-skip');
  const prevBtn = document.getElementById('onb-prev');
  const track = document.getElementById('onb-track');
  const roleBtns = Array.from(el.querySelectorAll('[data-role]'));
  let i = 0;

  const paint = () => {
    slides.forEach((s, n) => s.classList.toggle('on', n === i));
    dots.forEach((d, n) => d.classList.toggle('on', n === i));
    const last = i === slides.length - 1;
    // v584 — آخر شريحة: الزرار بيبقى «ابدأ الآن» وبيدخل التطبيق (قبل كده كان بيختفي فمفيش طريق للخروج)
    nextBtn.classList.remove('hidden');
    nextBtn.textContent = last ? 'ابدأ الآن' : 'التالي';
    prevBtn.classList.toggle('hidden', i === 0);
  };
  const finish = () => {
    try { localStorage.setItem(ONB_KEY, '1'); } catch (e) {}
    el.classList.add('hidden');
    setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 220);
  };
  const next = () => { if (i < slides.length - 1) { i += 1; paint(); } else { finish(); } };
  const prev = () => { if (i > 0) { i -= 1; paint(); } };

  nextBtn.addEventListener('click', next);
  prevBtn.addEventListener('click', prev);
  skipBtn.addEventListener('click', finish);
  dots.forEach((d, n) => d.addEventListener('click', () => { i = n; paint(); }));
  roleBtns.forEach((b) => b.addEventListener('click', () => {
    const mode = b.dataset.role === 'technician' ? 'technician' : 'customer';
    finish();
    setTimeout(() => { setSessionMode(mode); openAuth(mode); }, 120);
  }));

  // سحب بالإصبع
  let sx = 0, sy = 0, active = false;
  track.addEventListener('touchstart', (e) => {
    const t = e.touches[0]; sx = t.clientX; sy = t.clientY; active = true;
  }, { passive: true });
  track.addEventListener('touchend', (e) => {
    if (!active) return; active = false;
    const t = e.changedTouches[0];
    const dx = t.clientX - sx, dy = t.clientY - sy;
    if (Math.abs(dx) < 45 || Math.abs(dx) < Math.abs(dy)) return;
    if (dx < 0) next(); else prev();
  }, { passive: true });

  paint();
  if (typeof hideSplash === 'function') hideSplash();
  el.classList.remove('hidden');
}

// شاشة البداية: تختفي لوحدها بعد ثانية
// v590 — بنشيل حاجز الرسم اللي اتحط قبل أول رسم لما فيه شاشة محفوظة
function endRestoreGate() {
  try { document.documentElement.classList.remove('restoring'); } catch (e) { /* مش مشكلة */ }
}

// ============ v646 — كل حاجة فورية: أي دوسة بتغيّر الشاشة في نفس اللحظة ============
// بنمسك آخر عنصر اتلمس، وأول ما تحصل عملية على السيرفر بنقفله فورًا (مستحيل
// يتدوس مرتين)، وبيتفتح لوحده بعد 1.5 ثانية أو أول ما الشاشة ترسم من جديد.
let lastTapEl = null;
let lastTapAt = 0;
document.addEventListener('pointerdown', (event) => {
  const t = event.target;
  if (!t || !t.closest) return;
  lastTapEl = t.closest('button, [role="button"], [data-action], .chip, [data-rate-submit], [data-sheet-rate], [data-offer-withdraw], [data-verified-toggle], [data-unban], [data-reply-send], [data-admin-item], [data-cust-rate], [data-tech-rate]') || (t instanceof Element ? t : null);
  lastTapAt = performance.now();
}, true);

// بيمنع أي دوسة تانية على نفس العنصر وهو مشغول
document.addEventListener('click', (event) => {
  const el = lastTapEl;
  if (!el || !el.dataset || el.dataset.locked !== '1') return;
  if (el === event.target || el.contains(event.target)) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}, true);

function lockLastTap() {
  const el = lastTapEl;
  if (!el || !el.dataset) return;
  if (performance.now() - lastTapAt > 2500) return;
  if (el.dataset.locked === '1') return;
  el.dataset.locked = '1';
  el.classList.add('is-busy');
  el.setAttribute('aria-disabled', 'true');
  const unlock = () => {
    if (!el.dataset || el.dataset.locked !== '1') return;
    delete el.dataset.locked;
    el.classList.remove('is-busy');
    el.removeAttribute('aria-disabled');
  };
  setTimeout(unlock, 1500);
}

// أي فورم: أول دوسة بتقفل الزرار في نفس الفريم، والدوسة التانية مرفوضة،
// ولو السيرفر رفض بنرجّع الزرار زي ما كان عشان يعيد المحاولة.
function guardForm(form, handler) {
  if (!form || typeof handler !== 'function') return;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (form.dataset.busy === '1') return;
    form.dataset.busy = '1';
    const btn = form.querySelector('button[type="submit"], .btn-go');
    const wasDisabled = btn ? btn.disabled : null;
    if (btn) {
      btn.disabled = true;
      btn.classList.add('is-busy');
      btn.setAttribute('aria-disabled', 'true');
    }
    const release = () => {
      delete form.dataset.busy;
      if (btn && btn.isConnected) {
        btn.disabled = wasDisabled === true;
        btn.classList.remove('is-busy');
        btn.removeAttribute('aria-disabled');
      }
    };
    try { await handler(event); } catch (e) { /* الهاندلر بيعرض الخطأ بنفسه */ } finally { release(); }
  });
}

// v646 — حاجز لحظي: بيتحط في نفس لحظة الدوسة على أي زرار بيعمل حساب/دخول/حفظ،
// فالشاشة تتغيّر فورًا ومستحيل حد يدوس مرتين. بيتشال أول ما الشاشة الجديدة ترسم
// أو لما العملية تفشل (وبنرجّع الفورم زي ما هو).
let busyEl = null;

function showBusy() {
  if (busyEl) return;
  try {
    busyEl = document.createElement('div');
    busyEl.id = 'busy-splash';
    busyEl.setAttribute('aria-hidden', 'true');
    busyEl.innerHTML = '<img src="splash.jpg" alt="">';
    document.body.appendChild(busyEl);
  } catch (e) { busyEl = null; }
}

function hideBusy() {
  if (!busyEl) return;
  try { busyEl.remove(); } catch (e) { /* ignore */ }
  busyEl = null;
}

function hideSplash() {
  const el = document.getElementById('app-splash');
  if (!el || el.dataset.done) return;
  el.dataset.done = '1';
  el.classList.add('is-gone');
  setTimeout(() => { if (el && el.parentNode) el.parentNode.removeChild(el); }, 600);
}
setTimeout(hideSplash, 1200);

function setBottomNav(visible) {
  const nav = $('#bottom-nav');
  if (!nav) return;
  nav.classList.toggle('hidden', !visible);
  document.body.classList.toggle('has-nav', visible);
  padForNav();
}

// مساحة تحت آخر الصفحة قد ارتفاع الشريط السفلي بالظبط — عشان الزرار مايتغطاش
function padForNav() {
  const nav = $('#bottom-nav');
  const wrap = document.querySelector('.wrap');
  if (!nav || !wrap) return;
  const hidden = nav.classList.contains('hidden');
  const measured = hidden ? 0 : Math.ceil(nav.getBoundingClientRect().height);
  // لو الشريط لسه مش متقاس (شاشة بتفتح) بنرجع لارتفاعه الثابت 140
  const h = hidden ? 0 : (measured || 140);
  document.documentElement.style.setProperty('--nav-h', (measured || 140) + 'px');
  wrap.style.paddingBottom = h ? `${h + 22}px` : '';
}

window.addEventListener('resize', padForNav);
window.addEventListener('orientationchange', padForNav);

// v485 — وضع الفني مالوش شاشات عميل: لا «طلب جديد» ولا «طلباتي» ولا قايمة الطلبات
function isTechMode() {
  return currentMode() === 'technician';
}

function hideCustomerOrderScreens() {
  if (!isTechMode()) return;
  ['dash-view', 'orders-view', 'spec-view', 'order-detail-view'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
  });
}

function showHomePart(part) {
  hideBusy();
  // v617 — النقط بتتعلّم مقروءة لما يسيب الشاشة اللي عليها. الشاشات اللي فيها كروت طلبات
  // (الرئيسية/طلباتي/تفاصيل الطلب) مش بتفلش لما يتنقل بينها، عشان النقطة تفضل ظاهرة.
  if (leavingCardScreen(part)) flushPendingReads();
  lastHomePart = part;
  // v616 — الخروج من الطلب بيقفل زيارة كارت العرض: الرجوع تاني بيحسب النقطة من جديد
  if (part !== 'order') offerCauseVisit = { id: '', on: false };
  // v485 — وضع الفني: أي محاولة لفتح «طلب جديد/طلباتي» بترجع للرئيسية
  if (isTechMode() && (part === 'dash' || part === 'orders')) part = 'home';
  hideCustomerOrderScreens();
  // أي صفحة من الرئيسية بتقفل فلو الطلب لو كان مفتوح
  const flowEl = $('#order-flow');
  if (flowEl) flowEl.classList.add('hidden');
  // الشريط السفلي ظاهر دايماً ما عدا الصفحة الرئيسية
  setBottomNav(part !== 'home');
  document.body.classList.toggle('on-home', part === 'home');
  $('#home-view').classList.toggle('hidden', part !== 'home');
  const dashView = $('#dash-view');
  if (dashView) dashView.classList.toggle('hidden', part !== 'dash');
  const specView = $('#spec-view');
  if (specView) specView.classList.toggle('hidden', part !== 'spec');
  if (part === 'spec') renderSpecGrid();
  $('#tips-view').classList.toggle('hidden', part !== 'tips');
  $('#report-view').classList.toggle('hidden', part !== 'report');
  const ordersView = $('#orders-view');
  if (ordersView) ordersView.classList.toggle('hidden', part !== 'orders');
  const accountView = $('#account-view');
  if (accountView) accountView.classList.toggle('hidden', part !== 'account');
  // v287: صفحة «كل الإشعارات» جوه حسابي — قايمة كاملة بتحديد وحذف
  const notifsView = $('#all-notifs-view');
  if (notifsView) notifsView.classList.toggle('hidden', part !== 'notifs');
  const orderDetailView = $('#order-detail-view');
  if (orderDetailView) orderDetailView.classList.toggle('hidden', part !== 'order');
  if (part === 'order') renderOrderDetail();
  // صفحة بيانات الفني
  const techProfileView = $('#tech-profile-view');
  if (techProfileView) techProfileView.classList.toggle('hidden', part !== 'techprofile');
  if (part === 'techprofile') renderTechProfile();
  // v568 — صفحة بيانات العميل عند الفني
  const custProfileView = $('#cust-profile-view');
  if (custProfileView) custProfileView.classList.toggle('hidden', part !== 'custprofile');
  if (part === 'custprofile') renderCustProfile();
  if (part === 'account') fillAccount();
  if (part === 'notifs') {
    renderAllNotifs();
    loadNotifications().catch(() => {});
  }
  if (part === 'report') loadSupportThread();
  if (part === 'orders') {
    const titleEl = $('#orders-title');
    if (titleEl) titleEl.textContent = 'طلباتي';
    document.querySelectorAll('[data-cust-tab]').forEach((row) => {
      row.classList.toggle('is-on', row.dataset.custTab === ordersFilter);
    });
    // v490 — «طلباتي» بتفتح القايمة على طول: مفيش شاشة عدادات في النص،
    // وكل طلبات العميل بكل الحالات في صفحة واحدة ورا بعضها
    const menuCard = document.querySelector('.cust-orders-card');
    if (menuCard) menuCard.classList.add('hidden');
    const listBox = $('#customer-orders');
    if (listBox) listBox.classList.remove('hidden');
    const allBtn = $('#orders-all');
    if (allBtn) allBtn.classList.add('hidden');
    loadCustomerOrders();
  }
  if (part === 'home') window.scrollTo({ top: 0, behavior: 'smooth' });
  if (part === 'order') pushNav(`order:${detailOrderId}`);
  else if (part === 'techprofile') pushNav(`techprofile:${techProfileId}`);
  else if (part === 'custprofile') pushNav(`custprofile:${custProfileId}`);
  else pushNav(part === 'orders' && ordersFilter ? `orders:${ordersFilter}` : part);
  syncBackBtn();
}

function fillAccount() {
  if (!profile) return;
  const put = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = value || '—';
  };
  const name = (profile.full_name || '').trim();
  // v546 — العلامة الزرقا جنب اسم الفني في حسابه
  const nameEl = $('#account-name');
  if (nameEl) nameEl.innerHTML = `${esc(name || '—')}${currentMode() === 'technician' ? verifiedBadgeHtml(profile.is_verified) : ''}`;
  else put('account-name', name);
  put('account-phone', profile.phone);
  const techMode = currentMode() === 'technician';
  put('account-kind', profile.is_admin ? 'مدير' : (techMode ? 'فني' : 'عميل'));
  put('account-role', profile.is_admin ? 'مدير النظام' : (techMode ? 'فني صيانة' : 'عميل'));
  renderPushState().catch(() => {});
  // التقييم وعدد الأعمال وحالاتها في كارت «حسابي» (للفني بس)
  loadAccountStats().catch(() => {});
  // صف «التخصص» تحت «نوع الحساب»: التخصص اللي اختاره هو بس (من profiles.specialties)
  const specRow = document.getElementById('account-specialty-row');
  if (specRow) specRow.classList.toggle('hidden', !techMode || !!profile.is_admin);
  if (techMode) {
    const choices = specialtyChoices();
    const names = (profile.specialties || [])
      .map((slug) => (choices.find((c) => c.slug === slug) || {}).name || slug)
      .filter(Boolean);
    put('account-specialty', names.length ? names.join('، ') : 'مفيش تخصص محدد');
  }
  const avatar = document.getElementById('account-avatar');
  if (avatar) avatar.textContent = name ? name.charAt(0) : '؟';
  // صورة الحساب: بتظهر لو موجودة، وإلا أول حرف من الاسم
  renderAccountPhoto();
  if (profile.avatar_path && !avatarUrlFor(profile.avatar_path)) {
    collectAvatarUrls([profile]).then(renderAccountPhoto).catch(() => {});
  }
}

// بلوك «حسابي»: التقييم بالنجوم الموجودة + عدد الأعمال + عدّاد لكل حالة.
// نفس حالات كارت الفني بالظبط: cancelled = تم الإلغاء، in_progress = قيد التنفيذ، done = تم التنفيذ.
const ACCOUNT_STATES = [
  { key: 'cancelled', label: 'تم الإلغاء' },
  { key: 'in_progress', label: 'قيد التنفيذ' },
  { key: 'done', label: 'تم التنفيذ' },
];
let accountStatsRequest = 0;

async function loadAccountStats() {
  const box = document.getElementById('acct-stats');
  if (!box || !profile) return;
  const isTech = !profile.is_admin && currentMode() === 'technician';
  box.classList.toggle('hidden', !isTech);
  if (!isTech) return;
  const request = ++accountStatsRequest;
  const techId = profile.id;
  // نفس مصدر عدادات كارت الفني (tech_job_counts) فالأرقام متطابقة في التطبيق كله، وطلب واحد بدل تلاتة.
  const [counts, ratingCounts] = await Promise.all([
    loadTechJobCounts(techId, profile.order_counts).catch(() => null),
    loadTechRatingBreakdown(techId).catch(() => null),
  ]);
  if (request !== accountStatsRequest) return;

  // التقييم: عدد التقييمات لكل نجمة من order_ratings.stars، بنفس شكل نجوم التطبيق
  // (5 على الشمال وألمع، لحد 1 على اليمين)، وكل نجمة تحتها عددها، والصفر بيظهر 0.
  const ratingEl = document.getElementById('acct-rating');
  if (ratingEl) {
    ratingEl.innerHTML = ratingBreakdownHtml(ratingCounts);
    ratingEl.setAttribute('aria-label', ratingCounts
      ? `تقييمات العملاء: ${ratingCounts.map((n, i) => `${i + 1} نجوم ${n}`).join('، ')}`
      : 'التقييم مش متاح دلوقتي');
  }

  ACCOUNT_STATES.forEach(({ key, label }) => {
    const num = document.getElementById(`acct-count-${key}`);
    const value = counts ? counts[key] : null;
    const shown = Number.isSafeInteger(value) && value >= 0 ? value : '—';
    if (num) num.textContent = String(shown);
    const tile = num && num.closest('.acct-tile');
    if (tile) tile.setAttribute('aria-label', `${label}: ${shown}`);
  });
}

function renderAccountPhoto() {
  const img = document.getElementById('account-photo-img');
  const letter = document.getElementById('account-avatar');
  const btn = document.getElementById('account-photo-pick');
  if (!img || !letter) return;
  const url = avatarUrlFor(profile && profile.avatar_path);
  if (url) {
    img.src = url;
    img.classList.remove('hidden');
    letter.classList.add('hidden');
  } else {
    img.removeAttribute('src');
    img.classList.add('hidden');
    letter.classList.remove('hidden');
  }
  if (btn) btn.classList.toggle('hidden', currentMode() !== 'technician');
}

// فحص بسيط قبل الرفع: لازم صورة، ومش أقل من 200×200.
function imageSize(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ w: img.naturalWidth || 0, h: img.naturalHeight || 0 });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image')); };
    img.src = url;
  });
}

async function checkAvatarFile(file) {
  if (!file) return { ok: false, message: 'اختار صورة.' };
  if (!/^image\//.test(String(file.type || ''))) {
    return { ok: false, message: 'الملف ده مش صورة. اختار صورة من الجاليري.' };
  }
  let dims;
  try { dims = await imageSize(file); } catch (err) {
    return { ok: false, message: 'الصورة مش مقروءة. جرّب صورة تانية.' };
  }
  if (dims.w < AVATAR_MIN_PX || dims.h < AVATAR_MIN_PX) {
    return { ok: false, message: `الصورة صغيرة (${dims.w}×${dims.h}). اختار صورة أوضح وأكبر من ${AVATAR_MIN_PX}×${AVATAR_MIN_PX}.` };
  }
  return { ok: true };
}


// v434 — قص صورة الفني مربع قبل الحفظ: تحريك بالإصبع + تكبير/تصغير + تأكيد.
// الناتج صورة مربعة 512×512 فوش الفني يبان في الكارت والتفاصيل وأي مكان تاني.
function openAvatarCropper(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const probe = new Image();
    const wrap = document.createElement('div');
    wrap.className = 'crop-sheet';
    wrap.id = 'avatar-cropper';
    wrap.innerHTML = `
      <div class="crop-backdrop"></div>
      <div class="crop-card" role="dialog" aria-modal="true" aria-label="ظبط الصورة">
        <p class="crop-title">ظبط صورتك</p>
        <p class="crop-hint">حرّك الصورة وكبّرها عشان وشك يبان في نص المربع.</p>
        <div class="crop-box" data-crop-box><img class="crop-img" data-crop-img alt=""></div>
        <input class="crop-zoom" data-crop-zoom type="range" min="1" max="3" step="0.01" value="1" aria-label="تكبير الصورة">
        <div class="crop-actions">
          <button class="btn btn-quiet btn-sm" data-crop-cancel type="button">إلغاء</button>
          <button class="btn btn-primary btn-sm" data-crop-save type="button">حفظ الصورة</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    const box = wrap.querySelector('[data-crop-box]');
    const imgEl = wrap.querySelector('[data-crop-img]');
    const zoomEl = wrap.querySelector('[data-crop-zoom]');
    let vw = 0, vh = 0, baseW = 0, baseH = 0, zoom = 1, left = 0, top = 0;
    const finish = (result) => { URL.revokeObjectURL(url); wrap.remove(); resolve(result); };
    const clamp = () => {
      const w = baseW * zoom;
      const h = baseH * zoom;
      left = Math.min(0, Math.max(vw - w, left));
      top = Math.min(0, Math.max(vh - h, top));
      imgEl.style.width = `${w}px`;
      imgEl.style.height = `${h}px`;
      imgEl.style.left = `${left}px`;
      imgEl.style.top = `${top}px`;
    };
    probe.onload = () => {
      vw = box.clientWidth || 260;
      vh = box.clientHeight || 260;
      const scale = Math.max(vw / (probe.naturalWidth || 1), vh / (probe.naturalHeight || 1));
      baseW = (probe.naturalWidth || 1) * scale;
      baseH = (probe.naturalHeight || 1) * scale;
      left = (vw - baseW) / 2;
      top = (vh - baseH) / 2;
      imgEl.src = url;
      clamp();
    };
    probe.onerror = () => finish(null);
    probe.src = url;
    let drag = null;
    box.addEventListener('pointerdown', (e) => {
      drag = { x: e.clientX, y: e.clientY, left, top };
      try { box.setPointerCapture(e.pointerId); } catch (err) { /* مش مشكلة */ }
    });
    box.addEventListener('pointermove', (e) => {
      if (!drag) return;
      left = drag.left + (e.clientX - drag.x);
      top = drag.top + (e.clientY - drag.y);
      clamp();
    });
    const stopDrag = () => { drag = null; };
    box.addEventListener('pointerup', stopDrag);
    box.addEventListener('pointercancel', stopDrag);
    zoomEl.addEventListener('input', () => {
      const next = Number(zoomEl.value) || 1;
      const cx = vw / 2;
      const cy = vh / 2;
      const px = (cx - left) / zoom;
      const py = (cy - top) / zoom;
      zoom = next;
      left = cx - px * zoom;
      top = cy - py * zoom;
      clamp();
    });
    wrap.querySelector('[data-crop-cancel]').addEventListener('click', () => finish(null));
    wrap.querySelector('[data-crop-save]').addEventListener('click', () => {
      const OUT = 512;
      const k = OUT / vw;
      const canvas = document.createElement('canvas');
      canvas.width = OUT;
      canvas.height = OUT;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, OUT, OUT);
      ctx.drawImage(probe, left * k, top * k, baseW * zoom * k, baseH * zoom * k);
      canvas.toBlob((blob) => {
        if (!blob) { finish(null); return; }
        finish(new File([blob], 'avatar.jpg', { type: 'image/jpeg' }));
      }, 'image/jpeg', 0.9);
    });
  });
}

// صورة اختيارية في فورم تسجيل الفني: بتفضل في الذاكرة لحد ما الحساب يتعمل.
let pendingAvatarFile = null;
let profilePhotoPreviewUrl = '';

// «تم» في فورم الفني مش بيتفعّل غير لما يكون فيه صورة.
// «تم» بيفضل شغال، والتحقق كله بيحصل عند الضغط برسالة واضحة تحت الحقل (زي الصورة والتخصص وغيره).
function syncProfileSubmit() {
  const btn = $('#tsu-submit');
  if (btn) btn.disabled = false;
}

function renderProfilePhotoPick() {
  const thumb = $('#profile-photo-thumb');
  const pick = $('#profile-photo-pick');
  const clear = $('#profile-photo-clear');
  if (!thumb || !pick) return;
  if (profilePhotoPreviewUrl) { URL.revokeObjectURL(profilePhotoPreviewUrl); profilePhotoPreviewUrl = ''; }
  if (pendingAvatarFile) {
    try {
      profilePhotoPreviewUrl = URL.createObjectURL(pendingAvatarFile);
      thumb.innerHTML = `<img src="${profilePhotoPreviewUrl}" alt="">`;
      thumb.classList.add('has-photo');
    } catch (err) {
      thumb.innerHTML = PROFILE_PERSON_ICON;
      thumb.classList.remove('has-photo');
    }
    pick.textContent = 'تغيير الصورة';
    if (clear) clear.classList.remove('hidden');
  } else {
    thumb.innerHTML = PROFILE_PERSON_ICON;
    thumb.classList.remove('has-photo');
    pick.textContent = 'اختار صورة';
    if (clear) clear.classList.add('hidden');
  }
  syncProfileSubmit();
}

// بعد ما الحساب يتعمل: بنرفع الصورة ونحفظ مسارها. أي فشل هنا مش بيوقف التسجيل.
async function savePendingAvatar(userId) {
  const file = pendingAvatarFile;
  if (!file || !userId || !supabase || !supabase.storage) return false;
  let blob = file;
  try { blob = await resizeImageFile(file, AVATAR_MAX_PX, 0.85); } catch (err) { blob = file; }
  const path = `${userId}/avatar.jpg`;
  let uploadError = null;
  try {
    ({ error: uploadError } = await supabase.storage.from(AVATAR_BUCKET).upload(path, blob, { contentType: 'image/jpeg', upsert: true }));
  } catch (err) { uploadError = err; }
  if (uploadError) return false;
  const { error } = await supabase.from('profiles').update({ avatar_path: path }).eq('id', userId);
  if (error) return false;
  pendingAvatarFile = null;
  avatarUrls.delete(path);
  if (profile && profile.id === userId) profile.avatar_path = path;
  return true;
}

// «تغيير الرقم السري»: بنتأكد من الرقم القديم بتسجيل دخول بالحساب اللي داخل دلوقتي،
// وبعدين بنحدّث رقمه هو بس (نفس رقم الدخول، ومش بنلمس أي حساب تاني).
function closePassForm(close) {
  const form = $('#account-pass-form');
  if (!form) return;
  if (close) {
    form.classList.add('hidden');
    ['#account-pass-old', '#account-pass-new'].forEach((sel) => { const el = $(sel); if (el) el.value = ''; });
    setErr($('#account-pass-error'), '');
  } else {
    form.classList.remove('hidden');
    const oldEl = $('#account-pass-old');
    if (oldEl) oldEl.focus();
  }
}

async function changeAccountPassword() {
  lockLastTap();
  const oldEl = $('#account-pass-old');
  const newEl = $('#account-pass-new');
  const errBox = $('#account-pass-error');
  const save = $('#account-pass-save');
  if (!oldEl || !newEl) return;
  const oldPass = oldEl.value;
  const newPass = newEl.value;
  setErr(errBox, '');
  if (!oldPass) { setErr(errBox, 'اكتب الرقم السري القديم.'); return; }
  if (!newPass || newPass.length < 6) { setErr(errBox, 'الرقم السري الجديد 6 حروف على الأقل.'); return; }
  if (newPass === oldPass) { setErr(errBox, 'الرقم السري الجديد لازم يختلف عن القديم.'); return; }
  if (save) { save.disabled = true; save.textContent = 'بيتحفظ...'; }
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const email = session && session.user && session.user.email;
    if (!email) { setErr(errBox, 'مش عارفين الحساب. سجّل خروج وادخل تاني.'); return; }
    const { error: signErr } = await supabase.auth.signInWithPassword({ email, password: oldPass });
    if (signErr) { setErr(errBox, 'الرقم السري القديم غلط.'); return; }
    const { error } = await supabase.auth.updateUser({ password: newPass });
    if (error) { setErr(errBox, mapError(error)); return; }
    closePassForm(true);
    toast('الرقم السري اتغير.');
  } catch (err) {
    setErr(errBox, 'مش عارفين نغيّر الرقم السري دلوقتي.');
  } finally {
    if (save) { save.disabled = false; save.textContent = 'حفظ'; }
  }
}

// رفع صورة الفني: تصغير، رفع على bucket «avatars» في فولدر الـ uid، وحفظ المسار في profiles.avatar_path.
async function handleAvatarFile(file) {
  if (!file || !profile || !profile.id) return;
  // نفس الفحص البسيط في «حسابي» كمان
  const check = await checkAvatarFile(file);
  if (!check.ok) { toast(check.message, 'error'); return; }
  const btn = $('#account-photo-pick');
  const setBusy = (busy) => { if (btn) { btn.disabled = busy; btn.textContent = busy ? 'بيرفع...' : 'تغيير الصورة'; } };
  setBusy(true);
  let blob = file;
  try { blob = await resizeImageFile(file, AVATAR_MAX_PX, 0.85); } catch (err) { blob = file; }
  if (!supabase || !supabase.storage) { setBusy(false); toast('الصور مش متاحة دلوقتي.', 'error'); return; }
  const path = `${profile.id}/avatar.jpg`;
  let uploadError = null;
  try {
    ({ error: uploadError } = await supabase.storage.from(AVATAR_BUCKET).upload(path, blob, { contentType: 'image/jpeg', upsert: true }));
  } catch (err) { uploadError = err; }
  if (uploadError) { setBusy(false); toast(mapError(uploadError), 'error'); return; }
  const { error } = await supabase.from('profiles').update({ avatar_path: path }).eq('id', profile.id);
  if (error) {
    setBusy(false);
    toast('الصورة اترفعت بس مسارها مش اتحفظ. لو عمود avatar_path لسه مش متضاف، ضيفه.', 'error');
    return;
  }
  profile.avatar_path = path;
  avatarUrls.delete(path);
  await collectAvatarUrls([profile]);
  setBusy(false);
  renderAccountPhoto();
  toast('صورتك اتحدثت.');
}

async function loadSupportThread() {
  const box = $('#support-thread');
  box.innerHTML = '<p class="muted center">بيتحمّل...</p>';
  const { data, error } = await supabase
    .from('support_messages')
    .select('id,created_at,body,reply,replied_at')
    .eq('user_id', profile.id)
    .order('created_at', { ascending: false })
    .limit(30);
  if (error) {
    box.innerHTML = `<p class="error">${esc(mapError(error))}</p>`;
    return;
  }
  box.innerHTML = (data || []).length
    ? data.map((m) => `
      <div class="card support-card">
        <div class="support-when">${esc(fmtDate(m.created_at))}</div>
        <p class="support-body">${esc(m.body)}</p>
        ${m.reply ? `<div class="support-reply"><b>الإدارة:</b> ${esc(m.reply)}</div>` : '<p class="muted small">مستنية رد الإدارة</p>'}
      </div>`).join('')
    : '<div class="empty">لسه مبعتش حاجة للإدارة.</div>';
}

async function sendSupport(event) {
  lockLastTap();
  event.preventDefault();
  const errorBox = $('#support-error');
  const button = $('#support-submit');
  const body = $('#support-body').value.trim();
  setErr(errorBox, '');
  if (body.length < 5) {
    setErr(errorBox, 'اكتب رسالتك بالتفصيل.');
    return;
  }
  button.disabled = true;
  button.textContent = 'بيبعت...';
  const { error } = await supabase.from('support_messages').insert({
    user_id: profile.id,
    name: profile.full_name || null,
    phone: profile.phone || null,
    body,
  });
  button.disabled = false;
  button.textContent = 'ابعت';
  if (error) {
    setErr(errorBox, mapError(error));
    return;
  }
  $('#support-body').value = '';
  toast('وصلت للإدارة.');
  await loadSupportThread();
}

function startFlow(rootId) {
  flow.root = rootId || null; flow.specialty = null; flow.service = null; flow.specLabel = null; flow.specOrig = null; flow.familyLabel = null; flow.entryLabel = null; flow.dishKind = null;
  draftValues = {}; draftPhotos = []; draftCoords = null;
  clearLastScreen();
  document.body.classList.remove('on-home');
  setBottomNav(true);
  $('#home-view').classList.add('hidden');
  $('#order-flow').classList.remove('hidden');
  renderFlow();
}

function exitFlow() {
  $('#order-flow').classList.add('hidden');
  // v589 — الفلو خلص/اتقفل، مفيش لوحة نرجع لها
  clearLastScreen();
  showHomePart(profile ? 'spec' : 'home');
}

function clearFlowPicks() {
  flow.service = null;
  flow.specialty = null;
  flow.root = null;
  flow.specLabel = null;
  flow.familyLabel = null;
  flow.specOrig = null;
  flow.entryLabel = null;
}

// نرجع لشاشة «صيانة ولا تركيب؟» بنفس القسم اللي دخلنا منه
function backToRootPicker() {
  const specName = catName(flow.specialty) || flow.specLabel || '';
  flow.service = null;
  flow.specialty = null;
  flow.root = null;
  flow.specLabel = specName || null;
  flow.familyLabel = null;
  renderFlow();
}

function flowBack() {
  // خطوة لورا كل مرة — من غير ما نرجع لنفس الشاشة تاني
  if (flow.service) {
    const sameAsSpecialty = String(flow.service) === String(flow.specialty);
    const kids = childrenOf(flow.specialty);
    // قسم ملوش خدمات: الفورم هو آخر خطوة، فالرجوع يرجع لصيانة/تركيب
    if (sameAsSpecialty && !kids.length) { backToRootPicker(); return; }
    flow.service = null; renderFlow(); return;
  }
  if (flow.specialty) { backToRootPicker(); return; }
  if (flow.root) { flow.root = null; renderFlow(); return; }
  clearFlowPicks();
  exitFlow();
}

const ROOT_EMOJI = { 'صيانة': '🔧', 'تركيب': '🛠️' };

function rootEmojiFor(cat) {
  const key = String(cat.name || '').trim();
  if (ROOT_EMOJI[key]) return ROOT_EMOJI[key];
  if (/تركيب/.test(key)) return ROOT_EMOJI['تركيب'];
  if (/صيان/.test(key)) return ROOT_EMOJI['صيانة'];
  return null;
}


function rootPickerHtml() {
  return `<div class="pick-grid">${childrenOf(null).map((c) => {
    const emo = rootEmojiFor(c);
    return `
      <button class="pick-card" type="button" data-flow-root="${esc(c.id)}">
        <span class="pick-icon">${emo || esc(c.icon || '🔧')}</span>
        <span class="pick-name">${esc(c.name)}</span>
      </button>`;
  }).join('')}</div>`;
}

function isUnderRoot(cat, rootId) {
  let cur = cat;
  for (let i = 0; i < 6 && cur; i += 1) {
    if (String(cur.id) === String(rootId)) return true;
    if (!cur.parent_id) return false;
    cur = catalog.categories.find((c) => String(c.id) === String(cur.parent_id));
  }
  return false;
}

// السطر الصغير تحت العنوان
function setFlowSub(text) {
  const el = $('#flow-sub');
  if (el) { el.textContent = text || ''; el.classList.toggle('hidden', !text); }
}

function renderFlow() {
  const body = $('#flow-body');
  const title = $('#flow-title');

  // اتخصص اتحدد (من شبكة الرئيسية) وناقص نوع الطلب: صيانة ولا تركيب
  if ((flow.specialty || flow.specLabel) && !flow.root) {
    title.textContent = 'صيانة ولا تركيب؟';
    setFlowSub('');
    body.innerHTML = rootPickerHtml();
    return;
  }

  if (!flow.root) {
    title.textContent = 'عايز إيه؟';
    setFlowSub('');
    body.innerHTML = rootPickerHtml();
    return;
  }

  if (!flow.specialty) {
    const allItems = childrenOf(flow.root);
    const famName = flow.familyLabel || flow.specLabel || flow.entryLabel || '';
    const fam = famName ? normAr(famName) : '';
    let famItems = fam ? allItems.filter((c) => normAr(c.name).includes(fam)) : [];
    if (!famItems.length && famName) {
      const one = bestNameMatch(allItems, [famName]);
      if (one) famItems = [one];
    }
    const items = famItems.length ? famItems : allItems;
    // قسم واحد بس تحت النوع ده؟ ندخل عليه على طول من غير شاشة زيادة
    if (items.length === 1) {
      flow.specialty = items[0].id;
      renderFlow();
      return;
    }
    // تخصص لسه مش موجود في الكتالوج تحت النوع اللي اختاره
    if (!items.length && flow.specLabel) {
      title.textContent = flow.specLabel;
      body.innerHTML = '<div class="empty">التخصص ده لسه مش متاح، قريباً إن شاء الله.</div>';
      return;
    }
    title.textContent = 'اختار القسم';
    setFlowSub('');
    body.innerHTML = items.length
      ? `<div class="pick-grid">${items.map((c) => `
          <button class="pick-card" type="button" data-flow-specialty="${esc(c.id)}">
            <span class="pick-icon">${esc(c.icon || '🔧')}</span>
            <span class="pick-name">${esc(c.name)}</span>
          </button>`).join('')}</div>`
      : '<div class="empty">مفيش أقسام مفتوحة هنا لسه.</div>';
    return;
  }

  if (!flow.service) {
    const items = childrenOf(flow.specialty);
    if (!items.length) { openForm(flow.specialty); return; }
    title.textContent = 'اختار الخدمة';
    setFlowSub('');
    body.innerHTML = `<div class="pick-grid">${items.map((c) => `
      <button class="pick-card" type="button" data-flow-service="${esc(c.id)}">
        <span class="pick-icon">${esc(c.icon || '🔧')}</span>
        <span class="pick-name">${esc(c.name)}</span>
      </button>`).join('')}</div>`;
    return;
  }
}

async function fetchServiceFields(serviceId) {
  const { data, error } = await supabase
    .from('service_fields')
    .select('field_key,label,field_type,options,placeholder,is_required,sort_order')
    .eq('category_id', serviceId)
    .order('sort_order');
  if (error) return null;
  return data || [];
}

function sameFieldSet(a, b) {
  if (!a || !b) return false;
  const keys = (list) => list.map((row) => row.field_key).join('|');
  return keys(a) === keys(b);
}

// الفورم بيفتح فورًا من الكاش، والطلب للسيرفر بيمشي في الخلفية.
async function openForm(serviceId) {
  flow.service = serviceId;
  const cached = catalog.fields[serviceId] || readCachedFields(serviceId);
  if (cached) {
    catalog.fields[serviceId] = cached;
    renderForm();
  }
  const fresh = await fetchServiceFields(serviceId);
  if (fresh === null) {
    if (!cached) toast('مش قادر أجيب بيانات الخدمة. جرّب تاني.', 'error');
    return;
  }
  catalog.fields[serviceId] = fresh;
  writeCachedFields(serviceId, fresh);
  // بنعيد الرسم بس لو الفيلدز نفسها اتغيرت فعلاً (عشان مانمسحش اللي المستخدم كتبه)
  if (!cached || !sameFieldSet(cached, fresh)) {
    if (String(flow.service) === String(serviceId)) renderForm();
  }
}

// ===== نموذج خاص بقسم الدش (الشبكات الهوائية) =====
const DISH_BRANDS = ['See', 'TheOne', 'Extra', 'Go', 'EGY', 'Spece', 'Mokka', 'Sky', 'Lord', 'New', 'Tod', 'Orange', 'ElCapin', 'We', 'Arena', 'On', 'EgyBest', 'Q', 'Modern', 'Strong', 'Fox', '4U', 'Smart', '4K', '5G', 'Kemit', 'Tiger', 'Traka', 'Horus', 'A.E', 'Misr', 'Joker', 'Mega', 'Zain', 'FIFA', 'Box', 'Seven', 'غير ذلك'];
const DISH_PROBLEMS = ['إشارة سيئة', 'القنوات بتكسر', 'خدمة غير متوفرة', 'قناة مشفرة', 'غير ذلك'];

function catName(id) {
  if (!id) return '';
  const cat = catalog.categories.find((c) => String(c.id) === String(id));
  return cat && cat.name ? String(cat.name) : '';
}

// الاسم الأدق اللي اتختار: الخدمة الأول، بعدها القسم، بعدها لابل الكارت
function flowLabel() {
  return catName(flow.service) || catName(flow.specialty) || flow.specLabel || '';
}

function isDishFlow() {
  const all = [catName(flow.specialty), catName(flow.service), flow.specLabel].join(' ');
  return normAr(all).includes(normAr('دش'));
}

// قسم القمر الصناعي: نفس عيلة الدش بس من غير اسم الشبكة ولا التردد
function isSatFlow() {
  if (!isDishFlow()) return false;
  return normAr(flowLabel()).includes(normAr('قمر'));
}

// تركيب ولا صيانة؟ (النوع اللي اتختار من أول شاشة)
function isInstallFlow() {
  const root = catalog.categories.find((c) => String(c.id) === String(flow.root)) || {};
  return normAr(root.name || '').includes(normAr('تركيب'));
}

function dishChips(key, list) {
  return `<div class="chip-row dish-chips" data-chip-group="${key}">` +
    list.map((v) => `<button type="button" class="chip" data-chip="${esc(v)}">${esc(v)}</button>`).join('') +
    '</div>';
}

function dishFormHtml(satMode, installMode) {
  const networkBlock = satMode ? '' : `
    <p class="block-title">اسم الشبكة</p>
    ${dishChips('network_name', DISH_BRANDS)}
    <input type="text" class="hidden other-input dish-other" data-dish-other="network_name" placeholder="اكتب اسم الشبكة">
`;
  // التركيب ملهوش «المشكلة في إيه؟» ولا تردد — بيسأل عن البضاعة اللي محتاجها
  const problemBlock = installMode ? '' : `
    <p class="block-title">المشكلة في إيه؟</p>
    ${dishChips('problem', DISH_PROBLEMS)}
    <input type="text" class="hidden other-input dish-other" data-dish-other="problem" placeholder="اكتب المشكلة">
`;
  const freqBlock = (satMode || installMode) ? '' : `
    <label class="field"><span class="field-label">ترددك كام</span>
      <input type="text" inputmode="numeric" data-field="frequency" placeholder="مثال: 12700">
    </label>`;
  // v508 — اللابل «تفاصيل اضافية»، والهينت جوه الحقل «اكتب أي تفاصيل تفيد الفني»
  const detailsLabel = 'تفاصيل اضافية';
  const detailsPh = 'اكتب أي تفاصيل تفيد الفني';
  const suppliesBlock = installMode ? `
    <label class="field"><span class="field-label">محتاج بضاعة</span>
      <input type="text" data-field="materials" placeholder="مثال: ريسيفر طبق 70 سلك 50 عدسة">
    </label>` : '';
  return `
    <label class="field"><span class="field-label">اسم العميل</span>
      <input type="text" data-field="customer_name" placeholder="اسمك">
    </label>
${networkBlock}${freqBlock}${problemBlock}
    <label class="field"><span class="field-label">${detailsLabel}</span>
      <textarea data-field="details" rows="3" placeholder="${detailsPh}"></textarea>
    </label>
${suppliesBlock}
    <div class="photo-block">
      <span class="field-label">صورة المشكلة</span>

      <button type="button" class="pick-wide" id="dish-photo-pick">
        <span class="pick-ico">${ICO('<path d="M4 8h3l1.5-2h7L17 8h3v11H4z"/><circle cx="12" cy="13" r="3.2"/>')}</span>
        <span class="pick-text">ابعت صورة</span>
      </button>

      <div id="dish-photo-done" class="ok-row hidden">
        <img id="dish-photo-thumb" class="ok-thumb" alt="">
        <span class="ok-text"><b>تم إرفاق صورة المشكلة ✓</b></span>
        <button type="button" class="ok-pill" id="dish-photo-change">تغيير</button>
        <button type="button" class="mini-x" id="dish-photo-clear">✕</button>
      </div>

      <input type="file" accept="image/*" capture="environment" id="dish-photo-cam" class="hidden">
      <input type="file" accept="image/*" multiple id="dish-photo-gal" class="hidden">
    </div>`;
}

// أسماء أوضح لبعض الخانات — زي الأبلكيشن القديم
const FIELD_LABEL_OVERRIDE = {
  // v508 — خانة «تفاصيل» بقت «تفاصيل اضافية» في كل الأقسام
  details: 'تفاصيل اضافية',
  size: 'حجم الشاشة (بوصة)',
  brand: 'ماركة الشاشة',
  mount: 'الشاشة هتتركب على؟',
  bracket: 'الحامل',
};

// «شاشة» → «الشاشة» في عناوين الكروت
function withAl(name) {
  const n = String(name || '').trim();
  if (!n || n.startsWith('ال') || n.includes(' ')) return n;
  return 'ال' + n;
}

function fieldTitle(field) {
  return FIELD_LABEL_OVERRIDE[field.field_key] || field.label || '';
}

// خانة اختيار من كام اختيار → شرائح زي القديم
// نص الخانة اللي بتظهر لما يدوس «غير ذلك»
const OTHER_PLACEHOLDER = {
  size: 'اكتب حجم الشاشة',
  brand: 'اكتب نوع الشاشة',
  problem: 'اكتب المشكلة',
  network_name: 'اكتب اسم الشبكة',
  mount: 'اكتبها',
  bracket: 'اكتبها',
};

// تصحيح كتابة بعض الاختيارات (القيمة نفسها بتفضل زي ما هي)
const OPTION_TEXT_FIX = {};

function optionText(value) {
  return OPTION_TEXT_FIX[String(value || '').trim()] || value;
}

function otherPlaceholder(field) {
  return OTHER_PLACEHOLDER[field.field_key] || `اكتب ${fieldTitle(field)}`;
}

// اختيارات كلها أرقام (زي حجم الشاشة) → كيبورد أرقام بس
function isNumericOptions(opts) {
  const real = (opts || []).filter((o) => String(o).trim() !== 'غير ذلك');
  return real.length > 0 && real.every((o) => /^[0-9]+$/.test(String(o).trim()));
}

function chipFieldHtml(field, two) {
  const key = field.field_key;
  const opts = Array.isArray(field.options) ? field.options : [];
  return `
    <p class="block-title">${esc(fieldTitle(field))}${field.is_required ? ' *' : ''}</p>
    <div class="chip-row dish-chips${two ? ' chip-row-two' : ''}" data-chip-group="${esc(key)}">
      ${opts.map((o) => `<button type="button" class="chip" data-chip="${esc(o)}">${esc(optionText(o))}</button>`).join('')}
    </div>
    ${opts.includes('غير ذلك') ? `<input type="text" class="hidden other-input" data-dish-other="${esc(key)}" placeholder="${esc(otherPlaceholder(field))}"${isNumericOptions(opts) ? ' inputmode="numeric" pattern="[0-9]*" autocomplete="off"' : ''}>` : ''}`;
}

function plainFieldHtml(field) {
  const key = field.field_key;
  const req = field.is_required ? ' required' : '';
  // v508 — هينت خانة «تفاصيل اضافية» عند العميل
  const phText = key === 'details' ? 'اكتب أي تفاصيل تفيد الفني' : field.placeholder;
  const ph = phText ? ` placeholder="${esc(phText)}"` : '';
  const label = `<p class="block-title">${esc(fieldTitle(field))}${field.is_required ? ' *' : ''}</p>`;

  if (field.field_type === 'textarea') {
    return `${label}<textarea data-field="${esc(key)}" rows="3"${ph}${req}></textarea>`;
  }
  if (field.field_type === 'photo') {
    return `${label}<div class="photo-block" data-photo-block="${esc(key)}">
      <button type="button" class="pick-wide" data-photo-pick>
        <span class="pick-ico">${ICO('<path d="M4 8h3l1.5-2h7L17 8h3v11H4z"/><circle cx="12" cy="13" r="3.2"/>')}</span>
        <span class="pick-text">ابعت صورة</span>
      </button>
      <div class="ok-row hidden" data-photo-done>
        <img class="ok-thumb" data-photo-thumb alt="">
        <span class="ok-text"><b>تم إرفاق صورة المشكلة ✓</b></span>
        <button type="button" class="ok-pill" data-photo-change>تغيير</button>
        <button type="button" class="mini-x" data-photo-clear>✕</button>
      </div>
      <input type="file" accept="image/*" multiple data-field="${esc(key)}" class="hidden photo-file">
      <input type="file" accept="image/*" capture="environment" class="hidden" data-photo-cam="${esc(key)}">
    </div>`;
  }
  return `${label}<input type="text" data-field="${esc(key)}"${ph}${req}>`;
}

// خانات بتظهر بعد اختيار معين (الحامل بعد «حائط»)
const CHIP_DEPENDS = { bracket: { on: 'mount', when: 'حائط' } };

// تعديلات على خانات قسم معين (من غير ما نلمس الداتابيز)
const FIELD_OVERRIDES = {
  'maintenance/screen': {
    problem: {
      label: 'المشكلة في إيه؟',
      options: [
        'الشاشة مش بتفتح خالص',
        'صوت بدون صورة',
        'صورة بدون صوت',
        'خطوط أو بقع على الصورة',
        'بتفصل لوحدها',
        'مشكلة في الريموت أو الأزرار',
        'غير ذلك',
      ],
    },
    details: { placeholder: 'مثال عملت صيانة قبل كده والمشكلة متكررة' },
  },
  'maintenance/cameras': {
    problem: {
      label: 'المشكلة في إيه؟',
      options: [
        'الكاميرات فاصلة',
        'الجهاز مش بيسجّل',
        'الصورة مش واضحة أو بالليل مش باينة',
        'مش عارف أتفرج من الموبايل',
        'كاميرا مفيهاش صورة',
        'الهارد مليان أو بايظ',
        'غير ذلك',
      ],
    },
    details: { placeholder: 'مثال: نوع الـ DVR ونوع الكاميرات خارجي ولا داخلي وحجم الهارد' },
  },
};

// خانات مش عايزينها في قسم معين
const FIELD_DROP = {
  'maintenance/cameras': ['materials'],
};

function fieldFor(field) {
  const scope = FIELD_OVERRIDES[flow.service || flow.specialty];
  const ov = scope && scope[field.field_key];
  return ov ? Object.assign({}, field, ov) : field;
}

// الكروت: اسم العميل / تفاصيل القسم / سؤالين بس (زي ترابيزة ولا حائط)
function buildFieldCards(rawFields, service) {
  const serviceKey = (service && service.id) || '';
  const drop = FIELD_DROP[serviceKey] || [];
  const fields = rawFields.filter((f) => !drop.includes(f.field_key));
  // خانات ضفناها من الكود ومش في الداتابيز
  const ovScope = FIELD_OVERRIDES[serviceKey] || {};
  Object.keys(ovScope).forEach((key) => {
    const ov = ovScope[key];
    if (!ov || !Array.isArray(ov.options)) return;
    if (fields.some((f) => f.field_key === key)) return;
    const extra = { field_key: key, field_type: 'select', label: ov.label || key, options: ov.options, is_required: false };
    const at = fields.findIndex((f) => f.field_key === 'details');
    if (at >= 0) fields.splice(at, 0, extra); else fields.push(extra);
  });
  const nameField = fields.find((f) => f.field_key === 'customer_name');
  const twoOpt = fields.filter((f) => f.field_type === 'select' && Array.isArray(f.options) && f.options.length === 2);
  const rest = fields.filter((f) => f !== nameField && !twoOpt.includes(f));

  let html = '';
  if (nameField) {
    html += `<div class="card name-card">
      <p class="block-title">${esc(nameField.label || 'اسم العميل')}${nameField.is_required ? ' *' : ''}</p>
      <input type="text" data-field="customer_name" placeholder="اكتب اسم العميل"${nameField.is_required ? ' required' : ''}>
    </div>`;
  }
  if (rest.length) {
    html += `<div class="card detail-card">
      <p class="card-head-title">${ICO('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 2v4M16 2v4M3 10h18"/>')}<span>تفاصيل ${esc(withAl((service && service.name) || 'الطلب'))}</span></p>
      ${rest.map((f) => { const ff = fieldFor(f); return ff.field_type === 'select' ? chipFieldHtml(ff, false) : plainFieldHtml(ff); }).join('')}
    </div>`;
  }
  twoOpt.forEach((raw) => {
    const f = fieldFor(raw);
    // الحامل بيظهر بس لو اختار «حائط»
    const dep = CHIP_DEPENDS[f.field_key];
    const attrs = dep ? ` data-needs="${esc(dep.on)}:${esc(dep.when)}"` : '';
    const cls = dep ? ' hidden' : '';
    html += `<div class="card one-card${cls}"${attrs}>${chipFieldHtml(f, true)}</div>`;
  });
  return html;
}

// ساعات الحضور من ٨ الصبح لحد ٢ بعد منتصف الليل
const PICK_HOURS = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2];

function hourLabel(h) {
  let h12 = h % 12;
  if (h12 === 0) h12 = 12;
  return `${h12} ${hourIcon(h)}`;
}

function hourValue(h) {
  return String(h).padStart(2, '0') + ':00';
}

// الشمس للنهار والقمر لليل زي الأبلكيشن القديم
const ICO_SUN = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="#f2b02e" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4.2" fill="#f2b02e" stroke="none"/><path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.4 5.4l1.6 1.6M17 17l1.6 1.6M18.6 5.4 17 7M7 17l-1.6 1.6"/></svg>';
const ICO_MOON = '<svg viewBox="0 0 24 24" width="17" height="17" fill="#f2b02e"><path d="M20 14.5A8.6 8.6 0 0 1 9.5 4a8.6 8.6 0 1 0 10.5 10.5Z"/></svg>';

function hourIcon(h) {
  return h >= 8 && h <= 17 ? ICO_SUN : ICO_MOON;
}

function timeText(t) {
  const s = String(t || '').slice(0, 5);
  const h = Number(s.split(':')[0]);
  if (!s || Number.isNaN(h)) return s;
  let h12 = h % 12;
  if (h12 === 0) h12 = 12;
  return `${h12} ${h < 12 ? 'ص' : 'م'}`;
}

function crossesMidnight(from, to) {
  const a = Number(String(from || '').slice(0, 2));
  const b = Number(String(to || '').slice(0, 2));
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  return b < a;
}

function setTimeLabel(btn, text) {
  const el = btn.querySelector('[data-time-label]');
  if (el) el.innerHTML = text;
}

// شيت إضافة صورة للمشكلة زي الأبلكيشن القديم
function openPhotoSheet(onCamera, onGallery) {
  const old = document.getElementById('photo-sheet');
  if (old) old.remove();
  const wrap = document.createElement('div');
  wrap.id = 'photo-sheet';
  wrap.className = 'photo-sheet';
  wrap.innerHTML = `
    <div class="photo-sheet-card">
      <div class="photo-sheet-head">
        <span class="photo-sheet-title">إضافة صورة للمشكلة</span>
        <button type="button" class="photo-sheet-x" id="photo-sheet-close" aria-label="إغلاق">✕</button>
      </div>
      <button type="button" class="photo-sheet-btn" id="photo-sheet-cam">
        <span class="photo-sheet-ico">${ICO('<path d="M4 8h3l1.5-2h7L17 8h3v11H4z"/><circle cx="12" cy="13" r="3.2"/>')}</span>
        <span>فتح الكاميرا</span>
      </button>
      <button type="button" class="photo-sheet-btn" id="photo-sheet-gal">
        <span class="photo-sheet-ico">${ICO('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.8"/><path d="m4 18 5-5 4 4 3-3 4 4"/>')}</span>
        <span>اختر من الصور</span>
      </button>
      <button type="button" class="photo-sheet-btn" id="photo-sheet-cancel">إلغاء</button>
    </div>`;
  document.body.appendChild(wrap);
  document.body.classList.add('sheet-open');
  const close = () => { wrap.remove(); document.body.classList.remove('sheet-open'); };
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  wrap.querySelector('#photo-sheet-close').addEventListener('click', close);
  wrap.querySelector('#photo-sheet-cancel').addEventListener('click', close);
  wrap.querySelector('#photo-sheet-cam').addEventListener('click', () => { close(); setTimeout(onCamera, 30); });
  wrap.querySelector('#photo-sheet-gal').addEventListener('click', () => { close(); setTimeout(onGallery, 30); });
}


// شيت اختيار الساعة زي القديم
function openHourSheet(title, hours, current, onPick) {
  const old = document.getElementById('time-sheet');
  if (old) old.remove();
  const wrap = document.createElement('div');
  wrap.id = 'time-sheet';
  wrap.className = 'time-sheet';
  wrap.innerHTML = `
    <div class="time-sheet-bar">
      <span class="time-sheet-title">${esc(title)}</span>
      <button type="button" class="time-sheet-cancel" id="time-sheet-cancel">إلغاء</button>
    </div>
    <div class="time-sheet-list">
      ${hours.map((h) => `
        <button type="button" class="time-opt${hourValue(h) === current ? ' is-on' : ''}" data-h="${h}">
          <span class="time-opt-text">${esc(title)} ${hourLabel(h).split(' ')[0]} <span class="time-opt-ico">${hourIcon(h)}</span></span>
          <span class="time-opt-radio"></span>
        </button>`).join('')}
    </div>`;
  document.body.appendChild(wrap);
  document.body.classList.add('sheet-open');
  const close = () => {
    wrap.remove();
    document.body.classList.remove('sheet-open');
  };
  wrap.querySelector('#time-sheet-cancel').addEventListener('click', close);
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  wrap.querySelectorAll('.time-opt').forEach((b) => {
    b.addEventListener('click', () => {
      onPick(Number(b.dataset.h));
      close();
    });
  });
  const on = wrap.querySelector('.time-opt.is-on');
  if (on) on.scrollIntoView({ block: 'center' });
}

// خريطة صغيرة جوه خانة اللوكيشن
function mapEmbedSrc(lat, lng) {
  const la = Number(lat) || 30.0444;   // القاهرة افتراضياً
  const ln = Number(lng) || 31.2357;
  const d = 0.008;
  const bbox = [ln - d * 1.8, la - d, ln + d * 1.8, la + d].map((v) => v.toFixed(5)).join('%2C');
  return `https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${la.toFixed(5)}%2C${ln.toFixed(5)}`;
}

function paintMapFrame(lat, lng) {
  const frame = document.getElementById('geo-map-frame');
  if (frame) frame.src = mapEmbedSrc(lat, lng);
}

function renderForm() {
  const serviceId = flow.service || flow.specialty;
  const fields = catalog.fields[serviceId] || [];
  const service = catalog.categories.find((c) => c.id === serviceId);
  const dishMode = isDishFlow();
  const satMode = isSatFlow();
  const installMode = isInstallFlow();
  // العنوان بيتكوّن من نفس الطريق: النوع + دش + التخصص
  const dishTitle = `${installMode ? 'تركيب' : 'صيانة'} دش ${satMode ? 'قمر صناعي' : 'شبكة هوائي'}`;
  const specName = (service && service.name) || '';
  $('#flow-title').textContent = dishMode
    ? dishTitle
    : `طلب ${installMode ? 'تركيب' : 'صيانة'} ${specName}`.trim();
  setFlowSub(dishMode ? '' : 'املا التفاصيل وفني هيسلم المهمة');

  const govOptions = catalog.governorates
    .map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('');

  dishPhotoFiles = [];
  const fieldsHtml = dishMode
    ? `<div class="card form-card">${dishFormHtml(satMode, installMode)}</div>`
    : buildFieldCards(fields, service);

  $('#flow-body').innerHTML = `
    <form id="flow-form" novalidate>
      ${fieldsHtml}

      <div class="card place-block">
        <p class="card-head-title">${ICO('<path d="M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11Z"/><circle cx="12" cy="10" r="2.6"/>')}<span>المكان</span></p>
        <div class="place-box">
        <div id="geo-idle" class="geo-row">
          <button id="btn-geo" class="pick-wide" type="button">
            <span class="pick-ico">${ICO('<path d="M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11Z"/><circle cx="12" cy="10" r="2.6"/>')}</span>
            <span class="pick-text">ابعت لوكيشن</span>
          </button>
        </div>

        <div id="geo-done" class="ok-row hidden">
          <span class="ok-ico">${ICO('<path d="M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11Z"/><circle cx="12" cy="10" r="2.6"/>')}</span>
          <span class="ok-text"><b>تم تحديد اللوكيشن ✓</b></span>
          <button type="button" class="ok-pill" id="geo-change">تحديث</button>
          <button type="button" class="mini-x" id="geo-clear">✕</button>
        </div>

        <p id="geo-coords" class="geo-coords hidden">تم تحديد موقعك بدقة <span id="geo-latlng"></span> <a href="#" id="geo-map">خريطة</a></p>
        <p id="geo-auto" class="geo-coords hidden"></p>

        <p class="block-title">المحافظة</p>
        <select id="order-gov"><option value="">اختار المحافظة</option>${govOptions}</select>

        <p class="block-title">الحي</p>
        <select id="order-area"><option value="">اختار المحافظة الأول</option></select>

        <p class="block-title">شارع / منطقة</p>
        <input id="order-address" type="text" placeholder="شارع الشرطة / كفر الباشا" required>

        <p class="block-title time-note-title">بيكون موجود في المكان</p>
        <div class="time-row">
          <button type="button" class="time-pick" id="order-from"><span data-time-label>من الساعة</span></button>
          <button type="button" class="time-pick" id="order-to"><span data-time-label>إلى الساعة</span></button>
        </div>
        </div>
      </div>

      <p id="order-error" class="error"></p>
      <button id="order-submit" class="btn btn-go" type="submit">إتمام الطلب</button>
    </form>`;

  // اسم العميل بيتكتب لوحده من البروفايل
  const nameInput = document.querySelector('#flow-form [data-field="customer_name"]');
  if (nameInput && !nameInput.value && profile && profile.full_name) {
    nameInput.value = profile.full_name;
  }

  wireFlowForm();
}

// يظهر/يخفي الكروت اللي بتعتمد على اختيار تاني
function applyChipDepends(groupKey, value) {
  document.querySelectorAll('#flow-form [data-needs]').forEach((card) => {
    const [on, when] = String(card.dataset.needs || '').split(':');
    if (on !== groupKey) return;
    const show = String(value || '') === String(when || '');
    card.classList.toggle('hidden', !show);
    if (!show) {
      // نلغي الاختيار اللي جواه لو اتخفي
      card.querySelectorAll('.chip.is-on').forEach((c) => c.classList.remove('is-on'));
      card.querySelectorAll('[data-dish-other]').forEach((i) => { i.value = ''; i.classList.add('hidden'); });
    }
  });
}

function wireFlowForm() {
  document.querySelectorAll('#flow-form [data-select]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const other = document.querySelector(`#flow-form [data-other-for="${sel.dataset.field}"]`);
      if (!other) return;
      other.classList.toggle('hidden', sel.value !== 'غير ذلك');
    });
  });

  document.querySelectorAll('#flow-form [data-chip-group]').forEach((group) => {
    group.addEventListener('click', (event) => {
      const btn = event.target.closest('.chip');
      if (!btn) return;
      group.querySelectorAll('.chip').forEach((c) => c.classList.toggle('is-on', c === btn));
      applyChipDepends(group.dataset.chipGroup, btn.dataset.chip);
      const other = document.querySelector(`#flow-form [data-dish-other="${group.dataset.chipGroup}"]`);
      if (other) {
        const isOther = btn.dataset.chip === 'غير ذلك';
        if (isOther) {
          // الخانة بتظهر تحت الشريحة نفسها مش تحت الشرائح كلها
          if (other.previousElementSibling !== btn) btn.insertAdjacentElement('afterend', other);
          other.classList.remove('hidden');
          other.focus({ preventScroll: true });
          other.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        } else {
          other.classList.add('hidden');
        }
      }
    });
  });

  document.querySelectorAll('#flow-form input[type="file"]').forEach((input) => {
    input.addEventListener('change', () => {
      const note = input.parentElement.querySelector('[data-photo-note]');
      const n = (input.files || []).length;
      if (note) note.textContent = n ? `${n} صورة مختارة` : 'مفيش صور مختارة';
    });
  });

  const fromBtn = $('#order-from');
  const toBtn = $('#order-to');
  if (fromBtn && toBtn) {
    fromBtn.dataset.value = fromBtn.dataset.value || hourValue(PICK_HOURS[0]);
    toBtn.dataset.value = toBtn.dataset.value || hourValue(PICK_HOURS[PICK_HOURS.length - 1]);
    setTimeLabel(fromBtn, `من الساعة ${hourLabel(PICK_HOURS[0])}`);
    setTimeLabel(toBtn, `إلى الساعة ${hourLabel(PICK_HOURS[PICK_HOURS.length - 1])}`);
    fromBtn.addEventListener('click', () => {
      openHourSheet('من الساعة', PICK_HOURS, fromBtn.dataset.value, (h) => {
        fromBtn.dataset.value = hourValue(h);
        setTimeLabel(fromBtn, `من الساعة ${hourLabel(h)}`);
        saveFormMemory({ from: hourValue(h) });
        const start = PICK_HOURS.indexOf(h);
        const keep = toBtn.dataset.value;
        const stillOk = keep && PICK_HOURS.indexOf(Number(keep.split(':')[0])) >= start;
        if (!stillOk) {
          toBtn.dataset.value = '';
          setTimeLabel(toBtn, 'إلى الساعة');
        }
      });
    });
    toBtn.addEventListener('click', () => {
      const start = PICK_HOURS.indexOf(Number(String(fromBtn.dataset.value || '').split(':')[0]));
      const list = start >= 0 ? PICK_HOURS.slice(start) : PICK_HOURS;
      openHourSheet('إلى الساعة', list, toBtn.dataset.value, (h) => {
        toBtn.dataset.value = hourValue(h);
        setTimeLabel(toBtn, `إلى الساعة ${hourLabel(h)}`);
        saveFormMemory({ to: hourValue(h) });
      });
    });
  }

  const gov = $('#order-gov');
  const area = $('#order-area');
  gov.addEventListener('change', () => {
    const list = sortAreasFor(gov.value, catalog.areas.filter((a) => String(a.governorate_id) === String(gov.value) && a.is_open !== false));
    area.innerHTML = list.length
      ? '<option value="">اختار الحي</option>' + list.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')
      : '<option value="">مفيش مناطق</option>';
  });

  // القاهرة اختيار جاهز، والعميل يقدر يغيرها
  if (!gov.value) {
    const cairo = catalog.governorates.find((g) => normAr(g.name).includes(normAr('القاهرة')));
    if (cairo) {
      gov.value = String(cairo.id);
      gov.dispatchEvent(new Event('change'));
    }
  }

  const geoNote = $('#geo-note');
  const geoIdle = $('#geo-idle');
  const geoDone = $('#geo-done');
  const geoCoords = $('#geo-coords');
  const geoLatLng = $('#geo-latlng');
  const geoMap = $('#geo-map');
  const geoBtn = $('#btn-geo');

  function paintGeo() {
    const has = !!draftCoords;
    if (geoIdle) geoIdle.classList.toggle('hidden', has);
    if (geoDone) geoDone.classList.toggle('hidden', !has);
    if (geoCoords) geoCoords.classList.toggle('hidden', !has);
    if (has && geoLatLng) {
      geoLatLng.textContent = `(${draftCoords.lat.toFixed(6)},${draftCoords.lng.toFixed(6)})`;
    }
    if (geoNote) geoNote.textContent = has ? '' : 'مفيش لوكيشن';
    if (has) paintMapFrame(draftCoords.lat, draftCoords.lng);
  }

  // ===== المحافظة بتتحدد أوتوماتيك من اللوكيشن =====
  function normGovName(text) {
    let x = normAr(text).toLowerCase();
    x = x.replace(/^محافظه/, '').replace(/محافظه$/, '');
    x = x.replace(/^governorateof/, '').replace(/^governorate/, '').replace(/governorate$/, '');
    return x;
  }
  function govMatch(cands) {
    const list = catalog.governorates || [];
    const names = cands.map(normGovName).filter((n) => n && n.length >= 3);
    for (let k = 0; k < names.length; k += 1) {
      const hit = list.find((g) => normGovName(g.name) === names[k]);
      if (hit) return hit;
    }
    for (let k = 0; k < names.length; k += 1) {
      const n = names[k];
      const hit = list.find((g) => {
        const gn = normGovName(g.name);
        return gn && gn.length >= 3 && (gn.indexOf(n) !== -1 || n.indexOf(gn) !== -1);
      });
      if (hit) return hit;
    }
    return null;
  }
  async function reverseNames(lat, lng) {
    // مفيش إرسال إحداثيات لخدمة خارجية غير لو GEO_AUTOFILL = true في config.js
    if (!GEO_AUTOFILL) return [];
    const out = [];
    try {
      const r = await fetch('https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=' + lat + '&longitude=' + lng + '&localityLanguage=ar', { cache: 'no-store' });
      if (r.ok) {
        const j = await r.json();
        out.push(j.principalSubdivision, j.city, j.locality, j.principalSubdivisionCode);
        const adm = (j.localityInfo && j.localityInfo.administrative) || [];
        adm.slice().sort((a, b) => (a.adminLevel || 0) - (b.adminLevel || 0)).forEach((a) => out.push(a.name));
      }
    } catch (e) { /* نتجاهل ونكمل */ }
    return out;
  }
  let govAutoBusy = false;
  async function autoFillGovernorate(lat, lng) {
    const note = $('#geo-auto');
    const say = (t) => { if (note) { note.textContent = t; note.classList.toggle('hidden', !t); } };
    if (!GEO_AUTOFILL) { say(''); return; }
    if (govAutoBusy) return;
    govAutoBusy = true;
    say('بندور على المحافظة...');
    try {
      const names = await reverseNames(lat, lng);
      const hit = govMatch(names);
      if (!hit) { say(''); return; }
      if (String(gov.value) !== String(hit.id)) {
        gov.value = String(hit.id);
        gov.dispatchEvent(new Event('change'));
      }
      say('المحافظة اتحددت أوتوماتيك: ' + hit.name);
      if (area && !area.value) {
        const wanted = names.map(normAr).filter((x) => x && x.length > 2);
        const opt = Array.prototype.slice.call(area.options).find((o) => o.value && wanted.indexOf(normAr(o.textContent)) !== -1);
        if (opt) {
          area.value = opt.value;
          saveFormMemory({ area: area.value });
        }
      }
      saveFormMemory({ gov: gov.value });
    } catch (e) {
      say('');
    } finally {
      govAutoBusy = false;
    }
  }

  function askLocation() {
    if (!navigator.geolocation) { if (geoNote) geoNote.textContent = 'المتصفح مش بيدعم اللوكيشن'; return; }
    if (geoNote) geoNote.textContent = 'بنجيب اللوكيشن...';
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        draftCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        saveFormMemory({ coords: draftCoords });
        paintGeo();
        autoFillGovernorate(draftCoords.lat, draftCoords.lng);
      },
      () => {
        if (geoNote) geoNote.textContent = 'معرفناش نجيب اللوكيشن';
        if (geoBtn) geoBtn.classList.remove('hidden');
      },
      { enableHighAccuracy: true, timeout: 12000 },
    );
  }

  if (geoBtn) {
    geoBtn.addEventListener('click', askLocation);
    geoBtn.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); askLocation(); }
    });
  }

  const geoChange = $('#geo-change');
  if (geoChange) geoChange.addEventListener('click', askLocation);
  const geoClear = $('#geo-clear');
  if (geoClear) geoClear.addEventListener('click', () => {
    draftCoords = null;
    saveFormMemory({ coords: null });
    paintGeo();
  });
  if (geoMap) geoMap.addEventListener('click', (event) => {
    event.preventDefault();
    if (!draftCoords) return;
    window.open(`https://www.google.com/maps?q=${draftCoords.lat},${draftCoords.lng}`, '_blank');
  });
  paintGeo();

  // ===== استرجاع بيانات الطلب اللي اتحفظت قبل كده =====
  const mem = readFormMemory();
  if (mem) {
    if (mem.coords) draftCoords = { lat: mem.coords.lat, lng: mem.coords.lng };
    paintGeo();
    const nmEl = document.querySelector('#flow-form [data-field="customer_name"]');
    if (nmEl && mem.name) nmEl.value = mem.name;
    const frEl = document.querySelector('#flow-form [data-field="frequency"]');
    if (frEl && mem.freq) frEl.value = mem.freq;
    if (mem.gov) {
      gov.value = String(mem.gov);
      gov.dispatchEvent(new Event('change'));
      if (mem.area) area.value = String(mem.area);
    }
    if (!mem.gov && draftCoords) autoFillGovernorate(draftCoords.lat, draftCoords.lng);
    const adEl = $('#order-address');
    if (adEl && mem.address) adEl.value = mem.address;
    if (mem.from) {
      fromBtn.dataset.value = mem.from;
      setTimeLabel(fromBtn, hourLabel(Number(String(mem.from).slice(0, 2))));
    }
    if (mem.to) {
      toBtn.dataset.value = mem.to;
      setTimeLabel(toBtn, hourLabel(Number(String(mem.to).slice(0, 2))));
    }
  }

  // v585/v586 — اللي الحساب نفسه حافظه بيكمّل أي خانة لسه فاضية (المحافظة/الحي/الشارع/اللوكيشن/التواجد)
  const applyAccountPlace = () => {
    if (!profile) return;
    const accGov = profile.governorate_id != null ? String(profile.governorate_id) : '';
    const accArea = profile.area_id != null ? String(profile.area_id) : '';
    const place = myPlace || {};
    const accAddr = String(place.address || '').trim();
    const memGov = mem && mem.gov ? String(mem.gov) : '';
    // المحافظة/الحي: ذاكرة الحساب على الجهاز الأول، ولو مفيش نستخدم اللي متحفظ على الحساب نفسه
    if (accGov && !memGov) {
      if (String(gov.value) !== String(accGov)) {
        gov.value = accGov;
        gov.dispatchEvent(new Event('change'));
      }
      if (accArea && !area.value) area.value = accArea;
    }
    const addrEl = $('#order-address');
    if (accAddr && addrEl && !addrEl.value) addrEl.value = accAddr;
    if (!draftCoords && place.lat != null && place.lng != null) {
      draftCoords = { lat: Number(place.lat), lng: Number(place.lng) };
      paintGeo();
    }
    // التواجد: القيم الافتراضية (8 و2) مش بتعتبر محفوظة، فالحساب بيكتب فوقها
    if (place.available_from && !(mem && mem.from)) {
      fromBtn.dataset.value = place.available_from;
      setTimeLabel(fromBtn, hourLabel(Number(String(place.available_from).slice(0, 2))));
    }
    if (place.available_to && !(mem && mem.to)) {
      toBtn.dataset.value = place.available_to;
      setTimeLabel(toBtn, hourLabel(Number(String(place.available_to).slice(0, 2))));
    }
  };
  applyAccountPlace();
  // بيانات المكان الخاصة بتيجي من الداتابيز بعد الرسم، فبنكمّلها أول ما توصل
  if (!myPlaceLoaded) {
    loadMyPlace().then(() => {
      const form = document.getElementById('flow-form');
      if (form && document.getElementById('order-address')) applyAccountPlace();
    }).catch(() => {});
  }

  // حفظ اللي بيكتبه عشان يفضل موجود
  const nmSave = document.querySelector('#flow-form [data-field="customer_name"]');
  if (nmSave) nmSave.addEventListener('input', () => saveFormMemory({ name: nmSave.value }));
  const adSave = $('#order-address');
  if (adSave) adSave.addEventListener('input', () => saveFormMemory({ address: adSave.value }));
  gov.addEventListener('change', () => saveFormMemory({ gov: gov.value, area: '' }));
  area.addEventListener('change', () => saveFormMemory({ area: area.value }));

  // التردد: أرقام بس
  const freqInput = document.querySelector('#flow-form [data-field="frequency"]');
  if (freqInput) {
    freqInput.setAttribute('inputmode', 'numeric');
    freqInput.addEventListener('input', () => {
      const clean = freqInput.value.replace(/[^0-9]/g, '');
      if (clean !== freqInput.value) freqInput.value = clean;
      saveFormMemory({ freq: freqInput.value });
    });
  }

  // صورة المشكلة: كاميرا أو من الصور، مع تغيير وإلغاء
  const photoPick = $('#dish-photo-pick');
  const photoDone = $('#dish-photo-done');
  const photoThumb = $('#dish-photo-thumb');
  const camInput = $('#dish-photo-cam');
  const galInput = $('#dish-photo-gal');

  function setPickVisible(btn, visible) {
    if (!btn) return;
    btn.classList.toggle('hidden', !visible);
    btn.style.display = visible ? '' : 'none';
  }

  function showPhoto(files) {
    dishPhotoFiles = Array.from(files || []).slice(0, MAX_PHOTOS);
    if (!dishPhotoFiles.length) {
      dishPhotoFiles = [];
      setPickVisible(photoPick, true);
      if (photoDone) photoDone.classList.add('hidden');
      return;
    }
    if (photoThumb) photoThumb.src = URL.createObjectURL(dishPhotoFiles[0]);
    setPickVisible(photoPick, false);
    if (photoDone) photoDone.classList.remove('hidden');
  }

  if (photoPick) {
    photoPick.addEventListener('click', () => {
      openPhotoSheet(() => camInput && camInput.click(), () => galInput && galInput.click());
    });
  }
  [camInput, galInput].forEach((input) => {
    if (input) input.addEventListener('change', () => showPhoto(input.files));
  });
  const photoClear = $('#dish-photo-clear');
  if (photoClear) photoClear.addEventListener('click', () => {
    if (camInput) camInput.value = '';
    if (galInput) galInput.value = '';
    showPhoto([]);
  });
  const photoChange = $('#dish-photo-change');
  if (photoChange) photoChange.addEventListener('click', () => {
    setPickVisible(photoPick, true);
    if (photoDone) photoDone.classList.add('hidden');
  });

  // صورة: نفس زر «ابعت صورة» في كل الأقسام
  document.querySelectorAll('#flow-form [data-photo-block]').forEach((block) => {
    const pick = block.querySelector('[data-photo-pick]');
    const done = block.querySelector('[data-photo-done]');
    const thumb = block.querySelector('[data-photo-thumb]');
    const input = block.querySelector('input[type="file"][data-field]');
    const cam = block.querySelector('[data-photo-cam]');
    const show = (files) => {
      const list = Array.from(files || []).slice(0, MAX_PHOTOS);
      if (!list.length) {
        setPickVisible(pick, true);
        if (done) done.classList.add('hidden');
        return;
      }
      if (thumb) thumb.src = URL.createObjectURL(list[0]);
      setPickVisible(pick, false);
      if (done) done.classList.remove('hidden');
    };
    if (pick) pick.addEventListener('click', () => {
      openPhotoSheet(() => cam && cam.click(), () => input && input.click());
    });
    if (cam) cam.addEventListener('change', () => {
      if (input && cam.files && cam.files.length) {
        try {
          const dt = new DataTransfer();
          Array.from(cam.files).slice(0, MAX_PHOTOS).forEach((f) => dt.items.add(f));
          input.files = dt.files;
        } catch (e) { /* بعض المتصفحات بتمنع التغيير */ }
        show(cam.files);
      }
    });
    if (input) input.addEventListener('change', () => show(input.files));
    const change = block.querySelector('[data-photo-change]');
    if (change) change.addEventListener('click', () => {
      setPickVisible(pick, true);
      if (done) done.classList.add('hidden');
    });
    const clear = block.querySelector('[data-photo-clear]');
    if (clear) clear.addEventListener('click', () => {
      if (input) input.value = '';
      if (cam) cam.value = '';
      show([]);
    });
  });

  guardForm($('#flow-form'), submitOrder);
}

function collectAnswers() {
  const serviceId = flow.service || flow.specialty;
  const fields = catalog.fields[serviceId] || [];
  const answers = {};
  let firstError = '';
  let photos = [];

  for (const f of fields) {
    // الخانات اللي بقت شرائح
    if (f.field_type === 'select' && !isDishFlow()) {
      const on = document.querySelector(`#flow-form [data-chip-group="${f.field_key}"] .chip.is-on`);
      if (!on) {
        if (f.is_required) firstError = firstError || `اختار ${fieldTitle(f)}.`;
        continue;
      }
      let val = on.dataset.chip;
      if (val === 'غير ذلك') {
        const other = document.querySelector(`#flow-form [data-dish-other="${f.field_key}"]`);
        const typed = other ? String(other.value || '').trim() : '';
        if (!typed) { firstError = firstError || `اكتب ${fieldTitle(f)}.`; continue; }
        val = typed;
      }
      answers[f.field_key] = val;
      continue;
    }
    const el = document.querySelector(`#flow-form [data-field="${f.field_key}"]`);
    if (!el) continue;
    if (f.field_type === 'photo') {
      photos = Array.from(el.files || []);
      continue;
    }
    let value = String(el.value || '').trim();
    if (f.field_type === 'select' && value === 'غير ذلك') {
      const other = document.querySelector(`#flow-form [data-other-for="${f.field_key}"]`);
      value = String((other && other.value) || '').trim();
    }
    if (f.is_required && !value) firstError = firstError || `اكتب ${f.label}.`;
    if (value) answers[f.field_key] = value;
  }

  // خانات الشرائح اللي ضفناها من الكود
  const ovScope = FIELD_OVERRIDES[serviceId] || {};
  Object.keys(ovScope).forEach((key) => {
    if (fields.some((f) => f.field_key === key)) return;
    const on = document.querySelector(`#flow-form [data-chip-group="${key}"] .chip.is-on`);
    if (!on) return;
    const other = document.querySelector(`#flow-form [data-dish-other="${key}"]`);
    const typed = other ? String(other.value || '').trim() : '';
    if (on.dataset.chip === 'غير ذلك') { if (typed) answers[key] = typed; }
    else answers[key] = on.dataset.chip;
  });

  if (isDishFlow()) {
    ['network_name', 'problem'].forEach((key) => {
      const on = document.querySelector(`#flow-form [data-chip-group="${key}"] .chip.is-on`);
      if (!on) return;
      const other = document.querySelector(`#flow-form [data-dish-other="${key}"]`);
      const typed = other ? String(other.value || '').trim() : '';
      answers[key] = on.dataset.chip === 'غير ذلك' ? (typed || 'غير ذلك') : on.dataset.chip;
      if (on.dataset.chip === 'غير ذلك' && !typed) {
        firstError = firstError || (key === 'network_name' ? 'اكتب اسم الشبكة.' : 'اكتب المشكلة.');
      }
    });
    const freqEl = document.querySelector('#flow-form [data-field="frequency"]');
    if (freqEl && freqEl.value.trim()) answers.frequency = freqEl.value.trim();
    const detEl = document.querySelector('#flow-form [data-field="details"]');
    if (detEl && detEl.value.trim()) answers.details = detEl.value.trim();
    const matEl = document.querySelector('#flow-form [data-field="materials"]');
    if (matEl && matEl.value.trim()) answers.materials = matEl.value.trim();
    photos = dishPhotoFiles.slice(0, MAX_PHOTOS);
    if (!isSatFlow() && !answers.network_name) firstError = firstError || 'اختار اسم الشبكة.';
    if (!isInstallFlow() && !answers.problem) firstError = firstError || 'اختار المشكلة.';
  }

  return { answers, photos, firstError };
}

// v627 — ضغط صورة المشكلة على الجهاز قبل الرفع:
// أطول ضلع 1600 بكسل، JPEG بجودة 0.78. لو الناتج مش أصغر من الأصل، بنرفع الأصل زي ما هو.
const PHOTO_MAX_EDGE = 1600;
const PHOTO_JPEG_QUALITY = 0.78;

function loadImageForCompress(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image_load_failed')); };
    img.src = url;
  });
}

function canvasJpegBlob(canvas) {
  return new Promise((resolve) => {
    try {
      if (canvas.toBlob) canvas.toBlob((blob) => resolve(blob || null), 'image/jpeg', PHOTO_JPEG_QUALITY);
      else resolve(null);
    } catch (e) { resolve(null); }
  });
}

async function compressOrderPhoto(file) {
  try {
    if (!file || !/^image\//i.test(String(file.type || ''))) return file;
    const img = await loadImageForCompress(file);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return file;
    const scale = Math.min(1, PHOTO_MAX_EDGE / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, tw, th);
    ctx.drawImage(img, 0, 0, tw, th);
    const blob = await canvasJpegBlob(canvas);
    if (!blob || blob.size >= file.size) return file;
    const base = String(file.name || 'photo').replace(/\.[^.]+$/, '') || 'photo';
    try {
      return new File([blob], `${base}.jpg`, { type: 'image/jpeg', lastModified: Date.now() });
    } catch (e) { return file; }
  } catch (e) { return file; }
}

// v628 — طابور المزامنة: أي أمر بيتم على الجهاز فورًا، وبيترفع لوحده لما النت يرجع.
// البيانات في localStorage، وصور الطلب (المضغوطة) في IndexedDB.
const SYNC_QUEUE_KEY = 'fixit-sync-queue';
let syncQueue = readSyncQueue();
let syncBusy = false;

function readSyncQueue() {
  try {
    const raw = window.localStorage.getItem(SYNC_QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) { return []; }
}
function writeSyncQueue() {
  try { window.localStorage.setItem(SYNC_QUEUE_KEY, JSON.stringify(syncQueue)); } catch (e) { /* ignore */ }
}
function newSyncId() {
  try { return 'q' + crypto.randomUUID(); } catch (e) { return 'q' + Date.now() + Math.random().toString(16).slice(2); }
}
function isOfflineError(error) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  const msg = String((error && (error.message || error.details || error.error_description)) || '');
  return /failed to fetch|networkerror|network error|load failed|fetch|offline|timeout|timed out/i.test(msg);
}

function syncDb() {
  return new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open('fixit-sync', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    } catch (e) { reject(e); }
  });
}
async function syncPutBlobs(id, blobs) {
  try {
    const db = await syncDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('blobs', 'readwrite');
      tx.objectStore('blobs').put(blobs || [], id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) { /* ignore */ }
}
async function syncGetBlobs(id) {
  try {
    const db = await syncDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('blobs', 'readonly');
      const req = tx.objectStore('blobs').get(id);
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  } catch (e) { return []; }
}
async function syncDelBlobs(id) {
  try {
    const db = await syncDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('blobs', 'readwrite');
      tx.objectStore('blobs').delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) { /* ignore */ }
}

function enqueueSyncItem(kind, payload, blobs, extra) {
  const item = Object.assign({
    id: newSyncId(),
    kind,
    payload,
    status: 'pending',
    createdAt: new Date().toISOString(),
    photoCount: (blobs || []).length,
    error: '',
  }, extra || {});
  syncQueue.push(item);
  writeSyncQueue();
  if (blobs && blobs.length) syncPutBlobs(item.id, blobs);
  return item;
}

// ---------- عرض الطلبات اللي لسه ما اترفعتش ----------
function queuedOrderRecord(item) {
  const p = item.payload || {};
  return {
    id: item.id,
    _queued: true,
    _queuedMsg: item.status === 'failed'
      ? (item.error || 'السيرفر رفض الطلب')
      : ((typeof navigator !== 'undefined' && navigator.onLine === false) ? 'بإنتظار توصيل الانترنت' : 'جاري إنشاء الطلب'),
    order_no: null,
    status: 'open',
    category: p.category,
    service_root: p.service_root,
    service_name: p.service_name,
    description: p.description,
    address: p.address,
    answers: p.answers || {},
    customer_name: p.customer_name,
    customer_id: p.customer_id,
    created_at: item.createdAt,
    updated_at: item.createdAt,
    order_photos: [],
    order_events: [],
  };
}

function paintQueuedOrders() {
  const queued = syncQueue.filter((item) => item.kind === 'order');
  if (!queued.length) return;
  const ids = new Set(queued.map((item) => String(item.id)));
  customerOrders = customerOrders.filter((o) => !(o._queued && !ids.has(String(o.id))));
  queued.forEach((item) => {
    const rec = queuedOrderRecord(item);
    const at = customerOrders.findIndex((o) => String(o.id) === String(item.id));
    if (at >= 0) customerOrders[at] = Object.assign({}, customerOrders[at], rec);
    else customerOrders.unshift(rec);
  });
  if (profile && currentMode() === 'customer') paintCustomerOrders(customerOrders);
}

// ---------- المزامنة ----------
async function flushOrderItem(item) {
  const payload = item.payload || {};
  let orderId = item.orderId || '';
  if (item.status === 'sent' && orderId) {
    // اتكتب على السيرفر قبل كده: بنتأكد إنه موجود بدل ما نكتبه تاني
    const check = await supabase.from('orders').select('id').eq('id', orderId).limit(1);
    if (check.error && isOfflineError(check.error)) return false;
    if (!check.error && (!check.data || !check.data.length)) { orderId = ''; item.orderId = ''; item.status = 'pending'; }
  }
  if (!orderId) {
    const { data, error } = await supabase.from('orders').insert(payload).select('id').single();
    if (error) {
      if (isOfflineError(error)) return false;
      item.status = 'failed';
      item.error = mapError(error);
      writeSyncQueue();
      paintQueuedOrders();
      return true;
    }
    orderId = data && data.id;
    item.orderId = orderId;
    item.status = 'sent';
    writeSyncQueue();
  }
  const blobs = await syncGetBlobs(item.id);
  let failed = 0;
  for (const blob of blobs) {
    const ext = 'jpg';
    const path = `${orderId}/${crypto.randomUUID()}.${ext}`;
    const { error: upErr } = await supabase.storage.from(PHOTO_BUCKET)
      .upload(path, blob, { contentType: blob.type || 'image/jpeg', upsert: false });
    if (upErr) { failed += 1; continue; }
    const { error: rowErr } = await supabase.from('order_photos').insert({ order_id: orderId, path });
    if (rowErr) failed += 1;
  }
  if (failed) { item.error = 'في صورة معرفتش تترفع'; writeSyncQueue(); }
  syncQueue = syncQueue.filter((it) => it.id !== item.id);
  writeSyncQueue();
  syncDelBlobs(item.id);
  return true;
}

async function flushOfferItem(item) {
  const payload = item.payload || {};
  const { error } = await supabase.from('order_offers').upsert(payload, { onConflict: 'order_id,technician_id' });
  if (error) {
    if (isOfflineError(error)) return false;
    item.status = 'failed';
    item.error = mapError(error);
    writeSyncQueue();
    return true;
  }
  syncQueue = syncQueue.filter((it) => it.id !== item.id);
  writeSyncQueue();
  return true;
}

async function flushSyncQueue() {
  if (syncBusy) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (!syncQueue.length) return;
  syncBusy = true;
  try {
    for (const item of [...syncQueue]) {
      let ok = true;
      if (item.kind === 'order' || item.kind === 'photos') ok = await flushOrderItem(item);
      else if (item.kind === 'offer') ok = await flushOfferItem(item);
      else { syncQueue = syncQueue.filter((it) => it.id !== item.id); writeSyncQueue(); }
      if (!ok) break;
    }
  } catch (e) { /* نحاول تاني بعدين */ }
  finally {
    syncBusy = false;
    paintQueuedOrders();
    if (profile && currentMode() === 'customer') loadCustomerOrders().catch(() => {});
  }
}

window.addEventListener('online', () => { flushSyncQueue(); });
// v637 — أي عملية بتفشل بسبب النت بتطلّع رسالة فوق، ومفيش شاشة بتفضل واقفة على «بيتحمّل»
window.addEventListener('unhandledrejection', (event) => {
  const reason = event && event.reason;
  if (!reason) return;
  if (isOfflineError(reason)) toast('النت قطع — العملية هتتم لما يرجع.', 'error');
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) flushSyncQueue(); });
setInterval(() => { flushSyncQueue(); }, 20000);

async function submitOrder(event) {
  lockLastTap();
  event.preventDefault();
  const errorBox = $('#order-error');
  const submit = $('#order-submit');
  setErr(errorBox, '');

  const { answers, photos, firstError } = collectAnswers();
  if (firstError) { setErr(errorBox, firstError); return; }

  const govId = $('#order-gov').value;
  const areaId = $('#order-area').value;
  const addressText = $('#order-address').value.trim();
  if (!govId || !areaId) { setErr(errorBox, 'اختار المحافظة والحي.'); return; }
  if (addressText.length < 5) { setErr(errorBox, 'اكتب العنوان بالتفاصيل.'); return; }
  if (photos.length > MAX_PHOTOS) { setErr(errorBox, `أقصى عدد صور ${MAX_PHOTOS}.`); return; }
  const tooBig = photos.find((f) => f.size > MAX_PHOTO_BYTES);
  if (tooBig) { setErr(errorBox, 'الصورة أكبر من 5 ميجا. صغّرها وجرب تاني.'); return; }

  const govName = (catalog.governorates.find((g) => String(g.id) === String(govId)) || {}).name || '';
  const areaName = (catalog.areas.find((a) => String(a.id) === String(areaId)) || {}).name || '';
  const service = catalog.categories.find((c) => c.id === (flow.service || flow.specialty)) || {};
  const specialtyId = flow.specialty;
  const specialtySlug = String(specialtyId || '').split('/').pop();

  const fieldLabels = {};
  (catalog.fields[flow.service || flow.specialty] || []).forEach((f) => {
    fieldLabels[f.field_key] = f.label;
  });
  const summary = Object.entries(answers)
    .map(([k, v]) => `${fieldLabels[k] || FIELD_LABELS[k] || k}: ${v}`).join(' | ');
  const description = `${service.name || 'طلب'} — ${summary}`.slice(0, 1900);
  const address = `${govName} - ${areaName} - ${addressText}`.slice(0, 290);

  if (await isPhoneBanned(profile.phone)) {
    setErr(errorBox, 'الرقم ده محظور. كلم الإدارة.');
    return;
  }

  submit.disabled = true;
  submit.textContent = 'بيبعت...';

  const orderPayload = ({
      customer_id: profile.id,
      // v519 — الحالة بتتكتب صريحة «open»، مش معتمدة على default العمود في الداتابيز،
      // عشان الطلب يظهر للفني فورًا من غير حذف وإعادة إنشاء.
      status: 'open',
      category: specialtySlug,
      description,
      address,
      service_id: flow.service || flow.specialty,
      service_root: flow.root,
      service_name: service.name || null,
      answers,
      governorate_id: Number(govId),
      area_id: Number(areaId),
      lat: draftCoords ? draftCoords.lat : null,
      lng: draftCoords ? draftCoords.lng : null,
      time_from: ($('#order-from').dataset.value || null),
      time_to: ($('#order-to').dataset.value || null),
      customer_name: answers.customer_name || null,
  });

  // v627 — بنضغط الصور على الجهاز الأول (وبعدها ترفع أو تتحفظ في الطابور)
  const photoFiles = [];
  for (const originalPhoto of photos) {
    photoFiles.push(await compressOrderPhoto(originalPhoto));
  }

  // v637 — الفورم بيقفل في نفس اللحظة: الطلب بيدخل طابور الرفع، والكارت بيظهر فورًا،
  // والرفع (والصور) بيمشي في الخلفية. نفس المسار شغال مع النت ومن غيره.
  const item = enqueueSyncItem('order', orderPayload, photoFiles);
  customerOrders.unshift(queuedOrderRecord(item));
  paintCustomerOrders(customerOrders);
  savePlaceToAccount({ govId, areaId, addressText }).catch(() => {});
  submit.disabled = false;
  submit.textContent = 'اتمام الطلب';
  exitFlow();
  toast((typeof navigator !== 'undefined' && navigator.onLine === false)
    ? 'الطلب اتسجل على الجهاز وهيترفع لما النت يرجع.'
    : 'تم انشاء الطلب وبإنتظار الفني');
  flushSyncQueue().catch(() => {});
  return;

}


// ---------------------------------------------------------------
//  الشاشة: فني
// ---------------------------------------------------------------
const FIELD_LABELS = {
  customer_name: 'اسم العميل',
  network_name: 'اسم الشبكة',
  problem: 'المشكلة',
  frequency: 'التردد',
  details: 'تفاصيل اضافية',
  materials: 'محتاج بضاعة',
  size: 'الحجم',
  brand: 'الماركة',
  mount: 'التركيب على',
  bracket: 'الحامل',
  cameras_count: 'عدد الكاميرات',
};

function answersHtml(order) {
  const a = order.answers || {};
  const rows = Object.entries(a).filter(([k, v]) => v && k !== 'photo');
  if (!rows.length) return '';
  return `<ul class="meta">${rows.map(([k, v]) => (
    `<li><b>${esc(FIELD_LABELS[k] || k)}:</b> ${esc(String(v))}</li>`
  )).join('')}</ul>`;
}

function timeHtml(order) {
  if (!order.time_from && !order.time_to) return '';
  const tail = ''; // v422 — اتشال «(اليوم اللي بعده)» من صف الوقت
  return `<li><b>الوقت:</b> من ${esc(timeText(order.time_from))} إلى ${esc(timeText(order.time_to))}${tail}</li>`;
}

function mapHtml(order) {
  if (!order.lat || !order.lng) return '';
  const url = `https://maps.google.com/?q=${order.lat},${order.lng}`;
  return `<li><b>اللوكيشن:</b> <a href="${esc(url)}" target="_blank" rel="noopener">افتح على الخريطة</a></li>`;
}

function orderTitle(order) {
  const spec = order.service_name || categoryLabel(order.category);
  if (!spec) return '';
  // العنوان من طريق الدخول: النوع (تركيب/صيانة) + التخصص
  const root = order.service_root
    ? catalog.categories.find((c) => String(c.id) === String(order.service_root))
    : null;
  const rootName = root ? String(root.name || '').trim() : '';
  if (!rootName) return spec;
  if (normAr(spec).startsWith(normAr(rootName))) return spec;
  return `${rootName} ${spec}`;
}

// v292: الفني مش بيقبل الطلب — بيبعت عرض، والعميل هو اللي يختار
let techOffers = {};

function fmtPrice(v) {
  const n = Number(v || 0);
  return n % 1 === 0 ? String(n) : n.toFixed(2);
}

// مفيش اختيار افتراضي: الفني لازم يختار يوم، والمكتوب هو اللي بيتحفظ.
// لما يعدّل عرض قديم، يوم العرض نفسه هو اللي بيتعلّم عليه.
function visitShortLabel(day) {
  const n = Number(day);
  return n === 1 ? 'بكرة' : (n === 2 ? 'بعد بكره' : 'انهارده');
}

function visitChoiceDefault(mine) {
  const iso = String((mine && mine.visit_date) || '').slice(0, 10);
  if (!iso) return '0';
  if (iso === isoDay(dayAt(0))) return '0';
  if (iso === isoDay(dayAt(1))) return '1';
  if (iso === isoDay(dayAt(2))) return '2';
  return '0';
}

function offerFormHtml(order, mine) {
  const id = esc(order.id);
  return `
    <div class="offer-form hidden" data-offer-form="${id}">
      <div class="offer-row">
      <div class="field offer-field-visit"><span class="field-label">هجيلك</span>
        <div class="visit-select-wrap" data-visit-choice data-visit-day="${visitChoiceDefault(mine)}">
          <div class="visit-select">
            <input class="visit-input" type="text" data-visit-input value="${esc(visitChoiceLabel(visitChoiceDefault(mine)))}" spellcheck="false" autocorrect="off" autocapitalize="off" autocomplete="off" aria-label="هجيلك">
            <button class="visit-arrow" type="button" data-visit-open aria-haspopup="listbox" aria-expanded="false" aria-label="اختار اليوم">
              <span class="visit-caret" aria-hidden="true"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></span>
            </button>
          </div>
          <div class="visit-menu" data-visit-menu role="listbox" aria-label="هجيلك">
            <button class="visit-opt${visitChoiceDefault(mine) === '0' ? ' is-on' : ''}" data-visit-day="0" type="button" role="option">${esc(visitChoiceLabel(0))}</button>
            <button class="visit-opt${visitChoiceDefault(mine) === '1' ? ' is-on' : ''}" data-visit-day="1" type="button" role="option">${esc(visitChoiceLabel(1))}</button>
            <button class="visit-opt${visitChoiceDefault(mine) === '2' ? ' is-on' : ''}" data-visit-day="2" type="button" role="option">${esc(visitChoiceLabel(2))}</button>
          </div>
        </div>
      </div>
      <label class="field offer-field-price"><span class="field-label">السعر (جنيه)</span>
        <input type="number" inputmode="decimal" min="0" step="1" data-offer-price spellcheck="false" autocorrect="off" autocapitalize="off" autocomplete="off" value="${mine ? esc(String(mine.price)) : ''}" placeholder="150">
      </label>
      </div>
      <label class="field"><span class="field-label">السعر شامل</span>
        <textarea rows="2" data-offer-note maxlength="200" spellcheck="false" autocorrect="off" autocapitalize="off" autocomplete="off">${mine && mine.note ? esc(mine.note) : 'السعر شامل المصنعيه فقط'}</textarea>
      </label>
      <p class="error" data-offer-error></p>
      <div class="card-actions">
        <button class="btn btn-primary btn-sm" data-offer-save="${id}" type="button">${mine ? 'حفظ العرض' : 'ابعت العرض'}</button>
        <button class="btn btn-quiet btn-sm" data-offer-close="${id}" type="button">إلغاء</button>
      </div>
    </div>`;
}

// v527 — كارت عرض الفني بقى بنفس شكل كارت العرض عند العميل بالحرف (oc-*) بكلماته هو
function techOfferCardHtml(order, mine) {
  if (!mine) return '';
  const rejected = mine.status === 'rejected';
  const state = mine.pendingSync
    ? 'العرض اتبعت'
    : (mine.status === 'chosen'
      ? 'العميل اختارك'
      : (rejected
        ? 'العميل رفض عرضك'
        : (mine.status === 'withdrawn' ? 'عرضك مسحوب' : 'مستني العميل يختار')));
  const canEdit = (mine.status === 'pending' || rejected) && !mine.pendingSync;
  // v528 — مكان صورة الفني واسمه بقى صورة العميل واسمه (من غير رقم تليفون)
  // v572 — الصورة والاسم بيفتحوا صفحة العميل بالضغط، زي المربع اللي قبل إرسال العرض
  const cust = customerDisplay(order);
  const custId = order.customer_id ? String(order.customer_id) : '';
  // v595 — محافظة وحي العميل تحت الاسم، بنفس شكل كارت «ابعت عرض»
  const placeText = orderPlaceText(order);
  const custFace = `${avatarCoinHtml(cust.avatarPath, '', cust.name, CUSTOMER_PERSON_ICON)}
          <span class="oc-who"><span class="oc-name">${esc(cust.name)}</span>${placeText ? `<span class="tech-offer-place">${esc(placeText)}</span>` : ''}</span>`;
  const whoBlock = custId
    ? `<button class="oc-who-btn" type="button" data-cust-profile="${esc(custId)}">${custFace}</button>`
    : `<span class="oc-who-btn is-static">${custFace}</span>`;
  return `<div class="step-offer${rejected ? ' is-rejected' : ''}">
      <div class="oc-head">
        ${whoBlock}
        <span class="oc-price">${esc(fmtPrice(mine.price))} ج.م</span>
      </div>
      <p class="oc-state">${esc(state)}</p>
      ${mine.note ? `<p class="oc-note">${esc(String(mine.note))}</p>` : ''}
      ${mine.visit_date ? `<div class="oc-visit">${OFFER_CALENDAR_ICON}<span>هجيك ${esc(visitLabel(mine.visit_date) || fmtDate(mine.visit_date))}</span></div>` : ''}
      ${canEdit ? `<div class="oc-actions">
        <button class="btn btn-primary oc-accept" data-offer-edit="${esc(order.id)}" type="button">${rejected ? 'عدّل السعر وابعت تاني' : 'تعديل العرض'}</button>
        ${rejected ? '' : `<button class="btn btn-quiet oc-reject" data-offer-withdraw="${esc(order.id)}" type="button">سحب العرض</button>`}
      </div>` : ''}
    </div>`;
}

function offerMineHtml(order, mine) {
  if (!mine) return '';
  const rejected = mine.status === 'rejected';
  const state = mine.pendingSync
    ? 'العرض اتبعت'
    : (mine.status === 'chosen'
      ? 'العميل اختارك'
      : (rejected
        ? 'العميل رفض عرضك'
        : (mine.status === 'withdrawn' ? 'عرضك مسحوب' : 'مستني العميل يختار')));
  return `
    <div class="offer-mine${rejected ? ' is-rejected' : ''}">
      <div class="offer-mine-top">
        <span>عرضك: <b>${esc(fmtPrice(mine.price))} جنيه</b>${visitLabel(mine.visit_date) ? ` — ${esc(visitLabel(mine.visit_date))}` : ''}</span>
        <span class="offer-state">${state}</span>
      </div>
      ${(mine.status === 'pending' || rejected) && !mine.pendingSync ? `<div class="card-actions">
        <button class="btn ${rejected ? 'btn-primary' : 'btn-quiet'} btn-sm" data-offer-edit="${esc(order.id)}" type="button">${rejected ? 'عدّل السعر وابعت تاني' : 'تعديل العرض'}</button>
        ${rejected ? '' : `<button class="btn btn-ghost btn-sm" data-offer-withdraw="${esc(order.id)}" type="button">سحب العرض</button>`}
      </div>` : ''}
    </div>`;
}

// v418 — في كارت الطلب (القوايم بره) بنعرض المحافظة والمنطقة بس.
// العنوان بيتخزن «محافظة - منطقة - شارع» (شوف مكان الطلب)، فبناخد أول جزئين
// ونسيب الشارع لصفحة تفاصيل الطلب.
function addressCardText(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const parts = text.split(' - ').map((part) => part.trim()).filter(Boolean);
  if (parts.length <= 2) return parts.join(' - ');
  return parts.slice(0, 2).join(' - ');
}

// v420 — في تفاصيل الطلب خانتين منفصلتين: «العنوان» فيها المحافظة والمنطقة،
// و«تفاصيل العنوان» فيها الشارع والعمارة وأي حاجة زيادة.
// لو العنوان مش متقسم بفواصل « - » بنعرضه زي ما هو في «العنوان» من غير اختراع محافظة ولا منطقة.
function addressParts(raw) {
  const text = String(raw || '').trim();
  const parts = text.split(' - ').map((part) => part.trim()).filter(Boolean);
  if (parts.length <= 2) return { head: parts.join(' - '), rest: '' };
  return { head: parts.slice(0, 2).join(' - '), rest: parts.slice(2).join(' - ') };
}

// صفوف جاهزة للخانات اللي بتتبني من مصفوفة [عنوان الخانة، القيمة]
function addressRows(raw) {
  const { head, rest } = addressParts(raw);
  const rows = [];
  if (head) rows.push(['العنوان', esc(head)]);
  if (rest) rows.push(['تفاصيل العنوان', esc(rest)]);
  return rows;
}

// كارت الطلب للفني: الاسم ورقم الطلب، وباقي البيانات و«ابعت عرض» جوه صفحة التفاصيل.
// الكارت كله بيتضغط ومفيش زرار «تفاصيل»: الاسم والعنوان يمين، رقم الطلب والتخصص شمال.
// ---------------------------------------------------------------
//  v469 — تقييم العميل كعميل في كارت الطلب عند الفني:
//  النجوم وعدد التقييمات من دالة get_customer_rating (متوسط وعدد بس، مفيش ملاحظات).
// ---------------------------------------------------------------
let customerRatingsCache = {};
const customerRatingsAsked = new Set();

function custRateChipHtml(customerId) {
  if (!customerId) return '';
  return `<div class="cust-rate-chip" data-cust-rate="${esc(String(customerId))}"></div>`;
}

async function loadCustomerRatings(ids) {
  const todo = [...new Set((ids || []).filter(Boolean))].filter((id) => !customerRatingsAsked.has(id));
  if (!todo.length) { paintCustomerRatings(); return; }
  todo.forEach((id) => customerRatingsAsked.add(id));
  await Promise.all(todo.map(async (id) => {
    try {
      const { data, error } = await supabase.rpc('get_customer_rating', { p_customer_id: id });
      if (error) { customerRatingsCache[id] = { missing: true }; return; }
      const row = Array.isArray(data) ? data[0] : data;
      const count = Number(row && (row.ratings_count !== undefined ? row.ratings_count : row.count)) || 0;
      const avg = Number(row && (row.avg_stars !== undefined ? row.avg_stars : row.avg)) || 0;
      customerRatingsCache[id] = { avg, count };
    } catch (e) {
      customerRatingsCache[id] = { missing: true };
    }
  }));
  paintCustomerRatings();
}

function paintCustomerRatings() {
  document.querySelectorAll('[data-cust-rate]').forEach((el) => {
    const info = customerRatingsCache[el.dataset.custRate];
    if (!info) return;
    if (info.missing) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    el.classList.remove('hidden');
    if (!info.count) {
      el.innerHTML = '<span class="cust-rate-new">عميل جديد، لسه متقيّمش</span>';
      return;
    }
    el.innerHTML = `${mineStarsHtml(Math.round(info.avg))}<span class="cust-rate-count">(${esc(String(info.count))})</span>`;
  });
}

// v501 — كارت الطلب عند الفني بقى بنفس شكل كارت «طلباتي» عند العميل بالظبط:
// اسم الخدمة يمين، رقم الطلب على الشمال، وشريط الحالة 4 خطوات تحته، بس بمسميات الفني.
const TECH_STEP_LABELS = ['طلب جديد', 'ابعت عرض', 'جاري التنفيذ', 'تم الإصلاح'];

// نفس منطق العميل: تم الإصلاح ← 3، جاري التنفيذ ← 2، ابعت عرض ← 1، غير كده رقم الطلب ← 0
function techOrderStep(order, hasMyOffer) {
  const s = String((order && order.status) || '');
  if (s === 'done') return 3;
  if (s === 'accepted' || s === 'in_progress') return 2;
  if (hasMyOffer) return 1;
  return 0;
}

function techStepsHtml(order, hasMyOffer, activeStep) {
  const now = techOrderStep(order, hasMyOffer);
  // v523 — في شاشة التفاصيل الشريط بيفضل فوق والنقطة النشطة هي المضوّية (زي شاشة العميل)
  const inPanel = Number.isInteger(activeStep);
  return `<div class="steps${inPanel ? ' is-tap' : ''}">${TECH_STEP_LABELS.map((label, i) => {
    const state = i < now ? 'is-done' : (i === now ? 'is-now' : '');
    const cls = [state, inPanel && i === activeStep ? 'is-open' : ''].filter(Boolean).join(' ');
    const inner = i <= now ? '✓' : String(i + 1);
    const tag = inPanel ? 'button' : 'div';
    const attrs = inPanel
      ? ` type="button" data-tech-panel-step="${i}" aria-label="${esc(label)}" aria-expanded="${i === activeStep}"`
      : ` data-tech-step="${i}" role="button" tabindex="0" aria-label="${esc(label)}"`;
    return `<${tag} class="step ${cls}"${attrs}><span class="step-dot">${inner}</span><span class="step-label">${label}</span></${tag}>`;
  }).join('')}</div>`;
}

// نفس كارت «طلباتي» بالحرف (order-head-card + order-row + steps)، فالشكل والألوان هم هم في اللايت والدارك.
function techStatusCard(order, orderNo, attr, hasMyOffer, hideCustomerPhoto) {
  const noLabel = orderNo ? `رقم الطلب (${esc(String(orderNo))})` : 'رقم الطلب';
  const cancelled = String(order.status) === 'cancelled';
  return `
  <article class="card order-head-card order-row" ${attr}="${esc(order.id)}" role="button" tabindex="0" aria-label="تفاصيل الطلب: ${esc(orderTitle(order))}">
    <div class="order-head-top">
      <strong class="order-row-title">${esc(orderTitle(order))}</strong>
      <span class="order-row-no">${noLabel}</span>
    </div>
    ${hideCustomerPhoto ? '' : `<div class="order-head-who">${customerWhoHtml(order)}</div>`}
    ${cancelled ? `<div class="order-head-cancel">${statusBadge(order.status)}</div>` : techStepsHtml(order, hasMyOffer)}
  </article>`;
}

function openOrderCard(order, orderNo) {
  // v514 — كارت «طلبات جديدة» بس: من غير صورة العميل ومن غير اسمه خالص
  return techStatusCard(order, orderNo, 'data-open-toggle', !!techOffers[order.id], true);
}

// كل تفصيلة في صف 3D لوحدها على صفحة «تفاصيل الطلب»، بنفس مكوّن الصفوف المستخدم في التطبيق
// ترتيب الخانات: رقم الطلب → اسم العميل → الطلب → الماركة → المشكلة → التردد → الشبكة → اللوكيشن → العنوان → الوقت → اتعمل → الحالة
const TECH_DETAIL_ANSWER_ORDER = ['brand', 'problem', 'frequency', 'network_name'];

function techOrderDetailRows(order) {
  const rows = [];
  // v462 — رقم الطلب بقى خانة لوحده في الأول، واسم العميل خانة لوحده بعده
  rows.push(['رقم الطلب', techDetailOrderNo ? `(${esc(String(techDetailOrderNo))})` : '—']);
  // v515 — صف «اسم العميل» في «تفاصيل الطلب» عند الفني: الاسم بس من غير صورة/أفاتار
  rows.push(['اسم العميل', `<span class="step-tech-name">${esc(customerDisplay(order).name)}</span>`]);
  const title = orderTitle(order);
  if (title) rows.push(['الطلب', esc(title)]);
  // الـ answers بالترتيب المتفق عليه، وأي حقل تاني بعدهم (من غير اسم العميل لأنه مكرر)
  const answers = order.answers || {};
  const used = new Set();
  const pushAnswer = (key) => {
    const v = answers[key];
    used.add(key);
    if (!v || key === 'photo' || key === 'customer_name') return;
    rows.push([FIELD_LABELS[key] || key, esc(String(v))]);
  };
  TECH_DETAIL_ANSWER_ORDER.forEach(pushAnswer);
  Object.keys(answers).forEach((key) => { if (!used.has(key)) pushAnswer(key); });
  if (order.lat && order.lng) {
    rows.push(['اللوكيشن', `<a class="tech-map-link" href="https://maps.google.com/?q=${esc(order.lat)},${esc(order.lng)}" target="_blank" rel="noopener">افتح على الخريطة ↗</a>`]);
  }
  rows.push(...addressRows(order.address));
  if (order.time_from || order.time_to) {
    const tail = ''; // v422 — اتشال «(اليوم اللي بعده)» من صف الوقت
    rows.push(['الوقت', `من ${esc(timeText(order.time_from))} إلى ${esc(timeText(order.time_to))}${tail}`]);
  }
  rows.push(['اتعمل', esc(fmtRelative(order.created_at))]);
  // الحالة آخر خانة، تحت «اتعمل» وفوق كارت العرض
  rows.push(['الحالة', statusBadge(order.status)]);
  return rows;
}

// v523 — شاشة تفاصيل الطلب عند الفني بقت بنفس نظام شاشة العميل بالحرف:
// كارت فيه شريط الخطوات فوق، وتحته خانة واحدة بس هي خانة النقطة اللي اتضغطت.
function techDetailShellHtml(order, active, panelHtml) {
  const hasOffer = !!(techMyOffers[order.id] || techOffers[order.id]);
  const no = techDetailOrderNo || (order.order_no ? String(order.order_no) : '');
  const cancelled = String(order.status) === 'cancelled';
  return `
  <article class="card order-head-card">
    <div class="order-head-top">
      <strong>${esc(orderTitle(order))}</strong>
      <span class="order-num-pill">رقم الطلب ${no ? esc(`(${no})`) : ''}</span>
    </div>
    ${cancelled ? `<div class="order-head-cancel">${statusBadge(order.status)}</div>` : techStepsHtml(order, hasOffer, active)}
  </article>
  <div class="step-panel" id="tech-step-panel" style="--step-pointer:${12.5 + 25 * active}%">${panelHtml}</div>`;
}

let techDetailOrderId = '';
let techDetailOrderNo = '';
let techDetailStep = -1; // v523 — -1 = خانة الطلب الحالية
let techOpenOrdersCache = [];

function techOrdersCardEl() { return document.querySelector('.tech-orders-card'); }

function hideTechOrderDetail() {
  const view = document.getElementById('tech-order-detail-view');
  if (view) view.classList.add('hidden');
  const card = techOrdersCardEl();
  if (card) card.classList.remove('hidden');
  techDetailOrderId = '';
  techDetailOrderNo = '';
  techDetailStep = -1;
  offerFormOpenOrderId = '';
}

// «تفاصيل» بتفتح صفحة لوحدها (زي باقي صفحات التطبيق) و«رجوع» بيرجع للقايمة
// v433 — الطلب ممكن يكون في «بانتظار التنفيذ» أو «قيد التنفيذ» أو «تم التنفيذ»
// v477 — كل طلب شافه الفني (حتى اللي خرج من «طلبات» لأنه بعت عليه عرض) عشان تفاصيله تفتح من «عروضي»
let techOrdersByIdCache = {};

function techOrderById(id) {
  return (techOpenOrdersCache || []).find((o) => o.id === id)
    || (techActiveOrdersCache || []).find((o) => o.id === id)
    || (techDoneOrdersCache || []).find((o) => o.id === id)
    || techOrdersByIdCache[id]
    || null;
}

function techOrderNoFor(id) {
  const list = (techOpenOrdersCache || []).some((o) => o.id === id) ? techOpenOrdersCache
    : ((techActiveOrdersCache || []).some((o) => o.id === id) ? techActiveOrdersCache : techDoneOrdersCache);
  const fromList = openOrderNumbers(list || []).get(id);
  if (fromList) return fromList;
  const cached = techOrdersByIdCache[id];
  return (cached && cached.order_no) ? cached.order_no : '';
}

function openTechOrderDetail(id, stepIndex) {
  const order = techOrderById(id);
  if (!order) return;
  // v617 — فتح الطلب = خروج من اللستة، فنقط اللستة بتتعلّم مقروءة هنا
  flushPendingReads();
  offerFormOpenOrderId = '';
  techDetailOrderId = id;
  techDetailOrderNo = techOrderNoFor(id);
  markOrderNotifsRead(id);
  // v647 — فتح الطلب = شاف تقييم العميل، فالنقطة الحمرا بتطفي
  if (techRatingPending(order)) {
    markTechRateSeen(id);
    setTimeout(() => { try { refreshRatingDots(); } catch (e) { /* ignore */ } }, 0);
  }
  // v523 — الفتحة من نقطة = خانتها، والفتحة من الكارت = خانة الطلب الحالية
  techDetailStep = Number.isInteger(stepIndex) ? stepIndex : -1;
  const card = techOrdersCardEl();
  if (card) card.classList.add('hidden');
  const view = document.getElementById('tech-order-detail-view');
  if (view) view.classList.remove('hidden');
  renderTechOrderDetail();
  // v426 — أول ما يفتح الطلب: تنبيه إن العميل رفض عرضه (مرة واحدة لكل رفض)
  const mine = techOffers[id];
  if (mine && mine.status === 'rejected') {
    const seen = readRejectedSeen();
    const stamp = String(mine.updated_at || '');
    if (seen[id] !== stamp) {
      seen[id] = stamp;
      writeRejectedSeen(seen);
      toast('العميل رفض عرضك — عدّل السعر وابعت عرض تاني.');
    }
  }
  // v437 — فتح الطلب = القبول/الرفض اتشاف، فالنقطة بتطفي وبتفضل مطفيّة
  const signal = techOrderSignal(order);
  if (signal) {
    const seen = readOrderSeen();
    seen[id] = signal;
    writeOrderSeen(seen);
    paintTechSignalDots();
  }
  pushNav(`techorder:${id}`);
  syncBackBtn();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderTechOrderDetail() {
  // v620 — لو فورم «ابعت عرض» مفتوح، ممنوع إعادة رسم الصفحة: الرسم بيعيد بناء الفورم،
  // فالإنبت بيتشال والكيبورد يتقفل والصفحة ترجع لأولها وهو بيكتب السعر.
  if (offerFormOpenOrderId && String(offerFormOpenOrderId) === String(techDetailOrderId)) return;
  const box = document.getElementById('tech-order-detail-body');
  const order = techOrderById(techDetailOrderId);
  if (!box) return;
  // v511 — بروفايل العميل (الاسم/الصورة) بيتحمّل مرة واحدة وبعدها بنعيد الرسم
  if (order && order.customer_id && !techCustomerProfiles[String(order.customer_id)]) {
    const cid = String(order.customer_id);
    loadTechCustomerProfiles([cid]).then(() => {
      if (techCustomerProfiles[cid] && techDetailOrderId === order.id) renderTechOrderDetail();
    }).catch(() => {});
  }
  // v433 — الطلب المفتوح: تفاصيله بالعروض. الطلب اللي اتقبل/خلص: تفاصيله بالزرار بتاعه.
  // v523 — نفس الشاشة لكل الحالات: شريط خطوات + خانة واحدة
  // v529 — بنجيب عروض الطلب وأوقاته مرة واحدة، وبعدها نعيد الرسم عشان السجل يبقى كامل
  if (order) {
    const needOffers = !orderOffersLogCache[order.id];
    const needTimes = !orderTimesCache[order.id];
    if (needOffers || needTimes) {
      Promise.all([
        needOffers ? loadOrderOffersLog(order.id) : null,
        needTimes ? loadOrderTimes(order.id) : null,
      ]).then(() => {
        if (techDetailOrderId === order.id) renderTechOrderDetail();
      }).catch(() => {});
    }
  }
  // v582 — كارت بيانات العميل في «جاري التنفيذ»: بنجهّز صفوفه قبل الرسم وبنعيد الرسم لما توصل
  if (order && ['accepted', 'in_progress'].includes(String(order.status))) ensureTechCustCard(order, techCustomerNames[order.customer_id]);
  const html = order
    ? techJobDetailHtml(order, techCustomerNames[order.customer_id], techDetailStep)
    : '<div class="empty">الطلب مش متاح دلوقتي.</div>';
  box.innerHTML = html;
  wireTechRateBox();
  // v472 — تقييم العميل بيتحمّل في صفحة التفاصيل بس (مفيش استعلام في القوايم)
  if (box.querySelector('[data-cust-rate]') && order && order.customer_id) {
    loadCustomerRatings([order.customer_id]).catch(() => {});
  }
}

// رقم الطلب للفني: نفس قاعدة العميل، ترتيب من الأقدم للأحدث على الطلبات المعروضة
function openOrderNumbers(list) {
  const byAge = (list || []).slice().sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  return new Map(byAge.map((o, i) => [o.id, orderNumberValue(o, i + 1)]));
}

// v433 — كارت الطلب عند الفني في التلات تابات بقى كارت صغير مقفول زي «بانتظار التنفيذ»،
// والضغط عليه بيفتح صفحة التفاصيل.
function jobCard(order, customer, orderNo) {
  // v501 — نفس كارت «طلباتي»: اسم الخدمة + رقم الطلب + شريط الحالة بمسميات الفني.
  return techStatusCard(order, orderNo, 'data-tech-job-open', false);
}

// ---------------------------------------------------------------
//  v468 — تقييم العميل جوه كارت الطلب: النجوم الأول (إجباري)، الملاحظة تحتها،
//  وبعدهم قيم العميل. ومفيش خروج من الطلب قبل التقييم.
// ---------------------------------------------------------------
let techMyRatings = {};

function techRateBoxHtml(order) {
  const id = esc(order.id);
  if (techRatedOrders.has(order.id)) {
    const mine = techMyRatings[order.id];
    return `<div class="tech-rate-box is-done" data-tech-rate-box="${id}">
      <p class="rate-sheet-title">تقييمك للعميل</p>
      ${mine ? ratingWithNoteHtml(mine) : '<span class="step-rate-empty">تم التقييم.</span>'}
    </div>`;
  }
  return `<div class="tech-rate-box" data-tech-rate-box="${id}">
    <p class="rate-sheet-title">قيّم العميل</p>
    <div class="rate-sheet-stars" data-rate-stars>
      ${[1, 2, 3, 4, 5].map((n) => `<button class="star-btn" data-sheet-rate="${n}" type="button" aria-label="${n} من 5">★</button>`).join('')}
    </div>
    <textarea class="rate-sheet-note" data-rate-note maxlength="200" rows="2" placeholder="ملاحظتك عن العميل"></textarea>
    <button class="btn btn-primary btn-sm rate-sheet-send" data-rate-submit type="button" disabled>إرسال التقييم</button>
  </div>`;
}

function wireTechRateBox() {
  const box = document.querySelector('#tech-order-detail-body [data-tech-rate-box]');
  if (!box || box.classList.contains('is-done')) return;
  const order = techOrderById(techDetailOrderId);
  if (!order) return;
  let stars = 0;
  box.querySelectorAll('[data-sheet-rate]').forEach((btn) => {
    btn.addEventListener('click', () => {
      stars = Number(btn.dataset.sheetRate) || 0;
      box.querySelectorAll('[data-sheet-rate]').forEach((b) => {
        b.classList.toggle('is-selected', Number(b.dataset.sheetRate) <= stars);
      });
      const send = box.querySelector('[data-rate-submit]');
      if (send) send.disabled = false;
    });
  });
  const send = box.querySelector('[data-rate-submit]');
  if (!send) return;
  send.addEventListener('click', async () => {
    if (!stars) { toast('اختار النجوم الأول.', 'error'); return; }
    const noteEl = box.querySelector('[data-rate-note]');
    const note = noteEl ? noteEl.value.trim().slice(0, 200) : '';
    send.disabled = true;
    const ok = await saveTechRating(order, stars, note);
    if (!ok) { send.disabled = false; return; }
    techMyRatings[order.id] = { order_id: order.id, stars, note };
    toast('شكرًا على التقييم.');
    renderTechOrderDetail();
    refreshRatingDots();
  });
}

// مفيش خروج من طلب «تم التنفيذ» قبل تقييم العميل
function techMustRateOrderId() {
  if (!isTechScreen()) return '';
  const view = document.getElementById('tech-order-detail-view');
  if (!view || view.classList.contains('hidden')) return '';
  const order = techOrderById(techDetailOrderId);
  if (!order || String(order.status) !== 'done') return '';
  return techRatedOrders.has(order.id) ? '' : order.id;
}

// تفاصيل الطلب في التابات التانية: نفس الكارت الكبير اللي كان في القايمة قبل v433
// v480 — خانات الخدمة اللي اسمها اسم عميل أو موبايل/هاتف: مش بتتعرض في تفاصيل الطلب
// (القيمة بتفضل متخزنة في الداتابيز زي ما هي، بنخبي العرض بس)
const CONTACT_FIELD_KEYS = ['customer_name', 'name', 'customer_phone', 'phone', 'mobile', 'telephone', 'tel', 'whatsapp', 'whats', 'contact'];
const CONTACT_FIELD_LABELS = ['اسم العميل', 'الاسم', 'اسم المستلم', 'رقم الموبايل', 'الموبايل', 'موبايل', 'رقم الهاتف', 'الهاتف', 'هاتف', 'رقم التليفون', 'التليفون', 'تليفون', 'رقم الواتس', 'واتساب'];

function normFieldText(text) {
  return String(text || '')
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, '')
    .trim();
}

function isContactAnswer(key) {
  const rawKey = String(key || '').toLowerCase();
  if (CONTACT_FIELD_KEYS.includes(rawKey)) return true;
  const label = normFieldText(FIELD_LABELS[key] || key);
  return CONTACT_FIELD_LABELS.some((name) => normFieldText(name) === label);
}

// v481 — «اتعمل»: الوقت اللي فات من إنشاء الطلب بصيغة عربية بسيطة
function sinceArabicText(iso) {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const now = Date.now();
  const mins = Math.floor((now - t) / 60000);
  const hours = Math.floor(mins / 60);
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOfDay(new Date(now)) - startOfDay(new Date(t))) / 86400000);
  const plural = (n, one, two, few, many) => {
    if (n === 1) return one;
    if (n === 2) return two;
    if (n >= 3 && n <= 10) return `${n} ${few}`;
    return `${n} ${many}`;
  };
  if (dayDiff <= 0) {
    if (mins < 1) return 'من دقيقة';
    if (mins < 60) return `من ${plural(mins, 'دقيقة', 'دقيقتين', 'دقايق', 'دقيقة')}`;
    return `من ${plural(hours, 'ساعة', 'ساعتين', 'ساعات', 'ساعة')}`;
  }
  if (dayDiff === 1) return 'امبارح';
  return `من ${plural(dayDiff, 'يوم', 'يومين', 'أيام', 'يوم')}`;
}

// v483 — خانة «تفاصيل» (ملاحظات العميل) بتبقى آخر خانة في مجموعة خانات الطلب،
// ملزوقة فوق سطر «اللوكيشن» على طول (شاشة العميل وشاشة الفني بنفس الترتيب)
function orderedAnswerEntries(answers) {
  const entries = Object.entries(answers || {});
  const isDetails = ([key]) => key === 'details' || normFieldText(FIELD_LABELS[key] || key) === normFieldText('تفاصيل');
  return entries.filter((entry) => !isDetails(entry)).concat(entries.filter(isDetails));
}

// صفوف بيانات الطلب عند الفني (الطلب اللي اتقبل/بيتنفذ/خلص)
function techOrderRows(order, customer) {
  const addr = addressParts(order.address);
  const rows = [];
  const custName = (customer && customer.full_name) || order.customer_name || 'عميل';
  const custPhone = (customer && customer.phone) || '';
  const orderNo = techDetailOrderNo || (order.order_no ? String(order.order_no) : '');
  rows.push(['رقم الطلب', orderNo ? `(${esc(orderNo)})` : '—']);
  rows.push(['اسم العميل', esc(custName)]);
  rows.push(['رقم الموبايل', custPhone ? phoneChipHtml(custPhone, waIntroText(order, custName, orderNo, (techOffers[order.id] || {}).price)) : '—']);
  const answers = order.answers || {};
  orderedAnswerEntries(answers).forEach(([key, value]) => {
    if (!value || key === 'photo' || isContactAnswer(key)) return;
    rows.push([FIELD_LABELS[key] || key, esc(String(value))]);
  });
  if (order.lat && order.lng) {
    rows.push(['اللوكيشن', `<a class="tech-map-link" href="https://maps.google.com/?q=${esc(order.lat)},${esc(order.lng)}" target="_blank" rel="noopener">افتح على الخريطة ↗</a>`]);
  }
  if (addr.head) rows.push(['العنوان', esc(addr.head)]);
  if (addr.rest) rows.push(['تفاصيل العنوان', esc(addr.rest)]);
  if (order.time_from || order.time_to) {
    rows.push(['الوقت', `من ${esc(timeText(order.time_from))} إلى ${esc(timeText(order.time_to))}`]);
  }
  const since = sinceArabicText(order.created_at);
  if (since) rows.push(['اتعمل', esc(since)]);
  return rows;
}

// زراير الشغل حسب حالة الطلب
function techActionButtons(order) {
  const buttons = [];
  // v621 — «بدأت الشغل» اتشالت خالص: الفني مبقاش بيسجّل بداية الشغل.
  // على الطلب المقبول بقى فيه زرار واحد للتنفيذ: «خلصت شغل».
  if (order.status === 'accepted') {
    buttons.push(`<button class="btn btn-primary btn-sm" data-action="finish" data-id="${esc(order.id)}" type="button">خلصت شغل</button>`);
  }
  if (order.status === 'in_progress') {
    buttons.push(`<button class="btn btn-primary btn-sm" data-action="finish" data-id="${esc(order.id)}" type="button">خلصت</button>`);
  }
  if (order.status === 'accepted') {
    // v556: اعتذار الفني مش إلغاء — الطلب بيرجع مفتوح للفنيين تاني
    buttons.push(`<button class="btn btn-ghost btn-sm" data-action="apologize" data-id="${esc(order.id)}" type="button">اعتذر عن الطلب</button>`);
  }
  return buttons;
}

// v582 — كارت «بيانات العميل» في «جاري التنفيذ» عند الفني: الاسم والصورة، رقم الفون
// بالصندوق الأخضر وأيقونة الواتس، العنوان، تقييم العميل، و3 مربعات (تم الإلغاء / قيد التنفيذ / تم التنفيذ).
// نفس عناصر صفحة «بيانات العميل» اللي الفني بيفتحها من الاسم.
const techCustCardCache = {};
let techCustCardPending = '';

async function techCustCardRows(order, customer) {
  const custId = order && order.customer_id ? String(order.customer_id) : '';
  const p = (custId && (techCustomerProfiles[custId] || techCustomerNames[custId])) || customer || {};
  const name = String(p.full_name || (order && order.customer_name) || '').trim() || 'عميل';
  const phone = String(p.phone || '').trim();
  const rows = [];
  const nameInner = `<span class="step-tech-name">${esc(name)}${avatarCoinHtml(p.avatar_path || '', 'is-sm', name, CUSTOMER_PERSON_ICON)}</span>`;
  rows.push(['الاسم', custId
    ? `<button class="tech-offer-who" type="button" data-cust-profile="${esc(custId)}">${nameInner}</button>`
    : nameInner]);
  if (phone) rows.push(['رقم الفون', phoneChipHtml(phone)]);
  // v583 — العنوان في الكارت: محافظة / حي بس (نفس تقسيمة شاشة تفاصيل الطلب)، من غير شارع ولا تفاصيل
  const address = addressParts(order && order.address).head;
  if (address) rows.push(['العنوان', esc(address)]);
  if (custId) {
    const ratingCounts = await loadCustomerRatingCounts(custId).catch(() => null);
    const ratingRow = ratingCounts
      ? `<div class="step-star-chip is-plain">${ratingBreakdownHtml(ratingCounts)}</div>`
      : await customerRatingRowHtml(custId).catch(() => '');
    if (ratingRow) rows.push(['التقييم', ratingRow, '', 'rating-chip']);
    const tiles = cardCountTilesHtml(await loadCustomerJobCounts(custId));
    if (tiles) rows.push(['', tiles, '', 'counts-tiles']);
  }
  return rows;
}

function techCustCardHtml(order, customer) {
  if (!order) return '';
  const rows = techCustCardCache[String(order.id)];
  if (!rows || !rows.length) return '';
  return `<p class="step-panel-title is-lifted">بيانات العميل</p>${stepRowsHtml(rows, 'step-list-boxed')}`;
}

function ensureTechCustCard(order, customer) {
  if (!order) return;
  const key = String(order.id);
  if (techCustCardCache[key] || techCustCardPending === key) return;
  techCustCardPending = key;
  const custId = order.customer_id ? String(order.customer_id) : '';
  const ready = custId ? loadTechCustomerProfiles([custId]).catch(() => {}) : Promise.resolve();
  ready
    .then(() => techCustCardRows(order, techCustomerNames[custId]))
    .then((rows) => { techCustCardCache[key] = Array.isArray(rows) ? rows : []; })
    .catch(() => { techCustCardCache[key] = []; })
    .then(() => {
      if (techCustCardPending === key) techCustCardPending = '';
      if (techDetailOrderId && String(techDetailOrderId) === key) renderTechOrderDetail();
    });
}

// v593 — محافظة وحي الطلب في كارت العرض عند الفني: سطر واحد باهت تحت اسم العميل
function orderPlaceText(order) {
  if (!order) return '';
  const gov = order.governorate_id == null ? null
    : (catalog.governorates || []).find((g) => String(g.id) === String(order.governorate_id));
  const area = order.area_id == null ? null
    : (catalog.areas || []).find((a) => String(a.id) === String(order.area_id));
  let govName = (gov && gov.name) || '';
  let areaName = (area && area.name) || '';
  // لو الطلب قديم ومفيهوش الأرقام، بناخدهم من نص العنوان نفسه
  if (!govName || !areaName) {
    const bits = String(addressParts(order.address).head || '').split(' - ').map((x) => x.trim()).filter(Boolean);
    if (!govName && bits[0]) govName = bits[0];
    if (!areaName && bits[1]) areaName = bits[1];
  }
  return [govName, areaName].filter(Boolean).join('، ');
}

// v523 — محتوى خانة واحدة بس، ولو مفيش محتوى رسالة فاضية بنفس أسلوب شاشة العميل
function techDetailSectionHtml(order, customer, i) {
  if (i === 0) {
    const rows = String(order.status) === 'open' ? techOrderDetailRows(order) : techOrderRows(order, customer);
    return `<div class="card">
      <p class="detail-block-head">تفاصيل الطلب</p>
      ${stepRowsHtml(rows, 'step-list-boxed')}
      ${detailPhotosHtml(order)}
    </div>`;
  }
  if (i === 1) {
    const fromOffers = (myOffersCache || []).find((row) => row.offer && row.offer.order_id === order.id);
    const mine = (fromOffers ? fromOffers.offer : null) || techOffers[order.id];
    const parts = [];
    if (mine) parts.push(techOfferCardHtml(order, mine));
    if (!mine || mine.status === 'withdrawn') {
      // v568 — مربع واحد: اسم العميل فوق (بيفتح صفحته بالضغط)، وزرار «ابعت عرض» تحت جواه.
      // v569 — صورة العميل على يمين الاسم (نفس صورة كارت «بيانات الفني»).
      const cust = customerDisplay(order);
      const custName = cust.name;
      const custId = order.customer_id ? String(order.customer_id) : '';
      const custFace = avatarCoinHtml(cust.avatarPath, 'is-sm', custName, CUSTOMER_PERSON_ICON);
      // v593 — الاسم والسطر الباهت تحت بعض، والصورة على يمينهم
      const placeText = orderPlaceText(order);
      const nameHtml = `<span class="tech-offer-name">${custFace}<span class="tech-offer-lines"><span class="tech-offer-txt">${esc(custName)}</span>${placeText ? `<span class="tech-offer-place">${esc(placeText)}</span>` : ''}</span></span>`;
      const who = custId
        ? `<button class="tech-offer-who" type="button" data-cust-profile="${esc(custId)}">${nameHtml}</button>`
        : `<span class="tech-offer-who is-static">${nameHtml}</span>`;
      parts.push(`<div class="tech-offer-cta">
        ${who}
        <div class="card-actions"><button class="btn btn-primary btn-sm" data-offer-new="${esc(order.id)}" type="button">${mine ? 'ابعت عرض تاني' : 'ابعت عرض'}</button></div>
      </div>`);
    }
    if (String(order.status) === 'open') {
      parts.push(offerFormHtml(order, mine && (mine.status === 'pending' || mine.status === 'rejected') ? mine : null));
    }
    if (!parts.length) return '<p class="muted">لسه ما بعتّش عرض على الطلب ده.</p>';
    return `<div class="tech-detail-offer">${parts.join('')}</div>`;
  }
  if (i === 2) {
    if (!['accepted', 'in_progress', 'done'].includes(String(order.status))) {
      // v557: عند الفني النص بيخص عرضه هو، مش الطلب
      return '<p class="muted">لسه العميل ما وافقش على عرضك</p>';
    }
    // v582 — «جاري التنفيذ»: كارت بيانات العميل فوق خانة التنفيذ
    const custCard = ['accepted', 'in_progress'].includes(String(order.status)) ? techCustCardHtml(order, customer) : '';
    const actions = techActionButtons(order);
    return `${custCard}<p class="step-panel-title is-lifted">التنفيذ</p>
      ${stepRowsHtml([['الحالة', statusBadge(order.status)]], 'step-list-boxed')}
      ${actions.length ? `<div class="card-actions">${actions.join('')}</div>` : ''}`;
  }
  // الخانة الرابعة: المبلغ المتفق عليه + سجل الطلب + تقييم العميل
  if (String(order.status) !== 'done') {
    return `<p class="muted">الطلب لسه ما اتقفلش.</p>${timelineHtml(order, true, 'tech')}`;
  }
  const agreed = techMyOffers[order.id] || techOffers[order.id];
  const money = (agreed && agreed.price !== undefined && agreed.price !== null)
    ? stepRowsHtml([['المبلغ المتفق عليه', `${esc(fmtPrice(agreed.price))} جنيه`, '', 'money']], 'step-list-boxed')
    : '';
  // v549 — الملاحظة تحت المبلغ، بنفس شكل شاشة العميل بالظبط
  const dealNote = String((agreed && agreed.note) || '').trim();
  const noteCard = dealNote
    ? stepRowsHtml([['الملاحظة', `<p class="step-rate-note step-deal-note">${esc(dealNote)}</p>`, '', 'block']], 'step-list-boxed')
    : '';
  // v548 — التقييمين بنفس الشكل بالظبط: نفس الكارت ونفس الحدود ونفس ترتيب النجوم والملاحظة
  const pair = ratingsPair[order.id] || {};
  const myRate = pair.cust_stars ? { stars: pair.cust_stars, note: pair.cust_note } : techMyRatings[order.id];
  const theirRate = pair.tech_stars ? { stars: pair.tech_stars, note: pair.tech_note } : null;
  const rated = techRatedOrders.has(order.id) || !!myRate;
  const rateRows = [];
  if (rated) rateRows.push(['تقييمك للعميل', myRate ? ratingWithNoteHtml(myRate) : '<span class="step-rate-empty">تم التقييم.</span>', '', 'rating-line']);
  rateRows.push(['تقييم العميل ليك', theirRate ? ratingWithNoteHtml(theirRate) : '<span class="step-rate-empty">العميل لسه ما قيّمكش.</span>', '', 'rating-line']);
  const logRows = buildOrderLogRows(order, 'tech');
  const log = logRows.length
    ? stepRowsHtml([['سجل الطلب', orderLogHtmlTech(order), '', 'order-log']], 'step-list-boxed')
    : '';
  return `${money}${noteCard}${log}${stepRowsHtml(rateRows, 'step-list-boxed')}${rated ? '' : techRateBoxHtml(order)}`;
}

function techJobDetailHtml(order, customer, step) {
  const hasOffer = !!(techMyOffers[order.id] || techOffers[order.id]);
  // v568 — -1 معناها «الخانة الحالية»، مش خانة رقم -1
  const active = (Number.isInteger(step) && step >= 0) ? step : techOrderStep(order, hasOffer);
  return techDetailShellHtml(order, active, techDetailSectionHtml(order, customer, active));
}

// v466 — «طلبات جديدة»: محافظة الفني + آخر 48 ساعة + 20 طلب في المرة + «شوف المزيد»
// v531 — العمود بيتقسم 100 طلب في الصفحة
// v542 — مفيش حد أقصى: كل الطلبات بتترقم (قبل كده كان بيتقص على 500، فأي طلب بعده مكنش بيظهر)
const ORDERS_COLUMN_MAX = 100000;
const ORDERS_PAGE_SIZE = 100;
const OPEN_ORDERS_PAGE = ORDERS_PAGE_SIZE;
// v516 — بدل ما القايمة تتقصّ على صامت، بقى فيه ترقيم صفحات تحت القايمة
let techOpenPage = 1;

// v518 — الطلبات اللي الفني عليه عرض فيها (ومش مسحوب)، عشان تفضل في «الطلبات» مهما اتغيّر.
async function myOfferOrderIds() {
  if (!profile) return [];
  const { data, error } = await supabase
    .from('order_offers')
    .select('order_id,status')
    .eq('technician_id', profile.id);
  if (error) return [];
  const ids = (data || [])
    .filter((row) => row && row.order_id && row.status !== 'withdrawn')
    .map((row) => String(row.order_id));
  return [...new Set(ids)];
}

// v520 — طلبات الفني نفسه (اتقبلت / قيد التنفيذ / تم التنفيذ). من v503 شريط التابات اتشال
// من الشاشة، فمفيش أي طريق للفني يشوف الطلبات دي غير قايمة «الطلبات» — عشان كده بتتضم معاها.
async function myJobOrdersForList(cols) {
  if (!profile) return [];
  const list = [];
  const seen = new Set();
  const { data, error } = await supabase
    .from('orders')
    .select(cols)
    .eq('technician_id', profile.id)
    .in('status', ['accepted', 'in_progress', 'done'])
    .order('created_at', { ascending: false });
  if (error) return [];
  (data || []).forEach((order) => {
    if (!order || seen.has(String(order.id))) return;
    seen.add(String(order.id));
    list.push(order);
  });
  // الطلبات اللي العميل قبل عرضه عليها بس technician_id مش متكتب على الطلب
  const chosen = await supabase
    .from('order_offers')
    .select('order_id,status')
    .eq('technician_id', profile.id)
    .eq('status', 'chosen');
  const missing = [...new Set(((chosen && chosen.data) || [])
    .map((row) => String(row.order_id || ''))
    .filter((id) => id && !seen.has(id)))];
  if (missing.length) {
    const { data: extra } = await supabase
      .from('orders')
      .select(cols)
      .in('id', missing)
      .in('status', ['accepted', 'in_progress', 'done']);
    (extra || []).forEach((order) => {
      if (!order || seen.has(String(order.id))) return;
      seen.add(String(order.id));
      list.push(order);
    });
  }
  return list;
}

// v518 — بنضم لليستة الطلبات اللي عليها عرض واللي مش جاية من الفلتر، بشرط إنها لسه مفتوحة.
async function mergeMyOfferOrders(rows, cols) {
  const list = rows.slice();
  const shown = new Set(list.map((o) => String(o.id)));
  const missing = (await myOfferOrderIds()).filter((id) => !shown.has(id));
  if (!missing.length) return list;
  const { data, error } = await supabase
    .from('orders')
    .select(cols)
    .eq('status', 'open')
    .in('id', missing);
  if (error || !data || !data.length) return list;
  data.forEach((order) => { if (!shown.has(String(order.id))) list.push(order); });
  list.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
  return list;
}

let techOrdersLoading = false;

// v535 — الضغط على أي خانة بيعمل تحديث من السيرفر؛ الحارس ده بيمنع طلبات متكررة لو دوس بسرعة
async function loadOpenOrders() {
  if (techOrdersLoading) return;
  techOrdersLoading = true;
  try { await loadOpenOrdersInner(); } finally { techOrdersLoading = false; }
}

// v631 — الطلبات المتاحة للفني بقت صفحة صفحة من السيرفر: ٢٠ طلب في الصفحة،
// والعدادات بقت أعداد حقيقية من السيرفر بدل ما كانت بتتحسب بعد ما تنزّل كل الطلبات المفتوحة.
const TECH_PAGE_SIZE = 20;
let techOpenTotal = 0;
let techServerCounts = null;

function techPoolQuery(cols, opts) {
  let q = supabase.from('orders').select(cols, opts && opts.head ? { count: 'exact', head: true } : undefined);
  q = q.eq('status', 'open').in('category', profile.specialties || []);
  if (profile.governorate_id) q = q.eq('governorate_id', profile.governorate_id);
  return q;
}

async function techPoolCount() {
  const { count, error } = await techPoolQuery('id', { head: true });
  if (error) return null;
  return Number(count || 0);
}

// طلبات الفني نفسه (عروضه على طلبات مفتوحة + شغله اللي اتقبل أو خلص) — عددها محدود بحسابه.
async function techMineLists(cols) {
  const offerIds = await myOfferOrderIds().catch(() => []);
  let offers = [];
  if (offerIds.length) {
    const { data } = await supabase.from('orders').select(cols).eq('status', 'open').in('id', offerIds);
    offers = data || [];
  }
  const jobs = await myJobOrdersForList(cols).catch(() => []);
  const seen = new Set();
  const mine = [];
  [...offers, ...jobs].forEach((o) => {
    const id = String((o && o.id) || '');
    if (!id || seen.has(id)) return;
    seen.add(id);
    mine.push(o);
  });
  mine.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
  return { offers, jobs, mine, offerIds };
}

// دمج نافذتين مرتبتين بالتاريخ (نفس ترتيب القايمة القديمة بالظبط)
function mergeTechWindows(poolRows, mineRows) {
  const out = [];
  const seen = new Set();
  let i = 0;
  let j = 0;
  while (i < poolRows.length || j < mineRows.length) {
    const a = i < poolRows.length ? poolRows[i] : null;
    const b = j < mineRows.length ? mineRows[j] : null;
    const ta = a ? new Date(a.created_at || 0).getTime() : -Infinity;
    const tb = b ? new Date(b.created_at || 0).getTime() : -Infinity;
    const row = ta >= tb ? a : b;
    if (row === a) i += 1; else j += 1;
    const id = String(row.id);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  return out;
}

// صفحة واحدة بس من السيرفر + العدادات الحقيقية
async function techLoadPage(cols) {
  const size = TECH_PAGE_SIZE;
  const mine = await techMineLists(cols);
  const offerIds = mine.offerIds;
  const poolCount = await techPoolCount();
  // الطلبات اللي أنا عملت عليها عرض وموجودة كمان في القايمة العامة (بتتعد مرة واحدة)
  let overlap = 0;
  if (offerIds.length && poolCount) {
    const { count } = await techPoolQuery('id', { head: true }).in('id', offerIds);
    overlap = Number(count || 0);
  }
  const activeCount = mine.jobs.filter((o) => ['accepted', 'in_progress'].includes(String(o.status))).length;
  const doneCount = mine.jobs.filter((o) => String(o.status) === 'done').length;
  const openCount = Math.max(0, (poolCount || 0) - overlap);
  techServerCounts = {
    open: openCount,
    offered: mine.offers.length,
    active: activeCount,
    done: doneCount,
    all: openCount + mine.offers.length + activeCount + doneCount,
  };

  const filter = techCountFilter;
  // الفلاتر الصغيرة (عروضي / جاري التنفيذ / تم الإصلاح) كلها من قايمة الفني نفسه
  if (filter === 'offered' || filter === 'active' || filter === 'done') {
    const local = filter === 'offered'
      ? mine.offers.slice()
      : mine.jobs.filter((o) => (filter === 'active'
        ? ['accepted', 'in_progress'].includes(String(o.status))
        : String(o.status) === 'done'));
    local.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    techOpenTotal = local.length;
    const pages = Math.max(1, Math.ceil(local.length / size));
    techOpenPage = Math.min(Math.max(1, techOpenPage), pages);
    const from = (techOpenPage - 1) * size;
    return { rows: local.slice(from, from + size), error: null };
  }

  if (filter === 'open') {
    let q = techPoolQuery(cols);
    // نستثني اللي أنا عملت عليه عرض (لو عددهم معقول للرابط)
    if (offerIds.length && offerIds.length <= 150) {
      q = q.not('id', 'in', `(${offerIds.map((id) => `"${id}"`).join(',')})`);
    }
    techOpenTotal = techServerCounts.open;
    const pages = Math.max(1, Math.ceil(techOpenTotal / size));
    techOpenPage = Math.min(Math.max(1, techOpenPage), pages);
    const { data, error } = await q.order('created_at', { ascending: false })
      .range((techOpenPage - 1) * size, techOpenPage * size - 1);
    if (error) return { rows: [], error };
    return { rows: data || [], error: null };
  }

  // «الكل»: صفحة من السيرفر، وطلبات الفني نفسه بتتداخل في مكانها بالتاريخ
  const m = mine.mine.length;
  const start = Math.max(0, (techOpenPage - 1) * size - m);
  techOpenTotal = techServerCounts.all;
  const pages = Math.max(1, Math.ceil(techOpenTotal / size));
  techOpenPage = Math.min(Math.max(1, techOpenPage), pages);
  const from = Math.max(0, (techOpenPage - 1) * size - m);
  const { data, error } = await techPoolQuery(cols)
    .order('created_at', { ascending: false })
    .range(from, techOpenPage * size - 1);
  if (error) return { rows: [], error };
  const merged = mergeTechWindows(data || [], mine.mine);
  const offset = (techOpenPage - 1) * size - from;
  return { rows: merged.slice(offset, offset + size), error: null };
}

async function loadOpenOrdersInner() {
  const box = $('#tech-open-orders');
  const specialties = profile.specialties || [];
  if (!specialties.length) {
    setCount('#count-open', 0);
    box.innerHTML = '<div class="empty">اختار تخصصك من فوق عشان تشوف الطلبات اللي تناسبك.</div>';
    return;
  }
  // اعرض المحفوظ فورًا، والتحديث بعدها.
  if (techOpenOrdersCache.length) paintOpenOrders(techOpenOrdersCache);
  else box.innerHTML = '<p class="muted">بيتحمّل...</p>';
  const techCols = 'id, category, service_root, service_name, answers, address, governorate_id, area_id, lat, lng, time_from, time_to, customer_name, customer_id, created_at, status, order_no, updated_at, accepted_at, started_at, completed_at, cancelled_at, order_events(from_status, to_status, created_at), order_photos(path)';
  let usedCols = techCols;
  let result = await techLoadPage(usedCols);
  // عمود ناقص؟ بنشيله من الاستعلام وبنكمّل بدل ما القايمة تفضل فاضية
  for (let attempt = 0; attempt < 8 && result.error; attempt += 1) {
    const next = dropMissingCols(usedCols, result.error.message);
    if (!next) break;
    usedCols = next;
    result = await techLoadPage(usedCols);
  }
  if (result.error) {
    box.innerHTML = '';
    toast(mapError(result.error), 'error');
    return;
  }
  const rows = result.rows || [];
  rows.forEach((o) => { techOrdersByIdCache[o.id] = o; });
  await Promise.all([
    collectPhotoUrls(rows),
    loadTechOffers(rows.map((o) => o.id)),
    loadTechCustomerProfiles(rows.map((o) => o.customer_id)),
  ]);
  // v517 — مفيش أي طلب بيتشال من «الطلبات»: حتى اللي بعتّ عليه عرض بيفضل هنا زي ما هو،
  // وبيبقى ظاهر كمان في «عروضي». الرفض أو السحب مش بيأثر على ظهوره.
  techOpenOrdersCache = rows;
  paintOpenOrders(rows);
}

// v533 — الخانة المختارة عند الفني (الافتراضي: جديدة)
// v543 — الشاشة بتفتح على «الكل»
let techCountFilter = 'all';
let techCountsData = [];

// v535 — مرحلة الطلب على كارت الفني: طلب جديد / ابعت عرض / جاري التنفيذ / تم الإصلاح
function techOfferSent(order) {
  const of = techOffers[String((order && order.id) || '')];
  const os = String((of && of.status) || '');
  return os === 'pending' || os === 'rejected';
}

function techCountMatch(order, key) {
  const st = String((order && order.status) || '');
  if (key === 'active') return st === 'accepted' || st === 'in_progress';
  if (key === 'open') return st === 'open' && !techOfferSent(order);
  if (key === 'offered') return st === 'open' && techOfferSent(order);
  return st === key;
}

// v530/v533 — خانات الأعمدة عند الفني: العدد في كل حالة + الضغط بيفلتر القايمة
function paintTechOrderCounts(data) {
  const box = ensureCountsRow('tech-orders-counts', '.tech-orders-head', 'tech-count-cells');
  if (!box) return;
  const rows = data || [];
  // v631 — العدادات بقت من السيرفر (أعداد حقيقية)، والحساب المحلي احتياطي بس
  const serverCounts = techServerCounts;
  const count = (key) => (serverCounts ? Number(serverCounts[key] || 0) : rows.filter((o) => techCountMatch(o, key)).length);
  const totalAll = serverCounts ? Number(serverCounts.all || 0) : rows.length;
  const cols = [
    { key: 'open', label: 'طلبات جديدة' },
    { key: 'offered', label: 'عروضي' },
    { key: 'active', label: 'جاري التنفيذ' },
    { key: 'done', label: 'تم الإصلاح' },
  ];
  // v534 — صف «الكل» فوق الخانات التلاتة: بيعرض كل الطلبات من غير فرز
  const allOn = techCountFilter === 'all';
  const allRow = `<button class="tech-order-row tech-count-cell tech-count-all${allOn ? ' is-on' : ''}" type="button" data-tech-count="all" aria-pressed="${allOn ? 'true' : 'false'}" aria-label="الكل: ${totalAll}"><span class="tech-count-label">الكل</span><span class="count-pill">${totalAll}</span></button>`;
  box.innerHTML = allRow + cols.map((c) => {
    const on = techCountFilter === c.key;
    return `<button class="tech-order-row tech-count-cell${on ? ' is-on' : ''}" type="button" data-tech-count="${c.key}" aria-pressed="${on ? 'true' : 'false'}" aria-label="${esc(c.label)}: ${count(c.key)}"><span class="tech-count-label">${esc(c.label)}</span><span class="count-pill">${count(c.key)}</span></button>`;
  }).join('');
}

function paintOpenOrders(data) {
  const box = $('#tech-open-orders');
  if (!box) return;
  const all = data || [];
  techCountsData = all;
  paintTechOrderCounts(all);
  setCount('#count-open', techServerCounts ? Number(techServerCounts.open || 0) : all.filter((o) => String(o.status) === 'open').length);
  // v533 — القايمة بتعرض الحالة المختارة بس
  const data2 = techCountFilter === 'all' ? all : all.filter((o) => techCountMatch(o, techCountFilter));
  if (!data2.length) {
    techOffers = {};
    box.innerHTML = `<div class="empty">${all.length ? 'مفيش طلبات في الحالة دي.' : 'مفيش طلبات متاحة دلوقتي في تخصصك. جرّب تحديث بعد شوية.'}</div>`;
    paintTechOfferBanner();
    return;
  }
  data = data2;
  const numbers = openOrderNumbers(data);
  // v631 — الصفحة اللي في الإيد هي صفحة واحدة من السيرفر، والإجمالي من العدادات
  const total = techOpenTotal || data2.length;
  const pages = Math.max(1, Math.ceil(total / TECH_PAGE_SIZE));
  techOpenPage = Math.min(Math.max(1, techOpenPage), pages);
  box.innerHTML = data.map((order) => openOrderCard(order, numbers.get(order.id))).join('')
    + pagerHtml('tech-open', techOpenPage, pages, total, 'طلب', true);
  // v426 — نقطة على خانة «بانتظار التنفيذ» لما يكون فيه عرض اترفض
  const rejectedIds = new Set(data
    .filter((order) => techOffers[order.id] && techOffers[order.id].status === 'rejected')
    .map((order) => order.id));
  setNewDot(document.querySelector('[data-tech-tab="open"]'), rejectedIds.size > 0);
  // v605 — نقطة الإشعار على خطوة الطلب عند الفني كمان
  paintNotifStepDots();
  // v612 — نقطة القبول/الرفض على الكارت اتشالت: الإشعار هو اللي بيرسم النقطة
  // (مقبول → على «جاري التنفيذ»، مرفوض → جنب الإشعار في قائمة الإشعارات).
  // لو صفحة التفاصيل مفتوحة، بنحدّثها بالبيانات الجديدة
  if (techDetailOrderId) renderTechOrderDetail();
}

// v533 — الضغط على خانة بيفلتر القايمة على الحالة دي
document.addEventListener('click', (ev) => {
  const cell = ev.target && ev.target.closest ? ev.target.closest('[data-tech-count]') : null;
  if (!cell) return;
  const key = cell.getAttribute('data-tech-count');
  if (!key || key === techCountFilter) return;
  techCountFilter = key;
  techOpenPage = 1;
  // v631 — الخانات بتترسم من عدادات السيرفر على طول، والقايمة بتتجاب من السيرفر
  techOpenOrdersCache = [];
  const listBox = $('#tech-open-orders');
  if (listBox) listBox.innerHTML = '<p class="muted">بيتحمّل...</p>';
  paintTechOrderCounts([]);
  loadOpenOrders().catch(() => {});
});

function setCount(id, n) {
  const el = $(id);
  if (el) el.textContent = String(n);
}

// ---------------------------------------------------------------
// v466 — «عروضي»: كل عرض بعته الفني وحالته، وسطر تنبيه لما عرضه ما يتقبلش
// ---------------------------------------------------------------
let myOffersCache = [];

function offerStateFor(offer, order) {
  const st = String((offer && offer.status) || '');
  const orderStatus = String((order && order.status) || '');
  if (st === 'chosen') return { key: 'chosen', label: 'العميل اختارك' };
  if (orderStatus === 'cancelled') return { key: 'cancelled', label: 'الطلب اتلغى' };
  // الطلب خرج من «مفتوح» وعرضي مش هو المختار = العميل اختار فني تاني
  if (orderStatus && orderStatus !== 'open') return { key: 'lost', label: 'العميل اختار فني تاني' };
  if (st === 'rejected') return { key: 'rejected', label: 'العميل رفض عرضك' };
  if (st === 'withdrawn') return { key: 'withdrawn', label: 'عرضك مسحوب' };
  return { key: 'pending', label: 'مستني رد العميل' };
}

function myOfferCard(order, state) {
  const noLabel = order.order_no ? `رقم الطلب (${esc(String(order.order_no))})` : 'رقم الطلب';
  const title = orderTitle(order);
  const address = addressCardText(order.address);
  // v474 — حالة العرض بقت لون الكارت نفسه، من غير أي نص
  return `
  <article class="card tech-open-card my-offer-card is-${esc(state.key)}" data-open-toggle="${esc(order.id)}" role="button" tabindex="0" aria-label="تفاصيل الطلب: ${esc(title)}">
    <div class="tech-open-grid">
      <div class="tech-open-col">
        <strong class="tech-open-name">${customerWhoHtml(order)}</strong>
        ${address ? `<span class="tech-open-sub">${esc(address)}</span>` : ''}
      </div>
      <div class="tech-open-col tech-open-col-end">
        <span class="tech-open-no">${noLabel}</span>
        ${title ? `<span class="tech-open-sub">${esc(title)}</span>` : ''}
      </div>
    </div>
  </article>`;
}

async function loadMyOffers() {
  const box = $('#tech-my-offers');
  if (!box || !profile) return;
  if (myOffersCache.length) paintMyOffers(myOffersCache);
  else box.innerHTML = '<p class="muted">بيتحمّل...</p>';
  const cols = 'id, order_id, price, note, status, visit_date, created_at, updated_at';
  let { data, error } = await supabase
    .from('order_offers')
    .select(cols)
    .eq('technician_id', profile.id)
    .order('updated_at', { ascending: false });
  if (error) {
    ({ data, error } = await supabase
      .from('order_offers')
      .select('id, order_id, price, note, status, visit_date, created_at')
      .eq('technician_id', profile.id)
      .order('created_at', { ascending: false }));
  }
  if (error) {
    box.innerHTML = '';
    toast(mapError(error), 'error');
    return;
  }
  const offers = data || [];
  if (!offers.length) {
    myOffersCache = [];
    paintMyOffers([]);
    return;
  }
  const orderIds = [...new Set(offers.map((o) => o.order_id).filter(Boolean))];
  const orderCols = 'id, category, service_root, service_name, answers, address, lat, lng, time_from, time_to, customer_name, customer_id, created_at, status, order_no';
  let ordersRes = await supabase.from('orders').select(orderCols).in('id', orderIds);
  if (ordersRes.error && /order_no/.test(String(ordersRes.error.message || ''))) {
    ordersRes = await supabase.from('orders').select(orderCols.replace('order_no, ', '')).in('id', orderIds);
  }
  const ordersById = new Map(((ordersRes.data) || []).map((o) => [o.id, o]));
  ordersById.forEach((o, oid) => { techOrdersByIdCache[oid] = o; });
  myOffersCache = offers.map((offer) => {
    const order = ordersById.get(offer.order_id) || null;
    return { offer, order, state: offerStateFor(offer, order) };
  }).filter((row) => !(row.order && String(row.order.status) === 'cancelled')); // v559: عرض على طلب ملغي مبيظهرش
  await loadTechCustomerProfiles(myOffersCache.map((row) => row.order && row.order.customer_id));
  paintMyOffers(myOffersCache);
}

function paintMyOffers(rows) {
  const box = $('#tech-my-offers');
  if (!box) return;
  // v495 — العرض اللي اتقبل بيفضل أخضر طول ما الطلب «قيد التنفيذ»، وأول ما الطلب يبقى
  // «تم التنفيذ» بيختفي من «عروضي» خلاص.
  const visible = (rows || []).filter((row) => !(row.state.key === 'chosen'
    && String((row.order && row.order.status) || '') === 'done'));
  setCount('#count-offers', visible.length);
  const list = visible.filter((row) => row.order);
  if (!list.length) {
    box.innerHTML = '<div class="empty">لسه مابعتتش عروض. أي عرض هتبعته هيظهر هنا بحالته.</div>';
    paintTechOfferBanner();
    return;
  }
  box.innerHTML = list.map((row) => myOfferCard(row.order, row.state)).join('');
  paintNotifStepDots();
  paintTechOfferBanner();
}

// «شاف» سطر العرض اللي ما اتقبلش: بيتخزن على الجهاز زي باقي العلامات
function lostOfferSeenKey() {
  return `fixit-offer-lost-seen:${(profile && profile.id) || 'guest'}`;
}

function readLostOfferSeen() {
  try {
    const raw = window.localStorage.getItem(lostOfferSeenKey());
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) { return {}; }
}

function writeLostOfferSeen(map) {
  try { window.localStorage.setItem(lostOfferSeenKey(), JSON.stringify(map || {})); } catch (error) { /* مش مشكلة */ }
}

function paintTechOfferBanner() {
  const btn = document.getElementById('tech-offer-banner');
  if (!btn) return;
  const seen = readLostOfferSeen();
  const lost = (myOffersCache || []).find((row) => row.order && row.state.key === 'lost' && !seen[row.offer.id]);
  if (!lost) {
    btn.classList.add('hidden');
    btn.innerHTML = '';
    delete btn.dataset.offerId;
    delete btn.dataset.orderId;
    return;
  }
  const no = lost.order.order_no ? ` (${esc(String(lost.order.order_no))})` : '';
  btn.dataset.offerId = lost.offer.id;
  btn.dataset.orderId = lost.order.id;
  btn.innerHTML = `عرضك على طلب${no} ما اتقبلش — العميل اختار فني تاني`;
  btn.classList.remove('hidden');
}

// v437 — عروض الطلبات الشغالة (قيد التنفيذ/تم التنفيذ) في خريطة لوحدها،
// عشان techOffers بتتفضّى وتتعبّى بعروض «بانتظار التنفيذ» مع كل تحميل.
let techMyOffers = {};
async function mergeTechOffers(orderIds) {
  if (!profile || !orderIds || !orderIds.length) return;
  const { data, error } = await supabase
    .from('order_offers')
    .select('id,order_id,price,note,status,visit_date')
    .eq('technician_id', profile.id)
    .in('order_id', orderIds);
  if (error) return;
  (data || []).forEach((row) => { techMyOffers[row.order_id] = row; });
}

async function loadTechOffers(orderIds) {
  techOffers = {};
  if (!profile || !orderIds || !orderIds.length) return;
  const { data, error } = await supabase
    .from('order_offers')
    .select('id,order_id,price,note,status,visit_date')
    .eq('technician_id', profile.id)
    .in('order_id', orderIds);
  if (error) return;
  // v426 — العرض المرفوض بيفضل في الكاش عشان الفني يعرف إن العميل رفضه ويعدّله.
  (data || []).forEach((row) => {
    techOffers[row.order_id] = row;
  });
}

// v426 — «شاف الرفض» بيتخزن على الجهاز زي نمط «شاف العروض» بتاع العميل.
function rejectedSeenKey() {
  return `fixit-offer-rejected-seen:${(profile && profile.id) || 'guest'}`;
}
function readRejectedSeen() {
  try {
    const raw = window.localStorage.getItem(rejectedSeenKey());
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) { return {}; }
}
function writeRejectedSeen(map) {
  try { window.localStorage.setItem(rejectedSeenKey(), JSON.stringify(map || {})); } catch (err) { /* مش مشكلة */ }
}

// v437 — «شاف الطلب» عند الفني: نفس أسلوب «شاف الرفض» بس بمفتاح منفصل،
// بيسجّل آخر إشارة اتشافت لكل طلب (قبول العميل للعرض أو رفضه) لكل مستخدم على الجهاز.
function orderSeenKey() {
  return `fixit-order-seen:${(profile && profile.id) || 'guest'}`;
}
function readOrderSeen() {
  try {
    const raw = window.localStorage.getItem(orderSeenKey());
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) { return {}; }
}
function writeOrderSeen(map) {
  try { window.localStorage.setItem(orderSeenKey(), JSON.stringify(map || {})); } catch (err) { /* مش مشكلة */ }
}

// v437 — إشارة كارت الطلب عند الفني: العميل رفض العرض، أو العميل قبل العرض (العرض بقى chosen)
function techOrderSignal(order) {
  if (!order) return '';
  const mine = techMyOffers[order.id] || techOffers[order.id];
  if (mine && mine.status === 'rejected') return `rej:${mine.updated_at || ''}`;
  if (mine && mine.status === 'chosen') return `acc:${order.id}`;
  return '';
}

// v622 — نقطة ركن الكارت (القبول/الرفض) اتشالت: النقطة مكانها الخطوة نفسها، مش ركن الكارت.
function paintTechSignalDots() {
  document.querySelectorAll('[data-open-toggle]').forEach((card) => setRatingDot(card, false));
  document.querySelectorAll('[data-tech-job-open]').forEach((card) => setRatingDot(card, false));
}

function offerFormFor(orderId) {
  return document.querySelector(`[data-offer-form="${orderId}"]`);
}

// v620 — الطلب اللي فورم عرضه مفتوح دلوقتي (بيتجاهل أي إعادة رسم لحد ما يتقفل أو يتبعت)
let offerFormOpenOrderId = '';

// قفل إرسال العرض: طلب واحد = عملية واحدة، والدوسة التانية أثناء الإرسال مبتعملش حاجة.
const pendingOffers = new Set();

// السيرفر بيرد «العرض اتبعت بالفعل» لو الطلب اتبعت قبل كده — ده نجاح مش خطأ.
function isOfferAlreadySent(error) {
  if (!error) return false;
  if (String(error.code || '') === '23505') return true;
  const raw = String(error.message || error.details || error.hint || error).toLowerCase();
  return raw.includes('بالفعل') || raw.includes('already') || raw.includes('duplicate key');
}

async function saveOffer(orderId, button) {
  lockLastTap();
  // الدوسة التانية بتترمي من هنا قبل أي انتظار، فمفيش إرسال مكرر.
  if (pendingOffers.has(orderId)) return;
  const form = offerFormFor(orderId);
  if (!form) return;
  const errBox = form.querySelector('[data-offer-error]');
  const priceEl = form.querySelector('[data-offer-price]');
  const noteEl = form.querySelector('[data-offer-note]');
  const choiceEl = form.querySelector('[data-visit-choice]');
  const price = Number(String(priceEl.value).replace(/[^0-9.]/g, ''));
  const pickedDay = choiceEl ? String(choiceEl.dataset.visitDay || '') : '';
  const visitDay = ['0', '1', '2'].includes(pickedDay) ? Number(pickedDay) : null;
  const note = noteEl.value.trim();
  setErr(errBox, '');
  if (!price || price <= 0) {
    setErr(errBox, 'اكتب السعر اللي هتاخده.');
    return;
  }
  if (visitDay === null) {
    setErr(errBox, 'اختار اليوم: انهارده ولا بكرة ولا بعده.');
    return;
  }
  // رد فعل فوري: الزرار بيتقفل ونصّه بيتغيّر قبل أي طلب للسيرفر.
  const wasPending = Boolean(techOffers[orderId] && techOffers[orderId].price);
  const prevStatus = techOffers[orderId] ? techOffers[orderId].status : '';
  const label = button ? button.textContent : '';
  pendingOffers.add(orderId);
  if (button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.textContent = 'بيبعت...';
  }
  const sentVisit = visitDateFor(visitDay);
  const payload = {
    order_id: orderId,
    technician_id: profile.id,
    price,
    note: note || null,
    status: 'pending',
    visit_date: sentVisit,
    updated_at: new Date().toISOString(),
  };
  // v628 — مفيش نت: العرض بيتسجل على الجهاز فورًا وبيترفع لوحده بعدين
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const item = enqueueSyncItem('offer', payload, []);
    techOffers[orderId] = Object.assign({ id: item.id, _queued: true }, payload);
    pendingOffers.delete(orderId);
    if (button) { button.disabled = false; button.removeAttribute('aria-busy'); button.textContent = label; }
    offerFormOpenOrderId = '';
    toast('عرضك اتسجل على الجهاز وهيترفع لما النت يرجع.');
    refreshCurrentView();
    return;
  }
  try {
    // v428 — بنطلب الصف اللي اتكتب فعلًا، عشان لو الصلاحيات منعت الكتابة منقولش «اتبعت» وهو ماتسجلش.
    let { data: savedRows, error } = await supabase.from('order_offers')
      .upsert(payload, { onConflict: 'order_id,technician_id' })
      .select('id,status,price');
    if (error && isMissingVisitColumn(error)) {
      // العمود لسه مش متضاف: العرض يتبعت عادي من غير الموعد.
      const withoutVisit = { ...payload };
      delete withoutVisit.visit_date;
      ({ data: savedRows, error } = await supabase.from('order_offers')
        .upsert(withoutVisit, { onConflict: 'order_id,technician_id' })
        .select('id,status,price'));
    }
    let alreadySent = false;
    if (error && isOfferAlreadySent(error)) {
      // اتبعت قبل كده (دوسة قديمة أو نت بطيء) — بنكمّل كنجاح ونقفل الفورم.
      error = null;
      alreadySent = true;
    }
    if (error) {
      setErr(errBox, mapError(error));
      return;
    }
    if (!alreadySent && (!savedRows || !savedRows.length)) {
      setErr(errBox, 'العرض ماتسجلش — جرّب تاني.');
      return;
    }
    // بنعرض العرض في الكارت فورًا من غير ما نستنى إعادة تحميل القايمة.
    const optimistic = {
      ...(techOffers[orderId] || {}),
      order_id: orderId,
      technician_id: profile.id,
      price,
      note: note || null,
      status: 'pending',
      visit_date: sentVisit,
      pendingSync: true,
    };
    const wasRejected = prevStatus === 'rejected';
    techOffers[orderId] = optimistic;
    // v477 — كاش «عروضي» بيتحدّث فورًا كمان، عشان التفاصيل والقايمة يعرضوا نفس الحالة الجديدة
    const offerRow = (myOffersCache || []).find((row) => row.offer && row.offer.order_id === orderId);
    if (offerRow) {
      offerRow.offer = { ...offerRow.offer, ...optimistic, pendingSync: false, status: 'pending', price, note: note || null, visit_date: sentVisit };
      offerRow.state = offerStateFor(offerRow.offer, offerRow.order);
      if (!document.getElementById('tech-my-offers').classList.contains('hidden')) paintMyOffers(myOffersCache);
    }
    if (techDetailOrderId === orderId) { offerFormOpenOrderId = ''; renderTechOrderDetail(); }
    toast(wasRejected ? 'العرض الجديد اتبعت للعميل.' : (wasPending ? 'العرض اتعدل.' : 'العرض اتبعت للعميل.'));
    // القايمة بتتحدث في الخلفية، مش في وش المستخدم.
    loadOpenOrders().catch(() => {});
    // لو القراءة رجعت من غير العرض (تأخير أو صلاحيات)، بنفضل عارضينه بدل «ابعت عرض».
    if (!techOffers[orderId] || !techOffers[orderId].price) {
      techOffers[orderId] = optimistic;
      if (techDetailOrderId === orderId) renderTechOrderDetail();
    }
  } finally {
    pendingOffers.delete(orderId);
    if (button) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      button.textContent = label;
    }
  }
}

async function withdrawOffer(orderId, button) {
  lockLastTap();
  const mine = techOffers[orderId];
  if (!mine) return;
  if (!(await appConfirm('تسحب عرضك؟ العميل مش هيشوفه.', { okText: 'سحب', cancelText: 'إلغاء' }))) return;
  button.disabled = true;
  const { error } = await supabase
    .from('order_offers')
    .update({ status: 'withdrawn', updated_at: new Date().toISOString() })
    .eq('id', mine.id)
    .eq('technician_id', profile.id);
  button.disabled = false;
  if (error) {
    toast(mapError(error), 'error');
    return;
  }
  toast('العرض اتسحب.');
  await loadOpenOrders();
}

function paintMyJobs(activeRows, doneRows) {
  const activeBox = $('#tech-active-orders');
  const doneBox = $('#tech-done-orders');
  if (!activeBox || !doneBox) return;
  setCount('#count-active', activeRows.length);
  setCount('#count-done', doneRows.length);
  const activeNos = openOrderNumbers(activeRows);
  const doneNos = openOrderNumbers(doneRows);
  activeBox.innerHTML = activeRows.length
    ? activeRows.map((o) => jobCard(o, techCustomerNames[o.customer_id], activeNos.get(o.id))).join('')
    : '<div class="empty">مفيش شغل ماسكه دلوقتي.</div>';
  doneBox.innerHTML = doneRows.length
    ? doneRows.map((o) => jobCard(o, techCustomerNames[o.customer_id], doneNos.get(o.id))).join('')
    : '<div class="empty">لسه مفيش طلبات تم تنفيذها.</div>';
  // v437 — نقطة القبول/الرفض على كروت «قيد التنفيذ»
  paintTechSignalDots();
}

async function loadMyJobs() {
  const activeBox = $('#tech-active-orders');
  const doneBox = $('#tech-done-orders');
  // اعرض المحفوظ فورًا، والتحديث بعدها.
  if (techActiveOrdersCache.length || techDoneOrdersCache.length) {
    paintMyJobs(techActiveOrdersCache, techDoneOrdersCache);
  } else {
    activeBox.innerHTML = '<p class="muted">بيتحمّل...</p>';
    doneBox.innerHTML = '<p class="muted">بيتحمّل...</p>';
  }

  const cols = 'id, category, service_root, service_name, answers, address, lat, lng, time_from, time_to, customer_name, created_at, status, customer_id, order_photos(path), order_events(from_status, to_status, created_at)';

  const [active, done, chosen] = await Promise.all([
    supabase.from('orders').select(cols).eq('technician_id', profile.id)
      .in('status', ['accepted', 'in_progress']).order('created_at', { ascending: false }).limit(50),
    supabase.from('orders').select(cols).eq('technician_id', profile.id)
      .eq('status', 'done').order('created_at', { ascending: false }).limit(50),
    // v520 — العروض اللي العميل اختارها، عشان الطلب يفضل عند الفني حتى لو technician_id مش متكتب على الطلب
    supabase.from('order_offers').select('order_id,status').eq('technician_id', profile.id).eq('status', 'chosen'),
  ]);

  const activeRows = active.data || [];
  const doneRows = done.data || [];

  if (active.error || done.error) {
    activeBox.innerHTML = '';
    doneBox.innerHTML = '';
    toast(mapError(active.error || done.error), 'error');
    return;
  }

  // v520 — لو العميل قبل عرض الفني والطلب مش جاي في القايمتين (technician_id مش متسجّل عليه)،
  // بنجيب الطلبات دي من العروض المختارة، فمفيش طلب بيختفي من عند الفني بعد القبول.
  const seenIds = new Set(activeRows.concat(doneRows).map((o) => String(o.id)));
  const chosenIds = [...new Set((chosen && chosen.data ? chosen.data : [])
    .map((row) => String(row.order_id || ''))
    .filter((id) => id && !seenIds.has(id)))];
  if (chosenIds.length) {
    const { data: extraRows, error: extraError } = await supabase
      .from('orders')
      .select(cols)
      .in('id', chosenIds)
      .in('status', ['accepted', 'in_progress', 'done'])
      .order('created_at', { ascending: false });
    if (!extraError && extraRows) {
      extraRows.forEach((order) => {
        if (order.status === 'done') doneRows.push(order);
        else activeRows.push(order);
      });
      const byNewest = (a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0);
      activeRows.sort(byNewest);
      doneRows.sort(byNewest);
    }
  }

  // الصور والأسماء والتقييمات بتيجي مع بعض بدل ما يستنوا ورا بعض.
  await Promise.all([
    collectPhotoUrls(activeRows.concat(doneRows)),
    loadProfileNames(activeRows.concat(doneRows).map((o) => o.customer_id)).then((names) => { techCustomerNames = names; }),
    loadTechRatedOrders(doneRows.map((o) => o.id)),
    mergeTechOffers(activeRows.map((o) => o.id)),
  ]);
  techActiveOrdersCache = activeRows;
  techDoneOrdersCache = doneRows;
  paintMyJobs(activeRows, doneRows);
  // v433 — لو صفحة تفاصيل طلب مفتوحة، بتتحدث بعد أي إجراء (بدأت/خلصت/تقييم)
  if (techDetailOrderId) renderTechOrderDetail();
  // مفيش فتح تلقائي لشيت التقييم، والنقط بتحسب من البيانات بعد التحميل.
  refreshRatingDots();
}

function renderSpecialtiesForm() {
  // خانة «التخصصات» اتشالت من «حسابي»، فالفورم بقى مش موجود
  if (!$('#tech-specialties')) return;
  const mine = profile.specialties || [];
  const choices = specialtyChoices();
  if (!choices.length) {
    $('#tech-specialties').innerHTML = '<p class="muted">بيتحمّل...</p>';
    return;
  }
  $('#tech-specialties').innerHTML = choices.map((c) => (
    `<label class="chk"><input type="checkbox" value="${esc(c.slug)}"${mine.includes(c.slug) ? ' checked' : ''}> ${esc(c.name)}</label>`
  )).join('');
  const names = mine.map((slug) => (choices.find((c) => c.slug === slug) || {}).name || slug);
  $('#tech-specialties-current').textContent = names.length ? names.join('، ') : 'مفيش تخصص محدد';
}

async function saveSpecialties(event) {
  lockLastTap();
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
  finish: 'تمام، الطلب اتقفل كمكتمل.',
  cancel: 'الطلب اتلغى.',
};

const ACTION_STATUS = { accept: 'accepted', finish: 'done', cancel: 'cancelled' };

// بنعدّل الطلب محليًا ونعيد رسم الكارت فورًا، والسيرفر بيتزامن في الخلفية.
function applyOrderLocally(id, status, extra) {
  const key = String(id);
  const pool = [techActiveOrdersCache, techDoneOrdersCache, techOpenOrdersCache, customerOrders];
  let rec = null;
  pool.forEach((list) => { const hit = list.find((o) => String(o.id) === key); if (hit && !rec) rec = hit; });
  if (!rec) return;
  rec = { ...rec, status, ...(extra || {}) };
  techActiveOrdersCache = techActiveOrdersCache.filter((o) => String(o.id) !== key);
  techDoneOrdersCache = techDoneOrdersCache.filter((o) => String(o.id) !== key);
  techOpenOrdersCache = techOpenOrdersCache.filter((o) => String(o.id) !== key);
  if (status === 'accepted' || status === 'in_progress') techActiveOrdersCache = [rec, ...techActiveOrdersCache];
  else if (status === 'done') techDoneOrdersCache = [rec, ...techDoneOrdersCache];
  else if (status === 'open') techOpenOrdersCache = [rec, ...techOpenOrdersCache];
  customerOrders = customerOrders.map((o) => (String(o.id) === key ? rec : o));
  if (profile && profile.role === 'technician') {
    paintOpenOrders(techOpenOrdersCache);
    paintMyJobs(techActiveOrdersCache, techDoneOrdersCache);
  } else {
    paintCustomerOrders(customerOrders);
  }
  if (detailOrderId === key) renderOrderDetail();
  if (techDetailOrderId === key) renderTechOrderDetail();
}

// v560: ملفات صور الطلب بتتشال من Storage API (ملف يتيمه مش مشكلة، فالفشل بيتجاهل)
async function deleteOrderPhotoFiles(paths) {
  const list = (paths || []).filter(Boolean);
  if (!list.length) return;
  try {
    await supabase.storage.from(PHOTO_BUCKET).remove(list);
  } catch (e) { /* تجاهل */ }
}

// v559: الطلب الملغي بيتمسح من الداتابيز، فبنشيله من الكاش المحلي كمان
function removeOrderLocally(id) {
  const key = String(id);
  customerOrders = (customerOrders || []).filter((o) => String(o.id) !== key);
  techActiveOrdersCache = (techActiveOrdersCache || []).filter((o) => String(o.id) !== key);
  techDoneOrdersCache = (techDoneOrdersCache || []).filter((o) => String(o.id) !== key);
  techOpenOrdersCache = (techOpenOrdersCache || []).filter((o) => String(o.id) !== key);
  if (profile && profile.role === 'technician') {
    paintOpenOrders(techOpenOrdersCache);
    paintMyJobs(techActiveOrdersCache, techDoneOrdersCache);
  } else {
    paintCustomerOrders(customerOrders);
  }
}

async function runAction(action, id, button) {
  lockLastTap();
  // v559: الإلغاء بقى مسح نهائي، فالتأكيد بيقول كده
  if (action === 'cancel' && !(await appConfirm('متأكد إنك عايز تلغي الطلب؟ الطلب هيتمسح خالص ومش هيرجع.'))) return;
  // v556: الاعتذار مش إلغاء — بنسأل بنفس المعنى الجديد
  if (action === 'apologize' && !(await appConfirm('متأكد إنك عايز تعتذر عن الطلب؟ الطلب هيرجع مفتوح للفنيين تاني.'))) return;
  button.disabled = true;
  // v637 — عند الفني: الشاشة بتتغيّر في نفس اللحظة والنداء للسيرفر بعده.
  // «خلصت شغل» بتقفل صفحة الطلب على طول وترجع للقايمة، ولو السيرفر رفض بنرجّع الحالة.
  const optimisticTech = (action === 'finish' || action === 'start' || action === 'apologize');
  let prevTechStatus = '';
  if (optimisticTech) {
    const known = techOrderById(id) || {};
    prevTechStatus = String(known.status || 'accepted');
    if (action === 'finish') {
      const dv = document.getElementById('tech-order-detail-view');
      if (dv) dv.classList.add('hidden');
      const card = techOrdersCardEl();
      if (card) card.classList.remove('hidden');
    }
    applyOrderLocally(id, action === 'apologize' ? 'open' : (action === 'finish' ? 'done' : 'in_progress'));
    // v641 — مودال «قيّم العميل» بيفتح في نفس لحظة الدوسة على «خلصت شغل»،
    // والنداء للسيرفر بيمشي في الخلفية.
    if (action === 'finish' && !techRatedOrders.has(String(id))) {
      openRatingSheet('technician', Object.assign({}, known, { id, status: 'done' }));
    }
  }
  const revertTech = () => { if (optimisticTech && prevTechStatus) applyOrderLocally(id, prevTechStatus); };
  // v559: إلغاء العميل = مسح الطلب وكل اللي متعلق بيه من الداتابيز
  if (action === 'cancel') {
    // v560: الصور بتتشال من الستوريج الأول، وبعدها النداء بيرجّع أي مسارات فاتت
    const known = (customerOrders || []).find((o) => String(o.id) === String(id)) || {};
    const prePaths = (known.order_photos || []).map((p) => (p && p.path) || '').filter(Boolean);
    await deleteOrderPhotoFiles(prePaths);
    const { data, error } = await supabase.rpc('customer_delete_order', { p_order_id: id });
    if (error) {
      const raw = String((error && error.message) || '');
      if (raw.includes('offer_already_accepted')) toast('الطلب عليه عرض مقبول، مش هينفع يتمسح.', 'error');
      else if (raw.includes('order_not_open')) toast('الطلب اتقبل من فني، مش هينفع يتمسح.', 'error');
      else if (raw.includes('not_your_order')) toast('الطلب ده مش بتاعك.', 'error');
      else toast(mapError(error), 'error');
      button.disabled = false;
      return;
    }
    const res = (data && typeof data === 'object') ? data : {};
    const extraPaths = (res.paths || []).filter((p) => p && !prePaths.includes(p));
    if (extraPaths.length) await deleteOrderPhotoFiles(extraPaths);
    const warns = Array.isArray(res.warnings) ? res.warnings : [];
    toast(warns.length ? 'الطلب اتمسح، بس فيه بيانات مامسحتش.' : 'الطلب اتمسح.');
    removeOrderLocally(id);
    showHomePart('orders');
    refreshCurrentView();
    return;
  }
  // v621 — «خلصت شغل» على طلب لسه مقبول: السيرفر بيرفض finish قبل in_progress (BAD_STATUS)،
  // فبنعدّي خطوة البدء جوه نفس الدوسة، من غير أي واجهة ولا رسالة ولا إشعار.
  // v640 — القرار «نبدأ الأول ولا لأ» بياخد الحالة اللي كانت قبل التعديل المحلي (v637 بتحط
  // done على الشاشة قبل النداء)، مش الحالة بعد التعديل. قبل كده كان بيعدّي خطوة البدء
  // والسيرفر يرفض «خلصت» بـBAD_STATUS والطلب يفضل زي ما هو.
  if (action === 'finish') {
    const knownStatus = String(prevTechStatus || (techOrderById(id) || {}).status || '');
    if (knownStatus === 'accepted') {
      const { error: startError } = await supabase.rpc('transition_order', { p_order_id: id, p_action: 'start' });
      // «بدأ خلاص» مش خطأ: بنكمل على «خلصت» على طول.
      if (startError && !String((startError && startError.message) || '').includes('BAD_STATUS')) {
        revertTech();
        toast(mapError(startError), 'error');
        button.disabled = false;
        return;
      }
    }
  }
  let { error } = action === 'apologize'
    ? await supabase.rpc('tech_apologize', { p_order_id: id })
    : await supabase.rpc('transition_order', { p_order_id: id, p_action: action });
  // v640 — لو الشاشة كان عندها صف قديم، «خلصت» بترجع BAD_STATUS: بنبدأ الطلب ونعيد «خلصت»
  // مرة واحدة قبل ما نطلّع أي رسالة للمستخدم.
  if (error && action === 'finish' && String((error && error.message) || '').includes('BAD_STATUS')) {
    try { await supabase.rpc('transition_order', { p_order_id: id, p_action: 'start' }); } catch (e) { /* بدأ خلاص */ }
    ({ error } = await supabase.rpc('transition_order', { p_order_id: id, p_action: 'finish' }));
  }
  if (error) {
    revertTech();
    const rawMsg = String((error && error.message) || '');
    if (action === 'apologize' && rawMsg.includes('order_not_active')) toast('الطلب مش في حالة تسمح بالاعتذار.', 'error');
    else if (action === 'apologize' && rawMsg.includes('not_your_order')) toast('الطلب ده مش بتاعك.', 'error');
    else toast(mapError(error), 'error');
    button.disabled = false;
    return;
  }
  if (action === 'apologize') {
    toast('اتعذرت عن الطلب. الطلب رجع مفتوح للفنيين.');
    applyOrderLocally(id, 'open', { technician_id: null, accepted_at: null, started_at: null });
    refreshCurrentView();
    return;
  }
  toast(ACTION_SUCCESS[action] || 'تمام.');
  applyOrderLocally(id, ACTION_STATUS[action] || 'open');
  // v559: بعد الإلغاء الطلب بقى مش في القايمة، فبنقفل شاشة التفاصيل ونرجع للطلبات
  if (action === 'cancel') showHomePart('orders');
  // v547 — بعد «خلصت» شيت تقييم العميل بيفتح على طول: إجباري وميقفلش غير بالإرسال
  if (action === 'finish') {
    const order = techOrderById(id) || { id };
    // v641 — الشيت بيكون مفتوح خلاص من لحظة الدوسة، فمبنعملهوش rebuild
    const alreadyOpen = !!(rateSheet && rateSheet.role === 'technician'
      && String((rateSheet.order || {}).id) === String(id) && document.getElementById('rate-sheet'));
    if (!alreadyOpen && !techRatedOrders.has(String(order.id))) {
      openRatingSheet('technician', { ...order, id: order.id, status: 'done' });
    }
  }
  // تحديث واحد في الخلفية بدل إعادة تحميل قايمتين كاملتين في وش المستخدم.
  refreshCurrentView();
}

function refreshCurrentView() {
  if (!profile) return;
  if (profile.role === 'technician') {
    loadOpenOrders().catch(() => {});
    loadMyJobs().catch(() => {});
  } else {
    loadCustomerOrders().catch(() => {});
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
    // v602 — من غير كاش للسكربت: أي نسخة قديمة من sw.js (من غير استقبال push)
    // بتتبدّل على طول، مش تفضل متخزنة على الجهاز.
    swRegistration = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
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
  const rowPayload = {
    user_id: profile.id,
    endpoint: json.endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    created_at: new Date().toISOString(),
  };
  let { error } = await supabase.from('push_subscriptions').upsert(rowPayload, { onConflict: 'user_id,endpoint' });
  if (error) {
    // v602 — لو الـupsert اترفض (قيد مختلف على الجدول)، بنمسح صف الجهاز ونكتبه من جديد.
    await supabase.from('push_subscriptions').delete().eq('user_id', profile.id).eq('endpoint', json.endpoint);
    const retry = await supabase.from('push_subscriptions').insert(rowPayload);
    error = retry.error;
  }
  if (error) {
    if (!silent) toast(mapError(error), 'error');
    return false;
  }
  // نفس الجهاز يستقبل إشعارات الحسابين (عميل وفني) لو الاتنين مسجلين
  try {
    const other = currentMode() === 'technician' ? clientCustomer : clientTech;
    if (other && other !== supabase) {
      const { data: { session: otherSession } } = await other.auth.getSession();
      if (otherSession && otherSession.user) {
        await other.from('push_subscriptions').upsert({
          user_id: otherSession.user.id,
          endpoint: json.endpoint,
          p256dh: keys.p256dh,
          auth: keys.auth,
          created_at: new Date().toISOString(),
        }, { onConflict: 'user_id,endpoint' });
      }
    }
  } catch (e) { /* مش مشكلة */ }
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
  const toggle = $('#account-notifs');
  if (!toggle) return;

  const supported = PUSH_SUPPORT.usable;
  const permission = PUSH_SUPPORT.hasApi ? Notification.permission : 'default';
  const subscription = supported && permission === 'granted' ? await currentPushSubscription() : null;
  const on = Boolean(subscription) && permission === 'granted';

  toggle.textContent = on ? 'إيقاف' : 'تشغيل';
  toggle.classList.toggle('is-on', on);
  toggle.dataset.on = on ? '1' : '0';
}

// v602 — الإذن بيتطلب من لمسة المستخدم: كروم بيمنع طلب الإذن من غير لمسة،
// وكان الاشتراك ما بيتسجلش خالص، فمفيش أي push بيوصل والتطبيق مقفول.
let pushAsked = false;
async function askPushOnce() {
  if (pushAsked) return;
  if (!profile || !PUSH_SUPPORT.usable) return;
  if (!('Notification' in window)) return;
  if (Notification.permission !== 'default') {
    await syncPushOnBoot().catch(() => {});
    renderPushState().catch(() => {});
    return;
  }
  pushAsked = true;
  try {
    const permission = await Notification.requestPermission();
    if (permission === 'granted') {
      await subscribePush(true);
    } else if (permission === 'default') {
      // المتصفح ما عرضش الإذن (محتاج لمسة) — بنفكّ القفل ونحاول في اللمسة الجاية.
      pushAsked = false;
    }
  } catch (error) {
    // المستخدم رفض أو المتصفح مش سامح — الزرار في حسابي بيفضل شغال.
  }
  renderPushState().catch(() => {});
}

// v602 — أول لمسة من المستخدم بتطلب إذن الإشعارات (كروم بيشترط لمسة حقيقية).
let pushGestureBound = false;
function bindPushGesture() {
  if (pushGestureBound) return;
  pushGestureBound = true;
  const tryAsk = () => {
    if (!profile) return;
    if (typeof Notification === 'undefined') return;
    if (Notification.permission !== 'default') return;
    askPushOnce().catch(() => {});
  };
  document.addEventListener('click', tryAsk, true);
  document.addEventListener('touchend', tryAsk, true);
}

async function subscribePush(silent = false) {
  if (!profile) return false;
  if (!PUSH_SUPPORT.usable) {
    if (!silent) toast(pushHint(), 'error');
    return false;
  }
  const publicKey = await getVapidPublicKey();
  if (!publicKey) {
    if (!silent) toast('الإشعارات لسه مش متظبطة على السيرفر. جرّب تاني بعد شوية.', 'error');
    return false;
  }
  const registration = await readyRegistration();
  if (!registration) {
    if (!silent) toast('الإشعارات مش جاهزة على المتصفح ده. اعمل تحديث للصفحة وجرب تاني.', 'error');
    return false;
  }
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
  }
  const saved = await savePushSubscription(subscription, silent);
  await renderPushState();
  if (saved && !silent) toast('الإشعارات اتفعلت.');
  return Boolean(saved);
}

async function enablePush() {
  if (!profile) return;
  if (!PUSH_SUPPORT.usable) {
    toast(pushHint(), 'error');
    await renderPushState();
    return;
  }
  const toggle = $('#account-notifs');
  if (toggle) toggle.disabled = true;
  try {
    const permission = Notification.permission === 'granted'
      ? 'granted'
      : await Notification.requestPermission();
    if (permission !== 'granted') {
      await renderPushState();
      toast('الإشعارات لسه مقفولة. لازم تسمح للمتصفح الأول.', 'error');
      return;
    }
    await subscribePush();
  } catch (error) {
    toast('مش قادر أفعّل الإشعارات على المتصفح ده.', 'error');
  } finally {
    if (toggle) toggle.disabled = false;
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
  if (!profile) return;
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
// v554: رقم الطلب (orders.order_no) لكل إشعار — بيتجاب مرة واحدة ويتخزن
let notifOrderNos = {};

function notifAudience(row) {
  const raw = String(row && row.audience || '').toLowerCase();
  if (raw === 'tech' || raw === 'technician') return 'tech';
  if (raw === 'cust' || raw === 'customer') return 'cust';
  return currentMode() === 'technician' ? 'tech' : 'cust';
}

// v553: العنوان في الإشعار = اسم الحدث بس. أي تفاصيل بعد الشرطة («الطلب خلص — طلب شبكة هوائي»)
// بتتشال من العرض، ومش بنغيّر صف الداتابيز نفسه.
function notifShortTitle(raw) {
  const full = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!full) return '';
  const parts = full.split(/\s*(?:—|–)\s*|\s+-\s+/);
  const head = (parts[0] || '').trim();
  return head || full;
}

async function loadNotifOrderNos(rows) {
  const ids = [...new Set((rows || []).map((r) => (r && r.order_id ? String(r.order_id) : '')).filter(Boolean))]
    .filter((id) => !(id in notifOrderNos));
  if (!ids.length) return false;
  let data = [];
  try {
    const res = await supabase.from('orders').select('id, order_no').in('id', ids);
    if (res.error) {
      ids.forEach((id) => { notifOrderNos[id] = null; });
      return false;
    }
    data = res.data || [];
  } catch (e) {
    ids.forEach((id) => { notifOrderNos[id] = null; });
    return false;
  }
  data.forEach((o) => {
    notifOrderNos[String(o.id)] = (o.order_no == null || o.order_no === '') ? null : String(o.order_no);
  });
  ids.forEach((id) => { if (!(id in notifOrderNos)) notifOrderNos[id] = null; });
  return true;
}

function notifOrderNo(row) {
  if (!row) return '';
  if (row.order_no != null && row.order_no !== '') return String(row.order_no);
  const id = row.order_id ? String(row.order_id) : '';
  const val = id ? notifOrderNos[id] : null;
  return val == null ? '' : String(val);
}

function notifTitleHtml(row) {
  return `<span class="notif-title-text">${esc(notifShortTitle(row.title))}</span>`;
}

// v555: رقم الطلب بيقف على شمال الأيقونة على طول، قبل العنوان
function notifNoHtml(row) {
  const no = notifOrderNo(row);
  return no ? `<span class="notif-no">(${esc(no)})</span>` : '';
}

function notifAudBadge(aud) {
  const tech = aud === 'tech';
  const path = tech
    ? '<path d="M14.5 3.5a4.6 4.6 0 0 0-5.9 5.9L3.5 14.5l6 6 5.1-5.1a4.6 4.6 0 0 0 5.9-5.9l-2.9 2.9-2.6-2.6z"/>'
    : '<circle cx="12" cy="8" r="3.4"/><path d="M5.2 20.2a6.8 6.8 0 0 1 13.6 0"/>';
  return `<span class="notif-aud ${tech ? 'is-tech' : 'is-cust'}" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${path}</svg></span>`;
}

function notifItemHtml(row) {
  const unread = !row.read_at;
  const aud = notifAudience(row);
  return `
    <div class="notif-item is-tappable ${unread ? 'is-unread' : ''} ${aud === 'tech' ? 'is-tech' : 'is-cust'}" data-notif-id="${esc(row.id)}" role="button" tabindex="0" aria-label="${esc(notifShortTitle(row.title))}">
      <div class="notif-item-top">
        ${notifAudBadge(aud)}
        ${notifNoHtml(row)}
        ${unread ? '<span class="notif-dot" aria-label="إشعار جديد"></span>' : ''}
        <strong>${notifTitleHtml(row)}</strong>
        <span class="notif-when">${esc(fmtRelative(row.created_at))}</span>
      </div>
      <span class="notif-go" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 6-6 6 6 6"/></svg></span>
    </div>`;
}

function renderNotifs() {
  // v265: شيلنا كلمة «عميل/فني» — الجرن بيعرض إشعارات العميل والفني مع بعض
  const chip = $('#notif-role-chip');
  if (chip) chip.classList.add('hidden');
  const badge = $('#bell-count');
  if (badge) {
    const unread = notifications.filter((row) => !row.read_at && notifAudience(row) === (currentMode() === 'technician' ? 'tech' : 'cust')).length;
    badge.textContent = unread > 9 ? '9+' : String(unread);
    badge.classList.toggle('hidden', unread === 0);
  }
  const list = $('#notif-list');
  if (!list) return;
  const curAudList = currentMode() === 'technician' ? 'tech' : 'cust';
  // v286: الجرن بيعرض غير المقروء بس — أي إشعار يتقرأ يختفي منه
  const mine = notifications.filter((row) => notifAudience(row) === curAudList && !row.read_at);
  if (!mine.length) {
    list.innerHTML = notifError
      ? '<p class="muted notif-empty">مش قادر أجيب الإشعارات دلوقتي. جرّب تحديث الصفحة.</p>'
      : '<p class="muted notif-empty">مفيش إشعارات جديدة.</p>';
    return;
  }
  list.innerHTML = mine.map(notifItemHtml).join('');
}

// v286: «كل الإشعارات» جوّه حسابي — كل الإشعارات، تحديد، وحذف يدوي
let notifSelection = new Set();

function notifPickHtml(row) {
  const aud = notifAudience(row);
  const unread = !row.read_at;
  const checked = notifSelection.has(row.id) ? ' checked' : '';
  return `
    <label class="notif-pick ${unread ? 'is-unread' : ''} ${aud === 'tech' ? 'is-tech' : 'is-cust'}">
      <input class="notif-check" type="checkbox" value="${esc(row.id)}"${checked}>
      <span class="notif-pick-body">
        <span class="notif-pick-top">
          ${notifAudBadge(aud)}
          ${notifNoHtml(row)}
          ${unread ? '<span class="notif-dot" aria-label="إشعار جديد"></span>' : ''}
          <strong>${notifTitleHtml(row)}</strong>
          <span class="notif-when">${esc(fmtRelative(row.created_at))}</span>
        </span>
      </span>
    </label>`;
}

function renderAllNotifs() {
  const list = $('#notif-all-list');
  if (!list) return;
  const live = new Set(notifications.map((row) => row.id));
  [...notifSelection].forEach((id) => { if (!live.has(id)) notifSelection.delete(id); });
  if (!notifications.length) {
    list.innerHTML = notifError
      ? '<p class="muted notif-empty">مش قادر أجيب الإشعارات دلوقتي. جرّب تحديث الصفحة.</p>'
      : '<p class="muted notif-empty">مفيش إشعارات.</p>';
  } else {
    list.innerHTML = notifications.map(notifPickHtml).join('');
  }
  const del = $('#notif-all-delete');
  if (del) {
    const n = notifSelection.size;
    del.disabled = n === 0;
    del.textContent = n ? `حذف المحدد (${n})` : 'حذف المحدد';
  }
  const sel = $('#notif-all-select');
  if (sel) {
    const all = notifications.length > 0 && notifSelection.size === notifications.length;
    sel.textContent = all ? 'إلغاء التحديد' : 'تحديد الكل';
  }
}

function onNotifPick(event) {
  const box = event.target.closest('.notif-check');
  if (!box) return;
  if (box.checked) notifSelection.add(box.value);
  else notifSelection.delete(box.value);
  renderAllNotifs();
}

function toggleSelectAllNotifs() {
  if (notifications.length && notifSelection.size === notifications.length) {
    notifSelection = new Set();
  } else {
    notifSelection = new Set(notifications.map((row) => row.id));
  }
  renderAllNotifs();
}

async function deleteSelectedNotifs() {
  lockLastTap();
  const ids = [...notifSelection];
  if (!ids.length) return;
  if (!(await appConfirm(`تحذف ${ids.length} إشعار؟`, { okText: 'حذف', cancelText: 'إلغاء' }))) return;
  const rows = notifications.filter((row) => ids.includes(row.id));
  const buckets = { cust: [], tech: [] };
  rows.forEach((row) => buckets[notifAudience(row)].push(row.id));
  const clients = { cust: clientCustomer || supabase, tech: clientTech || supabase };
  for (const aud of ['cust', 'tech']) {
    if (!buckets[aud].length) continue;
    const client = clients[aud];
    if (!client) continue;
    const { error } = await client.from('notifications').delete().in('id', buckets[aud]);
    if (error) {
      toast(mapError(error), 'error');
      return;
    }
  }
  notifications = notifications.filter((row) => !ids.includes(row.id));
  notifSelection.clear();
  renderNotifs();
  renderAllNotifs();
}

const NOTIF_COLS = 'id,title,body,kind,order_id,read_at,created_at';

let notifError = false;

// v622 — أي صف قديم من نوع «الفني بدأ الشغل» بيتجاهل تمامًا: الخطوة دي مش موجودة،
// فمش هيعد في الجرس ولا في العدّاد ولا هيرسم نقطة على أي خطوة.
const STALE_START_NOTIF_TITLE = 'الفني بدأ الشغل';

async function fetchNotifBucket(client, audience) {
  if (!client) return { rows: [], ok: false };
  try {
    const { data, error } = await client
      .from('notifications')
      .select(NOTIF_COLS)
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) return { rows: [], ok: false };
    return {
      rows: (data || [])
        .filter((row) => notifShortTitle(row && row.title) !== STALE_START_NOTIF_TITLE)
        .map((row) => ({ ...row, audience })),
      ok: true,
    };
  } catch (e) {
    return { rows: [], ok: false };
  }
}

// v545: الجرس بيعرض إشعارات الحساب اللي داخل بيه بس — الفني لوحده والعميل لوحده
async function loadNotifications() {
  if (!profile) return;
  // v622 — فرصة تانية لأي قراءة ماوصلتش للسيرفر قبل كده
  flushPendingReads();
  const primaryAud = currentMode() === 'technician' ? 'tech' : 'cust';
  const primary = await fetchNotifBucket(supabase, primaryAud);
  notifications = primary.rows;
  paintNotifStepDots();
  paintOfferDots();
  notifError = !primary.ok;
  renderNotifs();
  renderAllNotifs();
  // v554: أرقام الطلبات بتيجي بعد الرسم الأول، وبعدها بنرسم تاني
  const gotNos = await loadNotifOrderNos(notifications);
  if (gotNos) {
    renderNotifs();
    renderAllNotifs();
  }
}

function openNotifs() {
  $('#notif-drawer').classList.remove('hidden');
  loadNotifications();
}

function closeNotifs() {
  $('#notif-drawer').classList.add('hidden');
}

async function markAllNotifsRead() {
  lockLastTap();
  const ids = notifications.filter((row) => !row.read_at).map((row) => row.id);
  if (!ids.length) {
    closeNotifs();
    return;
  }
  const stamp = new Date().toISOString();
  const clients = [...new Set([clientCustomer, clientTech, supabase].filter(Boolean))];
  for (const c of clients) {
    const { error } = await c.from('notifications').update({ read_at: stamp }).in('id', ids);
    if (error && c === supabase) {
      toast(mapError(error), 'error');
      return;
    }
  }
  notifications = notifications.map((row) => (row.read_at ? row : { ...row, read_at: stamp }));
  renderNotifs();
  paintNotifStepDots();
  closeNotifs();
}

// v282: الضغط على الإشعار يعلّمه مقروء ويفتح مكانه
// v608 — بنعلّم كل إشعارات نفس الطلب مقروءة، مش الإشعار اللي اتلمس بس،
// عشان النقطة الحمرا تختفي من الخطوة على طول وماتفضلش معلّقة على إشعار قديم.
function unreadIdsForOrder(orderId) {
  if (!orderId) return [];
  return (notifications || [])
    .filter((n) => !n.read_at && n.order_id && String(n.order_id) === String(orderId))
    .map((n) => n.id);
}

function applyLocalRead(ids, stamp) {
  if (!ids || !ids.length) return;
  notifications = notifications.map((n) => (ids.includes(n.id) ? { ...n, read_at: stamp } : n));
  renderNotifs();
  paintNotifStepDots();
}

// v612 — التحديث بيتبعت من عميل الحساب اللي انت داخل بيه الأول، وبنشوف الصفوف
// اللي اتحدّثت فعلاً (مش بس «مفيش خطأ»)، عشان مايحصلش «نجاح وهمي» على حساب تاني.
function pushReadToServer(ids, stamp) {
  if (!ids || !ids.length) return Promise.resolve(false);
  const clients = [...new Set([supabase, clientCustomer, clientTech].filter(Boolean))];
  return (async () => {
    for (const c of clients) {
      try {
        const { data, error } = await c
          .from('notifications')
          .update({ read_at: stamp })
          .in('id', ids)
          .select('id');
        if (!error && Array.isArray(data) && data.length) return true;
        if (!error && !Array.isArray(data)) return true;   // عميل بسيط بيرجع بدون صفوف
      } catch (e) { /* جرّب العميل اللي بعده */ }
    }
    return false;
  })().catch(() => false);
}

// فتح الطلب نفسه = الإشعارات بتاعته اتشافت
function markOrderNotifsRead(orderId) {
  markOfferSeen(orderId);
  const ids = unreadIdsForOrder(orderId);
  if (!ids.length) return;
  const stamp = new Date().toISOString();
  applyLocalRead(ids, stamp);
  pushReadWithRetry(ids, stamp);
}

async function markNotifRead(id) {
  const row = notifications.find((item) => item.id === id);
  if (!row) return;
  const stamp = new Date().toISOString();
  const ids = [...new Set([id, ...unreadIdsForOrder(row.order_id)])]
    .filter((nid) => {
      const target = notifications.find((n) => n.id === nid);
      return !target || !target.read_at;
    });
  applyLocalRead(ids, stamp);
  pushReadWithRetry(ids, stamp);
}

function notifTabGuess(row) {
  const t = String((row && row.title) || '');
  if (t.indexOf('جديد') !== -1) return 'open';
  if (t.indexOf('اتلغى') !== -1 || t.indexOf('خلص') !== -1) return 'done';
  return 'active';
}

async function orderStatusQuick(id) {
  if (!id) return '';
  try {
    const query = supabase.from('orders').select('status').eq('id', id).maybeSingle();
    const res = await Promise.race([
      query,
      new Promise((resolve) => setTimeout(() => resolve({ data: null }), 900)),
    ]);
    return (res && res.data && res.data.status) || '';
  } catch (e) {
    return '';
  }
}

async function refineTechTab(row) {
  if (!row || !row.order_id) return;
  const status = await orderStatusQuick(row.order_id);
  if (!status) return;
  const tab = status === 'accepted' || status === 'in_progress'
    ? 'active'
    : (status === 'done' ? 'done' : 'open');
  if (tab === notifTabGuess(row)) return;
  if (!isTechScreen()) return;
  applyTechTab(tab);
}

function openNotifTarget(row) {
  const side = currentMode() === 'technician' ? 'tech' : 'cust';
  closeNotifs();
  if (side === 'tech') {
    const tab = notifTabGuess(row);
    showView('technician-view');
    applyTechTab(tab);
    pushNav(`tech:${tab}`);
    const techStep = notifStepIndex(row);
    // v606 — بنستنى الطلب يبقى محمّل، وبعدها بنفتحه على الخطوة بتاعة الإشعار
    const openTarget = (tries) => {
      if (!row || !row.order_id) return;
      const known = typeof techOrderById === 'function' && techOrderById(row.order_id);
      if (!known && tries < 12) { setTimeout(() => openTarget(tries + 1), 250); return; }
      if (typeof openTechOrderDetail === 'function') {
        openTechOrderDetail(row.order_id, techStep === null ? undefined : techStep);
      }
    };
    Promise.all([
      typeof loadOpenOrders === 'function' ? loadOpenOrders().catch(() => {}) : null,
      typeof loadMyJobs === 'function' ? loadMyJobs().catch(() => {}) : null,
    ]).then(() => openTarget(0)).catch(() => openTarget(0));
    refineTechTab(row).catch(() => {});
  } else {
    showView('customer-view');
    // v606 — الإشعار بيفتح الطلب على الخطوة اللي عليها النقطة
    const custStep = notifStepIndex(row);
    if (row && row.order_id) {
      const targetId = String(row.order_id);
      const stepArg = custStep === null ? undefined : custStep;
      const doOpen = () => openOrderDetail(row.order_id, stepArg);
      // v607 — مش بنفتح غير بعد ما تحميل الطلبات يخلص، وإلا الريفريش بيرجّع القايمة
      // فوق الفتحة والطلب ما بيفتحش (ده اللي كان بيحصل عند العميل).
      const waitAndOpen = (tries) => {
        const known = (customerOrders || []).some((o) => String(o.id) === targetId);
        if (!known && tries < 16) { setTimeout(() => waitAndOpen(tries + 1), 250); return; }
        doOpen();
        // لو حصل ريفريش تاني بعد الفتحة ورجّع القايمة، بنفتح الطلب مرة كمان
        setTimeout(() => {
          if (String(detailOrderId) !== targetId) doOpen();
        }, 800);
      };
      loadCustomerOrders().catch(() => {}).then(() => waitAndOpen(0));
    } else {
      showHomePart('orders');
    }
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function onNotifTap(event) {
  const item = event.target.closest('[data-notif-id]');
  if (!item) return;
  const id = item.dataset.notifId;
  const row = notifications.find((n) => n.id === id);
  markNotifRead(id).catch(() => {});
  openNotifTarget(row);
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

  setErr(errorBox, '');
  if (title.length < 2 || body.length < 2) {
    setErr(errorBox, 'اكتب عنوان ورسالة.');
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
      setErr(errorBox, (result && result.error === 'not_admin')
        ? 'الحساب ده مش أدمن.'
        : 'الارسال مكنش ناجح، جرب تاني.');
      return;
    }
    toast(`اتبعت لـ ${result.users} حساب — ${result.sent} إشعار وصل.`);
    $('#broadcast-title').value = '';
    $('#broadcast-body').value = '';
  } catch (error) {
    setErr(errorBox, 'الشبكة مش مظبوطة، جرب تاني.');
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
  const isSignup = name === 'signup';
  const isProfile = name === 'profile';
  const isTechSignup = name === 'techsignup';
  const tabIn = $('#tab-signin');
  const tabUp = $('#tab-signup');
  if (tabIn) tabIn.classList.toggle('active', isSignin);
  if (tabUp) tabUp.classList.toggle('active', isSignup || isProfile || isTechSignup);
  $('#pane-signin').classList.toggle('hidden', !isSignin);
  const paneUp = $('#pane-signup');
  if (paneUp) paneUp.classList.toggle('hidden', !isSignup);
  const paneProfile = $('#pane-profile');
  if (paneProfile) paneProfile.classList.toggle('hidden', !isProfile);
  // صفحة تسجيل الفني، وزر «إنشاء حساب» بيظهر في شاشة الدخول بس
  const paneTechSignup = $('#pane-signup-tech');
  if (paneTechSignup) paneTechSignup.classList.toggle('hidden', !isTechSignup);
  const goBtn = $('#go-signup');
  if (goBtn) goBtn.classList.toggle('hidden', !isSignin);
  layoutAuthBottom();
}

// v411 — الزرار اللي تحت: لو الكارت قصير بيثبت فوق المويجة، ولو الفورم طويل بيرجع
// في الفلو بعد آخر حقل عشان مايغطيش أي خانة أو شريحة.
function layoutAuthBottom() {
  // v412 — الزرار التاني ملزوق فوق المويجة على طول. البادنج تحت الكارت بيتظبط
  // على طول الزرار + مسافة، فأي خانة أو زرار «تم» يقدر ينزل تحت الزرار ومايتغطاش.
  const panes = ['pane-signin', 'pane-signup', 'pane-signup-tech'];
  const authView = document.getElementById('auth-view');
  const wrap = document.querySelector('main.wrap');
  let btnH = 0;
  panes.forEach((id) => {
    const pane = document.getElementById(id);
    if (!pane) return;
    if (pane.classList.contains('hidden') || !pane.offsetParent) return;
    const btn = pane.querySelector('.auth-signup-bottom');
    if (!btn) return;
    const h = Math.round(btn.getBoundingClientRect().height);
    if (h > btnH) btnH = h;
  });
  if (!authView) return;
  if (!btnH) { authView.style.paddingBottom = ''; return; }
  const wrapPad = wrap ? (parseFloat(getComputedStyle(wrap).paddingBottom) || 0) : 0;
  const need = 152 + btnH + 16;
  authView.style.paddingBottom = Math.max(24, Math.round(need - wrapPad)) + 'px';
}

function selectedSignupRole() {
  const checked = document.querySelector('input[name="signup-role"]:checked');
  return checked ? checked.value : 'customer';
}

// v417 — التخصصات المختارة من الشيبس (اللي منوّر). لو الشكل القديم بمربعات موجود بنقراه كمان.
function pickedSpecialties(selector) {
  const box = $(selector);
  if (!box) return [];
  const chips = Array.from(box.querySelectorAll('.chip.is-on')).map((c) => c.dataset.spec).filter(Boolean);
  if (chips.length) return chips;
  return Array.from(box.querySelectorAll('input:checked')).map((i) => i.value);
}

function renderSignupSpecialties() {
  // v417 — زي شيبس اختيار الشبكة: مفيش مربعات، واللي بتدوس عليه بينوّر
  const html = specialtyChoices().map((c) => (
    `<button type="button" class="chip" data-spec="${esc(c.slug)}" aria-pressed="false">${esc(c.name)}</button>`
  )).join('');
  ['#signup-specialties', '#profile-specialties', '#tsu-specialties'].forEach((sel) => {
    const box = $(sel);
    if (box) box.innerHTML = html;
  });
  if (typeof layoutAuthBottom === 'function') layoutAuthBottom();
}

// كل رقم ليه حسابين منفصلين: عميل و فني.
// العميل: 2010...@fixit.local — الفني: 2010...t@fixit.local
function phoneToEmail(raw, role) {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  return role === 'technician' ? `${digits}t@fixit.local` : `${digits}@fixit.local`;
}

// لو الإيميل الأساسي محجوز بنوع تاني، بنجرب اللاحقة التانية
function altEmail(raw, role) {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  return role === 'technician' ? `${digits}t2@fixit.local` : `${digits}c@fixit.local`;
}

async function signIn(event) {
  event.preventDefault();
  const errorBox = $('#signin-error');
  const submit = $('#signin-submit');
  if (errorBox) errorBox.classList.remove('is-inline');
  setErr(errorBox, '');

  const idRaw = $('#signin-phone').value.trim();
  const password = $('#signin-password').value;

  const signinDigits = idRaw.replace(/[^0-9]/g, '');
  const signinIsEmail = idRaw.includes('@');
  if (authMode === 'technician') {
    // رسالة واحدة واضحة على شاشة «دخول كفني»: رقم 11 خانة وكلمة سر.
    // التطبيق من v276 بيخفي رسايل [id$="-error"] وبيعرضها في بيل اللوجو؛ هنا بنعرضها تحت الحقل كمان.
    if (!idRaw || !password || (!signinIsEmail && signinDigits.length !== 11)) {
      errorBox.classList.add('is-inline');
      setErr(errorBox, 'اكتب رقمك وكلمة سر');
      return;
    }
  } else {
    if (!idRaw || !password) {
      setErr(errorBox, 'اكتب رقم التليفون وكلمة السر.');
      return;
    }
    if (!signinIsEmail && !/^[0-9]{8,15}$/.test(signinDigits)) {
      setErr(errorBox, 'رقم التليفون مش مظبوط. اكتبه زي 01012345678.');
      return;
    }
  }
  const mode = authMode === 'technician' ? 'technician' : 'customer';
  const emails = idRaw.includes('@')
    ? [idRaw]
    : (mode === 'technician'
      ? [phoneToEmail(idRaw, 'technician'), phoneToEmail(idRaw, 'customer'), altEmail(idRaw, 'technician')]
      : [phoneToEmail(idRaw, 'customer'), altEmail(idRaw, 'customer'), phoneToEmail(idRaw, 'technician')]);

  submit.disabled = true;
  submit.textContent = 'بيدخل...';
  showBusy();
  // كل وضع بيدخل على جلسته هو
  setSessionMode(mode);
  let lastError = null;
  let fallbackEmail = null;
  for (const email of emails) {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) { lastError = error; continue; }
    const { data: { session } } = await supabase.auth.getSession();
    const { data: prof } = await supabase
      .from('profiles').select('role').eq('id', session.user.id).maybeSingle();
    const isTech = !!(prof && prof.role === 'technician');
    const matches = prof ? (mode === 'technician' ? isTech : !isTech) : false;
    if (matches) {
      submit.disabled = false;
      submit.textContent = 'تسجيل دخول';
      setSessionMode(mode);
      await boot();
      if (mode === 'technician') openTechScreen();
      return;
    }
    // الحساب موجود بس بالنوع التاني: بنحتفظ بيه كبديل ونكمل ندور
    if (!fallbackEmail) fallbackEmail = email;
    await supabase.auth.signOut();
  }

  // مفيش حساب بالنوع المطلوب، بس فيه حساب بنفس الرقم: بندخل بيه بالوضع اللي اختاره
  if (fallbackEmail) {
    const { error } = await supabase.auth.signInWithPassword({ email: fallbackEmail, password });
    if (!error) {
      submit.disabled = false;
      submit.textContent = 'تسجيل دخول';
      setSessionMode(mode);
      await boot();
      if (mode === 'technician') openTechScreen();
      return;
    }
  }

  submit.disabled = false;
  submit.textContent = 'تسجيل دخول';
  hideBusy();
  if (lastError) setErr(errorBox, mapError(lastError));
}

let pendingRole = 'customer';

async function signUp(event) {
  event.preventDefault();
  const errorBox = $('#signup-error');
  const submit = $('#signup-submit');
  setErr(errorBox, '');

  const name = ($('#signup-name').value || '').trim().replace(/\s+/g, ' ');
  const phoneRaw = $('#signup-phone').value.trim();
  const password = $('#signup-password').value;
  // v413 — النوع جاي من الكارت اللي دخلت منه: عميل ولا فني
  const role = authMode === 'technician' ? 'technician' : 'customer';

  if (name.length < 3) { setErr(errorBox, 'اكتب اسمك.'); return; }

  const phone = phoneRaw.replace(/[\s-]/g, '');
  if (!phone) {
    setErr(errorBox, 'اكتب رقم التليفون.');
    return;
  }
  if (!/^\+?[0-9]{8,15}$/.test(phone)) {
    setErr(errorBox, 'رقم التليفون مش مظبوط. اكتبه زي 01012345678.');
    return;
  }
  if (password.length < 6) {
    setErr(errorBox, 'رقم سري جديد 6 حروف على الأقل.');
    return;
  }

  submit.disabled = true;
  submit.textContent = 'بيعمل الحساب...';
  showBusy();
  const signupOptions = { data: { phone, role, full_name: name, specialties: [] } };
  let { data, error } = await supabase.auth.signUp({
    email: phoneToEmail(phone, role),
    password,
    options: signupOptions,
  });
  // لو الرقم ده عليه حساب بالنوع التاني، بنعمل الحساب الجديد بلاحقة تانية
  if (error && /already registered/i.test(String(error.message || ''))) {
    const retry = await supabase.auth.signUp({
      email: altEmail(phone, role),
      password,
      options: signupOptions,
    });
    data = retry.data;
    error = retry.error;
  }
  submit.disabled = false;
  submit.textContent = 'إنشاء حساب';

  if (error) {
    hideBusy();
    setErr(errorBox, mapError(error));
    return;
  }
  if (!data.session) {
    hideBusy();
    setErr(errorBox, 'الحساب اتعمل بس محتاج تأكيد. جرب تسجيل الدخول بنفس الرقم.');
    switchTab('signin');
    return;
  }

  // v413 — الاسم اتاخد في صفحة التسجيل، فبنكمّل: الفني على خطوة التخصص والصورة،
  // والعميل على الرئيسية (ولو الداتابيز لسه محتاجة الاسم، boot بيفتح الخطوة وبيتكتب فيها).
  await boot();
  const profilePane = $('#pane-profile');
  if (profilePane && !profilePane.classList.contains('hidden')) {
    const nameInput = $('#profile-name');
    if (nameInput && !nameInput.value.trim()) nameInput.value = name;
    return;
  }
  if (currentMode() === 'technician') openTechScreen();
}

// صفحة «إنشاء حساب» للفني: كل البيانات في صفحة واحدة بدل خطوتين.
async function openTechSignup() {
  authMode = 'technician';
  pendingRole = 'technician';
  pendingAvatarFile = null;
  profilePhotoPreviewUrl = '';
  ['#tsu-name', '#tsu-phone', '#tsu-password'].forEach((sel) => { const el = $(sel); if (el) el.value = ''; });
  setErr('#tsu-error', '');
  setErr('#profile-photo-error', '');
  renderProfilePhotoPick();
  showView('auth-view');
  switchTab('techsignup');
  // v645 — بنجيب الكتالوج من السيرفر بالقوة عشان التخصصات تبقى القايمة الكاملة
  // مش كاش ناقص بيرجّع أسماء عربي مش صالحة كقيمة
  await loadCatalog(true).catch(() => {});
  renderSignupSpecialties();
  fillGovSelect('#tsu-gov');
  const area = $('#tsu-area');
  if (area) area.innerHTML = '<option value="">اختار المحافظة الأول</option>';
  window.scrollTo({ top: 0 });
}

// v645 — دخول بحساب موجود بنفس الرقم وكلمة السر (بعد «متسجل بالفعل»)
async function signInExistingAccount(phone, role, password) {
  const emails = [phoneToEmail(phone, role), altEmail(phone, role)].filter(Boolean);
  for (const email of emails) {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (!error && data && data.session) return { session: data.session, user: data.user };
  }
  return null;
}

async function signUpTech(event) {
  event.preventDefault();
  const errorBox = $('#tsu-error');
  const submit = $('#tsu-submit');
  setErr(errorBox, '');

  const name = ($('#tsu-name').value || '').trim().replace(/\s+/g, ' ');
  const phone = ($('#tsu-phone').value || '').replace(/[^0-9]/g, '');
  const password = $('#tsu-password').value || '';
  const specialties = pickedSpecialties('#tsu-specialties');
  const govId = $('#tsu-gov').value;
  const areaId = $('#tsu-area').value;

  if (name.length < 3) { setErr(errorBox, 'اكتب اسمك.'); return; }
  if (phone.length !== 11) { setErr(errorBox, 'اكتب رقمك وكلمة سر'); return; }
  if (password.length < 6) { setErr(errorBox, 'كلمة السر 6 حروف على الأقل.'); return; }
  if (!specialties.length) { setErr(errorBox, 'اختار تخصص واحد على الأقل.'); return; }
  if (!govId) { setErr(errorBox, 'اختار المحافظة.'); return; }
  if (!areaId) { setErr(errorBox, 'اختار المنطقة.'); return; }
  if (!pendingAvatarFile) { setErr(errorBox, 'لازم تحط صورة شخصية واضحة لوجهك قبل ما تكمّل.'); return; }

  submit.disabled = true;
  submit.textContent = 'بيعمل الحساب...';
  // v646 — الشاشة بتتقفل في نفس اللحظة (ومفيش دوسة تانية)، والسيرفر يمشي في الخلفية
  showBusy();
  setSessionMode('technician');
  const signupOptions = { data: { phone, role: 'technician', full_name: name, specialties } };
  let { data, error } = await supabase.auth.signUp({
    email: phoneToEmail(phone, 'technician'),
    password,
    options: signupOptions,
  });
  if (error && /already registered/i.test(String(error.message || ''))) {
    // v645 — الحساب موجود بالفعل: بنسجّل دخول بنفس الرقم وكلمة السر اللي كتبها
    // ونكمّل بيانات الملف الناقصة، بدل ما نقفل عليه برسالة «متسجل بالفعل».
    const existing = await signInExistingAccount(phone, 'technician', password);
    if (existing) { data = existing; error = null; }
    else {
      const retry = await supabase.auth.signUp({
        email: altEmail(phone, 'technician'),
        password,
        options: signupOptions,
      });
      data = retry.data;
      error = retry.error;
    }
  }
  submit.disabled = false;
  submit.textContent = 'تم';

  if (error) { hideBusy(); setErr(errorBox, mapError(error)); return; }
  if (!data || !data.session) {
    hideBusy();
    setErr(errorBox, 'الحساب اتعمل بس محتاج تأكيد. جرب تسجيل الدخول بنفس الرقم.');
    switchTab('signin');
    return;
  }

  const userId = data.session.user.id;
  const payload = { full_name: name, specialties, governorate_id: Number(govId), area_id: Number(areaId) };
  let { error: profileError } = await supabase.from('profiles').update(payload).eq('id', userId);
  if (profileError && /governorate_id|area_id|specialties/.test(String(profileError.message || ''))) {
    const retry = await supabase.from('profiles').update({ full_name: name, specialties }).eq('id', userId);
    profileError = retry.error;
  }
  if (profileError) {
    // v645 — رسالة تخص التخصص بالعربي بدل النص العام
    const raw = String((profileError && profileError.message) || '');
    hideBusy();
    if (/specialties/i.test(raw)) { setErr(errorBox, 'التخصص اللي اخترته مش متاح — اختار تخصص تاني'); return; }
    setErr(errorBox, mapError(profileError));
    return;
  }

  const avatarSaved = await savePendingAvatar(userId);
  if (!avatarSaved) toast('الحساب اتعمل، بس صورتك مش اترفعت. لازم تضيفها من «حسابي» عشان ملفك يبقى كامل.', 'error');

  await boot();
  if (currentMode() === 'technician') openTechScreen();
}

async function showProfileStep(role) {
  pendingRole = role === 'technician' ? 'technician' : 'customer';
  const tech = pendingRole === 'technician';

  $('#profile-name').value = (profile && profile.full_name) ? String(profile.full_name) : '';
  setErr('#profile-error', '');
  // أي صورة اتاختارت قبل كده تتشال
  pendingAvatarFile = null;
  setErr('#profile-photo-error', '');
  renderProfilePhotoPick();
  $('#profile-title').textContent = tech ? 'كمّل بياناتك كفني' : 'اكتب اسمك';
  $('#profile-tech-box').classList.toggle('hidden', !tech);

  if (tech) {
    await loadCatalog(true).catch(() => {});
    renderSignupSpecialties();
    fillProfileGovernorates();
  }

  showView('auth-view');
  switchTab('profile');
  window.scrollTo({ top: 0 });
}

function fillGovSelect(sel) {
  const gov = $(sel);
  if (!gov) return;
  gov.innerHTML = '<option value="">اختار المحافظة</option>'
    + catalog.governorates.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('');
}

function fillAreaSelect(sel, govId) {
  const area = $(sel);
  if (!area) return;
  const list = sortAreasFor(govId, catalog.areas.filter((a) => String(a.governorate_id) === String(govId) && a.is_open !== false));
  area.innerHTML = list.length
    ? '<option value="">اختار المنطقة</option>' + list.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')
    : '<option value="">مفيش مناطق</option>';
}

function fillProfileGovernorates() {
  fillGovSelect('#profile-gov');
  const area = $('#profile-area');
  if (area) area.innerHTML = '<option value="">اختار المحافظة الأول</option>';
}

function fillProfileAreas(govId) {
  fillAreaSelect('#profile-area', govId);
}

async function saveProfile(event) {
  event.preventDefault();
  const errorBox = $('#profile-error');
  const submit = $('#profile-submit');
  setErr(errorBox, '');

  const name = $('#profile-name').value.trim().replace(/\s+/g, ' ');
  if (name.length < 3) {
    setErr(errorBox, 'اكتب اسمك.');
    return;
  }

  const tech = pendingRole === 'technician';
  let specialties = [];
  let govId = '';
  let areaId = '';

  if (tech) {
    specialties = pickedSpecialties('#profile-specialties');
    govId = $('#profile-gov').value;
    areaId = $('#profile-area').value;
    if (!specialties.length) {
      setErr(errorBox, 'اختار تخصص واحد على الأقل.');
      return;
    }
    if (!govId) {
      setErr(errorBox, 'اختار المحافظة.');
      return;
    }
    if (!areaId) {
      setErr(errorBox, 'اختار المنطقة.');
      return;
    }
    // الصورة مطلوبة للفني — بس لو خانتها موجودة في الشاشة دي
    if ($('#profile-photo-file') && !pendingAvatarFile) {
      setErr($('#profile-photo-error'), 'لازم تحط صورة شخصية واضحة لوجهك قبل ما تكمّل.');
      return;
    }
  }

  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    setErr(errorBox, 'محتاج تسجل دخول تاني.');
    switchTab('signin');
    return;
  }

  const payload = { full_name: name };
  if (tech) {
    payload.specialties = specialties;
    payload.governorate_id = Number(govId);
    payload.area_id = Number(areaId);
  }

  submit.disabled = true;
  submit.textContent = 'بيحفظ...';
  showBusy();
  let { error } = await supabase.from('profiles').update(payload).eq('id', session.user.id);
  if (error && /governorate_id|area_id|specialties/.test(String(error.message || ''))) {
    // لو الأعمدة الجديدة لسه مش متضافة في الداتابيز
    const fallback = { full_name: name };
    if (tech && Array.isArray(payload.specialties)) fallback.specialties = specialties;
    const retry = await supabase.from('profiles').update(fallback).eq('id', session.user.id);
    error = retry.error;
  }
  submit.disabled = false;
  submit.textContent = 'تم';
  syncProfileSubmit();

  if (error) {
    hideBusy();
    setErr(errorBox, mapError(error));
    return;
  }

  // الصورة مطلوبة: لو رفعها فشل، الحساب بيفضل بس ملفه مش كامل وبنقوله بصراحة.
  if (tech && pendingAvatarFile) {
    const avatarSaved = await savePendingAvatar(session.user.id);
    if (!avatarSaved) {
      toast('الحساب اتعمل، بس صورتك مش اترفعت. لازم تضيفها من «حسابي» عشان ملفك يبقى كامل.', 'error');
    }
  }

  await boot();
  if (currentMode() === 'technician') openTechScreen();
}

function raceTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);
}

async function signOut(options) {
  const noReload = !!(options && options.noReload);
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (noReload) { goHome(); return; }
    try {
      window.location.replace(window.location.pathname + '?out=' + Date.now());
    } catch (error) {
      goHome();
    }
  };
  // شبكة أمان: الخروج لازم يحصل في كل الأحوال
  if (!noReload) setTimeout(finish, 5000);

  // نشيل اشتراك الإشعارات بتاع الحساب ده قبل الخروج
  try {
    const subscription = await raceTimeout(currentPushSubscription(), 1500);
    if (subscription) {
      await raceTimeout(deletePushRow(subscription.endpoint), 1500);
      await raceTimeout(subscription.unsubscribe(), 1500);
    }
  } catch (error) {
    // مش مشكلة، بنكمل خروج.
  }

  // نمسح جلسة الوضع الحالي بس، والوضع التاني بيفضل زي ما هو
  try {
    const key = authStorageKey(currentMode());
    localStorage.removeItem(key);
    localStorage.removeItem(`${key}-code-verifier`);
    localStorage.removeItem(profileCacheKey());
  } catch (error) { /* مش مشكلة */ }

  profile = null;
  photoUrls.clear();
  notifications = [];
  notifSelection.clear();
  if (notifPoll) clearInterval(notifPoll);
  notifPoll = null;

  try { await raceTimeout(supabase.auth.signOut(), 2000); } catch (error) { /* مش مشكلة */ }
  finish();
}

// ---------------------------------------------------------------
//  الإقلاع
// ---------------------------------------------------------------
// الجلسة القديمة (قبل فصل الناحيتين) كانت متخزنة مفتاح واحد، بننقلها للوضع الحالي
async function adoptLegacySession() {
  try {
    const legacyKey = Object.keys(localStorage)
      .find((k) => k.startsWith('sb-') && k.endsWith('-auth-token'));
    if (!legacyKey) return false;
    const raw = JSON.parse(localStorage.getItem(legacyKey));
    if (!raw || !raw.access_token || !raw.refresh_token) return false;
    const { error } = await supabase.auth.setSession({
      access_token: raw.access_token,
      refresh_token: raw.refresh_token,
    });
    if (error) return false;
    localStorage.removeItem(legacyKey);
    return true;
  } catch (error) {
    return false;
  }
}

// نسخة محفوظة من البروفايل عشان الشاشة تفتح على طول من غير انتظار
function profileCacheKey() {
  return `fixit-profile-${currentMode()}`;
}

function readCachedProfile() {
  try {
    const raw = localStorage.getItem(profileCacheKey());
    return raw ? JSON.parse(raw) : null;
  } catch (error) { return null; }
}

function writeCachedProfile(data) {
  try { localStorage.setItem(profileCacheKey(), JSON.stringify(data)); } catch (error) { /* مش مشكلة */ }
}

function paintHeader() {
  document.body.classList.toggle('has-profile', !!profile);
  if (!profile) return;
  // v546 — العلامة الزرقا جنب اسم الفني في حسابه
  $('#user-name').innerHTML = `${esc(profile.full_name || '')}${currentMode() === 'technician' ? verifiedBadgeHtml(profile.is_verified) : ''}`;
  $('#user-role').textContent = profile.is_admin ? 'مدير' : (currentMode() === 'technician' ? 'فني' : 'عميل');

}

// بنمنع boot من إعادة رسم رئيسية العميل لما الدخول أصله على شاشة الفني.
let enteringTech = false;

function showFirstScreen() {
  if (enteringTech) return;
  endRestoreGate();
  showView('customer-view');
  showHomePart('home');
  refreshHomeCards();
}

// v519 — قايمة «الطلبات» عند الفني بتتحدّث أول ما التطبيق يرجع للواجهة،
// عشان أي طلب جديد يظهر من غير ما يحتاج ريفريش أو إعادة إنشاء.
let techResumeWatchBound = false;
let techJobsTimer = null;
function bindTechResumeWatch() {
  if (techResumeWatchBound) return;
  techResumeWatchBound = true;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (!profile || currentMode() !== 'technician') return;
    refreshTechLists();
  });
  // v520 — تحديث تلقائي كل دقيقة وهو على شاشة الفني، عشان قبول العميل للعرض يظهر في «قيد التنفيذ»
  if (techJobsTimer) window.clearInterval(techJobsTimer);
  techJobsTimer = window.setInterval(() => {
    if (document.hidden) return;
    if (!profile || currentMode() !== 'technician') return;
    refreshTechLists();
  }, 60000);
}

function refreshTechLists() {
  loadOpenOrders().catch(() => {});
  loadMyJobs().catch(() => {});
  loadMyOffers().catch(() => {});
}

// شاشة الفني بتتفتح بس لما يدوس كارت الفني
function openTechScreen() {
  bindTechResumeWatch();
  showView('technician-view');
  showTechMenu();
  resetNav('tech');
  renderSpecialtiesForm();
  loadCatalog().catch(() => {});
  Promise.all([loadOpenOrders(), loadMyJobs(), loadMyOffers()]).catch(() => {});
  askPushOnce().catch(() => {});
  // v608 — الفني كمان بيحمّل إشعاراته أول ما يفتح شاشته (قبل كده كان مستني الـpoll)
  loadNotifications().catch(() => {});
  startNotifPolling();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function boot() {
  useModeClient(currentMode());
  let { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    const adopted = await adoptLegacySession();
    if (adopted) {
      const again = await supabase.auth.getSession();
      session = again.data.session;
    }
  }
  if (!session) {
    profile = null;
    goHome();
    return;
  }

  // نفتح الشاشة فوراً من آخر نسخة محفوظة، وبعدين نحدّث البيانات
  if (!profile) {
    const cached = readCachedProfile();
    if (cached && cached.id === session.user.id) {
      profile = cached;
      paintHeader();
      showFirstScreen();
    }
  }

  const { data, error } = await supabase.from('profiles').select('*').eq('id', session.user.id).maybeSingle();
  if (error) {
    toast(mapError(error), 'error');
    if (!profile) goHome();
    return;
  }
  if (!data) {
    await supabase.auth.signOut();
    profile = null;
    toast('الحساب مش مكتمل. اعمل حساب جديد.', 'error');
    goHome();
    return;
  }

  profile = data;
  writeCachedProfile(data);
  // v602 — لو الإذن ممنوح بالفعل، بنأكد إن اشتراك الجهاز متسجل على الحساب ده من أول الدخول.
  syncPushOnBoot().catch(() => {});
  // v608 — الإشعارات بتتحمّل من أول الدخول (مش لما يدخل وضع معين)، فالنقط بتتحسب من الداتابيز
  loadNotifications().catch(() => {});

  // أي حساب لسه مكمّلش اسمه بيرجع لخطوة الاسم
  if (!String(profile.full_name || '').trim()) {
    await showProfileStep(profile.role);
    return;
  }
  // v645 — فني لسه ناقصه تخصص أو محافظة/منطقة: بيكمّل ملفه من نفس الخطوة
  if (String(profile.role) === 'technician'
    && (!Array.isArray(profile.specialties) || !profile.specialties.length
      || profile.governorate_id == null || profile.area_id == null)) {
    await showProfileStep('technician');
    return;
  }

  paintHeader();

  // التطبيق بيفتح دايماً على الرئيسية — شاشة الفني بتيجي بالدوس على كارت الفني
  // لو الدخول أصله على شاشة الفني، منرسمش رئيسية العميل في النص (كان بيحصل رفة).
  if (!enteringTech) {
    // v589 — بنفتح على آخر شاشة كان فيها؛ لو مفيش، على صفحة البداية زي الأول.
    const restored = restoreLastScreen();
    endRestoreGate();
    if (!restored) {
      showView('customer-view');
      showHomePart('home');
    } else if (typeof hideSplash === 'function') {
      // رجعنا لمكانه: مفيش داعي لشاشة الترحيب تاني
      hideSplash();
    }
    refreshHomeCards();
  }
  loadCatalog().catch(() => {});
  // v485 — في وضع الفني مفيش طلبات عميل خالص (رجوع عن v484)
  if (currentMode() !== 'technician') loadCustomerOrders().catch(() => {});
  askPushOnce().catch(() => {});

  loadNotifications().catch(() => {});
  startNotifPolling();
  clearFatal();
}

// ---------------------------------------------------------------
//  الأحداث
// ---------------------------------------------------------------
// v413/v414 — مفيش تبديل بالدوس: شاشة الدخول فيها زرارين بس — «تسجيل دخول» جوّه الكارت
// فوق، و«إنشاء حساب» متعلّق تحت فوق الشريط. الضغط على «إنشاء حساب» بيفتح صفحة
// التسجيل (تلات خانات)، والضغط على «تسجيل دخول» بيبعت الفورم وبيطلّع رسالة الخطأ.
function normalizeAuthSlots() {
  const signinBtn = $('#signin-submit');
  const signupBtn = $('#go-signup');
  if (signinBtn) signinBtn.classList.remove('auth-signup-bottom');
  if (signupBtn) signupBtn.classList.add('auth-signup-bottom');
  layoutAuthBottom();
}

function wireAuthLayout() {
  normalizeAuthSlots();
  window.addEventListener('resize', layoutAuthBottom);
  window.addEventListener('orientationchange', layoutAuthBottom);
}

// صفحة «إنشاء حساب»: تلات خانات بس — الاسم، رقم التليفون، رقم سري جديد
function openSignupPage() {
  setSessionMode(authMode === 'technician' ? 'technician' : 'customer');
  const name = $('#signup-name');
  const phone = $('#signup-phone');
  const pass = $('#signup-password');
  if (name) name.value = '';
  if (phone) phone.value = '';
  if (pass) pass.value = '';
  setErr('#signup-error', '');
  showView('auth-view');
  switchTab('signup');
  window.scrollTo({ top: 0 });
}

function wireEvents() {
  // v417 — شيبس التخصصات: دوس بينوّر، ودوس تاني يشيل، وأكتر من واحد ينوروا مع بعض
  document.addEventListener('click', (event) => {
    const chip = event.target.closest('.chip[data-spec]');
    if (!chip) return;
    chip.classList.toggle('is-on');
    chip.setAttribute('aria-pressed', chip.classList.contains('is-on') ? 'true' : 'false');
  });
  const goSignup = $('#go-signup');
  if (goSignup) goSignup.addEventListener('click', () => {
    // v414/v415 — الفني: صفحة واحدة فيها كل خاناته. العميل: صفحة تلات خانات.
    // صفحة التسجيل مفيها «تسجيل دخول» خالص، والرجوع من شريط الموجة اللي تحت.
    if (authMode === 'technician') { openTechSignup(); return; }
    openSignupPage();
  });
  wireAuthLayout();
  const formSignupTech = $('#form-signup-tech');
  if (formSignupTech) guardForm(formSignupTech, signUpTech);
  const tsuGov = $('#tsu-gov');
  if (tsuGov) tsuGov.addEventListener('change', () => fillAreaSelect('#tsu-area', tsuGov.value));
  guardForm($('#form-signin'), signIn);
  guardForm($('#form-signup'), signUp);
  const formProfile = $('#form-profile');
  if (formProfile) guardForm(formProfile, saveProfile);
  const profileGov = $('#profile-gov');
  if (profileGov) profileGov.addEventListener('change', () => fillProfileAreas(profileGov.value));
  $('#btn-signout').addEventListener('click', () => signOut());
  $('#btn-theme').addEventListener('click', () => {
    applyTheme(!document.documentElement.classList.contains('dark'));
  });
  const accTheme = $('#account-theme');
  if (accTheme) accTheme.addEventListener('click', () => {
    applyTheme(!document.documentElement.classList.contains('dark'));
  });
  // تغيير الرقم السري من «حسابي»
  const passToggle = $('#account-pass-toggle');
  if (passToggle) passToggle.addEventListener('click', () => {
    const form = $('#account-pass-form');
    closePassForm(!!(form && !form.classList.contains('hidden')));
  });
  const passCancel = $('#account-pass-cancel');
  if (passCancel) passCancel.addEventListener('click', () => closePassForm(true));
  const passSave = $('#account-pass-save');
  if (passSave) passSave.addEventListener('click', () => { changeAccountPassword().catch(() => {}); });
  // اختيار صورة الحساب
  // الضغط على الصورة نفسها بيفتح خانة «تغيير الصورة»
  const accPhotoTap = $('#account-photo-tap');
  const accPhotoPop = $('#account-photo-pop');
  const closePhotoPop = () => { if (accPhotoPop) accPhotoPop.classList.add('hidden'); };
  if (accPhotoTap) accPhotoTap.addEventListener('click', () => {
    if (!accPhotoPop || currentMode() !== 'technician') return;
    accPhotoPop.classList.toggle('hidden');
  });
  const accPhotoCancel = $('#account-photo-cancel');
  if (accPhotoCancel) accPhotoCancel.addEventListener('click', closePhotoPop);
  const accPhotoPick = $('#account-photo-pick');
  if (accPhotoPick) accPhotoPick.addEventListener('click', () => {
    closePhotoPop();
    const input = $('#account-photo-file');
    if (input) input.click();
  });
  const accPhotoFile = $('#account-photo-file');
  if (accPhotoFile) accPhotoFile.addEventListener('change', async () => {
    const file = accPhotoFile.files && accPhotoFile.files[0];
    accPhotoFile.value = '';
    if (!file) return;
    const check = await checkAvatarFile(file);
    if (!check.ok) { toast(check.message, 'error'); return; }
    // v434 — الصورة بتتقص مربع قبل الرفع
    const cropped = await openAvatarCropper(file);
    if (!cropped) return;
    handleAvatarFile(cropped);
  });
  // صورة اختيارية في فورم تسجيل الفني
  const profPhotoPick = $('#profile-photo-pick');
  if (profPhotoPick) profPhotoPick.addEventListener('click', () => {
    const input = $('#profile-photo-file');
    if (input) input.click();
  });
  const profPhotoFile = $('#profile-photo-file');
  if (profPhotoFile) profPhotoFile.addEventListener('change', async () => {
    const file = profPhotoFile.files && profPhotoFile.files[0];
    setErr('#profile-photo-error', '');
    if (!file) return;
    // فحص بسيط قبل ما نقبل الصورة
    const check = await checkAvatarFile(file);
    if (!check.ok) {
      pendingAvatarFile = null;
      profPhotoFile.value = '';
      renderProfilePhotoPick();
      setErr('#profile-photo-error', check.message);
      return;
    }
    // v434 — الصورة بتتقص مربع قبل ما تتحفظ
    const cropped = await openAvatarCropper(file);
    if (!cropped) { pendingAvatarFile = null; profPhotoFile.value = ''; renderProfilePhotoPick(); return; }
    pendingAvatarFile = cropped;
    renderProfilePhotoPick();
  });
  const profPhotoClear = $('#profile-photo-clear');
  if (profPhotoClear) profPhotoClear.addEventListener('click', () => {
    pendingAvatarFile = null;
    const input = $('#profile-photo-file');
    if (input) input.value = '';
    renderProfilePhotoPick();
    setErr('#profile-photo-error', 'لازم تحط صورة شخصية واضحة لوجهك قبل ما تكمّل.');
  });
  // الضغط المتكرر على صورة الفني = مدخل الإدارة المخفي (مفيش أي زرار ظاهر).
  const heroImg = document.querySelector('#brand-hero .hero-bg');
  if (heroImg) heroImg.addEventListener('click', adminTapTick);
  const adminForm = $('#form-admin-auth');
  if (adminForm) guardForm(adminForm, submitAdminLogin);
  const adminBack = $('#admin-auth-back');
  if (adminBack) adminBack.addEventListener('click', () => goHome());
  document.addEventListener('click', onAdminListClick);
  const adminPanelBtn = $('#btn-admin-panel');
  if (adminPanelBtn) {
    adminPanelBtn.addEventListener('click', () => {
      showView('admin-view');
      pushNav('admin');
      loadAdminDashboard();
    });
  }
  $('#btn-banned-add').addEventListener('click', adminBanNumber);
  $('#admin-cust-search').addEventListener('input', (e) => {
    adminCustSearch = e.target.value;
    adminServerPage.customers = 1;
    adminReloadSoon('customers');
  });
  $('#admin-tech-search').addEventListener('input', (e) => {
    adminTechSearch = e.target.value;
    adminServerPage.technicians = 1;
    adminReloadSoon('technicians');
  });
  document.querySelectorAll('#admin-tech-sorts .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      adminTechSort = chip.dataset.sort;
      document.querySelectorAll('#admin-tech-sorts .chip').forEach((c) => {
        c.classList.toggle('is-on', c === chip);
      });
      renderAdminTechnicians();
    });
  });
  $('#btn-admin-area-add').addEventListener('click', adminAddArea);
  $('#admin-area-gov').addEventListener('change', (e) => {
    adminAreaGov = e.target.value;
    adminPages.areas = 1;
    renderAdminAreas();
  });
  $('#admin-orders-search').addEventListener('input', (e) => {
    adminOrderSearch = e.target.value;
    adminServerPage.orders = 1;
    adminReloadSoon('orders');
  });
  document.querySelectorAll('#admin-orders-filters .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      adminOrderFilter = chip.dataset.filter;
      document.querySelectorAll('#admin-orders-filters .chip').forEach((c) => {
        c.classList.toggle('is-on', c === chip);
      });
      adminServerPage.orders = 1;
      loadAdminOrders().catch(() => {});
    });
  });
  $('#btn-backup-now').addEventListener('click', doBackupNow);
  $('#btn-backup-download').addEventListener('click', downloadLatestBackup);
  document.querySelectorAll('.chart-tab').forEach((btn) => {
    btn.addEventListener('click', () => setAdminRange(btn.dataset.range));
  });
  const specForm = $('#form-specialties');
  if (specForm) guardForm(specForm, saveSpecialties);
  $('#btn-start-order').addEventListener('click', async () => {
    setSessionMode('customer');
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) { profile = null; openAuth('customer'); return; }
    await boot();
    if (currentMode() === 'customer') {
      showView('customer-view');
      showHomePart('dash');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  });
  // v282: الضغط على اللوجو مالوش أي وظيفة
  const logoBtn = document.querySelector('.topbar-logo');
  if (logoBtn) {
    logoBtn.style.cursor = 'default';
    logoBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
  }

  // v468 — مفيش منفذ للخروج من طلب «تم التنفيذ» قبل تقييم العميل
  document.addEventListener('click', (event) => {
    if (!techMustRateOrderId()) return;
    if (!event.target.closest('#bottom-nav, #tech-orders-menu')) return;
    event.preventDefault();
    event.stopPropagation();
    toast('لازم تقيّم العميل الأول.');
  }, true);

  document.querySelectorAll('[data-tech-tab]').forEach((row) => {
    row.addEventListener('click', () => {
      const key = row.dataset.techTab;
      applyTechTab(key);
      pushNav(`tech:${key}`);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  const specGrid = document.getElementById('spec-grid');
  if (specGrid) {
    specGrid.addEventListener('click', (event) => {
      const soonTile = event.target.closest('.spec-tile[data-soon]');
      if (soonTile) { toast('سيتم فتح هذا التخصص قريباً'); return; }
      const tile = event.target.closest('.spec-tile[data-spec-id]');
      if (!tile) return;
      if (!profile) { openAuth('customer'); return; }
      startFlowAt(tile.dataset.specId, tile.dataset.specName);
    });
  }

  document.querySelectorAll('[data-dash-root]').forEach((row) => {
    row.addEventListener('click', () => {
      if (!profile) { openAuth('customer'); return; }
      startFlow(row.dataset.dashRoot);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  document.querySelectorAll('[data-dash-new]').forEach((row) => {
    row.addEventListener('click', () => {
      if (!profile) { openAuth('customer'); return; }
      showHomePart('spec');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  document.querySelectorAll('[data-dash-orders]').forEach((row) => {
    row.addEventListener('click', () => {
      ordersFilter = row.dataset.dashOrders || 'all';
      customerOrdersPage = 1;
      // v623 — فتح «طلباتي» = النقطة اتشافت، وماترجش بعد الريفريش
      markOrdersDashSeen();
      paintOrdersDashDot();
      showHomePart('orders');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  // v537 — الضغط على خانة (أو «الكل») في «طلباتي»: فرز فوري من المحفوظ، وبعده تحديث من السيرفر
  document.addEventListener('click', (ev) => {
    const cell = ev.target && ev.target.closest ? ev.target.closest('[data-cust-count]') : null;
    if (!cell) return;
    const key = cell.getAttribute('data-cust-count');
    if (!key || key === custFilterKey()) return;
    ordersFilter = key;
    customerOrdersPage = 1;
    paintCustomerOrders(customerOrders);
    loadCustomerOrders().catch(() => {});
  });

  document.querySelectorAll('[data-cust-tab]').forEach((row) => {
    row.addEventListener('click', () => {
      ordersFilter = row.dataset.custTab || '';
      customerOrdersPage = 1;
      showHomePart('orders');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  const ordersAll = $('#orders-all');
  if (ordersAll) ordersAll.addEventListener('click', () => {
    ordersFilter = 'all';
    customerOrdersPage = 1;
    showHomePart('orders');
  });

  const ordersNew = $('#orders-new');
  if (ordersNew) ordersNew.addEventListener('click', () => {
    if (!profile) { openAuth('customer'); return; }
    showHomePart('spec');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  document.querySelectorAll('[data-home]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const part = btn.dataset.home;
      if (part === 'tech') {
        // شاشة الفني بتظهر فورًا، والجلسة والبيانات بيتمّوا بعدها.
        setSessionMode('technician');
        enteringTech = true;
        showView('technician-view');
        showTechMenu();
        resetNav('tech');
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) { enteringTech = false; profile = null; openAuth('technician'); return; }
        try {
          await boot();
        } finally {
          enteringTech = false;
        }
        if (currentMode() === 'technician') openTechScreen();
        return;
      }
      if (part === 'report' && !profile) { openAuth('customer'); return; }
      showHomePart(part);
    });
  });
  document.querySelectorAll('[data-home-back]').forEach((btn) => {
    btn.addEventListener('click', () => showHomePart('home'));
  });


  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.nav;
      if (target === 'back') {
        if (adminActive) { adminGoBack(); return; }
        if (isBackDead()) return;
        navBack();
        return;
      }
      document.querySelectorAll('[data-nav]').forEach((b) => b.classList.toggle('is-active', b === btn));
      // الرئيسية تخرجك بره خالص لأول شاشة — ومن جوه لوحة الإدارة بتخرجك من اللوحة
      if (target === 'home') {
        if (adminActive) { exitAdminToHome(); return; }
        // v488 — «الرئيسية» بترجّعه لصفحة البداية (البانر) زي v485، مش لشاشات الفني
        // ومش لداشبورد العميل (دي لسه مقفولة في وضع الفني)
        goHome();
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      if (isTechScreen() && target === 'account') {
        showView('customer-view');
        showHomePart('account');
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      if (!profile) {
        if (target === 'account') { openAuth('customer'); return; }
        goHome();
        return;
      }
      showHomePart(target);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });
  const accountLogout = $('#account-logout');
  if (accountLogout) accountLogout.addEventListener('click', async () => {
    accountLogout.disabled = true;
    accountLogout.textContent = 'بيخرج...';
    await signOut();
    accountLogout.disabled = false;
    accountLogout.textContent = 'تسجيل الخروج';
  });
  guardForm($('#form-support'), sendSupport);
  $('#btn-install-app').addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice.catch(() => {});
      deferredInstallPrompt = null;
      return;
    }
    toast('قم بحذف النسخة القديمة لتثبيت النسخة الجديدة.');
  });
  const notifToggle = $('#account-notifs');
  if (notifToggle) notifToggle.addEventListener('click', () => {
    if (notifToggle.dataset.on === '1') disablePush();
    else enablePush();
  });
  document.addEventListener('click', onOrderOpen);
// الكارت بقى زرار: Enter أو Space بيفتحوا التفاصيل زي الضغط.
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  // v464 — الدايرة نفسها زرار: بنسيبها هي اللي تفتح خانتها بدل ما الكارت يسبقها
  if (event.target.closest('[data-order-step]')) return;
  const card = event.target.closest('[data-order-open][role="button"]');
  if (card) {
    event.preventDefault();
    openOrderDetail(card.dataset.orderOpen);
    return;
  }
  // v522 — النقطة زرار كمان بالكيبورد: بتفتح قسمها
  const techStepKey = event.target.closest('[data-open-toggle] [data-tech-step]');
  if (techStepKey) {
    const card = techStepKey.closest('[data-open-toggle]');
    if (card) {
      event.preventDefault();
      openTechOrderDetail(card.dataset.openToggle, Number(techStepKey.dataset.techStep));
      return;
    }
  }
  // كارت الطلب عند الفني بقى زرار كامل زي «طلباتي».
  const techCard = event.target.closest('[data-open-toggle][role="button"], [data-tech-job-open][role="button"]');
  if (techCard) {
    event.preventDefault();
    openTechOrderDetail(techCard.dataset.openToggle || techCard.dataset.techJobOpen);
  }
});
  document.addEventListener('click', onOfferClick);
  // v459 — خانة «هجيلك» بقت للكتابة: بنقرا اليوم من أول الكلام لو فيه انهارده/بكرة/بعده،
  // ولو الكلام مالوش علاقة بنسيب آخر يوم متحدد عشان العرض يتبعت عادي.
  document.addEventListener('input', (event) => {
    const input = event.target.closest('[data-visit-input]');
    if (!input) return;
    const wrap = input.closest('[data-visit-choice]');
    if (!wrap) return;
    const text = String(input.value || '').trim();
    const days = [2, 1, 0]; // «بعد بكره» قبل «بكرة» عشان ميتلخبطوش
    const hit = days.find((day) => text.startsWith(visitShortLabel(day)));
    if (hit !== undefined) wrap.dataset.visitDay = String(hit);
    wrap.querySelectorAll('button[data-visit-day]').forEach((b) => {
      b.classList.toggle('is-on', b.dataset.visitDay === wrap.dataset.visitDay);
    });
  });

  // خانة «السعر شامل» بتطول لوحدها لو الكلام زاد.
  document.addEventListener('input', (event) => {
    const note = event.target.closest('[data-offer-note]');
    if (!note) return;
    note.style.height = '0px';
    note.style.height = `${Math.min(Math.max(note.scrollHeight, 52), 160)}px`;
  });

  // v458 — الكيبورد بيغطي الصفحة بدل ما يعيد ترتيبها (interactive-widget=overlays-content)،
  // ولما خانة تتحدد بنحرّك بس القدر اللي يخليها فوق الكيبورد بهامش صغير.
  // لو الصفحة فيها حاوية قابلة للسكرول بنحرّكها هي، وإلا بنحرّك الصفحة بالمسافة المطلوبة بس.
  const KEYBOARD_MARGIN = 18;
  const FIELD_SELECTOR = 'input, textarea, select';
  let keyboardPad = 0;
  let baseBodyPad = null;

  // ارتفاع الكيبورد اللي فوق المحتوى: من الـ API لو موجود، وإلا من فرق الـ visual viewport.
  function keyboardInset() {
    const vk = navigator.virtualKeyboard;
    if (vk && vk.boundingRect && vk.boundingRect.height) return Math.round(vk.boundingRect.height);
    const vv = window.visualViewport;
    if (!vv) return 0;
    return Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop)));
  }

  // بنزوّد مساحة سكرول تحت الصفحة بقدر الكيبورد، من غير ما نحرّك أي حاجة ظاهرة.
  // من غير المساحة دي الصفحة بتبقى عند آخرها ومفيش طريقة نطلّع الخانة فوق الكيبورد.
  function applyKeyboardPad(inset) {
    if (inset === keyboardPad) return;
    keyboardPad = inset;
    if (baseBodyPad === null) baseBodyPad = parseFloat(getComputedStyle(document.body).paddingBottom) || 0;
    document.body.style.paddingBottom = inset ? `${baseBodyPad + inset}px` : '';
  }

  function keyboardOverlay() {
    const vv = window.visualViewport;
    const inset = keyboardInset();
    const top = vv ? vv.offsetTop : 0;
    const bottom = inset ? window.innerHeight - inset : (vv ? vv.height + vv.offsetTop : window.innerHeight);
    return { top, bottom, inset };
  }

  function scrollableBoxFor(el) {
    let node = el.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      const style = getComputedStyle(node);
      const oy = style.overflowY;
      if ((oy === 'auto' || oy === 'scroll') && node.scrollHeight > node.clientHeight + 4) return node;
      node = node.parentElement;
    }
    return null;
  }

  function keepFieldAboveKeyboard(el) {
    if (!el || !el.getBoundingClientRect) return;
    const view = keyboardOverlay();
    // مفيش كيبورد مفتوح: مانلمسش أي حاجة.
    if (!view.inset) { applyKeyboardPad(0); return; }
    applyKeyboardPad(view.inset);
    const rect = el.getBoundingClientRect();
    const box = scrollableBoxFor(el);
    if (box) {
      const boxRect = box.getBoundingClientRect();
      const limit = Math.min(boxRect.bottom, view.bottom) - KEYBOARD_MARGIN;
      if (rect.bottom > limit) box.scrollBy({ top: rect.bottom - limit, behavior: 'smooth' });
      else if (rect.top < boxRect.top + KEYBOARD_MARGIN) box.scrollBy({ top: rect.top - boxRect.top - KEYBOARD_MARGIN, behavior: 'smooth' });
      return;
    }
    const limit = view.bottom - KEYBOARD_MARGIN;
    if (rect.bottom > limit) window.scrollBy({ top: rect.bottom - limit, behavior: 'smooth' });
    else if (rect.top < view.top + KEYBOARD_MARGIN) window.scrollBy({ top: rect.top - view.top - KEYBOARD_MARGIN, behavior: 'smooth' });
  }

  function keepFocusedFieldVisible() {
    const el = document.activeElement;
    if (!el || !el.matches || !el.matches(FIELD_SELECTOR)) { applyKeyboardPad(0); return; }
    keepFieldAboveKeyboard(el);
  }

  // الكيبورد الحديث: نخليه يغطي المحتوى ونقرا ارتفاعه من الـ API.
  if (navigator.virtualKeyboard) {
    try { navigator.virtualKeyboard.overlaysContent = true; } catch (error) { /* مش مدعوم */ }
    if (navigator.virtualKeyboard.addEventListener) {
      navigator.virtualKeyboard.addEventListener('geometrychange', keepFocusedFieldVisible);
    }
  }
  // المتصفحات اللي بتصغّر الـ visual viewport (سفاري) — نفس المعالجة.
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', keepFocusedFieldVisible);
  }
  document.addEventListener('focusin', (event) => {
    const el = event.target;
    if (!el || !el.matches || !el.matches(FIELD_SELECTOR)) return;
    // بنستنى حركة الكيبورد تخلص، وبعدها بنظبط المكان مرة واحدة.
    setTimeout(() => { if (document.activeElement === el) keepFieldAboveKeyboard(el); }, 260);
  });
  // قفل الخانة أو خروجها من الشاشة بيرجّع المساحة الزيادة زي الأول.
  document.addEventListener('focusout', () => {
    setTimeout(() => {
      const el = document.activeElement;
      if (!el || !el.matches || !el.matches(FIELD_SELECTOR)) applyKeyboardPad(0);
    }, 120);
  });
  // أي دوسة برّه خانة «هجيلك» بتقفل قايمة الاختيارات.
  document.addEventListener('click', (event) => {
    if (event.target.closest('.visit-select-wrap')) return;
    document.querySelectorAll('[data-visit-choice].is-open').forEach((w) => {
      w.classList.remove('is-open');
      const b = w.querySelector('[data-visit-open]');
      if (b) b.setAttribute('aria-expanded', 'false');
    });
  });
  $('#btn-bell').addEventListener('click', openNotifs);
  $('#notif-mark-read').addEventListener('click', markAllNotifsRead);
  const notifList = $('#notif-list');
  if (notifList) {
    notifList.addEventListener('click', onNotifTap);
    notifList.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onNotifTap(event);
      }
    });
  }
  const allNotifsBtn = $('#account-all-notifs');
  if (allNotifsBtn) allNotifsBtn.addEventListener('click', () => { showHomePart('notifs'); });
  const notifAllList = $('#notif-all-list');
  if (notifAllList) notifAllList.addEventListener('change', onNotifPick);
  const notifAllSelect = $('#notif-all-select');
  if (notifAllSelect) notifAllSelect.addEventListener('click', toggleSelectAllNotifs);
  const notifAllDelete = $('#notif-all-delete');
  if (notifAllDelete) notifAllDelete.addEventListener('click', () => { deleteSelectedNotifs().catch(() => {}); });
  guardForm($('#form-broadcast'), sendBroadcast);
  document.querySelectorAll('[data-action="close-notifs"]').forEach((el) => {
    el.addEventListener('click', closeNotifs);
  });

  document.querySelectorAll('input[name="signup-role"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      $('#signup-specialties-box').classList.toggle('hidden', selectedSignupRole() !== 'technician');
    });
  });

  document.addEventListener('click', (event) => {
    const rootBtn = event.target.closest('[data-flow-root]');
    if (rootBtn) {
      const newRoot = rootBtn.dataset.flowRoot;
      flow.root = newRoot;
      flow.service = null;
      // اسم التخصص اللي جاي منه (قسم أو عيلة) — بنكمّل بيه مهما حصل
      const carryName = flow.specLabel
        || (flow.specialty ? catName(flow.specialty) : '')
        || flow.familyLabel
        || flow.entryLabel
        || '';
      const slugFrom = flow.specialty || flow.specOrig;
      const slug = slugFrom ? String(slugFrom).split('/').pop() : null;
      const underRoot = catalog.categories.filter((c) => isUnderRoot(c, newRoot));
      let target = slug ? underRoot.find((c) => String(c.id).split('/').pop() === slug) : null;
      if (!target && carryName) target = bestNameMatch(underRoot, [carryName]);
      const origCat = flow.specOrig ? catalog.categories.find((c) => String(c.id) === String(flow.specOrig)) : null;
      // التخصص اللي اختاره من الشبكة هو اللي نكمل بيه، حتى لو مش متسجل تحت النوع ده
      flow.specialty = target ? target.id : (origCat && isUnderRoot(origCat, newRoot) ? flow.specOrig : null);
      flow.specLabel = flow.specialty ? null : (carryName || null);
      flow.familyLabel = flow.specialty ? null : (carryName || null);
      renderFlow();
      return;
    }
    const specBtn = event.target.closest('[data-flow-specialty]');
    if (specBtn) {
      flow.specialty = specBtn.dataset.flowSpecialty;
      flow.specLabel = null;
      flow.familyLabel = null;
      flow.service = null;
      renderFlow();
      return;
    }
    const svcBtn = event.target.closest('[data-flow-service]');
    if (svcBtn) { openForm(svcBtn.dataset.flowService); return; }

    const starBtn = event.target.closest('[data-rate]');
    if (starBtn) {
      selectRating(starBtn);
      return;
    }

    const techRateBtn = event.target.closest('[data-tech-rate]');
    if (techRateBtn) {
      const order = (techDoneOrdersCache || []).find((o) => o.id === techRateBtn.dataset.techRate);
      if (order) openRatingSheet('technician', order);
      return;
    }

    const rateSend = event.target.closest('[data-rating-send]');
    if (rateSend) {
      const box = rateSend.closest('.rating-box');
      const stars = Number(box?.dataset.selected || 0);
      if (!stars) return;
      const noteEl = box.querySelector('[data-rating-note]');
      rateOrder(rateSend.dataset.ratingSend, stars, noteEl ? noteEl.value : '', rateSend);
      return;
    }

    const unbanBtn = event.target.closest('[data-unban]');
    if (unbanBtn) {
      adminUnban(unbanBtn.dataset.unban);
      return;
    }

    const replyBtn = event.target.closest('[data-reply-send]');
    if (replyBtn) {
      adminSendReply(replyBtn.dataset.replySend, replyBtn);
      return;
    }

    const verifiedToggle = event.target.closest('[data-verified-toggle]');
    if (verifiedToggle) {
      adminToggleVerified(verifiedToggle.dataset.verifiedToggle);
      return;
    }

    const areaToggle = event.target.closest('[data-area-toggle]');
    if (areaToggle) {
      adminToggleArea(areaToggle.dataset.areaToggle);
      return;
    }

    const areaEdit = event.target.closest('[data-area-edit]');
    if (areaEdit) {
      adminEditArea(areaEdit.dataset.areaEdit);
      return;
    }

    const cancelBtn = event.target.closest('[data-admin-cancel]');
    if (cancelBtn) {
      adminCancelOrder(cancelBtn.dataset.adminCancel, cancelBtn);
      return;
    }

    const assignBtn = event.target.closest('[data-admin-assign]');
    if (assignBtn) {
      adminAssignOrder(assignBtn.dataset.adminAssign, assignBtn);
      return;
    }

    const pageBtn = event.target.closest('[data-page]');
    if (pageBtn) {
      const wrap = pageBtn.closest('[data-page-key]');
      const key = wrap ? wrap.dataset.pageKey : 'admin:areas';
      const value = pageBtn.dataset.page;
      const step = (cur, pages) => {
        let next = cur;
        if (value === 'prev') next = cur - 1;
        else if (value === 'next') next = cur + 1;
        else if (value === 'last') next = pages;
        else next = Number(value) || 1;
        return Math.min(Math.max(1, next), pages);
      };
      if (key === 'cust-orders') {
        const shown = (customerOrders || []).filter((o) => custStageMatch(o, custFilterKey()));
        const pages = Math.max(1, Math.ceil(Math.min(shown.length, ORDERS_COLUMN_MAX) / ORDERS_PAGE_SIZE));
        customerOrdersPage = step(customerOrdersPage, pages);
        paintCustomerOrders(customerOrders);
        return;
      }
      const section = key.indexOf('admin:') === 0 ? key.slice(6) : 'areas';
      // v631 — قوايم الأدمن الكبيرة بترح من السيرفر صفحة صفحة
      if (ADMIN_SERVER_LISTS.indexOf(section) !== -1) {
        const pages = Math.max(1, Math.ceil((adminServerTotal[section] || 0) / ADMIN_SERVER_PAGE));
        adminServerPage[section] = step(adminServerPage[section] || 1, pages);
        const conf = ADMIN_LISTS[section];
        if (conf && conf.reload) conf.reload();
        return;
      }
      const pages = Math.max(1, Math.ceil(adminItems(section).length / ADMIN_PAGE_SIZE));
      adminPages[section] = step(adminPages[section] || 1, pages);
      adminRenderList(section);
      return;
    }

    const adminBtn = event.target.closest('[data-admin]');
    if (adminBtn) {
      if (adminBtn.dataset.admin === 'settings') {
        openAdminSettings();
      } else if (adminBtn.dataset.admin === 'orders') {
        openAdminOrders();
      } else if (adminBtn.dataset.admin === 'areas') {
        openAdminAreas();
      } else if (adminBtn.dataset.admin === 'messages') {
        openAdminMessages();
      } else if (adminBtn.dataset.admin === 'technicians') {
        openAdminTechnicians();
      } else if (adminBtn.dataset.admin === 'customers') {
        openAdminCustomers();
      } else if (adminBtn.dataset.admin === 'banned') {
        openAdminBanned();
      } else {
        toast('الشاشة دي جاية في الخطوة اللي بعدها.');
      }
      return;
    }

    const button = event.target.closest('[data-action]');
    if (!button) return;
    const action = button.dataset.action;
    if (action === 'refresh') {
      refreshCurrentView();
      return;
    }
    if (['accept', 'finish', 'cancel', 'apologize'].includes(action)) {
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
//  لوحة المدير
// ---------------------------------------------------------------
let adminOrders = [];
let adminProfiles = [];
let adminRange = 'day';

const ADMIN_SECTIONS = [
  { key: 'orders', title: 'الطلبات', desc: 'متابعة وإدارة جميع الطلبات' },
  { key: 'customers', title: 'العملاء', desc: 'بيانات العملاء وسجل طلباتهم' },
  { key: 'technicians', title: 'الفنيين', desc: 'التوثيق، التقييم وإدارة الحسابات' },
  { key: 'areas', title: 'المناطق', desc: 'المناطق اللي العميل بيختار منها' },
  { key: 'banned', title: 'المحظورين', desc: 'إدارة الأرقام المحظورة وفك الحظر' },
  { key: 'messages', title: 'الرسائل', desc: 'رسائل العملاء والرد عليها' },
  { key: 'settings', title: 'الإعدادات', desc: 'إشعار العميل وإعدادات التطبيق' },
];

const ADMIN_STATUS_GROUPS = {
  wait: ['open', 'accepted'],
  active: ['in_progress'],
  done: ['done'],
};

// v631 — قوايم الأدمن بقت صفحة صفحة من السيرفر، والعدادات أعداد حقيقية من count
// بدل ما كانت بتتحسب على أول ٢٠٠٠ طلب و٢٠٠٠ حساب.
const ADMIN_SERVER_PAGE = 100;
const ADMIN_SERVER_LISTS = ['orders', 'customers', 'technicians'];
const adminServerPage = { orders: 1, customers: 1, technicians: 1 };
const adminServerTotal = { orders: 0, customers: 0, technicians: 0 };
let adminCounts = { orders: 0, customers: 0, technicians: 0, messages: 0, banned: 0 };
let adminSearchTimer = null;

function adminReloadSoon(section) {
  clearTimeout(adminSearchTimer);
  adminSearchTimer = setTimeout(() => {
    const conf = ADMIN_LISTS[section];
    if (conf && conf.reload) conf.reload();
  }, 300);
}

async function adminHeadCount(table, apply) {
  let q = supabase.from(table).select('id', { count: 'exact', head: true });
  if (apply) q = apply(q);
  const { count, error } = await q;
  if (error) return null;
  return Number(count || 0);
}

// الرسم البياني بياخد نافذة الفترة المختارة بس (مش أول ٢٠٠٠ طلب)
async function loadAdminChartData() {
  const buckets = chartBuckets(adminRange);
  const from = buckets[0] ? buckets[0].start : new Date(Date.now() - 86400000);
  const { data, error } = await supabase.from('orders')
    .select('id,status,created_at')
    .gte('created_at', from.toISOString())
    .order('created_at', { ascending: false })
    .limit(20000);
  adminOrders = error ? [] : (data || []);
}

async function loadAdminDashboard() {
  const box = $('#admin-cards');
  box.innerHTML = '<p class="muted center">بيتحمّل...</p>';
  const [orders, customers, technicians, messages, banned] = await Promise.all([
    adminHeadCount('orders'),
    adminHeadCount('profiles', (q) => q.neq('role', 'technician')),
    adminHeadCount('profiles', (q) => q.eq('role', 'technician')),
    adminHeadCount('support_messages'),
    adminHeadCount('banned_numbers'),
  ]);
  if (orders === null) {
    box.innerHTML = '<p class="error">مش قادر أقرا أعداد الطلبات.</p>';
    return;
  }
  adminCounts = {
    orders: orders || 0,
    customers: customers || 0,
    technicians: technicians || 0,
    messages: messages || 0,
    banned: banned || 0,
  };
  renderAdminCards();
  await loadAdminChartData();
  renderAdminChart();
}

// v631 — العدادات من السيرفر (count حقيقي)، مش من أول ألفين صف
function adminCount(key) {
  if (key === 'orders') return adminCounts.orders;
  if (key === 'customers') return adminCounts.customers;
  if (key === 'technicians') return adminCounts.technicians;
  if (key === 'areas') return catalog.areas.length;
  if (key === 'messages') return adminCounts.messages || null;
  if (key === 'banned') return adminCounts.banned || null;
  return null;
}

function renderAdminCards() {
  const box = $('#admin-cards');
  box.innerHTML = ADMIN_SECTIONS.map((sec) => {
    const n = adminCount(sec.key);
    const pill = n === null ? '' : `<span class="admin-count">${n}</span>`;
    return `<button class="admin-row" type="button" data-admin="${sec.key}">
      <span class="admin-chev">‹</span>
      <span class="admin-text">
        <strong>${esc(sec.title)}</strong>
        <small>${esc(sec.desc)}</small>
      </span>
      ${pill}
    </button>`;
  }).join('');
}

function chartBuckets(range) {
  const now = new Date();
  const buckets = [];
  const push = (start, label) => buckets.push({ start, end: null, label, wait: 0, active: 0, done: 0 });

  if (range === 'day') {
    for (let i = 13; i >= 0; i -= 1) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      push(d, `${d.getDate()}/${d.getMonth() + 1}`);
    }
    for (let i = 0; i < buckets.length; i += 1) {
      const b = buckets[i];
      b.end = i + 1 < buckets.length
        ? buckets[i + 1].start
        : new Date(b.start.getFullYear(), b.start.getMonth(), b.start.getDate() + 1);
    }
  } else if (range === 'week') {
    for (let i = 11; i >= 0; i -= 1) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i * 7);
      push(d, `${d.getDate()}/${d.getMonth() + 1}`);
    }
    for (let i = 0; i < buckets.length; i += 1) {
      const b = buckets[i];
      b.end = i + 1 < buckets.length
        ? buckets[i + 1].start
        : new Date(b.start.getFullYear(), b.start.getMonth(), b.start.getDate() + 7);
    }
  } else if (range === 'month') {
    for (let i = 11; i >= 0; i -= 1) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      push(d, `${d.getMonth() + 1}/${String(d.getFullYear()).slice(2)}`);
    }
    for (let i = 0; i < buckets.length; i += 1) {
      const b = buckets[i];
      b.end = i + 1 < buckets.length
        ? buckets[i + 1].start
        : new Date(b.start.getFullYear(), b.start.getMonth() + 1, 1);
    }
  } else {
    for (let i = 4; i >= 0; i -= 1) {
      const d = new Date(now.getFullYear() - i, 0, 1);
      push(d, String(d.getFullYear()));
    }
    for (let i = 0; i < buckets.length; i += 1) {
      const b = buckets[i];
      b.end = i + 1 < buckets.length
        ? buckets[i + 1].start
        : new Date(b.start.getFullYear() + 1, 0, 1);
    }
  }
  return buckets;
}

function renderAdminChart() {
  const box = $('#admin-chart');
  const buckets = chartBuckets(adminRange);

  adminOrders.forEach((order) => {
    const at = new Date(order.created_at);
    if (Number.isNaN(at.getTime())) return;
    const bucket = buckets.find((b) => at >= b.start && at < b.end);
    if (!bucket) return;
    if (ADMIN_STATUS_GROUPS.wait.includes(order.status)) bucket.wait += 1;
    else if (ADMIN_STATUS_GROUPS.active.includes(order.status)) bucket.active += 1;
    else if (ADMIN_STATUS_GROUPS.done.includes(order.status)) bucket.done += 1;
  });

  const totalWait = buckets.reduce((n, b) => n + b.wait, 0);
  const totalActive = buckets.reduce((n, b) => n + b.active, 0);
  const totalDone = buckets.reduce((n, b) => n + b.done, 0);
  $('#lg-wait').textContent = totalWait;
  $('#lg-active').textContent = totalActive;
  $('#lg-done').textContent = totalDone;

  const W = 320;
  const H = 130;
  const PAD = 8;
  const n = buckets.length;
  const max = Math.max(1, ...buckets.map((b) => Math.max(b.wait, b.active, b.done)));
  const x = (i) => PAD + (n === 1 ? (W - PAD * 2) / 2 : (i * (W - PAD * 2)) / (n - 1));
  const y = (v) => H - PAD - (v / max) * (H - PAD * 2);

  const line = (key, color) => {
    const pts = buckets.map((b, i) => `${x(i).toFixed(1)},${y(b[key]).toFixed(1)}`).join(' ');
    const last = buckets[n - 1];
    return `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2" `
      + `stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke" />`
      + `<circle cx="${x(n - 1).toFixed(1)}" cy="${y(last[key]).toFixed(1)}" r="3" fill="${color}" />`;
  };

  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="إحصائية الطلبات">
      <line x1="${PAD}" y1="${H - PAD}" x2="${W - PAD}" y2="${H - PAD}" stroke="#e5e7eb" stroke-width="1" />
      ${line('wait', '#ef4444')}
      ${line('active', '#f59e0b')}
      ${line('done', '#00b9cf')}
      <g class="chart-cursor is-off" aria-hidden="true">
        <line class="chart-cursor-line" y1="${PAD}" y2="${H - PAD}" vector-effect="non-scaling-stroke" />
        <circle class="chart-cursor-dot" data-series="wait" r="3.2" fill="#ef4444" />
        <circle class="chart-cursor-dot" data-series="active" r="3.2" fill="#f59e0b" />
        <circle class="chart-cursor-dot" data-series="done" r="3.2" fill="#00b9cf" />
      </g>
    </svg>
    <div class="chart-tip is-off" id="chart-tip"></div>
    <div class="chart-x">
      <span>${esc(buckets[0].label)}</span>
      <span>${esc(buckets[Math.floor((n - 1) / 2)].label)}</span>
      <span>${esc(buckets[n - 1].label)}</span>
    </div>`;
  adminChartState = { buckets, W, H, PAD, xs: buckets.map((_, i) => x(i)), y };
  bindChartScrub();
}

// v562 — مؤشر على الشارت: لما يلمس أو يسحب صباعه (أو يحرك الماوس) يظهر خط رأسي
// عند أقرب نقطة، وفوقه التاريخ وأرقام النقطة (بانتظار / قيد / تم)، ويختفي لما يشيل إيده.
let adminChartState = null;
let adminChartBound = false;

function chartTipHtml(b) {
  return `<div class="chart-tip-date">${esc(b.label)}</div>
    <div class="chart-tip-row"><i style="background:#ef4444"></i> بانتظار التنفيذ <b>${b.wait}</b></div>
    <div class="chart-tip-row"><i style="background:#f59e0b"></i> قيد التنفيذ <b>${b.active}</b></div>
    <div class="chart-tip-row"><i style="background:#00b9cf"></i> تم التنفيذ <b>${b.done}</b></div>`;
}

function chartScrubHide() {
  const box = $('#admin-chart');
  if (!box) return;
  const g = box.querySelector('.chart-cursor');
  const tip = box.querySelector('.chart-tip');
  if (g) g.classList.add('is-off');
  if (tip) tip.classList.add('is-off');
}

function chartScrubAt(clientX) {
  const box = $('#admin-chart');
  const st = adminChartState;
  if (!box || !st) return;
  const rect = box.getBoundingClientRect();
  if (!rect.width) return;
  const vbX = ((clientX - rect.left) / rect.width) * st.W;
  let best = 0;
  let bestD = Infinity;
  st.xs.forEach((v, i) => { const d = Math.abs(v - vbX); if (d < bestD) { bestD = d; best = i; } });
  const b = st.buckets[best];
  const cx = st.xs[best];
  const g = box.querySelector('.chart-cursor');
  const tip = box.querySelector('.chart-tip');
  if (!g || !tip) return;
  g.classList.remove('is-off');
  const vline = g.querySelector('.chart-cursor-line');
  if (vline) { vline.setAttribute('x1', cx.toFixed(1)); vline.setAttribute('x2', cx.toFixed(1)); }
  g.querySelectorAll('.chart-cursor-dot').forEach((dot) => {
    dot.setAttribute('cx', cx.toFixed(1));
    dot.setAttribute('cy', st.y(b[dot.dataset.series]).toFixed(1));
  });
  tip.innerHTML = chartTipHtml(b);
  tip.classList.remove('is-off');
  const tipW = tip.offsetWidth;
  const left = Math.min(Math.max((cx / st.W) * rect.width - tipW / 2, 2), Math.max(2, rect.width - tipW - 2));
  tip.style.left = `${left.toFixed(0)}px`;
}

function bindChartScrub() {
  const box = $('#admin-chart');
  if (!box || adminChartBound) return;
  adminChartBound = true;
  box.addEventListener('pointerdown', (e) => { chartScrubAt(e.clientX); });
  box.addEventListener('pointermove', (e) => { chartScrubAt(e.clientX); });
  box.addEventListener('pointerup', chartScrubHide);
  box.addEventListener('pointercancel', chartScrubHide);
  box.addEventListener('pointerleave', chartScrubHide);
}

let adminCustRows = [];
let adminCustSearch = '';
let bannedRows = [];

// ===== قوايم الأدمن: صف بالاسم بس، ضغط يفتح صفحة تفاصيل، ووضع تحديد مع حذف جماعي =====
const ADMIN_LISTS = {
  orders:      { el: '#admin-orders-list',   title: 'الطلبات',   one: 'طلب',    open: () => openAdminOrders(),      reload: () => loadAdminOrders() },
  customers:   { el: '#admin-cust-list',     title: 'العملاء',   one: 'عميل',   open: () => openAdminCustomers(),   reload: () => loadAdminCustomers() },
  technicians: { el: '#admin-tech-list',     title: 'الفنيين',   one: 'فني',    open: () => openAdminTechnicians(), reload: () => loadAdminTechnicians() },
  areas:       { el: '#admin-area-list',     title: 'المناطق',   one: 'منطقة',  open: () => openAdminAreas(),       reload: () => loadAdminAreas() },
  banned:      { el: '#banned-list',         title: 'المحظورين', one: 'رقم',    open: () => openAdminBanned(),      reload: () => loadBanned() },
  messages:    { el: '#admin-messages-list', title: 'الرسائل',   one: 'رسالة',  open: () => openAdminMessages(),    reload: () => loadAdminMessages() },
};

const adminSel = { section: null, mode: false, ids: new Set() };

function adminResetSel(section) {
  adminSel.section = section || null;
  adminSel.mode = false;
  adminSel.ids = new Set();
}

// كل قسم بيرجّع صفوف: المعرف + الاسم + سطر صغير تحت الاسم
function adminItems(section) {
  if (section === 'orders') {
    return adminOrdersFull
      .filter((o) => adminOrderMatches(o, adminOrderNames))
      .map((o) => ({
        id: o.id,
        kind: 'order',
        // v566 — كارت الطلب في قايمة المدير: سطرين. الأول: اسم العميل يمين، والتخصص شمال،
        // ورقم الطلب على أقصى الشمال جنب التخصص. التاني: المحافظة والحي يمين، والحالة شمال.
        no: o.order_no ? `(${o.order_no})` : '',
        name: (adminOrderNames[o.customer_id] || {}).full_name || o.customer_name || 'عميل',
        place: addressParts(o.address).head,
        spec: orderTitle(o) || 'طلب',
        status: o.status,
      }));
  }
  if (section === 'customers') {
    const q = adminCustSearch.trim().toLowerCase();
    return adminCustRows
      .filter((c) => (!q ? true : [c.full_name, c.phone].filter(Boolean).join(' ').toLowerCase().includes(q)))
      .sort((a, b) => b.total - a.total)
      .map((c) => ({ id: c.id, title: c.full_name || 'بدون اسم', sub: `${c.total} طلب · ${c.done} خلص`, locked: String(c.id) === adminSelfId() }));
  }
  if (section === 'technicians') {
    const q = adminTechSearch.trim().toLowerCase();
    let rows = adminTechRows.filter((t) => (!q ? true
      : [t.full_name, t.phone, (t.specialties || []).join(' ')].filter(Boolean).join(' ').toLowerCase().includes(q)));
    rows = rows.sort((a, b) => {
      if (adminTechSort === 'name') return String(a.full_name || '').localeCompare(String(b.full_name || ''), 'ar');
      if (adminTechSort === 'rating') return (b.rating || 0) - (a.rating || 0);
      return b.done - a.done;
    });
    return rows.map((t) => ({
      id: t.id,
      title: t.full_name || 'بدون اسم',
      verified: !!t.is_verified,
      sub: [`${t.done} خلصها`, t.rating !== null ? `★ ${t.rating.toFixed(1)} (${t.ratingCount})` : 'مفيش تقييم'].join(' · '),
      locked: String(t.id) === adminSelfId(),
    }));
  }
  if (section === 'areas') {
    // v438 — كل المناطق (المحافظة فلتر اختياري)، والأكتر طلبات الأول وبعدها أبجدي
    const gov = String(adminAreaGov || '');
    return adminAreas
      .filter((a) => (!gov ? true : String(a.governorate_id) === gov))
      .sort((a, b) => (b.orders || 0) - (a.orders || 0)
        || String(a.name).localeCompare(String(b.name), 'ar'))
      .map((a) => ({ id: a.id, title: a.name, sub: `${a.orders} طلب · ${a.is_open ? 'مفتوحة' : 'مقفولة'}` }));
  }
  if (section === 'banned') {
    return bannedRows.map((b) => ({ id: b.id, title: b.phone, sub: b.reason || 'بدون سبب' }));
  }
  if (section === 'messages') {
    return adminSupport.map((m) => ({
      id: m.id,
      title: m.name || 'عميل',
      sub: `${fmtDate(m.created_at)}${m.reply ? ' · اترد عليها' : ''}`,
    }));
  }
  return [];
}

function adminRowHtml(section, item) {
  if (item.kind === 'order') {
    const picked = adminSel.mode && adminSel.section === section && adminSel.ids.has(String(item.id));
    const statusLabel = STATUS_LABELS[item.status] || item.status;
    return `<button class="admin-item admin-item-order${picked ? ' is-picked' : ''}" data-admin-item="${esc(section)}|${esc(item.id)}" type="button">
      ${adminSel.mode ? '<span class="admin-check" aria-hidden="true"></span>' : ''}
      <span class="admin-order-body">
        <span class="admin-order-row">
          <span class="admin-order-right">${esc(item.name)}</span>
          <span class="admin-order-left-group">
            <span class="admin-order-left">${esc(item.spec)}</span>
            ${item.no ? `<span class="admin-order-no">${esc(item.no)}</span>` : ''}
          </span>
        </span>
        <span class="admin-order-row">
          <span class="admin-order-right">${esc(item.place)}</span>
          <span class="admin-order-left">${esc(statusLabel)}</span>
        </span>
      </span>
    </button>`;
  }
  if (item.locked) {
    return `<button class="admin-item is-locked" type="button" disabled aria-disabled="true">
      <span class="admin-item-main">
        <strong>${esc(item.title)}${verifiedBadgeHtml(item.verified)}</strong>
        ${item.sub ? `<small>${esc(item.sub)}</small>` : ''}
        <small class="admin-lock-note">حسابك — مش بيتحذف</small>
      </span>
    </button>`;
  }
  const on = adminSel.mode && adminSel.section === section && adminSel.ids.has(String(item.id));
  return `<button class="admin-item${on ? ' is-picked' : ''}" data-admin-item="${esc(section)}|${esc(item.id)}" type="button">
    ${adminSel.mode ? '<span class="admin-check" aria-hidden="true"></span>' : ''}
    <span class="admin-item-main">
      <strong>${esc(item.title)}${verifiedBadgeHtml(item.verified)}</strong>
      ${item.sub ? `<small>${esc(item.sub)}</small>` : ''}
    </span>
  </button>`;
}

function adminRenderList(section) {
  const conf = ADMIN_LISTS[section];
  const box = $(conf.el);
  if (!box || !conf) return;
  if (adminSel.section !== section) { adminPages[section] = 1; adminResetSel(section); }
  const items = adminItems(section);
  const picked = adminSel.ids.size;
  const toolbar = `<div class="admin-toolbar">
    <button class="btn btn-quiet btn-sm" data-admin-sel="toggle" type="button">${adminSel.mode ? 'إلغاء' : 'تحديد'}</button>
    ${adminSel.mode ? `<button class="btn btn-quiet btn-sm" data-admin-sel="all" type="button">تحديد الكل</button>
      <span class="admin-sel-count">محدد: ${picked}</span>
      <button class="btn btn-ghost btn-sm" data-admin-sel="delete" type="button"${picked ? '' : ' disabled'}>حذف</button>` : ''}
  </div>`;
  // v453 — أي قايمة في القايمة المقسّمة بتتعرض 100 في الصفحة، وشريط الصفحات تحت
  // v631 — الطلبات والعملاء والفنيين بقوا صفحة صفحة من السيرفر: الصفحة اللي في الإيد هي الصفحة
  if (ADMIN_SERVER_LISTS.indexOf(section) !== -1) {
    const total = Number(adminServerTotal[section] || 0);
    const pages = Math.max(1, Math.ceil(total / ADMIN_SERVER_PAGE));
    const page = Math.min(Math.max(1, adminServerPage[section] || 1), pages);
    adminServerPage[section] = page;
    box.innerHTML = toolbar + (items.length
      ? `<div class="admin-list">${items.map((item) => adminRowHtml(section, item)).join('')}</div>${pagerHtml('admin:' + section, page, pages, total, conf.one, true)}`
      : '<div class="empty">مفيش حاجة هنا.</div>');
    return;
  }
  if (ADMIN_PAGED.indexOf(section) !== -1) {
    const pages = Math.max(1, Math.ceil(items.length / ADMIN_PAGE_SIZE));
    const page = Math.min(Math.max(1, adminPages[section] || 1), pages);
    adminPages[section] = page;
    const slice = items.slice((page - 1) * ADMIN_PAGE_SIZE, page * ADMIN_PAGE_SIZE);
    box.innerHTML = toolbar + (items.length
      ? `<div class="admin-list">${slice.map((item) => adminRowHtml(section, item)).join('')}</div>${pagerHtml('admin:' + section, page, pages, items.length, conf.one)}`
      : '<div class="empty">مفيش حاجة هنا.</div>');
    return;
  }
  box.innerHTML = toolbar + (items.length
    ? `<div class="admin-list">${items.map((item) => adminRowHtml(section, item)).join('')}</div>`
    : '<div class="empty">مفيش حاجة هنا.</div>');
}

// v453 — شريط صفحات موحّد: السابق (يمين) ← الأرقام ← التالي ← النهاية
// v455 — نفس الشريط بقى بيتستخدم في قوايم العميل كمان (key = 'cust-orders')
// v541 — always: الشريط يظهر حتى لو الطلبات كلها في صفحة واحدة (قايمة الطلبات عند الفني)
function pagerHtml(key, page, pages, total, one, always) {
  if (pages <= 1 && !always) return '';
  // v454 — أرقام الصفحات في نافذة من 5 أرقام بتتحرك مع الصفحة الحالية
  const nums = [];
  const win = 5;
  // v542 — 5 أرقام بس في المرة: نافذة بتزحف خطوة 4 صفحات مع كل اختيار.
  // 1..5 ← تختار 5 تبقى 5..9 ← تختار 9 تبقى 9..13، وهكذا.
  let from = 1 + 4 * Math.floor((Math.max(1, page) - 1) / 4);
  from = Math.min(Math.max(1, from), Math.max(1, pages - win + 1));
  const to = Math.min(pages, from + win - 1);
  for (let i = from; i <= to; i += 1) {
    nums.push(`<button class="btn btn-sm ${i === page ? 'btn-primary' : 'btn-quiet'}" data-page="${i}" type="button">${i}</button>`);
  }
  const atFirst = page <= 1;
  const atLast = page >= pages;
  return `<div class="admin-pager" data-page-key="${esc(key)}">
    <span class="admin-pager-info">${total} ${esc(one)} · صفحة ${page} من ${pages}</span>
    <div class="admin-pager-btns">
      <button class="btn btn-sm btn-quiet admin-pg-arrow" data-page="prev" type="button" aria-label="السابق" title="السابق"${atFirst ? ' disabled aria-disabled="true"' : ''}>›</button>
      ${nums.join('')}
      <button class="btn btn-sm btn-quiet admin-pg-arrow" data-page="next" type="button" aria-label="التالي" title="التالي"${atLast ? ' disabled aria-disabled="true"' : ''}>‹</button>
      <button class="btn btn-sm btn-quiet admin-pg-arrow admin-pg-double" data-page="last" type="button" aria-label="النهاية" title="النهاية"${atLast ? ' disabled aria-disabled="true"' : ''}>‹‹</button>
    </div>
  </div>`;
}

function adminDetailBody(section, id) {
  const key = String(id);
  if (section === 'orders') {
    const o = adminOrdersFull.find((x) => String(x.id) === key);
    return o ? adminOrderCard(o, adminOrderNames) : '<div class="empty">الطلب مش موجود.</div>';
  }
  if (section === 'customers') {
    const c = adminCustRows.find((x) => String(x.id) === key);
    if (!c) return '<div class="empty">العميل مش موجود.</div>';
    return `<article class="card"><ul class="meta">
      <li><b>الاسم:</b> ${esc(c.full_name || 'بدون اسم')}</li>
      <li><b>الهاتف:</b> ${c.phone ? phoneChipHtml(c.phone) : 'مفيش رقم'}</li>
      <li><b>عدد الطلبات:</b> ${c.total}</li>
      <li><b>خلص منهم:</b> ${c.done}</li>
      <li><b>مسجل من:</b> ${esc(fmtDate(c.created_at))}</li>
      <li><b>المعرف:</b> ${esc(String(c.id).slice(0, 8))}</li>
    </ul></article>`;
  }
  if (section === 'technicians') {
    const t = adminTechRows.find((x) => String(x.id) === key);
    if (!t) return '<div class="empty">الفني مش موجود.</div>';
    return `<article class="card"><ul class="meta">
      <li><b>الاسم:</b> ${esc(t.full_name || 'بدون اسم')}</li>
      <li><b>الهاتف:</b> ${t.phone ? phoneChipHtml(t.phone) : 'مفيش رقم'}</li>
      <li><b>التخصصات:</b> ${(t.specialties || []).length ? esc(t.specialties.join('، ')) : 'مفيش'}</li>
      <li><b>التقييم:</b> ${t.rating !== null ? `★ ${t.rating.toFixed(1)} (${t.ratingCount})` : 'مفيش تقييم'}</li>
      <li><b>تم التنفيذ:</b> ${t.done}</li>
      <li><b>شغال عليها:</b> ${t.active}</li>
      <li><b>فني معتمد:</b> ${t.is_verified ? 'أيوه' : 'لأ'}</li>
      <li><b>مسجل من:</b> ${esc(fmtDate(t.created_at))}</li>
    </ul>
    <div class="card-actions">
      <button class="area-toggle ${t.is_verified ? 'is-open' : 'is-closed'}" data-verified-toggle="${esc(t.id)}" type="button">${t.is_verified ? 'شيل العلامة الزرقا' : 'فعّل العلامة الزرقا'}</button>
    </div></article>`;
  }
  if (section === 'areas') {
    const a = adminAreas.find((x) => String(x.id) === key);
    if (!a) return '<div class="empty">المنطقة مش موجودة.</div>';
    const gov = (catalog.governorates || []).find((g) => String(g.id) === String(a.governorate_id));
    return `<article class="card"><ul class="meta">
      <li><b>المنطقة:</b> ${esc(a.name)}</li>
      <li><b>المحافظة:</b> ${esc(gov ? gov.name : '—')}</li>
      <li><b>الحالة:</b> ${a.is_open ? 'مفتوحة' : 'مقفولة'}</li>
      <li><b>الطلبات:</b> ${a.orders}</li>
    </ul>
    <div class="card-actions">
      <button class="area-toggle ${a.is_open ? 'is-open' : 'is-closed'}" data-area-toggle="${esc(a.id)}" type="button">${a.is_open ? 'اقفلها' : 'افتحها'}</button>
      <button class="area-edit" data-area-edit="${esc(a.id)}" type="button">تعديل الاسم</button>
    </div></article>`;
  }
  if (section === 'banned') {
    const b = bannedRows.find((x) => String(x.id) === key);
    if (!b) return '<div class="empty">الرقم مش موجود.</div>';
    return `<article class="card"><ul class="meta">
      <li><b>الرقم:</b> ${esc(b.phone)}</li>
      <li><b>السبب:</b> ${esc(b.reason || '—')}</li>
      <li><b>اتحظر في:</b> ${esc(fmtDate(b.created_at))}</li>
    </ul>
    <div class="card-actions"><button class="area-edit" data-unban="${esc(b.id)}" type="button">فك الحظر</button></div></article>`;
  }
  if (section === 'messages') {
    const m = adminSupport.find((x) => String(x.id) === key);
    if (!m) return '<div class="empty">الرسالة مش موجودة.</div>';
    return `<article class="card">
      <div class="card-head"><strong>${esc(m.name || 'عميل')}</strong><span class="support-when">${esc(fmtDate(m.created_at))}</span></div>
      <p class="support-body">${esc(m.body)}</p>
      ${m.phone ? `<p class="muted small">${esc(m.phone)}</p>` : ''}
      ${m.reply
        ? `<div class="support-reply"><b>ردك:</b> ${esc(m.reply)}</div>`
        : `<textarea class="admin-reply-box" data-reply-for="${esc(m.id)}" rows="2" placeholder="اكتب الرد..."></textarea>
           <div class="card-actions"><button class="btn btn-primary btn-sm" data-reply-send="${esc(m.id)}" type="button">ابعت الرد</button></div>`}
    </article>`;
  }
  return '';
}

let adminDetailSection = null;

function adminOpenDetail(section, id) {
  adminDetailSection = section;
  $('#admin-detail-title').textContent = ADMIN_LISTS[section].title;
  $('#admin-detail-body').innerHTML = adminDetailBody(section, id);
  adminShow('admin-detail', { section, id });
  window.scrollTo({ top: 0 });
}

// كل حذف بيمر على دالة SECURITY DEFINER في قاعدة البيانات (admin_delete_*)
// لأن RLS بيمنع المسح من الكلاينت، والمسح من الكلاينت كان بيرجع «فشل» من غير سبب.
// لو الدالة مش متشغّلة، الرسالة بتقول اسم الدالة اللي ناقصة بدل ما تسكت.

let adminPhotoWarned = false;

async function adminRpcCall(fn, args) {
  lockLastTap();
  const { error } = await supabase.rpc(fn, args);
  if (!error) return null;
  const raw = String(error.message || '');
  if (/does not exist|42P01|Could not find the function|404/i.test(raw)) {
    return `الدالة ${fn} مش متشغّلة على قاعدة البيانات، فالحذف مش هيتم. شغّل بلوك الـSQL بتاع v399 وجرّب تاني.`;
  }
  const mapped = mapError(error) || '';
  if (!mapped) return raw || 'حصل خطأ مش معروف.';
  // بنحط نص الخطأ الأصلي جنب الرسالة العربي عشان السبب يبان مش يتخبى
  return mapped.includes(raw) || !raw ? mapped : `${mapped}\nنص الخطأ: ${raw}`;
}

// مسارات ملفات الصور لطلبات معيّنة (بنقراها قبل المسح عشان نعرف نشيل الملفات بعده)
async function adminPhotoPathsForOrders(orderIds) {
  if (!orderIds.length) return [];
  const { data } = await supabase.from('order_photos').select('path').in('order_id', orderIds);
  return (data || []).map((p) => p.path).filter(Boolean);
}

// ملفات الصور بتتشال من الستوريج بعد نجاح المسح. لو الصلاحية رفضت بنقول للمشرف.
async function adminRemovePhotoFiles(paths) {
  if (!paths.length) return;
  let failed = false;
  try {
    const { error } = await supabase.storage.from(PHOTO_BUCKET).remove(paths);
    failed = Boolean(error);
  } catch (e) { failed = true; }
  if (failed && !adminPhotoWarned) {
    adminPhotoWarned = true;
    toast('الصور اتمسحت من قاعدة البيانات بس ملفاتها لسه في التخزين، محتاجة صلاحية أدمن على الستوريج.', 'error');
  }
}

// الطلبات: دالة واحدة بتمسح الطلبات وكل اللي متعلق بيها
async function adminDeleteOrdersDeep(ids) {
  const orderIds = ids.map(String);
  const paths = await adminPhotoPathsForOrders(orderIds);
  const error = await adminRpcCall('admin_delete_orders', { p_ids: orderIds });
  if (error) return error;
  await adminRemovePhotoFiles(paths);
  return null;
}

// عميل أو فني: دالة واحدة بتمسح طلباته وعروضه وتقييماته وبروفايله وحساب الدخول
async function adminDeletePersonDeep(personId) {
  if (String(personId) === adminSelfId()) return 'مش ممكن تمسح حسابك انت.';
  const [asCust, asTech] = await Promise.all([
    supabase.from('orders').select('id').eq('customer_id', personId),
    supabase.from('orders').select('id').eq('technician_id', personId),
  ]);
  const orderIds = [...new Set([...(asCust.data || []), ...(asTech.data || [])].map((o) => o.id))];
  const paths = await adminPhotoPathsForOrders(orderIds);
  const error = await adminRpcCall('admin_delete_person', { p_profile_id: personId });
  if (error) return error;
  await adminRemovePhotoFiles(paths);
  return null;
}

// الأرقام المحظورة والمناطق والرسائل: دالة عامة بأسماء جداول مسموحة بس
const ADMIN_DELETE_TABLES = { areas: 'areas', banned: 'banned_numbers', messages: 'support_messages' };

async function adminDeleteRowsDeep(section, ids) {
  const table = ADMIN_DELETE_TABLES[section];
  if (!table) return 'القسم ده مش معروف.';
  return adminRpcCall('admin_delete_rows', { p_table: table, p_ids: ids.map(String) });
}

async function adminDeleteOne(section, id) {
  if (section === 'orders') return adminDeleteOrdersDeep([id]);
  if (section === 'customers' || section === 'technicians') return adminDeletePersonDeep(id);
  return adminDeleteRowsDeep(section, [id]);
}

async function adminBulkDelete() {
  const section = adminSel.section;
  const ids = [...adminSel.ids];
  if (!section || !ids.length) return;
  const conf = ADMIN_LISTS[section];
  const people = section === 'customers' || section === 'technicians';
  const note = people
    ? '\nومعاهم كل طلباتهم وعروضهم وتقييماتهم وصورهم، وحساب الدخول نفسه، عشان ميفضلش حاجة معلقة.'
    : '';
  const ok = await appConfirm(`هل أنت متأكد؟ هيتم حذف ${ids.length} ${conf.one} نهائي، ومفيش رجوع.${note}`, { okText: 'حذف نهائي', cancelText: 'إلغاء' });
  if (!ok) return;

  // الطلبات بنداء واحد، والباقي عنصر عنصر عشان نعرف مين فشل وليه
  const failures = [];
  if (section === 'orders') {
    const error = await adminDeleteOrdersDeep(ids);
    if (error) failures.push(error);
  } else {
    for (const id of ids) {
      const error = await adminDeleteOne(section, id);
      if (error) failures.push(error);
    }
  }

  const failed = section === 'orders' ? (failures.length ? ids.length : 0) : failures.length;
  const doneCount = ids.length - failed;

  adminSel.mode = false;
  adminSel.ids = new Set();
  await conf.reload().catch(() => {});
  await loadAdminDashboard().catch(() => {});

  if (!failed) { toast(`اتمسح ${doneCount}.`); return; }

  console.error('admin bulk delete failures', failures);
  const firstError = String(failures[0] || '').slice(0, 300);
  await appAlert(`اتمسح ${doneCount}، وفشل ${failed} من ${ids.length}.\n\nسبب الفشل: ${firstError}`, 'تمام');
}


function onAdminListClick(event) {
  const selBtn = event.target.closest('[data-admin-sel]');
  if (selBtn) {
    const action = selBtn.dataset.adminSel;
    const section = adminSel.section;
    if (!section) return;
    if (action === 'toggle') {
      adminSel.mode = !adminSel.mode;
      adminSel.ids = new Set();
    } else if (action === 'all') {
      const ids = adminItems(section).filter((i) => !i.locked).map((i) => String(i.id));
      const allPicked = ids.length && ids.every((id) => adminSel.ids.has(id));
      adminSel.ids = new Set(allPicked ? [] : ids);
    } else if (action === 'delete') {
      adminBulkDelete();
      return;
    }
    adminRenderList(section);
    return;
  }
  const item = event.target.closest('[data-admin-item]');
  if (item) {
    const [section, id] = String(item.dataset.adminItem).split('|');
    if (adminSel.mode && adminSel.section === section) {
      if (adminSel.ids.has(id)) adminSel.ids.delete(id);
      else adminSel.ids.add(id);
      adminRenderList(section);
    } else {
      adminOpenDetail(section, id);
    }
  }
}

const ADMIN_SCREENS = ['admin-home', 'admin-settings', 'admin-orders', 'admin-areas', 'admin-messages', 'admin-technicians', 'admin-customers', 'admin-banned', 'admin-detail'];

function hideAdminScreens() {
  ADMIN_SCREENS.forEach((id) => {
    const el = $(`#${id}`);
    if (el) el.classList.add('hidden');
  });
}

// بتفتح شاشة إدارة وبتسجّلها في السجل (إلا لو بنرجع لشاشة قديمة)
function adminShow(screen, extra) {
  hideAdminScreens();
  const el = $(`#${screen}`);
  if (el) el.classList.remove('hidden');
  if (!adminSilentNav) {
    const top = adminStack[adminStack.length - 1];
    const same = top && top.screen === screen && String(top.id || '') === String((extra && extra.id) || '');
    if (!same) {
      adminStack.push({ screen, ...(extra || {}) });
      if (adminStack.length > 20) adminStack.shift();
    }
  }
  syncBackBtn();
}

function adminStackTop() {
  return adminStack[adminStack.length - 1] || { screen: 'admin-home' };
}

// حساب الأدمن نفسه بيفضل موجود في البيانات وبيظهر في القايمة زي ما هو،
// بس الصف بتاعه مقفول: مش بيتفتح ومش بيتحدد ومش بيتمسح. العدّادات مش بتتغير.
function adminSelfId() {
  return adminActive && profile && profile.id ? String(profile.id) : '';
}

function adminRestoreScreen(screen) {
  const openers = {
    'admin-settings': openAdminSettings,
    'admin-orders': openAdminOrders,
    'admin-areas': openAdminAreas,
    'admin-messages': openAdminMessages,
    'admin-technicians': openAdminTechnicians,
    'admin-customers': openAdminCustomers,
    'admin-banned': openAdminBanned,
  };
  if (openers[screen]) openers[screen]();
}

// خطوة واحدة لورا جوه لوحة الإدارة — زي الفني والعميل بالظبط.
// على شاشة اللوحة الرئيسية «رجوع» بيبقى مقفول ومش بيخرج من اللوحة.
function adminGoBack() {
  if (!adminActive) return false;
  if (adminStack.length <= 1) {
    // v438 — فيه شاشة إدارية مفتوحة والسجل فاضي: «رجوع» يرجّع لوحة الإدارة
    if (currentAdminScreen() !== 'admin-home') {
      adminStack = [{ screen: 'admin-home' }];
      adminSilentNav = true;
      try {
        hideAdminScreens();
        $('#admin-home').classList.remove('hidden');
        loadAdminDashboard();
      } finally {
        adminSilentNav = false;
      }
      syncBackBtn();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return true;
    }
    syncBackBtn();
    return true;
  }
  adminStack.pop();
  const target = adminStackTop();
  adminSilentNav = true;
  try {
    if (target.screen === 'admin-detail') {
      adminOpenDetail(target.section, target.id);
    } else if (target.screen === 'admin-home') {
      hideAdminScreens();
      $('#admin-home').classList.remove('hidden');
      loadAdminDashboard();
    } else {
      adminRestoreScreen(target.screen);
    }
  } finally {
    adminSilentNav = false;
  }
  syncBackBtn();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  return true;
}

async function openAdminCustomers() {
  adminShow('admin-customers');
  await loadAdminCustomers();
}

// v631 — العملاء صفحة صفحة من السيرفر، وعدّاد طلبات كل عميل لصفوف الصفحة دي بس
async function loadAdminCustomers() {
  const list = $('#admin-cust-list');
  list.innerHTML = '<p class="muted center">بيتحمّل...</p>';
  const page = Math.max(1, adminServerPage.customers || 1);
  const size = ADMIN_SERVER_PAGE;
  let q = supabase.from('profiles')
    .select('id,full_name,phone,role,created_at', { count: 'exact' })
    .neq('role', 'technician');
  const term = adminCustSearch.trim();
  if (term) q = q.or(`full_name.ilike.%${term}%,phone.ilike.%${term}%`);
  const { data, error, count } = await q
    .order('created_at', { ascending: false })
    .range((page - 1) * size, page * size - 1);
  if (error) {
    list.innerHTML = `<p class="error">${esc(mapError(error))}</p>`;
    return;
  }
  adminServerTotal.customers = Number(count || 0);
  const rows = data || [];
  const counts = {};
  const ids = rows.map((c) => c.id).filter(Boolean);
  if (ids.length) {
    const { data: ords } = await supabase.from('orders').select('customer_id,status').in('customer_id', ids);
    (ords || []).forEach((o) => {
      if (!o.customer_id) return;
      counts[o.customer_id] = counts[o.customer_id] || { total: 0, done: 0 };
      counts[o.customer_id].total += 1;
      if (o.status === 'done') counts[o.customer_id].done += 1;
    });
  }
  adminCustRows = rows.map((c) => ({
    ...c,
    total: (counts[c.id] || {}).total || 0,
    done: (counts[c.id] || {}).done || 0,
  })).sort((a, b) => b.total - a.total);
  renderAdminCustomers();
}

function renderAdminCustomers() {
  adminRenderList('customers');
}

async function openAdminBanned() {
  adminShow('admin-banned');
  await loadBanned();
}

async function loadBanned() {
  const list = $('#banned-list');
  list.innerHTML = '<p class="muted center">بيتحمّل...</p>';
  const { data, error } = await supabase
    .from('banned_numbers')
    .select('id,phone,reason,created_at')
    .order('created_at', { ascending: false })
    .limit(300);
  if (error) {
    list.innerHTML = `<p class="error">${esc(mapError(error))}</p>`;
    return;
  }
  bannedRows = data || [];
  adminRenderList('banned');
}

async function adminBanNumber() {
  lockLastTap();
  const errorBox = $('#banned-error');
  const phoneInput = $('#banned-phone');
  const reasonInput = $('#banned-reason');
  setErr(errorBox, '');
  const phone = phoneInput.value.replace(/[\s-]/g, '').trim();
  if (!/^\+?[0-9]{8,15}$/.test(phone)) {
    setErr(errorBox, 'الرقم مش مظبوط. اكتبه زي 01012345678.');
    return;
  }
  const { error } = await supabase.from('banned_numbers').insert({
    phone,
    reason: reasonInput.value.trim() || null,
    created_by: profile.id,
  });
  if (error) {
    setErr(errorBox, mapError(error));
    return;
  }
  phoneInput.value = '';
  reasonInput.value = '';
  toast('الرقم اتحظر.');
  await loadBanned();
}

async function adminUnban(id) {
  lockLastTap();
  const { error } = await supabase.from('banned_numbers').delete().eq('id', id);
  if (error) {
    toast(mapError(error), 'error');
    return;
  }
  toast('اتفك الحظر.');
  await loadBanned();
}

async function isPhoneBanned(phone) {
  if (!phone) return false;
  const clean = String(phone).replace(/[\s-]/g, '');
  const { data, error } = await supabase
    .from('banned_numbers')
    .select('id')
    .or(`phone.eq.${clean},phone.eq.${clean.replace(/^\+/, '')}`)
    .limit(1);
  if (error) return false;
  return (data || []).length > 0;
}

let adminTechRows = [];
let adminTechSort = 'orders';
let adminTechSearch = '';

async function openAdminTechnicians() {
  adminShow('admin-technicians');
  await loadAdminTechnicians();
}

// v631 — الفنيين صفحة صفحة من السيرفر، ومجاميعهم للصفوف المعروضة بس
async function loadAdminTechnicians() {
  const list = $('#admin-tech-list');
  list.innerHTML = '<p class="muted center">بيتحمّل...</p>';
  const page = Math.max(1, adminServerPage.technicians || 1);
  const size = ADMIN_SERVER_PAGE;
  const techSearch = adminTechSearch.trim();
  const fetchTechPage = async (cols) => {
    let q = supabase.from('profiles').select(cols, { count: 'exact' }).eq('role', 'technician');
    if (techSearch) q = q.or(`full_name.ilike.%${techSearch}%,phone.ilike.%${techSearch}%`);
    return q.order('created_at', { ascending: false }).range((page - 1) * size, page * size - 1);
  };
  // صور الفنيين في قايمة الأدمن (مع رجوع تلقائي لو العمود لسه مش متضاف)
  let profilesRes = await fetchTechPage('id,full_name,phone,specialties,created_at,avatar_path,is_verified');
  if (profilesRes.error && /avatar_path|is_verified/.test(String(profilesRes.error.message || ''))) {
    profilesRes = await fetchTechPage('id,full_name,phone,specialties,created_at,avatar_path');
  }
  if (profilesRes.error && /avatar_path|is_verified/.test(String(profilesRes.error.message || ''))) {
    profilesRes = await fetchTechPage('id,full_name,phone,specialties,created_at');
  }
  adminServerTotal.technicians = Number(profilesRes.count || 0);
  const pageIds = (profilesRes.data || []).map((t) => t.id).filter(Boolean);
  const [ordersRes, statsRes] = await Promise.all([
    pageIds.length
      ? supabase.from('orders').select('technician_id,status').in('technician_id', pageIds)
      : Promise.resolve({ data: [], error: null }),
    supabase.rpc('tech_rating_stats', { p_tech_ids: pageIds.length ? pageIds : null }),
  ]);
  // مجاميع النجوم لكل الفنيين من الدالة (بدون ملاحظات ولا صفوف).
  let statsRows = (!statsRes.error && statsRes.data) ? statsRes.data : null;
  if (!statsRows && isMissingRatingRpc(statsRes.error)) {
    const legacy = pageIds.length
      ? await supabase.from('order_ratings').select('technician_id,stars').in('technician_id', pageIds)
      : { data: [], error: null };
    statsRows = legacy.error ? [] : (legacy.data || []).map((r) => ({ technician_id: r.technician_id, stars: r.stars, cnt: 1 }));
  }

  if (profilesRes.error) {
    list.innerHTML = `<p class="error">${esc(mapError(profilesRes.error))}</p>`;
    return;
  }

  const done = {};
  const active = {};
  (ordersRes.data || []).forEach((o) => {
    if (!o.technician_id) return;
    if (o.status === 'done') done[o.technician_id] = (done[o.technician_id] || 0) + 1;
    else if (o.status === 'in_progress' || o.status === 'accepted') active[o.technician_id] = (active[o.technician_id] || 0) + 1;
  });

  const rateSum = {};
  const rateCount = {};
  (statsRows || []).forEach((r) => {
    const cnt = Number(r.cnt || 1);
    rateSum[r.technician_id] = (rateSum[r.technician_id] || 0) + (Number(r.stars) * cnt);
    rateCount[r.technician_id] = (rateCount[r.technician_id] || 0) + cnt;
  });

  adminTechRows = (profilesRes.data || []).map((t) => ({
    ...t,
    done: done[t.id] || 0,
    active: active[t.id] || 0,
    rating: rateCount[t.id] ? rateSum[t.id] / rateCount[t.id] : null,
    ratingCount: rateCount[t.id] || 0,
  }));
  await collectAvatarUrls(adminTechRows);
  renderAdminTechnicians();
}

function renderAdminTechnicians() {
  adminRenderList('technicians');
}

let adminSupport = [];

async function openAdminMessages() {
  adminShow('admin-messages');
  await loadAdminMessages();
}

async function loadAdminMessages() {
  const list = $('#admin-messages-list');
  list.innerHTML = '<p class="muted center">بيتحمّل...</p>';
  const { data, error } = await supabase
    .from('support_messages')
    .select('id,created_at,name,phone,body,reply,replied_at')
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) {
    list.innerHTML = `<p class="error">${esc(mapError(error))}</p>`;
    return;
  }
  adminSupport = data || [];
  adminRenderList('messages');
}

async function adminSendReply(id, button) {
  lockLastTap();
  const box = document.querySelector(`[data-reply-for="${id}"]`);
  const reply = box ? box.value.trim() : '';
  if (reply.length < 2) {
    toast('اكتب الرد الأول.', 'error');
    return;
  }
  button.disabled = true;
  const { error } = await supabase.from('support_messages')
    .update({ reply, replied_at: new Date().toISOString(), replied_by: profile.id })
    .eq('id', id);
  if (error) {
    toast(mapError(error), 'error');
    button.disabled = false;
    return;
  }
  toast('الرد اتبعت.');
  await loadAdminMessages();
}

let adminAreas = [];
let adminAreaGov = '';
// v453 — صفحات لكل قايمة في الأدمن: 100 صف في الصفحة
const ADMIN_PAGE_SIZE = 100;
const ADMIN_PAGED = ['orders', 'customers', 'technicians', 'areas'];
const adminPages = { orders: 1, customers: 1, technicians: 1, areas: 1 };

async function openAdminAreas() {
  adminPages.areas = 1;
  adminShow('admin-areas');
  await loadAdminAreas();
}

async function loadAdminAreas() {
  const list = $('#admin-area-list');
  list.innerHTML = '<p class="muted center">بيتحمّل...</p>';
  setErr('#admin-area-error', '');

  const govSelect = $('#admin-area-gov');
  if (!govSelect.options.length) {
    // v438 — «كل المحافظات» هو الافتراضي، والمحافظة بقت فلتر اختياري
    govSelect.innerHTML = '<option value="">كل المحافظات</option>' + catalog.governorates
      .map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`)
      .join('');
  }
  if (adminAreaGov === null || adminAreaGov === undefined) adminAreaGov = '';
  govSelect.value = String(adminAreaGov || '');

  const [areasRes, ordersRes] = await Promise.all([
    loadAreas(),
    supabase.from('orders').select('area_id').limit(2000),
  ]);

  if (areasRes.error) {
    list.innerHTML = `<p class="error">${esc(mapError(areasRes.error))}</p>`;
    return;
  }

  const counts = {};
  (ordersRes.data || []).forEach((o) => {
    if (o.area_id) counts[o.area_id] = (counts[o.area_id] || 0) + 1;
  });

  adminAreas = (areasRes.data || []).map((a) => ({ ...a, orders: counts[a.id] || 0 }));
  renderAdminAreas();
}

function renderAdminAreas() {
  adminRenderList('areas');
}

// v546 — الأدمن بيفعّل/يشيل العلامة الزرقا من الفني (بتمر على دالة في الداتابيز)
async function adminToggleVerified(id) {
  lockLastTap();
  const t = adminTechRows.find((x) => String(x.id) === String(id));
  if (!t) return;
  const next = !t.is_verified;
  const { error } = await supabase.rpc('admin_set_verified', { p_id: t.id, p_verified: next });
  if (error) {
    toast(mapError(error), 'error');
    return;
  }
  t.is_verified = next;
  techProfileCache.delete(String(t.id));
  renderAdminTechnicians();
  if (adminDetailSection === 'technicians') adminOpenDetail('technicians', t.id);
  toast(next ? 'اتفعلت العلامة الزرقا.' : 'اتشالت العلامة الزرقا.');
}

async function adminToggleArea(id) {
  lockLastTap();
  const area = adminAreas.find((a) => String(a.id) === String(id));
  if (!area) return;
  const { error } = await supabase.from('areas').update({ is_open: !area.is_open }).eq('id', area.id);
  if (error) {
    toast(mapError(error), 'error');
    return;
  }
  area.is_open = !area.is_open;
  renderAdminAreas();
  await loadCatalog().catch(() => {});
}

async function adminEditArea(id) {
  lockLastTap();
  const area = adminAreas.find((a) => String(a.id) === String(id));
  if (!area) return;
  const next = await appPrompt('اسم المنطقة الجديد:', area.name);
  if (next === null) return;
  const name = next.trim();
  if (name.length < 2) {
    toast('الاسم قصير.', 'error');
    return;
  }
  const { error } = await supabase.from('areas').update({ name }).eq('id', area.id);
  if (error) {
    toast(mapError(error), 'error');
    return;
  }
  area.name = name;
  renderAdminAreas();
  await loadCatalog().catch(() => {});
}

async function adminAddArea() {
  lockLastTap();
  const errorBox = $('#admin-area-error');
  const input = $('#admin-area-name');
  const name = input.value.trim();
  setErr(errorBox, '');
  if (name.length < 2) {
    setErr(errorBox, 'اكتب اسم المنطقة.');
    return;
  }
  // v438 — الفلتر بقى «كل المحافظات» افتراضي، فلازم محافظة محددة عشان الإضافة
  if (!Number(adminAreaGov)) {
    setErr(errorBox, 'اختار المحافظة الأول قبل ما تضيف.');
    return;
  }
  const { error } = await supabase.from('areas').insert({
    governorate_id: Number(adminAreaGov),
    name,
  });
  if (error) {
    setErr(errorBox, mapError(error));
    return;
  }
  input.value = '';
  toast('المنطقة اتضافت.');
  await loadAdminAreas();
  await loadCatalog().catch(() => {});
}

let adminOrdersFull = [];
let adminOrderFilter = 'all';
let adminOrderSearch = '';
let adminTechList = [];

async function openAdminOrders() {
  adminShow('admin-orders');
  await loadAdminOrders();
}

// v631 — طلبات الأدمن صفحة صفحة من السيرفر (كان أول ٣٠٠ طلب بس)،
// والفلتر والبحث بيتموا في السيرفر عشان الصفحات تبقى صح.
function adminOrderStatusFilter(query) {
  const group = adminOrderFilter;
  if (group === 'wait') return query.in('status', ['open', 'accepted']);
  if (group === 'active') return query.eq('status', 'in_progress');
  if (group === 'done') return query.eq('status', 'done');
  if (group === 'cancelled') return query.eq('status', 'cancelled');
  return query;
}

async function loadAdminOrders() {
  const list = $('#admin-orders-list');
  list.innerHTML = '<p class="muted center">بيتحمّل...</p>';
  const page = Math.max(1, adminServerPage.orders || 1);
  const size = ADMIN_SERVER_PAGE;

  const cols = 'id, category, description, address, preferred_at, status, created_at, technician_id, '
    + 'customer_id, answers, governorate_id, area_id, lat, lng, time_from, time_to, customer_name, service_name, service_root, '
    + 'order_photos(path), order_events(from_status, to_status, created_at)';

  const term = adminOrderSearch.trim();
  const build = (c) => {
    let q = supabase.from('orders').select(c, { count: 'exact' });
    q = adminOrderStatusFilter(q);
    if (term) q = q.or(`order_no.ilike.%${term}%,customer_name.ilike.%${term}%,service_name.ilike.%${term}%`);
    return q.order('created_at', { ascending: false }).range((page - 1) * size, page * size - 1);
  };
  let ordersRes = await build(cols);
  // عمود ناقص؟ بنشيله ونكمّل (نفس سلوك باقي الشاشات)
  for (let attempt = 0; attempt < 6 && ordersRes.error; attempt += 1) {
    const next = dropMissingCols(cols, ordersRes.error.message);
    if (!next) break;
    ordersRes = await build(next);
  }

  if (ordersRes.error) {
    list.innerHTML = `<p class="error">${esc(mapError(ordersRes.error))}</p>`;
    return;
  }

  adminServerTotal.orders = Number(ordersRes.count || 0);
  adminOrdersFull = ordersRes.data || [];
  // أسماء الفنيين للطلبات الظاهرة بس (مش كل الفنيين)
  const techIds = [...new Set(adminOrdersFull.map((o) => o.technician_id).filter(Boolean))];
  const techRes = techIds.length
    ? await supabase.from('profiles').select('id, full_name, phone, specialties, role').in('id', techIds)
    : { data: [], error: null };
  adminTechList = techRes.error ? [] : (techRes.data || []);
  renderAdminOrders();
}

function adminOrderMatches(order, names) {
  const group = adminOrderFilter;
  if (group === 'wait' && !['open', 'accepted'].includes(order.status)) return false;
  if (group === 'active' && order.status !== 'in_progress') return false;
  if (group === 'done' && order.status !== 'done') return false;
  if (group === 'cancelled' && order.status !== 'cancelled') return false;
  const q = adminOrderSearch.trim().toLowerCase();
  if (!q) return true;
  const customer = names[order.customer_id] || {};
  const hay = [
    order.customer_name, customer.full_name, customer.phone,
    order.service_name, order.address, order.id,
  ].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(q);
}

// v423 — كارت تفاصيل الطلب عند الأدمن: كل خانة في صف لوحدها بنفس شكل خانات تفاصيل الفني
function adminOrderDetailRows(order) {
  const rows = [];
  const addr = addressParts(order.address);
  const customer = adminOrderNames[order.customer_id];
  const tech = order.technician_id ? adminOrderNames[order.technician_id] : null;
  Object.entries(order.answers || {})
    .filter(([k, v]) => v && k !== 'photo')
    .forEach(([k, v]) => rows.push([FIELD_LABELS[k] || k, esc(String(v))]));
  rows.push(['العنوان', esc(addr.head)]);
  if (addr.rest) rows.push(['تفاصيل العنوان', esc(addr.rest)]);
  if (order.time_from || order.time_to) {
    const tail = ''; // v422 — اتشال «(اليوم اللي بعده)» من صف الوقت
    rows.push(['الوقت', `من ${esc(timeText(order.time_from))} إلى ${esc(timeText(order.time_to))}${tail}`]);
  }
  if (order.lat && order.lng) {
    rows.push(['اللوكيشن', `<a class="tech-map-link" href="https://maps.google.com/?q=${esc(order.lat)},${esc(order.lng)}" target="_blank" rel="noopener">افتح على الخريطة ↗</a>`]);
  }
  rows.push(['العميل', customer
    ? `${esc(customer.full_name)}${customer.phone ? ` — ${phoneChipHtml(customer.phone)}` : ''}`
    : esc(order.customer_name || '—')]);
  rows.push(['الفني', tech ? `${esc(tech.full_name)}${verifiedBadgeHtml(tech.is_verified)}` : 'لسه متعينش']);
  rows.push(['الطلب', `${esc(String(order.id).slice(0, 8))} — ${esc(fmtDate(order.created_at))}`]);
  return rows;
}

// v567 — اتشال صندوق الأزرار (إلغاء الطلب / اختار فني / تعيين) من صفحة تفاصيل الطلب عند المدير.
function adminOrderCard(order, names) {
  return `
  <article class="card">
    <div class="card-head">
      <strong>${esc(orderTitle(order))}</strong>
      ${statusBadge(order.status)}
    </div>
    ${stepRowsHtml(adminOrderDetailRows(order), 'step-list-boxed')}
    ${photosHtml(order)}
    ${timelineHtml(order)}
  </article>`;
}

let adminOrderNames = {};

async function renderAdminOrders() {
  adminOrderNames = await loadProfileNames(
    adminOrdersFull.flatMap((o) => [o.customer_id, o.technician_id]).filter(Boolean),
  );
  await collectPhotoUrls(adminOrdersFull).catch(() => {});
  adminRenderList('orders');
}

async function adminCancelOrder(id, button) {
  lockLastTap();
  if (!(await appConfirm('متأكد إنك عايز تلغي الطلب؟'))) return;
  button.disabled = true;
  const { error } = await supabase.rpc('transition_order', { p_order_id: id, p_action: 'cancel' });
  if (error) {
    toast(mapError(error), 'error');
    button.disabled = false;
    return;
  }
  toast('الطلب اتلغى.');
  await loadAdminOrders();
  await loadAdminDashboard().catch(() => {});
}

async function adminAssignOrder(id, button) {
  lockLastTap();
  const select = document.querySelector(`[data-tech-for="${id}"]`);
  const techId = select ? select.value : '';
  if (!techId) {
    toast('اختار فني الأول.', 'error');
    return;
  }
  button.disabled = true;
  const { error } = await supabase.rpc('admin_assign_order', { p_order_id: id, p_technician_id: techId });
  if (error) {
    toast(mapError(error), 'error');
    button.disabled = false;
    return;
  }
  toast('اتعين فني على الطلب.');
  await loadAdminOrders();
}

function openAdminSettings() {
  adminShow('admin-settings');
  loadAdminSettings();
}

function fmtWhen(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} — ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

let adminBackups = [];
let autoBackupTried = false;

async function loadAdminSettings() {
  const errorBox = $('#backup-error');
  setErr(errorBox, '');
  const list = $('#backup-list');
  list.innerHTML = '<p class="muted center">بيتحمّل...</p>';

  const { data, error } = await supabase
    .from('backups')
    .select('id,created_at,kind,row_counts')
    .order('created_at', { ascending: false })
    .limit(30);

  if (error) {
    list.innerHTML = '';
    setErr(errorBox, mapError(error));
    return;
  }

  adminBackups = data || [];
  const auto = adminBackups.find((b) => b.kind === 'auto');

  // لو pg_cron مش مفعّل، بناخد نسخة تلقائية هنا لما تعدّي ساعة.
  const staleAuto = !auto || (Date.now() - new Date(auto.created_at).getTime()) > 3600000;
  if (staleAuto && !autoBackupTried) {
    autoBackupTried = true;
    const { error: autoError } = await supabase.rpc('make_backup', { p_kind: 'auto' });
    if (!autoError) {
      await loadAdminSettings();
      return;
    }
  }
  const manual = adminBackups.find((b) => b.kind !== 'auto');
  $('#backup-auto').textContent = auto ? fmtWhen(auto.created_at) : 'لسه مفيش';
  $('#backup-manual').textContent = manual ? fmtWhen(manual.created_at) : 'لسه مفيش';
  $('#backup-count').textContent = String(adminBackups.length);

  list.innerHTML = adminBackups.length
    ? adminBackups.slice(0, 8).map((b) => {
      const counts = b.row_counts || {};
      const total = Object.values(counts).reduce((n, v) => n + (Number(v) || 0), 0);
      return `<div class="backup-row">
        <span class="backup-kind ${b.kind === 'auto' ? 'is-auto' : 'is-manual'}">${b.kind === 'auto' ? 'تلقائية' : 'يدوية'}</span>
        <span class="backup-when">${esc(fmtWhen(b.created_at))}</span>
        <span class="backup-rows">${total} سجل</span>
      </div>`;
    }).join('')
    : '<p class="muted center">لسه مفيش نسخ. اضغط «نسخة احتياطية الآن».</p>';
}

async function doBackupNow() {
  lockLastTap();
  const button = $('#btn-backup-now');
  const errorBox = $('#backup-error');
  setErr(errorBox, '');
  button.disabled = true;
  button.textContent = 'بياخد نسخة...';
  try {
    const { error } = await supabase.rpc('make_backup', { p_kind: 'manual' });
    if (error) {
      setErr(errorBox, mapError(error));
      return;
    }
    toast('النسخة الاحتياطية اتاخدت.');
    await loadAdminSettings();
    await loadAdminDashboard();
  } finally {
    button.disabled = false;
    button.textContent = 'نسخة احتياطية الآن';
  }
}

async function downloadLatestBackup() {
  const errorBox = $('#backup-error');
  setErr(errorBox, '');
  const { data, error } = await supabase
    .from('backups')
    .select('id,created_at,kind,tables')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) {
    setErr(errorBox, error ? mapError(error) : 'مفيش نسخة تنزّلها.');
    return;
  }
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const stamp = String(data.created_at || '').replace(/[:.]/g, '-');
  link.href = url;
  link.download = `fixit-backup-${stamp}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function setAdminRange(range) {
  adminRange = range;
  document.querySelectorAll('.chart-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.range === range);
  });
  // v631 — الرسم بياخد بيانات الفترة المختارة من السيرفر
  loadAdminChartData().then(renderAdminChart).catch(() => renderAdminChart());
}

// ---------------------------------------------------------------
//  شريط الأخطاء — بيوريك أي غلط على الشاشة بدل ما يسكت
// ---------------------------------------------------------------
function showFatal(msg) {
  try {
    let el = document.getElementById('fatal-bar');
    if (!el) {
      el = document.createElement('div');
      el.id = 'fatal-bar';
      document.body.prepend(el);
    }
    el.style.cssText = 'position:fixed;inset-inline:0;top:0;z-index:99999;background:#b91c1c;color:#fff;'
      + 'padding:.7rem 1rem;font-family:monospace;font-size:.78rem;direction:ltr;text-align:left;'
      + 'white-space:pre-wrap;max-height:45vh;overflow:auto';
    el.textContent = String(msg).slice(0, 600);
  } catch (e) {
    // مفيش حاجة تانية نعملها.
  }
}

function clearFatal() {
  const el = document.getElementById('fatal-bar');
  if (el) el.remove();
}

window.addEventListener('error', (e) => showFatal('JS: ' + (e.message || e.error || 'خطأ')));
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  showFatal('Promise: ' + ((r && (r.message || r.hint || r.details || r.code)) || r));
});

// ---------------------------------------------------------------
//  تشغيل
// ---------------------------------------------------------------
function start() {
  bindPushGesture();
  const notConfigured = !SUPABASE_URL
    || !SUPABASE_ANON_KEY
    || SUPABASE_URL.includes('YOUR-')
    || SUPABASE_ANON_KEY.includes('YOUR-');

  if (notConfigured) {
    showView('setup-view');
    return;
  }

  // كل وضع ليه جلسة منفصلة تماماً: عميل لوحده وفني لوحده
  clientCustomer = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { storageKey: 'fixit-auth-customer', persistSession: true, autoRefreshToken: true },
  });
  clientTech = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { storageKey: 'fixit-auth-technician', persistSession: true, autoRefreshToken: true },
  });
  clientAdmin = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { storageKey: 'fixit-auth-admin', persistSession: true, autoRefreshToken: true },
  });
  // لما الإشعار يتضغط من بره التطبيق: ?as=technician|customer&o=ORDER_ID
  let deepLink = null;
  try {
    const qs = new URLSearchParams(window.location.search);
    const as = qs.get('as');
    if (as === 'technician' || as === 'customer') {
      deepLink = { mode: as, orderId: qs.get('o') || null, kind: qs.get('k') || '' };
      sessionMode = as;
      try { localStorage.setItem('fixit-mode', as); } catch (e) { /* مش مشكلة */ }
      window.history.replaceState(null, '', window.location.pathname);
    }
  } catch (e) { deepLink = null; }
  supabase = clientForMode(currentMode());

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
  });

  // الشريط العلوي يفضل ظاهر وبياخد خلفية لما تنزل في الصفحة
  const topbarEl = document.getElementById('topbar');
  const syncTopbar = () => {
    if (!topbarEl) return;
    topbarEl.classList.toggle('scrolled', window.scrollY > 40);
  };
  window.addEventListener('scroll', syncTopbar, { passive: true });
  syncTopbar();

  initTheme();
  initOnboarding();
  renderSignupSpecialties();
  // نحمّل الكتالوج بدري عشان التخصصات في التسجيل تبقى هي اللي في الداتابيز.
  loadCatalog().then(renderSignupSpecialties).catch(() => {});
  wireEvents();
  registerServiceWorker();

  supabase.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT') {
      profile = null;
      photoUrls.clear();
      goHome();
    }
  });

  boot().then(() => {
    if (deepLink && profile && currentMode() === deepLink.mode) {
      openNotifTarget({ kind: deepLink.kind, order_id: deepLink.orderId });
    }
  }).catch(() => {});
}

start();

// الزرار القديم بيتشال من الشاشة من أول ما التطبيق يفتح، حتى لو الـHTML متخزن قديم
purgeLegacyAdminExit();
