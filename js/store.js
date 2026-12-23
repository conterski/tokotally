/**
 * View-model layer — the web counterpart of backend/*_viewmodel.py and
 * backend/settings.py.
 *
 * Same split as the desktop app: SettingsStore holds persisted
 * preferences, LogsStore owns the named logs and the active selection,
 * LedgerStore owns the logged sales plus the KPI aggregates, and
 * SaleStore owns the in-progress sale. Stores never touch the DOM; they
 * emit events the UI subscribes to.
 *
 * Two event kinds matter for rendering:
 *   'structure' — the row list changed shape, so rebuild it
 *   'values'    — only numbers moved, so patch text and leave inputs
 *                 (and the caret) alone
 * Re-rendering inputs on every keystroke would fight the user, which is
 * the same reason the QML delegate patches roles instead of resetting.
 */

import {
  DEFAULT_QTY,
  PPN_RATE,
  effectiveDate,
  formatDateDisplay,
  formatMoney,
  formatNumber,
  lineTotal,
  nowStamp,
  parseUserDate,
  ppnAmount,
  ppnLabel,
  saleTotal,
  subtotal,
  todayIso,
  keepQtyText,
  parseField,
  isPlainNumber,
} from './core.js';

/** Minimal synchronous event emitter. */
class Emitter {
  constructor() {
    this._handlers = new Map();
  }

  on(event, fn) {
    if (!this._handlers.has(event)) this._handlers.set(event, new Set());
    this._handlers.get(event).add(fn);
  }

  emit(event, detail) {
    const set = this._handlers.get(event);
    if (set) for (const fn of [...set]) fn(detail);
  }
}

// =====================================================================
// Settings
// =====================================================================

// Decimal places the UI offers; also the bounds anything read back from
// storage is held to. Mirrors MIN/MAX_DECIMALS in backend/settings.py.
const MIN_DECIMALS = 0;
const MAX_DECIMALS = 6;
const DEFAULT_ACCENT = '#2dd4bf'; // calm teal

// #rgb, #rrggbb or #aarrggbb — the colour shapes both builds accept.
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/**
 * Coerce anything to a usable decimal count.
 *
 * A stored preference can arrive from an imported backup, so it is not
 * trusted to be a number. Intl.NumberFormat throws a RangeError on NaN
 * or an out-of-range digit count, which would break every money readout
 * on the page — and since the value is persisted, it would stay broken
 * across reloads with no way back through the UI.
 */
function clampDecimals(value, fallback = 3) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_DECIMALS, Math.min(MAX_DECIMALS, n));
}

/** A hex colour the --accent variable can resolve, or the default. */
function validAccent(value, fallback = DEFAULT_ACCENT) {
  const text = String(value ?? '').trim();
  return HEX_COLOR.test(text) ? text : fallback;
}

export class SettingsStore extends Emitter {
  constructor(db, values) {
    super();
    this._db = db;
    this._adopt(values);
  }

  /**
   * Take every preference from a raw settings map, defaults applied.
   *
   * Both construction and reload() go through here, so a preference
   * added above cannot be forgotten by one of the two paths.
   */
  _adopt(values) {
    // Defaults match the desktop brief: 3 decimals, Rupiah, calm teal,
    // dark first, per-line discounts off until opted into. Each value is
    // coerced rather than taken as read — see clampDecimals.
    this.decimals = clampDecimals(values.decimals);
    this.currency = String(values.currency || 'Rp');
    this.accent = validAccent(values.accent);
    this.darkMode = (values.dark_mode ?? '1') === '1';
    this.discountEnabled = values.discount_enabled === '1';
    // Lock Qty to 1: the Qty cells are disabled and entry goes price to
    // price. A line that already has another quantity keeps it.
    this.qtyLocked = values.qty_locked === '1';
    // Charge PPN on the sale being composed. Off by default, for the same
    // reason. Only the *setting* is a switch: what each sale was actually
    // charged is stored with it as a rate (see core.js).
    this.ppnEnabled = values.ppn_enabled === '1';
    // How Enter walks the grid. 'row' is the desktop app's zig-zag —
    // Qty, Price, down to the next line. 'column' fills the whole Qty
    // column first, then the whole Price column.
    this.entryFlow = values.entry_flow === 'column' ? 'column' : 'row';
  }

