/**
 * The sale pane — the web port of qml/SalePane.qml + qml/LineItemRow.qml.
 *
 * Keeps the desktop app's keyboard-first entry: Enter walks Qty -> Price
 * -> next line (creating one as it goes), Enter on the last line's empty
 * Price completes the sale, Shift+Enter walks back, and the arrow keys
 * move around the grid. On a phone the same rows reflow to two lines and
 * the remove control is always visible, because there is no hover.
 */

import {
  PRICE_MULTIPLIER,
  evaluate,
  isPlainNumber,
  parseField,
} from '../core.js';
import { el, icon } from './common.js';
import { tweenNumber } from './tween.js';

// Column indices, matching the desktop's requestFocusAt contract.
export const COL = { QTY: 0, PRICE: 1, DISC: 2 };

// The data-area each column's input carries, so a column index and the
// markup it addresses are declared together in one place.
const AREA = { [COL.QTY]: 'qty', [COL.PRICE]: 'price', [COL.DISC]: 'disc' };

// Ported from EditField.qml's validators. QML anchors a
// RegularExpressionValidator implicitly; here the anchors are explicit.
const RE = {
  // Discount: a half-typed "1.2.3" is let through, and skipped by
  // discountFactor.
  chain: /^[0-9.,+\-*/xX×÷\s]*$/,
  // Qty and Price take a sum: digits and any run of operators, with no
  // number carrying two decimal separators.
  sum: /^[0-9]*([.,][0-9]*)?([+\-*/xX×÷\s][0-9]*([.,][0-9]*)?)*$/,
};

const dateFmt = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

export class SalePane {
  constructor({
    sale,
    settings,
    refs,
    onOpenSettings,
    onToast,
    useNumpad,
    onFieldFocused,
  }) {
    this.sale = sale;
    this.settings = settings;
    this.refs = refs;
    this.onOpenSettings = onOpenSettings;
    this.onToast = onToast;
    // On touch the in-app number pad replaces the system keyboard.
    this.useNumpad = Boolean(useNumpad);
    // Told whenever this pane moves focus itself, so the number pad can
    // follow without depending on the browser honouring a programmatic
    // focus (iOS is choosy about those outside a user gesture).
    this.onFieldFocused = onFieldFocused || (() => {});

    // Which rows have had their Qty committed. Keyed by the item object
    // itself, so the flag survives a re-render and disappears with the
    // row — the same lifetime the QML delegate's property had.
    this.confirmed = new WeakSet();

    this.totalTween = tweenNumber((v) => {
      this.refs.grandTotal.textContent = this.settings.money(v);
      this.refs.tabSaleTotal.textContent = this.settings.money(v);
      fitText(this.refs.grandTotal);
    });
    // The breakdown eases with the figure it explains.
    this.subtotalTween = tweenNumber((v) => {
      this.refs.subtotalValue.textContent = this.settings.money(v);
    });
    this.ppnTween = tweenNumber((v) => {
      this.refs.ppnValue.textContent = this.settings.money(v);
    });
  }

