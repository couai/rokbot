import { t } from './i18n.js';
import { icon } from './icons.js';
import { node } from './ui.js';
import { pages, routeHash } from './admin-routes.js';

// The sidebar and the page tabs both come from the registry in admin-routes.js.
export function renderNavigation(root) {
  root.replaceChildren();
  let currentGroup = null;
  for (const page of pages) {
    if (page.group && page.group !== currentGroup) {
      currentGroup = page.group;
      const heading = node('div', 'nav-group-label', t(page.group));
      heading.dataset.group = page.group;
      root.append(heading);
    }
    const link = node('a', 'nav-item');
    link.href = routeHash(page); link.dataset.route = page.id;
    if (page.group) link.dataset.group = page.group;
    link.innerHTML = icon(page.icon);
    link.append(node('span', '', t(page.label)));
    root.append(link);
  }
}

export function markNavigation(root, page) {
  for (const link of root.querySelectorAll('.nav-item[data-route]')) {
    const active = link.dataset.route === page.id;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
  }
}

// Keep the browser in charge of scrolling. The thumb adds a mouse drag handle over the content.
export function attachScrollIndicator(container, scroller, content) {
  const indicator = node('div', 'scroll-indicator');
  const thumb = node('div', 'scroll-thumb');
  indicator.setAttribute('aria-hidden', 'true');
  indicator.append(thumb);
  container.prepend(indicator);

  let scrollRange = 0, thumbTravel = 0;
  function position() {
    const offset = scrollRange > 0 ? scroller.scrollTop / scrollRange * thumbTravel : 0;
    thumb.style.transform = `translateY(${offset}px)`;
  }
  function measure() {
    const height = scroller.clientHeight;
    scrollRange = scroller.scrollHeight - height;
    thumb.hidden = height === 0 || scrollRange <= 0;
    if (thumb.hidden) return;
    const size = Math.min(height, Math.max(28, height * height / scroller.scrollHeight));
    thumbTravel = height - size;
    thumb.style.height = `${size}px`;
    position();
  }
  const sizes = new ResizeObserver(measure);
  sizes.observe(content);
  sizes.observe(scroller);
  const scrollEvents = scroller === document.scrollingElement ? document : scroller;
  scrollEvents.addEventListener('scroll', position, { passive: true });
  window.addEventListener('resize', measure);

  let startY, startScroll;
  thumb.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    startY = event.clientY;
    startScroll = scroller.scrollTop;
    thumb.setPointerCapture(event.pointerId);
    thumb.classList.add('dragging');
  });
  thumb.addEventListener('pointermove', event => {
    if (thumb.hasPointerCapture(event.pointerId) && thumbTravel > 0) {
      scroller.scrollTop = startScroll + (event.clientY - startY) * scrollRange / thumbTravel;
    }
  });
  thumb.addEventListener('lostpointercapture', () => thumb.classList.remove('dragging'));
}

/** Fills the page head: title, description and (for pages with more than one) the tab bar. */
export function renderPageHead(root, page, tab) {
  const head = node('header', 'route-head'), copy = node('div', 'route-copy');
  const title = node('h1', 'route-title', t(page.label));
  title.id = 'route-title';
  copy.append(title, node('p', 'route-description', t(page.description)));
  head.append(copy);
  if (page.tabs.length > 1) {
    const bar = node('nav', 'route-tabs');
    bar.setAttribute('aria-label', t('{0}分页', t(page.label)));
    for (const item of page.tabs) {
      const link = node('a', 'route-tab', t(item.label));
      link.href = routeHash(page, item); link.dataset.tab = item.id;
      if (item === tab) link.setAttribute('aria-current', 'page');
      bar.append(link);
    }
    head.append(bar);
  }
  root.replaceChildren(head);
  root.querySelector('[aria-current=page]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

export const pageTitle = (page, tab) => page.tabs.length > 1 ? `${t(tab.label)} · ${t(page.label)}` : t(page.label);
