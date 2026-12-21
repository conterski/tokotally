/**
 * Shared UI pieces: the undo toast, popup menus, and the two modal
 * dialogs (confirm / name-a-log).
 *
 * The toast exists for the same reason it does on the desktop: the
 * destructive shortcuts (Esc, Delete) stay one keystroke fast because
 * they stay reversible for a few seconds, rather than being gated behind
 * a confirmation every time.
 */

export const $ = (sel) => document.querySelector(sel);

/** Build an element: tag, attributes/props, and children. */
export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of [].concat(children)) {
    if (c) node.append(c);
  }
  return node;
}

/** "1 sale" / "2 sales" — the count and its noun, agreeing. */
export function plural(n, noun, plural = `${noun}s`) {
  return `${n} ${n === 1 ? noun : plural}`;
}

/** An <svg><use> reference to one of the sprite symbols in index.html. */
export function icon(id, cls) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', `icon ${cls}`);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

// =====================================================================
// toast
// =====================================================================
const toastEl = $('#toast');
const toastMsg = $('#toastMsg');
const toastUndo = $('#toastUndo');
let toastTimer = null;
let undoAction = null;

toastUndo.addEventListener('click', () => {
  const fn = undoAction;
  dismissToast();
  if (fn) fn();
});

/**
 * Sit the toast just above the pane's footer, so its Undo never lies over
 * Complete Sale or the number pad under them.
 */
function placeToast() {
  const tops = [...document.querySelectorAll('.bottombar, .ledger-foot, .undo-bar')]
    .map((bar) => bar.getBoundingClientRect())
    .filter((box) => box.height > 0) // the hidden pane's has none
    .map((box) => box.top);
  if (!tops.length) return;
  toastEl.style.bottom = `${window.innerHeight - Math.min(...tops) + 8}px`;
}

// The footer moves while a toast is up when the pad opens or the tab changes.
const footerWatch = new ResizeObserver(placeToast);
for (const node of document.querySelectorAll(
  '.pane, .bottombar, .ledger-foot, .undo-bar, .numpad'
)) {
  footerWatch.observe(node);
}

export function showToast(message, undo = null, label = 'Undo') {
  toastMsg.textContent = message;
  undoAction = undo;
  toastUndo.textContent = label;
  toastUndo.classList.toggle('hidden', !undo);
  placeToast();
  toastEl.classList.add('toast--shown');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(dismissToast, 5000);
}

export function dismissToast() {
  clearTimeout(toastTimer);
  undoAction = null;
  toastEl.classList.remove('toast--shown');
}

// =====================================================================
// popup menu
// =====================================================================
let openMenuEl = null;

/**
 * Open a menu anchored under `anchor`.
 *
 * `items` is a list of {label, onSelect, current} or {separator: true}. An
 * item may carry `actions`, a list of {icon, label,
 * onSelect, danger, disabled, keepOpen}: small buttons at the right of its
 * row, with `label` read out rather than shown. A `keepOpen` action leaves
 * the menu up, and its handler opens the menu again with the new rows.
 *
 * One menu element exists at a time — a long ledger would otherwise keep
 * hundreds of live menus around, which is why the desktop version shares a
 * single Menu instance too.
 */
export function openMenu(anchor, items) {
  closeMenu();
  const menu = el('div', { class: 'menu', role: 'menu' });
  for (const item of items) {
    if (item.separator) {
      menu.append(el('div', { class: 'menu__sep' }));
      continue;
    }
    const choose = (chosen) => () => {
      if (chosen.keepOpen) {
        // Its rows are about to be stale: nothing more until it reopens.
        for (const button of menu.querySelectorAll('button')) {
          button.disabled = true;
        }
      } else {
        closeMenu();
      }
      chosen.onSelect();
    };
    const main = el('button', {
      class: item.current ? 'menu__item menu__item--current' : 'menu__item',
      type: 'button',
      role: 'menuitem',
      text: item.label,
      onclick: choose(item),
    });
    if (!item.actions) {
      menu.append(main);
      continue;
    }
    const buttons = item.actions.map((action) =>
      el(
        'button',
        {
          class: `menu__action${action.danger ? ' menu__action--danger' : ''}`,
          type: 'button',
          role: 'menuitem',
          'aria-label': action.label,
          title: action.label,
          disabled: action.disabled,
          onclick: choose(action),
        },
        icon(action.icon, 'menu__icon')
      )
    );
    menu.append(el('div', { class: 'menu__row' }, [main, ...buttons]));
  }
  document.body.append(menu);

  // Position under the anchor, then pull back inside the viewport. On a
  // phone the menu can be wider than the space to the right of a button,
  // so the clamp matters more than the alignment.
  const a = anchor.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  const pad = 8;
  let left = a.left;
  let top = a.bottom + 4;
  if (left + m.width > window.innerWidth - pad) {
    left = Math.max(pad, window.innerWidth - pad - m.width);
  }
  if (top + m.height > window.innerHeight - pad) {
    // Flip above the anchor when there is no room below.
    top = Math.max(pad, a.top - m.height - 4);
  }
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;

  openMenuEl = menu;
  // Defer so the click that opened the menu doesn't immediately close it.
  setTimeout(() => {
    document.addEventListener('pointerdown', onOutsidePointer, true);
  }, 0);
}