  init() {
    const { sale, refs } = this;

    // Refit when the room changes: the window, the phone's tabs, its pad.
    new ResizeObserver(() => fitText(refs.grandTotal)).observe(
      refs.grandTotal.parentElement
    );

    refs.settingsBtn.addEventListener('click', () => this.onOpenSettings());
    refs.discBtn.addEventListener('click', () =>
      this.settings.setDiscountEnabled(!this.settings.discountEnabled)
    );
    refs.ppnBtn.addEventListener('click', () =>
      this.settings.setPpnEnabled(!this.settings.ppnEnabled)
    );
    refs.qtyLockBtn.addEventListener('click', () => {
      this.settings.setQtyLocked(!this.settings.qtyLocked);
      // Redrawn now rather than when the write lands: the focus that
      // follows a button press must find the cells already in their new
      // state, or unlocking would aim at a Qty that is still disabled.
      this.renderStripToggles();
      this.renderRows();
      // Stated here as well as by app.js's button rule, which stands aside
      // when the press leaves a field focused (as a tap on iOS does) —
      // after unlocking, that would strand the cursor on Price.
      this.focusEntryQty();
    });
    refs.clearBtn.addEventListener('click', () => this.clearEntryWithUndo());
    refs.completeBtn.addEventListener('click', () => sale.completeSale());

    refs.dateField.addEventListener('input', () => {
      sale.setSaleDate(refs.dateField.value);
      this.renderDateValidity();
    });

    // A newly appended row is scrolled into view by the focus that
    // immediately follows it (see advance), not from here. Issuing a
    // second smooth scroll would re-aim from a mid-flight position and
    // land short, leaving the row clipped.
    sale.on('structure', () => this.renderRows());
    sale.on('values', () => this.renderTotals());
    sale.on('editing', () => this.renderChrome());
    sale.on('saleDate', () => this.renderSaleDate());

    sale.on('completed', () => {
      this.focusCell(0, COL.QTY);
      this.refs.itemsScroll.scrollTop = 0;
    });
    sale.on('editSaved', (seqNo) => {
      this.onToast(`Sale No. ${seqNo} updated`);
      this.focusCell(0, COL.QTY);
      this.refs.itemsScroll.scrollTop = 0;
    });
    sale.on('editCancelled', (seqNo) => {
      // The sale left the ledger. Clear Log and Delete put their own Undo
      // toast up right after this one, and say it there instead.
      this.onToast(`Edit of sale No. ${seqNo} cancelled`);
    });
    sale.on('invalidDate', () => {
      // Completion was blocked by an unparseable date: send the user to
      // the field rather than fail silently.
      refs.dateField.focus();
      refs.dateField.select();
    });

    // Re-evaluated each minute so the shown date survives midnight.
    setInterval(() => this.renderChrome(), 60000);

    this.renderRows();
    this.renderChrome();
    this.renderSaleDate();
  }

  /** Esc / the bottom-left button: cancel an edit, or clear with undo. */
  clearEntryWithUndo() {
    const { sale } = this;
    if (sale.editing) {
      sale.cancelEdit();
    } else if (sale.clearEntry()) {
      this.onToast('Entry cleared', () => sale.restoreEntry());
    }
    this.focusCell(0, COL.QTY);
  }

  // ----- rendering ----------------------------------------------------

  /** Title, subtitle and the two action-button labels. */
  renderChrome() {
    const { sale, refs } = this;
    refs.saleTitle.textContent = sale.editing ? 'Editing sale' : 'TokoTally';
    refs.saleSubtitle.textContent = sale.editing
      ? `No. ${sale.editSeqNo} — saving overwrites it`
      : dateFmt.format(new Date());
    refs.saleSubtitle.classList.toggle('topstrip__sub--editing', sale.editing);
    refs.clearBtnLabel.textContent = sale.editing ? 'Cancel' : 'Clear Entry';
    refs.completeBtnLabel.textContent = sale.editing
      ? 'Save Changes'
      : 'Complete Sale';
    this.renderStripToggles();
  }

  /**
   * Discount and PPN on the strip, beside settings: they change from one
   * sale to the next, so they are not buried in the dialog. PPN is
   * disabled while editing, where the sale keeps the rate it was logged
   * with whatever this says. Discount never is: turning it off strips
   * the discounts on screen (see SaleStore.clearDiscounts), and an edit
   * only reaches the ledger when saved.
   */
  renderStripToggles() {
    const { refs, settings } = this;
    refs.discBtn.classList.toggle('btn--accent', settings.discountEnabled);
    refs.discBtn.setAttribute('aria-pressed', String(settings.discountEnabled));
    refs.ppnBtn.textContent = settings.ppnLabel;
    refs.ppnBtn.classList.toggle('btn--accent', settings.ppnEnabled);
    refs.ppnBtn.setAttribute('aria-pressed', String(settings.ppnEnabled));
    refs.ppnBtn.disabled = this.sale.editing;
    // The Qty column title. Never disabled: locking changes no total.
    refs.qtyLockBtn.setAttribute('aria-pressed', String(settings.qtyLocked));
  }

