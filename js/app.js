/**
 * Application entry point — the web port of qml/Main.qml.
 *
 * Wires the IndexedDB layer to the stores, hands them to the two panes,
 * and owns everything that is global: the theme, the responsive scale,
 * the keyboard shortcuts, the phone tab switcher, and the viewport
 * bookkeeping iOS needs when the soft keyboard opens.
 */

import { Database } from './db.js';
import { LedgerStore, LogsStore, SaleStore, SettingsStore } from './store.js';
import {
  $,
  anyDialogOpen,
  closeMenu,
  dismissToast,
  el,
  isMenuOpen,
  showToast,
} from './ui/common.js';
import { LedgerPane } from './ui/ledgerpane.js';
import { Numpad } from './ui/numpad.js';
import { COL, SalePane } from './ui/salepane.js';
import { SettingsDrawer } from './ui/settings.js';

const root = document.documentElement;

// Every element the UI touches, resolved once.
const refs = {
  app: $('#app'),
  // sale pane
  saleTitle: $('#saleTitle'),
  saleSubtitle: $('#saleSubtitle'),
  dateField: $('#dateField'),
  settingsBtn: $('#settingsBtn'),
  discBtn: $('#discBtn'),
  ppnBtn: $('#ppnBtn'),
  qtyLockBtn: $('#qtyLockBtn'),
  itemsScroll: $('#itemsScroll'),
  itemRows: $('#itemRows'),
  grandTotal: $('#grandTotal'),
  subtotalValue: $('#subtotalValue'),
  ppnLabel: $('#ppnLabel'),
  ppnValue: $('#ppnValue'),
  clearBtn: $('#clearBtn'),
  clearBtnLabel: $('#clearBtnLabel'),
  completeBtn: $('#completeBtn'),
  completeBtnLabel: $('#completeBtnLabel'),
  // ledger pane
  logPicker: $('#logPicker'),
  newLogBtn: $('#newLogBtn'),
  logName: $('#logName'),
  copyBtn: $('#copyBtn'),
  clearLogBtn: $('#clearLogBtn'),
  printBtn: $('#printBtn'),
  saleClearLogBtn: $('#saleClearLogBtn'),
  kpiCount: $('#kpiCount'),
  kpiToday: $('#kpiToday'),
  logScroll: $('#logScroll'),
  logRows: $('#logRows'),
  undoBar: $('#undoBar'),
  undoBtn: $('#undoBtn'),
  logEmpty: $('#logEmpty'),
  runningTotal: $('#runningTotal'),
  numpad: $('#numpad'),
  numpadToggle: $('#numpadToggle'),
  // tabs
  tabSale: $('#tabSale'),
  tabLedger: $('#tabLedger'),
  tabSaleTotal: $('#tabSaleTotal'),
  tabLedgerCount: $('#tabLedgerCount'),
  // settings
  settingsDialog: $('#settingsDialog'),
  themeDark: $('#themeDark'),
  themeLight: $('#themeLight'),
  discOn: $('#discOn'),
  discOff: $('#discOff'),
  flowRow: $('#flowRow'),
  flowColumn: $('#flowColumn'),
  flowNote: $('#flowNote'),
  swatches: $('#swatches'),
  decMinus: $('#decMinus'),
  decPlus: $('#decPlus'),
  decValue: $('#decValue'),
  currencyField: $('#currencyField'),
  moneyPreview: $('#moneyPreview'),
  exportBtn: $('#exportBtn'),
  importBtn: $('#importBtn'),
  importFile: $('#importFile'),
  settingsClose: $('#settingsClose'),
  // help
  helpDialog: $('#helpDialog'),
  helpClose: $('#helpClose'),
  keysList: $('#keysList'),
};