function onOutsidePointer(e) {
  if (!openMenuEl || openMenuEl.contains(e.target)) return;
  // The toast's Undo works on the open list, so it leaves it up.
  if (e.target.closest?.('.toast')) return;
  closeMenu();
}

export function closeMenu() {
  if (!openMenuEl) return;
  document.removeEventListener('pointerdown', onOutsidePointer, true);
  openMenuEl.remove();
  openMenuEl = null;
}

export function isMenuOpen() {
  return openMenuEl !== null;
}

// =====================================================================
// modal dialogs
// =====================================================================
/**
 * A dialog whose answer comes back as a promise. `ask` puts it up, `settle`
 * closes it with an answer; Esc (any native cancel) answers `declined`.
 */
function modal(dialog, declined) {
  let resolve = null;
  const settle = (answer) => {
    if (!dialog.open) return;
    dialog.close();
    resolve(answer);
  };
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    settle(declined);
  });
  const ask = () => {
    dialog.showModal();
    return new Promise((r) => {
      resolve = r;
    });
  };
  return { ask, settle };
}

// ----- confirm ------------------------------------------------------------
const confirmModal = modal($('#confirmDialog'), false);
const confirmTitle = $('#confirmTitle');
const confirmBody = $('#confirmBody');
const confirmOk = $('#confirmOk');

$('#confirmCancel').addEventListener('click', () => confirmModal.settle(false));
confirmOk.addEventListener('click', () => confirmModal.settle(true));

/** Ask for confirmation; resolves true only on the affirmative button. */
export function confirmAction({ title, body, okLabel }) {
  confirmTitle.textContent = title;
  confirmBody.textContent = body;
  confirmOk.textContent = okLabel;
  return confirmModal.ask();
}

// ----- name a log ---------------------------------------------------------
const nameDlg = $('#nameDialog');
const nameModal = modal(nameDlg, null);
const nameTitle = $('#nameTitle');
const nameField = $('#nameField');
const nameError = $('#nameError');
let nameValidate = null;

/** Show why the name was refused, or clear it with null. */
function setNameError(message) {
  nameError.textContent = message || '';
  nameError.classList.toggle('hidden', !message);
}

nameField.addEventListener('input', () => setNameError(null));

$('#nameCancel').addEventListener('click', () => nameModal.settle(null));
nameDlg.querySelector('form').addEventListener('submit', (e) => {
  e.preventDefault();
  const value = nameField.value.trim();
  if (!value) return; // a blank name is simply not a submit
  const error = nameValidate?.(value);
  if (error) {
    setNameError(error);
    nameField.focus();
    nameField.select();
    return;
  }
  nameModal.settle(value);
});

/**
 * Prompt for a log name; resolves the trimmed name, or null if cancelled.
 * `validate` may return a message, which keeps the dialog open and shows it.
 */
export function promptName({ title, value = '', validate = null }) {
  nameValidate = validate;
  setNameError(null);
  nameTitle.textContent = title;
  nameField.value = value;
  const answer = nameModal.ask();
  // Select the existing name so a rename can be overtyped straight away.
  nameField.focus();
  nameField.select();
  return answer;
}

/** True while any modal dialog is on screen. */
export function anyDialogOpen() {
  return document.querySelector('dialog[open]') !== null;
}