  static async load(db) {
    return new SettingsStore(db, await db.allSettings());
  }

  /** Re-read every preference from storage (after a backup restore). */
  async reload() {
    const discounted = this.discountEnabled;
    this._adopt(await this._db.allSettings());
    // Restored with discounts off: strip them from the entry, as the
    // toggle does, or they would still count while hidden.
    if (discounted && !this.discountEnabled) this.emit('discountsOff');
    this.emit('changed');
  }

  /**
   * Take a new value for one preference, persist it and say so. False when
   * it is the value already held.
   */
  _set(prop, key, value) {
    if (value === this[prop]) return false;
    this[prop] = value;
    this._db
      .setSetting(key, typeof value === 'boolean' ? Number(value) : value)
      .then(() => this.emit('changed'));
    return true;
  }

  setDecimals(v) {
    this._set('decimals', 'decimals', clampDecimals(v, this.decimals));
  }

  setCurrency(v) {
    this._set('currency', 'currency', String(v).trim() || 'Rp');
  }

  setAccent(v) {
    this._set('accent', 'accent', validAccent(v, this.accent));
  }

  setDarkMode(v) {
    this._set('darkMode', 'dark_mode', Boolean(v));
  }

  setDiscountEnabled(v) {
    const changed = this._set('discountEnabled', 'discount_enabled', Boolean(v));
    // Told straight away, not on 'changed': only this step, on to off,
    // strips the discounts already entered.
    if (changed && !this.discountEnabled) this.emit('discountsOff');
  }

  setQtyLocked(v) {
    this._set('qtyLocked', 'qty_locked', Boolean(v));
  }

  setPpnEnabled(v) {
    this._set('ppnEnabled', 'ppn_enabled', Boolean(v));
  }

  /**
   * The rate a sale composed right now would be charged at: the constant
   * when the toggle is on, 0 when off.
   */
  get ppnRate() {
    return this.ppnEnabled ? PPN_RATE : 0;
  }

  /** "PPN 11%" — derived from the rate, so the constant relabels the UI. */
  get ppnLabel() {
    return ppnLabel();
  }

  setEntryFlow(v) {
    this._set('entryFlow', 'entry_flow', v === 'column' ? 'column' : 'row');
  }

  /** Format helpers bound to the current preferences. */
  money(v) {
    return formatMoney(v, this.decimals, this.currency);
  }

  number(v) {
    return formatNumber(v, this.decimals);
  }
}

// =====================================================================
// Logs
// =====================================================================
const SELECTED_KEY = 'selected_log_id';

export class LogsStore extends Emitter {
  constructor(db, ledger) {
    super();
    this._db = db;
    this._ledger = ledger;
    this.logs = [];
    this.currentLogId = -1;
  }

  static async create(db, ledger) {
    const store = new LogsStore(db, ledger);
    await store.reload();
    return store;
  }

  /**
   * Read the logs from storage (at start-up, or after a backup restore) and
   * show the remembered one.
   */
  async reload() {
    this.logs = await this._db.allLogs();
    // Falls back to the first if the stored id is stale (that log was
    // deleted, or the data was imported).
    const wanted = Number.parseInt(await this._db.getSetting(SELECTED_KEY), 10);
    this.currentLogId = this.logs.some((l) => l.id === wanted)
      ? wanted
      : this.logs[0].id;
    await this._db.setSetting(SELECTED_KEY, this.currentLogId);
    await this._ledger.setLog(this.currentLogId);
    this.emit('changed');
  }

  get count() {
    return this.logs.length;
  }

  get currentLogName() {
    return this.logs.find((l) => l.id === this.currentLogId)?.name ?? '';
  }

  /**
   * True if a log other than `exceptId` is already called `name`. Capitals
   * don't tell two logs apart in the picker, so they don't here either.
   */
  isNameTaken(name, exceptId) {
    const wanted = String(name).trim().toLowerCase();
    return this.logs.some(
      (l) => l.id !== exceptId && l.name.trim().toLowerCase() === wanted
    );
  }

  /** The next free "Log N" (counting alone repeats after a delete). */
  defaultName() {
    let n = this.logs.length + 1;
    while (this.isNameTaken(`Log ${n}`)) n += 1;
    return `Log ${n}`;
  }

