(function () {
  if (!document.documentElement.classList.contains('web-dashboard')
    || !window.matchMedia('(min-width: 900px)').matches) return;

  const header = document.querySelector('.app-header');
  const container = document.querySelector('.container');
  const categoryGrid = document.querySelector('.grid-container');
  if (!header || !container || !categoryGrid) return;

  const categories = Array.from(categoryGrid.querySelectorAll(':scope > .card'));
  if (!categories.length) return;

  const shell = document.createElement('div');
  shell.className = 'web-dashboard-shell';

  const sidebar = document.createElement('aside');
  sidebar.className = 'web-dashboard-sidebar';
  sidebar.innerHTML = `
    <a class="web-dashboard-brand" href="FACE APP.html" aria-label="SBRYMS Finance home">
      <span class="web-dashboard-brand-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="5"></rect><path d="M8 8h8v8H8zM8 12h8M12 8v8"></path></svg>
      </span>
      <span>SBRYMS <strong>Finance</strong></span>
    </a>
    <label class="web-dashboard-search">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.3"></circle><path d="m16 16 4.2 4.2"></path></svg>
      <input type="search" placeholder="Search categories..." aria-label="Search categories">
    </label>
    <p class="web-dashboard-nav-label">WORKSPACE</p>
    <nav class="web-category-nav" aria-label="Finance categories"></nav>
    <div class="web-dashboard-sidebar-footer">
      <span class="web-dashboard-status-dot"></span>
      <span>Member workspace</span>
    </div>
  `;

  const main = document.createElement('div');
  main.className = 'web-dashboard-main';
  const content = document.createElement('main');
  content.className = 'web-dashboard-content';
  content.innerHTML = `
    <section class="web-dashboard-hero" aria-labelledby="webDashboardTitle">
      <span class="web-dashboard-eyebrow">YOUR FINANCE WORKSPACE</span>
      <h1 id="webDashboardTitle">Everything you need,<br>in one place.</h1>
      <p>Manage deposits, members, payments, and team activity from your SBRYMS dashboard.</p>
      <div class="web-dashboard-hero-actions">
        <a class="web-dashboard-primary-action" href="deposit.html">Open deposits <span aria-hidden="true">→</span></a>
        <button class="web-dashboard-secondary-action" type="button">Browse categories</button>
      </div>
      <div class="web-dashboard-hero-art" aria-hidden="true">
        <span class="web-dashboard-art-orbit web-dashboard-art-orbit-one"></span>
        <span class="web-dashboard-art-orbit web-dashboard-art-orbit-two"></span>
        <span class="web-dashboard-art-glow"></span>
        <span class="web-dashboard-art-mark">S</span>
      </div>
    </section>
    <section class="web-dashboard-shortcuts" aria-labelledby="webDashboardShortcutsTitle">
      <div class="web-dashboard-section-heading">
        <div><span class="web-dashboard-eyebrow">QUICK ACCESS</span><h2 id="webDashboardShortcutsTitle">Your shortcuts</h2></div>
        <span class="web-dashboard-section-note">Popular pages</span>
      </div>
      <div class="web-dashboard-shortcut-grid"></div>
    </section>
  `;

  const notificationsPanel = container.querySelector('#notificationsPanel');
  if (notificationsPanel) document.body.appendChild(notificationsPanel);
  container.classList.add('web-dashboard-content-shell');

  const nav = sidebar.querySelector('.web-category-nav');
  categories.forEach(category => nav.appendChild(category));
  categoryGrid.classList.remove('grid-container');
  categoryGrid.classList.add('web-category-nav');

  const shortcutGrid = content.querySelector('.web-dashboard-shortcut-grid');
  const shortcutNames = ['Deposit', 'Company Dashboard', 'Personal Dashboard', 'Team Meet'];
  shortcutNames.forEach(name => {
    const source = categories.find(category => {
      const heading = category.querySelector('h3');
      return heading && heading.textContent.trim() === name;
    });
    if (!source) return;
    const shortcut = source.cloneNode(true);
    shortcut.classList.add('web-dashboard-shortcut');
    shortcut.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));
    shortcutGrid.appendChild(shortcut);
  });

  main.appendChild(header);
  main.appendChild(content);
  main.appendChild(container);
  shell.appendChild(sidebar);
  shell.appendChild(main);
  document.body.insertBefore(shell, document.body.firstChild);
  document.body.classList.add('web-dashboard-active');

  const search = sidebar.querySelector('input[type="search"]');
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    categories.forEach(category => {
      const heading = category.querySelector('h3');
      category.hidden = Boolean(query && heading && !heading.textContent.toLowerCase().includes(query));
    });
  });

  sidebar.querySelector('.web-dashboard-brand').addEventListener('click', event => {
    event.preventDefault();
    window.location.href = 'FACE APP.html';
  });
  content.querySelector('.web-dashboard-secondary-action').addEventListener('click', () => {
    search.focus();
    sidebar.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
})();
