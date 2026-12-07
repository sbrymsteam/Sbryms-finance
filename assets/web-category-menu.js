(function () {
  const capacitor = window.Capacitor;
  const isNativeLocalhost = window.location.protocol === 'http:'
    && window.location.hostname === 'localhost'
    && window.location.port === '';
  if (isNativeLocalhost || (capacitor
    && typeof capacitor.isNativePlatform === 'function'
    && capacitor.isNativePlatform())) return;

  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.href = 'assets/web-category-menu.css?v=2';
  document.head.appendChild(style);
  document.documentElement.classList.add('web-category-menu-enabled');

  const items = [
    ['Home', 'FACE APP.html', '⌂'],
    ['Deposit', 'deposit.html', '◈'],
    ['Company Dashboard', 'dashboard.html', '▦'],
    ['Personal Dashboard', 'personal-dashboard.html', '◉'],
    ['Leader Board', 'leaderboard.html', '♛'],
    ['Note Plan', 'note-plan.html', '▤'],
    ['Members', 'members.html', '♧'],
    ['Income', 'income.html', '↗'],
    ['Loans', 'loans.html', '⇄'],
    ['Expense', 'expense.html', '↙'],
    ['Donation', 'donation.html', '♡'],
    ['Project', 'project.html', '◇'],
    ['Team Meet', 'team-meet.html', '◌'],
    ['Notifications', 'notifications.html', '♢'],
    ['My Profile', 'profile.html', '◍'],
    ['Settings', 'settings.html', '⚙'],
    ['Smart AI', 'sbryms-smart-ai.html', '✦']
  ];

  const currentPage = decodeURIComponent(window.location.pathname.split('/').pop() || 'index.html')
    .toLowerCase();
  const links = items.map(([label, href, icon]) => {
    const active = href.toLowerCase() === currentPage;
    return `<a class="web-category-menu-link${active ? ' is-active' : ''}" href="${href}"${active ? ' aria-current="page"' : ''}>
      <span class="web-category-menu-icon" aria-hidden="true">${icon}</span>
      <span>${label}</span>
      ${active ? '<span class="web-category-menu-current" aria-hidden="true"></span>' : ''}
    </a>`;
  }).join('');

  const sidebar = document.createElement('aside');
  sidebar.className = 'web-category-menu';
  sidebar.id = 'webCategoryMenu';
  sidebar.setAttribute('aria-label', 'SBRYMS Finance navigation');
  sidebar.innerHTML = `
    <a class="web-category-menu-brand" href="FACE APP.html">
      <span class="web-category-menu-brand-mark" aria-hidden="true">S</span>
      <span>SBRYMS <strong>Finance</strong></span>
    </a>
    <label class="web-category-menu-search">
      <span aria-hidden="true">⌕</span>
      <input type="search" placeholder="Search pages..." aria-label="Search pages">
    </label>
    <p class="web-category-menu-caption">WORKSPACE</p>
    <nav class="web-category-menu-links" aria-label="Finance categories">${links}</nav>
    <a class="web-category-menu-footer" href="FACE APP.html">
      <span class="web-category-menu-status" aria-hidden="true"></span>
      <span>Member workspace</span>
    </a>
  `;

  const toggle = document.createElement('button');
  toggle.className = 'web-category-menu-toggle';
  toggle.type = 'button';
  toggle.setAttribute('aria-label', 'Open site menu');
  toggle.setAttribute('aria-controls', sidebar.id);
  toggle.setAttribute('aria-expanded', 'false');
  toggle.innerHTML = '<span aria-hidden="true">☰</span>';

  const scrim = document.createElement('button');
  scrim.className = 'web-category-menu-scrim';
  scrim.type = 'button';
  scrim.setAttribute('aria-label', 'Close site menu');

  document.body.append(sidebar, scrim, toggle);

  const setOpen = open => {
    document.documentElement.classList.toggle('web-category-menu-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? 'Close site menu' : 'Open site menu');
  };

  toggle.addEventListener('click', () => {
    setOpen(!document.documentElement.classList.contains('web-category-menu-open'));
  });
  scrim.addEventListener('click', () => setOpen(false));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') setOpen(false);
  });
  sidebar.querySelectorAll('a').forEach(link => link.addEventListener('click', () => setOpen(false)));

  const search = sidebar.querySelector('input[type="search"]');
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    sidebar.querySelectorAll('.web-category-menu-link').forEach(link => {
      link.hidden = Boolean(query && !link.textContent.toLowerCase().includes(query));
    });
  });
})();