  renderSaleDate() {
    const { refs, sale } = this;
    // Never fight the user mid-edit; only re-seed a field they are not in.
    if (document.activeElement !== refs.dateField) {
      refs.dateField.value = sale.saleDate;
    }
    this.renderDateValidity();
  }

  renderDateValidity() {
    this.refs.dateField.classList.toggle(
      'input--invalid',
      !this.sale.saleDateValid
    );
  }

  /**
   * Rebuild the row list. Called only on structural change.
   *
   * Replacing the rows would drop focus on the floor (a settings toggle
   * rebuilds them after an IndexedDB write), so a focused field is put
   * back: the entry line's Qty stays on whatever line is now the entry
   * line, any other field returns to the same cell, clamped to the list.
   */
  renderRows() {
    const { sale, refs } = this;
    const had = this.focusedCell();
    if (this.settings.qtyLocked) sale.defaultBlankQty();
    const frag = document.createDocumentFragment();
    sale.items.forEach((item, index) => frag.append(this.buildRow(item, index)));
    refs.itemRows.replaceChildren(frag);
    this.renderTotals();
    if (had) this.restoreFocus(had);
  }

  /** The (row, area) of the focused line field, or null. */
  focusedCell() {
    const active = document.activeElement;
    const row = active?.closest?.('.item-row');
    if (!row || !this.refs.itemRows.contains(row)) return null;
    const rows = [...this.refs.itemRows.children];
    const index = rows.indexOf(row);
    return {
      index,
      area: active.dataset.area,
      entryQty: active.dataset.area === 'qty' && index === rows.length - 1,
    };
  }

  restoreFocus({ index, area, entryQty }) {
    const last = this.refs.itemRows.children.length - 1;
    const row = entryQty ? last : Math.min(index, last);
    const open = area === 'qty' && this.settings.qtyLocked ? 'price' : area;
    const field = this.refs.itemRows.children[row]?.querySelector(
      `[data-area='${open}']`
    );
    if (!field || field.offsetParent === null) return;
    // No scroll: a caller about to move focus on (Enter appending a line)
    // does its own, and two smooth scrolls in flight land short.
    field.focus({ preventScroll: true });
    field.select();
    this.onFieldFocused(field);
  }

  /**
   * Focus the line being entered — the last one — at its Qty, or at its
   * Price while Qty is locked (focusCell makes that substitution).
   */
  focusEntryQty() {
    this.focusCell(this.refs.itemRows.children.length - 1, COL.QTY);
  }