/** The cheatsheet, whose Enter rows depend on the chosen entry flow. */
function shortcutRows(entryFlow) {
  const enter =
    entryFlow === 'column'
      ? [
          ['Enter', 'Walk down the column you are in'],
          ['Enter on empty Qty', 'Jump across to the Price column'],
          ['Enter on empty Price', 'Complete the sale'],
          ['Shift+Enter', 'Back up the same column'],
        ]
      : [
          ['Enter', "Next field; on the last line's empty Price, complete the sale"],
          ['Enter on Price', 'On line 1 with discounts on, go to its Discount'],
          ['Shift+Enter', 'Jump back to the previous field'],
        ];
  return [
    ...enter,
    ['Ctrl+Enter', 'Complete the sale from anywhere'],
    ['Qty heading', 'Lock Qty to 1, so entry goes price to price'],
    ['+  −  *  /', 'Calculate in any number field: 1500*2+250'],
    ['.05x.07x4', 'A sum in Qty stays as typed'],
    ['↑  ↓', 'Move between line rows'],
    ['←  →', 'Move between Qty and Price at a field edge'],
    ['Tab', 'Next field'],
    ['Esc', 'Clear the entry (with undo) · close a dialog'],
    ['Ctrl+Z', 'Undo the last 5 deletes, moves and clears'],
    ['?  /  F1', 'Show or hide this help'],
  ];
}

async function main() {
  const db = await Database.open();
  const settings = await SettingsStore.load(db);
  const ledger = new LedgerStore(db);
  const logs = await LogsStore.create(db, ledger);
  const sale = new SaleStore(ledger, settings);

  // Touch devices get the in-app number pad instead of the OS keyboard.
  const touch = isTouch();

  // Take back the newest step in the history: from the toast, the ledger's
  // button or Ctrl+Z. Each press goes one step further.
  const undoLast = async () => {
    const message = await ledger.history.undo();
    if (!message) return;
    if (isMenuOpen()) ledgerPane.openLogMenu(); // redraw the open list
    showToast(message, ledger.history.count ? undoLast : null, 'Undo more');
  };

  const salePane = new SalePane({
    sale,
    settings,
    refs,
    useNumpad: touch,
    onOpenSettings: () => drawer.open(),
    onToast: showToast,
    onUndo: undoLast,
    // Keeps the pad on the field this pane just moved to — notably the
    // first Qty after a sale is completed.
    onFieldFocused: (field) => numpad.attach(field),
  });
  const ledgerPane = new LedgerPane({
    ledger,
    logs,
    sale,
    settings,
    refs,
    onToast: showToast,
    onUndo: undoLast,
    onBackToSale: () => salePane.focusEntryQty(),
    onEditStarted: () => {
      showView('sale');
      // After the switch: a field in a hidden pane can't be focused.
      salePane.focusEntryQty();
    },
  });
  const drawer = new SettingsDrawer({
    settings,
    db,
    refs,
    onToast: showToast,
    onChanged: () => {
      applyTheme(settings);
      salePane.refresh();
      ledgerPane.refresh();
      // The cheatsheet's Enter rows describe the chosen flow.
      buildHelp(settings.entryFlow);
    },
    // A restore replaces every store's contents, so re-hydrate from disk
    // rather than trying to patch the in-memory state.
    onRestored: async () => {
      // A restored sale can carry the id of the one being edited, and
      // saving would then overwrite that other sale.
      sale.cancelEdit();
      await settings.reload();
      await logs.reload();
      ledger.history.clear(); // its steps were about the old data
    },
  });

  const numpad = new Numpad({
    container: refs.numpad,
    app: refs.app,
    toggle: refs.numpadToggle,
    enabled: touch,
    onLayoutChange: () => salePane.scrollFocusedIntoView(),
  });

  salePane.init();
  ledgerPane.init();
  drawer.init();
  numpad.init();

  refs.helpClose.addEventListener('click', () => refs.helpDialog.close());
  buildHelp(settings.entryFlow);
  wireTabs(ledgerPane);
  wireShortcuts({ sale, salePane, drawer });
  wireUndoKey(undoLast);
  wireEntryFocus(salePane);
  applyTheme(settings);
  applyScale();
  syncViewportHeight();

  window.addEventListener('resize', () => {
    applyScale();
    syncViewportHeight();
  });
  window.visualViewport?.addEventListener('resize', syncViewportHeight);
  window.visualViewport?.addEventListener('scroll', syncViewportHeight);
  // iOS still reports the pre-rotation size for a moment after the event
  // fires, so measure once more when it has settled.
  window.addEventListener('orientationchange', () => {
    syncViewportHeight();
    setTimeout(syncViewportHeight, 300);
  });

  // Start where the desktop app starts: in the first Qty field. Skipped
  // on touch so a phone doesn't raise the number pad the moment it
  // loads — the same `touch` the pad itself is keyed off, so the two
  // cannot disagree.
  if (!touch) salePane.focusCell(0, COL.QTY);

  registerServiceWorker();
}

