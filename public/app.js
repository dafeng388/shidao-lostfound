(function () {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const FALLBACK_CATEGORIES = ['证件卡类', '电子产品', '书籍文具', '衣物鞋帽', '钥匙饰品', '水杯饭卡', '其他'];

  const state = {
    token: localStorage.getItem('lf.token') || '',
    user: null,
    posts: [],
    categories: FALLBACK_CATEGORIES.slice(),
    filters: { type: '', category: '', q: '', mine: false },
    editing: null,
    selected: null,
    image: '',
    pendingAction: null,
    searchTimer: null
  };

  // ------------------------------------------------------------ 基础工具

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function icon(name) {
    return '<svg class="ic" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
  }

  function todayStr() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function fmtDate(value) {
    if (!value) return '未填写';
    const d = new Date(String(value).length <= 10 ? value + 'T00:00:00' : value);
    if (isNaN(d.getTime())) return String(value);
    return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }

  function timeAgo(value) {
    const d = new Date(value);
    if (isNaN(d.getTime())) return '';
    const diff = Date.now() - d.getTime();
    const min = Math.floor(diff / 60000);
    if (min < 1) return '刚刚';
    if (min < 60) return min + ' 分钟前';
    const hour = Math.floor(min / 60);
    if (hour < 24) return hour + ' 小时前';
    const day = Math.floor(hour / 24);
    if (day < 30) return day + ' 天前';
    return fmtDate(value);
  }

  function toast(message, type) {
    const wrap = $('#toastWrap');
    const el = document.createElement('div');
    el.className = 'toast' + (type ? ' ' + type : '');
    el.textContent = message;
    wrap.appendChild(el);
    setTimeout(() => {
      el.style.transition = 'opacity .25s ease, transform .25s ease';
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
      setTimeout(() => el.remove(), 260);
    }, 2600);
  }

  async function api(path, options) {
    options = options || {};
    const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    const res = await fetch(path, Object.assign({}, options, { headers }));
    let data = null;
    try { data = await res.json(); } catch (e) { /* ignore */ }
    if (!res.ok) {
      if (res.status === 401 && state.token) clearAuth();
      throw new Error((data && data.error) || '网络请求失败，请稍后再试');
    }
    return data;
  }

  // ------------------------------------------------------------ 登录状态

  function setAuth(token, user) {
    state.token = token;
    state.user = user;
    localStorage.setItem('lf.token', token);
    localStorage.setItem('lf.user', JSON.stringify(user));
    renderAuth();
  }

  function clearAuth() {
    state.token = '';
    state.user = null;
    localStorage.removeItem('lf.token');
    localStorage.removeItem('lf.user');
    renderAuth();
  }

  function renderAuth() {
    const user = state.user;
    $('#loginBtn').hidden = !!user;
    $('#userChip').hidden = !user;
    $('#myPostsBtn').hidden = !user;
    $('#mineToggle').hidden = !user;

    if (user) {
      $('#userName').textContent = user.name;
      $('#userClass').textContent = user.class_name;
      $('#userAvatar').textContent = String(user.name || '同').slice(-1);
    } else {
      state.filters.mine = false;
      $('#mineToggle').classList.remove('active');
    }
  }

  function requireLogin(action) {
    if (state.user) {
      action();
      return;
    }
    state.pendingAction = action;
    openLogin();
  }

  function openLogin() {
    $('#loginForm').reset();
    if (state.user) {
      $('#loginStudentId').value = state.user.student_id || '';
      $('#loginName').value = state.user.name || '';
      $('#loginClass').value = state.user.class_name || '';
    }
    openDialog($('#loginDialog'));
    setTimeout(() => $('#loginStudentId').focus(), 60);
  }

  // ------------------------------------------------------------ 弹窗

  function openDialog(dialog) {
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }

  function closeDialog(dialog) {
    if (!dialog) return;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  }

  // ------------------------------------------------------------ 分类

  function fillCategories(list) {
    state.categories = list.length ? list : FALLBACK_CATEGORIES.slice();

    const select = $('#categorySelect');
    select.innerHTML = '<option value="">全部分类</option>' +
      state.categories.map((c) => '<option value="' + esc(c) + '">' + esc(c) + '</option>').join('');

    const postCategory = $('#postCategory');
    postCategory.innerHTML = state.categories
      .map((c) => '<option value="' + esc(c) + '">' + esc(c) + '</option>').join('');

    const chips = $('#categoryChips');
    chips.innerHTML = '<button type="button" class="chip active" data-cat="">全部分类</button>' +
      state.categories.map((c) => '<button type="button" class="chip" data-cat="' + esc(c) + '">' + esc(c) + '</button>').join('');
  }

  async function loadCategories() {
    try {
      const data = await api('/api/categories');
      fillCategories(data.categories || []);
    } catch (e) {
      fillCategories(FALLBACK_CATEGORIES);
    }
  }

  // ------------------------------------------------------------ 列表

  function setLoading(on) {
    $('#loading').hidden = !on;
    if (on) $('#list').innerHTML = '';
  }

  async function loadPosts() {
    setLoading(true);
    const params = new URLSearchParams();
    if (state.filters.type) params.set('type', state.filters.type);
    if (state.filters.category) params.set('category', state.filters.category);
    if (state.filters.q) params.set('q', state.filters.q);
    if (state.filters.mine) params.set('mine', '1');
    const qs = params.toString();

    try {
      const data = await api('/api/posts' + (qs ? '?' + qs : ''));
      state.posts = data.posts || [];
      renderPosts();
    } catch (err) {
      state.posts = [];
      renderPosts();
      if (err.message !== '请先登录') toast(err.message, 'err');
      if (state.filters.mine && !state.user) {
        state.filters.mine = false;
        $('#mineToggle').classList.remove('active');
      }
    } finally {
      setLoading(false);
    }
  }

  function renderPosts() {
    const list = $('#list');
    const empty = $('#empty');
    const count = state.posts.length;

    $('#listCount').textContent = count ? '共 ' + count + ' 条' : '';
    $('#listTitle').textContent = state.filters.mine ? '我的发布' : '最新信息';

    if (!count) {
      list.innerHTML = '';
      empty.hidden = false;
      $('#emptyText').textContent = state.filters.mine
        ? '你还没有发布过信息，发布一条试试吧。'
        : (state.filters.q || state.filters.type || state.filters.category
          ? '换个关键词或分类试试，也可以成为第一个发布的人。'
          : '这里还很安静，成为第一个发布信息的同学吧。');
      return;
    }

    empty.hidden = true;
    list.innerHTML = state.posts.map(cardHtml).join('');
  }

  function cardHtml(post) {
    const typeLabel = post.type === 'lost' ? '失物' : '招领';
    const typeClass = post.type === 'lost' ? 'tag-lost' : 'tag-found';
    const done = post.status === 'done';
    const hasImage = /^data:image\//.test(post.image || '');
    const media = hasImage
      ? '<img src="' + esc(post.image) + '" alt="' + esc(post.title) + '" loading="lazy">'
      : '<div class="media-ph">' + icon('image') + '</div>';

    return '' +
      '<article class="card">' +
        '<div class="card-media">' + media +
          '<span class="tag ' + typeClass + '">' + typeLabel + '</span>' +
          '<span class="status' + (done ? ' done' : '') + '">' + (done ? '已解决' : '寻找中') + '</span>' +
        '</div>' +
        '<div class="card-body">' +
          '<span class="card-cat">' + esc(post.category) + '</span>' +
          '<h3 class="card-title">' + esc(post.title) + '</h3>' +
          '<div class="card-meta">' +
            '<span>' + icon('pin') + esc(post.location || '地点未填写') + '</span>' +
            '<span>' + icon('clock') + esc(fmtDate(post.happened_at)) + (post.created_at ? ' · ' + timeAgo(post.created_at) + '发布' : '') + '</span>' +
          '</div>' +
          '<p class="card-desc">' + esc(post.description || '暂无补充描述') + '</p>' +
          '<div class="card-foot">' +
            '<span class="author">' + esc(post.author_name) + ' · ' + esc(post.class_name) + '</span>' +
            '<button class="detail-link" type="button" data-open="' + post.id + '">查看详情</button>' +
          '</div>' +
        '</div>' +
      '</article>';
  }

  async function loadStats() {
    try {
      const data = await api('/api/stats');
      $('#statOpen').textContent = data.open;
      $('#statDone').textContent = data.done;
      $('#statUsers').textContent = data.users;
    } catch (e) { /* 静默失败，不影响浏览 */ }
  }

  // ------------------------------------------------------------ 发布

  function resetPostForm() {
    state.editing = null;
    state.image = '';
    $('#postForm').reset();
    $('#postDialogTitle').textContent = '发布信息';
    $('#postSubmit').textContent = '立即发布';
    $('#postDate').value = todayStr();
    $('#postCategory').value = '其他';
    $('#imagePreview').hidden = true;
    $('#imagePreview').removeAttribute('src');
    $('#uploadEmpty').hidden = false;
    $('#removeImage').hidden = true;
    setSegmented('lost');
  }

  function openPostDialog() {
    resetPostForm();
    openDialog($('#postDialog'));
    setTimeout(() => $('#postTitle').focus(), 60);
  }

  function openEditDialog(post) {
    resetPostForm();
    state.editing = post.id;
    $('#postDialogTitle').textContent = '编辑信息';
    $('#postSubmit').textContent = '保存修改';
    setSegmented(post.type);
    $('#postTitle').value = post.title || '';
    $('#postCategory').value = state.categories.indexOf(post.category) >= 0 ? post.category : '其他';
    $('#postLocation').value = post.location || '';
    $('#postDate').value = post.happened_at || '';
    $('#postDesc').value = post.description || '';
    $('#postContact').value = post.contact || '';
    if (post.image) {
      state.image = post.image;
      $('#imagePreview').src = post.image;
      $('#imagePreview').hidden = false;
      $('#uploadEmpty').hidden = true;
      $('#removeImage').hidden = false;
    }
    closeDialog($('#detailDialog'));
    openDialog($('#postDialog'));
  }

  function setSegmented(type) {
    $$('#typeSegmented .seg').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.type === type);
    });
  }

  function currentType() {
    const active = $('#typeSegmented .seg.active');
    return active ? active.dataset.type : 'lost';
  }

  function compressImage(file) {
    return new Promise((resolve, reject) => {
      if (!file.type || file.type.indexOf('image/') !== 0) {
        reject(new Error('请选择图片文件'));
        return;
      }
      if (file.size > 12 * 1024 * 1024) {
        reject(new Error('照片太大了，请选择 12MB 以内的图片'));
        return;
      }

      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const maxSide = 1200;
          const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
          const width = Math.max(1, Math.round(img.width * scale));
          const height = Math.max(1, Math.round(img.height * scale));
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', 0.82));
        };
        img.onerror = () => reject(new Error('图片读取失败，请换一张试试'));
        img.src = reader.result;
      };
      reader.onerror = () => reject(new Error('图片读取失败，请换一张试试'));
      reader.readAsDataURL(file);
    });
  }

  async function submitPost(event) {
    event.preventDefault();
    if (!state.user) {
      closeDialog($('#postDialog'));
      openLogin();
      return;
    }

    const payload = {
      type: currentType(),
      title: $('#postTitle').value.trim(),
      category: $('#postCategory').value,
      location: $('#postLocation').value.trim(),
      happenedAt: $('#postDate').value,
      description: $('#postDesc').value.trim(),
      contact: $('#postContact').value.trim(),
      image: state.image
    };

    if (payload.title.length < 2) { toast('请填写物品名称', 'err'); return; }
    if (!payload.location) { toast('请填写大致地点', 'err'); return; }
    if (!payload.contact) { toast('请留下联系方式', 'err'); return; }

    const btn = $('#postSubmit');
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = state.editing ? '保存中…' : '发布中…';

    try {
      if (state.editing) {
        await api('/api/posts/' + state.editing, { method: 'PATCH', body: JSON.stringify(payload) });
        toast('修改已保存', 'ok');
      } else {
        await api('/api/posts', { method: 'POST', body: JSON.stringify(payload) });
        toast('发布成功，同学们都能看到啦', 'ok');
      }
      closeDialog($('#postDialog'));
      state.filters.mine = false;
      $('#mineToggle').classList.remove('active');
      await Promise.all([loadPosts(), loadStats()]);
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  }

  // ------------------------------------------------------------ 详情

  async function openDetail(id) {
    let post = state.posts.find((p) => p.id === id);
    try {
      const data = await api('/api/posts/' + id);
      post = data.post;
    } catch (err) {
      toast(err.message, 'err');
      return;
    }
    state.selected = post;
    renderDetail(post);
    openDialog($('#detailDialog'));
  }

  function renderDetail(post) {
    const done = post.status === 'done';
    const tagClass = post.type === 'lost' ? 'tag-lost' : 'tag-found';
    const tagText = post.type === 'lost' ? '失物求助' : '捡到招领';
    const hasImage = /^data:image\//.test(post.image || '');
    const hero = hasImage
      ? '<img src="' + esc(post.image) + '" alt="' + esc(post.title) + '">'
      : '<div class="media-ph">' + icon('image') + '</div>';

    let contactHtml;
    if (state.user) {
      contactHtml = post.has_contact
        ? '<div class="contact-box"><strong>' + esc(post.contact) + '</strong>' +
          '<button class="btn btn-ghost" type="button" id="copyContact">复制</button></div>'
        : '<div class="contact-box"><span class="contact-lock">' + icon('phone') + '发布者未留联系方式</span></div>';
    } else {
      contactHtml = '<div class="contact-box"><span class="contact-lock">' + icon('phone') +
        '登录后可查看联系方式</span><button class="btn btn-outline" type="button" id="detailLogin">登录</button></div>';
    }

    let actions = '';
    if (post.is_mine) {
      actions += '<button class="btn btn-outline" type="button" id="editPost">' + icon('edit') + '编辑</button>';
      actions += '<button class="btn ' + (done ? 'btn-ghost' : 'btn-primary') + '" type="button" id="toggleStatus">' +
        icon('check') + (done ? '恢复为寻找中' : '标记为已解决') + '</button>';
      actions += '<button class="btn btn-danger" type="button" id="deletePost">' + icon('trash') + '删除</button>';
    }

    $('#detailContent').innerHTML = '' +
      '<div class="detail-hero">' + hero +
        '<span class="tag ' + tagClass + '">' + tagText + '</span>' +
      '</div>' +
      '<div class="detail-head">' +
        '<h2>' + esc(post.title) + '</h2>' +
        '<span class="detail-status' + (done ? ' done' : '') + '">' + (done ? '已解决' : '寻找中') + '</span>' +
      '</div>' +
      '<div class="detail-info">' +
        '<div class="info-item"><span>分类</span><strong>' + esc(post.category) + '</strong></div>' +
        '<div class="info-item"><span>地点</span><strong>' + esc(post.location || '未填写') + '</strong></div>' +
        '<div class="info-item"><span>日期</span><strong>' + esc(fmtDate(post.happened_at)) + '</strong></div>' +
        '<div class="info-item"><span>发布时间</span><strong>' + esc(timeAgo(post.created_at)) + '</strong></div>' +
      '</div>' +
      (post.description
        ? '<p class="detail-section-title">详细描述</p><p class="detail-desc">' + esc(post.description) + '</p>'
        : '') +
      '<p class="detail-section-title">联系方式</p>' + contactHtml +
      '<div class="detail-author"><span class="avatar">' + esc(String(post.author_name).slice(-1)) + '</span>' +
        esc(post.author_name) + ' · ' + esc(post.class_name) + '</div>' +
      (actions ? '<div class="detail-actions">' + actions + '</div>' : '');

    const copyBtn = $('#copyContact');
    if (copyBtn) {
      copyBtn.addEventListener('click', () => copyText(post.contact));
    }
    const loginBtn = $('#detailLogin');
    if (loginBtn) {
      loginBtn.addEventListener('click', () => {
        closeDialog($('#detailDialog'));
        openLogin();
      });
    }
    const editBtn = $('#editPost');
    if (editBtn) editBtn.addEventListener('click', () => openEditDialog(post));

    const toggleBtn = $('#toggleStatus');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', async () => {
        try {
          await api('/api/posts/' + post.id, {
            method: 'PATCH',
            body: JSON.stringify({ status: done ? 'open' : 'done' })
          });
          toast(done ? '已恢复为寻找中' : '已标记为解决', 'ok');
          closeDialog($('#detailDialog'));
          await Promise.all([loadPosts(), loadStats()]);
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    }

    const deleteBtn = $('#deletePost');
    if (deleteBtn) {
      deleteBtn.addEventListener('click', async () => {
        if (!window.confirm('确定删除这条信息吗？删除后无法恢复。')) return;
        try {
          await api('/api/posts/' + post.id, { method: 'DELETE' });
          toast('已删除', 'ok');
          closeDialog($('#detailDialog'));
          await Promise.all([loadPosts(), loadStats()]);
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    }
  }

  async function copyText(value) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(value);
      } else {
        const temp = document.createElement('textarea');
        temp.value = value;
        temp.style.position = 'fixed';
        temp.style.opacity = '0';
        document.body.appendChild(temp);
        temp.select();
        document.execCommand('copy');
        temp.remove();
      }
      toast('联系方式已复制', 'ok');
    } catch (e) {
      toast('复制失败，请手动长按选择', 'err');
    }
  }

  // ------------------------------------------------------------ 事件绑定

  function bindEvents() {
    // 登录
    $('#loginBtn').addEventListener('click', openLogin);
    $('#loginForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const payload = {
        studentId: $('#loginStudentId').value.trim(),
        name: $('#loginName').value.trim(),
        className: $('#loginClass').value.trim()
      };
      if (!payload.studentId || !payload.name || !payload.className) {
        toast('请把学号、姓名、班级填写完整', 'err');
        return;
      }
      const btn = $('#loginSubmit');
      const original = btn.textContent;
      btn.disabled = true;
      btn.textContent = '正在进入…';
      try {
        const data = await api('/api/login', { method: 'POST', body: JSON.stringify(payload) });
        setAuth(data.token, data.user);
        closeDialog($('#loginDialog'));
        toast('欢迎你，' + data.user.name, 'ok');
        await loadStats();
        if (!state.filters.mine) loadPosts();
        const action = state.pendingAction;
        state.pendingAction = null;
        if (action) action();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = original;
      }
    });

    // 退出
    $('#logoutBtn').addEventListener('click', () => {
      api('/api/logout', { method: 'POST' }).catch(() => {});
      clearAuth();
      state.filters.mine = false;
      $('#mineToggle').classList.remove('active');
      toast('已退出登录');
      loadPosts();
    });

    // 发布
    $('#publishBtn').addEventListener('click', () => requireLogin(openPostDialog));
    $('#emptyPublishBtn').addEventListener('click', () => requireLogin(openPostDialog));
    $('#postForm').addEventListener('submit', submitPost);

    // 类型切换
    $$('#typeSegmented .seg').forEach((btn) => {
      btn.addEventListener('click', () => setSegmented(btn.dataset.type));
    });

    // 图片上传
    $('#imageInput').addEventListener('change', async (event) => {
      const file = event.target.files && event.target.files[0];
      if (!file) return;
      try {
        const dataUrl = await compressImage(file);
        state.image = dataUrl;
        $('#imagePreview').src = dataUrl;
        $('#imagePreview').hidden = false;
        $('#uploadEmpty').hidden = true;
        $('#removeImage').hidden = false;
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        event.target.value = '';
      }
    });

    $('#removeImage').addEventListener('click', () => {
      state.image = '';
      $('#imagePreview').hidden = true;
      $('#imagePreview').removeAttribute('src');
      $('#uploadEmpty').hidden = false;
      $('#removeImage').hidden = true;
    });

    // 筛选
    $$('.tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        $$('.tab').forEach((t) => t.classList.toggle('active', t === tab));
        state.filters.type = tab.dataset.type;
        loadPosts();
      });
    });

    $('#categoryChips').addEventListener('click', (event) => {
      const chip = event.target.closest('.chip');
      if (!chip) return;
      $$('#categoryChips .chip').forEach((c) => c.classList.toggle('active', c === chip));
      state.filters.category = chip.dataset.cat || '';
      $('#categorySelect').value = state.filters.category;
      loadPosts();
    });

    $('#categorySelect').addEventListener('change', (event) => {
      state.filters.category = event.target.value;
      $$('#categoryChips .chip').forEach((c) => c.classList.toggle('active', c.dataset.cat === state.filters.category));
      loadPosts();
    });

    $('#mineToggle').addEventListener('click', () => {
      if (!state.user) {
        requireLogin(() => toggleMine(true));
        return;
      }
      toggleMine(!state.filters.mine);
    });

    $('#myPostsBtn').addEventListener('click', () => {
      requireLogin(() => {
        toggleMine(true);
        $('.main').scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    // 搜索
    const searchInput = $('#searchInput');
    const clearBtn = $('#searchClear');

    function runSearch() {
      state.filters.q = searchInput.value.trim();
      clearBtn.hidden = !searchInput.value;
      loadPosts();
    }

    searchInput.addEventListener('input', () => {
      clearBtn.hidden = !searchInput.value;
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(runSearch, 320);
    });

    searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        clearTimeout(state.searchTimer);
        runSearch();
      }
    });

    clearBtn.addEventListener('click', () => {
      searchInput.value = '';
      clearBtn.hidden = true;
      state.filters.q = '';
      loadPosts();
      searchInput.focus();
    });

    // 卡片点击
    $('#list').addEventListener('click', (event) => {
      const trigger = event.target.closest('[data-open]');
      if (trigger) openDetail(Number(trigger.dataset.open));
    });

    // 弹窗关闭
    $$('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeDialog(btn.closest('dialog')));
    });

    $$('dialog').forEach((dialog) => {
      dialog.addEventListener('click', (event) => {
        if (event.target === dialog) closeDialog(dialog);
      });
    });
  }

  function toggleMine(on) {
    state.filters.mine = on;
    $('#mineToggle').classList.toggle('active', on);
    $('#listTitle').textContent = on ? '我的发布' : '最新信息';
    loadPosts();
  }

  // ------------------------------------------------------------ 启动

  async function restoreSession() {
    if (!state.token) {
      renderAuth();
      return;
    }
    try {
      const data = await api('/api/me');
      state.user = data.user;
      localStorage.setItem('lf.user', JSON.stringify(data.user));
    } catch (e) {
      clearAuth();
    }
    renderAuth();
  }

  async function init() {
    bindEvents();
    await restoreSession();
    await loadCategories();
    await Promise.all([loadPosts(), loadStats()]);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
