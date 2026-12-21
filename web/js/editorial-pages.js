/* ==========================================================================
   MioAgent — Editorial Workspace Pages, Inspector, Settings & Command Palette
   100% wired to real /api/mirror/* & /api/auth/* endpoints. Zero innerHTML.
   ========================================================================== */

import { icon } from './editorial-icons.js';
import { renderMarkdown } from './utils/markdown.js';
import { describeApiError } from './net/api-client.js';

export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [key, val] of Object.entries(props)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === 'class' || key === 'className') node.className = String(val);
      else if (key === 'text') node.textContent = String(val);
      else if (key === 'value') node.value = String(val);
      else if (key === 'checked') node.checked = Boolean(val);
      else if (key === 'disabled') node.disabled = Boolean(val);
      else if (key === 'style' && typeof val === 'object') Object.assign(node.style, val);
      else if (key.startsWith('on') && typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  const append = (item) => {
    if (item === undefined || item === null || item === false) return;
    if (Array.isArray(item)) item.forEach(append);
    else if (item instanceof Node) node.appendChild(item);
    else node.appendChild(document.createTextNode(String(item)));
  };
  children.forEach(append);
  return node;
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function emptyState(iconName, title, desc) {
  return h(
    'div',
    { class: 'empty-state' },
    icon(iconName, 24),
    h('div', { style: { fontWeight: '600', color: 'var(--ink)' } }, title),
    desc ? h('div', { style: { fontSize: '12.5px' } }, desc) : null,
  );
}

function pageFrame(title, desc, actions, ...content) {
  return h(
    'div',
    { class: 'page-scroll' },
    h(
      'div',
      { class: 'page-inner' },
      h(
        'div',
        { class: 'page-header' },
        h('div', {}, h('h1', { class: 'page-title', text: title }), desc ? h('p', { class: 'page-desc', text: desc }) : null),
        actions ? h('div', { class: 'field-row' }, actions) : null,
      ),
      ...content,
    ),
  );
}

/* ==========================================================================
   10 Workspace Pages (100% Real Backend APIs)
   ========================================================================== */

export function renderWorkspacePage(view, ctx) {
  const { api, state, t, toast, reloadView, openChat } = ctx;

  if (view === 'search') {
    const queryInput = h('input', {
      class: 'input',
      placeholder: t('searchPlaceholder'),
      value: state.searchQuery || '',
      style: { flex: '1' },
    });
    const resultsBox = h('div', { class: 'list-stack' });

    const runSearch = async () => {
      const q = queryInput.value.trim();
      state.searchQuery = q;
      resultsBox.textContent = '';
      if (!q) {
        resultsBox.append(emptyState('search', t('searchEmptyTitle'), t('searchEmptyDesc')));
        return;
      }
      // 1. Local thread matches
      const lower = q.toLowerCase();
      const localHits = [];
      for (const th of state.threads) {
        for (const m of th.messages || []) {
          if (String(m.text || '').toLowerCase().includes(lower)) {
            localHits.push({ thread: th, msg: m });
          }
        }
      }
      if (localHits.length) {
        resultsBox.append(h('div', { class: 'nav-section-label', text: `${t('localMatches')} (${localHits.length})` }));
        for (const hit of localHits.slice(0, 15)) {
          resultsBox.append(
            h(
              'div',
              { class: 'list-row' },
              h(
                'div',
                { class: 'list-row-main' },
                h('div', { class: 'list-row-title', text: hit.thread.title || t('untitledChat') }),
                h('div', { class: 'list-row-sub', text: String(hit.msg.text || '').slice(0, 180) }),
              ),
              h(
                'button',
                {
                  class: 'btn btn-sm',
                  onClick: () => openChat(hit.thread.id),
                },
                t('open'),
              ),
            ),
          );
        }
      }

      // 2. Backend cross-conversation knowledge index
      const kbHeading = h('div', { class: 'nav-section-label', text: t('knowledgeMatches') });
      resultsBox.append(kbHeading);
      try {
        const res = await api.searchKnowledge(q, 12);
        const items = Array.isArray(res?.hits) ? res.hits : Array.isArray(res?.results) ? res.results : Array.isArray(res?.items) ? res.items : [];
        if (!items.length) {
          resultsBox.append(emptyState('search', t('noKnowledgeHits'), ''));
        } else {
          for (const item of items) {
            resultsBox.append(
              h(
                'div',
                { class: 'list-row' },
                h(
                  'div',
                  { class: 'list-row-main' },
                  h('div', { class: 'list-row-title', text: item.title || item.sourceId || item.path || 'Knowledge' }),
                  h('div', { class: 'list-row-sub', text: item.snippet || item.preview || item.text || '' }),
                ),
                item.score != null ? h('span', { class: 'tag', text: Number(item.score).toFixed(2) }) : null,
              ),
            );
          }
        }
      } catch (err) {
        resultsBox.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };

    queryInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void runSearch();
    });
    if (state.searchQuery) void runSearch();
    else resultsBox.append(emptyState('search', t('searchEmptyTitle'), t('searchEmptyDesc')));

    return pageFrame(
      t('navSearch'),
      t('searchDesc'),
      null,
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'field-row' },
          queryInput,
          h('button', { class: 'btn btn-primary', onClick: () => void runSearch() }, icon('search', 14), t('navSearch')),
        ),
      ),
      resultsBox,
    );
  }

  if (view === 'connectors') {
    const listEl = h('div', { class: 'list-stack' }, h('div', { class: 'card', text: t('loading') }));
    const nameInput = h('input', { class: 'input', placeholder: t('connectorName'), style: { flex: '1', minWidth: '150px' } });
    const urlInput = h('input', { class: 'input', placeholder: 'https://... / command', style: { flex: '2', minWidth: '220px' } });

    const load = async () => {
      try {
        const res = await api.getConnectors();
        const items = Array.isArray(res?.connectors) ? res.connectors : Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
        listEl.textContent = '';
        if (!items.length) {
          listEl.append(emptyState('connectors', t('noConnectors'), t('noConnectorsDesc')));
          return;
        }
        for (const item of items) {
          const id = item.id || item.name;
          const status = item.status || (item.enabled === false ? 'disabled' : 'connected');
          listEl.append(
            h(
              'div',
              { class: 'list-row' },
              h(
                'div',
                { class: 'list-row-main' },
                h('div', { class: 'list-row-title', text: item.name || item.title || id }),
                h('div', { class: 'list-row-sub', text: item.url || item.description || item.endpoint || item.kind || '' }),
              ),
              h('span', { class: `tag ${status === 'connected' || status === 'ok' ? 'ok' : ''}`, text: status }),
              item.builtin
                ? null
                : h(
                    'button',
                    {
                      class: 'btn btn-sm btn-danger',
                      onClick: async () => {
                        try {
                          await api.removeConnector(id);
                          toast(t('deleted'));
                          void load();
                        } catch (err) {
                          toast(describeApiError(err), true);
                        }
                      },
                    },
                    icon('trash', 13),
                  ),
            ),
          );
        }
      } catch (err) {
        listEl.textContent = '';
        listEl.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();

    return pageFrame(
      t('navConnectors'),
      t('connectorsDesc'),
      h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'field-row' },
          nameInput,
          urlInput,
          h(
            'button',
            {
              class: 'btn btn-primary',
              onClick: async () => {
                const name = nameInput.value.trim();
                const url = urlInput.value.trim();
                if (!name) return toast(t('enterName'), true);
                try {
                  await api.addConnector({ name, url, kind: 'mcp' });
                  nameInput.value = '';
                  urlInput.value = '';
                  toast(t('saved'));
                  void load();
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            icon('plus', 14),
            t('add'),
          ),
        ),
      ),
      listEl,
    );
  }

  if (view === 'skills') {
    const grid = h('div', { class: 'card-grid' }, h('div', { class: 'card', text: t('loading') }));
    const titleIn = h('input', { class: 'input', placeholder: t('skillName'), style: { flex: '1' } });
    const descIn = h('input', { class: 'input', placeholder: t('skillDescPlaceholder'), style: { flex: '2' } });

    const load = async () => {
      try {
        const res = await api.listSkills();
        const items = Array.isArray(res?.skills) ? res.skills : Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
        grid.textContent = '';
        if (!items.length) {
          grid.append(emptyState('skills', t('noSkills'), t('noSkillsDesc')));
          return;
        }
        for (const s of items) {
          grid.append(
            h(
              'div',
              { class: 'card', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
                h('div', { class: 'list-row-title', text: s.name || s.title || s.id }),
                h('span', { class: 'tag', text: s.category || s.source || 'skill' }),
              ),
              h('div', { class: 'list-row-sub', text: s.description || s.prompt || s.instructions || '' }),
              h(
                'div',
                { class: 'field-row', style: { marginTop: 'auto', paddingTop: '6px' } },
                h(
                  'button',
                  {
                    class: 'btn btn-sm',
                    onClick: () => {
                      state.draftPrompt = s.prompt || s.description || s.name || '';
                      openChat();
                    },
                  },
                  t('useInChat'),
                ),
                s.builtin
                  ? null
                  : h(
                      'button',
                      {
                        class: 'btn btn-sm btn-danger',
                        onClick: async () => {
                          try {
                            await api.removeSkill(s.id);
                            toast(t('deleted'));
                            void load();
                          } catch (err) {
                            toast(describeApiError(err), true);
                          }
                        },
                      },
                      icon('trash', 13),
                    ),
              ),
            ),
          );
        }
      } catch (err) {
        grid.textContent = '';
        grid.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();

    return pageFrame(
      t('navSkills'),
      t('skillsDesc'),
      h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'field-row' },
          titleIn,
          descIn,
          h(
            'button',
            {
              class: 'btn btn-primary',
              onClick: async () => {
                const name = titleIn.value.trim();
                const description = descIn.value.trim();
                if (!name) return toast(t('enterName'), true);
                try {
                  await api.addSkill({ name, description, prompt: description || name });
                  titleIn.value = '';
                  descIn.value = '';
                  toast(t('saved'));
                  void load();
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            icon('plus', 14),
            t('add'),
          ),
        ),
      ),
      grid,
    );
  }

  if (view === 'scheduled') {
    const listEl = h('div', { class: 'list-stack' }, h('div', { class: 'card', text: t('loading') }));
    const titleIn = h('input', { class: 'input', placeholder: t('scheduleTitle'), style: { flex: '1' } });
    const cronIn = h('input', { class: 'input', placeholder: '0 9 * * *', value: '0 9 * * *', style: { width: '130px' } });
    const promptIn = h('input', { class: 'input', placeholder: t('schedulePrompt'), style: { flex: '2' } });

    const load = async () => {
      try {
        const res = await api.listScheduled();
        const items = Array.isArray(res?.items) ? res.items : Array.isArray(res?.jobs) ? res.jobs : Array.isArray(res) ? res : [];
        listEl.textContent = '';
        if (!items.length) {
          listEl.append(emptyState('scheduled', t('noScheduled'), t('noScheduledDesc')));
          return;
        }
        for (const job of items) {
          const enabled = job.enabled !== false;
          listEl.append(
            h(
              'div',
              { class: 'list-row' },
              h(
                'div',
                { class: 'list-row-main' },
                h('div', { class: 'list-row-title', text: job.title || job.name || job.id }),
                h('div', { class: 'list-row-sub', text: `${job.cron || job.schedule || ''} · ${job.prompt || ''}` }),
              ),
              h('span', { class: `tag ${enabled ? 'ok' : ''}`, text: enabled ? t('enabled') : t('paused') }),
              h(
                'button',
                {
                  class: 'btn btn-sm',
                  onClick: async () => {
                    try {
                      await api.toggleScheduled(job.id, !enabled);
                      void load();
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                enabled ? t('pause') : t('resume'),
              ),
              h(
                'button',
                {
                  class: 'btn btn-sm btn-danger',
                  onClick: async () => {
                    try {
                      await api.removeScheduled(job.id);
                      toast(t('deleted'));
                      void load();
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                icon('trash', 13),
              ),
            ),
          );
        }
      } catch (err) {
        listEl.textContent = '';
        listEl.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();

    return pageFrame(
      t('navScheduled'),
      t('scheduledDesc'),
      h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'field-row' },
          titleIn,
          cronIn,
          promptIn,
          h(
            'button',
            {
              class: 'btn btn-primary',
              onClick: async () => {
                const title = titleIn.value.trim();
                const prompt = promptIn.value.trim();
                if (!title || !prompt) return toast(t('enterRequired'), true);
                try {
                  await api.addScheduled({ title, cron: cronIn.value.trim() || '0 9 * * *', prompt });
                  titleIn.value = '';
                  promptIn.value = '';
                  toast(t('saved'));
                  void load();
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            icon('plus', 14),
            t('add'),
          ),
        ),
      ),
      listEl,
    );
  }

  if (view === 'library') {
    const libList = h('div', { class: 'list-stack' }, h('div', { class: 'card', text: t('loading') }));
    const artList = h('div', { class: 'list-stack' });
    const titleIn = h('input', { class: 'input', placeholder: t('libraryItemTitle'), style: { flex: '1' } });
    const contentIn = h('input', { class: 'input', placeholder: t('libraryItemContent'), style: { flex: '2' } });

    const load = async () => {
      try {
        const [libRes, artRes] = await Promise.allSettled([api.listLibrary(), api.listArtifacts()]);
        const libItems = libRes.status === 'fulfilled'
          ? (Array.isArray(libRes.value?.items) ? libRes.value.items : Array.isArray(libRes.value) ? libRes.value : [])
          : [];
        libList.textContent = '';
        if (!libItems.length) {
          libList.append(emptyState('library', t('noLibrary'), t('noLibraryDesc')));
        } else {
          for (const it of libItems) {
            libList.append(
              h(
                'div',
                { class: 'list-row' },
                h(
                  'div',
                  { class: 'list-row-main' },
                  h('div', { class: 'list-row-title', text: it.title || it.name || it.id }),
                  h('div', { class: 'list-row-sub', text: it.content || it.url || it.summary || '' }),
                ),
                h(
                  'button',
                  {
                    class: 'btn btn-sm btn-danger',
                    onClick: async () => {
                      try {
                        await api.removeLibrary(it.id);
                        toast(t('deleted'));
                        void load();
                      } catch (err) {
                        toast(describeApiError(err), true);
                      }
                    },
                  },
                  icon('trash', 13),
                ),
              ),
            );
          }
        }

        const artifacts = artRes.status === 'fulfilled'
          ? (Array.isArray(artRes.value?.artifacts) ? artRes.value.artifacts : Array.isArray(artRes.value?.items) ? artRes.value.items : [])
          : [];
        artList.textContent = '';
        if (artifacts.length) {
          artList.append(h('div', { class: 'nav-section-label', text: t('artifactsSection') }));
          for (const a of artifacts) {
            const relPath = a.path || a.relPath || a.name;
            artList.append(
              h(
                'div',
                { class: 'list-row' },
                h(
                  'div',
                  { class: 'list-row-main' },
                  h('div', { class: 'list-row-title', text: a.name || relPath }),
                  h('div', { class: 'list-row-sub', text: `${relPath}${a.size ? ` · ${Math.round(a.size / 1024)} KB` : ''}` }),
                ),
                h(
                  'button',
                  {
                    class: 'btn btn-sm',
                    onClick: async () => {
                      try {
                        await api.downloadArtifact(relPath);
                      } catch (err) {
                        toast(describeApiError(err), true);
                      }
                    },
                  },
                  icon('download', 13),
                  t('download'),
                ),
              ),
            );
          }
        }
      } catch (err) {
        libList.textContent = '';
        libList.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();

    return pageFrame(
      t('navLibrary'),
      t('libraryDesc'),
      h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'field-row' },
          titleIn,
          contentIn,
          h(
            'button',
            {
              class: 'btn btn-primary',
              onClick: async () => {
                const title = titleIn.value.trim();
                if (!title) return toast(t('enterName'), true);
                try {
                  await api.addLibrary({ title, content: contentIn.value.trim(), kind: 'note' });
                  titleIn.value = '';
                  contentIn.value = '';
                  toast(t('saved'));
                  void load();
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            icon('plus', 14),
            t('add'),
          ),
        ),
      ),
      libList,
      artList,
    );
  }

  if (view === 'goals') {
    const listEl = h('div', { class: 'list-stack' }, h('div', { class: 'card', text: t('loading') }));
    const goalIn = h('input', { class: 'input', placeholder: t('goalPlaceholder'), style: { flex: '1' } });

    const load = async () => {
      try {
        const res = await api.listGoals();
        const items = Array.isArray(res?.goals) ? res.goals : Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
        listEl.textContent = '';
        if (!items.length) {
          listEl.append(emptyState('goals', t('noGoals'), t('noGoalsDesc')));
          return;
        }
        for (const g of items) {
          const done = g.status === 'done' || g.completed === true;
          listEl.append(
            h(
              'div',
              { class: 'list-row' },
              h(
                'button',
                {
                  class: 'btn btn-sm',
                  onClick: async () => {
                    try {
                      await api.updateGoal(g.id, { status: done ? 'active' : 'done', completed: !done });
                      void load();
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                icon('check', 13),
              ),
              h(
                'div',
                { class: 'list-row-main' },
                h('div', { class: 'list-row-title', style: done ? { textDecoration: 'line-through', opacity: '0.6' } : {}, text: g.title || g.text || g.id }),
                g.notes ? h('div', { class: 'list-row-sub', text: g.notes }) : null,
              ),
              h('span', { class: `tag ${done ? 'ok' : ''}`, text: done ? t('done') : t('active') }),
              h(
                'button',
                {
                  class: 'btn btn-sm btn-danger',
                  onClick: async () => {
                    try {
                      await api.removeGoal(g.id);
                      toast(t('deleted'));
                      void load();
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                icon('trash', 13),
              ),
            ),
          );
        }
      } catch (err) {
        listEl.textContent = '';
        listEl.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();

    return pageFrame(
      t('navGoals'),
      t('goalsDesc'),
      h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'field-row' },
          goalIn,
          h(
            'button',
            {
              class: 'btn btn-primary',
              onClick: async () => {
                const title = goalIn.value.trim();
                if (!title) return toast(t('enterRequired'), true);
                try {
                  await api.addGoal({ title });
                  goalIn.value = '';
                  toast(t('saved'));
                  void load();
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            icon('plus', 14),
            t('add'),
          ),
        ),
      ),
      listEl,
    );
  }

  if (view === 'inbox') {
    const listEl = h('div', { class: 'list-stack' }, h('div', { class: 'card', text: t('loading') }));
    const load = async () => {
      try {
        const res = await api.listInbox();
        const items = Array.isArray(res?.items) ? res.items : Array.isArray(res?.notifications) ? res.notifications : Array.isArray(res) ? res : [];
        listEl.textContent = '';
        if (!items.length) {
          listEl.append(emptyState('inbox', t('noInbox'), t('noInboxDesc')));
          return;
        }
        for (const n of items) {
          listEl.append(
            h(
              'div',
              { class: 'list-row' },
              h(
                'div',
                { class: 'list-row-main' },
                h('div', { class: 'list-row-title', text: n.title || n.subject || t('notification') }),
                h('div', { class: 'list-row-sub', text: `${n.body || n.message || ''}${n.createdAt ? ` · ${formatTime(n.createdAt)}` : ''}` }),
              ),
              n.read
                ? h('span', { class: 'tag', text: t('read') })
                : h(
                    'button',
                    {
                      class: 'btn btn-sm',
                      onClick: async () => {
                        try {
                          await api.markInboxRead(n.id);
                          void load();
                        } catch (err) {
                          toast(describeApiError(err), true);
                        }
                      },
                    },
                    t('markRead'),
                  ),
              h(
                'button',
                {
                  class: 'btn btn-sm btn-danger',
                  onClick: async () => {
                    try {
                      await api.removeInboxItem(n.id);
                      void load();
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                icon('trash', 13),
              ),
            ),
          );
        }
      } catch (err) {
        listEl.textContent = '';
        listEl.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();

    return pageFrame(
      t('navInbox'),
      t('inboxDesc'),
      [
        h(
          'button',
          {
            class: 'btn btn-sm',
            onClick: async () => {
              try {
                await api.markAllInboxRead();
                toast(t('allMarkedRead'));
                void load();
              } catch (err) {
                toast(describeApiError(err), true);
              }
            },
          },
          icon('check', 13),
          t('markAllRead'),
        ),
        h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      ],
      listEl,
    );
  }

  if (view === 'usage') {
    const body = h('div', { class: 'list-stack' }, h('div', { class: 'card', text: t('loading') }));
    const load = async () => {
      try {
        const [usageRes, healthRes, statsRes] = await Promise.allSettled([
          api.getUsage(14),
          api.getHealth(),
          api.getTraceStats(),
        ]);
        const u = usageRes.status === 'fulfilled' ? usageRes.value || {} : {};
        const hl = healthRes.status === 'fulfilled' ? healthRes.value || {} : {};
        const st = statsRes.status === 'fulfilled' ? statsRes.value || {} : {};

        const totals = u.totals || u.summary || u;
        const tasksCount = totals.tasks ?? totals.requests ?? st.total ?? 0;
        const tokensCount = totals.totalTokens ?? totals.tokens ?? 0;
        const modeText = hl.mode || (hl.ok ? 'online' : 'offline');

        body.textContent = '';
        body.append(
          h(
            'div',
            { class: 'kpi-grid' },
            h('div', { class: 'kpi-card' }, h('div', { class: 'kpi-label', text: t('engineMode') }), h('div', { class: 'kpi-value', text: String(modeText) })),
            h('div', { class: 'kpi-card' }, h('div', { class: 'kpi-label', text: t('totalTasks') }), h('div', { class: 'kpi-value', text: String(tasksCount) })),
            h('div', { class: 'kpi-card' }, h('div', { class: 'kpi-label', text: t('totalTokens') }), h('div', { class: 'kpi-value', text: Number(tokensCount || 0).toLocaleString() })),
            h('div', { class: 'kpi-card' }, h('div', { class: 'kpi-label', text: t('browserReady') }), h('div', { class: 'kpi-value', text: hl.browserAvailable ? t('yes') : t('no') })),
          ),
        );

        const daily = Array.isArray(u.daily) ? u.daily : Array.isArray(u.days) ? u.days : [];
        if (daily.length) {
          body.append(
            h(
              'div',
              { class: 'card' },
              h('div', { class: 'list-row-title', style: { marginBottom: '10px' }, text: t('dailyBreakdown') }),
              h(
                'div',
                { class: 'list-stack' },
                ...daily.slice(0, 14).map((d) =>
                  h(
                    'div',
                    { class: 'list-row' },
                    h('div', { class: 'list-row-title', text: d.date || d.day || '' }),
                    h('div', { class: 'list-row-sub', text: `${d.tasks ?? d.requests ?? 0} ${t('tasksUnit')} · ${Number(d.totalTokens ?? d.tokens ?? 0).toLocaleString()} tokens` }),
                  ),
                ),
              ),
            ),
          );
        }
      } catch (err) {
        body.textContent = '';
        body.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();

    return pageFrame(
      t('navUsage'),
      t('usageDesc'),
      h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      body,
    );
  }

  if (view === 'identity') {
    const nameIn = h('input', { class: 'input', placeholder: 'MioAgent' });
    const personaIn = h('textarea', { class: 'textarea', style: { minHeight: '220px' }, placeholder: t('soulPlaceholder') });
    const load = async () => {
      try {
        const res = await api.getIdentity();
        const doc = res?.identity || res || {};
        nameIn.value = doc.displayName || doc.name || '';
        personaIn.value = doc.soul || doc.systemPrompt || doc.persona || doc.content || '';
      } catch (err) {
        toast(describeApiError(err), true);
      }
    };
    void load();

    return pageFrame(
      t('navIdentity'),
      t('identityDesc'),
      [
        h(
          'button',
          {
            class: 'btn btn-sm',
            onClick: async () => {
              try {
                await api.resetIdentity();
                toast(t('resetDone'));
                void load();
              } catch (err) {
                toast(describeApiError(err), true);
              }
            },
          },
          icon('refresh', 13),
          t('resetDefault'),
        ),
        h(
          'button',
          {
            class: 'btn btn-primary btn-sm',
            onClick: async () => {
              try {
                await api.saveIdentity({
                  displayName: nameIn.value.trim(),
                  soul: personaIn.value,
                  systemPrompt: personaIn.value,
                });
                toast(t('saved'));
              } catch (err) {
                toast(describeApiError(err), true);
              }
            },
          },
          icon('check', 13),
          t('save'),
        ),
      ],
      h(
        'div',
        { class: 'card', style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        h('label', { class: 'list-row-title', text: t('assistantName') }),
        nameIn,
        h('label', { class: 'list-row-title', text: t('soulLabel') }),
        personaIn,
      ),
    );
  }

  if (view === 'memory') {
    const listEl = h('div', { class: 'list-stack' }, h('div', { class: 'card', text: t('loading') }));
    const itemIn = h('input', { class: 'input', placeholder: t('memoryPlaceholder'), style: { flex: '1' } });
    const summaryArea = h('textarea', { class: 'textarea', placeholder: t('memorySummaryPlaceholder') });

    const load = async () => {
      try {
        const res = await api.getMemory();
        const mem = res?.memory || res || {};
        summaryArea.value = mem.summary || mem.profile || '';
        const items = Array.isArray(mem.items) ? mem.items : Array.isArray(res?.items) ? res.items : [];
        listEl.textContent = '';
        if (!items.length) {
          listEl.append(emptyState('memory', t('noMemory'), t('noMemoryDesc')));
          return;
        }
        for (const it of items) {
          listEl.append(
            h(
              'div',
              { class: 'list-row' },
              h(
                'div',
                { class: 'list-row-main' },
                h('div', { class: 'list-row-title', text: it.text || it.content || '' }),
                it.createdAt ? h('div', { class: 'list-row-sub', text: formatTime(it.createdAt) }) : null,
              ),
              h(
                'button',
                {
                  class: 'btn btn-sm btn-danger',
                  onClick: async () => {
                    try {
                      await api.deleteMemoryItem(it.id);
                      toast(t('deleted'));
                      void load();
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                icon('trash', 13),
              ),
            ),
          );
        }
      } catch (err) {
        listEl.textContent = '';
        listEl.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();

    return pageFrame(
      t('navMemory'),
      t('memoryDesc'),
      h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'field-row' },
          itemIn,
          h(
            'button',
            {
              class: 'btn btn-primary',
              onClick: async () => {
                const text = itemIn.value.trim();
                if (!text) return toast(t('enterRequired'), true);
                try {
                  await api.addMemoryItem(text);
                  itemIn.value = '';
                  toast(t('saved'));
                  void load();
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            icon('plus', 14),
            t('add'),
          ),
        ),
      ),
      listEl,
      h(
        'div',
        { class: 'card', style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { class: 'list-row-title', text: t('memorySummary') }),
        summaryArea,
        h(
          'div',
          { class: 'field-row' },
          h(
            'button',
            {
              class: 'btn btn-primary btn-sm',
              onClick: async () => {
                try {
                  await api.saveMemory({ summary: summaryArea.value });
                  toast(t('saved'));
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            icon('check', 13),
            t('save'),
          ),
        ),
      ),
    );
  }

  return emptyState('chat', view, '');
}

/* ==========================================================================
   Right Slide-Over Inspector (Live, Approvals, Docs, Trace)
   ========================================================================== */
export function renderInspectorContent(tab, ctx) {
  const { api, state, t, toast, openBrowserManual, approveSandboxReq, denySandboxReq, decideActionApproval } = ctx;
  const wrap = h('div', { class: 'list-stack' });

  if (tab === 'live') {
    wrap.append(
      h(
        'div',
        { class: 'card', style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
          h('div', { class: 'list-row-title', text: t('liveStatus') }),
          h('span', { class: `tag ${state.running ? 'warn' : 'ok'}`, text: state.phase || (state.running ? t('running') : t('idle')) }),
        ),
        h(
          'div',
          { class: 'field-row' },
          h(
            'button',
            { class: 'btn btn-sm', onClick: () => void openBrowserManual() },
            icon('monitor', 13),
            state.browserSession ? t('focusBrowser') : t('openBrowser'),
          ),
        ),
      ),
    );

    if (state.steps.length) {
      wrap.append(h('div', { class: 'nav-section-label', text: t('recentSteps') }));
      for (const s of state.steps.slice(-12).reverse()) {
        wrap.append(
          h(
            'div',
            { class: 'list-row' },
            h(
              'div',
              { class: 'list-row-main' },
              h('div', { class: 'list-row-title', text: s.title }),
              s.detail ? h('div', { class: 'list-row-sub', text: String(s.detail).slice(0, 140) }) : null,
            ),
            h('span', { class: `tag ${s.status === 'done' ? 'ok' : s.status === 'error' ? 'err' : ''}`, text: s.status }),
          ),
        );
      }
    }

    wrap.append(h('div', { class: 'nav-section-label', text: t('activityLog') }));
    if (!state.logs.length) {
      wrap.append(emptyState('activity', t('noActivity'), ''));
    } else {
      for (const log of state.logs.slice(-20).reverse()) {
        wrap.append(
          h(
            'div',
            { class: 'list-row' },
            h(
              'div',
              { class: 'list-row-main' },
              h('div', { class: 'list-row-sub', style: { color: 'var(--ink)' }, text: log.text }),
              h('div', { class: 'list-row-sub', text: formatTime(log.ts) }),
            ),
          ),
        );
      }
    }
    return wrap;
  }

  if (tab === 'approvals') {
    const box = h('div', { class: 'list-stack' }, h('div', { class: 'card', text: t('loading') }));
    const load = async () => {
      box.textContent = '';
      if (state.pendingSandbox.length) {
        for (const req of state.pendingSandbox) {
          box.append(
            h(
              'div',
              { class: 'inline-card' },
              h('div', { class: 'inline-card-title' }, icon('shield', 15), req.reason || t('sandboxRequestTitle')),
              h('div', { class: 'inline-card-body', text: req.url || req.host || req.detail || '' }),
              h(
                'div',
                { class: 'inline-card-actions' },
                h('button', { class: 'btn btn-primary btn-sm', onClick: () => void approveSandboxReq(req.requestId) }, t('approve')),
                h('button', { class: 'btn btn-sm', onClick: () => void denySandboxReq(req.requestId) }, t('deny')),
              ),
            ),
          );
        }
      }
      if (state.pendingApprovals.length) {
        for (const ap of state.pendingApprovals) {
          box.append(
            h(
              'div',
              { class: 'inline-card' },
              h('div', { class: 'inline-card-title' }, icon('shield', 15), ap.title || t('actionApproval')),
              h('div', { class: 'inline-card-body', text: ap.detail || ap.reason || '' }),
              h(
                'div',
                { class: 'inline-card-actions' },
                h('button', { class: 'btn btn-primary btn-sm', onClick: () => void decideActionApproval(ap.id, true) }, t('approve')),
                h('button', { class: 'btn btn-sm', onClick: () => void decideActionApproval(ap.id, false) }, t('deny')),
              ),
            ),
          );
        }
      }
      try {
        const scopes = await api.getApprovalScopes();
        const autoOn = Boolean(scopes?.auto || scopes?.autoApprove);
        box.append(
          h(
            'div',
            { class: 'card' },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
              h('div', { class: 'list-row-title', text: t('autoApproveMode') }),
              h(
                'button',
                {
                  class: `btn btn-sm ${autoOn ? 'btn-primary' : ''}`,
                  onClick: async () => {
                    try {
                      await api.setApprovalAuto(!autoOn);
                      toast(t('saved'));
                      void load();
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                autoOn ? t('enabled') : t('disabled'),
              ),
            ),
          ),
        );
      } catch {
        /* optional */
      }
      if (!state.pendingSandbox.length && !state.pendingApprovals.length) {
        box.prepend(emptyState('shield', t('noPendingApprovals'), ''));
      }
    };
    void load();
    wrap.append(box);
    return wrap;
  }

  if (tab === 'docs') {
    const box = h('div', { class: 'list-stack' }, h('div', { class: 'card', text: t('loading') }));
    const load = async () => {
      try {
        const res = await api.listDocs(ctx.identity.getConversationId());
        const docs = Array.isArray(res?.docs) ? res.docs : Array.isArray(res?.items) ? res.items : [];
        box.textContent = '';
        if (!docs.length) {
          box.append(emptyState('fileText', t('noDocs'), t('noDocsDesc')));
          return;
        }
        for (const doc of docs) {
          const docId = doc.docId || doc.id || doc.relPath;
          box.append(
            h(
              'div',
              { class: 'list-row' },
              h(
                'div',
                { class: 'list-row-main' },
                h('div', { class: 'list-row-title', text: doc.title || doc.name || docId }),
                h('div', { class: 'list-row-sub', text: `rev ${doc.revision ?? 0}${doc.updatedAt ? ` · ${formatTime(doc.updatedAt)}` : ''}` }),
              ),
              h(
                'button',
                {
                  class: 'btn btn-sm',
                  onClick: async () => {
                    try {
                      const full = await api.readDoc(docId);
                      openDocModal(full, docId, ctx);
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                t('open'),
              ),
            ),
          );
        }
      } catch (err) {
        box.textContent = '';
        box.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();
    wrap.append(box);
    return wrap;
  }

  if (tab === 'trace') {
    const box = h('div', { class: 'list-stack' }, h('div', { class: 'card', text: t('loading') }));
    const load = async () => {
      try {
        const res = await api.listTraces({ limit: 15 });
        const traces = Array.isArray(res?.traces) ? res.traces : Array.isArray(res?.items) ? res.items : [];
        box.textContent = '';
        if (!traces.length) {
          box.append(emptyState('activity', t('noTraces'), ''));
          return;
        }
        for (const tr of traces) {
          const tid = tr.taskId || tr.id;
          box.append(
            h(
              'div',
              { class: 'list-row' },
              h(
                'div',
                { class: 'list-row-main' },
                h('div', { class: 'list-row-title', text: tr.title || tr.prompt || tid }),
                h('div', { class: 'list-row-sub', text: `${tr.status || ''} · ${tr.durationMs ? `${Math.round(tr.durationMs)}ms` : ''}` }),
              ),
              h(
                'button',
                {
                  class: 'btn btn-sm',
                  onClick: async () => {
                    try {
                      const detail = await api.getTaskTrace(tid);
                      openTraceModal(detail, tid, ctx);
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                t('inspect'),
              ),
            ),
          );
        }
      } catch (err) {
        box.textContent = '';
        box.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();
    wrap.append(box);
    return wrap;
  }

  return wrap;
}

function openDocModal(doc, docId, ctx) {
  const { api, t, toast, openModal, closeModal } = ctx;
  const contentArea = h('textarea', { class: 'textarea', style: { minHeight: '260px', fontFamily: 'var(--font-mono)' } });
  contentArea.value = doc?.content || '';
  let baseRevision = doc?.revision ?? 0;

  openModal(
    doc?.title || doc?.name || docId,
    h(
      'div',
      { class: 'list-stack' },
      contentArea,
      h(
        'div',
        { class: 'field-row' },
        h(
          'button',
          {
            class: 'btn btn-primary',
            onClick: async () => {
              try {
                const res = await api.saveDoc(docId, { baseRevision, content: contentArea.value });
                baseRevision = res?.revision ?? baseRevision + 1;
                toast(t('saved'));
                closeModal();
              } catch (err) {
                toast(describeApiError(err), true);
              }
            },
          },
          icon('check', 14),
          t('save'),
        ),
        h('button', { class: 'btn', onClick: closeModal }, t('close')),
      ),
    ),
  );
}

function openTraceModal(trace, taskId, ctx) {
  const { t, openModal } = ctx;
  const spans = Array.isArray(trace?.spans) ? trace.spans : [];
  openModal(
    `${t('traceTitle')} · ${taskId}`,
    h(
      'div',
      { class: 'list-stack' },
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'list-row-sub', text: `Status: ${trace?.status || 'unknown'} · Spans: ${spans.length}` }),
      ),
      ...spans.slice(0, 30).map((sp) =>
        h(
          'div',
          { class: 'list-row' },
          h(
            'div',
            { class: 'list-row-main' },
            h('div', { class: 'list-row-title', text: sp.name || sp.kind || sp.type || 'span' }),
            sp.error ? h('div', { class: 'list-row-sub', style: { color: 'var(--err)' }, text: String(sp.error) }) : null,
          ),
          sp.durationMs != null ? h('span', { class: 'tag', text: `${Math.round(sp.durationMs)}ms` }) : null,
        ),
      ),
    ),
  );
}

/* ==========================================================================
   Claude-Style Circular Quota Ring (DeepSeek Equivalent Token Gauge)
   ========================================================================== */
export function buildQuotaRing(quota, size = 76) {
  const pct = quota && typeof quota.remainingPercent === 'number' ? Math.max(0, Math.min(100, quota.remainingPercent)) : 100;
  const r = (size - 10) / 2;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - pct / 100);
  const svgNS = 'http://www.w3.org/2000/svg';

  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('class', 'quota-ring-svg');

  const bg = document.createElementNS(svgNS, 'circle');
  bg.setAttribute('cx', String(size / 2));
  bg.setAttribute('cy', String(size / 2));
  bg.setAttribute('r', String(r));
  bg.setAttribute('fill', 'none');
  bg.setAttribute('stroke', 'var(--border)');
  bg.setAttribute('stroke-width', '6');

  const fg = document.createElementNS(svgNS, 'circle');
  fg.setAttribute('cx', String(size / 2));
  fg.setAttribute('cy', String(size / 2));
  fg.setAttribute('r', String(r));
  fg.setAttribute('fill', 'none');
  fg.setAttribute('stroke', 'var(--accent)');
  fg.setAttribute('stroke-width', '6');
  fg.setAttribute('stroke-linecap', 'round');
  fg.setAttribute('stroke-dasharray', String(circ.toFixed(2)));
  fg.setAttribute('stroke-dashoffset', String(offset.toFixed(2)));
  fg.setAttribute('transform', `rotate(-90 ${size / 2} ${size / 2})`);

  svg.append(bg, fg);
  return h(
    'div',
    { class: 'quota-ring-wrap', style: { width: `${size}px`, height: `${size}px` } },
    svg,
    h('span', { class: 'quota-ring-label', text: `${pct}%` }),
  );
}

/* ==========================================================================
   First-Visit Auth Gate Modal (Login / Register / Prominent 免帳號使用)
   ========================================================================== */
export function openAuthGateModal(ctx) {
  const { identity, state, t, toast, setLang, openModal, closeModal, onIdentityChanged, refreshAuthState } = ctx;
  let activeTab = 'login';

  const renderBody = () => {
    const userIn = h('input', { class: 'input', placeholder: t('authUserPlaceholder'), autocomplete: 'username' });
    const passIn = h('input', {
      class: 'input',
      type: 'password',
      placeholder: activeTab === 'register' ? t('authPassRegisterPlaceholder') : t('authPassLoginPlaceholder'),
      autocomplete: activeTab === 'register' ? 'new-password' : 'current-password',
    });

    const doAuth = async () => {
      const uid = userIn.value.trim();
      const pw = passIn.value;
      if (!uid || !pw) return toast(t('authRequiredErr'), true);
      try {
        const endpoint = activeTab === 'register' ? '/api/auth/register' : '/api/auth/login';
        const r = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Tenant-Id': identity.getTenantId() },
          body: JSON.stringify({ userId: uid, password: pw }),
        });
        const data = await r.json();
        if (!r.ok || !data.ok) return toast(data.message || t('authFailedErr'), true);
        if (uid !== identity.getUserId()) identity.switchUser(uid);
        identity.setSessionToken(data.token);
        state.auth = { authenticated: true, mode: 'account', userId: uid };
        if (data.quota) state.quota = data.quota;
        onIdentityChanged();
        if (refreshAuthState) void refreshAuthState();
        toast(activeTab === 'register' ? t('registerSuccess') : t('loginSuccess'));
        closeModal(true);
      } catch (err) {
        toast(String(err?.message || err), true);
      }
    };

    const doGuest = async () => {
      try {
        const r = await fetch('/api/auth/guest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Tenant-Id': identity.getTenantId() },
        });
        const data = await r.json();
        if (!r.ok || !data.ok) return toast(data.message || t('authGuestFail'), true);
        if (data.userId && data.userId !== identity.getUserId()) identity.switchUser(data.userId);
        identity.setSessionToken(data.token);
        state.auth = { authenticated: true, mode: 'guest', userId: data.userId, ipHash: data.ipHash };
        if (data.quota) state.quota = data.quota;
        onIdentityChanged();
        if (refreshAuthState) void refreshAuthState();
        toast(t('authGuestToast'));
        closeModal(true);
      } catch (err) {
        toast(String(err?.message || err), true);
      }
    };

    const langRow = h(
      'div',
      { class: 'field-row', style: { justifyContent: 'flex-end', gap: '6px' } },
      ...['zh-TW', 'zh-CN', 'en'].map((code) =>
        h(
          'button',
          {
            class: `btn btn-sm ${state.lang === code ? 'btn-primary' : ''}`,
            'data-auth-lang': code,
            onClick: () => {
              if (setLang) setLang(code, false);
              renderBody();
            },
          },
          code === 'zh-TW' ? '繁體' : code === 'zh-CN' ? '简体' : 'EN',
        ),
      ),
    );

    openModal(
      t('authWelcome'),
      h(
        'div',
        { class: 'list-stack auth-gate-box' },
        langRow,
        h('div', {
          class: 'muted-note',
          text: t('authSubtitle'),
        }),
        h(
          'div',
          { class: 'auth-tabs' },
          h(
            'button',
            {
              class: `btn btn-sm ${activeTab === 'login' ? 'btn-primary' : ''}`,
              onClick: () => {
                activeTab = 'login';
                renderBody();
              },
            },
            t('authTabLogin'),
          ),
          h(
            'button',
            {
              class: `btn btn-sm ${activeTab === 'register' ? 'btn-primary' : ''}`,
              onClick: () => {
                activeTab = 'register';
                renderBody();
              },
            },
            t('authTabRegister'),
          ),
        ),
        userIn,
        passIn,
        h(
          'button',
          { class: 'btn btn-primary', style: { width: '100%', justifyContent: 'center' }, onClick: doAuth },
          icon('lock', 14),
          activeTab === 'register' ? t('authBtnRegister') : t('authBtnLogin'),
        ),
        h('div', { class: 'auth-divider' }, h('span', { text: t('authDivider') })),
        h(
          'button',
          { class: 'btn auth-guest-btn', onClick: doGuest },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '2px' } },
            h('span', { class: 'auth-guest-title', text: t('authGuestTitle') }),
            h('span', {
              class: 'auth-guest-sub',
              text: t('authGuestSub'),
            }),
          ),
        ),
      ),
      { blocking: !(state.auth && state.auth.authenticated) },
    );
  };

  renderBody();
}

/* ==========================================================================
   Settings & Account Modal (Claude / DeepSeek Inspired + Quota Ring)
   ========================================================================== */
export function openSettingsModal(ctx) {
  const { api, identity, state, t, toast, setTheme, setLang, openModal, closeModal, clearLocalChats, resetOnLogout, onIdentityChanged, refreshAuthState } = ctx;
  const auth = state.auth || { authenticated: false, mode: 'none', userId: identity.getUserId() };
  const quota = state.quota || { unlimited: true, remainingPercent: 100, usedEquivalentTokens: 0, usedRawTokens: 0, tasks: 0, baseline: 'DeepSeek' };

  const formatQuotaStats = (q) =>
    `${t('quotaUsedLabel')}: ${Number(q.usedEquivalentTokens || 0).toLocaleString()} (${t('quotaRawLabel')} ${Number(q.usedRawTokens || 0).toLocaleString()} · ${q.tasks || 0} ${t('quotaTasksUnit')})`;

  const doLogout = async () => {
    try {
      const tok = identity.getSessionToken();
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: tok ? { 'X-Session-Token': tok } : {},
      });
    } catch {
      /* ignore */
    }
    identity.setSessionToken('');
    if (resetOnLogout) {
      resetOnLogout();
    } else {
      state.auth = { authenticated: false, mode: 'none', userId: null };
      onIdentityChanged();
    }
    toast(t('logoutToast'));
    closeModal(true);
    openAuthGateModal(ctx);
  };

  const quotaRingSlot = h('div', { style: { display: 'flex' } }, buildQuotaRing(quota, 76));
  const quotaBadgeEl = h('span', {
    class: 'quota-badge',
    text: quota.unlimited ? t('quotaUnlimited') : `${t('quotaRemaining')} ${quota.remainingPercent}%`,
  });
  const quotaStatEl = h('div', {
    class: 'muted-note',
    text: formatQuotaStats(quota),
  });

  const applyFreshQuota = (q) => {
    if (!q) return;
    state.quota = q;
    quotaRingSlot.textContent = '';
    quotaRingSlot.append(buildQuotaRing(q, 76));
    quotaBadgeEl.textContent = q.unlimited ? t('quotaUnlimited') : `${t('quotaRemaining')} ${q.remainingPercent}%`;
    quotaStatEl.textContent = formatQuotaStats(q);
  };

  openModal(
    t('settingsTitle'),
    h(
      'div',
      { class: 'list-stack' },
      // 1. Quota Gauge Card (Claude-style circular ring)
      h(
        'div',
        { class: 'card quota-card' },
        quotaRingSlot,
        h(
          'div',
          { style: { flex: '1', display: 'flex', flexDirection: 'column', gap: '4px' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('span', { class: 'list-row-title', text: t('quotaTitle') }),
            quotaBadgeEl,
          ),
          quotaStatEl,
          h('div', {
            class: 'muted-note',
            style: { fontSize: '12px' },
            text: t('quotaDesc'),
          }),
        ),
      ),
      // 2. Account Status & Sign Out Card
      h(
        'div',
        { class: 'card', style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' } },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            h('div', { class: 'list-row-title', text: auth.mode === 'account' ? `${t('accountLoggedIn')}: ${auth.userId || identity.getUserId()}` : t('accountGuestTitle') }),
            h('div', {
              class: 'muted-note',
              text: auth.mode === 'account'
                ? t('accountLoggedInDesc')
                : `${t('accountGuestDesc')} (${auth.userId || identity.getUserId()})`,
            }),
          ),
          auth.mode === 'account'
            ? h(
                'button',
                { class: 'btn btn-danger btn-sm', onClick: doLogout },
                t('logoutBtn'),
              )
            : h(
                'div',
                { class: 'field-row' },
                h(
                  'button',
                  {
                    class: 'btn btn-primary btn-sm',
                    onClick: () => {
                      closeModal();
                      openAuthGateModal(ctx);
                    },
                  },
                  icon('lock', 13),
                  t('loginOrRegister'),
                ),
                h(
                  'button',
                  { class: 'btn btn-sm', onClick: doLogout },
                  t('switchIdentity'),
                ),
              ),
        ),
      ),
      // 3. Appearance & Language
      h(
        'div',
        { class: 'card', style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { class: 'list-row-title', text: t('appearance') }),
        h(
          'div',
          { class: 'field-row' },
          h(
            'button',
            {
              class: `btn btn-sm ${state.theme === 'light' ? 'btn-primary' : ''}`,
              onClick: () => {
                setTheme('light');
                openSettingsModal(ctx);
              },
            },
            icon('sun', 13),
            t('themeDay'),
          ),
          h(
            'button',
            {
              class: `btn btn-sm ${state.theme === 'dark' ? 'btn-primary' : ''}`,
              onClick: () => {
                setTheme('dark');
                openSettingsModal(ctx);
              },
            },
            icon('moon', 13),
            t('themeNight'),
          ),
        ),
        h('div', { class: 'list-row-title', style: { marginTop: '4px' }, text: t('language') }),
        h(
          'div',
          { class: 'field-row' },
          ...['zh-TW', 'zh-CN', 'en'].map((code) =>
            h(
              'button',
              {
                class: `btn btn-sm ${state.lang === code ? 'btn-primary' : ''}`,
                onClick: () => {
                  setLang(code);
                  openSettingsModal(ctx);
                },
              },
              code === 'zh-TW' ? '繁體中文' : code === 'zh-CN' ? '简体中文' : 'English',
            ),
          ),
        ),
      ),
      // 4. Data Export / Clear
      h(
        'div',
        { class: 'card', style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { class: 'list-row-title', text: t('dataManagement') }),
        h(
          'div',
          { class: 'field-row' },
          h(
            'button',
            {
              class: 'btn btn-sm',
              onClick: async () => {
                try {
                  const data = await api.exportMirror();
                  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `mioagent-export-${identity.getUserId()}.json`;
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(url), 5000);
                  toast(t('exported'));
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            icon('download', 13),
            t('exportData'),
          ),
          h(
            'button',
            {
              class: 'btn btn-danger btn-sm',
              onClick: () => {
                clearLocalChats();
                toast(t('clearedChats'));
                closeModal();
              },
            },
            icon('trash', 13),
            t('clearChats'),
          ),
        ),
      ),
    ),
  );
  // Fetch latest server quota immediately and update ring & counters in place
  void (async () => {
    try {
      const tok = identity.getSessionToken();
      const r = await fetch('/api/mirror/quota', {
        headers: {
          'X-Tenant-Id': identity.getTenantId(),
          'X-User-Id': identity.getUserId(),
          ...(tok ? { 'X-Session-Token': tok } : {}),
        },
      });
      const d = await r.json();
      if (d && d.ok && d.quota) applyFreshQuota(d.quota);
    } catch {
      /* ignore */
    }
    if (refreshAuthState) void refreshAuthState();
  })();
}

/* ==========================================================================
   Command Palette (⌘K)
   ========================================================================== */
export function openCommandPalette(ctx) {
  const { navItems, t, openModal, closeModal, setView, newChat, toggleTheme, toggleInspector, openSettings } = ctx;
  const searchIn = h('input', { class: 'input', placeholder: t('palettePlaceholder') });
  const listEl = h('div', { class: 'list-stack', style: { maxHeight: '320px', overflowY: 'auto' } });

  const commands = [
    { label: t('newChat'), icon: 'plus', run: () => newChat() },
    { label: t('toggleThemeCmd'), icon: ctx.state.theme === 'dark' ? 'sun' : 'moon', run: () => toggleTheme() },
    { label: t('toggleInspector'), icon: 'panelRight', run: () => toggleInspector() },
    { label: t('settingsTitle'), icon: 'settings', run: () => openSettings() },
    ...navItems.map((n) => ({ label: n.label, icon: n.icon, run: () => setView(n.id) })),
  ];

  const renderList = () => {
    const q = searchIn.value.trim().toLowerCase();
    listEl.textContent = '';
    for (const cmd of commands) {
      if (q && !cmd.label.toLowerCase().includes(q)) continue;
      listEl.append(
        h(
          'button',
          {
            class: 'palette-item',
            onClick: () => {
              closeModal();
              cmd.run();
            },
          },
          h('span', { class: 'field-row' }, icon(cmd.icon, 15), cmd.label),
          icon('chevronRight', 14),
        ),
      );
    }
  };
  searchIn.addEventListener('input', renderList);
  renderList();

  openModal(t('commandPalette'), h('div', { class: 'list-stack' }, searchIn, listEl));
  setTimeout(() => searchIn.focus(), 20);
}
