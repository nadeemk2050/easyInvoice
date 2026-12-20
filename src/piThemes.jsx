/**
 * easyInvoice — Proforma Invoice Theme System
 * ------------------------------------------------------------------
 * Provides 4 professional Proforma Invoice themes, each with:
 *  - A live React preview component (cqw-responsive inside A4/Letter container)
 *  - A matching pure-jsPDF + autoTable PDF generator
 *
 * Themes:
 *  1. classic   — Classic Trade (structured boxed trade Proforma Invoice)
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

export function formatPiAmountInWords(total, currencyCode = "SAR", customWords = "") {
  if (customWords && customWords.trim()) return customWords.trim();
  if (!total || isNaN(total) || total <= 0) return "";
  const code = (currencyCode || "SAR").trim().toUpperCase();
  const mapped = CURRENCY_WORD_MAP[code];
  const raw = mapped
    ? numToWords(total, mapped.name, mapped.sub)
    : numToWords(total, code, "Cents");
  return `${code} /- ${toTitleCase(raw)} Only/-`;
}

function calcPiTotal(items = []) {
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

const PI_PALETTES = {
  classic: {
    id: "classic",
    name: "Classic Trade",
    swatch: ["#1e3a8a", "#1c1f24"],
    accent: "#1e3a8a",
    accentRgb: [30, 58, 138],
    accentSoft: "#eff6ff",
    accentSoftRgb: [239, 246, 255],
    headerBg: "#ffffff",
    headerBgRgb: [255, 255, 255],
    headerText: "#111827",
    headerTextRgb: [17, 24, 39],
    titleColor: "#111827",
    titleColorRgb: [17, 24, 39],
    tableHeadBg: "#f8fafc",
    tableHeadBgRgb: [248, 250, 252],
    tableHeadText: "#111827",
    tableHeadTextRgb: [17, 24, 39],
    boxHeadBg: "#f8fafc",
    boxHeadBgRgb: [248, 250, 252],
    border: "#374151",
    borderRgb: [55, 65, 81],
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
    border: "#93c5fd",
    borderRgb: [147, 197, 253],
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
    border: "#cbd5e1",
    borderRgb: [203, 213, 225],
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
    border: "#d1d5db",
    borderRgb: [209, 213, 219],
    bannerHeader: true,
  },
};

/* ------------------------------------------------------------------ */
/* Live React Preview Component                                        */
/* ------------------------------------------------------------------ */