  buildRow(item, index) {
    const isLast = index === this.sale.items.length - 1;

    const qty = this.buildField({
      area: 'qty',
      placeholder: 'Qty',
      value: item.qtyText || (item.qty !== 0 ? String(item.qty) : ''),
      pattern: RE.sum,
    });
    const price = this.buildField({
      area: 'price',
      placeholder: 'Price/Unit',
      value: item.price !== 0 ? String(item.price) : '',
      pattern: RE.sum,
    });
    const disc = this.buildField({
      area: 'disc',
      placeholder: 'Discount %',
      value: item.discount || '',
      pattern: RE.chain,
    });

    const hint = el('span', { class: 'item-row__hint' });
    const total = el('span', { class: 'item-row__total' });
    const remove = el(
      'button',
      {
        class: 'item-row__remove',
        type: 'button',
        // Out of the tab order so Tab from Price reaches the next line's
        // Qty rather than stopping on a decoration.
        tabindex: '-1',
        'aria-label': `Remove line ${index + 1}`,
        onclick: () => this.sale.removeLine(index),
      },
      icon('i-cross', 'icon--cross')
    );

    const row = el('div', { class: 'item-row', 'data-row': index }, [
      el('span', { class: 'item-row__num', text: String(index + 1) }),
      qty,
      el('span', { class: 'item-row__mult', text: '×' }),
      price,
      hint,
      disc,
      total,
      remove,
    ]);

    // Muted while the Qty is still the untouched default 1; solid once
    // the user commits it or the value is anything else.
    const syncQtyTone = () => {
      const tentative =
        !this.confirmed.has(item) && !item.qtyText && Number(item.qty) === 1;
      qty.classList.toggle('input--tentative', tentative);
    };
    syncQtyTone();

    const syncHint = () => {
      // While editing a price, spell out the x1000 value so "80" is not
      // misread as 80.
      const v = parseField(price.value);
      const show = document.activeElement === price && v !== 0;
      hint.textContent = show
        ? `= ${this.settings.number(v * PRICE_MULTIPLIER)}`
        : '';
    };

    // --- input handling ---------------------------------------------
    qty.addEventListener('input', () => {
      this.confirmed.add(item);
      this.sale.setQtyText(index, qty.value);
      syncQtyTone();
    });

    price.addEventListener('input', () => {
      this.sale.setPrice(index, parseField(price.value));
      syncHint();
    });

    disc.addEventListener('input', () => {
      this.sale.setDiscount(index, disc.value);
    });

    price.addEventListener('focus', syncHint);
    price.addEventListener('blur', syncHint);
    // A sum in Price becomes its answer on the way out of the field (one
    // in Qty stays as typed). Switching to another window blurs it but
    // leaves it focused: that isn't leaving.
    price.addEventListener('blur', () => {
      if (document.activeElement !== price) collapse(price);
    });
    // The number pad moving on (see Numpad.setTarget).
    price.addEventListener('leave', () => collapse(price));

    // Selecting on focus lets a click or Tab overtype the value straight
    // away, matching EditField's selectAll().
    for (const [field, col] of [
      [qty, COL.QTY],
      [price, COL.PRICE],
      [disc, COL.DISC],
    ]) {
      field.addEventListener('focus', () => {
        field.select();
        this.scrollRowIntoView(index);
      });
      field.addEventListener('keydown', (e) =>
        this.onFieldKey(e, { index, col, isLast, item, qty, price, disc })
      );
      keepSelectedOnClick(field);
    }

    row._parts = { item, qty, price, disc, total, hint, syncQtyTone };
    return row;
  }

  buildField({ area, placeholder, value, pattern }) {
    const input = el('input', {
      class: 'input',
      type: 'text',
      // 'none' stops iOS raising its own keyboard so the in-app pad can
      // take its place; the input still focuses and keeps a caret. With
      // a physical keyboard, 'decimal' asks for the numeric layout
      // without rejecting the separators and shorthand these accept.
      inputmode: this.useNumpad ? 'none' : 'decimal',
      autocomplete: 'off',
      autocorrect: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      placeholder,
      'aria-label': placeholder,
      'data-area': area,
    });
    setValue(input, value);
    // Disabled rather than read-only: a locked Qty can't be focused,
    // selected or tabbed to.
    if (area === 'qty') input.disabled = this.settings.qtyLocked;
    // Published so the number pad can reject a key with exactly the rule
    // that governs typing, keeping one definition of what each field takes.
    input._pattern = pattern;
    // QML's validator rejects the keystroke outright; the browser has no
    // equivalent, so an invalid edit is rolled back to the last good text.
    input.addEventListener('input', () => {
      if (pattern.test(input.value)) {
        input.dataset.prev = input.value;
        return;
      }
      const caret = input.selectionStart ?? 0;
      input.value = input.dataset.prev ?? '';
      const at = Math.max(0, caret - 1);
      input.setSelectionRange(at, at);
    });
    return input;
  }

  /** Line totals + the grand total. Never touches the inputs. */
  renderTotals() {
    const rows = [...this.refs.itemRows.children];
    rows.forEach((row, index) => {
      const value = this.sale.lineTotalAt(index);
      row._parts.total.textContent = this.settings.number(value);
      row._parts.total.classList.toggle('item-row__total--zero', value === 0);
      row._parts.syncQtyTone();
    });
    this.totalTween.set(this.sale.grandTotal);

    // Shown for a *taxed sale*, not for the setting: while editing, the
    // rate in force is the one that sale was logged with, so a taxed sale
    // keeps its breakdown after the toggle goes off — and an untaxed one
    // shows none while it is on. Drawing is skipped when hidden, which
    // keeps an untaxed sale's keystroke path as short as it was.
    const taxed = this.sale.ppnRate > 0;
    this.refs.app.dataset.ppn = taxed ? 'on' : 'off';
    if (taxed) {
      this.refs.ppnLabel.textContent = this.settings.ppnLabel;
      this.subtotalTween.set(this.sale.subtotal);
      this.ppnTween.set(this.sale.ppnAmount);
    }
  }

