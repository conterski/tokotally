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
    return () => this._handlers.get(event).delete(fn);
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
    this.discountEnabled = (values.discount_enabled ?? '0') === '1';
    // Lock Qty to 1: the Qty cells are disabled and entry goes price to
    // price. A line that already has another quantity keeps it.
    this.qtyLocked = (values.qty_locked ?? '0') === '1';
    // Charge PPN on the sale being composed. Off by default, for the same
    // reason. Only the *setting* is a switch: what each sale was actually
    // charged is stored with it as a rate (see core.js).
    this.ppnEnabled = (values.ppn_enabled ?? '0') === '1';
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
    this._adopt(await this._db.allSettings());
    this.emit('changed');
  }

  async _write(key, value) {
    await this._db.setSetting(key, value);
    this.emit('changed');
  }

  setDecimals(v) {
    const next = clampDecimals(v, this.decimals);
    if (next === this.decimals) return;
    this.decimals = next;
    this._write('decimals', String(next));
  }

  setCurrency(v) {
    const next = String(v).trim() || 'Rp';
    if (next === this.currency) return;
    this.currency = next;
    this._write('currency', next);
  }

  setAccent(v) {
    const next = validAccent(v, this.accent);
    if (next === this.accent) return;
    this.accent = next;
    this._write('accent', next);
  }

  setDarkMode(v) {
    const next = Boolean(v);
    if (next === this.darkMode) return;
    this.darkMode = next;
    this._write('dark_mode', next ? '1' : '0');
  }

  setDiscountEnabled(v) {
    const next = Boolean(v);
    if (next === this.discountEnabled) return;
    this.discountEnabled = next;
    // Told straight away, not on 'changed': only this step, on to off,
    // strips the discounts already entered.
    if (!next) this.emit('discountsOff');
    this._write('discount_enabled', next ? '1' : '0');
  }

  setQtyLocked(v) {
    const next = Boolean(v);
    if (next === this.qtyLocked) return;
    this.qtyLocked = next;
    this._write('qty_locked', next ? '1' : '0');
  }

  setPpnEnabled(v) {
    const next = Boolean(v);
    if (next === this.ppnEnabled) return;
    this.ppnEnabled = next;
    this._write('ppn_enabled', next ? '1' : '0');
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
    const next = v === 'column' ? 'column' : 'row';
    if (next === this.entryFlow) return;
    this.entryFlow = next;
    this._write('entry_flow', next);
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
    // What the Undo toast would put back: the last deleted log.
    this._removed = null;
  }

  static async create(db, ledger) {
    const store = new LogsStore(db, ledger);
    store.logs = await db.allLogs();
    // Restore the persisted active log, falling back to the first if the
    // stored id is stale (that log was deleted, or the data was imported).
    const stored = await db.getSetting(SELECTED_KEY);
    store.currentLogId = store._coerceCurrent(stored);
    await ledger.setLog(store.currentLogId);
    await db.setSetting(SELECTED_KEY, String(store.currentLogId));
    return store;
  }

  _coerceCurrent(stored) {
    const ids = this.logs.map((l) => l.id);
    const wanted = Number.parseInt(stored, 10);
    return ids.includes(wanted) ? wanted : ids[0];
  }

  get count() {
    return this.logs.length;
  }

  get currentLogName() {
    const log = this.logs.find((l) => l.id === this.currentLogId);
    return log ? log.name : '';
  }

  /**
   * True if a log other than `exceptId` is already called `name`. Capitals
   * don't tell two logs apart in the picker, so they don't here either.
   */
  isNameTaken(name, exceptId = -1) {
    const wanted = String(name).trim().toLowerCase();
    return this.logs.some(
      (l) => l.id !== Number(exceptId) && l.name.trim().toLowerCase() === wanted
    );
  }

  /** The next free "Log N" (counting alone repeats after a delete). */
  _defaultName() {
    let n = this.logs.length + 1;
    while (this.isNameTaken(`Log ${n}`)) n += 1;
    return `Log ${n}`;
  }

  /** Make `logId` the active log — ledger view and save target both. */
  async selectLog(logId) {
    logId = Number(logId);
    if (logId === this.currentLogId) return;
    if (!this.logs.some((l) => l.id === logId)) return;
    this.currentLogId = logId;
    await this._db.setSetting(SELECTED_KEY, String(logId));
    await this._ledger.setLog(logId);
    this.emit('changed');
  }

  /**
   * Create a named log and immediately make it active. A name another log
   * already has is refused (the name dialog says so first).
   */
  async createLog(name) {
    const clean = String(name).trim() || this._defaultName();
    if (this.isNameTaken(clean)) return;
    const record = await this._db.createLog(clean);
    this.logs.push(record);
    this.emit('changed');
    // Force the switch: selectLog short-circuits on an unchanged id.
    this.currentLogId = -1;
    await this.selectLog(record.id);
  }

  async renameLog(logId, name) {
    const clean = String(name).trim();
    const log = this.logs.find((l) => l.id === Number(logId));
    if (!log || !clean || this.isNameTaken(clean, log.id)) return;
    await this._db.renameLog(log.id, clean);
    log.name = clean;
    this.emit('changed');
  }

  /** Delete a log and its contents; always keep at least one alive. */
  async deleteLog(logId) {
    logId = Number(logId);
    const at = this.logs.findIndex((l) => l.id === logId);
    if (at < 0 || this.logs.length <= 1) return;
    // Read it all first, for undoDeleteLog: there is no confirm box.
    const rows = await this._db.allTransactions(logId);
    const sales = await Promise.all(
      rows.map(async (record) => ({
        record,
        items: await this._db.getLineItems(record.id),
      }))
    );
    this._removed = {
      log: this.logs[at],
      sales,
      wasCurrent: logId === this.currentLogId,
    };
    await this._db.deleteLog(logId);
    this.logs.splice(at, 1);
    this.emit('changed');
    if (logId === this.currentLogId) {
      this.currentLogId = -1;
      await this.selectLog(this.logs[0].id);
    }
  }

  /**
   * Put back the log deleteLog removed last, sales and all. If it was the
   * active log it becomes active again.
   */
  async undoDeleteLog() {
    const removed = this._removed;
    this._removed = null;
    if (!removed) return;
    const { log, sales, wasCurrent } = removed;
    await this._db.restoreLog(log, sales);
    // Back to its old place: the picker is in creation (id) order.
    this.logs.push(log);
    this.logs.sort((a, b) => a.id - b.id);
    this.emit('changed');
    if (wasCurrent) await this.selectLog(log.id);
  }

  /** Re-read logs from storage (after a backup restore). */
  async reload() {
    this.logs = await this._db.allLogs();
    const stored = await this._db.getSetting(SELECTED_KEY);
    this.currentLogId = this._coerceCurrent(stored);
    await this._db.setSetting(SELECTED_KEY, String(this.currentLogId));
    await this._ledger.setLog(this.currentLogId);
    this.emit('changed');
  }
}