function ProformaInvoicePreview({
  palette,
  seller = {},
  buyer = {},
  meta = {},
  piDetails = {},
  items = [],
  piTerms = [],
  piBank = {},
  logo,
  signature,
  stamp,
  logoWidth = 28,
  logoHeight = 14,
  sigWidth = 24,
  sigHeight = 12,
  stampWidth = 24,
  stampHeight = 12,
  titleText = "PROFORMA INVOICE",
}) {
  const pt = (n) => `${(n * 100) / 612}cqw`;
  const currency = (meta.currency || "SAR").trim().toUpperCase() || "SAR";
  const qtyUnit = (piDetails.qtyUnit || "MTS").trim() || "MTS";
  const rateUnit = (piDetails.rateUnit || `${currency} / MT`).trim();
  const total = calcPiTotal(items);
  const words = formatPiAmountInWords(total, currency, meta.amountInWords);

  const visibleItems = items.length > 0 ? items : [{ description: "", qty: "", rate: "" }];
  const termsList = (Array.isArray(piTerms) ? piTerms : []).filter((t) => String(t || "").trim());

  const bankRows = [
    ["Bank", piBank.bankName || ""],
    ["Address", piBank.bankAddress || ""],
    ["Account No.", piBank.accountNo || ""],
    ["SWIFT Code", piBank.swiftCode || ""],
    ["IBAN", piBank.iban || ""],
  ].filter(([, val]) => val && val.trim());

  return (
    <div
      style={{
        fontFamily: "Arial, Helvetica, sans-serif",
        color: "#111827",
        fontSize: pt(8.5),
        lineHeight: 1.4,
      }}
    >
      {/* Top Letterhead Logo / Company Header */}
      {(logo || !palette.bannerHeader) && (
        <div
          style={{
            marginBottom: pt(10),
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: pt(12),
          }}
        >
          <div>
            {logo ? (
              <img
                src={logo}
                alt="Company Logo"
                style={{
                  width: `${(logoWidth * 2.8346 * 100) / 612}cqw`,
                  height: `${(logoHeight * 2.8346 * 100) / 612}cqw`,
                  objectFit: "contain",
                  display: "block",
                }}
              />
            ) : (
              <div style={{ fontSize: pt(15), fontWeight: 800, color: palette.accent, textTransform: "uppercase" }}>
                {seller.name || "YOUR COMPANY NAME"}
              </div>
            )}
          </div>
          {(seller.contact || seller.email || seller.trn) && (
            <div style={{ textAlign: "right", fontSize: pt(7.8), color: "#4b5563" }}>
              {seller.trn && <div>C.R. / TRN: {seller.trn}</div>}
              {seller.contact && <div>Tel: {seller.contact}</div>}
              {seller.email && <div>{seller.email}</div>}
            </div>
          )}
        </div>
      )}

      {/* Centered PROFORMA INVOICE Banner + Meta Bar */}
      <div style={{ border: `1px solid ${palette.border}`, marginBottom: pt(10) }}>
        <div
          style={{
            background: palette.bannerHeader ? palette.headerBg : palette.boxHeadBg,
            color: palette.bannerHeader ? palette.titleColor : palette.titleColor,
            textAlign: "center",
            padding: `${pt(5)} ${pt(8)}`,
            fontSize: pt(11.5),
            fontWeight: 800,
            letterSpacing: pt(0.8),
            borderBottom: `1px solid ${palette.border}`,
            textTransform: "uppercase",
          }}
        >
          {titleText || "PROFORMA INVOICE"}
        </div>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "15% 43% 17% 25%",
            fontSize: pt(8.5),
          }}
        >
          <div style={{ padding: `${pt(4)} ${pt(6)}`, fontWeight: 700, borderRight: `1px solid ${palette.border}`, background: palette.boxHeadBg }}>
            Invoice No
          </div>
          <div style={{ padding: `${pt(4)} ${pt(6)}`, fontWeight: 700, borderRight: `1px solid ${palette.border}` }}>
            {meta.invoiceNo || "—"}
          </div>
          <div style={{ padding: `${pt(4)} ${pt(6)}`, fontWeight: 700, borderRight: `1px solid ${palette.border}`, background: palette.boxHeadBg }}>
            Issue Date
          </div>
          <div style={{ padding: `${pt(4)} ${pt(6)}`, fontWeight: 700 }}>
            {fmtDate(meta.date) || "—"}
          </div>
        </div>
      </div>

      {/* INVOICE TO :- & SELLER :- */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          border: `1px solid ${palette.border}`,
          marginBottom: pt(10),
        }}
      >
        <div style={{ padding: `${pt(6)} ${pt(8)}`, borderRight: `1px solid ${palette.border}` }}>
          <div style={{ fontWeight: 800, fontSize: pt(8.2), marginBottom: pt(3), color: palette.accent }}>
            INVOICE TO :-
          </div>
          <div style={{ fontWeight: 800, fontSize: pt(8.8), marginBottom: pt(2) }}>
            {buyer.name ? (buyer.name.toUpperCase().startsWith("M/S") ? buyer.name : `M/s ${buyer.name}`) : "—"}
          </div>
          {buyer.addr1 && <div>{buyer.addr1}</div>}
          {buyer.addr2 && <div>{buyer.addr2}</div>}
          {buyer.trn && <div style={{ marginTop: pt(2) }}>TRN / C.R.: {buyer.trn}</div>}
          {(buyer.contact || buyer.email) && (
            <div>
              {[buyer.contact ? `Tel: ${buyer.contact}` : "", buyer.email || ""].filter(Boolean).join(" | ")}
            </div>
          )}
        </div>

        <div style={{ padding: `${pt(6)} ${pt(8)}` }}>
          <div style={{ fontWeight: 800, fontSize: pt(8.2), marginBottom: pt(3), color: palette.accent }}>
            SELLER :-
          </div>
          <div style={{ fontWeight: 800, fontSize: pt(8.8), marginBottom: pt(2) }}>
            {seller.name || "—"}
          </div>
          {seller.addr1 && <div>{seller.addr1}</div>}
          {seller.addr2 && <div>{seller.addr2}</div>}
          {seller.trn && <div style={{ marginTop: pt(2) }}>C.R. / TRN: {seller.trn}</div>}
          {(seller.contact || seller.email) && (
            <div>
              {[seller.contact ? `Tel: ${seller.contact}` : "", seller.email || ""].filter(Boolean).join(" | ")}
            </div>
          )}
        </div>
      </div>

      {/* Items Table */}
      <table
        style={{
          width: "100%",
          borderCollapse: "collapse",
          marginBottom: pt(10),
          fontSize: pt(8.5),
          border: `1px solid ${palette.border}`,
        }}
      >
        <thead>
          <tr style={{ background: palette.tableHeadBg, color: palette.tableHeadText, borderBottom: `1px solid ${palette.border}` }}>
            <th style={{ padding: `${pt(5)} ${pt(6)}`, textAlign: "center", width: "7%", fontWeight: 700, borderRight: `1px solid ${palette.border}` }}>No.</th>
            <th style={{ padding: `${pt(5)} ${pt(8)}`, textAlign: "center", fontWeight: 700, borderRight: `1px solid ${palette.border}` }}>Description</th>
            <th style={{ padding: `${pt(5)} ${pt(6)}`, textAlign: "center", width: "16%", fontWeight: 700, borderRight: `1px solid ${palette.border}` }}>
              Quantity<br />in {qtyUnit}
            </th>
            <th style={{ padding: `${pt(5)} ${pt(6)}`, textAlign: "center", width: "17%", fontWeight: 700, borderRight: `1px solid ${palette.border}` }}>
              Rate<br />({rateUnit})
            </th>
            <th style={{ padding: `${pt(5)} ${pt(8)}`, textAlign: "center", width: "19%", fontWeight: 700 }}>
              Amount<br />({currency})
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
                <td style={{ padding: `${pt(5)} ${pt(6)}`, textAlign: "center", borderRight: `1px solid ${palette.border}` }}>{idx + 1}</td>
                <td style={{ padding: `${pt(5)} ${pt(8)}`, borderRight: `1px solid ${palette.border}`, whiteSpace: "pre-line" }}>{it.description || "—"}</td>
                <td style={{ padding: `${pt(5)} ${pt(6)}`, textAlign: "right", borderRight: `1px solid ${palette.border}` }}>{it.qty !== "" ? money(q) : "—"}</td>
                <td style={{ padding: `${pt(5)} ${pt(6)}`, textAlign: "right", borderRight: `1px solid ${palette.border}` }}>{it.rate !== "" ? money(r) : "—"}</td>
                <td style={{ padding: `${pt(5)} ${pt(8)}`, textAlign: "right", fontWeight: 600 }}>{amt > 0 ? money(amt) : "—"}</td>
              </tr>
            );
          })}
          <tr style={{ borderBottom: `1px solid ${palette.border}`, background: palette.boxHeadBg }}>
            <td colSpan={4} style={{ padding: `${pt(5)} ${pt(8)}`, textAlign: "right", fontWeight: 800, borderRight: `1px solid ${palette.border}` }}>
              TOTAL IN {currency}:
            </td>
            <td style={{ padding: `${pt(5)} ${pt(8)}`, textAlign: "right", fontWeight: 800, fontSize: pt(9.2) }}>
              {money(total)}
            </td>
          </tr>
          {words && (
            <tr style={{ background: palette.accentSoft }}>
              <td colSpan={5} style={{ padding: `${pt(5)} ${pt(8)}`, fontWeight: 700, fontSize: pt(8.3) }}>
                {words}
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {/* TERMS & INSTRUCTIONS */}
      {termsList.length > 0 && (
        <table
          style={{
            width: "100%",
            borderCollapse: "collapse",
            marginBottom: pt(10),
            fontSize: pt(8.2),
            border: `1px solid ${palette.border}`,
          }}
        >
          <thead>
            <tr style={{ background: palette.boxHeadBg, borderBottom: `1px solid ${palette.border}` }}>
              <th colSpan={2} style={{ padding: `${pt(4.5)} ${pt(8)}`, textAlign: "left", fontWeight: 800, color: palette.accent }}>
                TERMS &amp; INSTRUCTIONS
              </th>
            </tr>
          </thead>
          <tbody>
            {termsList.map((term, idx) => (
              <tr key={idx} style={{ borderBottom: `1px solid ${palette.border}` }}>
                <td style={{ width: "6%", padding: `${pt(3.5)} ${pt(6)}`, textAlign: "center", fontWeight: 700, borderRight: `1px solid ${palette.border}` }}>
                  {idx + 1}
                </td>
                <td style={{ padding: `${pt(3.5)} ${pt(8)}` }}>{term}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {/* BANK DETAILS */}
      {bankRows.length > 0 && (
        <table
          style={{
            width: "100%",
            borderCollapse: "collapse",
            marginBottom: pt(12),
            fontSize: pt(8.2),
            border: `1px solid ${palette.border}`,
          }}
        >
          <thead>
            <tr style={{ background: palette.boxHeadBg, borderBottom: `1px solid ${palette.border}` }}>
              <th colSpan={2} style={{ padding: `${pt(4.5)} ${pt(8)}`, textAlign: "left", fontWeight: 800, color: palette.accent }}>
                BANK DETAILS
              </th>
            </tr>
          </thead>
          <tbody>
            {bankRows.map(([lbl, val], idx) => (
              <tr key={idx} style={{ borderBottom: `1px solid ${palette.border}` }}>
                <td style={{ width: "22%", padding: `${pt(4)} ${pt(8)}`, fontWeight: 700, background: palette.boxHeadBg, borderRight: `1px solid ${palette.border}` }}>
                  {lbl}
                </td>
                <td style={{ padding: `${pt(4)} ${pt(8)}` }}>{val}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {/* Signature & Stamp Box */}
      <div style={{ border: `1px solid ${palette.border}`, padding: `${pt(8)} ${pt(10)}` }}>
        <div style={{ fontWeight: 700, fontSize: pt(8.5), marginBottom: pt(2) }}>Regards,</div>
        <div style={{ fontWeight: 800, fontSize: pt(8.8), marginBottom: pt(8) }}>{seller.name || "Company Name"}</div>

        {(signature || stamp) && (
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: pt(16), minHeight: pt(28), marginBottom: pt(6) }}>
            <div>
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
            </div>
            <div>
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
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "space-between", marginTop: pt(12), fontSize: pt(8), fontWeight: 700 }}>
          <span>Authorized Signatory</span>
          <span style={{ color: "#6b7280", fontStyle: "italic" }}>Company Stamp</span>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Pure jsPDF Proforma Invoice Generator                               */
/* ------------------------------------------------------------------ */

async function generatePiPdfWithPalette(palette, piData) {
  const {
    seller = {},
    buyer = {},
    meta = {},
    piDetails = {},
    items = [],
    piTerms = [],
    piBank = {},
    logo,
    signature,
    stamp,
    logoWidth = 28,
    logoHeight = 14,
    sigWidth = 24,
    sigHeight = 12,
    stampWidth = 24,
    stampHeight = 12,
    titleText = "PROFORMA INVOICE",
  } = piData;

  const doc = new jsPDF({ orientation: "portrait", unit: "pt", format: "letter" });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const ml = 38;
  const mr = 38;
  const usable = pageW - ml - mr;
  const MM_TO_PT = 2.8346;

  const currency = (meta.currency || "SAR").trim().toUpperCase() || "SAR";
  const qtyUnit = (piDetails.qtyUnit || "MTS").trim() || "MTS";
  const rateUnit = (piDetails.rateUnit || `${currency} / MT`).trim();
  const total = calcPiTotal(items);
  const words = formatPiAmountInWords(total, currency, meta.amountInWords);

  const cleanLogo = logo ? await removeTransparency(logo) : null;
  const cleanSig = signature ? await removeTransparency(signature) : null;
  const cleanStamp = stamp ? await removeTransparency(stamp) : null;

  let y = 32;

  // Top Logo / Company Header
  let headerBottomY = y;
  if (cleanLogo) {
    const lw = Math.min(logoWidth * MM_TO_PT, 170);
    const lh = Math.min(logoHeight * MM_TO_PT, 54);
    try {
      doc.addImage(cleanLogo, getImageFormat(cleanLogo), ml, y, lw, lh);
      headerBottomY = Math.max(headerBottomY, y + lh + 6);
    } catch {}
  } else if (!palette.bannerHeader) {
    doc.setFont("helvetica", "bold");
    doc.setFontSize(14);
    doc.setTextColor(...palette.accentRgb);
    doc.text((seller.name || "YOUR COMPANY NAME").toUpperCase(), ml, y + 14);
    headerBottomY = Math.max(headerBottomY, y + 24);
  }

  const rightMeta = [
    seller.trn ? `C.R. / TRN: ${seller.trn}` : "",
    seller.contact ? `Tel: ${seller.contact}` : "",
    seller.email || "",
  ].filter(Boolean);
  if (rightMeta.length > 0) {
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(75, 85, 99);
    let ry = y + 8;
    rightMeta.forEach((line) => {
      doc.text(line, pageW - mr, ry, { align: "right" });
      ry += 10;
    });
    headerBottomY = Math.max(headerBottomY, ry + 4);
  }

  y = Math.max(headerBottomY, y + 12);

  // PROFORMA INVOICE Banner + Meta Bar
  const bannerH = 22;
  const metaBarH = 20;
  doc.setDrawColor(...palette.borderRgb);
  doc.setLineWidth(0.75);
  doc.setFillColor(...(palette.bannerHeader ? palette.headerBgRgb : palette.boxHeadBgRgb));
  doc.rect(ml, y, usable, bannerH, "FD");
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(...palette.titleColorRgb);
  doc.text((titleText || "PROFORMA INVOICE").toUpperCase(), ml + usable / 2, y + 14.5, { align: "center" });

  y += bannerH;
  const c1 = usable * 0.15;
  const c2 = usable * 0.43;
  const c3 = usable * 0.17;
  const c4 = usable * 0.25;
  doc.setFillColor(...palette.boxHeadBgRgb);
  doc.rect(ml, y, c1, metaBarH, "FD");
  doc.rect(ml + c1, y, c2, metaBarH, "D");
  doc.rect(ml + c1 + c2, y, c3, metaBarH, "FD");
  doc.rect(ml + c1 + c2 + c3, y, c4, metaBarH, "D");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(17, 24, 39);
  doc.text("Invoice No", ml + 6, y + 13);
  doc.text(meta.invoiceNo || "—", ml + c1 + 6, y + 13);
  doc.text("Issue Date", ml + c1 + c2 + 6, y + 13);
  doc.text(fmtDate(meta.date) || "—", ml + c1 + c2 + c3 + 6, y + 13);

  y += metaBarH + 8;

  // INVOICE TO :- & SELLER :-
  const colW = usable / 2;
  const buyerTitle = buyer.name
    ? buyer.name.toUpperCase().startsWith("M/S")
      ? buyer.name
      : `M/s ${buyer.name}`
    : "—";
  const leftLines = [
    { text: "INVOICE TO :-", bold: true, accent: true },
    { text: buyerTitle, bold: true },
    ...(buyer.addr1 ? [{ text: buyer.addr1 }] : []),
    ...(buyer.addr2 ? [{ text: buyer.addr2 }] : []),
    ...(buyer.trn ? [{ text: `TRN / C.R.: ${buyer.trn}` }] : []),
    ...((buyer.contact || buyer.email)
      ? [{ text: [buyer.contact ? `Tel: ${buyer.contact}` : "", buyer.email || ""].filter(Boolean).join(" | ") }]
      : []),
  ];
  const rightLines = [
    { text: "SELLER :-", bold: true, accent: true },
    { text: seller.name || "—", bold: true },
    ...(seller.addr1 ? [{ text: seller.addr1 }] : []),
    ...(seller.addr2 ? [{ text: seller.addr2 }] : []),
    ...(seller.trn ? [{ text: `C.R. / TRN: ${seller.trn}` }] : []),
    ...((seller.contact || seller.email)
      ? [{ text: [seller.contact ? `Tel: ${seller.contact}` : "", seller.email || ""].filter(Boolean).join(" | ") }]
      : []),
  ];

  doc.setFontSize(8.5);
  const lWrapped = leftLines.flatMap((it) =>
    doc.splitTextToSize(it.text, colW - 14).map((line) => ({ line, bold: !!it.bold, accent: !!it.accent }))
  );
  const rWrapped = rightLines.flatMap((it) =>
    doc.splitTextToSize(it.text, colW - 14).map((line) => ({ line, bold: !!it.bold, accent: !!it.accent }))
  );
  const partyBoxH = Math.max(lWrapped.length, rWrapped.length, 3) * 11.5 + 12;

  doc.setDrawColor(...palette.borderRgb);
  doc.rect(ml, y, usable, partyBoxH, "D");
  doc.line(ml + colW, y, ml + colW, y + partyBoxH);

  let py = y + 13;
  lWrapped.forEach(({ line, bold, accent }) => {
    doc.setFont("helvetica", bold ? "bold" : "normal");
    doc.setFontSize(accent ? 8.2 : bold ? 8.8 : 8.3);
    doc.setTextColor(...(accent ? palette.accentRgb : [17, 24, 39]));
    doc.text(line, ml + 7, py);
    py += 11.5;
  });

  py = y + 13;
  rWrapped.forEach(({ line, bold, accent }) => {
    doc.setFont("helvetica", bold ? "bold" : "normal");
    doc.setFontSize(accent ? 8.2 : bold ? 8.8 : 8.3);
    doc.setTextColor(...(accent ? palette.accentRgb : [17, 24, 39]));
    doc.text(line, ml + colW + 7, py);
    py += 11.5;
  });

  y += partyBoxH + 10;

  // Items Table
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

  const bodyRows = [
    ...tableRows,
    [
      {
        content: `TOTAL IN ${currency}:`,
        colSpan: 4,
        styles: { halign: "right", fontStyle: "bold", fillColor: palette.boxHeadBgRgb },
      },
      {
        content: money(total),
        styles: { halign: "right", fontStyle: "bold", fillColor: palette.boxHeadBgRgb, fontSize: 9.2 },
      },
    ],
  ];
  if (words) {
    bodyRows.push([
      {
        content: words,
        colSpan: 5,
        styles: { halign: "left", fontStyle: "bold", fillColor: palette.accentSoftRgb },
      },
    ]);
  }

  autoTable(doc, {
    startY: y,
    margin: { left: ml, right: mr },
    head: [
      [
        "No.",
        "Description",
        `Quantity\nin ${qtyUnit}`,
        `Rate\n(${rateUnit})`,
        `Amount\n(${currency})`,
      ],
    ],
    body: bodyRows,
    theme: "grid",
    headStyles: {
      fillColor: palette.tableHeadBgRgb,
      textColor: palette.tableHeadTextRgb,
      fontStyle: "bold",
      fontSize: 8.5,
      halign: "center",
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
      lineWidth: 0.65,
      cellPadding: 5,
    },
  });

  y = doc.lastAutoTable.finalY + 10;

  // TERMS & INSTRUCTIONS
  const termsList = (Array.isArray(piTerms) ? piTerms : []).filter((t) => String(t || "").trim());
  if (termsList.length > 0) {
    autoTable(doc, {
      startY: y,
      margin: { left: ml, right: mr },
      head: [[{ content: "TERMS & INSTRUCTIONS", colSpan: 2, styles: { halign: "left", textColor: palette.accentRgb, fillColor: palette.boxHeadBgRgb } }]],
      body: termsList.map((term, idx) => [String(idx + 1), term]),
      theme: "grid",
      columnStyles: {
        0: { cellWidth: 28, halign: "center", fontStyle: "bold" },
        1: { cellWidth: "auto" },
      },
      styles: {
        font: "helvetica",
        fontSize: 8.2,
        textColor: [17, 24, 39],
        lineColor: palette.borderRgb,
        lineWidth: 0.65,
        cellPadding: 4,
      },
    });
    y = doc.lastAutoTable.finalY + 10;
  }

  // BANK DETAILS
  const bankRows = [
    ["Bank", piBank.bankName || ""],
    ["Address", piBank.bankAddress || ""],
    ["Account No.", piBank.accountNo || ""],
    ["SWIFT Code", piBank.swiftCode || ""],
    ["IBAN", piBank.iban || ""],
  ].filter(([, val]) => val && val.trim());

  if (bankRows.length > 0) {
    autoTable(doc, {
      startY: y,
      margin: { left: ml, right: mr },
      head: [[{ content: "BANK DETAILS", colSpan: 2, styles: { halign: "left", textColor: palette.accentRgb, fillColor: palette.boxHeadBgRgb } }]],
      body: bankRows,
      theme: "grid",
      columnStyles: {
        0: { cellWidth: 115, fontStyle: "bold", fillColor: palette.boxHeadBgRgb },
        1: { cellWidth: "auto" },
      },
      styles: {
        font: "helvetica",
        fontSize: 8.2,
        textColor: [17, 24, 39],
        lineColor: palette.borderRgb,
        lineWidth: 0.65,
        cellPadding: 4.5,
      },
    });
    y = doc.lastAutoTable.finalY + 12;
  }

  // Signature & Stamp Box
  const sigImgH = Math.max(cleanSig ? sigHeight * MM_TO_PT : 0, cleanStamp ? stampHeight * MM_TO_PT : 0, 28);
  const sigBoxH = 38 + Math.min(sigImgH, 48) + 18;
  if (y + sigBoxH > pageH - 34) {
    doc.addPage();
    y = 38;
  }

  doc.setDrawColor(...palette.borderRgb);
  doc.setLineWidth(0.65);
  doc.rect(ml, y, usable, sigBoxH, "D");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(17, 24, 39);
  doc.text("Regards,", ml + 10, y + 14);
  doc.text(seller.name || "Company Name", ml + 10, y + 26);

  const imgY = y + 32;
  if (cleanSig) {
    const sw = Math.min(sigWidth * MM_TO_PT, 110);
    const sh = Math.min(sigHeight * MM_TO_PT, 45);
    try { doc.addImage(cleanSig, getImageFormat(cleanSig), ml + 10, imgY, sw, sh); } catch {}
  }
  if (cleanStamp) {
    const stw = Math.min(stampWidth * MM_TO_PT, 110);
    const sth = Math.min(stampHeight * MM_TO_PT, 45);
    try { doc.addImage(cleanStamp, getImageFormat(cleanStamp), pageW - mr - stw - 14, imgY, stw, sth); } catch {}
  }

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8);
  doc.setTextColor(17, 24, 39);
  doc.text("Authorized Signatory", ml + 10, y + sigBoxH - 8);
  doc.setFont("helvetica", "italic");
  doc.setTextColor(107, 114, 128);
  doc.text("Company Stamp", pageW - mr - 10, y + sigBoxH - 8, { align: "right" });

  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(7.5);
    doc.setTextColor(107, 114, 128);
    doc.text(`${seller.name || "Company"} — Proforma Invoice`, ml, pageH - 18);
    doc.text(`Page ${p} of ${totalPages}`, pageW - mr, pageH - 18, { align: "right" });
  }

  const filename = `PI-${(meta.invoiceNo || "ProformaInvoice").replace(/[/\\?%*:|"<>]/g, "-")}.pdf`;
  doc.save(filename);
  return filename;
}

/* ------------------------------------------------------------------ */
/* Exported PI_THEMES Registry                                         */
/* ------------------------------------------------------------------ */

function makePreview(palette) {
  return function PiThemePreview(props) {
    return <ProformaInvoicePreview {...props} palette={palette} />;
  };
}

export const PI_THEMES = Object.values(PI_PALETTES).map((palette) => ({
  id: palette.id,
  name: palette.name,
  swatch: palette.swatch,
  preview: makePreview(palette),
  pdf: (piData) => generatePiPdfWithPalette(palette, piData),
}));

export const getPiTheme = (id) =>
  PI_THEMES.find((t) => t.id === id) || PI_THEMES[0];