  /** Make `logId` the active log — ledger view and save target both. */
  async selectLog(logId) {
    if (logId === this.currentLogId) return;
    if (!this.logs.some((l) => l.id === logId)) return;
    this.currentLogId = logId;
    await this._db.setSetting(SELECTED_KEY, logId);
    await this._ledger.setLog(logId);
    this.emit('changed');
  }

  /**
   * Create a named log and immediately make it active. A name another log
   * already has is refused (the name dialog says so first).
   */
  async createLog(name) {
    const clean = String(name).trim() || this.defaultName();
    if (this.isNameTaken(clean)) return;
    const record = await this._db.createLog(clean);
    this.logs.push(record);
    await this.selectLog(record.id);
  }

  async renameLog(logId, name) {
    const clean = String(name).trim();
    const log = this.logs.find((l) => l.id === logId);
    if (!log || !clean || this.isNameTaken(clean, log.id)) return;
    await this._db.renameLog(log.id, clean);
    log.name = clean;
    this.emit('changed');
  }

  /**
   * Delete a log and its contents; always keep at least one alive. Resolves
   * to its name, cut to fit a notice, or '' when nothing was deleted.
   */
  async deleteLog(logId) {
    const log = this.logs.find((l) => l.id === logId);
    if (!log || this.logs.length <= 1) return '';
    // Read it all first, for Undo: there is no confirm box.
    const sales = await this._db.withLines(
      await this._db.allTransactions(logId)
    );
    const wasCurrent = logId === this.currentLogId;
    await this._db.deleteLog(logId);
    this.logs = this.logs.filter((l) => l !== log);
    if (logId === this.currentLogId) await this.selectLog(this.logs[0].id);
    else this.emit('changed');
    // Where the view fell back to, if it had to.
    const fallback = wasCurrent ? this.currentLogId : null;
    const name = shortName(log.name);
    this._ledger.history.push(`delete log “${name}”`, () =>
      this._restoreLog(log, sales, fallback)
    );
    return name;
  }

  /**
   * Put back a deleted log, sales and all. If it was the one on screen it
   * comes back there, unless another has been picked in the meantime.
   */
  async _restoreLog(log, sales, fallback) {
    let name = log.name;
    for (let n = 2; this.isNameTaken(name); n += 1) {
      name = `${log.name} (${n})`; // taken by a newer log
    }
    const restored = { ...log, name };
    await this._db.restoreLog(restored, sales);
    // Back to its old place: the picker is in creation (id) order.
    this.logs.push(restored);
    this.logs.sort((a, b) => a.id - b.id);
    this.emit('changed');
    if (fallback === this.currentLogId) await this.selectLog(restored.id);
    return `Log “${shortName(name)}” restored`;
  }
}

// =====================================================================
// Undo
// =====================================================================
/** A log name cut to fit a notice. */
export function shortName(name) {
  return name.length > 24 ? `${name.slice(0, 23)}…` : name;
}

/**
 * The undoable actions, newest last, shared by the three stores below.
 *
 * Undo only works backwards, newest first, so each step can count on the
 * data being as that action left it (sales logged since are the one
 * exception, see LedgerStore._restoreSales). Held in memory only: closing
 * the app forgets it.
 */
export class UndoHistory extends Emitter {
  static LIMIT = 5;

  constructor() {
    super();
    this._steps = [];
    this._queue = Promise.resolve();
  }

  get count() {
    return this._steps.length;
  }

  /** What the next undo would take back. */
  get label() {
    return this._steps.at(-1)?.label ?? '';
  }

  /** Remember an action. `revert` takes it back and says what it did. */
  push(label, revert) {
    this._steps.push({ label, revert });
    this._steps.splice(0, this._steps.length - UndoHistory.LIMIT);
    this.emit('changed');
  }

  /** Forget everything: the data was replaced from under the steps. */
  clear() {
    this._steps = [];
    this.emit('changed');
  }

  /** Take back the newest action; resolves to '' when there is none. */
  undo() {
    const step = this._steps.pop();
    if (!step) return Promise.resolve('');
    this.emit('changed');
    // Two quick presses take turns rather than writing over each other.
    const done = this._queue.then(step.revert);
    this._queue = done.catch(() => {});
    return done;
  }
}

