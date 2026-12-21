/**
 * The ledger pane — the web port of qml/LedgerPane.qml.
 *
 * Log picker, two chrome-less KPIs, the oldest-first list with the latest
 * sale at the bottom, and a pinned running total. Per-row Edit loads the
 * sale into the left panel (there is no in-ledger editor); Delete is
 * reversible from the toast.
 */

import { formatDateDisplay, formatTime } from '../core.js';
import {
  el,
  icon,
  openMenu,
  plural,
  promptName,
} from './common.js';
import { tweenNumber } from './tween.js';

// Cetak, the shop's printing app, published beside this one. It owns the
// Bluetooth printer and the calculator-tape format; this app only hands
// it the amounts, as the desktop build hands them to printapp.
const TAPE_PRINTER_URL = '../cetak/';

export class LedgerPane {
  constructor({
    ledger,
    logs,
    sale,
    settings,
    refs,
    onToast,
    onBackToSale,
    onEditStarted,
  }) {
    this.ledger = ledger;
    this.logs = logs;
    this.sale = sale;
    this.settings = settings;
    this.refs = refs;
    this.onToast = onToast;
    // Returns the user to entering sales (the first Qty) after clearing
    // from the Sale panel, where they were mid-entry.
    this.onBackToSale = onBackToSale;
    // On a phone the sale panel is behind its own tab.
    this.onEditStarted = onEditStarted;
    this.prevCount = 0;

    this.todayTween = tweenNumber((v) => {
      this.refs.kpiToday.textContent = this.settings.money(v);
    });
    this.runningTween = tweenNumber((v) => {
      this.refs.runningTotal.textContent = this.settings.money(v);
    });
  }

  init() {
    const { refs, ledger, logs } = this;

    refs.logPicker.addEventListener('click', () => this.openLogMenu());
    refs.copyBtn.addEventListener('click', () => this.copyAmounts());
    refs.printBtn.addEventListener('click', () => this.printTape());
    refs.clearLogBtn.addEventListener('click', () => this.clearLog());
    refs.saleClearLogBtn.addEventListener('click', () => this.clearLog());

    ledger.on('structure', (detail) => this.renderRows(detail));
    ledger.on('kpis', () => this.renderKpis());
    logs.on('changed', () => this.renderHead());
    // The accent tint on the row being edited follows the left panel.
    // No scroll: the row count is unchanged, so renderRows leaves the
    // position alone.
    this.sale.on('editing', () => this.renderRows());

    // Re-check the Today KPI each minute so it rolls over at midnight
    // even when no sale is being logged.
    setInterval(() => ledger.refreshToday(), 60000);

    this.renderHead();
    this.renderRows({ reset: true });
    this.renderKpis({ animate: false });
  }

  // ----- rendering ----------------------------------------------------

  renderHead() {
    this.refs.logName.textContent = this.logs.currentLogName;
  }

  renderKpis({ animate = true } = {}) {
    const { ledger, refs } = this;
    refs.kpiCount.textContent = String(ledger.count);
    refs.tabLedgerCount.textContent = plural(ledger.count, 'sale');
    this.todayTween.set(ledger.todayTotal, { animate });
    this.runningTween.set(ledger.runningTotal, { animate });
    const empty = ledger.count === 0;
    for (const button of [
      refs.copyBtn,
      refs.printBtn,
      refs.clearLogBtn,
      refs.saleClearLogBtn,
    ]) {
      button.disabled = empty;
    }
    refs.logEmpty.classList.toggle('hidden', !empty);
  }

  renderRows(detail = {}) {
    const { ledger, refs } = this;
    const frag = document.createDocumentFragment();
    ledger.rows.forEach((row, index) => frag.append(this.buildRow(row, index)));
    refs.logRows.replaceChildren(frag);

    // Keep the latest sale in view: jump to the bottom when rows are
    // added (a new sale) or when the whole list was replaced (a log
    // switch). A deletion leaves the scroll position alone.
    const grew = ledger.rows.length > this.prevCount;
    this.prevCount = ledger.rows.length;
    if (detail.reset || grew) this.scrollToEnd(!detail.reset);
    this.renderKpis();
  }

  buildRow(record, index) {
    const beingEdited =
      this.sale.editing && this.sale.editingTxnId === record.id;

    const action = (name, verb, onClick, extra = '') =>
      el(
        'button',
        {
          class: `log-row__action${extra}`,
          type: 'button',
          'aria-label': `${verb} sale No. ${record.seqNo}`,
          title: verb,
          onclick: onClick,
        },
        icon(name, 'menu__icon')
      );
    const actions = el('div', { class: 'log-row__actions' }, [
      // Load this sale into the left input panel for editing.
      action('i-pencil', 'Edit', () => this.editSale(index)),
      action(
        'i-trash',
        'Delete',
        () => this.deleteSale(index),
        ' log-row__action--danger'
      ),
    ]);

    const classes = ['log-row'];
    if (beingEdited) classes.push('log-row--editing');

    return el('div', { class: classes.join(' '), 'data-row': index }, [
      el('div', { class: 'log-row__meta' }, [
        el('span', { class: 'log-row__seq', text: `No. ${record.seqNo}` }),
        el('span', {
          class: 'log-row__items',
          text: plural(record.itemCount, 'item'),
        }),
      ]),
      el('span', {
        class: 'log-row__total',
        text: this.settings.money(record.total),
      }),
      el('div', { class: 'log-row__when' }, [
        el('span', {
          class: 'log-row__date',
          text: formatDateDisplay(record.saleDate || ''),
        }),
        el('span', {
          class: 'log-row__time',
          text: formatTime(record.createdAt),
        }),
      ]),
      actions,
    ]);
  }

