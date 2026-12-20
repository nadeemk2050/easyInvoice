/**
 * easyInvoice — Purchase Order Theme System
 * ------------------------------------------------------------------
 * Provides 4 professional Purchase Order themes, each with:
 *  - A live React preview component (cqw-responsive inside A4/Letter container)
 *  - A matching pure-jsPDF + autoTable PDF generator
 *
 * Themes:
 *  1. classic   — Classic Crimson (matches standard trade PO layout)
 *  2. navy      — Executive Navy (corporate blue banner & accents)
 *  3. minimal   — Minimal Clean (modern monochrome slate)
 *  4. montreal  — Montréal Amber (bold charcoal & warm amber accents)
 */
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import { numToWords } from "./pdfGenerator";

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

const money = (n) =>
  (isNaN(n) ? 0 : n).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

const fmtDate = (iso) => {
  if (!iso) return "";
  const d = new Date(String(iso) + "T00:00:00");
  if (isNaN(d)) return iso;
  return d
    .toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    })
    .replace(/ /g, "-");
};

const CURRENCY_WORD_MAP = {
  SAR: { name: "Saudi Riyals", sub: "Halalas" },
  AED: { name: "UAE Dirhams", sub: "Fils" },
  USD: { name: "US Dollars", sub: "Cents" },
  EUR: { name: "Euros", sub: "Cents" },
  GBP: { name: "Pounds Sterling", sub: "Pence" },
  PKR: { name: "Pakistani Rupees", sub: "Paisa" },
  INR: { name: "Indian Rupees", sub: "Paise" },
  OMR: { name: "Omani Rials", sub: "Baisa" },
  QAR: { name: "Qatari Riyals", sub: "Dirhams" },
  KWD: { name: "Kuwaiti Dinars", sub: "Fils" },
  BHD: { name: "Bahraini Dinars", sub: "Fils" },
};