// =====================================================================
// Ledger
// =====================================================================
/** What these sales come to. */
const sumTotals = (rows) => rows.reduce((sum, r) => sum + r.total, 0);

/** Give `rows`, in their order, `numbers`; returns the [id, No.] that changed. */
function deal(rows, numbers) {
  const changed = [];
  rows.forEach((record, i) => {
    if (record.seqNo === numbers[i]) return;
    record.seqNo = numbers[i];
    changed.push([record.id, record.seqNo]);
  });
  return changed;
}

export class LedgerStore extends Emitter {
  constructor(db) {
    super();
    this._db = db;
    this.rows = [];
    this.currentLogId = null;
    // What Undo can take back, here and in the other stores.
    this.history = new UndoHistory();
  }

  /** Switch the ledger to show (and write to) `logId`. */
  async setLog(logId) {
    this.currentLogId = logId;
    this.rows = await this._db.allTransactions(logId);
    // `reset` tells the view the whole list was replaced, so it should
    // jump to the newest sale rather than hold the old scroll position.
    this._announce({ reset: true });
  }

  /** The rows changed: the list and the figures over it need redrawing. */
  _announce(detail) {
    this.emit('structure', detail);
    this.emit('kpis');
  }

  // The aggregates are derived rather than maintained incrementally: the
  // rows are already in memory, so a reduce cannot drift out of sync with
  // them the way a running counter can.
  get runningTotal() {
    return sumTotals(this.rows);
  }

  get count() {
    return this.rows.length;
  }

  /**
   * Sum of sales whose effective date is today. Re-derived on demand so
   * a minute timer can roll it over at midnight with no new sale.
   */
  get todayTotal() {
    const today = todayIso();
    return sumTotals(this.rows.filter((r) => effectiveDate(r) === today));
  }

  refreshToday() {
    this.emit('kpis');
  }

  /**
   * Persist a completed sale (with its line items) and update the KPIs.
   *
   * `total` already includes PPN at `ppnRate`, which is stored with the
   * sale so a later edit re-derives the same tax.
   */
  async logSale(total, items, saleDate, ppnRate = 0) {
    const record = await this._db.insertTransaction(
      this.currentLogId,
      total,
      items,
      saleDate,
      nowStamp(),
      ppnRate
    );
    this.rows.push(record); // newest at the bottom
    this._announce();
  }

  /** Empty the active log entirely, stashing its sales for Undo. */
  async clearLog() {
    if (!this.rows.length) return;
    const logId = this.currentLogId;
    await this._remove(
      this.rows,
      () => this._db.clearTransactions(logId),
      'clear log',
      'Cleared sales restored'
    );
  }

  /** Delete one logged sale, stashing it for Undo. */
  async deleteSale(row) {
    const record = this.rows[row];
    if (!record) return;
    await this._remove(
      [record],
      () => this._db.deleteTransaction(record.id),
      `delete sale No. ${record.seqNo}`,
      `Sale No. ${record.seqNo} restored`
    );
  }

  /**
   * Take `records` off the active log, through `erase`, stashing them for
   * Undo. The history lists this as `label`; undoing it reports `restored`.
   */
  async _remove(records, erase, label, restored) {
    const logId = this.currentLogId;
    const gone = new Set(records);
    // Marks the sales logged so far: any logged later get a higher id.
    const newest = this.rows.reduce((max, r) => Math.max(max, r.id), 0);
    // Read before the delete takes their lines.
    const removed = await this._db.withLines([...gone]);
    await erase();
    if (logId === this.currentLogId) {
      // A second press can land while the first is still writing; that one
      // has then taken these off the list and remembered them already.
      if (!this.rows.some((r) => gone.has(r))) return;
      this.rows = this.rows.filter((r) => !gone.has(r));
      this._announce();
    }
    this.history.push(
      label,
      async () => restored + (await this._restoreSales(logId, removed, newest))
    );
  }

  /** Everything the sale panel needs to edit the sale at `row`, or null. */
  async editSnapshot(row) {
    const record = this.rows[row];
    return record
      ? { ...record, items: await this._db.getLineItems(record.id) }
      : null;
  }