/** Theme, accent and the browser chrome colour. */
function applyTheme(settings) {
  root.dataset.theme = settings.darkMode ? 'dark' : 'light';
  root.style.setProperty('--accent', settings.accent);
  refs.app.dataset.discounts = settings.discountEnabled ? 'on' : 'off';
  // data-ppn is the sale pane's to set: it follows the sale's own rate,
  // not the setting (see SalePane.renderTotals).
  const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
  $('#themeColor')?.setAttribute('content', bg || '#0e1116');
}

/**
 * Proportion the UI to the window, exactly as Main.qml binds
 * Theme.uiScale: the smaller of the width/height ratios against the
 * 1100x720 design reference, clamped so type stays legible when small
 * and doesn't get cartoonish when maximised.
 *
 * Phones opt out — they get the touch-sized layout instead, with its own
 * fixed minimums for tap targets. Their overall size comes from the
 * viewport tag in index.html (PHONE_SCALE), not from here.
 */
function applyScale() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const scale =
    w < 900
      ? 1
      : Math.max(0.75, Math.min(1.5, Math.min(w / 1100, h / 720)));
  root.style.setProperty('--scale', String(scale));
}

/**
 * Keep the app exactly as tall as the *visual* viewport.
 *
 * When iOS opens the soft keyboard the layout viewport does not shrink,
 * so a 100dvh app would put the Grand Total and Complete Sale button
 * behind the keyboard. visualViewport.height is the part actually on
 * screen, so binding to it keeps the bottom bar reachable while typing.
 */
function syncViewportHeight() {
  const vv = window.visualViewport;
  const h = vv ? vv.height : window.innerHeight;
  root.style.setProperty('--app-h', `${Math.round(h)}px`);
  // iOS scrolls the page itself to reveal a focused field; with a fixed
  // app shell that only shifts the whole UI, so undo it.
  if (vv && vv.offsetTop === 0 && window.scrollY !== 0) window.scrollTo(0, 0);
}

function buildHelp(entryFlow) {
  const frag = document.createDocumentFragment();
  for (const [key, desc] of shortcutRows(entryFlow)) {
    frag.append(
      el('div', { class: 'keys__row' }, [
        el('span', { class: 'keys__key', text: key }),
        el('span', { class: 'keys__desc', text: desc }),
      ])
    );
  }
  refs.keysList.replaceChildren(frag);
}

/** Phone-only: which pane is on screen. A wide window shows both. */
function showView(view) {
  refs.app.dataset.view = view;
  refs.tabSale.classList.toggle('tab--on', view === 'sale');
  refs.tabLedger.classList.toggle('tab--on', view === 'ledger');
}

function wireTabs(ledgerPane) {
  for (const tab of [refs.tabSale, refs.tabLedger]) {
    tab.addEventListener('click', () => {
      showView(tab.dataset.view);
      // Open at the newest sale. Only now: a hidden list can't be scrolled.
      if (tab.dataset.view === 'ledger') ledgerPane.scrollToEnd(false);
    });
  }
}