  /** Re-read everything after a settings change (decimals, discounts). */
  refresh() {
    this.renderRows();
    this.renderChrome();
  }

  // ----- keyboard -----------------------------------------------------

  /** Route a keystroke in a line field; each group has its own handler. */
  onFieldKey(e, ctx) {
    if (e.key === 'Enter') this.handleEnter(e, ctx);
    else if (e.key === 'Tab' && !e.shiftKey) this.handleTab(e, ctx);
    else this.handleArrows(e, ctx);
  }

  handleEnter(e, ctx) {
    e.preventDefault();
    // Ctrl+Enter is the window's shortcut (see app.js), which hears this
    // same keystroke. Completing here too would log the sale twice.
    if (e.ctrlKey || e.metaKey) return;
    // Backward through the same chain Enter walks forward, which differs
    // per flow: column entry retreats up its own column.
    if (e.shiftKey) this.enterBackward(ctx);
    else if (this.settings.entryFlow === 'column') this.enterColumnFlow(ctx);
    else this.enterRowFlow(ctx);
  }

  /**
   * Enter in row ("Z") flow: Qty -> Price -> down to the next line, with
   * the last line's empty Price completing the sale. With discounts on,
   * the first line also stops at its Discount (Qty -> Price -> Discount)
   * so the chain is typed once there; every line appended after it
   * inherits it.
   */
  enterRowFlow(ctx) {
    const { index, col, isLast, item, price } = ctx;

    if (col === COL.QTY) {
      this.confirmed.add(item);
      this.focusCell(index, COL.PRICE);
      return;
    }

    if (col === COL.PRICE) {
      // Enter on the blank trailing line completes the sale.
      if (isLast && price.value.length === 0) this.sale.completeSale();
      else if (index === 0 && this.settings.discountEnabled)
        this.focusCell(0, COL.DISC);
      else this.advance(index);
      return;
    }

    // Discount walks down its own column. On the last line there is
    // nothing below it, and in row flow that is where the next line
    // starts — so it takes the same step Enter on a price takes, which
    // appends the line only once this one is real and moves to its Qty.
    // The first line's Discount is on the Enter path, so it carries on to
    // line 2's Qty the same way. Either way Discount never completes the
    // sale: that is only ever the empty trailing Price.
    if (isLast || index === 0) this.advance(index);
    else this.focusCell(index + 1, COL.DISC);
  }

  /** Shift+Enter: one step back along whichever flow is active. */
  enterBackward({ index, col }) {
    if (this.settings.entryFlow === 'column') {
      this.focusCell(index - 1, col);
      return;
    }
    // With Qty locked a line starts at its Price, so that is where the
    // step back to the previous line is taken from.
    const start = this.settings.qtyLocked ? COL.PRICE : COL.QTY;
    // Line 2 retreats to line 1's Discount, the step Enter took.
    if (col === start && index === 1 && this.settings.discountEnabled)
      this.focusCell(0, COL.DISC);
    else if (col === start) this.focusCell(index - 1, COL.PRICE);
    else if (col === COL.PRICE) this.focusCell(index, COL.QTY);
    else this.focusCell(index, COL.PRICE);
  }

  /**
   * Tab switches sides: with discounts on it jumps to this line's
   * Discount, and from Discount back to Qty.
   */
  handleTab(e, { index, col }) {
    const discOn = this.settings.discountEnabled;
    if (col === COL.QTY) {
      e.preventDefault();
      this.focusCell(index, discOn ? COL.DISC : COL.PRICE);
    } else if (col === COL.PRICE && discOn) {
      e.preventDefault();
      this.focusCell(index, COL.DISC);
    } else if (col === COL.DISC) {
      e.preventDefault();
      this.focusCell(index, COL.QTY);
    }
  }