  /** Open a sale for editing and go to the panel it opens in. */
  async editSale(index) {
    await this.sale.beginEdit(index);
    this.onEditStarted();
  }

  /** One tap, no dialog: the Undo toast is the safety net. */
  async deleteSale(index) {
    const wasEditing = this.sale.editing;
    await this.ledger.deleteSale(index);
    this.toastUndo('Sale deleted', wasEditing);
  }

  scrollToEnd(smooth = true) {
    const scroll = this.refs.logScroll;
    scroll.scrollTo({
      top: scroll.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto',
    });
  }

  refresh() {
    this.renderHead();
    this.renderRows();
    this.renderKpis({ animate: false });
  }

  // ----- actions ------------------------------------------------------

  /**
   * Copy the logged amounts, one per line.
   *
   * navigator.clipboard needs a secure context, which a plain-http LAN
   * address is not — so fall back to the old execCommand path rather
   * than silently doing nothing on a phone.
   */
  async copyAmounts() {
    const text = this.ledger.amountsText();
    const copied = plural(this.ledger.count, 'amount');
    let ok = false;
    try {
      if (navigator.clipboard?.writeText && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) ok = legacyCopy(text);
    this.onToast(
      ok ? `Copied ${copied}` : 'Could not copy — select and copy manually'
    );
  }

  /**
   * Open Cetak with the logged amounts as a calculator tape, ready to print.
   *
   * Two decimals, not amountsText(): Cetak reads "912.673" as Indonesian
   * thousands (912,673), and a discount chain can leave exactly that shape
   * (1000 x 0.97^3). Two decimals can never be mistaken, and Cetak prints
   * no more than two anyway. Same tab: the ledger lives in IndexedDB, so
   * Back returns to it untouched.
   */
  printTape() {
    const url = new URL(TAPE_PRINTER_URL, location.href);
    url.searchParams.set(
      'tape',
      this.ledger.rows.map((row) => row.total.toFixed(2)).join('\n')
    );
    location.assign(url);
  }

  /**
   * Empty the log at once. Undo in the toast is the safety net rather than
   * a dialog, as for Delete and Clear Entry: one tap stays one tap, and a
   * slip is still reversible for a few seconds. Then straight back to the
   * first Qty, ready for the next sale (a no-op while the sale pane is
   * hidden behind the phone's Ledger tab).
   */
  async clearLog() {
    const wasEditing = this.sale.editing;
    await this.ledger.clearLog();
    this.toastUndo('Log cleared', wasEditing);
    this.onBackToSale();
  }

  /**
   * Delete (a sale or a log) and Clear all offer Undo and no confirm box.
   * `undo` defaults to whatever the ledger removed last.
   */
  toastUndo(message, wasEditing, undo = () => this.ledger.undoRemove()) {
    // If that took the sale being edited with it, say so here: this toast
    // replaces the one the sale pane just put up.
    const cancelled = wasEditing && !this.sale.editing;
    this.onToast(cancelled ? `${message} — edit cancelled` : message, undo);
  }

  openLogMenu() {
    const { logs } = this;
    openMenu(this.refs.logPicker, [
      ...logs.logs.map((log) => ({
        label: `${log.id === logs.currentLogId ? '✓  ' : '     '}${log.name}`,
        current: log.id === logs.currentLogId,
        onSelect: () => logs.selectLog(log.id),
        // These act on their own row's log, active or not.
        actions: [
          {
            icon: 'i-pencil',
            label: `Rename ${log.name}`,
            onSelect: () => this.renameLog(log),
          },
          {
            icon: 'i-trash',
            label: `Delete ${log.name}`,
            danger: true,
            // Always keep at least one log alive.
            disabled: logs.count <= 1,
            onSelect: () => this.deleteLog(log),
          },
        ],
      })),
      { separator: true },
      {
        label: 'New log…',
        onSelect: async () => {
          const name = await promptName({
            title: 'New log',
            validate: (v) => this.nameError(v),
          });
          if (name) await logs.createLog(name);
        },
      },
    ]);
  }

  async renameLog(log) {
    const name = await promptName({
      title: 'Rename log',
      value: log.name,
      validate: (v) => this.nameError(v, log.id),
    });
    if (name) await this.logs.renameLog(log.id, name);
  }

  /** Why the name dialog should refuse `name`, or null if it's free. */
  nameError(name, exceptId) {
    return this.logs.isNameTaken(name, exceptId)
      ? `A log named "${name}" already exists.`
      : null;
  }

  async deleteLog(log) {
    const wasEditing = this.sale.editing;
    // Name it, since nothing asked first; a long one is cut short.
    const shown =
      log.name.length > 24 ? `${log.name.slice(0, 23)}…` : log.name;
    await this.logs.deleteLog(log.id);
    this.toastUndo(`Deleted "${shown}"`, wasEditing, () =>
      this.logs.undoDeleteLog()
    );
  }
}

/** Clipboard fallback for non-secure contexts (a plain-http LAN host). */
function legacyCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}