  /**
   * Current list position of a transaction (or -1), so an in-panel edit
   * can re-resolve its target at save time even if the list shifted.
   */
  rowForTxnId(txnId) {
    return this.rows.findIndex((r) => r.id === txnId);
  }

  /**
   * Edit a logged sale: line items plus No. and the optional date.
   *
   * The total is *derived* from the lines through the same saleTotal()
   * a live sale uses, so it always agrees with the breakdown. A zero
   * total is rejected (delete is how you remove a sale; a negative one —
   * a refund — is fine), as
   * is an unparseable date.
   *
   * The PPN comes from `ppnRate`, the rate the sale panel shows for this
   * sale, never from the current setting: a sale keeps the tax it was
   * charged, so turning PPN off later cannot quietly take 11% off an old
   * total. Only editing the sale itself changes its rate.
   */
  async updateSaleLines(row, seqNo, createdAt, saleDateText, items, ppnRate) {
    const record = this.rows[row];
    const saleDate = parseUserDate(saleDateText);
    if (!record || saleDate === null) return;
    const total = saleTotal(items, ppnRate);
    if (total === 0) return;
    const changes = { total, seqNo, createdAt, saleDate, ppnRate };
    await this._db.updateSale(record.id, changes, items);
    Object.assign(record, changes, { itemCount: items.length });
    this._announce();
  }

  /**
   * Move a sale to another place in the list. The log keeps the same set
   * of numbers, dealt out again in the new order, so a gap left by a
   * delete stays a gap. Copy and Print follow the list.
   */
  async moveSale(row, to) {
    const written = this._move(row, to);
    if (!written) return;
    const logId = this.currentLogId;
    const { id } = this.rows[to];
    // Before the write is awaited: the Undo toast is up straight away.
    this.history.push('move sale', () => this._moveBack(logId, id, row));
    await written;
  }

  /** Reorder and renumber; returns the pending write, or null if no move. */
  _move(row, to) {
    if (row === to || !this.rows[row] || !this.rows[to]) return null;
    const numbers = this.rows.map((r) => r.seqNo).sort((a, b) => a - b);
    this.rows.splice(to, 0, ...this.rows.splice(row, 1));
    const changed = deal(this.rows, numbers);
    // The list first: it was just dropped there, so it mustn't blink back.
    this.emit('structure');
    return this._db.renumberTransactions(changed);
  }

  /** Undo a move, whether or not its log is the one on screen. */
  async _moveBack(logId, txnId, to) {
    if (logId === this.currentLogId) {
      await this._move(this.rowForTxnId(txnId), to);
      return 'Sale moved back';
    }
    const rows = await this._db.allTransactions(logId);
    const at = rows.findIndex((r) => r.id === txnId);
    if (at >= 0) {
      const numbers = rows.map((r) => r.seqNo); // already in order
      rows.splice(to, 0, ...rows.splice(at, 1));
      await this._db.renumberTransactions(deal(rows, numbers));
    }
    return `Sale moved back in “${await this._logName(logId)}”`;
  }

  /**
   * Put removed sales back under their old Nos.
   *
   * A sale logged since may hold one of those numbers (a clear restarts at
   * 1; deleting the newest frees its number) or a lower one. It and those
   * after it move past the highest, so no two sales share a No. and the
   * newer ones stay below. Resolves to anything worth adding to the notice.
   */
  async _restoreSales(logId, removed, newest) {
    const present = await this._db.allTransactions(logId);
    const taken = new Set(removed.map(({ record }) => record.seqNo));
    const highest = Math.max(...taken);
    const first = present.findIndex(
      (r) => taken.has(r.seqNo) || (r.id > newest && r.seqNo < highest)
    );
    let moved = [];
    if (first >= 0) {
      const top = Math.max(highest, present.at(-1).seqNo);
      moved = present.slice(first).map((r, i) => [r.id, top + i + 1]);
    }
    await this._db.restoreTransactions(removed, moved);
    let where = '';
    if (logId === this.currentLogId) {
      this._showRestored(removed, new Map(moved));
    } else {
      where = ` to “${await this._logName(logId)}”`;
    }
    return where + (moved.length ? ' — newer sales renumbered' : '');
  }

