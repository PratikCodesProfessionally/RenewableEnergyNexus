/* =====================================================================
   Editorial reveals
   - Headings: split into words that rise and sharpen in sequence.
   - Eyebrow labels: typed out.
   - Cards and blocks: a soft, staggered rise.
   Everything starts when it scrolls into view. Visitors who prefer
   reduced motion, or browsers without IntersectionObserver, just see
   the finished page.
   ===================================================================== */
(function () {
    'use strict';

    var HEADINGS = [
        '.hero-copy h2',
        '.ed-features h2',
        '.education-section > h2',
        '.section-header h2',
        '.blog-post > h2',
        '.newsletter > h3',
        'footer .contact-info h3',
        '.articles-header h2'
    ].join(',');

    var BLOCKS = [
        '.ed-entries > li',
        '.ed-calc',
        '.energy-card',
        '.consultation-card',
        '.article-card-link'
    ].join(',');

    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce || !('IntersectionObserver' in window)) return;

    document.documentElement.classList.add('ed-js');

    // Wrap every word of the heading's text in two spans, leaving any
    // child elements (icons, links) where they are.
    function splitWords(el) {
        if (el.dataset.edSplit) return;
        el.dataset.edSplit = '1';
        if (!el.hasAttribute('aria-label')) {
            el.setAttribute('aria-label', el.textContent.replace(/\s+/g, ' ').trim());
        }

        var index = 0;
        Array.prototype.slice.call(el.childNodes).forEach(function (node) {
            if (node.nodeType !== 3) return;               // text nodes only
            var parts = node.textContent.split(/(\s+)/);
            var frag = document.createDocumentFragment();
            parts.forEach(function (part) {
                if (!part) return;
                if (/^\s+$/.test(part)) {
                    frag.appendChild(document.createTextNode(' '));
                    return;
                }
                var outer = document.createElement('span');
                outer.className = 'ed-word';
                outer.setAttribute('aria-hidden', 'true');
                var inner = document.createElement('span');
                inner.style.setProperty('--i', index++);
                inner.textContent = part;
                outer.appendChild(inner);
                frag.appendChild(outer);
            });
            el.replaceChild(frag, node);
        });
    }

    function init() {
        var observer = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (!entry.isIntersecting) return;
                var target = entry.target;
                if (target._edEyebrows) {
                    target._edEyebrows.forEach(function (eb) { eb.classList.add('is-in'); });
                    target._edEyebrows = null;
                    if (!target.classList.contains('ed-rise') && !target.dataset.edSplit) {
                        observer.unobserve(target);
                        return;
                    }
                }
                target.classList.add('is-in');
                observer.unobserve(target);
            });
        }, { rootMargin: '0px 0px -12% 0px', threshold: 0.05 });

        document.querySelectorAll(HEADINGS).forEach(function (el) {
            splitWords(el);
            observer.observe(el);
        });

        // A label fully hidden by its own clip-path never counts as
        // visible, so watch its parent and reveal the label from there.
        document.querySelectorAll('.ed-eyebrow').forEach(function (el) {
            var host = el.parentNode;
            host._edEyebrows = (host._edEyebrows || []).concat(el);
            observer.observe(host);
        });

        // Stagger siblings that share a parent, so a row of cards
        // arrives one after another.
        document.querySelectorAll(BLOCKS).forEach(function (el) {
            var siblings = Array.prototype.filter.call(el.parentNode.children, function (c) {
                return c.matches(BLOCKS);
            });
            var position = siblings.indexOf(el);
            el.style.setProperty('--d', (position % 4) * 90 + 'ms');
            el.classList.add('ed-rise');
            observer.observe(el);
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
