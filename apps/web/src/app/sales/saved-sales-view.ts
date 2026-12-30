import type { DateRange } from "../../lib/date-range";
import { moveSalesRange, salesRangeError, type SalesProductRow } from "./daily-results";

type Product = Pick<SalesProductRow, "product" | "productId">;
const collator = new Intl.Collator("ko-KR", { numeric: true, sensitivity: "base", ignorePunctuation: true });

export function productLabel(row: Product) {
  return row.product?.displayName?.trim() || row.product?.name?.trim() || row.productId;
}

// Group by the first meaningful character, so names like [가방] stay under ㄱ.
// Sorting a separate list preserves the cache and the server's saved values.
export function sortSalesProducts<T extends Product>(rows: readonly T[]): T[] {
  return rows.map(row => {
    const name = productLabel(row).normalize().replace(/^[\p{P}\p{S}\s]+/u, "");
    const group = /^\p{Script=Hangul}/u.test(name) ? 0 : /^\p{L}/u.test(name) ? 1 : 2;
    return { row, name, group };
  }).sort((a, b) => a.group - b.group || collator.compare(a.name, b.name) ||
    collator.compare(a.row.productId, b.row.productId)).map(item => item.row);
}

type ArrowEvent = Pick<KeyboardEvent, "key" | "repeat" | "isComposing" | "defaultPrevented" |
  "altKey" | "ctrlKey" | "metaKey" | "shiftKey">;

export function salesArrowDirection(event: ArrowEvent, doc: Document): -1 | 1 | null {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return null;
  if (event.defaultPrevented || event.isComposing || event.repeat ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;

  if (doc.activeElement?.closest(
    'form,input,textarea,select,[contenteditable],[role="textbox"],[role="searchbox"],[role="combobox"],' +
    '[role="spinbutton"],[role="slider"],[role="listbox"],[role="menu"],[role="menubar"],[role="tablist"],' +
    '[role="grid"],[role="tree"],[role="radiogroup"]'
  ) || doc.querySelector(
    'dialog[open],:is([role="dialog"],[role="alertdialog"],[aria-modal="true"]):not([hidden],[aria-hidden="true"])'
  ) || doc.getSelection()?.isCollapsed === false) return null;
  return event.key === "ArrowLeft" ? -1 : 1;
}

// Read the last committed URL, even if React has not rendered the previous key press yet.
export function shiftedSalesSearch(search: string, fallback: DateRange, direction: -1 | 1, today: string) {
  const params = new URLSearchParams(search);
  const current = { from: params.get("from") ?? fallback.from, to: params.get("to") ?? fallback.to };
  if (salesRangeError(current)) return null;
  const target = moveSalesRange(current, direction);
  if (salesRangeError(target) || (direction === 1 && target.to > today)) return null;
  params.set("from", target.from);
  params.set("to", target.to);
  return "?" + params.toString();
}