  _showRestored(removed, renumbered) {
    for (const record of this.rows) {
      record.seqNo = renumbered.get(record.id) ?? record.seqNo;
    }
    // Into No. order, which the list is always in, rather than back where
    // they were: sales may have been moved since.
    this.rows = [...this.rows, ...removed.map((sale) => sale.record)].sort(
      (a, b) => a.seqNo - b.seqNo || a.id - b.id
    );
    this._announce();
  }

  async _logName(logId) {
    const log = (await this._db.allLogs()).find((l) => l.id === logId);
    return shortName(log?.name ?? '');
  }

  /**
   * The logged amounts, one per line — bare numbers in the same
   * oldest-first order as the list, so the text pastes cleanly into a
   * spreadsheet or a message.
   */
  amountsText() {
    // join() already drops a trailing ".0" the way the Python version's
    // int-vs-float branch did, so a whole amount copies as "1600000".
    return this.rows.map((r) => r.total).join('\n');
  }
}

// =====================================================================
// Active sale
// =====================================================================
export class SaleStore extends Emitter {
  constructor(ledger, settings) {
    super();
    this._ledger = ledger;
    this._settings = settings; // read for the live PPN rate
    settings.on('discountsOff', () => this.clearDiscounts());
    // Switching or deleting a log, Clear Log and deleting a sale can all
    // take the sale being edited off the ledger.
    ledger.on('structure', () => this._followLedger());
    // Start with one blank row to type into.
    this.items = [blankRow()];
    // Kept across sales so a batch back-logged for one day is typed once.
    this.saleDate = '';
    // The lines each recent clearEntry discarded, which Undo may yet bring
    // back (kept here too so clearDiscounts can reach them).
    this._cleared = [];
    // "Edit a logged sale in this panel" state; null id == composing new.
    this.editingId = null;
    this.editSeqNo = 0;
    this._editCreatedAt = '';
    // PPN rate of the sale being edited. null while composing, when the
    // live setting applies instead (see the ppnRate getter).
    this._editPpnRate = null;
    this._composeStash = null;
  }

  get editing() {
    return this.editingId !== null;
  }

  /**
   * The PPN rate this sale is charged at.
   *
   * While editing a logged sale it is that sale's own rate, so an old sale
   * keeps its tax (and an old untaxed sale stays untaxed) whatever the
   * setting says now; only the PPN button, pressed on that sale, changes
   * it. While composing it is the setting.
   */
  get ppnRate() {
    return this._editPpnRate !== null ? this._editPpnRate : this._settings.ppnRate;
  }

  /**
   * The PPN button: tax or untax the sale on screen. A sale being edited
   * changes its own rate (saved with the edit); a new sale flips the
   * setting, which the next one starts from too.
   */
  togglePpn() {
    if (!this.editing) {
      this._settings.setPpnEnabled(!this._settings.ppnEnabled);
      return;
    }
    this._editPpnRate = this._editPpnRate ? 0 : PPN_RATE;
    this.emit('editing'); // the button
    this.emit('values'); // the breakdown and the total
  }

  /** The lines before tax — the top row of the bottom-bar breakdown. */
  get subtotal() {
    return subtotal(this.items);
  }

  /** The tax itself, for the breakdown's middle row. */
  get ppnAmount() {
    return ppnAmount(this.subtotal, this.ppnRate);
  }

  /** What the sale is worth: its lines plus PPN. */
  get grandTotal() {
    return saleTotal(this.items, this.ppnRate);
  }

  get saleDateValid() {
    return parseUserDate(this.saleDate) !== null;
  }

  setSaleDate(text) {
    if (text === this.saleDate) return;
    this.saleDate = String(text);
    this.emit('saleDate');
  }

  lineTotalAt(row) {
    const item = this.items[row];
    return item ? lineTotal(item) : 0;
  }

  /** Change one line, if it is there, and say that its figures moved. */
  _edit(row, change) {
    const item = this.items[row];
    if (!item) return;
    change(item);
    this.emit('values');
  }

