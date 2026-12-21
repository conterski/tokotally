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
  isMenuOpen,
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
    onUndo,
    onBackToSale,
    onEditStarted,
  }) {
    this.ledger = ledger;
    this.logs = logs;
    this.sale = sale;
    this.settings = settings;
    this.refs = refs;
    this.onToast = onToast;
    this.onUndo = onUndo;
    // Returns the user to entering sales (the first Qty) after clearing
    // from the Sale panel, where they were mid-entry.
    this.onBackToSale = onBackToSale;
    // On a phone the sale panel is behind its own tab.
    this.onEditStarted = onEditStarted;
    this.prevCount = 0;
    this.cancelDrag = null; // set while a sale is being dragged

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
    refs.newLogBtn.addEventListener('click', () => this.newLog());
    refs.copyBtn.addEventListener('click', () => this.copyAmounts());
    refs.printBtn.addEventListener('click', () => this.printTape());
    refs.clearLogBtn.addEventListener('click', () => this.clearLog());
    refs.saleClearLogBtn.addEventListener('click', () => this.clearLog());

    refs.undoBtn.addEventListener('click', () => this.onUndo());
    ledger.history.on('changed', () => this.renderUndo());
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

  /**
   * The Undo button stays after the toast has gone, so the last few
   * actions can still be taken back.
   */
  renderUndo() {
    const { history } = this.ledger;
    const { undoBar, undoBtn, logScroll } = this.refs;
    const atEnd =
      logScroll.scrollHeight - logScroll.scrollTop - logScroll.clientHeight < 2;
    undoBar.classList.toggle('hidden', !history.count);
    undoBtn.textContent = `Undo (${history.count})`;
    undoBtn.title = `Undo ${history.label}  (Ctrl+Z)`;
    // The button takes height off the list: stay on the newest sale.
    if (atEnd) this.scrollToEnd(false);
  }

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
    // These rows are about to be replaced, and any drag of one with them.
    this.cancelDrag?.();
    const frag = document.createDocumentFragment();
    ledger.rows.forEach((row, index) => frag.append(this.buildRow(row, index)));
    refs.logRows.replaceChildren(frag);

    // Keep the latest sale in view: jump to the bottom when rows are
    // added (a new sale) or when the whole list was replaced (a log
    // switch). A deletion leaves the scroll position alone.
    const grew = ledger.rows.length > this.prevCount;
    this.prevCount = ledger.rows.length;
    if (detail.reset || grew) this.scrollToEnd(!detail.reset);
  }

  buildRow(record, index) {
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

    const editing = this.sale.editingId === record.id;
    const rowClass = editing ? 'log-row log-row--editing' : 'log-row';

    return el('div', { class: rowClass, 'data-row': index }, [
      el(
        'div',
        {
          // The handle for dragging the sale to another place.
          class: 'log-row__meta log-row__drag',
          title: 'Drag to move',
          onpointerdown: (event) => this.startDrag(event, index),
        },
        [
          el('span', { class: 'log-row__seq', text: `No. ${record.seqNo}` }),
          el('span', {
            class: 'log-row__items',
            text: plural(record.itemCount, 'item'),
          }),
        ]
      ),
      el('span', {
        class: 'log-row__total',
        text: this.settings.money(record.total),
      }),
      el('div', { class: 'log-row__when' }, [
        el('span', {
          class: 'log-row__date',
          text: formatDateDisplay(record.saleDate),
        }),
        el('span', {
          class: 'log-row__time',
          text: formatTime(record.createdAt),
        }),
      ]),
      actions,
    ]);
  }

  /**
   * Drag a sale by its No.: the row follows the pointer, the others make
   * room, and letting go moves it there.
   */
  startDrag(event, index) {
    if (event.button !== 0 || this.ledger.count < 2) return;
    const handle = event.currentTarget;
    const scroll = this.refs.logScroll;
    const rows = [...this.refs.logRows.children];
    const row = rows[index];
    const height = row.offsetHeight;
    // In scrolled-content terms, so scrolling mid-drag counts as travel.
    const startY = event.clientY + scroll.scrollTop;
    let pointerY = event.clientY;
    let to = index;
    let dragging = false;
    let frame = 0;

    const follow = () => {
      const travel = pointerY + scroll.scrollTop - startY;
      if (!dragging && Math.abs(travel) < 5) return; // still just a tap
      dragging = true;
      this.refs.logRows.classList.add('log-list--sorting');
      row.classList.add('log-row--dragged');
      const shift = Math.max(
        -index * height,
        Math.min((rows.length - 1 - index) * height, travel)
      );
      to = index + Math.round(shift / height);
      rows.forEach((other, i) => {
        let y = 0;
        if (i === index) y = shift;
        else if (i > index && i <= to) y = -height;
        else if (i < index && i >= to) y = height;
        other.style.transform = y ? `translateY(${y}px)` : '';
      });
    };

    // Holding near the top or bottom edge scrolls a long log.
    const edgeScroll = () => {
      const box = scroll.getBoundingClientRect();
      const step =
        pointerY < box.top + 36 ? -6 : pointerY > box.bottom - 36 ? 6 : 0;
      if (step && dragging) {
        scroll.scrollTop += step;
        follow();
      }
      frame = requestAnimationFrame(edgeScroll);
    };

    const end = (drop) => {
      this.cancelDrag = null;
      cancelAnimationFrame(frame);
      handle.onpointermove = null;
      handle.onpointerup = null;
      handle.onpointercancel = null;
      this.refs.logRows.classList.remove('log-list--sorting');
      if (drop && dragging && to !== index) {
        this.moveSale(index, to); // redraws the list
        return;
      }
      row.classList.remove('log-row--dragged');
      for (const other of rows) other.style.transform = '';
    };

    this.cancelDrag?.();
    this.cancelDrag = () => end(false);
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    handle.onpointermove = (e) => {
      pointerY = e.clientY;
      follow();
    };
    handle.onpointerup = () => end(true);
    handle.onpointercancel = () => end(false);
    frame = requestAnimationFrame(edgeScroll);
  }

  /** A drag renumbers at once, so say what happened and offer the way back. */
  moveSale(from, to) {
    const { ledger } = this;
    // The list is reordered at once; only the write is still to come.
    ledger.moveSale(from, to);
    this.onToast(`Sale moved to No. ${ledger.rows[to].seqNo}`, this.onUndo);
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
    let ok = true;
    try {
      // Missing altogether outside a secure context, which throws too.
      await navigator.clipboard.writeText(text);
    } catch {
      ok = legacyCopy(text);
    }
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

  /** Delete (a sale or a log) and Clear all offer Undo and no confirm box. */
  toastUndo(message, wasEditing) {
    // If that took the sale being edited with it, say so here: this toast
    // replaces the one the sale pane just put up.
    const cancelled = wasEditing && !this.sale.editing;
    this.onToast(
      cancelled ? `${message} — edit cancelled` : message,
      this.onUndo
    );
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
            // The list stays up: another log is picked only by
            // tapping it.
            keepOpen: true,
            onSelect: () => this.deleteLog(log),
          },
        ],
      })),
      { separator: true },
      { label: 'New log…', onSelect: () => this.newLog() },
    ]);
  }

  /**
   * A new log comes named "Log N", selected: Enter keeps it, typing
   * replaces it.
   */
  async newLog() {
    // Asked for within the tap itself, so iOS raises its keyboard.
    const name = await promptName({
      title: 'New log',
      value: this.logs.defaultName(),
      validate: (v) => this.nameError(v),
    });
    if (name) await this.logs.createLog(name);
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
    const name = await this.logs.deleteLog(log.id);
    // Redraw the list, unless it was dismissed in the meantime.
    if (isMenuOpen()) this.openLogMenu();
    // Name it, since nothing asked first.
    if (name) this.toastUndo(`Deleted "${name}"`, wasEditing);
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
    // Refused outright: the same outcome as returning false.
  }
  ta.remove();
  return ok;
}