// =====================================================================
// Ledger
// =====================================================================
export class LedgerStore extends Emitter {
  constructor(db) {
    super();
    this._db = db;
    this.rows = [];
    this.currentLogId = null;
    // What the Undo toast would put back: the sales the last delete or
    // clear removed, each with its list position and line items.
    this._removed = [];
  }

  /** Switch the ledger to show (and write to) `logId`. */
  async setLog(logId) {
    this.currentLogId = Number(logId);
    this._removed = []; // belonged to the log we are leaving
    this.rows = await this._db.allTransactions(this.currentLogId);
    // `reset` tells the view the whole list was replaced, so it should
    // jump to the newest sale rather than hold the old scroll position.
    this.emit('structure', { reset: true });
    this.emit('kpis');
  }

  // The aggregates are derived rather than maintained incrementally: the
  // rows are already in memory, so a reduce cannot drift out of sync with
  // them the way a running counter can.
  get runningTotal() {
    return this.rows.reduce((s, r) => s + Number(r.total), 0);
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
    return this.rows
      .filter((r) => effectiveDate(r) === today)
      .reduce((s, r) => s + Number(r.total), 0);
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
    // A new sale may take a number an undo would bring back (a clear
    // restarts at 1; deleting the newest frees its number), so it
    // retires the undo rather than risk two sales with one No.
    this._removed = [];
    this.emit('structure', { appended: record.id });
    this.emit('kpis');
  }