  /**
   * Take what was typed in a Qty field, keeping a sum as typed:
   * ".05x.07x4" counts as 0.014 pieces but stays on screen.
   */
  setQtyText(row, text) {
    const typed = String(text).trim();
    this._edit(row, (item) => {
      item.qty = parseField(typed);
      keepQtyText(item, isPlainNumber(typed) ? '' : typed);
    });
  }

  setPrice(row, price) {
    this._edit(row, (item) => {
      item.price = price;
    });
  }

  setDiscount(row, discount) {
    this._edit(row, (item) => {
      item.discount = discount;
    });
  }

  /**
   * Back to no discount on every line not yet logged: the ones on screen,
   * a new sale parked behind an edit, and a cleared entry that Undo could
   * bring back — a hidden discount would still count. Logged sales in the
   * ledger are untouched.
   */
  clearDiscounts() {
    const parked = this._composeStash?.items ?? [];
    const discounted = [this.items, parked, ...this._cleared]
      .flat()
      .filter((item) => item.discount);
    for (const item of discounted) item.discount = '';
    if (discounted.length) this.emit('structure');
  }

  /**
   * Give an emptied Qty its default back on lines with no price yet, so a
   * line can't be stuck at nothing while the Qty cells are locked. No
   * total changes: an unpriced line is worth nothing either way. Silent,
   * for the caller to run just before it draws the rows.
   */
  defaultBlankQty() {
    for (const item of this.items) {
      if (rowBlank(item) && !item.qty) {
        item.qty = DEFAULT_QTY;
        keepQtyText(item, '');
      }
    }
  }

  /**
   * Append a fresh trailing row once the last row has data.
   *
   * Called the moment Enter is pressed on a price, so a new empty line
   * appears only on that explicit step — never while still typing. The
   * appended row inherits the completed row's discount chain, so a batch
   * sharing one discount only needs it typed once.
   */
  ensureTrailingBlank(row) {
    const last = this.items.length - 1;
    if (row !== last || rowBlank(this.items[last])) return false;
    return this._appendBlank();
  }

  /**
   * Append a blank row when `row` is the last one, whatever it holds.
   *
   * Column-first entry walks down the Qty column before any price
   * exists, so it cannot use ensureTrailingBlank's "only once the line
   * carries a price" rule — every row would still look blank.
   */
  appendRowAfter(row) {
    if (row !== this.items.length - 1) return false;
    return this._appendBlank();
  }

  _appendBlank() {
    this.items.push(blankRow(this.items.at(-1).discount));
    this.emit('structure');
    return true;
  }

  /** Remove a line item; always keep at least one (blank) row. */
  removeLine(row) {
    if (!this.items[row]) return;
    this.items.splice(row, 1);
    if (this.items.length === 0) this.items.push(blankRow());
    this.emit('structure');
  }

  _resetItems() {
    this.items = [blankRow()];
    this.emit('structure');
  }

  /**
   * Discard the current line items; returns true if any had data, so the
   * caller can skip the toast for an already-empty sale. The discarded
   * items are stashed for Undo.
   */
  clearEntry() {
    const hadData = filled(this.items).length > 0;
    if (hadData) {
      const items = this.items.map((i) => ({ ...i }));
      this._cleared = [...this._cleared, items].slice(-UndoHistory.LIMIT);
      this._ledger.history.push('clear entry', () => this._restoreEntry(items));
    }
    this._resetItems();
    return hadData;
  }

  /**
   * Bring back the lines a clearEntry discarded. Lines typed since then
   * stay, after them. While a logged sale is open they all belong to the
   * new sale parked behind the edit, not over the sale on screen.
   */
  _restoreEntry(items) {
    const stash = this._composeStash;
    const typed = filled(stash ? stash.items : this.items);
    const lines = typed.length
      ? [...filled(items), ...typed, blankRow()]
      : items;
    if (stash) {
      stash.items = lines;
      return 'Entry restored — it returns after this edit';
    }
    this.items = lines;
    this.emit('structure');
    return 'Entry restored';
  }

