/* NetDeck — pure rules for the sidebar navigation shell.
   renderNav() used to put the whole sidebar (20+ buttons, each with an inline
   SVG icon) back through innerHTML on every page switch and every unread
   message, while what actually changes is one active class and at most a
   badge. The structure is a static registry, so this module separates "what
   the nav must look like" (plan + per-item state + markup) from the DOM
   reuse that lives in app.js; Node unit tests and the UI gate share one
   definition. No DOM, no engine access. Loaded before app.js and exposed as
   window.IPOP_NAVSHELL in the renderer. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.IPOP_NAVSHELL = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const ITEM_CLASS = 'nav-item';
  const BADGE_CLASS = 'nav-item-badge';
  const ICON_CLASS = 'nav-icon';
  const LABEL_CLASS = 'nav-item-label';
  const GROUP_CLASS = 'nav-group';
  const GROUP_LABEL_CLASS = 'nav-group-label';
  const FAVORITES_STORAGE_KEY = 'netdeck-nav-favorites';
  const DEFAULT_FAVORITES = ['overview', 'lanim', 'stats', 'capture'];
  const FAVORITE_LIMIT = 8;
  /* 未读闪动只作用在这一个入口上（见 noteLanimIncoming）。 */
  const FLASH_ID = 'lanim';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function normalizeFavorites(list, items, limit) {
    const known = new Set((Array.isArray(items) ? items : []).map(item => item && item.id));
    const requested = Number(limit == null ? FAVORITE_LIMIT : limit);
    const max = Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : FAVORITE_LIMIT;
    const out = [];
    (Array.isArray(list) ? list : []).forEach(raw => {
      const id = String(raw == null ? '' : raw).trim();
      if (!known.has(id) || out.indexOf(id) >= 0 || out.length >= max) return;
      out.push(id);
    });
    return out;
  }

  /* NAV 注册表 → 渲染顺序。demoOnly 入口只在离线预览里出现；收藏项从原组移到
     常用组，取消收藏时仍回到原组，保证每个入口始终可达且只出现一次。 */
  function plan(nav, options) {
    const opts = options || {};
    const baseGroups = [];
    const items = [];
    (Array.isArray(nav) ? nav : []).forEach(group => {
      const list = (group && Array.isArray(group.items) ? group.items : [])
        .filter(item => item && item.id && (opts.demo || !item.demoOnly));
      if (!list.length) return;
      const own = list.map(item => ({
        id: String(item.id),
        label: item.label == null ? '' : String(item.label),
        icon: item.icon == null ? '' : String(item.icon)
      }));
      baseGroups.push({ label: group.label == null ? '' : String(group.label), items: own });
      items.push.apply(items, own);
    });
    let groups = baseGroups;
    if (Array.isArray(opts.favorites)) {
      const byId = {};
      items.forEach(item => { byId[item.id] = item; });
      const favoriteItems = normalizeFavorites(opts.favorites, items, opts.favoriteLimit)
        .map(id => byId[id])
        .filter(Boolean);
      const pinned = new Set(favoriteItems.map(item => item.id));
      groups = [{ label: '常用', common: true, items: favoriteItems }].concat(baseGroups.map(group => ({
        label: group.label,
        items: group.items.filter(item => !pinned.has(item.id))
      })).filter(group => group.items.length > 0));
    }
    const ordered = [];
    groups.forEach(group => { ordered.push.apply(ordered, group.items); });
    const signature = ordered.map(item => item.id + '\u0000' + item.icon + '\u0000' + item.label).join('\u0001') +
      '\u0002' + groups.map(group => (group.common ? '1' : '0') + ':' + group.items.map(item => item.id).join(',')).join('\u0003');
    return { groups, items: ordered, signature };
  }

  /* 每一项在某一时刻应有的外观：选中态、未读闪动、角标文本。 */
  function desired(items, ctx) {
    const state = ctx || {};
    return (Array.isArray(items) ? items : []).map(item => {
      let cls = ITEM_CLASS;
      if (state.page === item.id) cls += ' active';
      if (state.flash && item.id === FLASH_ID) cls += ' flashing';
      const raw = typeof state.badgeOf === 'function' ? state.badgeOf(item.id) : '';
      return { id: item.id, cls, badge: raw == null ? '' : String(raw) };
    });
  }

  function same(a, b) {
    return !!a && !!b && a.cls === b.cls && a.badge === b.badge;
  }

  /* 整块标记只在首次构建或结构真的变了时才用到；日常更新走 app.js 的原地补丁，
     所以这里的 class/badge 写法必须和补丁写的值完全一致，否则下一次比较会
     误判成"变了"。 */
  function itemHtml(item, state, iconFn) {
    const st = state || { cls: ITEM_CLASS, badge: '' };
    return '<button class="' + esc(st.cls) + '" data-nav="' + esc(item.id) + '" data-page="' + esc(item.id) + '" title="' + esc(item.label) + '">' +
      '<span class="' + ICON_CLASS + '">' + (typeof iconFn === 'function' ? iconFn(item.icon) : '') + '</span>' +
      '<span class="' + LABEL_CLASS + '">' + esc(item.label) + '</span>' +
      (st.badge ? '<span class="' + BADGE_CLASS + '">' + esc(st.badge) + '</span>' : '') +
    '</button>';
  }

  function markup(planValue, states, iconFn) {
    const byId = {};
    (Array.isArray(states) ? states : []).forEach(state => { if (state) byId[state.id] = state; });
    return (planValue && Array.isArray(planValue.groups) ? planValue.groups : []).map(group => {
      const empty = group.common && !group.items.length
        ? '<div class="nav-favorites-empty">尚未添加常用入口</div>' : '';
      const manage = group.common
        ? '<button type="button" class="nav-favorites-manage" data-action="nav-favorites-manage" title="管理常用" aria-label="管理常用">' +
          '<span class="' + ICON_CLASS + '">' + (typeof iconFn === 'function' ? iconFn('sliders') : '') + '</span>' +
          '<span class="' + LABEL_CLASS + '">管理常用</span></button>' : '';
      return '<div class="' + GROUP_CLASS + (group.common ? ' ' + GROUP_CLASS + '-common' : '') + '">' +
        '<div class="' + GROUP_LABEL_CLASS + '">' + esc(group.label) + '</div>' +
        group.items.map(item => itemHtml(item, byId[item.id], iconFn)).join('') + empty + manage +
        '</div>';
    }).join('');
  }

  return {
    ITEM_CLASS, BADGE_CLASS, ICON_CLASS, LABEL_CLASS, GROUP_CLASS, GROUP_LABEL_CLASS, FLASH_ID,
    FAVORITES_STORAGE_KEY, DEFAULT_FAVORITES, FAVORITE_LIMIT,
    esc, normalizeFavorites, plan, desired, same, itemHtml, markup
  };
});
