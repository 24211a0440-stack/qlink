(() => {
  'use strict';

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // 1. Step-by-Step Scroll Reveals (Headers + Individual Cards)
  const stepTargets = document.querySelectorAll(
    '.section-header, .compare-card, .benefit-card, .step-card, .case-study-shell, .faq-item, .cta-shell'
  );

  if (reducedMotion || !('IntersectionObserver' in window)) {
    stepTargets.forEach((el) => el.classList.add('is-visible'));
  } else {
    stepTargets.forEach((el) => el.classList.add('reveal-step'));

    const observer = new IntersectionObserver(
      (entries, obs) => {
        let batchIndex = 0;
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            const delay = Math.min(batchIndex * 90, 360);
            entry.target.style.transitionDelay = `${delay}ms`;
            entry.target.classList.add('is-visible');
            obs.unobserve(entry.target);
            batchIndex++;
          }
        });
      },
      { threshold: 0.15, rootMargin: '0px 0px -40px 0px' }
    );

    stepTargets.forEach((el) => observer.observe(el));
  }

  // 2. Word-by-Word Tagline Reveal
  const taglineEl = document.querySelector('[data-tagline-reveal]');
  if (!taglineEl) return;

  const words = [];
  const childNodes = Array.from(taglineEl.childNodes);
  taglineEl.textContent = '';

  childNodes.forEach((node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      node.textContent.split(/(\s+)/).forEach((token) => {
        if (!token) return;
        if (/^\s+$/.test(token)) {
          taglineEl.appendChild(document.createTextNode(token));
        } else {
          const span = document.createElement('span');
          span.className = reducedMotion ? 'reveal-word is-lit' : 'reveal-word';
          span.textContent = token;
          taglineEl.appendChild(span);
          words.push(span);
        }
      });
    } else {
      taglineEl.appendChild(node);
    }
  });

  if (reducedMotion || words.length === 0) return;

  let ticking = false;
  function updateTaglineWords() {
    ticking = false;
    const rect = taglineEl.getBoundingClientRect();
    const vh = window.innerHeight;
    const start = vh * 0.82;
    const end = vh * 0.35;
    const progress = Math.max(0, Math.min(1, (start - rect.top) / (start - end)));
    const litCount = Math.round(progress * words.length);

    words.forEach((word, idx) => {
      word.classList.toggle('is-lit', idx < litCount);
    });
  }

  window.addEventListener(
    'scroll',
    () => {
      if (!ticking) {
        ticking = true;
        window.requestAnimationFrame(updateTaglineWords);
      }
    },
    { passive: true }
  );

  updateTaglineWords();
})();