  /**
   * Load the ledger sale at `row` into this panel for editing.
   *
   * Any in-progress new sale is parked and restored when the edit is
   * saved or cancelled. The sale's No. and creation time are preserved —
   * only line items and the date are editable here.
   */
  async beginEdit(row) {
    const snap = await this._ledger.editSnapshot(row);
    if (!snap) return;
    // Park the compose the first time in; switching targets keeps the
    // original stash. The lines themselves, not copies: a Qty the user
    // committed stays committed.
    if (!this.editing) {
      this._composeStash = { items: this.items, date: this.saleDate };
    }
    this.items = snap.items.length ? snap.items : [blankRow()];
    this.editingId = snap.id;
    this.editSeqNo = snap.seqNo;
    this._editCreatedAt = snap.createdAt;
    this._editPpnRate = snap.ppnRate;
    this.saleDate = formatDateDisplay(snap.saleDate);
    this.emit('editing');
    this.emit('saleDate');
    this.emit('structure');
  }

  /** Leave edit mode, if in it, and bring back the parked new sale. */
  cancelEdit() {
    if (!this.editing) return;
    this.items = this._composeStash.items;
    this.saleDate = this._composeStash.date;
    this._composeStash = null;
    this.editingId = null;
    this.editSeqNo = 0;
    this._editCreatedAt = '';
    this._editPpnRate = null;
    this.emit('editing');
    this.emit('saleDate');
    this.emit('structure');
  }

  /**
   * The ledger changed under an open edit. Moving sales renumbers them, so
   * keep the edited one's No. current: the panel names it right and saving
   * doesn't put the old one back. And if the sale is no longer listed,
   * leave edit mode: Save would have nowhere to write.
   */
  _followLedger() {
    if (!this.editing) return;
    const record = this._ledger.rows[this._ledger.rowForTxnId(this.editingId)];
    if (!record) {
      const seqNo = this.editSeqNo;
      this.cancelEdit();
      this.emit('editCancelled', seqNo);
    } else if (record.seqNo !== this.editSeqNo) {
      this.editSeqNo = record.seqNo;
      this.emit('editing');
    }
  }

  /**
   * Save the current line items.
   *
   * Composing: validate the optional date, require a non-zero total (a
   * negative one is a refund and is logged like any other), hand
   * it to the ledger, reset, and signal so the UI refocuses. The typed
   * date is kept for the next sale (batch entry per day).
   *
   * Editing: same validation, then overwrite that transaction's lines,
   * total and date (its No. and creation time are preserved), leave edit
   * mode restoring the parked sale, and signal.
   *
   * One save at a time: writing is asynchronous, so a second press before
   * it lands would log the sale again, or on saving an edit, throw away
   * the sale parked behind it.
   */
  completeSale() {
    this._saving ||= this._save().finally(() => {
      this._saving = null;
    });
    return this._saving;
  }

  async _save() {
    const saleDate = parseUserDate(this.saleDate);
    if (saleDate === null) {
      this.emit('invalidDate');
      return;
    }
    const total = this.grandTotal;
    // Nothing to log or to save; an edit stays open.
    if (total === 0) return;
    // The lines as they stand now, blank rows skipped: the write is
    // asynchronous, and typing during it must not change what is saved.
    const items = filled(this.items).map((item) => ({ ...item }));

    if (!this.editing) {
      await this._ledger.logSale(total, items, saleDate, this.ppnRate);
      this._resetItems();
      this.emit('completed');
      return;
    }
    const seqNo = this.editSeqNo;
    await this._ledger.updateSaleLines(
      this._ledger.rowForTxnId(this.editingId),
      seqNo,
      this._editCreatedAt,
      this.saleDate,
      items,
      this.ppnRate
    );
    this.cancelEdit(); // it is written, so this only closes the edit
    this.emit('editSaved', seqNo);
  }
}

/** A pristine, untouched line item. */
function blankRow(discount = '') {
  return { qty: DEFAULT_QTY, price: 0, discount };
}

/**
 * True when a row is not yet a real line.
 *
 * A line only becomes real once it has a price — qty alone (which
 * defaults to 1) never makes a loggable line, since the total is
 * qty x price. So the price is the single signal for "this row has
 * data": it decides when a trailing blank is appended and which rows are
 * logged. It also means a qty-only row is the trailing blank, so Enter
 * on its empty Price completes the sale.
 */
function rowBlank(item) {
  return Number(item.price) === 0;
}

/** The real lines among `items`. */
function filled(items) {
  return items.filter((item) => !rowBlank(item));
}