  /** Empty the active log entirely, stashing its sales for the Undo toast. */
  async clearLog() {
    this._removed = await Promise.all(
      this.rows.map((_, pos) => this._snapshot(pos))
    );
    await this._db.clearTransactions(this.currentLogId);
    this.rows = [];
    this.emit('structure', { reset: true });
    this.emit('kpis');
  }

  /** Everything the sale panel needs to edit the sale at `row`. */
  async editSnapshot(row) {
    if (!(row >= 0 && row < this.rows.length)) return null;
    const rec = this.rows[row];
    return {
      id: rec.id,
      seqNo: rec.seqNo,
      createdAt: rec.createdAt,
      saleDate: rec.saleDate || '',
      ppnRate: rec.ppnRate || 0,
      items: await this._db.getLineItems(rec.id),
    };
  }

  /**
   * Current list position of a transaction (or -1), so an in-panel edit
   * can re-resolve its target at save time even if the list shifted.
   */
  rowForTxnId(txnId) {
    return this.rows.findIndex((r) => r.id === Number(txnId));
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
   * The PPN comes from the rate stored *with this sale*, not from the
   * current setting: a sale keeps the tax it was charged, so turning PPN
   * off later cannot quietly take 11% off an old total.
   */
  async updateSaleLines(row, seqNo, createdAt, saleDateText, items) {
    if (!(row >= 0 && row < this.rows.length)) return;
    const saleDate = parseUserDate(saleDateText);
    if (saleDate === null) return;
    const clean = items
      .filter((it) => Number(it.qty || 0) || Number(it.price || 0))
      .map((it) =>
        keepQtyText(
          {
            qty: Number(it.qty),
            price: Number(it.price),
            discount: String(it.discount || ''),
          },
          it.qtyText
        )
      );
    const record = this.rows[row];
    const total = saleTotal(clean, record.ppnRate || 0);
    if (total === 0) return;
    await this._db.updateSale(
      record.id,
      { total, seqNo, createdAt, saleDate },
      clean
    );
    Object.assign(record, {
      seqNo: Number(seqNo),
      total,
      createdAt: String(createdAt),
      saleDate,
      itemCount: clean.length,
    });
    this.emit('structure');
    this.emit('kpis');
  }

  /**
   * Move a sale to another place in the list. The log keeps the same set
   * of numbers, dealt out again in the new order, so a gap left by a
   * delete stays a gap. Copy and Print follow the list.
   */
  async moveSale(row, to) {
    const inRange = (i) => i >= 0 && i < this.rows.length;
    if (row === to || !inRange(row) || !inRange(to)) return;
    const numbers = this.rows.map((r) => r.seqNo).sort((a, b) => a - b);
    this.rows.splice(to, 0, ...this.rows.splice(row, 1));
    const changed = [];
    this.rows.forEach((record, i) => {
      if (record.seqNo === numbers[i]) return;
      record.seqNo = numbers[i];
      changed.push([record.id, record.seqNo]);
    });
    // The list first: it was just dropped there, so it mustn't blink back.
    this.emit('structure');
    await this._db.renumberTransactions(changed);
  }

  /** Delete one logged sale, stashing it for the Undo toast. */
  async deleteSale(row) {
    if (!(row >= 0 && row < this.rows.length)) return;
    this._removed = [await this._snapshot(row)];
    await this._db.deleteTransaction(this.rows[row].id);
    this.rows.splice(row, 1);
    this.emit('structure');
    this.emit('kpis');
  }

  /** A sale as Undo needs it back. Read before the delete takes its lines. */
  async _snapshot(pos) {
    const record = this.rows[pos];
    return { record, items: await this._db.getLineItems(record.id) };
  }

  /** Put back what the last delete or clear removed (Undo in the toast). */
  async undoRemove() {
    const removed = this._removed;
    this._removed = [];
    if (!removed.length) return;
    await this._db.restoreTransactions(removed);
    for (const { record } of removed) {
      // By its No., not where it was: sales may have been moved since.
      const pos = this.rows.filter(
        (r) => (r.seqNo - record.seqNo || r.id - record.id) < 0
      ).length;
      this.rows.splice(pos, 0, record);
    }
    this.emit('structure');
    this.emit('kpis');
  }

  /**
   * The logged amounts, one per line — bare numbers in the same
   * oldest-first order as the list, so the text pastes cleanly into a
   * spreadsheet or a message.
   */
  amountsText() {
    // String() already drops a trailing ".0" the way the Python version's
    // int-vs-float branch did, so a whole amount copies as "1600000".
    return this.rows.map((r) => String(Number(r.total))).join('\n');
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
    ledger.on('structure', () => {
      this._dropOrphanedEdit();
      this._followRenumberedEdit();
    });
    // Start with one blank row to type into.
    this.items = [blankRow()];
    // Kept across sales so a batch back-logged for one day is typed once.
    this.saleDate = '';
    this._undoItems = null;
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

  get editingTxnId() {
    return this.editingId === null ? -1 : this.editingId;
  }

  /**
   * The PPN rate this sale is charged at.
   *
   * While editing a logged sale it is that sale's own stored rate, so an
   * old sale keeps its tax (and an old untaxed sale stays untaxed)
   * whatever the toggle says now. While composing it is the setting.
   */
  get ppnRate() {
    return this._editPpnRate !== null ? this._editPpnRate : this._settings.ppnRate;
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

  setQty(row, value, text = '') {
    if (!this.items[row]) return;
    this.items[row].qty = Number(value);
    keepQtyText(this.items[row], text);
    this.emit('values', { row });
  }

  /**
   * Take what was typed in a Qty field, keeping a sum as typed:
   * ".05x.07x4" counts as 0.014 pieces but stays on screen.
   */
  setQtyText(row, text) {
    const typed = String(text).trim();
    this.setQty(row, parseField(typed), isPlainNumber(typed) ? '' : typed);
  }

  setPrice(row, value) {
    if (!this.items[row]) return;
    this.items[row].price = Number(value);
    this.emit('values', { row });
  }

  setDiscount(row, text) {
    if (!this.items[row]) return;
    this.items[row].discount = String(text);
    this.emit('values', { row });
  }

  /**
   * Back to no discount on every line not yet logged: the ones on screen,
   * a new sale parked behind an edit, and a cleared entry that Undo could
   * bring back — a hidden discount would still count. Logged sales in the
   * ledger are untouched.
   */
  clearDiscounts() {
    const lists = [this.items, this._composeStash?.items, this._undoItems];
    let changed = false;
    for (const item of lists.flatMap((list) => list || [])) {
      if (!item.discount) continue;
      item.discount = '';
      changed = true;
    }
    if (changed) this.emit('structure');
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
    const previous = this.items[this.items.length - 1];
    const next = blankRow();
    next.discount = previous.discount || '';
    this.items.push(next);
    this.emit('structure', { appended: this.items.length - 1 });
    return true;
  }

  /** Remove a line item; always keep at least one (blank) row. */
  removeLine(row) {
    if (!(row >= 0 && row < this.items.length)) return;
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
   * items are stashed for restoreEntry (the toast's Undo).
   */
  clearEntry() {
    const hadData = this.items.some((i) => !rowBlank(i));
    if (hadData) this._undoItems = this.items.map((i) => ({ ...i }));
    this._resetItems();
    return hadData;
  }

  restoreEntry() {
    if (!this._undoItems) return;
    // Undo pressed after opening a logged sale: the cleared lines belong
    // to the new sale parked behind the edit, not over the sale on screen.
    if (this._composeStash) {
      this._composeStash.items = this._undoItems;
      this._undoItems = null;
      return;
    }
    this.items = this._undoItems;
    this._undoItems = null;
    this.emit('structure');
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
    // original stash.
    if (this.editingId === null) {
      this._composeStash = {
        items: this.items.map((i) => ({ ...i })),
        date: this.saleDate,
      };
    }
    const lines = snap.items || [];
    this.items = lines.length
      ? lines.map((l) =>
          keepQtyText(
            {
              qty: Number(l.qty),
              price: Number(l.price),
              discount: String(l.discount || ''),
            },
            l.qtyText
          )
        )
      : [blankRow()];
    this.editingId = Number(snap.id);
    this.editSeqNo = Number(snap.seqNo);
    this._editCreatedAt = String(snap.createdAt);
    this._editPpnRate = Number(snap.ppnRate || 0);
    this.saleDate = formatDateDisplay(snap.saleDate || '');
    this.emit('editing');
    this.emit('saleDate');
    this.emit('structure');
  }

  /** Leave edit mode without saving; restore the parked new sale. */
  cancelEdit() {
    if (this.editingId === null) return;
    this._exitEdit(true);
  }

  _followRenumberedEdit() {
    if (this.editingId === null) return;
    const row = this._ledger.rowForTxnId(this.editingId);
    if (row < 0) return;
    // Moving sales renumbers them: keep the edited one's No. current, so
    // the panel names it right and saving doesn't put the old one back.
    const { seqNo } = this._ledger.rows[row];
    if (Number(seqNo) === this.editSeqNo) return;
    this.editSeqNo = Number(seqNo);
    this.emit('editing');
  }

  /**
   * Leave edit mode if the sale being edited is no longer listed. Left in
   * place, Save had nowhere to write and threw the edit away without a word.
   */
  _dropOrphanedEdit() {
    if (this.editingId === null) return;
    if (this._ledger.rowForTxnId(this.editingId) >= 0) return;
    const seq = this.editSeqNo;
    this._exitEdit(true);
    this.emit('editCancelled', seq);
  }

  _exitEdit(restore) {
    if (restore && this._composeStash) {
      this.items = this._composeStash.items;
      this.saleDate = this._composeStash.date;
    } else {
      this.items = [blankRow()];
    }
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
    // Persist the breakdown too (skipping blank rows) so the logged sale
    // can later be reopened and edited line by line.
    const items = this.items
      .filter((i) => !rowBlank(i))
      .map((i) =>
        keepQtyText(
          { qty: i.qty, price: i.price, discount: i.discount || '' },
          i.qtyText
        )
      );

    if (this.editingId !== null) {
      if (total === 0) return; // nothing to save; stay in edit mode
      const row = this._ledger.rowForTxnId(this.editingId);
      if (row < 0) {
        // The transaction vanished (deleted elsewhere): leave edit mode
        // rather than write to a stale row.
        this._exitEdit(true);
        return;
      }
      const seq = this.editSeqNo;
      await this._ledger.updateSaleLines(
        row,
        seq,
        this._editCreatedAt,
        this.saleDate,
        items
      );
      this._exitEdit(true);
      this.emit('editSaved', seq);
      return;
    }

    if (total === 0) return;
    await this._ledger.logSale(total, items, saleDate, this.ppnRate);
    this._resetItems();
    this.emit('completed');
  }
}

/** A pristine, untouched line item. */
function blankRow() {
  return { qty: DEFAULT_QTY, price: 0, discount: '' };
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
