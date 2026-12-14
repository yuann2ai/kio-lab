(() => {
  const $ = (id) => document.getElementById(id);

  const GiB = 1024 ** 3;
  const fmtSize = (b) =>
    b >= GiB
      ? `${(b / GiB).toFixed(2)} GB`
      : b >= 1048576
        ? `${(b / 1048576).toFixed(1)} MB`
        : `${Math.max(1, Math.round(b / 1024))} KB`;

  const fmtTime = (sec) =>
    sec >= 3600
      ? `${Math.floor(sec / 3600)}시간 ${Math.round((sec % 3600) / 60)}분`
      : sec >= 60
        ? `${Math.floor(sec / 60)}분 ${Math.round(sec % 60)}초`
        : `${Math.max(1, Math.round(sec))}초`;

  function fmtRemaining(expiresAt) {
    const sec = expiresAt - Math.floor(Date.now() / 1000);
    if (sec <= 0) return { text: '곧 만료', soon: true };
    if (sec < 3600) return { text: '1시간 미만 남음', soon: true };
    if (sec < 86400) return { text: `${Math.floor(sec / 3600)}시간 남음`, soon: true };
    return { text: `${Math.round(sec / 86400)}일 남음`, soon: false };
  }

  function fmtDeleteIn(expiresAt) {
    const sec = expiresAt - Math.floor(Date.now() / 1000);
    if (sec <= 0) return { text: '곧 삭제', soon: true };
    if (sec < 3600) return { text: '1시간 미만 후 삭제', soon: true };
    if (sec < 86400) return { text: `${Math.floor(sec / 3600)}시간 후 삭제`, soon: true };
    return { text: `${Math.round(sec / 86400)}일 후 삭제`, soon: false };
  }

  const EXT_GROUPS = {
    image: new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'ico', 'heic', 'heif', 'tif', 'tiff']),
    video: new Set(['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'wmv', 'flv']),
    audio: new Set(['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'opus', 'wma']),
    doc: new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'hwp', 'hwpx', 'txt', 'md', 'csv', 'rtf', 'pages', 'numbers', 'key']),
    archive: new Set(['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'zst']),
  };

  function fileTypeOf(name) {
    const idx = String(name || '').lastIndexOf('.');
    if (idx <= 0) return 'other';
    const ext = name.slice(idx + 1).toLowerCase();
    for (const [type, set] of Object.entries(EXT_GROUPS)) {
      if (set.has(ext)) return type;
    }
    return 'other';
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  function svgIcon(paths, size = 18) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = paths;
    return svg;
  }

  const TYPE_ICONS = {
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>',
    video: '<rect x="2" y="4" width="15" height="16" rx="2"/><polygon points="22 7 17 11 17 13 22 17 22 7"/>',
    audio: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    doc: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
    archive: '<path d="M21 8v13H3V8"/><path d="M1 3h22v5H1z"/><path d="M10 12h4"/>',
    other: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>',
  };

  const ICON_COPY = '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>';
  const ICON_CHECK = '<polyline points="20 6 9 17 4 12"/>';
  const ICON_TRASH = '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>';
  const ICON_FOLDER = '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>';
  const ICON_DOWNLOAD = '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>';
  const ICON_CHEVRON = '<polyline points="6 9 12 15 18 9"/>';
  const ICON_BELL = '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>';
  const ICON_RETRY = '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>';

  function setBtnContent(btn, iconPaths, label) {
    btn.replaceChildren(svgIcon(iconPaths, 15), document.createTextNode(label));
  }

  let toastTimer = null;
  function say(text, tone = 'info', kind = '') {
    const msg = $('msg');
    const toast = $('toast');
    if (msg) msg.textContent = text;
    if (!toast) return;
    clearTimeout(toastTimer);
    if (!text) {
      toast.className = '';
      toast.textContent = '';
      delete toast.dataset.kind;
      return;
    }
    toast.textContent = text;
    toast.dataset.kind = kind;
    toast.className = `show ${tone === 'error' ? 'error' : tone === 'success' ? 'success' : ''}`;
    toastTimer = setTimeout(() => {
      toast.classList.remove('show');
    }, tone === 'error' ? 4500 : 3200);
  }

  const RECENT_KEY = 'recent-links';
  const RECENT_MAX = 20;

  function readRecentLinks() {
    let raw = null;
    try {
      raw = localStorage.getItem(RECENT_KEY);
    } catch {
      return [];
    }
    if (!raw) return [];
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const nowSec = Math.floor(Date.now() / 1000);
    const valid = parsed.filter(
      (item) =>
        item &&
        (item.type === 'file' || item.type === 'collection') &&
        typeof item.id === 'string' &&
        item.id &&
        typeof item.title === 'string' &&
        typeof item.expires_at === 'number' &&
        item.expires_at > nowSec
    );
    valid.sort((a, b) => (b.visited_at || 0) - (a.visited_at || 0));
    const trimmed = valid.slice(0, RECENT_MAX);
    if (trimmed.length !== parsed.length) {
      try {
        localStorage.setItem(RECENT_KEY, JSON.stringify(trimmed));
      } catch {}
    }
    return trimmed;
  }

  function recordRecentLink(entry) {
    if (!entry || !entry.id || !entry.title) return;
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof entry.expires_at !== 'number' || entry.expires_at <= nowSec) return;
    const list = readRecentLinks().filter(
      (item) => !(item.type === entry.type && item.id === entry.id)
    );
    list.unshift({
      type: entry.type,
      id: entry.id,
      title: entry.title,
      expires_at: entry.expires_at,
      visited_at: entry.visited_at || nowSec,
    });
    const trimmed = list.slice(0, RECENT_MAX);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(trimmed));
    } catch {}
  }

  function renderRecentLinks(container) {
    if (!container) return;
    const items = readRecentLinks();
    if (!items.length) {
      container.hidden = true;
      container.replaceChildren();
      return;
    }
    container.hidden = false;

    const details = document.createElement('details');
    details.className = 'card recent-details';

    const summary = document.createElement('summary');
    summary.className = 'recent-summary';

    const titleWrap = document.createElement('span');
    titleWrap.className = 'recent-summary-title';
    titleWrap.textContent = `최근 받은 링크 (${items.length})`;

    const chev = svgIcon(ICON_CHEVRON, 16);
    chev.classList.add('recent-chevron');
    summary.append(titleWrap, chev);

    const ul = document.createElement('ul');
    ul.className = 'recent-list';

    items.forEach((item) => {
      const li = document.createElement('li');
      li.className = 'recent-item';

      const main = document.createElement('div');
      main.className = 'recent-main';

      const iconBox = document.createElement('div');
      iconBox.className = 'recent-icon';
      iconBox.append(
        svgIcon(item.type === 'collection' ? ICON_FOLDER : TYPE_ICONS[fileTypeOf(item.title)], 16)
      );

      const info = document.createElement('div');
      info.className = 'recent-info';

      const link = document.createElement('a');
      link.className = 'recent-link';
      link.href = `${item.type === 'collection' ? '/c/' : '/f/'}${encodeURIComponent(item.id)}`;
      link.textContent = item.title;

      const meta = document.createElement('div');
      meta.className = 'recent-meta';
      const kindSpan = document.createElement('span');
      kindSpan.textContent = item.type === 'collection' ? '컬렉션' : '파일';

      const rem = fmtDeleteIn(item.expires_at);
      const expSpan = document.createElement('span');
      expSpan.textContent = `· ${rem.text}`;
      if (rem.soon) expSpan.className = 'meta-soon';

      meta.append(kindSpan, expSpan);
      info.append(link, meta);
      main.append(iconBox, info);
      li.append(main);
      ul.append(li);
    });

    details.append(summary, ul);
    container.replaceChildren(details);
  }

  window.YA100 = {
    $,
    fmtSize,
    fmtTime,
    fmtRemaining,
    fmtDeleteIn,
    fileTypeOf,
    svgIcon,
    setBtnContent,
    say,
    TYPE_ICONS,
    ICON_COPY,
    ICON_CHECK,
    ICON_TRASH,
    ICON_FOLDER,
    ICON_DOWNLOAD,
    ICON_CHEVRON,
    ICON_BELL,
    ICON_RETRY,
    readRecentLinks,
    recordRecentLink,
    renderRecentLinks,
  };
})();
