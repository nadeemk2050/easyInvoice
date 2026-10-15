/**
 * easyInvoice — Tax identity helpers
 * ------------------------------------------------------------------
 * A customer (or a buyer / notify party) stores its tax identity as:
 *
 *   taxType   -> "TRN" | "GST" | "CUSTOM"
 *   taxLabel  -> the manually typed tax name used when taxType is "CUSTOM"
 *                (e.g. "NTN", "VAT", "TIN")
 *   taxNumber -> the entered number
 *   trn / gst -> legacy mirrors of the number, kept so older records and
 *                older code paths keep working unchanged
 *
 * These helpers resolve the label + number for both the current shape and
 * the legacy shape, so previews and PDFs never have to guess.
 */

export const CUSTOM_TAX_TYPE = "CUSTOM";
export const DEFAULT_CUSTOM_TAX_LABEL = "TAX";

const str = (value) => String(value ?? "").trim();

/** Resolves "TRN" | "GST" | "CUSTOM" for a party. */
export function resolveTaxType(party) {
  const type = str(party?.taxType);
  const upper = type.toUpperCase();
  if (upper === "TRN" || upper === "GST") return upper;
  if (type) return CUSTOM_TAX_TYPE;
  // Legacy records without a stored tax type
  return str(party?.trn) && !str(party?.gst) ? "TRN" : "GST";
}

/** Label that accompanies the tax number: "TRN", "GST", or the manual name. */
export function taxLabel(party) {
  const type = str(party?.taxType);
  const upper = type.toUpperCase();
  const manual = str(party?.taxLabel);
  if (upper === "TRN") return "TRN";
  if (type && upper !== "GST") {
    return manual || (upper === CUSTOM_TAX_TYPE ? DEFAULT_CUSTOM_TAX_LABEL : type);
  }
  // GST, or a legacy record: keep the historical trn/gst inference
  return !str(party?.gst) && str(party?.trn) ? "TRN" : "GST";
}

/** The tax number of a party, whichever field it was stored in. */
export function taxNumber(party) {
  if (!party) return "";
  const isTrn = resolveTaxType(party) === "TRN";
  const value = isTrn
    ? party.trn || party.taxNumber || party.gst
    : party.gst || party.taxNumber || party.trn;
  return str(value);
}

/** True when the party has any tax identity worth printing. */
export function hasTaxInfo(party) {
  return !!taxNumber(party) || !!str(party?.pan);
}

/** "TRN: 1234" / "NTN: 5678", plus "PAN: ABC" when present. */
export function taxText(party, separator = "  ") {
  const parts = [];
  const number = taxNumber(party);
  if (number) parts.push(`${taxLabel(party)}: ${number}`);
  const pan = str(party?.pan);
  if (pan) parts.push(`PAN: ${pan}`);
  return parts.join(separator);
}

/**
 * Normalizes a stored customer (or an already saved party) into the party
 * shape used by the invoice editor, preserving custom tax names.
 */
export function partyFrom(source) {
  if (!source) return null;
  const type = resolveTaxType(source);
  const number = taxNumber(source);
  return {
    name: source.name || "",
    addr1: source.addr1 || "",
    addr2: source.addr2 || "",
    taxType: type,
    taxLabel: type === CUSTOM_TAX_TYPE ? str(source.taxLabel) : "",
    taxNumber: number,
    trn: type === "TRN" ? number : "",
    gst: type === "TRN" ? "" : number,
    pan: source.pan || "",
    contact: source.contact || "",
    email: source.email || "",
  };
}

/**
 * Builds the record persisted for a customer, mirroring the number into the
 * legacy trn/gst fields so every existing reader keeps working.
 */
export function customerFrom(source) {
  const type = resolveTaxType(source);
  const number = taxNumber(source);
  return {
    ...source,
    taxType: type,
    taxLabel: type === CUSTOM_TAX_TYPE ? str(source?.taxLabel) || DEFAULT_CUSTOM_TAX_LABEL : "",
    taxNumber: number,
    trn: type === "TRN" ? number : "",
    gst: type === "TRN" ? "" : number,
  };
}