  /** Up/Down move between rows; Left/Right cross fields at a text edge. */
  handleArrows(e, { index, col }) {
    const field = e.currentTarget;

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.focusCell(index - 1, col);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.focusCell(index + 1, col);
      return;
    }

    // Only from the edge of the text, so a caret mid-number still walks
    // through the digits the way it would in any other input. A selection
    // is not an edge, hence the -1.
    const caret = collapsed(field) ? field.selectionStart : -1;
    let step = 0;
    if (e.key === 'ArrowLeft' && caret === 0) step = -1;
    else if (e.key === 'ArrowRight' && caret === field.value.length) step = 1;
    else return;

    e.preventDefault();
    this.focusCell(...this.neighbourCell(index, col, step));
  }

  /**
   * The cell one column left (-1) or right (+1) of (row, col).
   *
   * The columns form a ring — Qty, Price, and Discount when it is on —
   * and stepping off either end lands on the neighbouring row, so the
   * arrows walk the whole grid without any per-column special cases.
   */
  neighbourCell(row, col, step) {
    const ring = [COL.QTY, COL.PRICE, COL.DISC].filter(
      (c) =>
        (c !== COL.QTY || !this.settings.qtyLocked) &&
        (c !== COL.DISC || this.settings.discountEnabled)
    );
    const at = ring.indexOf(col) + step;
    if (at < 0) return [row - 1, ring[ring.length - 1]];
    if (at >= ring.length) return [row + 1, ring[0]];
    return [row, ring[at]];
  }

  /**
   * Enter in column-first ("N") flow.
   *
   * Enter walks straight down whichever column you are in. Leaving a Qty
   * untouched means the quantities are done, so it hops to the top of
   * the Price column; an empty Price on the last row completes the sale.
   * That gives: all quantities, across, all prices.
   */
  enterColumnFlow(ctx) {
    const { index, col, isLast, item, qty, price } = ctx;

    if (col === COL.DISC) {
      // The discount column already walks downward in both flows.
      this.focusCell(index + 1, COL.DISC);
      return;
    }

    if (col === COL.QTY) {
      // "Nothing typed here" is either an untouched default 1 or a
      // field the user cleared — both mean the Qty column is finished.
      const untouched = !this.confirmed.has(item) || qty.value.trim() === '';
      if (untouched) {
        this.focusCell(0, COL.PRICE);
        return;
      }
      this.confirmed.add(item);
      // Append unconditionally: no price exists yet during this pass.
      this.sale.appendRowAfter(index);
      this.focusCell(index + 1, COL.QTY);
      return;
    }

    // Price column.
    if (price.value.length === 0) {
      // Only the trailing row ends the sale; a gap mid-column is just
      // a line the user chose to skip, so step over it.
      if (isLast) this.sale.completeSale();
      else this.focusCell(index + 1, COL.PRICE);
      return;
    }
    this.sale.ensureTrailingBlank(index);
    this.focusCell(index + 1, COL.PRICE);
  }

  /**
   * Enter on a price: create the next line now (not while typing) if this
   * is the last row and it carries a price, then move into it.
   */
  advance(index) {
    this.sale.ensureTrailingBlank(index);
    // ensureTrailingBlank emits synchronously, so the row list has
    // already been rebuilt by the time we get here — no deferral needed.
    this.focusCell(index + 1, COL.QTY);
  }

  /**
   * Focus (row, column). Out-of-range rows simply leave focus put. While
   * Qty is locked, anything bound for a Qty lands on that line's Price —
   * so Enter, completing and clearing need no rules of their own.
   */
  focusCell(row, col) {
    const node = this.refs.itemRows.children[row];
    if (!node) return;
    const open = col === COL.QTY && this.settings.qtyLocked ? COL.PRICE : col;
    const field = node.querySelector(`[data-area='${AREA[open]}']`);
    // A hidden Discount column (the setting is off) is not focusable.
    if (!field || field.offsetParent === null) return;
    // preventScroll matters: left to itself the browser scrolls the
    // focused *input* into view and centres it, which both overshoots and
    // ignores the row's scroll-margin — the row ends up a few pixels
    // clipped and the list jumps. Suppressing it hands the scrolling to
    // scrollRowIntoView, which moves the minimum distance and smoothly.
    field.focus({ preventScroll: true });
    field.select();
    this.onFieldFocused(field);
    this.scrollRowIntoView(row);
  }

  /**
   * Re-reveal whatever row holds focus. Called when the number pad opens
   * or closes, since that resizes the list under the focused field.
   */
  scrollFocusedIntoView() {
    const row = document.activeElement?.closest?.('.item-row');
    if (!row) return;
    this.scrollRowIntoView([...this.refs.itemRows.children].indexOf(row));
  }

  /**
   * Bring a row fully into view, scrolling the minimum distance plus the
   * row's scroll-margin so it doesn't sit flush against the edge.
   *
   * This does the arithmetic rather than calling scrollIntoView because
   * of the early return: every focus asks to be scrolled to, so one
   * Enter (focus Qty, focus Price, focus the new row) would fire three
   * requests in a single tick. Smooth scrolls issued on top of each
   * other re-aim from a half-finished position and land short, leaving
   * the new row clipped. Bailing out when there is nothing to do means
   * exactly one scroll is ever in flight.
   *
   * Reading the rects forces layout, so a row appended moments ago is
   * measured where it actually is — the browser's equivalent of the
   * forceLayout() the QML version needs.
   */
  scrollRowIntoView(row) {
    const node = this.refs.itemRows.children[row];
    if (!node) return;
    const scroller = this.refs.itemsScroll;
    const margin = parseFloat(getComputedStyle(node).scrollMarginTop) || 0;
    const box = node.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();

    let delta = 0;
    if (box.top - margin < view.top) {
      delta = box.top - margin - view.top;
    } else if (box.bottom + margin > view.bottom) {
      delta = box.bottom + margin - view.bottom;
    }
    if (Math.abs(delta) < 1) return; // already comfortably in view

    scroller.scrollTo({
      top: scroller.scrollTop + delta,
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
  }
}

/** True when there is a caret rather than a selection. */
function collapsed(field) {
  return field.selectionStart === field.selectionEnd;
}

/**
 * A click or tap on a field whose whole value is selected would drop a
 * caret into it, so the next digit joined the old value (Qty's 1 became
 * 12). Keep it selected, as it does an untouched default Qty however it
 * came to be unselected; elsewhere a click places the caret as usual.
 */
function keepSelectedOnClick(field) {
  let whole = false;
  field.addEventListener('pointerdown', () => {
    whole =
      document.activeElement === field &&
      field.selectionStart === 0 &&
      field.selectionEnd === field.value.length;
  });
  field.addEventListener('click', () => {
    if (!whole && !field.classList.contains('input--tentative')) return;
    // Later, not here: the browser drops the selection after this event.
    setTimeout(() => {
      if (document.activeElement === field) field.select();
    });
  });
}

function prefersReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

/** Shrink a one-line figure until it fits its box; full size when it can. */
function fitText(node) {
  node.style.fontSize = '';
  if (node.scrollWidth <= node.clientWidth) return;
  const full = parseFloat(getComputedStyle(node).fontSize);
  let size = Math.floor((full * node.clientWidth) / node.scrollWidth);
  node.style.fontSize = `${size}px`;
  // Text doesn't scale quite linearly, so step down past any remainder.
  while (node.scrollWidth > node.clientWidth && size > 10) {
    node.style.fontSize = `${--size}px`;
  }
}

/** Set an input's text and keep its rollback snapshot in step. */
function setValue(input, text) {
  input.value = text;
  input.dataset.prev = text;
}

/** Swap a finished sum for its answer, as a calculator does. */
function collapse(field) {
  if (isPlainNumber(field.value)) return;
  const n = evaluate(field.value);
  if (n !== null) setValue(field, String(n));
}