function toTitleCase(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function formatPoAmountInWords(total, currencyCode = "SAR", customWords = "") {
  if (customWords && customWords.trim()) return customWords.trim();
  if (!total || isNaN(total) || total <= 0) return "";
  const code = (currencyCode || "SAR").trim().toUpperCase();
  const mapped = CURRENCY_WORD_MAP[code];
  const raw = mapped
    ? numToWords(total, mapped.name, mapped.sub)
    : numToWords(total, code, "Cents");
  return `${toTitleCase(raw)} Only.`;
}

function calcPoTotal(items = []) {
  return (items || []).reduce(
    (sum, it) => sum + (parseFloat(it?.qty) || 0) * (parseFloat(it?.rate) || 0),
    0
  );
}

function getImageFormat(dataUrl) {
  if (!dataUrl) return "PNG";
  const match = dataUrl.match(/^data:image\/(\w+);base64/);
  if (match && match[1]) {
    const ext = match[1].toLowerCase();
    if (ext === "jpg" || ext === "jpeg") return "JPEG";
    if (ext === "png") return "PNG";
    if (ext === "webp") return "WEBP";
  }
  return "PNG";
}

function removeTransparency(dataUrl) {
  return new Promise((resolve) => {
    if (!dataUrl) {
      resolve(null);
      return;
    }
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(dataUrl);
          return;
        }
        ctx.fillStyle = "#FFFFFF";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0);
        resolve(canvas.toDataURL("image/jpeg", 0.95));
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

/* ------------------------------------------------------------------ */
/* Theme Palettes                                                      */
/* ------------------------------------------------------------------ */

const PO_PALETTES = {
  classic: {
    id: "classic",
    name: "Classic Crimson",
    swatch: ["#991b1b", "#1c1f24"],
    accent: "#991b1b",
    accentRgb: [153, 27, 27],
    accentSoft: "#fef2f2",
    accentSoftRgb: [254, 242, 242],
    headerBg: "#ffffff",
    headerBgRgb: [255, 255, 255],
    headerText: "#111827",
    headerTextRgb: [17, 24, 39],
    titleColor: "#991b1b",
    titleColorRgb: [153, 27, 27],
    tableHeadBg: "#1c1f24",
    tableHeadBgRgb: [28, 31, 36],
    tableHeadText: "#ffffff",
    tableHeadTextRgb: [255, 255, 255],
    boxHeadBg: "#f8fafc",
    boxHeadBgRgb: [248, 250, 252],
    border: "#cbd5e1",
    borderRgb: [203, 213, 225],
    bannerHeader: false,
  },
  navy: {
    id: "navy",
    name: "Executive Navy",
    swatch: ["#0f4c81", "#dbe9f6"],
    accent: "#0f4c81",
    accentRgb: [15, 76, 129],
    accentSoft: "#eff6ff",
    accentSoftRgb: [239, 246, 255],
    headerBg: "#0f4c81",
    headerBgRgb: [15, 76, 129],
    headerText: "#ffffff",
    headerTextRgb: [255, 255, 255],
    titleColor: "#ffffff",
    titleColorRgb: [255, 255, 255],
    tableHeadBg: "#0f4c81",
    tableHeadBgRgb: [15, 76, 129],
    tableHeadText: "#ffffff",
    tableHeadTextRgb: [255, 255, 255],
    boxHeadBg: "#e8f1fb",
    boxHeadBgRgb: [232, 241, 251],
    border: "#bfdbfe",
    borderRgb: [191, 219, 254],
    bannerHeader: true,
  },
  minimal: {
    id: "minimal",
    name: "Minimal Clean",
    swatch: ["#1f2937", "#f3f4f6"],
    accent: "#1f2937",
    accentRgb: [31, 41, 55],
    accentSoft: "#f9fafb",
    accentSoftRgb: [249, 250, 251],
    headerBg: "#ffffff",
    headerBgRgb: [255, 255, 255],
    headerText: "#111827",
    headerTextRgb: [17, 24, 39],
    titleColor: "#111827",
    titleColorRgb: [17, 24, 39],
    tableHeadBg: "#374151",
    tableHeadBgRgb: [55, 65, 81],
    tableHeadText: "#ffffff",
    tableHeadTextRgb: [255, 255, 255],
    boxHeadBg: "#f3f4f6",
    boxHeadBgRgb: [243, 244, 246],
    border: "#d1d5db",
    borderRgb: [209, 213, 219],
    bannerHeader: false,
  },
  montreal: {
    id: "montreal",
    name: "Montréal Amber",
    swatch: ["#d97706", "#1f2937"],
    accent: "#b45309",
    accentRgb: [180, 83, 9],
    accentSoft: "#fffbeb",
    accentSoftRgb: [255, 251, 235],
    headerBg: "#1f2937",
    headerBgRgb: [31, 41, 55],
    headerText: "#ffffff",
    headerTextRgb: [255, 255, 255],
    titleColor: "#fbbf24",
    titleColorRgb: [251, 191, 36],
    tableHeadBg: "#1f2937",
    tableHeadBgRgb: [31, 41, 55],
    tableHeadText: "#ffffff",
    tableHeadTextRgb: [255, 255, 255],
    boxHeadBg: "#fef3c7",
    boxHeadBgRgb: [254, 243, 199],
    border: "#e5e7eb",
    borderRgb: [229, 231, 235],
    bannerHeader: true,
  },
};

/* ------------------------------------------------------------------ */
/* Live React Preview Component                                        */
/* ------------------------------------------------------------------ */

function PurchaseOrderPreview({
  palette,
  seller = {},
  buyer = {},
  meta = {},
  poDetails = {},
  items = [],
  poTerms = [],
  poBank = {},
  logo,
  signature,
  stamp,
  logoWidth = 28,
  logoHeight = 14,
  sigWidth = 24,
  sigHeight = 12,
  stampWidth = 24,
  stampHeight = 12,
  titleText = "PURCHASE ORDER",
}) {
  const pt = (n) => `${(n * 100) / 612}cqw`;
  const currency = (meta.currency || "SAR").trim().toUpperCase() || "SAR";
  const qtyUnit = (poDetails.qtyUnit || "MTS").trim() || "MTS";
  const rateUnit = (poDetails.rateUnit || `${currency}/MT`).trim();
  const total = calcPoTotal(items);
  const words = formatPoAmountInWords(total, currency, meta.amountInWords);

  const visibleItems = items.length > 0 ? items : [{ description: "", qty: "", rate: "" }];
  const termsList = (Array.isArray(poTerms) ? poTerms : []).filter((t) => String(t || "").trim());

  const bankRows = [
    ["Bank Name", poBank.bankName || ""],
    ["Bank Address", poBank.bankAddress || ""],
    ["Account No. / IBAN", poBank.accountNo || ""],
    ["SWIFT Code", poBank.swiftCode || ""],
  ].filter(([, val]) => val && val.trim());

  const shipmentRows = [
    ["Delivery Terms", poDetails.deliveryTerms],
    ["Port of Loading", poDetails.portOfLoading],
    ["Port of Discharge", poDetails.portOfDischarge],
    ["Origin", poDetails.origin],
    ["Shipment", poDetails.shipment],
  ].filter(([, val]) => val && String(val).trim());

  return (
    <div
      style={{
        fontFamily: "Arial, Helvetica, sans-serif",
        color: "#111827",
        fontSize: pt(8.5),
        lineHeight: 1.4,
      }}
    >
      {/* Header */}
      <div
        style={{
          background: palette.bannerHeader ? palette.headerBg : "transparent",
          color: palette.bannerHeader ? palette.headerText : "#111827",
          padding: palette.bannerHeader ? `${pt(14)} ${pt(16)}` : `0 0 ${pt(10)} 0`,
          borderBottom: palette.bannerHeader ? "none" : `${pt(2)} solid ${palette.accent}`,
          borderRadius: palette.bannerHeader ? pt(4) : 0,
          marginBottom: pt(12),
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: pt(16),
        }}
      >
        <div style={{ flex: 1 }}>
          {logo && (
            <img
              src={logo}
              alt="Company Logo"
              style={{
                width: `${(logoWidth * 2.8346 * 100) / 612}cqw`,
                height: `${(logoHeight * 2.8346 * 100) / 612}cqw`,
                objectFit: "contain",
                marginBottom: pt(6),
                display: "block",
              }}
            />
          )}
          {!logo && (
            <div
              style={{
                fontSize: pt(14),
                fontWeight: 800,
                letterSpacing: pt(0.3),
                textTransform: "uppercase",
                color: palette.bannerHeader ? "#ffffff" : "#111827",
              }}
            >
              {seller.name || "YOUR COMPANY NAME"}
            </div>
          )}
          {seller.addr1 && (
            <div style={{ fontSize: pt(8.5), opacity: palette.bannerHeader ? 0.9 : 0.78, marginTop: pt(2) }}>
              {seller.addr1}
            </div>
          )}
          {seller.addr2 && (
            <div style={{ fontSize: pt(8.5), opacity: palette.bannerHeader ? 0.9 : 0.78 }}>
              {seller.addr2}
            </div>
          )}
          {(seller.trn || seller.contact || seller.email) && (
            <div style={{ fontSize: pt(8), opacity: palette.bannerHeader ? 0.85 : 0.7, marginTop: pt(2) }}>
              {[seller.trn ? `TRN: ${seller.trn}` : "", seller.contact ? `Tel: ${seller.contact}` : "", seller.email]
                .filter(Boolean)
                .join("  |  ")}
            </div>
          )}
        </div>

        <div style={{ textAlign: "right", minWidth: "36%" }}>
          <div
            style={{
              fontSize: pt(18),
              fontWeight: 800,
              letterSpacing: pt(0.8),
              color: palette.titleColor,
              lineHeight: 1.1,
              marginBottom: pt(8),
              textTransform: "uppercase",
            }}
          >
            {titleText || "PURCHASE ORDER"}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "auto auto", columnGap: pt(10), rowGap: pt(2.5), justifyContent: "end", fontSize: pt(8.5) }}>
            <span style={{ fontWeight: 700, opacity: palette.bannerHeader ? 0.85 : 0.65 }}>PO Number:</span>
            <span style={{ fontWeight: 700 }}>{meta.invoiceNo || "—"}</span>
            <span style={{ fontWeight: 700, opacity: palette.bannerHeader ? 0.85 : 0.65 }}>PO Date:</span>
            <span style={{ fontWeight: 700 }}>{fmtDate(meta.date) || "—"}</span>
            {meta.refNo && (
              <>
                <span style={{ fontWeight: 700, opacity: palette.bannerHeader ? 0.85 : 0.65 }}>Ref. PI No.:</span>
                <span style={{ fontWeight: 700 }}>{meta.refNo}</span>
              </>
            )}
            {meta.poDate && (
              <>
                <span style={{ fontWeight: 700, opacity: palette.bannerHeader ? 0.85 : 0.65 }}>Ref. PI Date:</span>
                <span style={{ fontWeight: 700 }}>{fmtDate(meta.poDate)}</span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Vendor / Supplier & Shipment Details */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          border: `1px solid ${palette.border}`,
          marginBottom: pt(12),
        }}
      >
        {/* Left: Vendor */}
        <div style={{ borderRight: `1px solid ${palette.border}` }}>
          <div
            style={{
              background: palette.boxHeadBg,
              padding: `${pt(5)} ${pt(8)}`,
              fontSize: pt(8),
              fontWeight: 800,
              letterSpacing: pt(0.4),
              textTransform: "uppercase",
              borderBottom: `1px solid ${palette.border}`,
              color: palette.bannerHeader ? palette.accent : "#374151",
            }}
          >
            VENDOR / SUPPLIER
          </div>
          <div style={{ padding: `${pt(7)} ${pt(8)}`, fontSize: pt(8.5), lineHeight: 1.45 }}>
            <div style={{ fontWeight: 800, fontSize: pt(9), marginBottom: pt(2) }}>
              {buyer.name || "—"}
            </div>
            {buyer.addr1 && <div>{buyer.addr1}</div>}
            {buyer.addr2 && <div>{buyer.addr2}</div>}
            {buyer.trn && (
              <div style={{ marginTop: pt(2) }}>
                <span style={{ fontWeight: 700 }}>C.R. / Tax No.: </span>
                {buyer.trn}
              </div>
            )}
            {(buyer.contact || buyer.email) && (
              <div>
                {[buyer.contact ? `Tel: ${buyer.contact}` : "", buyer.email ? `Email: ${buyer.email}` : ""]
                  .filter(Boolean)
                  .join("  |  ")}
              </div>
            )}
          </div>
        </div>

        {/* Right: Shipment & Delivery */}
        <div>
          <div
            style={{
              background: palette.boxHeadBg,
              padding: `${pt(5)} ${pt(8)}`,
              fontSize: pt(8),
              fontWeight: 800,
              letterSpacing: pt(0.4),
              textTransform: "uppercase",
              borderBottom: `1px solid ${palette.border}`,
              color: palette.bannerHeader ? palette.accent : "#374151",
            }}
          >
            SHIPMENT &amp; DELIVERY DETAILS
          </div>
          <div style={{ padding: `${pt(7)} ${pt(8)}`, fontSize: pt(8.5), lineHeight: 1.5 }}>
            {shipmentRows.length === 0 ? (
              <div style={{ color: "#9ca3af" }}>No shipment details specified</div>
            ) : (
              shipmentRows.map(([lbl, val], idx) => (
                <div key={idx}>
                  <span style={{ fontWeight: 700 }}>{lbl}: </span>
                  <span>{val}</span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Order Particulars */}
      <div
        style={{
          fontSize: pt(9.5),
          fontWeight: 800,
          color: palette.accent,
          letterSpacing: pt(0.4),
          textTransform: "uppercase",
          marginBottom: pt(5),
        }}
      >
        ORDER PARTICULARS
      </div>
      <table
        style={{
          width: "100%",
          borderCollapse: "collapse",
          marginBottom: pt(8),
          fontSize: pt(8.5),
        }}
      >
        <thead>
          <tr style={{ background: palette.tableHeadBg, color: palette.tableHeadText }}>
            <th style={{ padding: `${pt(6)} ${pt(6)}`, textAlign: "center", width: "7%", fontWeight: 700 }}>No.</th>
            <th style={{ padding: `${pt(6)} ${pt(8)}`, textAlign: "left", fontWeight: 700 }}>Description of Goods</th>
            <th style={{ padding: `${pt(6)} ${pt(8)}`, textAlign: "right", width: "16%", fontWeight: 700 }}>
              Quantity<br />({qtyUnit})
            </th>
            <th style={{ padding: `${pt(6)} ${pt(8)}`, textAlign: "right", width: "17%", fontWeight: 700 }}>
              Unit Rate<br />({rateUnit})
            </th>
            <th style={{ padding: `${pt(6)} ${pt(8)}`, textAlign: "right", width: "19%", fontWeight: 700 }}>
              Amount ({currency})
            </th>
          </tr>
        </thead>
        <tbody>
          {visibleItems.map((it, idx) => {
            const q = parseFloat(it.qty) || 0;
            const r = parseFloat(it.rate) || 0;
            const amt = q * r;
            return (
              <tr key={idx} style={{ borderBottom: `1px solid ${palette.border}` }}>
                <td style={{ padding: `${pt(6)} ${pt(6)}`, textAlign: "center", borderLeft: `1px solid ${palette.border}`, borderRight: `1px solid ${palette.border}` }}>
                  {idx + 1}
                </td>
                <td style={{ padding: `${pt(6)} ${pt(8)}`, borderRight: `1px solid ${palette.border}`, whiteSpace: "pre-line" }}>
                  {it.description || "—"}
                </td>
                <td style={{ padding: `${pt(6)} ${pt(8)}`, textAlign: "right", borderRight: `1px solid ${palette.border}` }}>
                  {it.qty !== "" ? money(q) : "—"}
                </td>
                <td style={{ padding: `${pt(6)} ${pt(8)}`, textAlign: "right", borderRight: `1px solid ${palette.border}` }}>
                  {it.rate !== "" ? money(r) : "—"}
                </td>
                <td style={{ padding: `${pt(6)} ${pt(8)}`, textAlign: "right", fontWeight: 600, borderRight: `1px solid ${palette.border}` }}>
                  {amt > 0 ? money(amt) : "—"}
                </td>
              </tr>
            );
          })}
          <tr style={{ background: palette.boxHeadBg, borderBottom: `1px solid ${palette.border}`, borderLeft: `1px solid ${palette.border}`, borderRight: `1px solid ${palette.border}` }}>
            <td colSpan={4} style={{ padding: `${pt(6)} ${pt(8)}`, textAlign: "right", fontWeight: 800, textTransform: "uppercase" }}>
              TOTAL ORDER VALUE ({currency})
            </td>
            <td style={{ padding: `${pt(6)} ${pt(8)}`, textAlign: "right", fontWeight: 800, fontSize: pt(9.5) }}>
              {money(total)}
            </td>
          </tr>
        </tbody>
      </table>

      {/* Amount in Words */}
      {words && (
        <div
          style={{
            background: palette.accentSoft,
            borderLeft: `${pt(3)} solid ${palette.accent}`,
            padding: `${pt(6)} ${pt(10)}`,
            marginBottom: pt(12),
            fontSize: pt(8.5),
          }}
        >
          <span style={{ fontWeight: 800 }}>Amount in Words: </span>
          <span>{words}</span>
        </div>
      )}

      {/* Terms & Instructions */}
      {termsList.length > 0 && (
        <div style={{ marginBottom: pt(12) }}>
          <div
            style={{
              fontSize: pt(9.5),
              fontWeight: 800,
              color: palette.accent,
              letterSpacing: pt(0.4),
              textTransform: "uppercase",
              borderBottom: `1px solid ${palette.border}`,
              paddingBottom: pt(3),
              marginBottom: pt(6),
            }}
          >
            TERMS &amp; INSTRUCTIONS
          </div>
          <ol style={{ margin: 0, paddingLeft: pt(16), fontSize: pt(8.3), lineHeight: 1.55 }}>
            {termsList.map((term, idx) => {
              const colonIdx = term.indexOf(":");
              if (colonIdx > 0 && colonIdx < 35) {
                const head = term.slice(0, colonIdx + 1);
                const rest = term.slice(colonIdx + 1);
                return (
                  <li key={idx} style={{ marginBottom: pt(1.5) }}>
                    <strong>{head}</strong>
                    {rest}
                  </li>
                );
              }
              return (
                <li key={idx} style={{ marginBottom: pt(1.5) }}>
                  {term}
                </li>
              );
            })}
          </ol>
        </div>
      )}

      {/* Supplier Bank Details */}
      {bankRows.length > 0 && (
        <div style={{ marginBottom: pt(18) }}>
          <div
            style={{
              fontSize: pt(9.5),
              fontWeight: 800,
              color: palette.accent,
              letterSpacing: pt(0.4),
              textTransform: "uppercase",
              marginBottom: pt(5),
            }}
          >
            SUPPLIER BANK DETAILS (FOR PAYMENT REFERENCE)
          </div>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: pt(8.3) }}>
            <tbody>
              {bankRows.map(([lbl, val], idx) => (
                <tr key={idx} style={{ border: `1px solid ${palette.border}` }}>
                  <td
                    style={{
                      width: "26%",
                      padding: `${pt(5)} ${pt(8)}`,
                      fontWeight: 700,
                      background: palette.boxHeadBg,
                      borderRight: `1px solid ${palette.border}`,
                    }}
                  >
                    {lbl}
                  </td>
                  <td style={{ padding: `${pt(5)} ${pt(8)}` }}>{val}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Signatures */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: pt(28),
          marginTop: pt(16),
          paddingTop: pt(6),
        }}
      >
        <div>
          {(signature || stamp) && (
            <div style={{ display: "flex", alignItems: "flex-end", gap: pt(10), marginBottom: pt(6), minHeight: pt(24) }}>
              {signature && (
                <img
                  src={signature}
                  alt="Signature"
                  style={{
                    width: `${(sigWidth * 2.8346 * 100) / 612}cqw`,
                    height: `${(sigHeight * 2.8346 * 100) / 612}cqw`,
                    objectFit: "contain",
                  }}
                />
              )}
              {stamp && (
                <img
                  src={stamp}
                  alt="Stamp"
                  style={{
                    width: `${(stampWidth * 2.8346 * 100) / 612}cqw`,
                    height: `${(stampHeight * 2.8346 * 100) / 612}cqw`,
                    objectFit: "contain",
                  }}
                />
              )}
            </div>
          )}
          <div style={{ borderTop: "1px solid #6b7280", paddingTop: pt(4) }}>
            <div style={{ fontWeight: 700, fontSize: pt(8.5) }}>Authorized Signatory &amp; Company Stamp</div>
            <div style={{ fontSize: pt(8), color: "#4b5563" }}>For {seller.name || "Buyer"}</div>
          </div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", justifyContent: "flex-end" }}>
          <div style={{ borderTop: "1px solid #6b7280", paddingTop: pt(4) }}>
            <div style={{ fontWeight: 700, fontSize: pt(8.5) }}>Supplier Acceptance &amp; Stamp</div>
            <div style={{ fontSize: pt(8), color: "#4b5563" }}>For {buyer.name || "Supplier"}</div>
          </div>
        </div>
      </div>

      {/* Footer line */}
      <div
        style={{
          marginTop: pt(18),
          paddingTop: pt(6),
          borderTop: `1px solid ${palette.border}`,
          display: "flex",
          justifyContent: "space-between",
          fontSize: pt(7.5),
          color: "#6b7280",
        }}
      >
        <span>
          {seller.name || "Company"} — Purchase Order{meta.refNo ? ` (Ref: ${meta.refNo})` : ""}
        </span>
        <span>Page 1 of 1</span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Pure jsPDF Purchase Order Generator                                 */
/* ------------------------------------------------------------------ */

async function generatePoPdfWithPalette(palette, poData) {
  const {
    seller = {},
    buyer = {},
    meta = {},
    poDetails = {},
    items = [],
    poTerms = [],
    poBank = {},
    logo,
    signature,
    stamp,
    logoWidth = 28,
    logoHeight = 14,
    sigWidth = 24,
    sigHeight = 12,
    stampWidth = 24,
    stampHeight = 12,
    titleText = "PURCHASE ORDER",
  } = poData;

  const doc = new jsPDF({ orientation: "portrait", unit: "pt", format: "letter" });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const ml = 40;
  const mr = 40;
  const usable = pageW - ml - mr;
  const MM_TO_PT = 2.8346;

  const currency = (meta.currency || "SAR").trim().toUpperCase() || "SAR";
  const qtyUnit = (poDetails.qtyUnit || "MTS").trim() || "MTS";
  const rateUnit = (poDetails.rateUnit || `${currency}/MT`).trim();
  const total = calcPoTotal(items);
  const words = formatPoAmountInWords(total, currency, meta.amountInWords);

  const cleanLogo = logo ? await removeTransparency(logo) : null;
  const cleanSig = signature ? await removeTransparency(signature) : null;
  const cleanStamp = stamp ? await removeTransparency(stamp) : null;

  let y = 36;

  // Header
  const headerStartY = y;
  if (palette.bannerHeader) {
    // Estimate header height
    const headerH = cleanLogo ? 96 : 78;
    doc.setFillColor(...palette.headerBgRgb);
    doc.roundedRect(ml, y, usable, headerH, 4, 4, "F");
    y += 14;
  }

  const leftX = palette.bannerHeader ? ml + 14 : ml;
  const rightX = palette.bannerHeader ? pageW - mr - 14 : pageW - mr;
  let leftY = y;

  if (cleanLogo) {
    const lw = Math.min(logoWidth * MM_TO_PT, 140);
    const lh = Math.min(logoHeight * MM_TO_PT, 48);
    try {
      doc.addImage(cleanLogo, getImageFormat(cleanLogo), leftX, leftY, lw, lh);
      leftY += lh + 6;
    } catch {}
  }

  if (!cleanLogo) {
    doc.setFont("helvetica", "bold");
    doc.setFontSize(13);
    doc.setTextColor(...palette.headerTextRgb);
    const sellerLines = doc.splitTextToSize((seller.name || "YOUR COMPANY NAME").toUpperCase(), usable * 0.56);
    doc.text(sellerLines, leftX, leftY + 10);
    leftY += sellerLines.length * 14 + 2;
  }

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.setTextColor(...(palette.bannerHeader ? [235, 240, 248] : [75, 85, 99]));
  [seller.addr1, seller.addr2].filter(Boolean).forEach((line) => {
    const wrapped = doc.splitTextToSize(line, usable * 0.56);
    doc.text(wrapped, leftX, leftY + 8);
    leftY += wrapped.length * 10.5;
  });

  const sellerContactLine = [
    seller.trn ? `TRN: ${seller.trn}` : "",
    seller.contact ? `Tel: ${seller.contact}` : "",
    seller.email || "",
  ]
    .filter(Boolean)
    .join("  |  ");
  if (sellerContactLine) {
    const wrapped = doc.splitTextToSize(sellerContactLine, usable * 0.56);
    doc.text(wrapped, leftX, leftY + 8);
    leftY += wrapped.length * 10.5;
  }

  // Right side: PURCHASE ORDER + Meta
  let rightY = y;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(17);
  doc.setTextColor(...palette.titleColorRgb);
  doc.text((titleText || "PURCHASE ORDER").toUpperCase(), rightX, rightY + 13, { align: "right" });
  rightY += 26;

  const metaRows = [
    ["PO Number:", meta.invoiceNo || "—"],
    ["PO Date:", fmtDate(meta.date) || "—"],
    ...(meta.refNo ? [["Ref. PI No.:", meta.refNo]] : []),
    ...(meta.poDate ? [["Ref. PI Date:", fmtDate(meta.poDate)]] : []),
  ];
  doc.setFontSize(8.5);
  metaRows.forEach(([k, v]) => {
    doc.setFont("helvetica", "bold");
    doc.setTextColor(...(palette.bannerHeader ? [225, 232, 245] : [107, 114, 128]));
    doc.text(k, rightX - 95, rightY, { align: "right" });
    doc.setTextColor(...palette.headerTextRgb);
    doc.text(String(v), rightX, rightY, { align: "right" });
    rightY += 12;
  });

  if (palette.bannerHeader) {
    y = Math.max(headerStartY + (cleanLogo ? 96 : 78), leftY, rightY) + 14;
  } else {
    y = Math.max(leftY, rightY) + 8;
    doc.setDrawColor(...palette.accentRgb);
    doc.setLineWidth(1.5);
    doc.line(ml, y, pageW - mr, y);
    y += 14;
  }

  // Vendor & Shipment Box
  const vendorLines = [
    { text: buyer.name || "—", bold: true },
    ...(buyer.addr1 ? [{ text: buyer.addr1 }] : []),
    ...(buyer.addr2 ? [{ text: buyer.addr2 }] : []),
    ...(buyer.trn ? [{ text: `C.R. / Tax No.: ${buyer.trn}` }] : []),
    ...((buyer.contact || buyer.email)
      ? [{ text: [buyer.contact ? `Tel: ${buyer.contact}` : "", buyer.email ? `Email: ${buyer.email}` : ""].filter(Boolean).join(" | ") }]
      : []),
  ];

  const shipmentLines = [
    ["Delivery Terms", poDetails.deliveryTerms],
    ["Port of Loading", poDetails.portOfLoading],
    ["Port of Discharge", poDetails.portOfDischarge],
    ["Origin", poDetails.origin],
    ["Shipment", poDetails.shipment],
  ]
    .filter(([, v]) => v && String(v).trim())
    .map(([k, v]) => `${k}: ${v}`);

  const colW = usable / 2;
  const boxHeadH = 18;
  doc.setFontSize(8.5);
  const vWrapped = vendorLines.flatMap((vl) =>
    doc.splitTextToSize(vl.text, colW - 16).map((line) => ({ line, bold: !!vl.bold }))
  );
  const sWrapped = shipmentLines.flatMap((sl) => doc.splitTextToSize(sl, colW - 16));
  const boxBodyH = Math.max(vWrapped.length, sWrapped.length, 2) * 12 + 12;

  doc.setDrawColor(...palette.borderRgb);
  doc.setLineWidth(0.75);
  doc.setFillColor(...palette.boxHeadBgRgb);
  doc.rect(ml, y, usable, boxHeadH, "FD");
  doc.rect(ml, y + boxHeadH, usable, boxBodyH, "D");
  doc.line(ml + colW, y, ml + colW, y + boxHeadH + boxBodyH);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8);
  doc.setTextColor(...(palette.bannerHeader ? palette.accentRgb : [55, 65, 81]));
  doc.text("VENDOR / SUPPLIER", ml + 8, y + 12);
  doc.text("SHIPMENT & DELIVERY DETAILS", ml + colW + 8, y + 12);

  let vy = y + boxHeadH + 13;
  vWrapped.forEach(({ line, bold }) => {
    doc.setFont("helvetica", bold ? "bold" : "normal");
    doc.setFontSize(bold ? 9 : 8.5);
    doc.setTextColor(17, 24, 39);
    doc.text(line, ml + 8, vy);
    vy += 12;
  });

  let sy = y + boxHeadH + 13;
  doc.setFontSize(8.5);
  sWrapped.forEach((line) => {
    const colon = line.indexOf(":");
    if (colon > 0 && colon < 24) {
      const k = line.slice(0, colon + 1) + " ";
      const v = line.slice(colon + 1).trim();
      doc.setFont("helvetica", "bold");
      doc.text(k, ml + colW + 8, sy);
      const kw = doc.getTextWidth(k);
      doc.setFont("helvetica", "normal");
      doc.text(v, ml + colW + 8 + kw, sy);
    } else {
      doc.setFont("helvetica", "normal");
      doc.text(line, ml + colW + 8, sy);
    }
    sy += 12;
  });

  y += boxHeadH + boxBodyH + 16;

  // Order Particulars Heading
  doc.setFont("helvetica", "bold");
  doc.setFontSize(9.5);
  doc.setTextColor(...palette.accentRgb);
  doc.text("ORDER PARTICULARS", ml, y);
  y += 6;

  const tableRows = (items.length > 0 ? items : [{ description: "", qty: "", rate: "" }]).map((it, idx) => {
    const q = parseFloat(it.qty) || 0;
    const r = parseFloat(it.rate) || 0;
    const amt = q * r;
    return [
      String(idx + 1),
      it.description || "—",
      it.qty !== "" ? money(q) : "—",
      it.rate !== "" ? money(r) : "—",
      amt > 0 ? money(amt) : "—",
    ];
  });

  autoTable(doc, {
    startY: y,
    margin: { left: ml, right: mr },
    head: [
      [
        "No.",
        "Description of Goods",
        `Quantity\n(${qtyUnit})`,
        `Unit Rate\n(${rateUnit})`,
        `Amount (${currency})`,
      ],
    ],
    body: [
      ...tableRows,
      [
        {
          content: `TOTAL ORDER VALUE (${currency})`,
          colSpan: 4,
          styles: { halign: "right", fontStyle: "bold", fillColor: palette.boxHeadBgRgb },
        },
        {
          content: money(total),
          styles: { halign: "right", fontStyle: "bold", fillColor: palette.boxHeadBgRgb, fontSize: 9.5 },
        },
      ],
    ],
    theme: "grid",
    headStyles: {
      fillColor: palette.tableHeadBgRgb,
      textColor: palette.tableHeadTextRgb,
      fontStyle: "bold",
      fontSize: 8.5,
      halign: "right",
    },
    columnStyles: {
      0: { halign: "center", cellWidth: 32 },
      1: { halign: "left" },
      2: { halign: "right", cellWidth: 78 },
      3: { halign: "right", cellWidth: 85 },
      4: { halign: "right", cellWidth: 92, fontStyle: "bold" },
    },
    styles: {
      font: "helvetica",
      fontSize: 8.5,
      textColor: [17, 24, 39],
      lineColor: palette.borderRgb,
      lineWidth: 0.6,
      cellPadding: 5.5,
    },
    didParseCell: (data) => {
      if (data.section === "head" && data.column.index === 0) data.cell.styles.halign = "center";
      if (data.section === "head" && data.column.index === 1) data.cell.styles.halign = "left";
    },
  });

  y = doc.lastAutoTable.finalY + 10;

  // Amount in Words
  if (words) {
    const wordLines = doc.splitTextToSize(`Amount in Words: ${words}`, usable - 18);
    const boxH = wordLines.length * 11 + 10;
    if (y + boxH > pageH - 60) {
      doc.addPage();
      y = 40;
    }
    doc.setFillColor(...palette.accentSoftRgb);
    doc.rect(ml, y, usable, boxH, "F");
    doc.setFillColor(...palette.accentRgb);
    doc.rect(ml, y, 3, boxH, "F");
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8.5);
    doc.setTextColor(17, 24, 39);
    doc.text(wordLines, ml + 10, y + 13);
    y += boxH + 14;
  }

  // Terms & Instructions
  const termsList = (Array.isArray(poTerms) ? poTerms : []).filter((t) => String(t || "").trim());
  if (termsList.length > 0) {
    if (y + 36 > pageH - 60) {
      doc.addPage();
      y = 40;
    }
    doc.setFont("helvetica", "bold");
    doc.setFontSize(9.5);
    doc.setTextColor(...palette.accentRgb);
    doc.text("TERMS & INSTRUCTIONS", ml, y);
    y += 4;
    doc.setDrawColor(...palette.borderRgb);
    doc.setLineWidth(0.7);
    doc.line(ml, y, pageW - mr, y);
    y += 12;

    doc.setFontSize(8.3);
    doc.setTextColor(17, 24, 39);
    termsList.forEach((term, idx) => {
      const prefix = `${idx + 1}. `;
      const wrapped = doc.splitTextToSize(`${prefix}${term}`, usable - 6);
      if (y + wrapped.length * 11 > pageH - 50) {
        doc.addPage();
        y = 40;
      }
      doc.setFont("helvetica", "normal");
      doc.text(wrapped, ml + 2, y);
      y += wrapped.length * 11 + 2;
    });
    y += 10;
  }

  // Supplier Bank Details
  const bankRows = [
    ["Bank Name", poBank.bankName || ""],
    ["Bank Address", poBank.bankAddress || ""],
    ["Account No. / IBAN", poBank.accountNo || ""],
    ["SWIFT Code", poBank.swiftCode || ""],
  ].filter(([, val]) => val && val.trim());

  if (bankRows.length > 0) {
    if (y + 70 > pageH - 60) {
      doc.addPage();
      y = 40;
    }
    doc.setFont("helvetica", "bold");
    doc.setFontSize(9.5);
    doc.setTextColor(...palette.accentRgb);
    doc.text("SUPPLIER BANK DETAILS (FOR PAYMENT REFERENCE)", ml, y);
    y += 6;

    autoTable(doc, {
      startY: y,
      margin: { left: ml, right: mr },
      body: bankRows,
      theme: "grid",
      columnStyles: {
        0: { cellWidth: 140, fontStyle: "bold", fillColor: palette.boxHeadBgRgb },
        1: { cellWidth: "auto" },
      },
      styles: {
        font: "helvetica",
        fontSize: 8.3,
        textColor: [17, 24, 39],
        lineColor: palette.borderRgb,
        lineWidth: 0.6,
        cellPadding: 5,
      },
    });
    y = doc.lastAutoTable.finalY + 22;
  }

  // Signatures
  const sigBlockH = (cleanSig || cleanStamp ? 44 : 0) + 36;
  if (y + sigBlockH > pageH - 42) {
    doc.addPage();
    y = 40;
  }

  if (cleanSig || cleanStamp) {
    let imgX = ml;
    const imgH = Math.max(cleanSig ? sigHeight * MM_TO_PT : 0, cleanStamp ? stampHeight * MM_TO_PT : 0, 24);
    if (cleanSig) {
      const sw = Math.min(sigWidth * MM_TO_PT, 110);
      const sh = Math.min(sigHeight * MM_TO_PT, 45);
      try {
        doc.addImage(cleanSig, getImageFormat(cleanSig), imgX, y, sw, sh);
        imgX += sw + 10;
      } catch {}
    }
    if (cleanStamp) {
      const stw = Math.min(stampWidth * MM_TO_PT, 110);
      const sth = Math.min(stampHeight * MM_TO_PT, 45);
      try {
        doc.addImage(cleanStamp, getImageFormat(cleanStamp), imgX, y, stw, sth);
      } catch {}
    }
    y += Math.min(imgH, 48) + 6;
  } else {
    y += 18;
  }

  const sigColW = (usable - 32) / 2;
  doc.setDrawColor(107, 114, 128);
  doc.setLineWidth(0.7);
  doc.line(ml, y, ml + sigColW, y);
  doc.line(ml + sigColW + 32, y, ml + usable, y);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(17, 24, 39);
  doc.text("Authorized Signatory & Company Stamp", ml, y + 12);
  doc.text("Supplier Acceptance & Stamp", ml + sigColW + 32, y + 12);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(75, 85, 99);
  doc.text(`For ${seller.name || "Buyer"}`, ml, y + 23);
  doc.text(`For ${buyer.name || "Supplier"}`, ml + sigColW + 32, y + 23);

  // Page Footers
  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setDrawColor(...palette.borderRgb);
    doc.setLineWidth(0.5);
    doc.line(ml, pageH - 34, pageW - mr, pageH - 34);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(7.5);
    doc.setTextColor(107, 114, 128);
    doc.text(
      `${seller.name || "Company"} — Purchase Order${meta.refNo ? ` (Ref: ${meta.refNo})` : ""}`,
      ml,
      pageH - 22
    );
    doc.text(`Page ${p} of ${totalPages}`, pageW - mr, pageH - 22, { align: "right" });
  }

  const filename = `PO-${meta.invoiceNo || "PurchaseOrder"}.pdf`;
  doc.save(filename);
  return filename;
}

/* ------------------------------------------------------------------ */
/* Exported PO_THEMES Registry                                         */
/* ------------------------------------------------------------------ */

function makePreview(palette) {
  return function PoThemePreview(props) {
    return <PurchaseOrderPreview {...props} palette={palette} />;
  };
}

export const PO_THEMES = Object.values(PO_PALETTES).map((palette) => ({
  id: palette.id,
  name: palette.name,
  swatch: palette.swatch,
  preview: makePreview(palette),
  pdf: (poData) => generatePoPdfWithPalette(palette, poData),
}));

export const getPoTheme = (id) =>
  PO_THEMES.find((t) => t.id === id) || PO_THEMES[0];
