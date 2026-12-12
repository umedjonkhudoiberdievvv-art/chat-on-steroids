import { el } from './dom.js';
import { t } from './i18n.js';
import type { LocalProject } from '../shared/projects.js';

type Fact = { id: string; text: string; createdAt: number; shared?: true };
type Action = { action: 'recall'; query: string } | { action: 'remember'; text: string } | { action: 'forget'; id: string } |
  { action: 'edit'; id: string; previous: string; text: string } | { action: 'share'; id: string; previous: string; enabled: boolean };
type Result<T> = { ok: true; data: T } | { ok: false; error: string };
interface MemoryApi {
  projectMemory(request: Action & { projectId: string }): Promise<Result<Fact[]>>;
  writeClipboard(text: string): Promise<Result<boolean>>;
}

/** All facts start local. The person may opt in one reviewed fact at a time. */
export async function openProjectMemory(api: MemoryApi, project: LocalProject, onError: (message: string) => void,
  returnFocus: () => HTMLElement | null = () => null): Promise<void> {
  if (document.querySelector('.project-memory-dialog')) return;
  const box = document.createElement('dialog');
  box.className = 'file-entry-dialog related-folders-dialog project-memory-dialog';
  box.setAttribute('aria-labelledby', 'projectMemoryTitle');
  const form = el('div', 'file-entry-dialog-form');
  const heading = el('h2', '', t('Project memory: {0}', [project.name]));
  heading.id = 'projectMemoryTitle';
  const intro = el('p', 'related-folders-intro', t('Local by default. For 30 days, checked facts can be sent automatically with relevant Core results to trusted ChatGPT chats in this project. Editing turns sharing off. Never save secrets.'));
  const draft = document.createElement('textarea');
  draft.className = 'file-entry-dialog-input';
  draft.maxLength = 2000;
  draft.rows = 3;
  draft.setAttribute('aria-label', t('Fact to remember'));
  draft.placeholder = t('Fact to remember');
  const query = document.createElement('input');
  query.className = 'file-entry-dialog-input';
  query.type = 'search';
  query.maxLength = 2000;
  query.setAttribute('aria-label', t('Search saved facts'));
  query.placeholder = t('Search saved facts');
  const button = (label: string) => {
    const node = el('button', 'btn', t(label)) as HTMLButtonElement;
    node.type = 'button';
    return node;
  };
  const add = button('Remember');
  const search = button('Recall');
  const done = button('Done');
  const list = el('ul', 'related-folders-list');
  const status = el('p', 'related-folders-hint');
  status.setAttribute('role', 'status');
  const actions = el('div', 'file-entry-dialog-actions');
  actions.append(done);
  form.append(heading, intro, draft, add, query, search, list, status, actions);
  box.append(form);
  document.body.append(box);
  let busy = false;
  let facts: Fact[] = [];
  const paint = () => {
    add.disabled = busy || !draft.value.trim();
    search.disabled = busy;
    list.replaceChildren(...facts.map(fact => {
      const item = el('li', 'related-folders-item');
      const text = el('span', 'related-folders-text', fact.text);
      text.style.whiteSpace = 'pre-wrap';
      text.style.overflowWrap = 'anywhere';
      const copy = button('Copy');
      const edit = button('Edit');
      const forget = button('Forget');
      const label = el('label', 'related-folders-hint');
      const share = document.createElement('input');
      share.type = 'checkbox';
      share.checked = fact.shared === true;
      label.append(share, ' ', t('Share with ChatGPT'));
      share.addEventListener('change', () => void run({ action: 'share', id: fact.id, previous: fact.text, enabled: share.checked }));
      copy.disabled = edit.disabled = forget.disabled = share.disabled = busy;
      edit.addEventListener('click', () => {
        const input = document.createElement('textarea');
        input.className = 'file-entry-dialog-input';
        input.maxLength = 2000;
        input.value = fact.text;
        input.setAttribute('aria-label', t('Edit'));
        const save = button('Save'), cancel = button('Cancel');
        save.addEventListener('click', () => void run({ action: 'edit', id: fact.id, previous: fact.text, text: input.value }));
        input.addEventListener('input', () => { save.disabled = !input.value.trim(); });
        cancel.addEventListener('click', paint);
        item.replaceChildren(input, save, cancel);
        input.focus();
      });
      copy.addEventListener('click', async () => {
        try {
          const result = await api.writeClipboard(fact.text);
          if (!result.ok) onError(result.error);
          else if (box.isConnected) status.textContent = t('Copied');
        } catch { onError(t('Could not copy memory')); }
      });
      forget.addEventListener('click', () => void run({ action: 'forget', id: fact.id }));
      item.style.flexWrap = 'wrap';
      text.style.flexBasis = '100%';
      item.append(text, label, copy, edit, forget);
      return item;
    }));
  };
  const run = async (action: Action) => {
    if (busy || !box.isConnected) return;
    busy = true; paint();
    try {
      const result = await api.projectMemory({ projectId: project.id, ...action });
      if (!result.ok) { onError(result.error); return; }
      if (!box.isConnected) return;
      facts = result.data;
      if (action.action === 'remember') draft.value = '';
      if (action.action !== 'recall') query.value = '';
      status.textContent = facts.length ? '' : t('No saved facts found');
    } catch { onError(t('Could not access project memory')); }
    finally { busy = false; if (box.isConnected) paint(); }
  };
  draft.addEventListener('input', paint);
  add.addEventListener('click', () => void run({ action: 'remember', text: draft.value }));
  search.addEventListener('click', () => void run({ action: 'recall', query: query.value }));
  query.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); search.click(); } });
  const close = () => { box.remove(); returnFocus()?.focus({ preventScroll: true }); };
  done.addEventListener('click', close);
  box.addEventListener('cancel', event => { event.preventDefault(); close(); });
  if (typeof box.showModal === 'function') box.showModal();
  else box.setAttribute('open', '');
  draft.focus();
  await run({ action: 'recall', query: '' });
}