function wireShortcuts({ sale, salePane, drawer }) {
  document.addEventListener('keydown', (e) => {
    // Ctrl/Cmd+Enter completes the sale from anywhere.
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !anyDialogOpen()) {
      e.preventDefault();
      sale.completeSale();
      return;
    }

    if (e.key === 'Escape') {
      // A dialog closes on Esc by itself; stay out of its way so Esc
      // doesn't also clear the entry.
      if (anyDialogOpen()) return;
      if (isMenuOpen()) {
        closeMenu();
        salePane.focusEntryQty(); // as if a menu item had been pressed
        return;
      }
      e.preventDefault();
      dismissToast();
      salePane.clearEntryWithUndo();
      return;
    }

    if (e.key === 'F1' || e.key === '?') {
      const shown = refs.helpDialog.open;
      // '?' must stay typable in the free-text fields (a log name, the
      // currency symbol); the numeric line fields reject it anyway.
      if (e.key === '?' && !shown && (anyDialogOpen() || inFreeTextField())) {
        return;
      }
      e.preventDefault();
      if (shown) refs.helpDialog.close();
      else refs.helpDialog.showModal();
    }
  });
}

/**
 * Ctrl+Z (⌘Z) takes back the last action. A field with typing of its own
 * keeps the key, to undo that first.
 */
function wireUndoKey(undoLast) {
  const typed = new WeakSet();
  document.addEventListener('focusin', (e) => typed.delete(e.target));
  document.addEventListener('input', (e) => typed.add(e.target));
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
    if (e.key.toLowerCase() !== 'z' || anyDialogOpen()) return;
    if (typed.has(document.activeElement)) return;
    e.preventDefault();
    undoLast();
  });
}

/**
 * Keyboard-first: after any button press, and whenever a dialog closes,
 * focus goes back to the Qty of the line being entered, so the next
 * number can be typed straight away.
 *
 * Deferred one tick so the button's own handler (and any menu or dialog
 * it opens) has run first; an open menu or dialog keeps its focus, and so
 * does a text field the press left focused. The number pad's keys and its
 * show/hide toggle are left alone — they work on the focused field, and
 * reopening the pad the moment it is hidden would defeat the toggle.
 */
function wireEntryFocus(salePane) {
  const reclaim = () =>
    setTimeout(() => {
      if (anyDialogOpen() || isMenuOpen()) return;
      const active = document.activeElement;
      if (active && active.matches('input, textarea, select')) return;
      salePane.focusEntryQty();
    }, 0);

  document.addEventListener('click', (e) => {
    const button = e.target.closest?.('button');
    if (!button) return;
    if (refs.numpad.contains(button) || button === refs.numpadToggle) return;
    reclaim();
  });
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('close', reclaim);
  }
}

function inFreeTextField() {
  const active = document.activeElement;
  if (!active || active.tagName !== 'INPUT') return false;
  return !active.closest('.item-row');
}

function isTouch() {
  return window.matchMedia('(pointer: coarse)').matches;
}

function registerServiceWorker() {
  // Service workers need a secure context, so this quietly does nothing
  // over a plain-http LAN address. The app still works; it just isn't
  // cached for offline use there.
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.register('sw.js').catch(() => {
    /* offline caching is a bonus, never a requirement */
  });
}

main().catch((err) => {
  console.error(err);
  // Built as nodes rather than markup: the message is whatever the
  // failure happened to carry, and it is not this page's job to run it.
  const panel = el('div', { style: 'padding:24px;font:16px system-ui' }, [
    el('h1', { text: 'TokoTally could not start' }),
    el('p', { text: String(err) }),
    el('p', {
      text:
        'If you opened this file directly, serve it over http instead — ' +
        'browsers block local storage on file:// pages.',
    }),
  ]);
  document.body.replaceChildren(panel);
});
