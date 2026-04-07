/**
 * landing/app.js
 * 落地页交互逻辑
 */

// ── 定价月/年切换 ─────────────────────────────────────────────
let currentBilling = 'monthly';

function setBilling(mode) {
    currentBilling = mode;

    document.getElementById('btnMonthly').classList.toggle('active', mode === 'monthly');
    document.getElementById('btnYearly').classList.toggle('active', mode === 'yearly');

    // 更新所有定价数字
    document.querySelectorAll('.plan-price').forEach(el => {
        const monthly = parseInt(el.dataset.monthly);
        const yearly = parseInt(el.dataset.yearly);
        const price = mode === 'yearly' ? yearly : monthly;
        const numEl = el.querySelector('.price-num');
        if (numEl) {
            numEl.textContent = price === 0 ? '¥0' : `¥${price}`;
        }
    });

    // 更新付款链接（附带 billing 参数）
    document.querySelectorAll('[id^="btn"]').forEach(el => {
        const href = el.getAttribute('href');
        if (href && href.includes('checkout')) {
            const url = new URL(href, location.origin);
            url.searchParams.set('billing', mode);
            el.setAttribute('href', url.pathname + url.search);
        }
    });
}

// ── 导航滚动渐暗 ──────────────────────────────────────────────
const navbar = document.querySelector('.navbar');
window.addEventListener('scroll', () => {
    navbar.style.background = window.scrollY > 40
        ? 'rgba(6,11,20,0.97)'
        : 'rgba(6,11,20,0.85)';
}, { passive: true });

// ── 入场动画（Intersection Observer）─────────────────────────
const observer = new IntersectionObserver(entries => {
    entries.forEach(e => {
        if (e.isIntersecting) {
            e.target.classList.add('visible');
            observer.unobserve(e.target);
        }
    });
}, { threshold: 0.1 });

document.querySelectorAll('.feature-card, .plan-card, .step').forEach(el => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(20px)';
    el.style.transition = 'opacity .4s ease, transform .4s ease';
    observer.observe(el);
});

document.addEventListener('DOMContentLoaded', () => {
    // 使 Intersection Observer 的 visible 类生效
    const style = document.createElement('style');
    style.textContent = '.visible { opacity: 1 !important; transform: translateY(0) !important; }';
    document.head.appendChild(style);
});
