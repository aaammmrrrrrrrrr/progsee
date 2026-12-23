// ===================================================================
//  4or You — app.js (القشرة)
//  الرئيسية بتاعة المنصة (كروت البرامج) + الأدوات المشتركة.
//  برنامج فيكس إت كله في fixit.js وشكله في fixit.css،
//  وبيتحمّلوا بس لما المستخدم يدوس على كارت فيكس إت.
// ===================================================================

const FIXIT_VERSION = '630';
let fixitLoad = null;

const $ = (selector) => document.querySelector(selector);

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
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

// ---------------------------------------------------------------
//  الوضع الليلي — مشترك بين المنصة وفيكس إت
// ---------------------------------------------------------------
const MOON_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>';
const SUN_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';

function applyTheme(dark) {
  document.documentElement.classList.toggle('dark', dark);
  document.querySelectorAll('#btn-theme, #platform-theme').forEach((btn) => {
    btn.innerHTML = dark ? SUN_SVG : MOON_SVG;
  });
  const accBtn = $('#account-theme');
  if (accBtn) accBtn.textContent = dark ? 'إيقاف' : 'تشغيل';
  try { localStorage.setItem('fixit-theme-v2', dark ? 'dark' : 'light'); } catch (e) { /* مش مشكلة */ }
}

function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem('fixit-theme-v2'); } catch (e) { saved = null; }
  applyTheme(saved ? saved === 'dark' : true);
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

// شاشة البداية: تختفي لوحدها بعد ثانية
function hideSplash() {
  const el = document.getElementById('app-splash');
  if (!el || el.dataset.done) return;
  el.dataset.done = '1';
  el.classList.add('is-gone');
  setTimeout(() => { if (el && el.parentNode) el.parentNode.removeChild(el); }, 600);
}
setTimeout(hideSplash, 1200);

// الأدوات اللي فيكس إت بيستخدمها من القشرة
window.FX = { $, esc, toast, showFatal, clearFatal, applyTheme, initTheme, FIXIT_VERSION };

// ---------------------------------------------------------------
//  الرئيسية بتاعة المنصة
// ---------------------------------------------------------------
function showPlatform() {
  const view = $('#platform-view');
  if (view) view.classList.remove('hidden');
  const bar = $('#platform-topbar');
  if (bar) bar.classList.remove('hidden');
  const nav = $('#platform-nav');
  if (nav) nav.classList.remove('hidden');
  document.body.classList.add('on-platform');
}

function hidePlatform() {
  const view = $('#platform-view');
  if (view) view.classList.add('hidden');
  const bar = $('#platform-topbar');
  if (bar) bar.classList.add('hidden');
  const nav = $('#platform-nav');
  if (nav) nav.classList.add('hidden');
  document.body.classList.remove('on-platform');
}

// ---------------------------------------------------------------
//  تحميل فيكس إت: الـ CSS الأول وبعدين الـ JS، وبعدهم نفتحه
// ---------------------------------------------------------------
function loadFixitCss() {
  const link = document.getElementById('fixit-css');
  if (!link || !link.disabled) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    link.addEventListener('load', finish, { once: true });
    link.addEventListener('error', finish, { once: true });
    link.disabled = false;
    setTimeout(finish, 4000);
  });
}

function loadFixitJs() {
  if (window.Fixit) return Promise.resolve();
  if (fixitLoad) return fixitLoad;
  fixitLoad = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.type = 'module';
    s.src = `fixit.js?v=${FIXIT_VERSION}`;
    s.onload = () => resolve();
    s.onerror = () => { fixitLoad = null; reject(new Error('fixit.js مش اتحمّل')); };
    document.body.appendChild(s);
  });
  return fixitLoad;
}

async function openFixit() {
  try {
    await loadFixitCss();
    await loadFixitJs();
    hidePlatform();
    if (window.Fixit && window.Fixit.start) window.Fixit.start();
  } catch (e) {
    toast('مش قادر أفتح فيكس إت. جرّب تاني.', 'error');
    showFatal(e);
  }
}

function wirePlatform() {
  document.querySelectorAll('#platform-view [data-app]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const app = btn.dataset.app;
      if (app === 'fixit') { openFixit(); return; }
      toast('عقارك لسه مش جاهز — جاي قريب.');
    });
  });
  const themeBtn = $('#platform-theme');
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      applyTheme(!document.documentElement.classList.contains('dark'));
    });
  }
}

function startPlatform() {
  initTheme();
  wirePlatform();
  showPlatform();
  // لينك جاي من إشعار (?as=technician|customer): نفتح فيكس إت على طول
  let deepLink = false;
  try {
    const as = new URLSearchParams(window.location.search).get('as');
    deepLink = as === 'technician' || as === 'customer';
  } catch (e) { deepLink = false; }
  if (deepLink) openFixit();
}

startPlatform();
