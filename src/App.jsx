import { useState, useRef, useMemo, useEffect } from "react";
import { numToWords } from "./pdfGenerator";
import { INVOICE_THEMES, PACKING_THEMES, getInvoiceTheme, getPackingTheme } from "./themes";
import { PO_THEMES, getPoTheme } from "./poThemes";
import { SO_THEMES, getSoTheme } from "./soThemes";
import { PI_THEMES, getPiTheme } from "./piThemes";
import ManagementMenu from "./ManagementModals";
import AuthPage from "./AuthPage";
import { auth, onAuthStateChanged, db } from "./firebase";
import { doc, onSnapshot, setDoc, updateDoc, deleteField } from "firebase/firestore";
import { recordAuditLog } from "./auditService";
import LogHistoryView from "./LogHistoryView";
import { compressImage, optimizeStoredImages, cleanupLocalStorageQuota } from "./imageUtils";
import {
  CUSTOM_TAX_TYPE,
  DEFAULT_CUSTOM_TAX_LABEL,
  hasTaxInfo,
  partyFrom,
  resolveTaxType,
  taxNumber,
  taxText,
} from "./taxUtils";
import "./App.css";

// User-scoped localStorage helpers (UID is set inside App component via _uid)
function uGet(key) { try { return localStorage.getItem(_uid + "_" + key); } catch { return null; } }
function uSet(key, val) { try { localStorage.setItem(_uid + "_" + key, val); } catch {} }
function uRemove(key) { try { localStorage.removeItem(_uid + "_" + key); } catch {} }

const money = (n) =>
  (isNaN(n) ? 0 : n).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

const BORDER = "1.5px solid #000";

const td = (extra) => ({
  border: BORDER,
  padding: "5px 6px",
  fontSize: 10.5,
  verticalAlign: "middle",
  borderRadius: 2,
  ...extra,
});

// Join multi-line values into a single continuous line (e.g. "Area\nU.A.E" -> "Area, U.A.E")
const inlineJoin = (s) => (s || "").replace(/\s*\n\s*/g, ", ");

// Borderless cell for SELLER / BUYER / NOTIFY PARTY sections (heading highlight only)
const tdn = (extra) => td({ border: "none", ...extra });

// These are re-initialized inside App() with the user UID
let _uid = "anon";
function _key(raw) { return _uid + "_" + raw; }

// Tracks localStorage keys whose local writes have NOT yet been confirmed by
// Firestore. A stale snapshot must never overwrite these keys, otherwise new
// local data (e.g. a just-added customer) gets silently "auto-removed".
const localDirty = {};

function loadHistory() {
  try {
    const raw = localStorage.getItem(_key("easyinvoice_history"));
    if (!raw) return [];
    let list = JSON.parse(raw);
    if (!Array.isArray(list)) list = [];

    // Filter out corrupted or completely blank ghost entries
    list = list.filter((item) => {
      if (!item) return false;
      const invNo = (item.meta?.invoiceNo || "").trim();
      const buyer = (item.buyer?.name || "").trim();
      const hasItems = Array.isArray(item.items) && item.items.some((it) => it && (it.desc || it.qty || it.rate));
      return Boolean(invNo || buyer || hasItems);
    });

    // Clean up large base64 images from legacy history to free localStorage space
    let needsClean = false;
    const cleanedList = list.map((item) => {
      if (item && (item.logo || item.signature || item.stamp)) {
        needsClean = true;
        const { logo: _logo, signature: _signature, stamp: _stamp, ...rest } = item;
        return rest;
      }
      return item;
    });

    if (needsClean) {
      try {
        localStorage.setItem(_key("easyinvoice_history"), JSON.stringify(cleanedList));
      } catch {}
      return cleanedList;
    }
    return list;
  } catch {
    return [];
  }
}

function saveToHistory(invoice) {
  const newInvNo = (invoice.meta?.invoiceNo || "").trim();
  const newBuyerName = (invoice.buyer?.name || "").trim();
  const hasItems = Array.isArray(invoice.items) && invoice.items.some((it) => it && (it.desc || it.qty || it.rate));

  // Reject completely blank invoices (prevent ghost rows)
  if (!newInvNo && !newBuyerName && !hasItems) {
    return false;
  }

  const list = loadHistory();
  const dupIdx = newInvNo
    ? list.findIndex((inv) => {
        const invNo = (inv.meta?.invoiceNo || "").trim();
        return invNo && invNo.toLowerCase() === newInvNo.toLowerCase();
      })
    : -1;

  // Strip large base64 image data to prevent QuotaExceededError in localStorage
  const { logo: _logo, signature: _signature, stamp: _stamp, ...cleanInvoice } = invoice;
  const itemToStore = { ...cleanInvoice, savedAt: new Date().toISOString() };

  if (dupIdx !== -1) {
    list[dupIdx] = itemToStore;
  } else {
    list.unshift(itemToStore);
  }

  const trimmedList = list.slice(0, 50);

  try {
    localStorage.setItem(_key("easyinvoice_history"), JSON.stringify(trimmedList));
  } catch (storageErr) {
    console.warn("localStorage quota exceeded in saveToHistory, running quota recovery:", storageErr);
    try {
      cleanupLocalStorageQuota(_uid);
      localStorage.setItem(_key("easyinvoice_history"), JSON.stringify(trimmedList));
    } catch (retryErr) {
      console.warn("localStorage write failed after recovery:", retryErr);
    }
  }

  // Direct sync to Firestore so data is 100% saved in the cloud regardless of localStorage status
  const currentUser = auth.currentUser;
  if (currentUser?.uid && currentUser.uid !== "anon") {
    const docRef = doc(db, "user_data", currentUser.uid);
    setDoc(docRef, { easyinvoice_history: trimmedList }, { merge: true }).catch((err) => {
      console.warn("Firestore direct history save warning:", err);
    });
  }

  // Audit Logging
  try {
    const subTotal = (cleanInvoice.items || []).reduce((acc, it) => acc + ((parseFloat(it.qty) || 0) * (parseFloat(it.rate) || 0)), 0);
    const vatAmount = subTotal * ((parseFloat(cleanInvoice.vatPercent) || 0) / 100);
    const totalAmount = (subTotal + vatAmount).toFixed(2);
    recordAuditLog({
      entityType: "Invoice",
      entityId: newInvNo || "DRAFT",
      status: dupIdx !== -1 ? "Modified" : "Created",
      details: {
        customerName: cleanInvoice.buyer?.name || "",
        totalAmount,
        currency: cleanInvoice.meta?.currency || "",
        itemsCount: (cleanInvoice.items || []).length,
        source: dupIdx !== -1 ? "Invoice Overwrite / Save" : "Invoice Creation / Save",
      },
    });
  } catch (auditErr) {
    console.warn("Audit logging interceptor warning:", auditErr);
  }

  return true;
}

function loadPackingHistory() {
  try {
    const raw = localStorage.getItem(_key("easyinvoice_packinghistory"));
    if (!raw) return [];
    let list = JSON.parse(raw);
    if (!Array.isArray(list)) list = [];
    return list.filter((item) => {
      if (!item) return false;
      const invNo = (item.meta?.invoiceNo || "").trim();
      const buyer = (item.buyer?.name || "").trim();
      const hasItems = Array.isArray(item.packingItems) && item.packingItems.length > 0;
      return Boolean(invNo || buyer || hasItems);
    });
  } catch {
    return [];
  }
}

function saveToPackingHistory(packList) {
  const newInvNo = (packList.meta?.invoiceNo || "").trim();
  const buyerName = (packList.buyer?.name || "").trim();
  const hasItems = Array.isArray(packList.packingItems) && packList.packingItems.length > 0;

  if (!newInvNo && !buyerName && !hasItems) {
    return false;
  }

  const list = loadPackingHistory();
  const dupIdx = newInvNo
    ? list.findIndex((item) => {
        const invNo = (item.meta?.invoiceNo || "").trim();
        return invNo && invNo.toLowerCase() === newInvNo.toLowerCase();
      })
    : -1;

  const { logo: _logo, signature: _signature, stamp: _stamp, ...cleanPackList } = packList;
  const itemToStore = { ...cleanPackList, savedAt: new Date().toISOString() };

  if (dupIdx !== -1) {
    list[dupIdx] = itemToStore;
  } else {
    list.unshift(itemToStore);
  }

  const trimmedList = list.slice(0, 50);

  try {
    localStorage.setItem(_key("easyinvoice_packinghistory"), JSON.stringify(trimmedList));
  } catch (storageErr) {
    console.warn("localStorage quota exceeded in saveToPackingHistory:", storageErr);
    try {
      cleanupLocalStorageQuota(_uid);
      localStorage.setItem(_key("easyinvoice_packinghistory"), JSON.stringify(trimmedList));
    } catch {}
  }

  const currentUser = auth.currentUser;
  if (currentUser?.uid && currentUser.uid !== "anon") {
    const docRef = doc(db, "user_data", currentUser.uid);
    setDoc(docRef, { easyinvoice_packinghistory: trimmedList }, { merge: true }).catch((err) => {
      console.warn("Firestore direct packing save warning:", err);
    });
  }

  // Audit Logging
  try {
    recordAuditLog({
      entityType: "Packing List",
      entityId: newInvNo || "DRAFT",
      status: dupIdx !== -1 ? "Modified" : "Created",
      details: {
        customerName: cleanPackList.buyer?.name || "",
        itemsCount: (cleanPackList.packingItems || []).length,
        source: dupIdx !== -1 ? "Packing List Overwrite / Save" : "Packing List Creation / Save",
      },
    });
  } catch (auditErr) {
    console.warn("Audit logging interceptor warning:", auditErr);
  }

  return true;
}

const DEFAULT_PO_DETAILS = {
  deliveryTerms: "",
  portOfLoading: "",
  portOfDischarge: "",
  origin: "",
  shipment: "",
  qtyUnit: "MTS",
  rateUnit: "",
};

const DEFAULT_PO_TERMS = [
  "Payment Terms: Advance.",
  "Origin: As specified above.",
  "Quantity of Containers: As per shipment details.",
  "Port of Loading: As specified above.",
  "Port of Discharge: As specified above.",
  "Shipment: 40 ft HC containers.",
  "Delivery Terms: As specified above.",
  "Payload: Container within payload capacity.",
  "Inspection of Material: By Buyer side.",
];

const DEFAULT_PO_BANK = {
  bankName: "",
  bankAddress: "",
  accountNo: "",
  swiftCode: "",
};

function loadPOHistory() {
  try {
    const raw = localStorage.getItem(_key("easyinvoice_pohistory"));
    if (!raw) return [];
    let list = JSON.parse(raw);
    if (!Array.isArray(list)) list = [];
    return list.filter((item) => {
      if (!item) return false;
      const poNo = (item.meta?.invoiceNo || "").trim();
      const vendor = (item.buyer?.name || "").trim();
      const hasItems = Array.isArray(item.items) && item.items.some((it) => it && (it.description || it.qty || it.rate));
      return Boolean(poNo || vendor || hasItems);
    });
  } catch {
    return [];
  }
}

function saveToPOHistory(poData) {
  const newPoNo = (poData.meta?.invoiceNo || "").trim();
  const vendorName = (poData.buyer?.name || "").trim();
  const hasItems = Array.isArray(poData.items) && poData.items.some((it) => it && (it.description || it.qty || it.rate));

  if (!newPoNo && !vendorName && !hasItems) {
    return false;
  }

  const list = loadPOHistory();
  const dupIdx = newPoNo
    ? list.findIndex((item) => {
        const poNo = (item.meta?.invoiceNo || "").trim();
        return poNo && poNo.toLowerCase() === newPoNo.toLowerCase();
      })
    : -1;

  const { logo: _logo, signature: _signature, stamp: _stamp, ...cleanPo } = poData;
  const itemToStore = { ...cleanPo, savedAt: new Date().toISOString() };

  if (dupIdx !== -1) {
    list[dupIdx] = itemToStore;
  } else {
    list.unshift(itemToStore);
  }

  const trimmedList = list.slice(0, 50);

  try {
    localStorage.setItem(_key("easyinvoice_pohistory"), JSON.stringify(trimmedList));
  } catch (storageErr) {
    console.warn("localStorage quota exceeded in saveToPOHistory:", storageErr);
    try {
      cleanupLocalStorageQuota(_uid);
      localStorage.setItem(_key("easyinvoice_pohistory"), JSON.stringify(trimmedList));
    } catch {}
  }

  const currentUser = auth.currentUser;
  if (currentUser?.uid && currentUser.uid !== "anon") {
    const docRef = doc(db, "user_data", currentUser.uid);
    setDoc(docRef, { easyinvoice_pohistory: trimmedList }, { merge: true }).catch((err) => {
      console.warn("Firestore direct PO save warning:", err);
    });
  }

  // Audit Logging
  try {
    const totalAmt = (cleanPo.items || []).reduce(
      (s, it) => s + (parseFloat(it?.qty) || 0) * (parseFloat(it?.rate) || 0),
      0
    );
    recordAuditLog({
      entityType: "Purchase Order",
      entityId: newPoNo || "DRAFT",
      status: dupIdx !== -1 ? "Modified" : "Created",
      details: {
        customerName: cleanPo.buyer?.name || "",
        totalAmount: totalAmt.toFixed(2),
        currency: cleanPo.meta?.currency || "SAR",
        itemsCount: (cleanPo.items || []).length,
        source: dupIdx !== -1 ? "Purchase Order Overwrite / Save" : "Purchase Order Creation / Save",
      },
    });
  } catch (auditErr) {
    console.warn("Audit logging interceptor warning:", auditErr);
  }

  return true;
}

const DEFAULT_SO_DETAILS = {
  deliveryTerms: "",
  portOfLoading: "",
  portOfDischarge: "",
  origin: "",
  shipment: "",
  qtyUnit: "MTS",
  rateUnit: "",
};

const DEFAULT_SO_TERMS = [
  "Payment Terms: Advance / TT as agreed.",
  "Origin: As specified above.",
  "Quantity of Containers: As per shipment details.",
  "Port of Loading: As specified above.",
  "Port of Discharge: As specified above.",
  "Shipment: 40 ft HC containers.",
  "Delivery Terms: As specified above.",
  "Validity: This Sales Order is valid for 7 days from the date of issue.",
  "Inspection: Pre-shipment inspection at loading port if required.",
];

const DEFAULT_SO_BANK = {
  bankName: "",
  bankAddress: "",
  accountNo: "",
  swiftCode: "",
};

function loadSOHistory() {
  try {
    const raw = localStorage.getItem(_key("easyinvoice_sohistory"));
    if (!raw) return [];
    let list = JSON.parse(raw);
    if (!Array.isArray(list)) list = [];
    return list.filter((item) => {
      if (!item) return false;
      const soNo = (item.meta?.invoiceNo || "").trim();
      const buyer = (item.buyer?.name || "").trim();
      const hasItems = Array.isArray(item.items) && item.items.some((it) => it && (it.description || it.qty || it.rate));
      return Boolean(soNo || buyer || hasItems);
    });
  } catch {
    return [];
  }
}

function saveToSOHistory(soData) {
  const newSoNo = (soData.meta?.invoiceNo || "").trim();
  const buyerName = (soData.buyer?.name || "").trim();
  const hasItems = Array.isArray(soData.items) && soData.items.some((it) => it && (it.description || it.qty || it.rate));

  if (!newSoNo && !buyerName && !hasItems) {
    return false;
  }

  const list = loadSOHistory();
  const dupIdx = newSoNo
    ? list.findIndex((item) => {
        const soNo = (item.meta?.invoiceNo || "").trim();
        return soNo && soNo.toLowerCase() === newSoNo.toLowerCase();
      })
    : -1;

  const { logo: _logo, signature: _signature, stamp: _stamp, ...cleanSo } = soData;
  const itemToStore = { ...cleanSo, savedAt: new Date().toISOString() };

  if (dupIdx !== -1) {
    list[dupIdx] = itemToStore;
  } else {
    list.unshift(itemToStore);
  }

  const trimmedList = list.slice(0, 50);

  try {
    localStorage.setItem(_key("easyinvoice_sohistory"), JSON.stringify(trimmedList));
  } catch (storageErr) {
    console.warn("localStorage quota exceeded in saveToSOHistory:", storageErr);
    try {
      cleanupLocalStorageQuota(_uid);
      localStorage.setItem(_key("easyinvoice_sohistory"), JSON.stringify(trimmedList));
    } catch {}
  }

  const currentUser = auth.currentUser;
  if (currentUser?.uid && currentUser.uid !== "anon") {
    const docRef = doc(db, "user_data", currentUser.uid);
    setDoc(docRef, { easyinvoice_sohistory: trimmedList }, { merge: true }).catch((err) => {
      console.warn("Firestore direct SO save warning:", err);
    });
  }

  // Audit Logging
  try {
    const totalAmt = (cleanSo.items || []).reduce(
      (s, it) => s + (parseFloat(it?.qty) || 0) * (parseFloat(it?.rate) || 0),
      0
    );
    recordAuditLog({
      entityType: "Sales Order",
      entityId: newSoNo || "DRAFT",
      status: dupIdx !== -1 ? "Modified" : "Created",
      details: {
        customerName: cleanSo.buyer?.name || "",
        totalAmount: totalAmt.toFixed(2),
        currency: cleanSo.meta?.currency || "USD",
        itemsCount: (cleanSo.items || []).length,
        source: dupIdx !== -1 ? "Sales Order Overwrite / Save" : "Sales Order Creation / Save",
      },
    });
  } catch (auditErr) {
    console.warn("Audit logging interceptor warning:", auditErr);
  }

  return true;
}

const DEFAULT_PI_DETAILS = {
  qtyUnit: "MTS",
  rateUnit: "",
};

const DEFAULT_PI_TERMS = [
  "Payment terms: Advance",
  "Origin: Saudi Arabia.",
  "4 containers will be delivered",
  "Port of loading: Jeddah.",
  "Port of discharge: Karachi",
  "Shipment: 40 ft HC containers.",
  "Delivery Terms: CNF Karachi",
  "Container within Payload capacity",
  "Inspection of material: By Buyer side",
];

const DEFAULT_PI_BANK = {
  bankName: "",
  bankAddress: "",
  accountNo: "",
  swiftCode: "",
  iban: "",
};

function loadPIHistory() {
  try {
    const raw = localStorage.getItem(_key("easyinvoice_pihistory"));
    if (!raw) return [];
    let list = JSON.parse(raw);
    if (!Array.isArray(list)) list = [];
    return list.filter((item) => {
      if (!item) return false;
      const piNo = (item.meta?.invoiceNo || "").trim();
      const buyer = (item.buyer?.name || "").trim();
      const hasItems = Array.isArray(item.items) && item.items.some((it) => it && (it.description || it.qty || it.rate));
      return Boolean(piNo || buyer || hasItems);
    });
  } catch {
    return [];
  }
}

function saveToPIHistory(piData) {
  const newPiNo = (piData.meta?.invoiceNo || "").trim();
  const buyerName = (piData.buyer?.name || "").trim();
  const hasItems = Array.isArray(piData.items) && piData.items.some((it) => it && (it.description || it.qty || it.rate));

  if (!newPiNo && !buyerName && !hasItems) {
    return false;
  }

  const list = loadPIHistory();
  const dupIdx = newPiNo
    ? list.findIndex((item) => {
        const piNo = (item.meta?.invoiceNo || "").trim();
        return piNo && piNo.toLowerCase() === newPiNo.toLowerCase();
      })
    : -1;

  const { logo: _logo, signature: _signature, stamp: _stamp, ...cleanPi } = piData;
  const itemToStore = { ...cleanPi, savedAt: new Date().toISOString() };

  if (dupIdx !== -1) {
    list[dupIdx] = itemToStore;
  } else {
    list.unshift(itemToStore);
  }

  const trimmedList = list.slice(0, 50);

  try {
    localStorage.setItem(_key("easyinvoice_pihistory"), JSON.stringify(trimmedList));
  } catch (storageErr) {
    console.warn("localStorage quota exceeded in saveToPIHistory:", storageErr);
    try {
      cleanupLocalStorageQuota(_uid);
      localStorage.setItem(_key("easyinvoice_pihistory"), JSON.stringify(trimmedList));
    } catch {}
  }

  const currentUser = auth.currentUser;
  if (currentUser?.uid && currentUser.uid !== "anon") {
    const docRef = doc(db, "user_data", currentUser.uid);
    setDoc(docRef, { easyinvoice_pihistory: trimmedList }, { merge: true }).catch((err) => {
      console.warn("Firestore direct PI save warning:", err);
    });
  }

  // Audit Logging
  try {
    const totalAmt = (cleanPi.items || []).reduce(
      (s, it) => s + (parseFloat(it?.qty) || 0) * (parseFloat(it?.rate) || 0),
      0
    );
    recordAuditLog({
      entityType: "Proforma Invoice",
      entityId: newPiNo || "DRAFT",
      status: dupIdx !== -1 ? "Modified" : "Created",
      details: {
        customerName: cleanPi.buyer?.name || "",
        totalAmount: totalAmt.toFixed(2),
        currency: cleanPi.meta?.currency || "SAR",
        itemsCount: (cleanPi.items || []).length,
        source: dupIdx !== -1 ? "Proforma Invoice Overwrite / Save" : "Proforma Invoice Creation / Save",
      },
    });
  } catch (auditErr) {
    console.warn("Audit logging interceptor warning:", auditErr);
  }

  return true;
}


function loadList(key) {
  try { return JSON.parse(localStorage.getItem(_key(key))) || []; } catch { return []; }
}

function field(label, value, onChange, placeholder, small, listId, disabled) {
  return (
    <label style={{ display: "block", marginBottom: 8, opacity: disabled ? 0.7 : 1 }}>
      <span
        style={{
          fontSize: 11,
          color: "#6b6b6b",
          fontWeight: 600,
          letterSpacing: 0.3,
        }}
      >
        {label} {disabled && "(Change in Menu)"}
      </span>
      <input
        value={value}
        placeholder={placeholder}
        list={listId}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        style={{
          display: "block",
          width: "100%",
          marginTop: 3,
          padding: small ? "5px 7px" : "7px 8px",
          fontSize: 13,
          border: "1px solid #d4d4d4",
          borderRadius: 5,
          outline: "none",
          fontFamily: "inherit",
          boxSizing: "border-box",
          backgroundColor: disabled ? "#f5f5f5" : "#fff",
          cursor: disabled ? "not-allowed" : "text",
        }}
      />
    </label>
  );
}

function taxField(taxType, taxLabelValue, taxValue, onTypeChange, onLabelChange, onValueChange) {
  const currentType = resolveTaxType({ taxType });
  const isCustom = currentType === CUSTOM_TAX_TYPE;
  const currentLabel = isCustom
    ? (taxLabelValue || "").trim() || DEFAULT_CUSTOM_TAX_LABEL
    : currentType;
  const modeOptions = [
    { value: "GST", label: "GST" },
    { value: "TRN", label: "TRN" },
    { value: CUSTOM_TAX_TYPE, label: "Other" },
  ];
  return (
    <div style={{ marginBottom: 8 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 3 }}>
        <span style={{ fontSize: 11, color: "#6b6b6b", fontWeight: 600, letterSpacing: 0.3 }}>
          {currentLabel}
        </span>
        <div style={{ display: "inline-flex", background: "#eee", borderRadius: 4, padding: 1 }}>
          {modeOptions.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => onTypeChange(opt.value)}
              style={{
                border: "none",
                padding: "2px 7px",
                fontSize: 10,
                fontWeight: 700,
                borderRadius: 3,
                cursor: "pointer",
                background: currentType === opt.value ? "#1c1c1c" : "transparent",
                color: currentType === opt.value ? "#fff" : "#666",
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
      {isCustom && (
        <input
          value={taxLabelValue || ""}
          placeholder="Tax type (e.g. NTN, VAT)"
          onChange={(e) => onLabelChange(e.target.value)}
          style={{
            display: "block",
            width: "100%",
            padding: "5px 8px",
            marginBottom: 4,
            fontSize: 12,
            border: "1px solid #d4d4d4",
            borderRadius: 5,
            outline: "none",
            fontFamily: "inherit",
            boxSizing: "border-box",
            backgroundColor: "#fff",
          }}
        />
      )}
      <input
        value={taxValue || ""}
        placeholder={`Enter ${currentLabel} number`}
        onChange={(e) => onValueChange(e.target.value)}
        style={{
          display: "block",
          width: "100%",
          padding: "7px 8px",
          fontSize: 13,
          border: "1px solid #d4d4d4",
          borderRadius: 5,
          outline: "none",
          fontFamily: "inherit",
          boxSizing: "border-box",
          backgroundColor: "#fff",
        }}
      />
    </div>
  );
}

function CustomerDropdown({ value, onChange, onAddNew, onSelect }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const ref = useRef(null);
  const customers = loadList("easyinvoice_customers");
  const filtered = customers.filter((c) =>
    !search || c.name?.toLowerCase().includes(search.toLowerCase()) ||
    c.contact?.toLowerCase().includes(search.toLowerCase()) ||
    c.email?.toLowerCase().includes(search.toLowerCase())
  );

  useEffect(() => {
    if (!open) return;
    const handler = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  return (
    <label ref={ref} style={{ display: "block", marginBottom: 8, position: "relative" }}>
      <span style={{ fontSize: 11, color: "#6b6b6b", fontWeight: 600, letterSpacing: 0.3 }}>Name</span>
      <input value={value} onChange={(e) => {
        const val = e.target.value;
        onChange(val);
        setOpen(true);
        setSearch(val);
        const exactMatch = customers.find(c => c.name?.toLowerCase() === val.toLowerCase());
        if (exactMatch && onSelect) {
          onSelect(exactMatch);
        }
      }}
        onFocus={() => setOpen(true)}
        placeholder="Type or select customer"
        style={{ display: "block", width: "100%", marginTop: 3, padding: "7px 8px", fontSize: 13,
          border: "1px solid #d4d4d4", borderRadius: 5, outline: "none", fontFamily: "inherit", boxSizing: "border-box" }} />
      {open && (
        <div style={{ position: "absolute", top: "100%", left: 0, right: 0, zIndex: 100, background: "#fff",
          border: "1px solid #d4d4d4", borderRadius: 6, boxShadow: "0 4px 12px rgba(0,0,0,0.1)", maxHeight: 220, overflow: "auto", marginTop: 2 }}>
          <div style={{ padding: "6px 8px", borderBottom: "1px solid #eee" }}>
            <input autoFocus value={search} onChange={(e) => setSearch(e.target.value)}
              placeholder="Search customers…"
              style={{ width: "100%", padding: "5px 6px", fontSize: 12, border: "1px solid #ddd", borderRadius: 4, outline: "none", boxSizing: "border-box" }} />
          </div>
          {filtered.map((c, i) => (
            <div key={i} onMouseDown={() => { if (onSelect) { onSelect(c); } else { onChange(c.name); } setOpen(false); }}
              style={{ padding: "7px 10px", cursor: "pointer", borderBottom: "1px solid #f5f5f5", fontSize: 13 }}
              onMouseEnter={(e) => e.target.style.background = "#f0f0f0"}
              onMouseLeave={(e) => e.target.style.background = "#fff"}>
              <div style={{ fontWeight: 600 }}>{c.name}</div>
              <div style={{ fontSize: 11, color: "#888" }}>{c.contact ? c.contact + (c.email ? " · " : "") : ""}{c.email || ""}</div>
            </div>
          ))}
          {filtered.length === 0 && <div style={{ padding: "8px 10px", fontSize: 12, color: "#888" }}>No customers found</div>}
          <div onMouseDown={(e) => { e.preventDefault(); onAddNew && onAddNew(); setOpen(false); }}
            style={{ padding: "8px 10px", fontSize: 12, color: "#1a4fa0", cursor: "pointer", borderTop: "1px solid #eee", textAlign: "center", fontWeight: 600 }}>
            + Add new customer
          </div>
        </div>
      )}
    </label>
  );
}

function dateField(label, value, onChange) {
  return (
    <label style={{ display: "block", marginBottom: 8 }}>
      <span style={{ fontSize: 11, color: "#6b6b6b", fontWeight: 600, letterSpacing: 0.3 }}>{label}</span>
      <input type="date" value={value} onChange={(e) => onChange(e.target.value)}
        style={{ display: "block", width: "100%", marginTop: 3, padding: "6px 8px", fontSize: 13,
          border: "1px solid #d4d4d4", borderRadius: 5, outline: "none", fontFamily: "inherit", boxSizing: "border-box",
          colorScheme: "light", cursor: "pointer",
        }} />
    </label>
  );
}

function textArea(label, value, onChange, listId, placeholder) {
  return (
    <label style={{ display: "block", marginBottom: 8 }}>
      <span
        style={{
          fontSize: 11,
          color: "#6b6b6b",
          fontWeight: 600,
          letterSpacing: 0.3,
        }}
      >
        {label}
      </span>
      <textarea
        value={value}
        list={listId}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        rows={2}
        style={{
          display: "block",
          width: "100%",
          marginTop: 3,
          padding: "7px 8px",
          fontSize: 13,
          border: "1px solid #d4d4d4",
          borderRadius: 5,
          outline: "none",
          fontFamily: "inherit",
          resize: "vertical",
          boxSizing: "border-box",
        }}
      />
    </label>
  );
}

function Section({ title, children }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ marginBottom: open ? 22 : 0 }}>
      <div
        onClick={() => setOpen(!open)}
        style={{
          fontSize: 12,
          fontWeight: 700,
          textTransform: "uppercase",
          letterSpacing: 0.6,
          color: "#1c1c1c",
          borderBottom: "2px solid #1c1c1c",
          paddingBottom: 6,
          marginBottom: open ? 12 : 0,
          cursor: "pointer",
          userSelect: "none",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <span>{title}</span>
        <span style={{ fontSize: 14, transition: "transform 0.2s", transform: open ? "rotate(180deg)" : "rotate(0deg)" }}>
          ▼
        </span>
      </div>
      {open && <div style={{ paddingTop: 4 }}>{children}</div>}
    </div>
  );
}

const DEFAULT_SELLER = {
  name: "",
  addr1: "",
  addr2: "",
  trn: "",
  contactPerson: "",
  contact: "",
  email: "",
};

const DEFAULT_BUYER = {
  name: "",
  addr1: "",
  addr2: "",
  taxType: "GST",
  taxLabel: "",
  gst: "",
  trn: "",
  pan: "",
  contact: "",
  email: "",
};

const DEFAULT_NOTIFY_PARTY = {
  name: "",
  addr1: "",
  addr2: "",
  taxType: "GST",
  taxLabel: "",
  gst: "",
  trn: "",
  pan: "",
  email: "",
  contact: "",
};

const DEFAULT_META = {
  invoiceNo: "",
  refNo: "",
  date: new Date().toISOString().slice(0, 10),
  supplierPo: "",
  poDate: "",
  transportType: "",
  driverVessel: "",
  loadingAt: "",
  finalDestination: "",
  packing: "",
  paymentTerms: "",
  currency: "USD",
  subunit: "CENTS",
  originOfGoods: "",
  amountInWords: "",
};

const DEFAULT_BANK = {
  accName: "",
  bankName: "",
  accNo: "",
  iban: "",
  swift: "",
  address: "",
};

export default function App() {
  // ---------- ALL hooks must be before any early return ----------
  const [user, setUser] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);

  const [seller, setSeller] = useState(DEFAULT_SELLER);
  const [buyer, setBuyer] = useState(DEFAULT_BUYER);
  const [notifyParty, setNotifyParty] = useState(DEFAULT_NOTIFY_PARTY);
  const [containers, setContainers] = useState([]);
  const [meta, setMeta] = useState(DEFAULT_META);
  const [bank, setBank] = useState(DEFAULT_BANK);

  const [vatPercent, setVatPercent] = useState(0);
  const [advancePercent, setAdvancePercent] = useState(0);

  const [items, setItems] = useState([
    {
      description: "",
      qty: "",
      rate: "",
      per: "MTS",
    },
  ]);

  const [packingItems, setPackingItems] = useState([
    {
      containerSeal: "",
      typeOfPacking: "",
      descriptionOfGoods: "",
      grossWeight: "",
      tareWeight: "",
      netWeight: "",
    }
  ]);

  // Load permanent images (initial value, will be updated after auth)
  const [logo, setLogo] = useState(null);
  const [signature, setSignature] = useState(null);
  const [stamp, setStamp] = useState(null);
  const logoInput = useRef(null);
  const sigInput = useRef(null);
  const stampInput = useRef(null);
  const invoiceRef = useRef(null);
  const [imgSelector, setImgSelector] = useState(null); // 'logo' | 'signature' | 'stamp' | null
  const [imgPw, setImgPw] = useState("");
  const [logoWidth, setLogoWidth] = useState(50);
  const [logoHeight, setLogoHeight] = useState(14);
  const [sigWidth, setSigWidth] = useState(35);
  const [sigHeight, setSigHeight] = useState(12);
  const [stampWidth, setStampWidth] = useState(36);
  const [stampHeight, setStampHeight] = useState(18);
  const [sizeLock, setSizeLock] = useState(true);
  const [sizePw, setSizePw] = useState("");
  const [titleText, setTitleText] = useState("COMMERCIAL INVOICE");
  const [titleFontSize, setTitleFontSize] = useState(16);
  const [titleAlign, setTitleAlign] = useState("right");
  const [titleXOffset, setTitleXOffset] = useState(0);
  const [titleYOffset, setTitleYOffset] = useState(0);
  const [syncCounter, setSyncCounter] = useState(0);

  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState("");

  // Invoices list view (open by default)
  const [showHistory, setShowHistory] = useState(true);
  const [history, setHistory] = useState([]);
  const [isPackingMode, setIsPackingMode] = useState(false);
  const [isPOMode, setIsPOMode] = useState(false);
  const [isSOMode, setIsSOMode] = useState(false);
  const [isPIMode, setIsPIMode] = useState(false);
  const [showPackingHistory, setShowPackingHistory] = useState(false);
  const [showPOHistory, setShowPOHistory] = useState(false);
  const [showSOHistory, setShowSOHistory] = useState(false);
  const [showPIHistory, setShowPIHistory] = useState(false);
  const [showLogHistory, setShowLogHistory] = useState(false);
  const [packingHistory, setPackingHistory] = useState([]);
  const [poHistory, setPoHistory] = useState([]);
  const [soHistory, setSoHistory] = useState([]);
  const [piHistory, setPiHistory] = useState([]);
  const [poDetails, setPoDetails] = useState(DEFAULT_PO_DETAILS);
  const [poTerms, setPoTerms] = useState(DEFAULT_PO_TERMS);
  const [poBank, setPoBank] = useState(DEFAULT_PO_BANK);
  const [soDetails, setSoDetails] = useState(DEFAULT_SO_DETAILS);
  const [soTerms, setSoTerms] = useState(DEFAULT_SO_TERMS);
  const [soBank, setSoBank] = useState(DEFAULT_SO_BANK);
  const [piDetails, setPiDetails] = useState(DEFAULT_PI_DETAILS);
  const [piTerms, setPiTerms] = useState(DEFAULT_PI_TERMS);
  const [piBank, setPiBank] = useState(DEFAULT_PI_BANK);
  const [poSearchQuery, setPoSearchQuery] = useState("");
  const [showPOSearch, setShowPOSearch] = useState(false);
  const [poSort, setPoSort] = useState("latest_created");
  const [soSearchQuery, setSoSearchQuery] = useState("");
  const [showSOSearch, setShowSOSearch] = useState(false);
  const [soSort, setSoSort] = useState("latest_created");
  const [piSearchQuery, setPiSearchQuery] = useState("");
  const [showPISearch, setShowPISearch] = useState(false);
  const [piSort, setPiSort] = useState("latest_created");
  const [activeOpts, setActiveOpts] = useState(null);
  const [toast, setToast] = useState("");
  const [showPackingPrompt, setShowPackingPrompt] = useState(false);
  const [invoiceThemeId, setInvoiceThemeId] = useState("classic");
  const [packingThemeId, setPackingThemeId] = useState("classic");
  const [poThemeId, setPoThemeId] = useState("classic");
  const [soThemeId, setSoThemeId] = useState("classic");
  const [piThemeId, setPiThemeId] = useState("classic");
  const [editingIndex, setEditingIndex] = useState(null);
  const [invoiceSearchQuery, setInvoiceSearchQuery] = useState("");
  const [showInvoiceSearch, setShowInvoiceSearch] = useState(false);
  const [invoiceSort, setInvoiceSort] = useState("latest_created");
  const [invoiceDateFilterType, setInvoiceDateFilterType] = useState("created");
  const [invoiceDateFrom, setInvoiceDateFrom] = useState("");
  const [invoiceDateTo, setInvoiceDateTo] = useState("");
  const [invoiceCustomerFilter, setInvoiceCustomerFilter] = useState("");

  const navigateToLogHistory = () => {
    setShowLogHistory(true);
    setShowHistory(false);
    setShowPackingHistory(false);
    setShowPOHistory(false);
    setShowSOHistory(false);
    setShowPIHistory(false);
    setQuickEntryMode(false);
    setIsPackingMode(false);
    setIsPOMode(false);
    setIsSOMode(false);
    setIsPIMode(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const navigateToInvoices = () => {
    setShowLogHistory(false);
    setShowHistory(true);
    setShowPackingHistory(false);
    setShowPOHistory(false);
    setShowSOHistory(false);
    setShowPIHistory(false);
    setQuickEntryMode(false);
    setIsPackingMode(false);
    setIsPOMode(false);
    setIsSOMode(false);
    setIsPIMode(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const navigateToPacking = () => {
    setShowLogHistory(false);
    setShowHistory(false);
    setShowPackingHistory(true);
    setShowPOHistory(false);
    setShowSOHistory(false);
    setShowPIHistory(false);
    setQuickEntryMode(false);
    setIsPackingMode(true);
    setIsPOMode(false);
    setIsSOMode(false);
    setIsPIMode(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const navigateToPurchaseOrders = () => {
    setShowLogHistory(false);
    setShowHistory(false);
    setShowPackingHistory(false);
    setShowPOHistory(true);
    setShowSOHistory(false);
    setShowPIHistory(false);
    setQuickEntryMode(false);
    setIsPackingMode(false);
    setIsPOMode(true);
    setIsSOMode(false);
    setIsPIMode(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const navigateToSalesOrders = () => {
    setShowLogHistory(false);
    setShowHistory(false);
    setShowPackingHistory(false);
    setShowPOHistory(false);
    setShowSOHistory(true);
    setShowPIHistory(false);
    setQuickEntryMode(false);
    setIsPackingMode(false);
    setIsPOMode(false);
    setIsSOMode(true);
    setIsPIMode(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const navigateToProformaInvoices = () => {
    setShowLogHistory(false);
    setShowHistory(false);
    setShowPackingHistory(false);
    setShowPOHistory(false);
    setShowSOHistory(false);
    setShowPIHistory(true);
    setQuickEntryMode(false);
    setIsPackingMode(false);
    setIsPOMode(false);
    setIsSOMode(false);
    setIsPIMode(true);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const navigateToEditor = () => {
    setShowLogHistory(false);
    setShowHistory(false);
    setShowPackingHistory(false);
    setShowPOHistory(false);
    setShowSOHistory(false);
    setShowPIHistory(false);
    setQuickEntryMode(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const [selectedInvoiceKeys, setSelectedInvoiceKeys] = useState([]);
  const [hiddenInvoiceKeys, setHiddenInvoiceKeys] = useState([]);
  const [filterSelectedOnly, setFilterSelectedOnly] = useState(false);
  const [showDetailMode, setShowDetailMode] = useState(false);
  const [showBulkDeleteModal, setShowBulkDeleteModal] = useState(false);
  const [bulkDeletePassword, setBulkDeletePassword] = useState("");
  const [bulkDeleteError, setBulkDeleteError] = useState("");

  const [packingSearchQuery, setPackingSearchQuery] = useState("");
  const [showPackingSearch, setShowPackingSearch] = useState(false);
  const [packingSort, setPackingSort] = useState("latest_created");
  const [packingDateFilterType, setPackingDateFilterType] = useState("created");
  const [packingDateFrom, setPackingDateFrom] = useState("");
  const [packingDateTo, setPackingDateTo] = useState("");
  const [packingCustomerFilter, setPackingCustomerFilter] = useState("");
  const [quickEntryMode, setQuickEntryMode] = useState(false);
  const [quickInvoiceChecked, setQuickInvoiceChecked] = useState(true);
  const [quickPackingChecked, setQuickPackingChecked] = useState(false);
  const [quickDate, setQuickDate] = useState("");
  const [quickReference, setQuickReference] = useState("");
  const [quickTransport, setQuickTransport] = useState("");
  const [quickPacking, setQuickPacking] = useState("");
  const [quickBuyer, setQuickBuyer] = useState(DEFAULT_BUYER);
  const [quickRows, setQuickRows] = useState([{ description: "", qty: "", rate: "", per: "MTS" }]);
  const [quickVat, setQuickVat] = useState("");
  const [quickBankIndex, setQuickBankIndex] = useState("");

  const showToast = (msg) => {
    setToast(msg);
    setTimeout(() => setToast(""), 3000);
  };

  const selectInvoiceTheme = (id) => {
    setInvoiceThemeId(id);
    try { localStorage.setItem(_uid + "_easyinvoice_invoiceTheme", id); } catch {}
  };
  const selectPackingTheme = (id) => {
    setPackingThemeId(id);
    try { localStorage.setItem(_uid + "_easyinvoice_packingTheme", id); } catch {}
  };
  const selectPoTheme = (id) => {
    setPoThemeId(id);
    try { localStorage.setItem(_uid + "_easyinvoice_poTheme", id); } catch {}
  };
  const selectSoTheme = (id) => {
    setSoThemeId(id);
    try { localStorage.setItem(_uid + "_easyinvoice_soTheme", id); } catch {}
  };
  const selectPiTheme = (id) => {
    setPiThemeId(id);
    try { localStorage.setItem(_uid + "_easyinvoice_piTheme", id); } catch {}
  };
  const activeInvoiceTheme = getInvoiceTheme(invoiceThemeId);
  const activePackingTheme = getPackingTheme(packingThemeId);
  const activePoTheme = getPoTheme(poThemeId);
  const activeSoTheme = getSoTheme(soThemeId);
  const activePiTheme = getPiTheme(piThemeId);
  const ActiveInvoiceThemePreview = activeInvoiceTheme.preview;
  const ActivePoThemePreview = activePoTheme.preview;
  const ActiveSoThemePreview = activeSoTheme.preview;
  const ActivePiThemePreview = activePiTheme.preview;

  // ---------- helpers ----------
  const resetForNewDocument = (mode) => {
    const isPo = mode === "po";
    const isSo = mode === "so";
    const isPi = mode === "pi";
    const packingMode = mode === true || mode === "packing";
    setBuyer(DEFAULT_BUYER);
    setNotifyParty(DEFAULT_NOTIFY_PARTY);
    setContainers([]);
    setMeta({
      invoiceNo: "",
      refNo: "",
      date: isPo || isSo || isPi ? new Date().toISOString().slice(0, 10) : "",
      supplierPo: "",
      poDate: "",
      transportType: "",
      driverVessel: "",
      loadingAt: "",
      finalDestination: "",
      packing: "",
      paymentTerms: "",
      currency: isPo || isPi ? "SAR" : isSo ? "USD" : "",
      subunit: "",
      amountInWords: "",
      originOfGoods: "",
    });
    setBank({ accName: "", bankName: "", accNo: "", iban: "", swift: "", address: "" });
    setPoDetails(DEFAULT_PO_DETAILS);
    setPoTerms(DEFAULT_PO_TERMS);
    setPoBank(DEFAULT_PO_BANK);
    setSoDetails(DEFAULT_SO_DETAILS);
    setSoTerms(DEFAULT_SO_TERMS);
    setSoBank(DEFAULT_SO_BANK);
    setPiDetails(DEFAULT_PI_DETAILS);
    setPiTerms(DEFAULT_PI_TERMS);
    setPiBank(DEFAULT_PI_BANK);
    setVatPercent("");
    setAdvancePercent("");
    setItems([{ description: "", qty: "", rate: "", per: "MTS" }]);
    setPackingItems([{ containerSeal: "", typeOfPacking: "", descriptionOfGoods: "", grossWeight: "", tareWeight: "", netWeight: "" }]);
    setTitleText(isPi ? "PROFORMA INVOICE" : isSo ? "SALES ORDER" : isPo ? "PURCHASE ORDER" : packingMode ? "PACKING LIST" : "COMMERCIAL INVOICE");
    setEditingIndex(null);
  };

  const openQuickEntry = () => {
    resetForNewDocument(false);
    const savedInvoiceTheme = localStorage.getItem(_uid + "_easyinvoice_invoiceTheme");
    const savedPackingTheme = localStorage.getItem(_uid + "_easyinvoice_packingTheme");
    if (savedInvoiceTheme) setInvoiceThemeId(savedInvoiceTheme);
    if (savedPackingTheme) setPackingThemeId(savedPackingTheme);
    setQuickInvoiceChecked(true);
    setQuickPackingChecked(false);
    setQuickDate(new Date().toISOString().slice(0, 10));
    setQuickReference("");
    setQuickTransport("");
    setQuickPacking("");
    setQuickBuyer(DEFAULT_BUYER);
    setQuickRows([{ description: "", qty: "", rate: "", per: "MTS" }]);
    setQuickVat("");
    setQuickBankIndex("");
    setQuickEntryMode(true);
    setShowHistory(false);
    setShowPackingHistory(false);
    setIsPackingMode(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const updateQuickRow = (index, key, value) => {
    setQuickRows((rows) => rows.map((row, rowIndex) => rowIndex === index ? { ...row, [key]: value } : row));
  };

  const buildQuickDocuments = () => {
    const selectedBank = quickBankIndex === "" ? {} : (dlBanks[quickBankIndex] || {});
    const quickMeta = {
      ...meta,
      invoiceNo: quickReference,
      refNo: "",
      date: quickDate,
      supplierPo: "",
      poDate: "",
      transportType: quickTransport,
      driverVessel: "",
      loadingAt: "",
      finalDestination: "",
      packing: quickPacking,
      paymentTerms: "",
      amountInWords: "",
      originOfGoods: "",
    };
    const invoice = {
      seller,
      buyer: quickBuyer,
      notifyParty: { name: "", addr1: "", addr2: "", email: "", contact: "" },
      containers: [],
      meta: quickMeta,
      bank: {
        accName: selectedBank.accName || "",
        bankName: selectedBank.bankName || "",
        accNo: selectedBank.accNo || "",
        iban: selectedBank.iban || "",
        swift: selectedBank.swift || "",
        address: selectedBank.address || "",
      },
      items: quickRows,
      vatPercent: parseFloat(quickVat) || 0,
      advancePercent: 0,
      logo, signature, stamp,
      logoWidth, logoHeight, sigWidth, sigHeight, stampWidth, stampHeight,
      titleText: "COMMERCIAL INVOICE", titleFontSize, titleAlign, titleXOffset, titleYOffset,
    };
    const packing = {
      seller,
      buyer: quickBuyer,
      notifyParty: invoice.notifyParty,
      meta: quickMeta,
      packingItems: quickRows.map((row) => ({
        containerSeal: "",
        typeOfPacking: quickPacking,
        descriptionOfGoods: row.description || "",
        grossWeight: row.qty || "",
        tareWeight: "",
        netWeight: row.qty || "",
      })),
      logo, signature, stamp,
      logoWidth, logoHeight, sigWidth, sigHeight, stampWidth, stampHeight,
      titleText: "PACKING LIST", titleFontSize, titleAlign, titleXOffset, titleYOffset,
    };
    return { invoice, packing };
  };

  const mapQuickDocumentToEditor = (documents) => {
    const document = quickInvoiceChecked ? documents.invoice : documents.packing;
    setBuyer(document.buyer);
    setNotifyParty(document.notifyParty);
    setContainers(document.containers || []);
    setMeta(document.meta);
    setBank(document.bank || {});
    setItems(document.items || []);
    setPackingItems(document.packingItems || []);
    setVatPercent(document.vatPercent || 0);
    setAdvancePercent(0);
    setTitleText(document.titleText);
    setIsPackingMode(!quickInvoiceChecked && quickPackingChecked);
  };

  const runQuickAction = async (action) => {
    if (!quickInvoiceChecked && !quickPackingChecked) {
      showToast("Choose Invoice, Packing List, or both");
      return;
    }
    setPdfBusy(action !== "save");
    setPdfError("");
    try {
      const documents = buildQuickDocuments();
      mapQuickDocumentToEditor(documents);
      if (quickInvoiceChecked) {
        if (action !== "save") await activeInvoiceTheme.pdf(documents.invoice);
        if (action !== "download") saveToHistory(documents.invoice);
      }
      if (quickPackingChecked) {
        if (action !== "save") await activePackingTheme.pdf(documents.packing);
        if (action !== "download") saveToPackingHistory(documents.packing);
      }
      setHistory(loadHistory());
      setPackingHistory(loadPackingHistory());
      setPoHistory(loadPOHistory());
      setSoHistory(loadSOHistory());
      setPiHistory(loadPIHistory());
      showToast(action === "save" ? "Quick entry saved!" : action === "download" ? "Quick entry downloaded!" : "Quick entry saved & downloaded!");
    } catch (err) {
      console.error("Quick entry action failed", err);
      setPdfError("Quick entry action failed. Please try again.");
    }
    setPdfBusy(false);
  };

  const handleImage = async (file, setter, type = "logo") => {
    if (!file) return null;
    try {
      const maxDim = type === "logo" ? 1200 : 800;
      const compressed = await compressImage(file, { maxWidth: maxDim, maxHeight: maxDim });
      if (setter) setter(compressed);
      return compressed;
    } catch (err) {
      console.error("Failed to compress image:", err);
      showToast("Failed to process image.");
      return null;
    }
  };

  const updateItem = (i, key, val) => {
    const next = [...items];
    next[i] = { ...next[i], [key]: val };
    setItems(next);
  };
  const addItem = () =>
    setItems([...items, { description: "", qty: "", rate: "", per: "MTS" }]);
  const removeItem = (i) => setItems(items.filter((_, idx) => idx !== i));

  const updatePackingItem = (i, key, val) => {
    const next = [...packingItems];
    let nextVal = val;
    if (key === "grossWeight" || key === "tareWeight") {
      const gross = key === "grossWeight" ? val : next[i].grossWeight;
      const tare = key === "tareWeight" ? val : next[i].tareWeight;
      next[i] = {
        ...next[i],
        [key]: val,
        netWeight: ((parseFloat(gross) || 0) - (parseFloat(tare) || 0)).toFixed(3)
      };
    } else {
      next[i] = { ...next[i], [key]: val };
    }
    setPackingItems(next);
  };
  const addPackingItem = () =>
    setPackingItems([...packingItems, { containerSeal: "", typeOfPacking: "", descriptionOfGoods: "", grossWeight: "", tareWeight: "", netWeight: "" }]);
  const removePackingItem = (i) => setPackingItems(packingItems.filter((_, idx) => idx !== i));

  // ---------- calculations ----------
  const totalQty = useMemo(
    () => items.reduce((s, it) => s + (parseFloat(it.qty) || 0), 0),
    [items]
  );
  const subtotal = useMemo(
    () =>
      items.reduce(
        (s, it) =>
          s + (parseFloat(it.qty) || 0) * (parseFloat(it.rate) || 0),
        0
      ),
    [items]
  );
  const vatAmount = (subtotal * (parseFloat(vatPercent) || 0)) / 100;
  const totalInclVat = subtotal + vatAmount;
  const advanceAmt =
    (totalInclVat * (parseFloat(advancePercent) || 0)) / 100;
  const balance = totalInclVat - advanceAmt;

  const autoWords = useMemo(() => {
    return numToWords(totalInclVat, meta.currency, meta.subunit);
  }, [totalInclVat, meta.currency, meta.subunit]);

  const fmtDate = (iso) => {
    if (!iso) return "";
    const d = new Date(iso + "T00:00:00");
    if (isNaN(d)) return iso;
    return d
      .toLocaleDateString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "2-digit",
      })
      .replace(/ /g, "-");
  };

  const parseDocDate = (str) => {
    if (!str) return 0;
    const clean = String(str).trim();
    if (clean.match(/^\d{4}-\d{2}-\d{2}$/)) {
      return new Date(clean + "T00:00:00").getTime();
    }
    const d = new Date(clean);
    return isNaN(d.getTime()) ? 0 : d.getTime();
  };

  const getDocDateIso = (str) => {
    if (!str) return "";
    const clean = String(str).trim();
    if (clean.match(/^\d{4}-\d{2}-\d{2}$/)) return clean;
    const d = new Date(clean);
    return !isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : clean;
  };

  const getInvKey = (inv, idx) => (inv?.savedAt ? `${inv.savedAt}_${inv.meta?.invoiceNo || ""}_${idx}` : `inv_${idx}`);

  const allCustomerOptions = useMemo(() => {
    const set = new Set();
    const masterCustomers = loadList("easyinvoice_customers");
    if (Array.isArray(masterCustomers)) {
      masterCustomers.forEach((c) => {
        const name = (typeof c === "string" ? c : c?.name || "").trim();
        if (name) set.add(name);
      });
    }
    history.forEach((inv) => {
      const name = (inv.buyer?.name || "").trim();
      if (name) set.add(name);
    });
    packingHistory.forEach((pack) => {
      const name = (pack.buyer?.name || "").trim();
      if (name) set.add(name);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  }, [syncCounter, history, packingHistory]);

  const processedInvoices = useMemo(() => {
    let list = history.map((inv, idx) => ({ ...inv, _key: getInvKey(inv, idx), _origIdx: idx }));

    if (hiddenInvoiceKeys.length > 0) {
      list = list.filter((inv) => !hiddenInvoiceKeys.includes(inv._key));
    }

    if (filterSelectedOnly) {
      list = list.filter((inv) => selectedInvoiceKeys.includes(inv._key));
    }

    if (invoiceCustomerFilter) {
      const target = invoiceCustomerFilter.trim().toLowerCase();
      list = list.filter((inv) => (inv.buyer?.name || "").trim().toLowerCase() === target);
    }

    if (invoiceSearchQuery) {
      const q = invoiceSearchQuery.toLowerCase();
      list = list.filter((inv) => {
        const dateStr = inv.savedAt ? new Date(inv.savedAt).toLocaleDateString() : "";
        const invDateStr = inv.meta?.date ? (fmtDate(inv.meta.date) || inv.meta.date).toLowerCase() : "";
        const itemsStr = (inv.items || []).map((it) => it.description || "").join(" ").toLowerCase();
        return (
          inv.meta?.invoiceNo?.toLowerCase().includes(q) ||
          inv.meta?.refNo?.toLowerCase().includes(q) ||
          inv.buyer?.name?.toLowerCase().includes(q) ||
          inv.meta?.transportType?.toLowerCase().includes(q) ||
          dateStr.includes(q) ||
          invDateStr.includes(q) ||
          itemsStr.includes(q)
        );
      });
    }

    if (invoiceDateFrom || invoiceDateTo) {
      list = list.filter((inv) => {
        const itemDate = invoiceDateFilterType === "created"
          ? (inv.savedAt ? inv.savedAt.slice(0, 10) : "")
          : getDocDateIso(inv.meta?.date);
        if (!itemDate) return false;
        if (invoiceDateFrom && itemDate < invoiceDateFrom) return false;
        if (invoiceDateTo && itemDate > invoiceDateTo) return false;
        return true;
      });
    }

    list.sort((a, b) => {
      if (invoiceSort === "oldest_created") {
        return (new Date(a.savedAt || 0).getTime()) - (new Date(b.savedAt || 0).getTime());
      }
      if (invoiceSort === "latest_invoice") {
        return parseDocDate(b.meta?.date) - parseDocDate(a.meta?.date);
      }
      if (invoiceSort === "oldest_invoice") {
        return parseDocDate(a.meta?.date) - parseDocDate(b.meta?.date);
      }
      // default: latest_created
      return (new Date(b.savedAt || 0).getTime()) - (new Date(a.savedAt || 0).getTime());
    });

    return list;
  }, [history, hiddenInvoiceKeys, filterSelectedOnly, selectedInvoiceKeys, invoiceCustomerFilter, invoiceSearchQuery, invoiceSort, invoiceDateFilterType, invoiceDateFrom, invoiceDateTo]);

  const processedPacking = useMemo(() => {
    let list = [...packingHistory];

    if (packingCustomerFilter) {
      const target = packingCustomerFilter.trim().toLowerCase();
      list = list.filter((pack) => (pack.buyer?.name || "").trim().toLowerCase() === target);
    }

    if (packingSearchQuery) {
      const q = packingSearchQuery.toLowerCase();
      list = list.filter((pack) => {
        const dateStr = pack.savedAt ? new Date(pack.savedAt).toLocaleDateString() : "";
        const packDateStr = pack.meta?.date ? (fmtDate(pack.meta.date) || pack.meta.date).toLowerCase() : "";
        const goodsStr = (pack.packingItems || []).map((it) => it.descriptionOfGoods || "").join(" ").toLowerCase();
        return (
          pack.meta?.invoiceNo?.toLowerCase().includes(q) ||
          pack.meta?.refNo?.toLowerCase().includes(q) ||
          pack.buyer?.name?.toLowerCase().includes(q) ||
          pack.meta?.transportType?.toLowerCase().includes(q) ||
          dateStr.includes(q) ||
          packDateStr.includes(q) ||
          goodsStr.includes(q)
        );
      });
    }

    if (packingDateFrom || packingDateTo) {
      list = list.filter((pack) => {
        const itemDate = packingDateFilterType === "created"
          ? (pack.savedAt ? pack.savedAt.slice(0, 10) : "")
          : getDocDateIso(pack.meta?.date);
        if (!itemDate) return false;
        if (packingDateFrom && itemDate < packingDateFrom) return false;
        if (packingDateTo && itemDate > packingDateTo) return false;
        return true;
      });
    }

    list.sort((a, b) => {
      if (packingSort === "oldest_created") {
        return (new Date(a.savedAt || 0).getTime()) - (new Date(b.savedAt || 0).getTime());
      }
      if (packingSort === "latest_invoice") {
        return parseDocDate(b.meta?.date) - parseDocDate(a.meta?.date);
      }
      if (packingSort === "oldest_invoice") {
        return parseDocDate(a.meta?.date) - parseDocDate(b.meta?.date);
      }
      // default: latest_created
      return (new Date(b.savedAt || 0).getTime()) - (new Date(a.savedAt || 0).getTime());
    });

    return list;
  }, [packingHistory, packingCustomerFilter, packingSearchQuery, packingSort, packingDateFilterType, packingDateFrom, packingDateTo]);

  const processedPOs = useMemo(() => {
    let list = [...poHistory];

    if (poSearchQuery) {
      const q = poSearchQuery.toLowerCase();
      list = list.filter((po) => {
        const dateStr = po.savedAt ? new Date(po.savedAt).toLocaleDateString() : "";
        const poDateStr = po.meta?.date ? (fmtDate(po.meta.date) || po.meta.date).toLowerCase() : "";
        const goodsStr = (po.items || []).map((it) => it.description || "").join(" ").toLowerCase();
        return (
          po.meta?.invoiceNo?.toLowerCase().includes(q) ||
          po.meta?.refNo?.toLowerCase().includes(q) ||
          po.buyer?.name?.toLowerCase().includes(q) ||
          po.poDetails?.deliveryTerms?.toLowerCase().includes(q) ||
          po.poDetails?.portOfLoading?.toLowerCase().includes(q) ||
          po.poDetails?.portOfDischarge?.toLowerCase().includes(q) ||
          dateStr.includes(q) ||
          poDateStr.includes(q) ||
          goodsStr.includes(q)
        );
      });
    }

    list.sort((a, b) => {
      if (poSort === "oldest_created") {
        return new Date(a.savedAt || 0).getTime() - new Date(b.savedAt || 0).getTime();
      }
      if (poSort === "latest_po_date") {
        return parseDocDate(b.meta?.date) - parseDocDate(a.meta?.date);
      }
      if (poSort === "oldest_po_date") {
        return parseDocDate(a.meta?.date) - parseDocDate(b.meta?.date);
      }
      return new Date(b.savedAt || 0).getTime() - new Date(a.savedAt || 0).getTime();
    });

    return list;
  }, [poHistory, poSearchQuery, poSort]);

  const processedSOs = useMemo(() => {
    let list = [...soHistory];

    if (soSearchQuery) {
      const q = soSearchQuery.toLowerCase();
      list = list.filter((so) => {
        const dateStr = so.savedAt ? new Date(so.savedAt).toLocaleDateString() : "";
        const soDateStr = so.meta?.date ? (fmtDate(so.meta.date) || so.meta.date).toLowerCase() : "";
        const goodsStr = (so.items || []).map((it) => it.description || "").join(" ").toLowerCase();
        return (
          so.meta?.invoiceNo?.toLowerCase().includes(q) ||
          so.meta?.refNo?.toLowerCase().includes(q) ||
          so.buyer?.name?.toLowerCase().includes(q) ||
          so.soDetails?.deliveryTerms?.toLowerCase().includes(q) ||
          so.soDetails?.portOfLoading?.toLowerCase().includes(q) ||
          so.soDetails?.portOfDischarge?.toLowerCase().includes(q) ||
          dateStr.includes(q) ||
          soDateStr.includes(q) ||
          goodsStr.includes(q)
        );
      });
    }

    list.sort((a, b) => {
      if (soSort === "oldest_created") {
        return new Date(a.savedAt || 0).getTime() - new Date(b.savedAt || 0).getTime();
      }
      if (soSort === "latest_so_date") {
        return parseDocDate(b.meta?.date) - parseDocDate(a.meta?.date);
      }
      if (soSort === "oldest_so_date") {
        return parseDocDate(a.meta?.date) - parseDocDate(b.meta?.date);
      }
      return new Date(b.savedAt || 0).getTime() - new Date(a.savedAt || 0).getTime();
    });

    return list;
  }, [soHistory, soSearchQuery, soSort]);

  const processedPIs = useMemo(() => {
    let list = [...piHistory];

    if (piSearchQuery) {
      const q = piSearchQuery.toLowerCase();
      list = list.filter((pi) => {
        const dateStr = pi.savedAt ? new Date(pi.savedAt).toLocaleDateString() : "";
        const piDateStr = pi.meta?.date ? (fmtDate(pi.meta.date) || pi.meta.date).toLowerCase() : "";
        const goodsStr = (pi.items || []).map((it) => it.description || "").join(" ").toLowerCase();
        return (
          pi.meta?.invoiceNo?.toLowerCase().includes(q) ||
          pi.buyer?.name?.toLowerCase().includes(q) ||
          dateStr.includes(q) ||
          piDateStr.includes(q) ||
          goodsStr.includes(q)
        );
      });
    }

    list.sort((a, b) => {
      if (piSort === "oldest_created") {
        return new Date(a.savedAt || 0).getTime() - new Date(b.savedAt || 0).getTime();
      }
      if (piSort === "latest_pi_date") {
        return parseDocDate(b.meta?.date) - parseDocDate(a.meta?.date);
      }
      if (piSort === "oldest_pi_date") {
        return parseDocDate(a.meta?.date) - parseDocDate(b.meta?.date);
      }
      return new Date(b.savedAt || 0).getTime() - new Date(a.savedAt || 0).getTime();
    });

    return list;
  }, [piHistory, piSearchQuery, piSort]);

  const blankRows = Math.max(0, 5 - items.length);

  // ---------- Build invoice data (shared by save & download) ----------
  const buildInvoiceData = () => ({
    seller,
    buyer,
    notifyParty,
    containers,
    meta: {
      ...meta,
      amountInWords: meta.amountInWords || autoWords,
    },
    bank,
    items,
    vatPercent: parseFloat(vatPercent) || 0,
    advancePercent: parseFloat(advancePercent) || 0,
    logo,
    signature,
    stamp,
    logoWidth,
    logoHeight,
    sigWidth,
    sigHeight,
    stampWidth,
    stampHeight,
    titleText,
    titleFontSize,
    titleAlign,
    titleXOffset,
    titleYOffset,
  });

  // ---------- Pre-fill packing list from current invoice ----------
  const populatePackingFromInvoice = () => {
    const containerList = Array.isArray(containers) ? containers : [];
    const itemList = Array.isArray(items) ? items : [];
    const descriptions = itemList.map((it) => it.description || "").filter(Boolean);
    const firstPackingLine = (meta.packing || "").split("\n")[0].trim();

    // Total quantity / weight from invoice items
    const totalInvoiceWeight = itemList.reduce((s, it) => s + (parseFloat(it.qty) || 0), 0);
    const formatWeight = (val) => {
      const num = parseFloat(val);
      if (isNaN(num) || num <= 0) return "";
      return num % 1 === 0 ? num.toString() : num.toFixed(3);
    };

    let rows = [];
    if (containerList.length > 0) {
      rows = containerList.map((c, idx) => {
        let weightVal = "";
        if (containerList.length === 1) {
          // Single container gets the total invoice weight
          weightVal = totalInvoiceWeight > 0 ? (totalInvoiceWeight % 1 === 0 ? totalInvoiceWeight.toString() : totalInvoiceWeight.toFixed(3)) : "";
        } else if (itemList[idx] && parseFloat(itemList[idx].qty) > 0) {
          weightVal = formatWeight(itemList[idx].qty);
        } else if (totalInvoiceWeight > 0) {
          const split = totalInvoiceWeight / containerList.length;
          weightVal = split % 1 === 0 ? split.toString() : split.toFixed(3);
        }

        return {
          containerSeal: [
            c.containerNo ? `CONT : ${c.containerNo}` : "",
            c.sealNo ? `SL : ${c.sealNo}` : "",
          ].filter(Boolean).join("\n"),
          typeOfPacking: firstPackingLine || "",
          descriptionOfGoods: descriptions[idx] || (descriptions.length ? descriptions.join("\n") : ""),
          grossWeight: weightVal,
          tareWeight: weightVal ? "0" : "",
          netWeight: weightVal,
        };
      });
    } else {
      rows = itemList.map((it) => {
        const weightVal = formatWeight(it.qty);
        return {
          containerSeal: "",
          typeOfPacking: firstPackingLine || "",
          descriptionOfGoods: it.description || "",
          grossWeight: weightVal,
          tareWeight: weightVal ? "0" : "",
          netWeight: weightVal,
        };
      });
    }
    if (rows.length === 0) {
      const weightVal = totalInvoiceWeight > 0 ? (totalInvoiceWeight % 1 === 0 ? totalInvoiceWeight.toString() : totalInvoiceWeight.toFixed(3)) : "";
      rows = [{
        containerSeal: "",
        typeOfPacking: firstPackingLine || "",
        descriptionOfGoods: descriptions.join("\n") || "",
        grossWeight: weightVal,
        tareWeight: weightVal ? "0" : "",
        netWeight: weightVal,
      }];
    }

    setPackingItems(rows);
    setTitleText("PACKING LIST");
    setIsPackingMode(true);
    setShowHistory(false);
    setShowPackingHistory(false);
    setEditingIndex(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
    showToast("Packing list pre-filled with invoice details & weights!");
  };

  // ---------- PDF download ----------
  const downloadPDF = async () => {
    setPdfBusy(true);
    setPdfError("");
    try {
      const invoiceData = buildInvoiceData();
      await activeInvoiceTheme.pdf(invoiceData);
      // Save to history (reject duplicate invoice numbers)
      const saved = saveToHistory(invoiceData);
      setHistory(loadHistory());
      if (saved) {
        showToast("PDF downloaded & invoice saved!");
      } else {
        showToast("PDF downloaded (duplicate invoice no — not saved to history)");
      }
      setShowPackingPrompt(true);
    } catch (err) {
      console.error("PDF generation failed", err);
      setPdfError(
        "PDF generation failed. Try 'Print instead' and choose Save as PDF."
      );
    }
    setPdfBusy(false);
  };

  const handleSavePackingList = () => {
    const data = {
      seller,
      buyer,
      notifyParty,
      meta,
      packingItems,
      logo,
      signature,
      stamp,
      titleText: "PACKING LIST",
    };
    const saved = saveToPackingHistory(data);
    setPackingHistory(loadPackingHistory());
    showToast(saved ? "Packing List saved!" : "Duplicate invoice/reference no — not saved");
  };

  // ---------- Purchase Order Handlers ----------
  const buildPoData = () => ({
    seller,
    buyer,
    meta,
    poDetails,
    items,
    poTerms,
    poBank,
    logo,
    signature,
    stamp,
    logoWidth,
    logoHeight,
    sigWidth,
    sigHeight,
    stampWidth,
    stampHeight,
    titleText: titleText || "PURCHASE ORDER",
    poThemeId,
  });

  const handleSavePO = () => {
    const data = buildPoData();
    const saved = saveToPOHistory(data);
    setPoHistory(loadPOHistory());
    showToast(saved ? "Purchase Order saved!" : "Enter PO Number, Vendor, or Items to save");
  };

  const handleUpdatePO = () => {
    if (editingIndex === null) return;
    const list = loadPOHistory();
    const data = buildPoData();
    const { logo: _l, signature: _s, stamp: _st, ...cleanData } = data;
    const itemToStore = { ...cleanData, savedAt: new Date().toISOString() };
    if (editingIndex >= 0 && editingIndex < list.length) {
      list[editingIndex] = itemToStore;
    } else {
      list.unshift(itemToStore);
    }
    try {
      localStorage.setItem(_key("easyinvoice_pohistory"), JSON.stringify(list));
    } catch {}
    setPoHistory(list);

    const currentUser = auth.currentUser;
    if (currentUser?.uid && currentUser.uid !== "anon") {
      const docRef = doc(db, "user_data", currentUser.uid);
      setDoc(docRef, { easyinvoice_pohistory: list }, { merge: true }).catch(() => {});
    }

    try {
      const totalAmt = (items || []).reduce(
        (s, it) => s + (parseFloat(it?.qty) || 0) * (parseFloat(it?.rate) || 0),
        0
      );
      recordAuditLog({
        entityType: "Purchase Order",
        entityId: meta?.invoiceNo || "DRAFT",
        status: "Modified",
        details: {
          customerName: buyer?.name || "",
          totalAmount: totalAmt.toFixed(2),
          currency: meta?.currency || "SAR",
          itemsCount: (items || []).length,
          source: "Purchase Order Editor / Update",
        },
      });
    } catch {}

    setEditingIndex(null);
    setShowPOHistory(true);
    setIsPOMode(false);
    showToast("Purchase Order updated!");
  };

  const handleDownloadPO = async () => {
    setPdfBusy(true);
    setPdfError("");
    try {
      const poData = buildPoData();
      await activePoTheme.pdf(poData);
      saveToPOHistory(poData);
      setPoHistory(loadPOHistory());
      setSoHistory(loadSOHistory());
      setPiHistory(loadPIHistory());
      showToast("Purchase Order PDF downloaded & saved!");
    } catch (err) {
      console.error("PO PDF generation failed", err);
      setPdfError("PDF generation failed. Try 'Print instead' and choose Save as PDF.");
    }
    setPdfBusy(false);
  };

  const handleEditPO = (po, origIdx) => {
    if (!po) return;
    setBuyer(po.buyer || DEFAULT_BUYER);
    setMeta(po.meta || { invoiceNo: "", refNo: "", date: "", poDate: "", currency: "SAR", amountInWords: "" });
    setPoDetails(po.poDetails || DEFAULT_PO_DETAILS);
    setItems(Array.isArray(po.items) && po.items.length > 0 ? po.items : [{ description: "", qty: "", rate: "", per: "MTS" }]);
    setPoTerms(Array.isArray(po.poTerms) && po.poTerms.length > 0 ? po.poTerms : DEFAULT_PO_TERMS);
    setPoBank(po.poBank || DEFAULT_PO_BANK);
    setTitleText(po.titleText || "PURCHASE ORDER");
    if (po.poThemeId) setPoThemeId(po.poThemeId);
    setEditingIndex(origIdx);
    setIsPOMode(true);
    setIsPackingMode(false);
    setShowPOHistory(false);
    setShowHistory(false);
    setShowPackingHistory(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleDuplicatePO = (po) => {
    if (!po) return;
    setBuyer(po.buyer || DEFAULT_BUYER);
    setMeta({ ...(po.meta || {}), invoiceNo: "", date: new Date().toISOString().slice(0, 10) });
    setPoDetails(po.poDetails || DEFAULT_PO_DETAILS);
    setItems(Array.isArray(po.items) && po.items.length > 0 ? po.items : [{ description: "", qty: "", rate: "", per: "MTS" }]);
    setPoTerms(Array.isArray(po.poTerms) && po.poTerms.length > 0 ? po.poTerms : DEFAULT_PO_TERMS);
    setPoBank(po.poBank || DEFAULT_PO_BANK);
    setTitleText(po.titleText || "PURCHASE ORDER");
    if (po.poThemeId) setPoThemeId(po.poThemeId);
    setEditingIndex(null);
    setIsPOMode(true);
    setIsPackingMode(false);
    setShowPOHistory(false);
    setShowHistory(false);
    setShowPackingHistory(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
    showToast("Duplicated PO — enter a new PO Number & save!");
  };

  const handleDeletePO = (origIdx) => {
    const list = loadPOHistory();
    const deletedPo = list[origIdx];
    list.splice(origIdx, 1);
    try {
      localStorage.setItem(_key("easyinvoice_pohistory"), JSON.stringify(list));
    } catch {}
    setPoHistory(list);

    const currentUser = auth.currentUser;
    if (currentUser?.uid && currentUser.uid !== "anon") {
      const docRef = doc(db, "user_data", currentUser.uid);
      setDoc(docRef, { easyinvoice_pohistory: list }, { merge: true }).catch(() => {});
    }

    if (deletedPo) {
      try {
        recordAuditLog({
          entityType: "Purchase Order",
          entityId: deletedPo.meta?.invoiceNo || "DRAFT",
          status: "Deleted",
          details: {
            customerName: deletedPo.buyer?.name || "",
            currency: deletedPo.meta?.currency || "SAR",
            itemsCount: (deletedPo.items || []).length,
            source: "Purchase Orders List / Delete",
          },
        });
      } catch {}
    }
    showToast("Purchase Order deleted.");
  };

  // ---------- Sales Order Handlers ----------
  const buildSoData = () => ({
    seller,
    buyer,
    meta,
    soDetails,
    items,
    soTerms,
    soBank,
    logo,
    signature,
    stamp,
    logoWidth,
    logoHeight,
    sigWidth,
    sigHeight,
    stampWidth,
    stampHeight,
    titleText: titleText || "SALES ORDER",
    soThemeId,
  });

  const handleSaveSO = () => {
    const data = buildSoData();
    const saved = saveToSOHistory(data);
    setSoHistory(loadSOHistory());
    showToast(saved ? "Sales Order saved!" : "Enter SO Number, Buyer, or Items to save");
  };

  const handleUpdateSO = () => {
    if (editingIndex === null) return;
    const list = loadSOHistory();
    const data = buildSoData();
    const { logo: _l, signature: _s, stamp: _st, ...cleanData } = data;
    const itemToStore = { ...cleanData, savedAt: new Date().toISOString() };
    if (editingIndex >= 0 && editingIndex < list.length) {
      list[editingIndex] = itemToStore;
    } else {
      list.unshift(itemToStore);
    }
    try {
      localStorage.setItem(_key("easyinvoice_sohistory"), JSON.stringify(list));
    } catch {}
    setSoHistory(list);

    const currentUser = auth.currentUser;
    if (currentUser?.uid && currentUser.uid !== "anon") {
      const docRef = doc(db, "user_data", currentUser.uid);
      setDoc(docRef, { easyinvoice_sohistory: list }, { merge: true }).catch(() => {});
    }

    try {
      const totalAmt = (items || []).reduce(
        (s, it) => s + (parseFloat(it?.qty) || 0) * (parseFloat(it?.rate) || 0),
        0
      );
      recordAuditLog({
        entityType: "Sales Order",
        entityId: meta?.invoiceNo || "DRAFT",
        status: "Modified",
        details: {
          customerName: buyer?.name || "",
          totalAmount: totalAmt.toFixed(2),
          currency: meta?.currency || "USD",
          itemsCount: (items || []).length,
          source: "Sales Order Editor / Update",
        },
      });
    } catch {}

    setEditingIndex(null);
    setShowSOHistory(true);
    setIsSOMode(false);
    showToast("Sales Order updated!");
  };

  const handleDownloadSO = async () => {
    setPdfBusy(true);
    setPdfError("");
    try {
      const soData = buildSoData();
      await activeSoTheme.pdf(soData);
      saveToSOHistory(soData);
      setSoHistory(loadSOHistory());
      setPiHistory(loadPIHistory());
      showToast("Sales Order PDF downloaded & saved!");
    } catch (err) {
      console.error("SO PDF generation failed", err);
      setPdfError("PDF generation failed. Try 'Print instead' and choose Save as PDF.");
    }
    setPdfBusy(false);
  };

  const handleEditSO = (so, origIdx) => {
    if (!so) return;
    setBuyer(so.buyer || DEFAULT_BUYER);
    setMeta(so.meta || { invoiceNo: "", refNo: "", date: "", poDate: "", currency: "USD", amountInWords: "" });
    setSoDetails(so.soDetails || DEFAULT_SO_DETAILS);
    setItems(Array.isArray(so.items) && so.items.length > 0 ? so.items : [{ description: "", qty: "", rate: "", per: "MTS" }]);
    setSoTerms(Array.isArray(so.soTerms) && so.soTerms.length > 0 ? so.soTerms : DEFAULT_SO_TERMS);
    setSoBank(so.soBank || DEFAULT_SO_BANK);
    setTitleText(so.titleText || "SALES ORDER");
    if (so.soThemeId) setSoThemeId(so.soThemeId);
    setEditingIndex(origIdx);
    setIsSOMode(true);
    setIsPOMode(false);
    setIsPackingMode(false);
    setShowSOHistory(false);
    setShowPOHistory(false);
    setShowHistory(false);
    setShowPackingHistory(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleDuplicateSO = (so) => {
    if (!so) return;
    setBuyer(so.buyer || DEFAULT_BUYER);
    setMeta({ ...(so.meta || {}), invoiceNo: "", date: new Date().toISOString().slice(0, 10) });
    setSoDetails(so.soDetails || DEFAULT_SO_DETAILS);
    setItems(Array.isArray(so.items) && so.items.length > 0 ? so.items : [{ description: "", qty: "", rate: "", per: "MTS" }]);
    setSoTerms(Array.isArray(so.soTerms) && so.soTerms.length > 0 ? so.soTerms : DEFAULT_SO_TERMS);
    setSoBank(so.soBank || DEFAULT_SO_BANK);
    setTitleText(so.titleText || "SALES ORDER");
    if (so.soThemeId) setSoThemeId(so.soThemeId);
    setEditingIndex(null);
    setIsSOMode(true);
    setIsPOMode(false);
    setIsPackingMode(false);
    setShowSOHistory(false);
    setShowPOHistory(false);
    setShowHistory(false);
    setShowPackingHistory(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
    showToast("Duplicated SO — enter a new SO Number & save!");
  };

  const handleDeleteSO = (origIdx) => {
    const list = loadSOHistory();
    const deletedSo = list[origIdx];
    list.splice(origIdx, 1);
    try {
      localStorage.setItem(_key("easyinvoice_sohistory"), JSON.stringify(list));
    } catch {}
    setSoHistory(list);

    const currentUser = auth.currentUser;
    if (currentUser?.uid && currentUser.uid !== "anon") {
      const docRef = doc(db, "user_data", currentUser.uid);
      setDoc(docRef, { easyinvoice_sohistory: list }, { merge: true }).catch(() => {});
    }

    if (deletedSo) {
      try {
        recordAuditLog({
          entityType: "Sales Order",
          entityId: deletedSo.meta?.invoiceNo || "DRAFT",
          status: "Deleted",
          details: {
            customerName: deletedSo.buyer?.name || "",
            currency: deletedSo.meta?.currency || "USD",
            itemsCount: (deletedSo.items || []).length,
            source: "Sales Orders List / Delete",
          },
        });
      } catch {}
    }
    showToast("Sales Order deleted.");
  };

  // ---------- Proforma Invoice Handlers ----------
  const buildPiData = () => ({
    seller,
    buyer,
    meta,
    piDetails,
    items,
    piTerms,
    piBank,
    logo,
    signature,
    stamp,
    logoWidth,
    logoHeight,
    sigWidth,
    sigHeight,
    stampWidth,
    stampHeight,
    titleText: titleText || "PROFORMA INVOICE",
    piThemeId,
  });

  const handleSavePI = () => {
    const data = buildPiData();
    const saved = saveToPIHistory(data);
    setPiHistory(loadPIHistory());
    showToast(saved ? "Proforma Invoice saved!" : "Enter Invoice No, Buyer, or Items to save");
  };

  const handleUpdatePI = () => {
    if (editingIndex === null) return;
    const list = loadPIHistory();
    const data = buildPiData();
    const { logo: _l, signature: _s, stamp: _st, ...cleanData } = data;
    const itemToStore = { ...cleanData, savedAt: new Date().toISOString() };
    if (editingIndex >= 0 && editingIndex < list.length) {
      list[editingIndex] = itemToStore;
    } else {
      list.unshift(itemToStore);
    }
    try {
      localStorage.setItem(_key("easyinvoice_pihistory"), JSON.stringify(list));
    } catch {}
    setPiHistory(list);

    const currentUser = auth.currentUser;
    if (currentUser?.uid && currentUser.uid !== "anon") {
      const docRef = doc(db, "user_data", currentUser.uid);
      setDoc(docRef, { easyinvoice_pihistory: list }, { merge: true }).catch(() => {});
    }

    try {
      const totalAmt = (items || []).reduce(
        (s, it) => s + (parseFloat(it?.qty) || 0) * (parseFloat(it?.rate) || 0),
        0
      );
      recordAuditLog({
        entityType: "Proforma Invoice",
        entityId: meta?.invoiceNo || "DRAFT",
        status: "Modified",
        details: {
          customerName: buyer?.name || "",
          totalAmount: totalAmt.toFixed(2),
          currency: meta?.currency || "SAR",
          itemsCount: (items || []).length,
          source: "Proforma Invoice Editor / Update",
        },
      });
    } catch {}

    setEditingIndex(null);
    setShowPIHistory(true);
    setIsPIMode(false);
    showToast("Proforma Invoice updated!");
  };

  const handleDownloadPI = async () => {
    setPdfBusy(true);
    setPdfError("");
    try {
      const piData = buildPiData();
      await activePiTheme.pdf(piData);
      saveToPIHistory(piData);
      setPiHistory(loadPIHistory());
      showToast("Proforma Invoice PDF downloaded & saved!");
    } catch (err) {
      console.error("PI PDF generation failed", err);
      setPdfError("PDF generation failed. Try 'Print instead' and choose Save as PDF.");
    }
    setPdfBusy(false);
  };

  const handleEditPI = (pi, origIdx) => {
    if (!pi) return;
    setBuyer(pi.buyer || DEFAULT_BUYER);
    setMeta(pi.meta || { invoiceNo: "", refNo: "", date: "", poDate: "", currency: "SAR", amountInWords: "" });
    setPiDetails(pi.piDetails || DEFAULT_PI_DETAILS);
    setItems(Array.isArray(pi.items) && pi.items.length > 0 ? pi.items : [{ description: "", qty: "", rate: "", per: "MTS" }]);
    setPiTerms(Array.isArray(pi.piTerms) && pi.piTerms.length > 0 ? pi.piTerms : DEFAULT_PI_TERMS);
    setPiBank(pi.piBank || DEFAULT_PI_BANK);
    setTitleText(pi.titleText || "PROFORMA INVOICE");
    if (pi.piThemeId) setPiThemeId(pi.piThemeId);
    setEditingIndex(origIdx);
    setIsPIMode(true);
    setIsSOMode(false);
    setIsPOMode(false);
    setIsPackingMode(false);
    setShowPIHistory(false);
    setShowSOHistory(false);
    setShowPOHistory(false);
    setShowHistory(false);
    setShowPackingHistory(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleDuplicatePI = (pi) => {
    if (!pi) return;
    setBuyer(pi.buyer || DEFAULT_BUYER);
    setMeta({ ...(pi.meta || {}), invoiceNo: "", date: new Date().toISOString().slice(0, 10) });
    setPiDetails(pi.piDetails || DEFAULT_PI_DETAILS);
    setItems(Array.isArray(pi.items) && pi.items.length > 0 ? pi.items : [{ description: "", qty: "", rate: "", per: "MTS" }]);
    setPiTerms(Array.isArray(pi.piTerms) && pi.piTerms.length > 0 ? pi.piTerms : DEFAULT_PI_TERMS);
    setPiBank(pi.piBank || DEFAULT_PI_BANK);
    setTitleText(pi.titleText || "PROFORMA INVOICE");
    if (pi.piThemeId) setPiThemeId(pi.piThemeId);
    setEditingIndex(null);
    setIsPIMode(true);
    setIsSOMode(false);
    setIsPOMode(false);
    setIsPackingMode(false);
    setShowPIHistory(false);
    setShowSOHistory(false);
    setShowPOHistory(false);
    setShowHistory(false);
    setShowPackingHistory(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
    showToast("Duplicated PI — enter a new Invoice No & save!");
  };

  const handleDeletePI = (origIdx) => {
    const list = loadPIHistory();
    const deletedPi = list[origIdx];
    list.splice(origIdx, 1);
    try {
      localStorage.setItem(_key("easyinvoice_pihistory"), JSON.stringify(list));
    } catch {}
    setPiHistory(list);

    const currentUser = auth.currentUser;
    if (currentUser?.uid && currentUser.uid !== "anon") {
      const docRef = doc(db, "user_data", currentUser.uid);
      setDoc(docRef, { easyinvoice_pihistory: list }, { merge: true }).catch(() => {});
    }

    if (deletedPi) {
      try {
        recordAuditLog({
          entityType: "Proforma Invoice",
          entityId: deletedPi.meta?.invoiceNo || "DRAFT",
          status: "Deleted",
          details: {
            customerName: deletedPi.buyer?.name || "",
            currency: deletedPi.meta?.currency || "SAR",
            itemsCount: (deletedPi.items || []).length,
            source: "Proforma Invoices List / Delete",
          },
        });
      } catch {}
    }
    showToast("Proforma Invoice deleted.");
  };

  const handleDownloadPackingList = async () => {
    setPdfBusy(true);
    setPdfError("");
    try {
      const pdfData = {
        seller,
        buyer,
        notifyParty,
        meta,
        packingItems,
        logo,
        signature,
        stamp,
        logoWidth,
        logoHeight,
        sigWidth,
        sigHeight,
        stampWidth,
        stampHeight,
        titleText: "PACKING LIST",
        titleFontSize,
        titleAlign,
        titleXOffset,
        titleYOffset,
      };
      await activePackingTheme.pdf(pdfData);
      saveToPackingHistory(pdfData);
      setPackingHistory(loadPackingHistory());
      showToast("Packing List downloaded & saved!");
    } catch (err) {
      console.error("PDF generation failed", err);
      setPdfError("PDF generation failed.");
    }
    setPdfBusy(false);
  };

  const handleUpdatePackingList = () => {
    if (editingIndex === null) return;
    const list = loadPackingHistory();
    const data = {
      seller,
      buyer,
      notifyParty,
      meta,
      packingItems,
      logo,
      signature,
      stamp,
      titleText: "PACKING LIST",
      savedAt: new Date().toISOString()
    };
    const { logo: _l, signature: _s, stamp: _st, ...cleanData } = data;
    const itemToStore = { ...cleanData, savedAt: new Date().toISOString() };
    if (editingIndex >= 0 && editingIndex < list.length) {
      list[editingIndex] = itemToStore;
    } else {
      list.unshift(itemToStore);
    }
    localStorage.setItem(_key("easyinvoice_packinghistory"), JSON.stringify(list));
    setPackingHistory(list);

    // Audit Logging
    try {
      recordAuditLog({
        entityType: "Packing List",
        entityId: meta?.invoiceNo || "DRAFT",
        status: "Modified",
        details: {
          customerName: buyer?.name || "",
          itemsCount: (packingItems || []).length,
          source: "Packing List Editor / Update",
        },
        user,
      });
    } catch (auditErr) {
      console.warn("Audit log interceptor warning:", auditErr);
    }

    showToast("Packing List updated!");
  };

  const handleUpdateInvoice = () => {
    if (editingIndex === null) return;
    const list = loadHistory();
    const data = {
      seller,
      buyer,
      notifyParty,
      containers,
      meta,
      bank,
      items,
      vatPercent: parseFloat(vatPercent) || 0,
      advancePercent: parseFloat(advancePercent) || 0,
      logo,
      signature,
      stamp,
      titleText,
      savedAt: new Date().toISOString()
    };
    const { logo: _l, signature: _s, stamp: _st, ...cleanData } = data;
    const itemToStore = { ...cleanData, savedAt: new Date().toISOString() };
    if (editingIndex >= 0 && editingIndex < list.length) {
      list[editingIndex] = itemToStore;
    } else {
      list.unshift(itemToStore);
    }
    try {
      localStorage.setItem(_key("easyinvoice_history"), JSON.stringify(list));
    } catch (storageErr) {
      console.warn("Storage quota warning in handleSaveInvoice:", storageErr);
      try {
        cleanupLocalStorageQuota(_uid);
        localStorage.setItem(_key("easyinvoice_history"), JSON.stringify(list));
      } catch {}
    }
    setHistory(list);

    if (user?.uid) {
      const docRef = doc(db, "user_data", user.uid);
      setDoc(docRef, { easyinvoice_history: list }, { merge: true }).catch((err) => {
        console.warn("Firestore history update warning:", err);
      });
    }

    // Audit Logging
    try {
      const subTotal = (items || []).reduce((acc, it) => acc + ((parseFloat(it.qty) || 0) * (parseFloat(it.rate) || 0)), 0);
      const vatAmount = subTotal * ((parseFloat(vatPercent) || 0) / 100);
      const totalAmount = (subTotal + vatAmount).toFixed(2);
      recordAuditLog({
        entityType: "Invoice",
        entityId: meta?.invoiceNo || "DRAFT",
        status: "Modified",
        details: {
          customerName: buyer?.name || "",
          totalAmount,
          currency: meta?.currency || "",
          itemsCount: (items || []).length,
          source: "Invoice Editor / Update",
        },
        user,
      });
    } catch (auditErr) {
      console.warn("Audit log interceptor warning:", auditErr);
    }

    showToast("Invoice updated!");
    setShowPackingPrompt(true);
  };

  // ---------- Load from history ----------
  const loadInvoice = (data) => {
    setSeller(data.seller || seller);
    if (data.buyer) setBuyer(partyFrom(data.buyer));
    if (data.notifyParty) setNotifyParty(partyFrom(data.notifyParty));
    setContainers(data.containers || []);
    setMeta(data.meta || meta);
    setBank(data.bank || bank);
    setTitleText(data.titleText || "COMMERCIAL INVOICE");
    setIsPackingMode(false);
    setVatPercent(data.vatPercent ?? vatPercent);
    setAdvancePercent(data.advancePercent ?? advancePercent);
    setItems(data.items || items);
    // Keep currently active logo/signature/stamp, but load them if legacy history item has them
    if (data.logo) setLogo(data.logo);
    if (data.signature) setSignature(data.signature);
    if (data.stamp) setStamp(data.stamp);
    setShowHistory(false);
    showToast("Invoice loaded from history!");
  };

  const deleteHistoryItem = (idx) => {
    // Clone directly from active history state to prevent index drift
    const list = [...history];
    const itemToDelete = list[idx];
    if (itemToDelete) {
      try {
        const invNo = itemToDelete.meta?.invoiceNo || "UNKNOWN";
        const subTotal = (itemToDelete.items || []).reduce((acc, it) => acc + ((parseFloat(it.qty) || 0) * (parseFloat(it.rate) || 0)), 0);
        const vatAmount = subTotal * ((parseFloat(itemToDelete.vatPercent) || 0) / 100);
        const totalAmount = (subTotal + vatAmount).toFixed(2);
        recordAuditLog({
          entityType: "Invoice",
          entityId: invNo,
          status: "Deleted",
          details: {
            customerName: itemToDelete.buyer?.name || "",
            totalAmount,
            currency: itemToDelete.meta?.currency || "",
            itemsCount: (itemToDelete.items || []).length,
            source: "Invoices List / Single Delete",
          },
          user,
        });
      } catch (auditErr) {
        console.warn("Audit logging interceptor warning:", auditErr);
      }
    }
    list.splice(idx, 1);
    setHistory(list);
    try {
      localStorage.setItem(_key("easyinvoice_history"), JSON.stringify(list));
    } catch (e) {
      console.warn("LocalStorage delete write warning:", e);
    }
    if (user?.uid) {
      const docRef = doc(db, "user_data", user.uid);
      setDoc(docRef, { easyinvoice_history: list }, { merge: true }).catch((err) => {
        console.warn("Firestore delete sync warning:", err);
      });
    }
  };

  const downloadFromHistory = async (data) => {
    // Fill in logo, signature, and stamp from current states since they are stripped in history
    const pdfData = {
      ...data,
      logo: data.logo || logo,
      signature: data.signature || signature,
      stamp: data.stamp || stamp,
      logoWidth,
      logoHeight,
      sigWidth,
      sigHeight,
      stampWidth,
      stampHeight,
      titleText: data.titleText || "COMMERCIAL INVOICE",
      titleFontSize,
      titleAlign,
      titleXOffset,
      titleYOffset,
    };
    await activeInvoiceTheme.pdf(pdfData);
    showToast("PDF downloaded!");
  };

  const isAllSelected = processedInvoices.length > 0 && processedInvoices.every((inv) => selectedInvoiceKeys.includes(inv._key));

  const toggleSelectAll = () => {
    if (isAllSelected) {
      const currentKeys = processedInvoices.map((inv) => inv._key);
      setSelectedInvoiceKeys((prev) => prev.filter((k) => !currentKeys.includes(k)));
    } else {
      const currentKeys = processedInvoices.map((inv) => inv._key);
      setSelectedInvoiceKeys((prev) => Array.from(new Set([...prev, ...currentKeys])));
    }
  };

  const toggleSelectInvoice = (key) => {
    setSelectedInvoiceKeys((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  };

  const handleHideSelected = () => {
    const count = selectedInvoiceKeys.length;
    setHiddenInvoiceKeys((prev) => Array.from(new Set([...prev, ...selectedInvoiceKeys])));
    setSelectedInvoiceKeys([]);
    setFilterSelectedOnly(false);
    showToast(`${count} invoice(s) hidden from view`);
  };

  const handleOpenBulkDelete = () => {
    setBulkDeletePassword("");
    setBulkDeleteError("");
    setShowBulkDeleteModal(true);
  };

  const handleConfirmBulkDelete = () => {
    if (bulkDeletePassword.trim() !== "ABCD ALL") {
      setBulkDeleteError("Incorrect password! You must enter exact password 'ABCD ALL'");
      return;
    }
    const list = loadHistory();
    const itemsToDelete = list.filter((inv, idx) => selectedInvoiceKeys.includes(getInvKey(inv, idx)));
    itemsToDelete.forEach((itemToDelete) => {
      try {
        const invNo = itemToDelete.meta?.invoiceNo || "UNKNOWN";
        const subTotal = (itemToDelete.items || []).reduce((acc, it) => acc + ((parseFloat(it.qty) || 0) * (parseFloat(it.rate) || 0)), 0);
        const vatAmount = subTotal * ((parseFloat(itemToDelete.vatPercent) || 0) / 100);
        const totalAmount = (subTotal + vatAmount).toFixed(2);
        recordAuditLog({
          entityType: "Invoice",
          entityId: invNo,
          status: "Deleted",
          details: {
            customerName: itemToDelete.buyer?.name || "",
            totalAmount,
            currency: itemToDelete.meta?.currency || "",
            itemsCount: (itemToDelete.items || []).length,
            source: "Invoices List / Bulk Delete",
          },
          user,
        });
      } catch (auditErr) {
        console.warn("Audit logging interceptor warning:", auditErr);
      }
    });

    const remaining = list.filter((inv, idx) => !selectedInvoiceKeys.includes(getInvKey(inv, idx)));
    try {
      localStorage.setItem(_key("easyinvoice_history"), JSON.stringify(remaining));
    } catch {}
    setHistory(remaining);

    if (user?.uid) {
      const docRef = doc(db, "user_data", user.uid);
      setDoc(docRef, { easyinvoice_history: remaining }, { merge: true }).catch((err) => {
        console.warn("Firestore bulk delete sync warning:", err);
      });
    }

    const count = selectedInvoiceKeys.length;
    setSelectedInvoiceKeys([]);
    setShowBulkDeleteModal(false);
    setFilterSelectedOnly(false);
    showToast(`Successfully removed ${count} invoice(s)!`);
  };

  // ---------- Auth effect (must be after all hooks) ----------
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setAuthLoading(false);
    });
    return unsub;
  }, []);

  // Load saved images + history when user is available
  useEffect(() => {
    if (user) {
      _uid = user?.uid || "";
      try {
        const savedCompany = localStorage.getItem(_uid + "_easyinvoice_company");
        if (savedCompany) {
          try {
            const comp = JSON.parse(savedCompany);
            setSeller({
              name: comp.name || "",
              addr1: comp.addr1 || "",
              addr2: comp.addr2 || "",
              trn: comp.trn || "",
              contactPerson: comp.contact || "",
              contact: comp.contact || "",
              email: comp.email || "",
            });
          } catch {
            setSeller(DEFAULT_SELLER);
          }
        } else {
          setSeller(DEFAULT_SELLER);
        }

        const savedLogo = localStorage.getItem(_uid + "_easyinvoice_selectedLogo");
        setLogo(savedLogo || null);

        const savedSig = localStorage.getItem(_uid + "_easyinvoice_selectedSignature");
        setSignature(savedSig || null);

        const savedStamp = localStorage.getItem(_uid + "_easyinvoice_selectedStamp");
        setStamp(savedStamp || null);

        const savedLogoW = localStorage.getItem(_uid + "_easyinvoice_logoWidth");
        setLogoWidth(savedLogoW ? parseFloat(savedLogoW) : 50);
        const savedLogoH = localStorage.getItem(_uid + "_easyinvoice_logoHeight");
        setLogoHeight(savedLogoH ? parseFloat(savedLogoH) : 14);

        const savedSigW = localStorage.getItem(_uid + "_easyinvoice_sigWidth");
        setSigWidth(savedSigW ? parseFloat(savedSigW) : 35);
        const savedSigH = localStorage.getItem(_uid + "_easyinvoice_sigHeight");
        setSigHeight(savedSigH ? parseFloat(savedSigH) : 12);

        const savedStampW = localStorage.getItem(_uid + "_easyinvoice_stampWidth");
        setStampWidth(savedStampW ? parseFloat(savedStampW) : 36);
        const savedStampH = localStorage.getItem(_uid + "_easyinvoice_stampHeight");
        setStampHeight(savedStampH ? parseFloat(savedStampH) : 18);

        const savedTitleText = localStorage.getItem(_uid + "_easyinvoice_titleText");
        setTitleText(savedTitleText || "COMMERCIAL INVOICE");
        const savedTitleSize = localStorage.getItem(_uid + "_easyinvoice_titleFontSize");
        setTitleFontSize(savedTitleSize ? parseFloat(savedTitleSize) : 16);
        const savedTitleAlign = localStorage.getItem(_uid + "_easyinvoice_titleAlign");
        setTitleAlign(savedTitleAlign || "right");
        const savedTitleX = localStorage.getItem(_uid + "_easyinvoice_titleXOffset");
        setTitleXOffset(savedTitleX ? parseFloat(savedTitleX) : 0);
        const savedTitleY = localStorage.getItem(_uid + "_easyinvoice_titleYOffset");
        setTitleYOffset(savedTitleY ? parseFloat(savedTitleY) : 0);

        const savedInvTheme = localStorage.getItem(_uid + "_easyinvoice_invoiceTheme");
        setInvoiceThemeId(savedInvTheme || "classic");
        const savedPackTheme = localStorage.getItem(_uid + "_easyinvoice_packingTheme");
        setPackingThemeId(savedPackTheme || "classic");
        const savedPoTheme = localStorage.getItem(_uid + "_easyinvoice_poTheme");
        setPoThemeId(savedPoTheme || "classic");
        const savedSoTheme = localStorage.getItem(_uid + "_easyinvoice_soTheme");
        setSoThemeId(savedSoTheme || "classic");
        const savedPiTheme = localStorage.getItem(_uid + "_easyinvoice_piTheme");
        setPiThemeId(savedPiTheme || "classic");

        const savedContainers = localStorage.getItem(_uid + "_easyinvoice_containers");
        if (savedContainers) {
          try {
            setContainers(JSON.parse(savedContainers));
          } catch {
            setContainers([]);
          }
        } else {
          setContainers([]);
        }

        const savedBanks = localStorage.getItem(_uid + "_easyinvoice_banks");
        if (savedBanks) {
          try {
            const banks = JSON.parse(savedBanks);
            if (Array.isArray(banks) && banks.length > 0) {
              setBank({
                accName: banks[0].accName || "",
                bankName: banks[0].bankName || "",
                accNo: banks[0].accNo || "",
                iban: banks[0].iban || "",
                swift: banks[0].swift || "",
                address: banks[0].address || "",
              });
            } else {
              setBank(DEFAULT_BANK);
            }
          } catch {
            setBank(DEFAULT_BANK);
          }
        } else {
          setBank(DEFAULT_BANK);
        }
      } catch (err) {
        console.warn("Tenant storage load warning:", err);
      }
      setHistory(loadHistory());
      setPackingHistory(loadPackingHistory());
      setPoHistory(loadPOHistory());
      setSoHistory(loadSOHistory());
      setPiHistory(loadPIHistory());
      optimizeStoredImages(user.uid);
      cleanupLocalStorageQuota(user.uid);
    } else {
      // User logged out: clean memory state to prevent cross-account bleeding
      _uid = "anon";
      setLogo(null);
      setSignature(null);
      setStamp(null);
      setSeller(DEFAULT_SELLER);
      setBuyer(DEFAULT_BUYER);
      setNotifyParty(DEFAULT_NOTIFY_PARTY);
      setContainers([]);
      setBank(DEFAULT_BANK);
      setHistory([]);
      setPackingHistory([]);
      setPoHistory([]);
      setSoHistory([]);
      setPiHistory([]);
      setSelectedInvoiceKeys([]);
      setEditingIndex(null);
    }
  }, [user]);

  // Leaving packing/PO/SO/PI mode must not leave their heading on the invoice editor
  useEffect(() => {
    if (isPackingMode || isPOMode || isSOMode || isPIMode) return;
    setTitleText((prev) =>
      prev === "PACKING LIST" || prev === "PURCHASE ORDER" || prev === "SALES ORDER" || prev === "PROFORMA INVOICE"
        ? localStorage.getItem(_uid + "_easyinvoice_titleText") || "COMMERCIAL INVOICE"
        : prev
    );
  }, [isPackingMode, isPOMode, isSOMode, isPIMode]);

  // Entering PO mode should default heading to PURCHASE ORDER
  useEffect(() => {
    if (!isPOMode) return;
    setTitleText((prev) =>
      !prev || ["COMMERCIAL INVOICE", "INVOICE", "TAX INVOICE", "PROFORMA INVOICE", "PACKING LIST", "SALES ORDER"].includes(prev)
        ? "PURCHASE ORDER"
        : prev
    );
  }, [isPOMode]);

  // Entering SO mode should default heading to SALES ORDER
  useEffect(() => {
    if (!isSOMode) return;
    setTitleText((prev) =>
      !prev || ["COMMERCIAL INVOICE", "INVOICE", "TAX INVOICE", "PROFORMA INVOICE", "PACKING LIST", "PURCHASE ORDER"].includes(prev)
        ? "SALES ORDER"
        : prev
    );
  }, [isSOMode]);

  // Entering PI mode should default heading to PROFORMA INVOICE
  useEffect(() => {
    if (!isPIMode) return;
    setTitleText((prev) =>
      !prev || ["COMMERCIAL INVOICE", "INVOICE", "TAX INVOICE", "PACKING LIST", "PURCHASE ORDER", "SALES ORDER"].includes(prev)
        ? "PROFORMA INVOICE"
        : prev
    );
  }, [isPIMode]);

  // Sync to Firebase on local changes (Monkey-patching localStorage)
  useEffect(() => {
    if (!user) return;
    const uid = user.uid;

    const originalSetItem = localStorage.setItem;
    const originalRemoveItem = localStorage.removeItem;

    localStorage.setItem = function (key, value) {
      try {
        originalSetItem.apply(this, arguments);
      } catch (storageErr) {
        console.warn("localStorage quota exceeded in setItem, triggering automated cleanup:", storageErr);
        try {
          cleanupLocalStorageQuota(uid);
          originalSetItem.apply(this, arguments);
        } catch {}
      }

      if (window.isSyncingFromFirestore) return;

      if (key.startsWith(uid + "_")) {
        // Trigger React UI update for datalists & local lists immediately
        setSyncCounter((prev) => prev + 1);

        const cleanKey = key.substring(uid.length + 1);
        // Mark as pending so a stale snapshot can't overwrite this newer local value
        localDirty[key] = true;

        let valToStore = value;
        try {
          valToStore = JSON.parse(value);
        } catch {}

        const docRef = doc(db, "user_data", uid);
        setDoc(docRef, { [cleanKey]: valToStore }, { merge: true })
          .then(() => {
            // Confirmed synced — snapshots may now apply for this key
            localDirty[key] = false;
          })
          .catch((err) => {
            console.warn("Firestore sync warning:", err);
            // Keep localDirty = true: the server copy is stale for this key,
            // so snapshots must not overwrite the newer local value.
          });
      }
    };

    localStorage.removeItem = function (key) {
      try {
        originalRemoveItem.apply(this, arguments);
      } catch (storageErr) {
        console.warn("localStorage error in removeItem:", storageErr);
      }

      if (window.isSyncingFromFirestore) return;

      if (key.startsWith(uid + "_")) {
        setSyncCounter((prev) => prev + 1);
        const cleanKey = key.substring(uid.length + 1);
        // Mark as pending so a stale snapshot can't resurrect the deleted value
        localDirty[key] = true;
        const docRef = doc(db, "user_data", uid);
        updateDoc(docRef, { [cleanKey]: deleteField() })
          .then(() => {
            localDirty[key] = false;
          })
          .catch((err) => {
            console.warn("Firestore delete warning:", err);
          });
      }
    };

    return () => {
      localStorage.setItem = originalSetItem;
      localStorage.removeItem = originalRemoveItem;
    };
  }, [user]);

  // Firestore Snapshot listener for real-time synchronization between clients
  useEffect(() => {
    if (!user) return;
    const uid = user.uid;
    const docRef = doc(db, "user_data", uid);

    const unsub = onSnapshot(docRef, (docSnap) => {
      if (docSnap.exists()) {
        window.isSyncingFromFirestore = true;
        const data = docSnap.data();

        let updatedAny = false;

        // Write all snapshot fields to localStorage
        Object.keys(data).forEach((key) => {
          const rawKey = uid + "_" + key;
          const val = data[key];
          const strVal = typeof val === "object" ? JSON.stringify(val) : String(val);

          // Never overwrite a key that has a newer local write still pending
          // sync (or whose last sync failed) — otherwise local data gets lost.
          if (localDirty[rawKey]) return;

          if (localStorage.getItem(rawKey) !== strVal) {
            try {
              localStorage.setItem(rawKey, strVal);
            } catch (err) {
              console.warn("Storage sync write error:", err);
            }
            updatedAny = true;
          }
        });

        // Sync React States for immediate live updates on screen
        if (data.easyinvoice_selectedLogo !== undefined) {
          setLogo(data.easyinvoice_selectedLogo || null);
        } else {
          const localL = localStorage.getItem(uid + "_easyinvoice_selectedLogo");
          setLogo(localL || null);
        }

        if (data.easyinvoice_selectedSignature !== undefined) {
          setSignature(data.easyinvoice_selectedSignature || null);
        } else {
          const localS = localStorage.getItem(uid + "_easyinvoice_selectedSignature");
          setSignature(localS || null);
        }

        if (data.easyinvoice_selectedStamp !== undefined) {
          setStamp(data.easyinvoice_selectedStamp || null);
        } else {
          const localSt = localStorage.getItem(uid + "_easyinvoice_selectedStamp");
          setStamp(localSt || null);
        }

        if (data.easyinvoice_logoWidth !== undefined) setLogoWidth(Number(data.easyinvoice_logoWidth));
        if (data.easyinvoice_logoHeight !== undefined) setLogoHeight(Number(data.easyinvoice_logoHeight));

        if (data.easyinvoice_sigWidth !== undefined) setSigWidth(Number(data.easyinvoice_sigWidth));
        if (data.easyinvoice_sigHeight !== undefined) setSigHeight(Number(data.easyinvoice_sigHeight));

        if (data.easyinvoice_stampWidth !== undefined) setStampWidth(Number(data.easyinvoice_stampWidth));
        if (data.easyinvoice_stampHeight !== undefined) setStampHeight(Number(data.easyinvoice_stampHeight));

        if (data.easyinvoice_titleText !== undefined) setTitleText(data.easyinvoice_titleText);
        if (data.easyinvoice_titleFontSize !== undefined) setTitleFontSize(Number(data.easyinvoice_titleFontSize));
        if (data.easyinvoice_titleAlign !== undefined) setTitleAlign(data.easyinvoice_titleAlign);
        if (data.easyinvoice_titleXOffset !== undefined) setTitleXOffset(Number(data.easyinvoice_titleXOffset));
        if (data.easyinvoice_titleYOffset !== undefined) setTitleYOffset(Number(data.easyinvoice_titleYOffset));

        if (Array.isArray(data.easyinvoice_history)) {
          const validHistory = data.easyinvoice_history.filter((inv) => {
            if (!inv) return false;
            const no = (inv.meta?.invoiceNo || "").trim();
            const buyer = (inv.buyer?.name || "").trim();
            const hasItems = Array.isArray(inv.items) && inv.items.some((it) => it && (it.desc || it.qty || it.rate));
            return Boolean(no || buyer || hasItems);
          });
          setHistory(validHistory);
        }

        if (Array.isArray(data.easyinvoice_packinghistory)) {
          const validPacking = data.easyinvoice_packinghistory.filter((pack) => {
            if (!pack) return false;
            const no = (pack.meta?.invoiceNo || "").trim();
            const buyer = (pack.buyer?.name || "").trim();
            const hasItems = Array.isArray(pack.packingItems) && pack.packingItems.length > 0;
            return Boolean(no || buyer || hasItems);
          });
          setPackingHistory(validPacking);
        }

        if (Array.isArray(data.easyinvoice_pohistory)) {
          const validPOs = data.easyinvoice_pohistory.filter((po) => {
            if (!po) return false;
            const no = (po.meta?.invoiceNo || "").trim();
            const buyer = (po.buyer?.name || "").trim();
            const hasItems = Array.isArray(po.items) && po.items.some((it) => it && (it.description || it.qty || it.rate));
            return Boolean(no || buyer || hasItems);
          });
          setPoHistory(validPOs);
        }

        if (Array.isArray(data.easyinvoice_sohistory)) {
          const validSOs = data.easyinvoice_sohistory.filter((so) => {
            if (!so) return false;
            const no = (so.meta?.invoiceNo || "").trim();
            const buyer = (so.buyer?.name || "").trim();
            const hasItems = Array.isArray(so.items) && so.items.some((it) => it && (it.description || it.qty || it.rate));
            return Boolean(no || buyer || hasItems);
          });
          setSoHistory(validSOs);
        }

        if (Array.isArray(data.easyinvoice_pihistory)) {
          const validPIs = data.easyinvoice_pihistory.filter((pi) => {
            if (!pi) return false;
            const no = (pi.meta?.invoiceNo || "").trim();
            const buyer = (pi.buyer?.name || "").trim();
            const hasItems = Array.isArray(pi.items) && pi.items.some((it) => it && (it.description || it.qty || it.rate));
            return Boolean(no || buyer || hasItems);
          });
          setPiHistory(validPIs);
        }

        if (data.easyinvoice_company) {
          const comp = data.easyinvoice_company;
          setSeller({
            name: comp.name || "",
            addr1: comp.addr1 || "",
            addr2: comp.addr2 || "",
            trn: comp.trn || "",
            contactPerson: comp.contact || "",
            contact: comp.contact || "",
            email: comp.email || "",
          });
        }

        if (Array.isArray(data.easyinvoice_banks) && data.easyinvoice_banks.length > 0) {
          const b = data.easyinvoice_banks[0];
          setBank({
            accName: b.accName || "",
            bankName: b.bankName || "",
            accNo: b.accNo || "",
            iban: b.iban || "",
            swift: b.swift || "",
            address: b.address || "",
          });
        }

        if (Array.isArray(data.easyinvoice_containers)) {
          setContainers(data.easyinvoice_containers);
        }

        if (updatedAny) {
          // Increment sync counter to force App component to re-read datalists from localStorage
          setSyncCounter((prev) => prev + 1);
        }

        window.isSyncingFromFirestore = false;
      } else {
        // First login: upload all local storage items for this user to initialize firestore
        const initialData = {};
        for (let i = 0; i < localStorage.length; i++) {
          const rawKey = localStorage.key(i);
          if (rawKey && rawKey.startsWith(uid + "_")) {
            const cleanKey = rawKey.substring(uid.length + 1);
            const val = localStorage.getItem(rawKey);
            try {
              initialData[cleanKey] = JSON.parse(val);
            } catch {
              initialData[cleanKey] = val;
            }
          }
        }
        if (Object.keys(initialData).length > 0) {
          setDoc(docRef, initialData, { merge: true }).catch((err) => {
            console.warn("Firestore initial save warning:", err);
          });
        }
      }
    }, (err) => {
      console.warn("Firestore snapshot listener warning:", err);
    });

    return unsub;
  }, [user]);

  // Show auth pages before rendering the invoice app
  if (authLoading) {
    return <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#f4f4f2", fontFamily: "Arial" }}>
      <div style={{ fontSize: 16, color: "#888" }}>Loading…</div>
    </div>;
  }

  if (!user) {
    return <AuthPage onLogin={() => {}} />;
  }

  // Set UID for scoped localStorage
  _uid = user?.uid || "";

  const enteredContainers = containers.filter(c => (c.containerNo && c.containerNo.trim()) || (c.sealNo && c.sealNo.trim()));
  const hasContainers = enteredContainers.length > 0;
  const hasNotify = Object.values(notifyParty).some((v) => v && v.trim());

  // ---------- Datalists from saved management data ----------
  const dlCurrencies = loadList("easyinvoice_currencies");
  const dlLoading = loadList("easyinvoice_loadingLocs");
  const dlFinalDest = loadList("easyinvoice_finalDests");
  const dlOrigins = loadList("easyinvoice_origins");
  const dlPaymentTerms = loadList("easyinvoice_paymentTerms");
  const dlItemNames = loadList("easyinvoice_itemNames");
  const dlQtyUnits = loadList("easyinvoice_qtyUnits");
  const dlCustomers = loadList("easyinvoice_customers");
  const dlBanks = loadList("easyinvoice_banks");

  // ---------- render ----------
  return (
    <div
      style={{
        fontFamily: "Arial, Helvetica, sans-serif",
        background: "#f4f4f2",
        minHeight: "100vh",
      }}
    >
      {/* Datalists for autocomplete */}
      <datalist id="dl-currency">{dlCurrencies.map((c, i) => <option key={i} value={typeof c === "string" ? c : c.code} />)}</datalist>
      <datalist id="dl-loading">{dlLoading.map((c, i) => <option key={i} value={c} />)}</datalist>
      <datalist id="dl-finalDest">{dlFinalDest.map((c, i) => <option key={i} value={c} />)}</datalist>
      <datalist id="dl-origins">{dlOrigins.map((c, i) => <option key={i} value={c} />)}</datalist>
      <datalist id="dl-paymentTerms">{dlPaymentTerms.map((c, i) => <option key={i} value={c} />)}</datalist>
      <datalist id="dl-itemNames">{dlItemNames.map((c, i) => <option key={i} value={c} />)}</datalist>
      <datalist id="dl-qtyUnits">{dlQtyUnits.map((c, i) => <option key={i} value={c} />)}</datalist>
      <datalist id="dl-customers">{dlCustomers.map((c, i) => <option key={i} value={c.name} />)}</datalist>
      <datalist id="dl-transport"><option value="SEA" /><option value="AIR" /><option value="ROAD" /><option value="COURIER" /></datalist>

      <style>{`
        .app-layout {
          display: grid;
          grid-template-columns: 360px 1fr;
          gap: 20px;
        }
        @media (max-width: 991px) {
          .app-layout {
            grid-template-columns: 1fr;
            padding: 10px !important;
            gap: 15px;
          }
          .print-area-wrapper {
            overflow-x: auto;
            width: 100%;
            -webkit-overflow-scrolling: touch;
            border: 1px solid #e2e8f0;
            border-radius: 8px;
            background: #fff;
          }
          .print-area {
            min-width: 794px;
          }
        }
        @media print {
          .no-print { display: none !important; }
          .print-area { box-shadow: none !important; margin: 0 !important; }
          body { background: white !important; }
        }
        input:focus, textarea:focus { border-color: #1c1c1c !important; }
        button { font-family: inherit; cursor: pointer; }
        .quick-entry { max-width: 760px; margin: 0 auto; padding: 24px 16px 40px; }
        .quick-entry-page { min-height: 100vh; box-sizing: border-box; background: #f4f4f2; }
        .quick-entry-card { background: #fff; border: 1px solid #e4e4e0; border-radius: 14px; padding: 22px; box-shadow: 0 8px 24px rgba(28,28,28,0.06); }
        .quick-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
        .quick-field { min-width: 0; }
        .quick-field label { display: block; margin-bottom: 5px; font-size: 12px; font-weight: 700; color: #555; }
        .quick-field input, .quick-field select, .quick-field textarea { width: 100%; box-sizing: border-box; min-height: 44px; padding: 10px 11px; border: 1px solid #d4d4d4; border-radius: 7px; font: inherit; font-size: 14px; background: #fff; }
        .quick-field textarea { min-height: 82px; resize: vertical; }
        .quick-row { display: grid; grid-template-columns: minmax(0, 2fr) 72px 82px 68px minmax(100px, 1fr) 30px; gap: 8px; align-items: end; margin-top: 10px; }
        .quick-summary { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; grid-column: 2 / -1; }
        .quick-actions { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
        @media (max-width: 560px) {
          .quick-entry { padding: 12px 10px 28px; }
          .quick-entry-card { padding: 15px; border-radius: 10px; }
          .quick-grid, .quick-actions { grid-template-columns: 1fr; }
          .quick-summary { grid-column: 1 / -1; }
          .quick-row { grid-template-columns: 1fr 1fr; }
          .quick-row .quick-description { grid-column: 1 / -1; }
          .quick-row .quick-amount { grid-column: 1 / 2; }
          .quick-row button { min-height: 44px; }
        }
        @keyframes slideUp { from { opacity: 0; transform: translateY(20px); } to { opacity: 1; transform: translateY(0); } }
      `}</style>

      {/* Toast */}
      {toast && (
        <div
          style={{
            position: "fixed",
            bottom: 24,
            right: 24,
            background: "#1c1c1c",
            color: "#fff",
            padding: "12px 24px",
            borderRadius: 8,
            fontSize: 13,
            fontWeight: 600,
            zIndex: 9999,
            animation: "slideUp 0.3s ease",
            boxShadow: "0 4px 12px rgba(0,0,0,0.15)",
          }}
        >
          {toast}
        </div>
      )}

      {/* Create Packing List Prompt */}
      {showPackingPrompt && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.4)",
            zIndex: 4000,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
          onClick={() => setShowPackingPrompt(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "#fff",
              borderRadius: 12,
              padding: 26,
              maxWidth: 430,
              width: "90%",
              textAlign: "center",
              boxShadow: "0 8px 30px rgba(0,0,0,0.2)",
            }}
          >
            <div style={{ fontSize: 36, marginBottom: 8 }}>📦</div>
            <h3 style={{ margin: "0 0 8px", fontSize: 17, fontWeight: 800, color: "#1c1c1c" }}>
              Create Packing List too?
            </h3>
            <p style={{ margin: "0 0 20px", fontSize: 13.5, color: "#555", lineHeight: 1.55 }}>
              Want to insert this invoice's data to make the packing list also?
              <br />
              <span style={{ fontSize: 12, color: "#888" }}>
                The packing list form will open pre-filled — you can fill the remaining details and save/download it.
              </span>
            </p>
            <div style={{ display: "flex", gap: 10 }}>
              <button
                onClick={() => {
                  setShowPackingPrompt(false);
                  populatePackingFromInvoice();
                }}
                style={{
                  flex: 1,
                  padding: "11px",
                  fontSize: 13,
                  fontWeight: 700,
                  color: "#fff",
                  background: "#1a4fa0",
                  border: "none",
                  borderRadius: 7,
                  cursor: "pointer",
                }}
              >
                Yes, create packing list
              </button>
              <button
                onClick={() => setShowPackingPrompt(false)}
                style={{
                  flex: 1,
                  padding: "11px",
                  fontSize: 13,
                  fontWeight: 600,
                  color: "#1c1c1c",
                  background: "#fff",
                  border: "1px solid #1c1c1c",
                  borderRadius: 7,
                  cursor: "pointer",
                }}
              >
                No, just save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Log History Audit View (Full Screen Dedicated Layout) */}
      {showLogHistory && (
        <LogHistoryView
          user={user}
          seller={seller}
          setSeller={setSeller}
          setBuyer={setBuyer}
          onBackToInvoices={navigateToInvoices}
          onBackToPacking={navigateToPacking}
          onBackToPurchaseOrders={navigateToPurchaseOrders}
          onBackToSalesOrders={navigateToSalesOrders}
          onBackToProformaInvoices={navigateToProformaInvoices}
          onBackToEditor={navigateToEditor}
          onDataChange={() => setSyncCounter((c) => c + 1)}
        />
      )}

      {!showLogHistory && quickEntryMode && (
        <div className="quick-entry-page no-print">
          <div className="quick-entry no-print">
          <div className="quick-entry-card">
            <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "flex-start", marginBottom: 18 }}>
              <div>
                <div style={{ fontSize: 24, fontWeight: 900, color: "#1c1c1c" }}>Quick Entry</div>
                <div style={{ marginTop: 4, color: "#777", fontSize: 13 }}>Urgent document entry</div>
              </div>
              <button onClick={() => { setQuickEntryMode(false); setShowHistory(true); setShowPackingHistory(false); setIsPackingMode(false); }} style={{ minHeight: 40, padding: "8px 12px", border: "1px solid #d4d4d4", borderRadius: 7, background: "#fff", fontWeight: 700 }}>Close</button>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginBottom: 18 }}>
              {[{ label: "Invoice", value: quickInvoiceChecked, set: setQuickInvoiceChecked }, { label: "Packing List", value: quickPackingChecked, set: setQuickPackingChecked }].map((type) => (
                <label key={type.label} style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 44, padding: "0 13px", border: `1px solid ${type.value ? "#1a4fa0" : "#d4d4d4"}`, borderRadius: 7, background: type.value ? "#eef4ff" : "#fff", cursor: "pointer", fontWeight: 700, fontSize: 13 }}>
                  <input type="checkbox" checked={type.value} onChange={(e) => type.set(e.target.checked)} style={{ width: 18, height: 18, accentColor: "#1a4fa0" }} />
                  {type.label}
                </label>
              ))}
              <span style={{ alignSelf: "center", color: "#777", fontSize: 12 }}>Select one or both</span>
            </div>

            <div className="quick-grid">
              <div className="quick-field"><label>{quickPackingChecked && !quickInvoiceChecked ? "Packing Reference Number" : "Invoice Number"}</label><input value={quickReference} onChange={(e) => setQuickReference(e.target.value)} placeholder="Enter reference number" /></div>
              <div className="quick-field"><label>Date</label><input type="date" value={quickDate} onChange={(e) => setQuickDate(e.target.value)} /></div>
              <div className="quick-field"><label>Transport Type</label><input list="dl-transport" value={quickTransport} onChange={(e) => setQuickTransport(e.target.value)} placeholder="e.g. SEA" /></div>
              <div className="quick-field"><label>Bank Account</label><select value={quickBankIndex} onChange={(e) => setQuickBankIndex(e.target.value)}><option value="">Choose saved bank</option>{dlBanks.map((bankOption, index) => <option key={index} value={index}>{bankOption.bankName} ({bankOption.accNo})</option>)}</select></div>
              <div className="quick-field" style={{ gridColumn: "1 / -1" }}><label>Packing Details</label><textarea value={quickPacking} onChange={(e) => setQuickPacking(e.target.value)} placeholder="Enter packing details" /></div>
              <div className="quick-field" style={{ gridColumn: "1 / -1" }}><label>Consignee / Buyer</label><select value={quickBuyer.name} onChange={(e) => {
                const selected = dlCustomers.find((customer) => customer.name === e.target.value);
                if (selected) {
                  setQuickBuyer(partyFrom(selected));
                } else {
                  setQuickBuyer({ ...quickBuyer, name: e.target.value });
                }
              }}><option value="">Choose saved customer</option>{dlCustomers.map((customer, index) => <option key={index} value={customer.name}>{customer.name}</option>)}</select></div>
            </div>

            <div style={{ marginTop: 20, borderTop: "1px solid #ecece8", paddingTop: 16 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}><strong style={{ fontSize: 15 }}>Material Lines</strong><span style={{ fontSize: 12, color: "#777" }}>Amount = Quantity x Rate</span></div>
              {quickRows.map((row, index) => {
                const amount = (parseFloat(row.qty) || 0) * (parseFloat(row.rate) || 0);
                return <div className="quick-row" key={index}>
                  <div className="quick-field quick-description"><label>Description</label><select value={row.description} onChange={(e) => updateQuickRow(index, "description", e.target.value)}><option value="">Choose saved item</option>{dlItemNames.map((itemName, itemIndex) => <option key={itemIndex} value={typeof itemName === "string" ? itemName : itemName.name}>{typeof itemName === "string" ? itemName : itemName.name}</option>)}</select></div>
                  <div className="quick-field"><label>Qty</label><input inputMode="decimal" value={row.qty} onChange={(e) => updateQuickRow(index, "qty", e.target.value)} placeholder="0" /></div>
                  <div className="quick-field"><label>Rate</label><input inputMode="decimal" value={row.rate} onChange={(e) => updateQuickRow(index, "rate", e.target.value)} placeholder="0" /></div>
                  <div className="quick-field"><label>Per</label><input value={row.per} onChange={(e) => updateQuickRow(index, "per", e.target.value)} placeholder="MTS" /></div>
                  <div className="quick-field quick-amount"><label>Amount</label><input value={amount ? amount.toFixed(2) : ""} readOnly /></div>
                  <button aria-label="Remove material line" title="Remove material line" disabled={quickRows.length === 1} onClick={() => setQuickRows((rows) => rows.filter((_, rowIndex) => rowIndex !== index))} style={{ width: 30, height: 30, padding: 0, border: "none", borderRadius: "50%", background: quickRows.length === 1 ? "#f2f2f2" : "#fff1f1", color: quickRows.length === 1 ? "#aaa" : "#b3261e", fontSize: 18, lineHeight: 1, alignSelf: "center" }}>−</button>
                </div>;
              })}
              <div style={{ display: "flex", justifyContent: "center", marginTop: 12 }}>
                <button aria-label="Add material line" title="Add material line" onClick={() => setQuickRows((rows) => [...rows, { description: "", qty: "", rate: "", per: "MTS" }])} style={{ width: 38, height: 38, padding: 0, border: "1px solid #1a4fa0", borderRadius: "50%", background: "#f5f8ff", color: "#1a4fa0", fontWeight: 800, fontSize: 24, lineHeight: 1 }}>+</button>
              </div>
            </div>

            <div className="quick-grid" style={{ marginTop: 16, alignItems: "end" }}>
              <div className="quick-field" style={{ maxWidth: 92 }}><label>VAT %</label><input inputMode="decimal" value={quickVat} onChange={(e) => setQuickVat(e.target.value)} placeholder="0" /></div>
              <div className="quick-summary">
                <div style={{ padding: "10px 12px", borderRadius: 7, background: "#f5f8ff", border: "1px solid #dce7ff" }}><div style={{ fontSize: 11, color: "#667085", fontWeight: 700 }}>TOTAL QUANTITY</div><div style={{ marginTop: 3, fontSize: 17, fontWeight: 800, color: "#1a4fa0" }}>{quickRows.reduce((total, row) => total + (parseFloat(row.qty) || 0), 0).toFixed(3)}</div></div>
                <div style={{ padding: "10px 12px", borderRadius: 7, background: "#f5f8ff", border: "1px solid #dce7ff" }}><div style={{ fontSize: 11, color: "#667085", fontWeight: 700 }}>TOTAL AMOUNT</div><div style={{ marginTop: 3, fontSize: 17, fontWeight: 800, color: "#1a4fa0" }}>{quickRows.reduce((total, row) => total + ((parseFloat(row.qty) || 0) * (parseFloat(row.rate) || 0)), 0).toFixed(2)}</div></div>
              </div>
            </div>
            <div className="quick-actions" style={{ marginTop: 22 }}>
              <button onClick={() => runQuickAction("save")} style={{ minHeight: 48, border: "1px solid #1c1c1c", borderRadius: 7, background: "#fff", fontWeight: 800 }}>1. Save Only</button>
              <button onClick={() => runQuickAction("download")} disabled={pdfBusy} style={{ minHeight: 48, border: "none", borderRadius: 7, background: pdfBusy ? "#888" : "#1c1c1c", color: "#fff", fontWeight: 800 }}>2. Download Only</button>
              <button onClick={() => runQuickAction("both")} disabled={pdfBusy} style={{ minHeight: 48, border: "none", borderRadius: 7, background: pdfBusy ? "#888" : "#1a4fa0", color: "#fff", fontWeight: 800 }}>3. Save and Download</button>
            </div>
          </div>
        </div>
        </div>
      )}

      {/* Invoices List Panel (Full Page View) */}
      {!showLogHistory && !quickEntryMode && showHistory && (
        <div
          style={{
            width: "100%",
            minHeight: "100vh",
            boxSizing: "border-box",
            padding: "24px 28px 40px",
            display: "flex",
            flexDirection: "column",
          }}
        >
          {/* Header */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: 24,
            }}
          >
            <div>
              <h1 style={{ margin: 0, fontSize: 28, fontWeight: 900, letterSpacing: "-0.5px" }}>
                Invoices List
              </h1>
              <p style={{ margin: "4px 0 0", fontSize: 13, color: "#666" }}>
                Manage, edit, and download your saved invoices.
              </p>
            </div>
            <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
              {showInvoiceSearch && (
                <input
                  type="text"
                  placeholder="Search invoices..."
                  value={invoiceSearchQuery}
                  onChange={(e) => setInvoiceSearchQuery(e.target.value)}
                  style={{
                    padding: "8px 12px",
                    fontSize: 13,
                    border: "1px solid #1c1c1c",
                    borderRadius: 8,
                    outline: "none",
                    width: 200,
                  }}
                  autoFocus
                />
              )}
              <button
                onClick={() => {
                  setShowInvoiceSearch(!showInvoiceSearch);
                  if (showInvoiceSearch) setInvoiceSearchQuery("");
                }}
                style={{
                  padding: "8px 10px",
                  fontSize: 14,
                  border: "1px solid #1c1c1c",
                  borderRadius: 8,
                  background: showInvoiceSearch ? "#1c1c1c" : "#fff",
                  color: showInvoiceSearch ? "#fff" : "#1c1c1c",
                  cursor: "pointer",
                }}
                title="Search Invoices"
              >
                🔍
              </button>
              <button
                onClick={navigateToPurchaseOrders}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#991b1b",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
                title="View Purchase Orders"
              >
                🛒 Purchase Orders
              </button>
              <button
                onClick={navigateToSalesOrders}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#065f46",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
                title="View Sales Orders"
              >
                📋 Sales Orders
              </button>
              <button
                onClick={navigateToProformaInvoices}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#1e3a8a",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
                title="View Proforma Invoices"
              >
                📑 Proforma Invoices
              </button>
              <button
                onClick={navigateToLogHistory}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#1c1c1c",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
                title="View audit logs history"
              >
                📜 Log History
              </button>
              <ManagementMenu uid={user?.uid || ""} sellers={seller} setSellers={setSeller} setBuyer={setBuyer} onPackingListClick={navigateToPacking} onInvoiceListClick={navigateToInvoices} onPurchaseOrderClick={navigateToPurchaseOrders} onSalesOrderClick={navigateToSalesOrders} onProformaInvoiceClick={navigateToProformaInvoices} onLogHistoryClick={navigateToLogHistory} onDataChange={() => setSyncCounter((c) => c + 1)} />
              <button
                onClick={() => setShowDetailMode((prev) => !prev)}
                style={{
                  padding: "9px 14px",
                  fontSize: 13,
                  fontWeight: 700,
                  border: showDetailMode ? "1px solid #1c1c1c" : "1px solid #d4d4d4",
                  borderRadius: 8,
                  background: showDetailMode ? "#1c1c1c" : "#fff",
                  color: showDetailMode ? "#fff" : "#1c1c1c",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  transition: "all 0.15s ease",
                }}
                title="Toggle inline line-item details (Item Description, Quantity, Rate, Amount)"
              >
                <span>📑</span>
                <span>DTL</span>
                <span style={{ fontSize: 10, padding: "1px 5px", borderRadius: 4, fontWeight: 800, background: showDetailMode ? "#fff" : "#f0f0f0", color: showDetailMode ? "#1c1c1c" : "#666" }}>
                  {showDetailMode ? "ON" : "OFF"}
                </span>
              </button>
              <button onClick={openQuickEntry} style={{ padding: "10px 14px", fontSize: 13, fontWeight: 700, border: "1px solid #1a4fa0", borderRadius: 8, background: "#eef4ff", color: "#1a4fa0", cursor: "pointer" }}>⚡ Quick Entry</button>
              <button
                onClick={() => {
                  resetForNewDocument(false);
                  setShowHistory(false);
                  setShowPackingHistory(false);
                  setIsPackingMode(false);
                }}
                style={{
                  padding: "10px 20px",
                  fontSize: 13,
                  fontWeight: 700,
                  border: "none",
                  borderRadius: 8,
                  background: "#1c1c1c",
                  color: "#fff",
                  cursor: "pointer",
                  boxShadow: "0 2px 6px rgba(0,0,0,0.1)",
                }}
              >
                ➕ Create Invoice
              </button>
            </div>
          </div>

          {/* List Card */}
          <div
            style={{
              background: "#fff",
              borderRadius: 12,
              padding: "24px 28px",
              boxShadow: "0 4px 20px rgba(0,0,0,0.05)",
              flex: 1,
              display: "flex",
              flexDirection: "column",
              boxSizing: "border-box",
              width: "100%",
            }}
          >
            {activeOpts !== null && <div style={{ position: "fixed", inset: 0, zIndex: 99 }} onClick={() => setActiveOpts(null)} />}
            {history.length === 0 ? (
              <div style={{ textAlign: "center", padding: "40px 0", color: "#888" }}>
                <div style={{ fontSize: 40, marginBottom: 12 }}>📋</div>
                <p style={{ margin: 0, fontSize: 14 }}>
                  No saved invoices yet. Click <strong>Create Invoice</strong> to get started.
                </p>
              </div>
            ) : (
              <div style={{ flex: 1, display: "flex", flexDirection: "column" }}>
                {/* Filter and Sort Toolbar */}
                <div style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  marginBottom: 20,
                  padding: "12px 16px",
                  background: "#f9f9f8",
                  borderRadius: 10,
                  border: "1px solid #e5e5e5",
                  fontSize: 13,
                }}>
                  {/* Sort Selection */}
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 700, color: "#444", fontSize: 12 }}>Sort By:</span>
                    <select
                      value={invoiceSort}
                      onChange={(e) => setInvoiceSort(e.target.value)}
                      style={{
                        padding: "6px 12px",
                        fontSize: 12,
                        fontWeight: 600,
                        border: "1px solid #ccc",
                        borderRadius: 6,
                        background: "#fff",
                        color: "#1c1c1c",
                        cursor: "pointer",
                        outline: "none",
                      }}
                    >
                      <option value="latest_created">1. Latest Added Time / Date</option>
                      <option value="oldest_created">2. Oldest Added Time / Date</option>
                      <option value="latest_invoice">3. Latest Invoice Date</option>
                      <option value="oldest_invoice">4. Oldest Invoice Date</option>
                    </select>
                  </div>

                  {/* Customer Wise Filter */}
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 700, color: "#444", fontSize: 12 }}>Customer:</span>
                    <select
                      value={invoiceCustomerFilter}
                      onChange={(e) => setInvoiceCustomerFilter(e.target.value)}
                      style={{
                        padding: "6px 12px",
                        fontSize: 12,
                        fontWeight: 600,
                        border: invoiceCustomerFilter ? "1.5px solid #1c1c1c" : "1px solid #ccc",
                        borderRadius: 6,
                        background: invoiceCustomerFilter ? "#f0f4ff" : "#fff",
                        color: "#1c1c1c",
                        cursor: "pointer",
                        outline: "none",
                        maxWidth: 220,
                      }}
                      title="Customer Wise Filter"
                    >
                      <option value="">All Customers ({allCustomerOptions.length})</option>
                      {allCustomerOptions.map((custName) => (
                        <option key={custName} value={custName}>
                          {custName}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Period Filter */}
                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 700, color: "#444", fontSize: 12 }}>Filter Period:</span>
                    <div style={{ display: "inline-flex", background: "#e5e5e5", borderRadius: 6, padding: 2 }}>
                      <button
                        type="button"
                        onClick={() => setInvoiceDateFilterType("created")}
                        style={{
                          border: "none",
                          padding: "4px 9px",
                          fontSize: 11,
                          fontWeight: 700,
                          borderRadius: 4,
                          cursor: "pointer",
                          background: invoiceDateFilterType === "created" ? "#1c1c1c" : "transparent",
                          color: invoiceDateFilterType === "created" ? "#fff" : "#555",
                          transition: "all 0.15s ease",
                        }}
                      >
                        Added Date
                      </button>
                      <button
                        type="button"
                        onClick={() => setInvoiceDateFilterType("invoice")}
                        style={{
                          border: "none",
                          padding: "4px 9px",
                          fontSize: 11,
                          fontWeight: 700,
                          borderRadius: 4,
                          cursor: "pointer",
                          background: invoiceDateFilterType === "invoice" ? "#1c1c1c" : "transparent",
                          color: invoiceDateFilterType === "invoice" ? "#fff" : "#555",
                          transition: "all 0.15s ease",
                        }}
                      >
                        Invoice Date
                      </button>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <span style={{ fontSize: 11, color: "#666", fontWeight: 600 }}>From</span>
                      <input
                        type="date"
                        value={invoiceDateFrom}
                        onChange={(e) => setInvoiceDateFrom(e.target.value)}
                        style={{
                          padding: "4px 8px",
                          fontSize: 12,
                          border: "1px solid #ccc",
                          borderRadius: 6,
                          background: "#fff",
                          outline: "none",
                          cursor: "pointer",
                        }}
                      />
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <span style={{ fontSize: 11, color: "#666", fontWeight: 600 }}>To</span>
                      <input
                        type="date"
                        value={invoiceDateTo}
                        onChange={(e) => setInvoiceDateTo(e.target.value)}
                        style={{
                          padding: "4px 8px",
                          fontSize: 12,
                          border: "1px solid #ccc",
                          borderRadius: 6,
                          background: "#fff",
                          outline: "none",
                          cursor: "pointer",
                        }}
                      />
                    </div>

                    {(invoiceDateFrom || invoiceDateTo || invoiceSort !== "latest_created" || invoiceSearchQuery || invoiceCustomerFilter || filterSelectedOnly || hiddenInvoiceKeys.length > 0) && (
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        {hiddenInvoiceKeys.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setHiddenInvoiceKeys([]);
                              showToast("All hidden invoices restored");
                            }}
                            style={{
                              border: "1px solid #1a4fa0",
                              padding: "4px 10px",
                              fontSize: 11,
                              fontWeight: 700,
                              borderRadius: 6,
                              background: "#eef4ff",
                              color: "#1a4fa0",
                              cursor: "pointer",
                            }}
                            title="Unhide all hidden invoices"
                          >
                            👁️ Unhide All ({hiddenInvoiceKeys.length})
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setInvoiceDateFrom("");
                            setInvoiceDateTo("");
                            setInvoiceSort("latest_created");
                            setInvoiceSearchQuery("");
                            setInvoiceCustomerFilter("");
                            setFilterSelectedOnly(false);
                            setHiddenInvoiceKeys([]);
                          }}
                          style={{
                            border: "1px solid #d4d4d4",
                            padding: "4px 10px",
                            fontSize: 11,
                            fontWeight: 600,
                            borderRadius: 6,
                            background: "#fff",
                            color: "#b3261e",
                            cursor: "pointer",
                          }}
                          title="Clear filters"
                        >
                          ✕ Clear Filter
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {processedInvoices.length === 0 ? (
                  <div style={{ textAlign: "center", padding: "40px 0", color: "#888" }}>
                    <div style={{ fontSize: 32, marginBottom: 8 }}>🔍</div>
                    <p style={{ margin: "0 0 12px", fontSize: 14 }}>
                      {filterSelectedOnly ? "No invoices currently selected to show." : "No invoices match your search, customer, or date filter."}
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setInvoiceDateFrom("");
                        setInvoiceDateTo("");
                        setInvoiceSort("latest_created");
                        setInvoiceSearchQuery("");
                        setInvoiceCustomerFilter("");
                        setFilterSelectedOnly(false);
                        setHiddenInvoiceKeys([]);
                      }}
                      style={{
                        padding: "6px 14px",
                        fontSize: 12,
                        fontWeight: 600,
                        border: "1px solid #1c1c1c",
                        borderRadius: 6,
                        background: "#fff",
                        cursor: "pointer",
                      }}
                    >
                      Reset Filters
                    </button>
                  </div>
                ) : (
                  <div style={{ overflowX: "auto", width: "100%" }}>
                    {(() => {
                      const isSelectionActive = selectedInvoiceKeys.length > 0;
                      const targetInvoicesForSummary = isSelectionActive
                        ? processedInvoices.filter((inv) => selectedInvoiceKeys.includes(inv._key))
                        : processedInvoices;

                      const sumQty = targetInvoicesForSummary.reduce((sum, inv) => sum + (inv.items?.reduce((s, it) => s + (parseFloat(it.qty) || 0), 0) || 0), 0);
                      const sumValue = targetInvoicesForSummary.reduce((sum, inv) => sum + (inv.items?.reduce((s, it) => s + (parseFloat(it.qty) || 0) * (parseFloat(it.rate) || 0), 0) || 0), 0);
                      const sumVat = targetInvoicesForSummary.reduce((sum, inv) => {
                        const v = inv.items?.reduce((s, it) => s + (parseFloat(it.qty) || 0) * (parseFloat(it.rate) || 0), 0) || 0;
                        const pct = parseFloat(inv.vatPercent) || 0;
                        return sum + (v * pct) / 100;
                      }, 0);
                      const sumTotalValue = sumValue + sumVat;
                      const gridCols = "38px 115px 105px 80px 1.1fr 0.9fr 1.3fr 75px 95px 90px 105px 145px";

                      return (
                        <div style={{ minWidth: 1180 }}>
                          {/* Column headers */}
                          <div style={{ display: "grid", gridTemplateColumns: gridCols, gap: 10, padding: "12px 8px", borderBottom: "2px solid #1c1c1c", fontSize: 12, fontWeight: 700, color: "#555", alignItems: "center" }}>
                            <div style={{ display: "flex", justifyContent: "center", alignItems: "center" }}>
                              <input
                                type="checkbox"
                                checked={isAllSelected}
                                onChange={toggleSelectAll}
                                title={isAllSelected ? "Deselect all" : "Select all"}
                                style={{ width: 17, height: 17, cursor: "pointer", accentColor: "#1c1c1c" }}
                              />
                            </div>
                            <div>Created Date</div>
                            <div>Invoice's Date</div>
                            <div>Transport</div>
                            <div>Invoice No</div>
                            <div>Ref No</div>
                            <div>Buyer Name</div>
                            <div style={{ textAlign: "right" }}>Qty</div>
                            <div style={{ textAlign: "right" }}>Value</div>
                            <div style={{ textAlign: "right" }}>VAT</div>
                            <div style={{ textAlign: "right" }}>Total Value</div>
                            <div style={{ textAlign: "right" }}>Actions</div>
                          </div>

                          {/* Summary / Total Row (Top) */}
                          <div
                            style={{
                              display: "grid",
                              gridTemplateColumns: gridCols,
                              gap: 10,
                              padding: "11px 8px",
                              borderBottom: isSelectionActive ? "2px solid #1a4fa0" : "2px solid #e0e0e0",
                              background: isSelectionActive ? "#edf4ff" : "#f5f8ff",
                              fontSize: 13,
                              fontWeight: 800,
                              alignItems: "center",
                              color: "#1a4fa0",
                              transition: "background 0.2s ease, border 0.2s ease",
                            }}
                          >
                            <div></div>
                            <div style={{ gridColumn: "span 6", letterSpacing: "0.2px", display: "flex", alignItems: "center", gap: 6 }}>
                              <span>{isSelectionActive ? "🎯" : "📊"}</span>
                              <span>
                                {isSelectionActive
                                  ? `SELECTED TOTALS (${targetInvoicesForSummary.length} Selected)`
                                  : `TOTALS (${processedInvoices.length} ${processedInvoices.length === 1 ? "Invoice" : "Invoices"})`}
                              </span>
                            </div>
                            <div style={{ textAlign: "right", color: "#1a4fa0", fontWeight: 800 }}>{sumQty.toFixed(2)}</div>
                            <div style={{ textAlign: "right", color: "#1a4fa0", fontWeight: 800 }}>{sumValue.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
                            <div style={{ textAlign: "right", color: "#1a4fa0", fontWeight: 800 }}>{sumVat.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
                            <div style={{ textAlign: "right", color: "#1a4fa0", fontWeight: 900 }}>{sumTotalValue.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
                            <div></div>
                          </div>

                          {/* Invoice Rows */}
                          {processedInvoices.map((inv, i) => {
                            const totalQ = inv.items?.reduce((s, it) => s + (parseFloat(it.qty) || 0), 0) || 0;
                            const totalV = inv.items?.reduce((s, it) => s + (parseFloat(it.qty) || 0) * (parseFloat(it.rate) || 0), 0) || 0;
                            const vatPct = parseFloat(inv.vatPercent) || 0;
                            const vatAmount = (totalV * vatPct) / 100;
                            const totalValue = totalV + vatAmount;
                            const isSelected = selectedInvoiceKeys.includes(inv._key);

                            return (
                              <div
                                key={inv._key || i}
                                style={{
                                  display: "grid",
                                  gridTemplateColumns: gridCols,
                                  gap: 10,
                                  padding: "13px 8px",
                                  borderBottom: "1px solid #eee",
                                  fontSize: 13,
                                  alignItems: "center",
                                  background: isSelected ? "#f9fbff" : "transparent",
                                  transition: "background 0.15s ease",
                                }}
                              >
                                <div style={{ display: "flex", justifyContent: "center", alignItems: "center" }}>
                                  <input
                                    type="checkbox"
                                    checked={isSelected}
                                    onChange={() => toggleSelectInvoice(inv._key)}
                                    style={{ width: 17, height: 17, cursor: "pointer", accentColor: "#1a4fa0" }}
                                  />
                                </div>
                                <div>
                                  <div style={{ color: "#1c1c1c", fontWeight: 600 }}>{inv.savedAt ? new Date(inv.savedAt).toLocaleDateString() : "—"}</div>
                                  {inv.savedAt && (
                                    <div style={{ fontSize: 11, color: "#888", marginTop: 2 }}>
                                      {new Date(inv.savedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: true })}
                                    </div>
                                  )}
                                </div>
                                <div style={{ color: "#444", fontWeight: 500 }}>{inv.meta?.date ? (fmtDate(inv.meta.date) || inv.meta.date) : "—"}</div>
                                <div style={{ color: "#666" }}>{inv.meta?.transportType || "—"}</div>
                                <div style={{ fontWeight: 700, color: "#1c1c1c" }}>{inv.meta?.invoiceNo || "—"}</div>
                                <div style={{ color: "#444" }}>{inv.meta?.refNo || "—"}</div>
                                <div style={{ color: "#444", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }} title={inv.buyer?.name}>{inv.buyer?.name || "—"}</div>
                                <div style={{ textAlign: "right", color: "#444" }}>{totalQ ? totalQ.toFixed(2) : "0.00"}</div>
                                <div style={{ textAlign: "right", fontWeight: 500, color: "#444" }}>{totalV ? totalV.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "0.00"}</div>
                                <div style={{ textAlign: "right", color: vatAmount ? "#1c1c1c" : "#888" }}>
                                  <div>{vatAmount ? vatAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "0.00"}</div>
                                  {vatPct > 0 && <div style={{ fontSize: 10, color: "#888" }}>({vatPct}%)</div>}
                                </div>
                                <div style={{ textAlign: "right", fontWeight: 700, color: "#1c1c1c" }}>{totalValue ? totalValue.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "0.00"}</div>
                                <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                                  <button
                                    onClick={() => {
                                      const origIdx = inv._origIdx ?? history.indexOf(inv);
                                      loadInvoice(inv);
                                      setIsPackingMode(false);
                                      setEditingIndex(origIdx !== -1 ? origIdx : i);
                                    }}
                                    style={{ padding: "6px 10px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 6, background: "#fff", cursor: "pointer" }}
                                    title="Edit Invoice"
                                  >
                                    ✏️ Edit
                                  </button>
                                  <button
                                    onClick={() => downloadFromHistory(inv)}
                                    style={{ padding: "6px 10px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 6, background: "#fff", cursor: "pointer" }}
                                    title="Download PDF"
                                  >
                                    ⬇️ PDF
                                  </button>
                                  <button
                                    onClick={() => {
                                      const pw = prompt("Enter password 'abcd' to delete this invoice:");
                                      if (pw === "abcd") {
                                        const origIdx = inv._origIdx ?? history.indexOf(inv);
                                        deleteHistoryItem(origIdx !== -1 ? origIdx : i);
                                      } else if (pw !== null) {
                                        alert("Wrong password!");
                                      }
                                    }}
                                    style={{ padding: "6px 10px", fontSize: 12, border: "1px solid #ffcdd2", borderRadius: 6, background: "#ffe9e9", cursor: "pointer", color: "#b3261e" }}
                                    title="Delete"
                                  >
                                    🗑️
                                  </button>
                                </div>

                                {showDetailMode && inv.items && inv.items.length > 0 && (
                                  <div
                                    style={{
                                      gridColumn: "1 / -1",
                                      background: "#f8fafc",
                                      borderRadius: 8,
                                      padding: "10px 14px",
                                      margin: "6px 0 2px 38px",
                                      border: "1px solid #e2e8f0",
                                    }}
                                  >
                                    <div style={{ fontSize: 11, fontWeight: 700, color: "#475569", marginBottom: 6, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                      <span style={{ display: "flex", alignItems: "center", gap: 5 }}>
                                        <span>📦</span>
                                        <span>ITEM DETAILS ({inv.items.length} {inv.items.length === 1 ? "Item" : "Items"})</span>
                                      </span>
                                      <span style={{ fontSize: 11, color: "#64748b" }}>Qty × Rate (RT) = Amount</span>
                                    </div>
                                    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                                      {inv.items.map((it, itIdx) => {
                                        const itQ = parseFloat(it.qty) || 0;
                                        const itR = parseFloat(it.rate) || 0;
                                        const itAmt = itQ * itR;
                                        return (
                                          <div
                                            key={itIdx}
                                            style={{
                                              display: "grid",
                                              gridTemplateColumns: "2fr 130px 140px 140px",
                                              gap: 10,
                                              fontSize: 12.5,
                                              padding: "6px 12px",
                                              background: "#fff",
                                              borderRadius: 6,
                                              border: "1px solid #edf2f7",
                                              alignItems: "center",
                                            }}
                                          >
                                            <div style={{ fontWeight: 600, color: "#1e293b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={it.description}>
                                              <span style={{ color: "#94a3b8", marginRight: 6, fontSize: 11 }}>#{itIdx + 1}</span>
                                              {it.description || "—"}
                                            </div>
                                            <div style={{ color: "#475569" }}>
                                              <span style={{ fontSize: 11, color: "#94a3b8", marginRight: 4 }}>Qty:</span>
                                              <strong>{itQ ? itQ.toFixed(2) : "0.00"}</strong> <span style={{ fontSize: 11, color: "#888" }}>{it.per || ""}</span>
                                            </div>
                                            <div style={{ color: "#475569" }}>
                                              <span style={{ fontSize: 11, color: "#94a3b8", marginRight: 4 }}>RT:</span>
                                              <strong>{itR ? itR.toLocaleString("en-US", { minimumFractionDigits: 2 }) : "0.00"}</strong> <span style={{ fontSize: 11, color: "#888" }}>{it.per ? `/ ${it.per}` : ""}</span>
                                            </div>
                                            <div style={{ textAlign: "right", fontWeight: 700, color: "#1a4fa0" }}>
                                              <span style={{ fontSize: 11, color: "#94a3b8", marginRight: 4, fontWeight: 500 }}>Amount:</span>
                                              {itAmt ? itAmt.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "0.00"}
                                            </div>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Floating Bulk Action Toolbar */}
          {selectedInvoiceKeys.length > 0 && (
            <div
              style={{
                position: "fixed",
                bottom: 28,
                left: "50%",
                transform: "translateX(-50%)",
                zIndex: 3500,
                background: "#1c1c1c",
                color: "#fff",
                borderRadius: 14,
                padding: "10px 18px",
                display: "flex",
                alignItems: "center",
                gap: 14,
                boxShadow: "0 10px 30px rgba(0,0,0,0.35)",
                animation: "slideUp 0.25s ease",
                border: "1px solid rgba(255,255,255,0.15)",
                flexWrap: "wrap",
                maxWidth: "92vw",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, paddingRight: 6, borderRight: "1px solid rgba(255,255,255,0.2)" }}>
                <span style={{ background: "#1a4fa0", color: "#fff", padding: "2px 8px", borderRadius: 12, fontSize: 12, fontWeight: 800 }}>
                  {selectedInvoiceKeys.length}
                </span>
                <span style={{ fontSize: 13, fontWeight: 600 }}>Selected</span>
              </div>

              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <button
                  type="button"
                  onClick={() => setFilterSelectedOnly(!filterSelectedOnly)}
                  style={{
                    padding: "7px 14px",
                    fontSize: 12,
                    fontWeight: 700,
                    background: filterSelectedOnly ? "#1a4fa0" : "#333",
                    color: "#fff",
                    border: filterSelectedOnly ? "1px solid #60a5fa" : "1px solid #444",
                    borderRadius: 8,
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                  }}
                  title="Filter view to only selected invoices"
                >
                  🔍 {filterSelectedOnly ? "Show All" : "Filter"}
                </button>

                <button
                  type="button"
                  onClick={handleHideSelected}
                  style={{
                    padding: "7px 14px",
                    fontSize: 12,
                    fontWeight: 700,
                    background: "#333",
                    color: "#fff",
                    border: "1px solid #444",
                    borderRadius: 8,
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                  }}
                  title="Hide selected invoices from view"
                >
                  👁️ Hide
                </button>

                <button
                  type="button"
                  onClick={handleOpenBulkDelete}
                  style={{
                    padding: "7px 14px",
                    fontSize: 12,
                    fontWeight: 700,
                    background: "#dc2626",
                    color: "#fff",
                    border: "none",
                    borderRadius: 8,
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                  }}
                  title="Permanently remove selected invoices"
                >
                  🗑️ Remove
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setSelectedInvoiceKeys([]);
                    setFilterSelectedOnly(false);
                  }}
                  style={{
                    padding: "6px 10px",
                    fontSize: 12,
                    fontWeight: 600,
                    background: "transparent",
                    color: "#bbb",
                    border: "none",
                    cursor: "pointer",
                  }}
                  title="Deselect All"
                >
                  ✕
                </button>
              </div>
            </div>
          )}

          {/* Bulk Remove Password Modal */}
          {showBulkDeleteModal && (
            <div
              style={{
                position: "fixed",
                inset: 0,
                background: "rgba(0,0,0,0.6)",
                zIndex: 5000,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: 16,
              }}
              onClick={() => setShowBulkDeleteModal(false)}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  background: "#fff",
                  borderRadius: 14,
                  padding: "26px 28px",
                  maxWidth: 440,
                  width: "100%",
                  boxShadow: "0 10px 40px rgba(0,0,0,0.3)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
                  <div style={{ fontSize: 26 }}>⚠️</div>
                  <h3 style={{ margin: 0, fontSize: 18, fontWeight: 800, color: "#b3261e" }}>
                    Delete {selectedInvoiceKeys.length} Selected Invoice(s)?
                  </h3>
                </div>
                <p style={{ fontSize: 13.5, color: "#555", margin: "0 0 16px", lineHeight: 1.5 }}>
                  This action cannot be undone. To confirm permanent deletion of all selected invoices, please enter the security password <strong>ABCD ALL</strong> below:
                </p>

                <div style={{ marginBottom: 16 }}>
                  <input
                    type="text"
                    placeholder="Enter password: ABCD ALL"
                    value={bulkDeletePassword}
                    onChange={(e) => {
                      setBulkDeletePassword(e.target.value);
                      setBulkDeleteError("");
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleConfirmBulkDelete();
                    }}
                    autoFocus
                    style={{
                      width: "100%",
                      boxSizing: "border-box",
                      padding: "10px 12px",
                      fontSize: 14,
                      fontWeight: 600,
                      border: bulkDeleteError ? "2px solid #b3261e" : "1px solid #1c1c1c",
                      borderRadius: 8,
                      outline: "none",
                      letterSpacing: "0.5px",
                    }}
                  />
                  {bulkDeleteError && (
                    <div style={{ color: "#b3261e", fontSize: 12, fontWeight: 600, marginTop: 6 }}>
                      {bulkDeleteError}
                    </div>
                  )}
                </div>

                <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    onClick={() => setShowBulkDeleteModal(false)}
                    style={{
                      padding: "9px 16px",
                      fontSize: 13,
                      fontWeight: 600,
                      border: "1px solid #d4d4d4",
                      borderRadius: 7,
                      background: "#fff",
                      cursor: "pointer",
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleConfirmBulkDelete}
                    style={{
                      padding: "9px 18px",
                      fontSize: 13,
                      fontWeight: 700,
                      border: "none",
                      borderRadius: 7,
                      background: "#b3261e",
                      color: "#fff",
                      cursor: "pointer",
                    }}
                  >
                    Confirm Delete
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Packing Lists Details Panel */}
      {!showLogHistory && !quickEntryMode && showPackingHistory && (
        <div
          style={{
            maxWidth: 1200,
            margin: "0 auto",
            padding: "40px 20px",
          }}
        >
          {/* Header */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: 28,
            }}
          >
            <div>
              <h1 style={{ margin: 0, fontSize: 28, fontWeight: 900, letterSpacing: "-0.5px" }}>
                Packing Lists Details
              </h1>
              <p style={{ margin: "4px 0 0", fontSize: 13, color: "#666" }}>
                Manage, edit, and download your saved packing lists.
              </p>
            </div>
            <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
              {showPackingSearch && (
                <input
                  type="text"
                  placeholder="Search packing lists..."
                  value={packingSearchQuery}
                  onChange={(e) => setPackingSearchQuery(e.target.value)}
                  style={{
                    padding: "8px 12px",
                    fontSize: 13,
                    border: "1px solid #1c1c1c",
                    borderRadius: 8,
                    outline: "none",
                    width: 200,
                  }}
                  autoFocus
                />
              )}
              <button
                onClick={() => {
                  setShowPackingSearch(!showPackingSearch);
                  if (showPackingSearch) setPackingSearchQuery("");
                }}
                style={{
                  padding: "8px 10px",
                  fontSize: 14,
                  border: "1px solid #1c1c1c",
                  borderRadius: 8,
                  background: showPackingSearch ? "#1c1c1c" : "#fff",
                  color: showPackingSearch ? "#fff" : "#1c1c1c",
                  cursor: "pointer",
                }}
                title="Search Packing Lists"
              >
                🔍
              </button>
              <button
                onClick={navigateToPurchaseOrders}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#991b1b",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
                title="View Purchase Orders"
              >
                🛒 Purchase Orders
              </button>
              <button
                onClick={navigateToSalesOrders}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#065f46",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
                title="View Sales Orders"
              >
                📋 Sales Orders
              </button>
              <button
                onClick={navigateToProformaInvoices}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#1e3a8a",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
                title="View Proforma Invoices"
              >
                📑 Proforma Invoices
              </button>
              <button
                onClick={navigateToLogHistory}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#1c1c1c",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
                title="View audit logs history"
              >
                📜 Log History
              </button>
              <ManagementMenu uid={user?.uid || ""} sellers={seller} setSellers={setSeller} setBuyer={setBuyer} onPackingListClick={navigateToPacking} onInvoiceListClick={navigateToInvoices} onPurchaseOrderClick={navigateToPurchaseOrders} onSalesOrderClick={navigateToSalesOrders} onProformaInvoiceClick={navigateToProformaInvoices} onLogHistoryClick={navigateToLogHistory} onDataChange={() => setSyncCounter((c) => c + 1)} />
              <button onClick={openQuickEntry} style={{ padding: "10px 14px", fontSize: 13, fontWeight: 700, border: "1px solid #1a4fa0", borderRadius: 8, background: "#eef4ff", color: "#1a4fa0", cursor: "pointer" }}>⚡ Quick Entry</button>
              <button
                onClick={() => {
                  resetForNewDocument(true);
                  setShowPackingHistory(false);
                  setShowHistory(false);
                  setIsPackingMode(true);
                }}
                style={{
                  padding: "10px 20px",
                  fontSize: 13,
                  fontWeight: 700,
                  border: "none",
                  borderRadius: 8,
                  background: "#1c1c1c",
                  color: "#fff",
                  cursor: "pointer",
                  boxShadow: "0 2px 6px rgba(0,0,0,0.1)",
                }}
              >
                ➕ Create Packing List
              </button>
            </div>
          </div>

          {/* List Card */}
          <div
            style={{
              background: "#fff",
              borderRadius: 12,
              padding: 28,
              boxShadow: "0 4px 20px rgba(0,0,0,0.05)",
            }}
          >
            {packingHistory.length === 0 ? (
              <div style={{ textAlign: "center", padding: "40px 0", color: "#888" }}>
                <div style={{ fontSize: 40, marginBottom: 12 }}>📋</div>
                <p style={{ margin: 0, fontSize: 14 }}>
                  No saved packing lists yet. Click <strong>Create Packing List</strong> to get started.
                </p>
              </div>
            ) : (
              <div>
                {/* Filter and Sort Toolbar */}
                <div style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  marginBottom: 20,
                  padding: "12px 16px",
                  background: "#f9f9f8",
                  borderRadius: 10,
                  border: "1px solid #e5e5e5",
                  fontSize: 13,
                }}>
                  {/* Sort Selection */}
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 700, color: "#444", fontSize: 12 }}>Sort By:</span>
                    <select
                      value={packingSort}
                      onChange={(e) => setPackingSort(e.target.value)}
                      style={{
                        padding: "6px 12px",
                        fontSize: 12,
                        fontWeight: 600,
                        border: "1px solid #ccc",
                        borderRadius: 6,
                        background: "#fff",
                        color: "#1c1c1c",
                        cursor: "pointer",
                        outline: "none",
                      }}
                    >
                      <option value="latest_created">1. Latest Added Time / Date</option>
                      <option value="oldest_created">2. Oldest Added Time / Date</option>
                      <option value="latest_invoice">3. Latest Invoice Date</option>
                      <option value="oldest_invoice">4. Oldest Invoice Date</option>
                    </select>
                  </div>

                  {/* Customer Wise Filter */}
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 700, color: "#444", fontSize: 12 }}>Customer:</span>
                    <select
                      value={packingCustomerFilter}
                      onChange={(e) => setPackingCustomerFilter(e.target.value)}
                      style={{
                        padding: "6px 12px",
                        fontSize: 12,
                        fontWeight: 600,
                        border: packingCustomerFilter ? "1.5px solid #1c1c1c" : "1px solid #ccc",
                        borderRadius: 6,
                        background: packingCustomerFilter ? "#f0f4ff" : "#fff",
                        color: "#1c1c1c",
                        cursor: "pointer",
                        outline: "none",
                        maxWidth: 220,
                      }}
                      title="Customer Wise Filter"
                    >
                      <option value="">All Customers ({allCustomerOptions.length})</option>
                      {allCustomerOptions.map((custName) => (
                        <option key={custName} value={custName}>
                          {custName}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Period Filter */}
                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 700, color: "#444", fontSize: 12 }}>Filter Period:</span>
                    <div style={{ display: "inline-flex", background: "#e5e5e5", borderRadius: 6, padding: 2 }}>
                      <button
                        type="button"
                        onClick={() => setPackingDateFilterType("created")}
                        style={{
                          border: "none",
                          padding: "4px 9px",
                          fontSize: 11,
                          fontWeight: 700,
                          borderRadius: 4,
                          cursor: "pointer",
                          background: packingDateFilterType === "created" ? "#1c1c1c" : "transparent",
                          color: packingDateFilterType === "created" ? "#fff" : "#555",
                          transition: "all 0.15s ease",
                        }}
                      >
                        Added Date
                      </button>
                      <button
                        type="button"
                        onClick={() => setPackingDateFilterType("invoice")}
                        style={{
                          border: "none",
                          padding: "4px 9px",
                          fontSize: 11,
                          fontWeight: 700,
                          borderRadius: 4,
                          cursor: "pointer",
                          background: packingDateFilterType === "invoice" ? "#1c1c1c" : "transparent",
                          color: packingDateFilterType === "invoice" ? "#fff" : "#555",
                          transition: "all 0.15s ease",
                        }}
                      >
                        Invoice Date
                      </button>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <span style={{ fontSize: 11, color: "#666", fontWeight: 600 }}>From</span>
                      <input
                        type="date"
                        value={packingDateFrom}
                        onChange={(e) => setPackingDateFrom(e.target.value)}
                        style={{
                          padding: "4px 8px",
                          fontSize: 12,
                          border: "1px solid #ccc",
                          borderRadius: 6,
                          background: "#fff",
                          outline: "none",
                          cursor: "pointer",
                        }}
                      />
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <span style={{ fontSize: 11, color: "#666", fontWeight: 600 }}>To</span>
                      <input
                        type="date"
                        value={packingDateTo}
                        onChange={(e) => setPackingDateTo(e.target.value)}
                        style={{
                          padding: "4px 8px",
                          fontSize: 12,
                          border: "1px solid #ccc",
                          borderRadius: 6,
                          background: "#fff",
                          outline: "none",
                          cursor: "pointer",
                        }}
                      />
                    </div>

                    {(packingDateFrom || packingDateTo || packingSort !== "latest_created" || packingSearchQuery || packingCustomerFilter) && (
                      <button
                        type="button"
                        onClick={() => {
                          setPackingDateFrom("");
                          setPackingDateTo("");
                          setPackingSort("latest_created");
                          setPackingSearchQuery("");
                          setPackingCustomerFilter("");
                        }}
                        style={{
                          border: "1px solid #d4d4d4",
                          padding: "4px 10px",
                          fontSize: 11,
                          fontWeight: 600,
                          borderRadius: 6,
                          background: "#fff",
                          color: "#b3261e",
                          cursor: "pointer",
                        }}
                        title="Clear filters"
                      >
                        ✕ Clear Filter
                      </button>
                    )}
                  </div>
                </div>

                {processedPacking.length === 0 ? (
                  <div style={{ textAlign: "center", padding: "40px 0", color: "#888" }}>
                    <div style={{ fontSize: 32, marginBottom: 8 }}>🔍</div>
                    <p style={{ margin: "0 0 12px", fontSize: 14 }}>
                      No packing lists match your search, customer, or date filter.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setPackingDateFrom("");
                        setPackingDateTo("");
                        setPackingSort("latest_created");
                        setPackingSearchQuery("");
                        setPackingCustomerFilter("");
                      }}
                      style={{
                        padding: "6px 14px",
                        fontSize: 12,
                        fontWeight: 600,
                        border: "1px solid #1c1c1c",
                        borderRadius: 6,
                        background: "#fff",
                        cursor: "pointer",
                      }}
                    >
                      Reset Filters
                    </button>
                  </div>
                ) : (
                  <div style={{ overflowX: "auto" }}>
                    <div style={{ minWidth: 920 }}>
                      {/* Column headers */}
                      <div style={{ display: "grid", gridTemplateColumns: "115px 105px 85px 1.2fr 0.9fr 1.4fr 115px 150px", gap: 10, padding: "12px 8px", borderBottom: "2px solid #1c1c1c", fontSize: 12, fontWeight: 700, color: "#555" }}>
                        <div>Created Date</div>
                        <div>Invoice's Date</div>
                        <div>Transport</div>
                        <div>Packing Ref No</div>
                        <div>Ref No</div>
                        <div>Buyer Name</div>
                        <div style={{ textAlign: "right" }}>Total Net Wt (MTS)</div>
                        <div style={{ textAlign: "right" }}>Actions</div>
                      </div>
                      {processedPacking.map((pack, i) => {
                        const totalNet = pack.packingItems?.reduce((s, it) => s + (parseFloat(it.netWeight) || 0), 0) || 0;
                        return (
                          <div key={i} style={{ display: "grid", gridTemplateColumns: "115px 105px 85px 1.2fr 0.9fr 1.4fr 115px 150px", gap: 10, padding: "14px 8px", borderBottom: "1px solid #eee", fontSize: 13, alignItems: "center" }}>
                            <div>
                              <div style={{ color: "#1c1c1c", fontWeight: 600 }}>{pack.savedAt ? new Date(pack.savedAt).toLocaleDateString() : "—"}</div>
                              {pack.savedAt && (
                                <div style={{ fontSize: 11, color: "#888", marginTop: 2 }}>
                                  {new Date(pack.savedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: true })}
                                </div>
                              )}
                            </div>
                            <div style={{ color: "#444", fontWeight: 500 }}>{pack.meta?.date ? (fmtDate(pack.meta.date) || pack.meta.date) : "—"}</div>
                            <div style={{ color: "#666" }}>{pack.meta?.transportType || "—"}</div>
                            <div style={{ fontWeight: 700, color: "#1c1c1c" }}>{pack.meta?.invoiceNo || "—"}</div>
                            <div style={{ color: "#444" }}>{pack.meta?.refNo || "—"}</div>
                            <div style={{ color: "#444", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }} title={pack.buyer?.name}>{pack.buyer?.name || "—"}</div>
                            <div style={{ textAlign: "right", fontWeight: 600 }}>{totalNet ? totalNet.toFixed(3) : "0.000"}</div>
                            <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                              <button onClick={() => {
                                setSeller(pack.seller || seller);
                                if (pack.buyer) setBuyer(partyFrom(pack.buyer));
                                if (pack.notifyParty) setNotifyParty(partyFrom(pack.notifyParty));
                                setMeta(pack.meta || meta);
                                setPackingItems(pack.packingItems || packingItems);
                                setTitleText(pack.titleText || "PACKING LIST");
                                if (pack.logo) setLogo(pack.logo);
                                if (pack.signature) setSignature(pack.signature);
                                if (pack.stamp) setStamp(pack.stamp);
                                setShowPackingHistory(false);
                                setIsPackingMode(true);
                                const origIdx = packingHistory.indexOf(pack);
                                setEditingIndex(origIdx !== -1 ? origIdx : i);
                                showToast("Packing list loaded!");
                              }}
                                style={{ padding: "6px 10px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 6, background: "#fff", cursor: "pointer" }}>✏️ Edit</button>
                          <button onClick={() => {
                            const pdfData = {
                              ...pack,
                              logo: pack.logo || logo,
                              signature: pack.signature || signature,
                              stamp: pack.stamp || stamp,
                              logoWidth,
                              logoHeight,
                              sigWidth,
                              sigHeight,
                              stampWidth,
                              stampHeight,
                              titleText: pack.titleText || "PACKING LIST",
                              titleFontSize,
                              titleAlign,
                              titleXOffset,
                              titleYOffset,
                            };
                            activePackingTheme.pdf(pdfData);
                            showToast("PDF downloaded!");
                          }}
                            style={{ padding: "6px 10px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 6, background: "#fff", cursor: "pointer" }}>⬇️ PDF</button>
                          <button onClick={() => {
                            const pw = prompt("Enter password 'abcd' to delete this packing list:");
                            if (pw === "abcd") {
                              const origIdx = packingHistory.indexOf(pack);
                              const list = loadPackingHistory();
                              const itemToDelete = list[origIdx !== -1 ? origIdx : i];
                              if (itemToDelete) {
                                try {
                                  recordAuditLog({
                                    entityType: "Packing List",
                                    entityId: itemToDelete.meta?.invoiceNo || "UNKNOWN",
                                    status: "Deleted",
                                    details: {
                                      customerName: itemToDelete.buyer?.name || "",
                                      itemsCount: (itemToDelete.packingItems || []).length,
                                      source: "Packing Lists / Delete",
                                    },
                                    user,
                                  });
                                } catch (auditErr) {
                                  console.warn("Audit log interceptor warning:", auditErr);
                                }
                              }
                              list.splice(origIdx !== -1 ? origIdx : i, 1);
                              localStorage.setItem(_key("easyinvoice_packinghistory"), JSON.stringify(list));
                              setPackingHistory(list);
                            } else if (pw !== null) {
                              alert("Wrong password!");
                            }
                          }}
                            style={{ padding: "6px 10px", fontSize: 12, border: "1px solid #ffcdd2", borderRadius: 6, background: "#ffe9e9", cursor: "pointer", color: "#b3261e" }}>🗑️</button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
              </div>
            )}
          </div>
        </div>
      )}

      {!showLogHistory && !quickEntryMode && showPOHistory && (
        <div style={{ maxWidth: 1120, margin: "0 auto", padding: "32px 24px" }}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 12,
              marginBottom: 24,
            }}
          >
            <div>
              <h1 style={{ margin: 0, fontSize: 28, fontWeight: 900, letterSpacing: "-0.5px", color: "#1c1c1c" }}>
                Purchase Orders
              </h1>
              <p style={{ margin: "4px 0 0", fontSize: 13, color: "#666" }}>
                Create, manage, edit, duplicate, and download your Purchase Orders.
              </p>
            </div>
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              {showPOSearch && (
                <input
                  type="text"
                  placeholder="Search POs, vendors, ports..."
                  value={poSearchQuery}
                  onChange={(e) => setPoSearchQuery(e.target.value)}
                  style={{
                    padding: "8px 12px",
                    fontSize: 13,
                    border: "1px solid #1c1c1c",
                    borderRadius: 8,
                    outline: "none",
                    width: 210,
                  }}
                  autoFocus
                />
              )}
              <button
                onClick={() => {
                  setShowPOSearch(!showPOSearch);
                  if (showPOSearch) setPoSearchQuery("");
                }}
                style={{
                  padding: "8px 10px",
                  fontSize: 14,
                  border: "1px solid #1c1c1c",
                  borderRadius: 8,
                  background: showPOSearch ? "#1c1c1c" : "#fff",
                  color: showPOSearch ? "#fff" : "#1c1c1c",
                  cursor: "pointer",
                }}
                title="Search Purchase Orders"
              >
                🔍
              </button>
              <button
                onClick={navigateToInvoices}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#1c1c1c",
                  cursor: "pointer",
                }}
              >
                📄 Invoices
              </button>
              <button
                onClick={navigateToLogHistory}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#1c1c1c",
                  cursor: "pointer",
                }}
              >
                📜 Log History
              </button>
              <ManagementMenu
                uid={user?.uid || ""}
                sellers={seller}
                setSellers={setSeller}
                setBuyer={setBuyer}
                onPackingListClick={navigateToPacking}
                onInvoiceListClick={navigateToInvoices}
                onPurchaseOrderClick={navigateToPurchaseOrders}
                onSalesOrderClick={navigateToSalesOrders}
                onProformaInvoiceClick={navigateToProformaInvoices}
                onLogHistoryClick={navigateToLogHistory}
                onDataChange={() => setSyncCounter((c) => c + 1)}
              />
              <button
                onClick={() => {
                  resetForNewDocument("po");
                  setShowPOHistory(false);
                  setShowHistory(false);
                  setShowPackingHistory(false);
                  setIsPackingMode(false);
                  setIsPOMode(true);
                }}
                style={{
                  padding: "10px 20px",
                  fontSize: 13,
                  fontWeight: 700,
                  border: "none",
                  borderRadius: 8,
                  background: "#991b1b",
                  color: "#fff",
                  cursor: "pointer",
                }}
              >
                + New Purchase Order
              </button>
            </div>
          </div>

          {poHistory.length > 0 && (
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, gap: 12, flexWrap: "wrap" }}>
              <div style={{ fontSize: 13, color: "#666", fontWeight: 600 }}>
                Showing {processedPOs.length} of {poHistory.length} Purchase Order{poHistory.length === 1 ? "" : "s"}
              </div>
              <select
                value={poSort}
                onChange={(e) => setPoSort(e.target.value)}
                style={{ padding: "7px 12px", fontSize: 12, borderRadius: 7, border: "1px solid #d1d5db", background: "#fff", fontWeight: 600 }}
              >
                <option value="latest_created">Sort: Latest Created</option>
                <option value="oldest_created">Sort: Oldest Created</option>
                <option value="latest_po_date">Sort: Latest PO Date</option>
                <option value="oldest_po_date">Sort: Oldest PO Date</option>
              </select>
            </div>
          )}

          {poHistory.length === 0 ? (
            <div
              style={{
                background: "#fff",
                borderRadius: 12,
                padding: "60px 24px",
                textAlign: "center",
                border: "1px solid #e5e7eb",
              }}
            >
              <div style={{ fontSize: 40, marginBottom: 12 }}>🛒</div>
              <div style={{ fontSize: 17, fontWeight: 700, color: "#1c1c1c", marginBottom: 6 }}>
                No Purchase Orders yet
              </div>
              <div style={{ fontSize: 13, color: "#666", marginBottom: 20 }}>
                Create your first professional Purchase Order with themes, shipment details, terms, and supplier bank details.
              </div>
              <button
                onClick={() => {
                  resetForNewDocument("po");
                  setShowPOHistory(false);
                  setIsPOMode(true);
                  setIsPackingMode(false);
                }}
                style={{
                  padding: "10px 22px",
                  fontSize: 13,
                  fontWeight: 700,
                  border: "none",
                  borderRadius: 8,
                  background: "#991b1b",
                  color: "#fff",
                  cursor: "pointer",
                }}
              >
                + Create Purchase Order
              </button>
            </div>
          ) : processedPOs.length === 0 ? (
            <div style={{ background: "#fff", borderRadius: 12, padding: 40, textAlign: "center", border: "1px solid #e5e7eb", color: "#666" }}>
              No Purchase Orders match "{poSearchQuery}".
            </div>
          ) : (
            <div style={{ display: "grid", gap: 12 }}>
              {processedPOs.map((po, idx) => {
                const origIdx = poHistory.indexOf(po);
                const totalAmt = (po.items || []).reduce(
                  (s, it) => s + (parseFloat(it?.qty) || 0) * (parseFloat(it?.rate) || 0),
                  0
                );
                const currency = (po.meta?.currency || "SAR").toUpperCase();
                return (
                  <div
                    key={(po.meta?.invoiceNo || "po") + "_" + idx}
                    style={{
                      background: "#fff",
                      border: "1px solid #e5e7eb",
                      borderRadius: 10,
                      padding: "16px 20px",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: 14,
                      boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
                    }}
                  >
                    <div style={{ minWidth: 220, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span style={{ fontSize: 15, fontWeight: 800, color: "#991b1b" }}>
                          PO #{po.meta?.invoiceNo || "DRAFT"}
                        </span>
                        {po.meta?.refNo && (
                          <span style={{ fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 99, background: "#f3f4f6", color: "#374151" }}>
                            Ref PI: {po.meta.refNo}
                          </span>
                        )}
                        {po.poDetails?.deliveryTerms && (
                          <span style={{ fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 99, background: "#fef2f2", color: "#991b1b" }}>
                            {po.poDetails.deliveryTerms}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 14, fontWeight: 700, color: "#111827", marginTop: 4 }}>
                        {po.buyer?.name || "Unnamed Vendor / Supplier"}
                      </div>
                      <div style={{ fontSize: 12, color: "#6b7280", marginTop: 3 }}>
                        PO Date: {fmtDate(po.meta?.date) || "—"}
                        {po.poDetails?.portOfLoading || po.poDetails?.portOfDischarge
                          ? `  ·  ${po.poDetails?.portOfLoading || "?"} → ${po.poDetails?.portOfDischarge || "?"}`
                          : ""}
                        {po.savedAt ? `  ·  Saved ${new Date(po.savedAt).toLocaleDateString()}` : ""}
                      </div>
                    </div>

                    <div style={{ textAlign: "right", minWidth: 130 }}>
                      <div style={{ fontSize: 16, fontWeight: 800, color: "#111827" }}>
                        {currency} {money(totalAmt)}
                      </div>
                      <div style={{ fontSize: 11, color: "#6b7280" }}>
                        {(po.items || []).length} item{(po.items || []).length === 1 ? "" : "s"}
                      </div>
                    </div>

                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        onClick={() => handleEditPO(po, origIdx)}
                        style={{ padding: "7px 12px", fontSize: 12, fontWeight: 600, border: "1px solid #d1d5db", borderRadius: 6, background: "#fff", cursor: "pointer" }}
                      >
                        ✏️ Edit
                      </button>
                      <button
                        onClick={() => handleDuplicatePO(po)}
                        style={{ padding: "7px 12px", fontSize: 12, fontWeight: 600, border: "1px solid #d1d5db", borderRadius: 6, background: "#fff", cursor: "pointer" }}
                      >
                        📋 Duplicate
                      </button>
                      <button
                        onClick={async () => {
                          const theme = getPoTheme(po.poThemeId || poThemeId);
                          await theme.pdf({
                            ...po,
                            logo,
                            signature,
                            stamp,
                            logoWidth,
                            logoHeight,
                            sigWidth,
                            sigHeight,
                            stampWidth,
                            stampHeight,
                          });
                          showToast("Purchase Order PDF downloaded!");
                        }}
                        style={{ padding: "7px 12px", fontSize: 12, fontWeight: 700, border: "none", borderRadius: 6, background: "#1c1c1c", color: "#fff", cursor: "pointer" }}
                      >
                        ⬇ PDF
                      </button>
                      <button
                        onClick={() => {
                          if (window.confirm(`Delete Purchase Order "${po.meta?.invoiceNo || "DRAFT"}"?`)) {
                            handleDeletePO(origIdx);
                          }
                        }}
                        style={{ padding: "7px 10px", fontSize: 12, fontWeight: 600, border: "1px solid #fecaca", borderRadius: 6, background: "#fef2f2", color: "#b91c1c", cursor: "pointer" }}
                        title="Delete Purchase Order"
                      >
                        🗑
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {!showLogHistory && !quickEntryMode && showSOHistory && (
        <div style={{ maxWidth: 1120, margin: "0 auto", padding: "32px 24px" }}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 12,
              marginBottom: 24,
            }}
          >
            <div>
              <h1 style={{ margin: 0, fontSize: 28, fontWeight: 900, letterSpacing: "-0.5px", color: "#1c1c1c" }}>
                Sales Orders
              </h1>
              <p style={{ margin: "4px 0 0", fontSize: 13, color: "#666" }}>
                Create, manage, edit, duplicate, and download your Sales Orders.
              </p>
            </div>
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              {showSOSearch && (
                <input
                  type="text"
                  placeholder="Search SOs, buyers, ports..."
                  value={soSearchQuery}
                  onChange={(e) => setSoSearchQuery(e.target.value)}
                  style={{
                    padding: "8px 12px",
                    fontSize: 13,
                    border: "1px solid #1c1c1c",
                    borderRadius: 8,
                    outline: "none",
                    width: 210,
                  }}
                  autoFocus
                />
              )}
              <button
                onClick={() => {
                  setShowSOSearch(!showSOSearch);
                  if (showSOSearch) setSoSearchQuery("");
                }}
                style={{
                  padding: "8px 10px",
                  fontSize: 14,
                  border: "1px solid #1c1c1c",
                  borderRadius: 8,
                  background: showSOSearch ? "#1c1c1c" : "#fff",
                  color: showSOSearch ? "#fff" : "#1c1c1c",
                  cursor: "pointer",
                }}
                title="Search Sales Orders"
              >
                🔍
              </button>
              <button
                onClick={navigateToInvoices}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#1c1c1c",
                  cursor: "pointer",
                }}
              >
                📄 Invoices
              </button>
              <button
                onClick={navigateToPurchaseOrders}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#991b1b",
                  cursor: "pointer",
                }}
              >
                🛒 Purchase Orders
              </button>
              <button
                onClick={navigateToLogHistory}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#1c1c1c",
                  cursor: "pointer",
                }}
              >
                📜 Log History
              </button>
              <ManagementMenu
                uid={user?.uid || ""}
                sellers={seller}
                setSellers={setSeller}
                setBuyer={setBuyer}
                onPackingListClick={navigateToPacking}
                onInvoiceListClick={navigateToInvoices}
                onPurchaseOrderClick={navigateToPurchaseOrders}
                onSalesOrderClick={navigateToSalesOrders}
                onProformaInvoiceClick={navigateToProformaInvoices}
                onLogHistoryClick={navigateToLogHistory}
                onDataChange={() => setSyncCounter((c) => c + 1)}
              />
              <button
                onClick={() => {
                  resetForNewDocument("so");
                  setShowSOHistory(false);
                  setShowPOHistory(false);
                  setShowHistory(false);
                  setShowPackingHistory(false);
                  setIsPackingMode(false);
                  setIsPOMode(false);
                  setIsSOMode(true);
                }}
                style={{
                  padding: "10px 20px",
                  fontSize: 13,
                  fontWeight: 700,
                  border: "none",
                  borderRadius: 8,
                  background: "#065f46",
                  color: "#fff",
                  cursor: "pointer",
                }}
              >
                + New Sales Order
              </button>
            </div>
          </div>

          {soHistory.length > 0 && (
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, gap: 12, flexWrap: "wrap" }}>
              <div style={{ fontSize: 13, color: "#666", fontWeight: 600 }}>
                Showing {processedSOs.length} of {soHistory.length} Sales Order{soHistory.length === 1 ? "" : "s"}
              </div>
              <select
                value={soSort}
                onChange={(e) => setSoSort(e.target.value)}
                style={{ padding: "7px 12px", fontSize: 12, borderRadius: 7, border: "1px solid #d1d5db", background: "#fff", fontWeight: 600 }}
              >
                <option value="latest_created">Sort: Latest Created</option>
                <option value="oldest_created">Sort: Oldest Created</option>
                <option value="latest_so_date">Sort: Latest SO Date</option>
                <option value="oldest_so_date">Sort: Oldest SO Date</option>
              </select>
            </div>
          )}

          {soHistory.length === 0 ? (
            <div
              style={{
                background: "#fff",
                borderRadius: 12,
                padding: "60px 24px",
                textAlign: "center",
                border: "1px solid #e5e7eb",
              }}
            >
              <div style={{ fontSize: 40, marginBottom: 12 }}>📋</div>
              <div style={{ fontSize: 17, fontWeight: 700, color: "#1c1c1c", marginBottom: 6 }}>
                No Sales Orders yet
              </div>
              <div style={{ fontSize: 13, color: "#666", marginBottom: 20 }}>
                Create your first professional Sales Order with themes, shipment details, terms, and bank details.
              </div>
              <button
                onClick={() => {
                  resetForNewDocument("so");
                  setShowSOHistory(false);
                  setIsSOMode(true);
                  setIsPOMode(false);
                  setIsPackingMode(false);
                }}
                style={{
                  padding: "10px 22px",
                  fontSize: 13,
                  fontWeight: 700,
                  border: "none",
                  borderRadius: 8,
                  background: "#065f46",
                  color: "#fff",
                  cursor: "pointer",
                }}
              >
                + Create Sales Order
              </button>
            </div>
          ) : processedSOs.length === 0 ? (
            <div style={{ background: "#fff", borderRadius: 12, padding: 40, textAlign: "center", border: "1px solid #e5e7eb", color: "#666" }}>
              No Sales Orders match "{soSearchQuery}".
            </div>
          ) : (
            <div style={{ display: "grid", gap: 12 }}>
              {processedSOs.map((so, idx) => {
                const origIdx = soHistory.indexOf(so);
                const totalAmt = (so.items || []).reduce(
                  (s, it) => s + (parseFloat(it?.qty) || 0) * (parseFloat(it?.rate) || 0),
                  0
                );
                const currency = (so.meta?.currency || "USD").toUpperCase();
                return (
                  <div
                    key={(so.meta?.invoiceNo || "so") + "_" + idx}
                    style={{
                      background: "#fff",
                      border: "1px solid #e5e7eb",
                      borderRadius: 10,
                      padding: "16px 20px",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: 14,
                      boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
                    }}
                  >
                    <div style={{ minWidth: 220, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span style={{ fontSize: 15, fontWeight: 800, color: "#065f46" }}>
                          SO #{so.meta?.invoiceNo || "DRAFT"}
                        </span>
                        {so.meta?.refNo && (
                          <span style={{ fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 99, background: "#f3f4f6", color: "#374151" }}>
                            Cust PO: {so.meta.refNo}
                          </span>
                        )}
                        {so.soDetails?.deliveryTerms && (
                          <span style={{ fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 99, background: "#ecfdf5", color: "#065f46" }}>
                            {so.soDetails.deliveryTerms}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 14, fontWeight: 700, color: "#111827", marginTop: 4 }}>
                        {so.buyer?.name || "Unnamed Buyer / Customer"}
                      </div>
                      <div style={{ fontSize: 12, color: "#6b7280", marginTop: 3 }}>
                        SO Date: {fmtDate(so.meta?.date) || "—"}
                        {so.soDetails?.portOfLoading || so.soDetails?.portOfDischarge
                          ? `  ·  ${so.soDetails?.portOfLoading || "?"} → ${so.soDetails?.portOfDischarge || "?"}`
                          : ""}
                        {so.savedAt ? `  ·  Saved ${new Date(so.savedAt).toLocaleDateString()}` : ""}
                      </div>
                    </div>

                    <div style={{ textAlign: "right", minWidth: 130 }}>
                      <div style={{ fontSize: 16, fontWeight: 800, color: "#111827" }}>
                        {currency} {money(totalAmt)}
                      </div>
                      <div style={{ fontSize: 11, color: "#6b7280" }}>
                        {(so.items || []).length} item{(so.items || []).length === 1 ? "" : "s"}
                      </div>
                    </div>

                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        onClick={() => handleEditSO(so, origIdx)}
                        style={{ padding: "7px 12px", fontSize: 12, fontWeight: 600, border: "1px solid #d1d5db", borderRadius: 6, background: "#fff", cursor: "pointer" }}
                      >
                        ✏️ Edit
                      </button>
                      <button
                        onClick={() => handleDuplicateSO(so)}
                        style={{ padding: "7px 12px", fontSize: 12, fontWeight: 600, border: "1px solid #d1d5db", borderRadius: 6, background: "#fff", cursor: "pointer" }}
                      >
                        📋 Duplicate
                      </button>
                      <button
                        onClick={async () => {
                          const theme = getSoTheme(so.soThemeId || soThemeId);
                          await theme.pdf({
                            ...so,
                            logo,
                            signature,
                            stamp,
                            logoWidth,
                            logoHeight,
                            sigWidth,
                            sigHeight,
                            stampWidth,
                            stampHeight,
                          });
                          showToast("Sales Order PDF downloaded!");
                        }}
                        style={{ padding: "7px 12px", fontSize: 12, fontWeight: 700, border: "none", borderRadius: 6, background: "#1c1c1c", color: "#fff", cursor: "pointer" }}
                      >
                        ⬇ PDF
                      </button>
                      <button
                        onClick={() => {
                          if (window.confirm(`Delete Sales Order "${so.meta?.invoiceNo || "DRAFT"}"?`)) {
                            handleDeleteSO(origIdx);
                          }
                        }}
                        style={{ padding: "7px 10px", fontSize: 12, fontWeight: 600, border: "1px solid #fecaca", borderRadius: 6, background: "#fef2f2", color: "#b91c1c", cursor: "pointer" }}
                        title="Delete Sales Order"
                      >
                        🗑
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {!showLogHistory && !quickEntryMode && showPIHistory && (
        <div style={{ maxWidth: 1120, margin: "0 auto", padding: "32px 24px" }}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 12,
              marginBottom: 24,
            }}
          >
            <div>
              <h1 style={{ margin: 0, fontSize: 28, fontWeight: 900, letterSpacing: "-0.5px", color: "#1c1c1c" }}>
                Proforma Invoices
              </h1>
              <p style={{ margin: "4px 0 0", fontSize: 13, color: "#666" }}>
                Create, manage, edit, duplicate, and download your Proforma Invoices.
              </p>
            </div>
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              {showPISearch && (
                <input
                  type="text"
                  placeholder="Search PIs, buyers, items..."
                  value={piSearchQuery}
                  onChange={(e) => setPiSearchQuery(e.target.value)}
                  style={{
                    padding: "8px 12px",
                    fontSize: 13,
                    border: "1px solid #1c1c1c",
                    borderRadius: 8,
                    outline: "none",
                    width: 210,
                  }}
                  autoFocus
                />
              )}
              <button
                onClick={() => {
                  setShowPISearch(!showPISearch);
                  if (showPISearch) setPiSearchQuery("");
                }}
                style={{
                  padding: "8px 10px",
                  fontSize: 14,
                  border: "1px solid #1c1c1c",
                  borderRadius: 8,
                  background: showPISearch ? "#1c1c1c" : "#fff",
                  color: showPISearch ? "#fff" : "#1c1c1c",
                  cursor: "pointer",
                }}
                title="Search Proforma Invoices"
              >
                🔍
              </button>
              <button
                onClick={navigateToInvoices}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#1c1c1c",
                  cursor: "pointer",
                }}
              >
                📄 Invoices
              </button>
              <button
                onClick={navigateToPurchaseOrders}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#991b1b",
                  cursor: "pointer",
                }}
              >
                🛒 POs
              </button>
              <button
                onClick={navigateToSalesOrders}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#065f46",
                  cursor: "pointer",
                }}
              >
                📋 SOs
              </button>
              <button
                onClick={navigateToLogHistory}
                style={{
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#1c1c1c",
                  cursor: "pointer",
                }}
              >
                📜 Log History
              </button>
              <ManagementMenu
                uid={user?.uid || ""}
                sellers={seller}
                setSellers={setSeller}
                setBuyer={setBuyer}
                onPackingListClick={navigateToPacking}
                onInvoiceListClick={navigateToInvoices}
                onPurchaseOrderClick={navigateToPurchaseOrders}
                onSalesOrderClick={navigateToSalesOrders}
                onProformaInvoiceClick={navigateToProformaInvoices}
                onLogHistoryClick={navigateToLogHistory}
                onDataChange={() => setSyncCounter((c) => c + 1)}
              />
              <button
                onClick={() => {
                  resetForNewDocument("pi");
                  setShowPIHistory(false);
                  setShowSOHistory(false);
                  setShowPOHistory(false);
                  setShowHistory(false);
                  setShowPackingHistory(false);
                  setIsPackingMode(false);
                  setIsPOMode(false);
                  setIsSOMode(false);
                  setIsPIMode(true);
                }}
                style={{
                  padding: "10px 20px",
                  fontSize: 13,
                  fontWeight: 700,
                  border: "none",
                  borderRadius: 8,
                  background: "#1e3a8a",
                  color: "#fff",
                  cursor: "pointer",
                }}
              >
                + New Proforma Invoice
              </button>
            </div>
          </div>

          {piHistory.length > 0 && (
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, gap: 12, flexWrap: "wrap" }}>
              <div style={{ fontSize: 13, color: "#666", fontWeight: 600 }}>
                Showing {processedPIs.length} of {piHistory.length} Proforma Invoice{piHistory.length === 1 ? "" : "s"}
              </div>
              <select
                value={piSort}
                onChange={(e) => setPiSort(e.target.value)}
                style={{ padding: "7px 12px", fontSize: 12, borderRadius: 7, border: "1px solid #d1d5db", background: "#fff", fontWeight: 600 }}
              >
                <option value="latest_created">Sort: Latest Created</option>
                <option value="oldest_created">Sort: Oldest Created</option>
                <option value="latest_pi_date">Sort: Latest Issue Date</option>
                <option value="oldest_pi_date">Sort: Oldest Issue Date</option>
              </select>
            </div>
          )}

          {piHistory.length === 0 ? (
            <div
              style={{
                background: "#fff",
                borderRadius: 12,
                padding: "60px 24px",
                textAlign: "center",
                border: "1px solid #e5e7eb",
              }}
            >
              <div style={{ fontSize: 40, marginBottom: 12 }}>📑</div>
              <div style={{ fontSize: 17, fontWeight: 700, color: "#1c1c1c", marginBottom: 6 }}>
                No Proforma Invoices yet
              </div>
              <div style={{ fontSize: 13, color: "#666", marginBottom: 20 }}>
                Create your first professional Proforma Invoice with themes, terms &amp; instructions, and bank details.
              </div>
              <button
                onClick={() => {
                  resetForNewDocument("pi");
                  setShowPIHistory(false);
                  setIsPIMode(true);
                  setIsSOMode(false);
                  setIsPOMode(false);
                  setIsPackingMode(false);
                }}
                style={{
                  padding: "10px 22px",
                  fontSize: 13,
                  fontWeight: 700,
                  border: "none",
                  borderRadius: 8,
                  background: "#1e3a8a",
                  color: "#fff",
                  cursor: "pointer",
                }}
              >
                + Create Proforma Invoice
              </button>
            </div>
          ) : processedPIs.length === 0 ? (
            <div style={{ background: "#fff", borderRadius: 12, padding: 40, textAlign: "center", border: "1px solid #e5e7eb", color: "#666" }}>
              No Proforma Invoices match "{piSearchQuery}".
            </div>
          ) : (
            <div style={{ display: "grid", gap: 12 }}>
              {processedPIs.map((pi, idx) => {
                const origIdx = piHistory.indexOf(pi);
                const totalAmt = (pi.items || []).reduce(
                  (s, it) => s + (parseFloat(it?.qty) || 0) * (parseFloat(it?.rate) || 0),
                  0
                );
                const currency = (pi.meta?.currency || "SAR").toUpperCase();
                return (
                  <div
                    key={(pi.meta?.invoiceNo || "pi") + "_" + idx}
                    style={{
                      background: "#fff",
                      border: "1px solid #e5e7eb",
                      borderRadius: 10,
                      padding: "16px 20px",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: 14,
                      boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
                    }}
                  >
                    <div style={{ minWidth: 220, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span style={{ fontSize: 15, fontWeight: 800, color: "#1e3a8a" }}>
                          PI #{pi.meta?.invoiceNo || "DRAFT"}
                        </span>
                      </div>
                      <div style={{ fontSize: 14, fontWeight: 700, color: "#111827", marginTop: 4 }}>
                        {pi.buyer?.name || "Unnamed Buyer"}
                      </div>
                      <div style={{ fontSize: 12, color: "#6b7280", marginTop: 3 }}>
                        Issue Date: {fmtDate(pi.meta?.date) || "—"}
                        {pi.savedAt ? `  ·  Saved ${new Date(pi.savedAt).toLocaleDateString()}` : ""}
                      </div>
                    </div>

                    <div style={{ textAlign: "right", minWidth: 130 }}>
                      <div style={{ fontSize: 16, fontWeight: 800, color: "#111827" }}>
                        {currency} {money(totalAmt)}
                      </div>
                      <div style={{ fontSize: 11, color: "#6b7280" }}>
                        {(pi.items || []).length} item{(pi.items || []).length === 1 ? "" : "s"}
                      </div>
                    </div>

                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        onClick={() => handleEditPI(pi, origIdx)}
                        style={{ padding: "7px 12px", fontSize: 12, fontWeight: 600, border: "1px solid #d1d5db", borderRadius: 6, background: "#fff", cursor: "pointer" }}
                      >
                        ✏️ Edit
                      </button>
                      <button
                        onClick={() => handleDuplicatePI(pi)}
                        style={{ padding: "7px 12px", fontSize: 12, fontWeight: 600, border: "1px solid #d1d5db", borderRadius: 6, background: "#fff", cursor: "pointer" }}
                      >
                        📋 Duplicate
                      </button>
                      <button
                        onClick={async () => {
                          const theme = getPiTheme(pi.piThemeId || piThemeId);
                          await theme.pdf({
                            ...pi,
                            logo,
                            signature,
                            stamp,
                            logoWidth,
                            logoHeight,
                            sigWidth,
                            sigHeight,
                            stampWidth,
                            stampHeight,
                          });
                          showToast("Proforma Invoice PDF downloaded!");
                        }}
                        style={{ padding: "7px 12px", fontSize: 12, fontWeight: 700, border: "none", borderRadius: 6, background: "#1c1c1c", color: "#fff", cursor: "pointer" }}
                      >
                        ⬇ PDF
                      </button>
                      <button
                        onClick={() => {
                          if (window.confirm(`Delete Proforma Invoice "${pi.meta?.invoiceNo || "DRAFT"}"?`)) {
                            handleDeletePI(origIdx);
                          }
                        }}
                        style={{ padding: "7px 10px", fontSize: 12, fontWeight: 600, border: "1px solid #fecaca", borderRadius: 6, background: "#fef2f2", color: "#b91c1c", cursor: "pointer" }}
                        title="Delete Proforma Invoice"
                      >
                        🗑
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {!showLogHistory && !quickEntryMode && !showHistory && !showPackingHistory && !showPOHistory && !showSOHistory && !showPIHistory && (
        <div
          className="app-layout"
          style={{
            padding: 20,
            maxWidth: 1400,
            margin: "0 auto",
          }}
        >
        {/* ========== FORM PANEL ========== */}
        <div
          className="no-print"
          style={{
            background: "#fff",
            borderRadius: 10,
            padding: 18,
            height: "fit-content",
            boxShadow: "0 1px 3px rgba(0,0,0,0.08)",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: 4,
            }}
          >
            <div>
              <div style={{ fontSize: 16, fontWeight: 800 }}>easyInvoice</div>
              <div style={{ fontSize: 12, color: "#888", marginBottom: 18 }}>
                Fill in the details — the preview updates live.
              </div>
            </div>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <button
                onClick={navigateToLogHistory}
                style={{
                  padding: "6px 12px",
                  fontSize: 12,
                  fontWeight: 600,
                  border: "1px solid #d1d5db",
                  borderRadius: 5,
                  background: "#fff",
                  color: "#1c1c1c",
                  cursor: "pointer",
                }}
                title="View audit logs history"
              >
                📜 Logs
              </button>
              <ManagementMenu uid={user?.uid || ""} sellers={seller} setSellers={setSeller} setBuyer={setBuyer} onPackingListClick={navigateToPacking} onInvoiceListClick={navigateToInvoices} onPurchaseOrderClick={navigateToPurchaseOrders} onSalesOrderClick={navigateToSalesOrders} onProformaInvoiceClick={navigateToProformaInvoices} onLogHistoryClick={navigateToLogHistory} onDataChange={() => setSyncCounter((c) => c + 1)} />
              <button
                onClick={() => {
                  if (isPIMode) {
                    setShowPIHistory(true);
                  } else if (isSOMode) {
                    setShowSOHistory(true);
                  } else if (isPOMode) {
                    setShowPOHistory(true);
                  } else if (isPackingMode) {
                    setShowPackingHistory(true);
                  } else {
                    setShowHistory(true);
                  }
                }}
                style={{
                  padding: "6px 12px",
                  fontSize: 12,
                  fontWeight: 600,
                  border: "1px solid #1c1c1c",
                  borderRadius: 5,
                  background: "#fff",
                }}
                title={isPIMode ? "Proforma Invoices" : isSOMode ? "Sales Orders" : isPOMode ? "Purchase Orders" : isPackingMode ? "Packing Lists" : "Invoices List"}
              >
                📋 {isPIMode ? "Proforma Invoices" : isSOMode ? "Sales Orders" : isPOMode ? "Purchase Orders" : isPackingMode ? "Packing Lists" : "Invoices List"}
              </button>
              {/* Logout moved to menu */}
            </div>
          </div>

          <Section title="Theme">
            {isPIMode ? (
              <>
                <div style={{ fontSize: 11, fontWeight: 700, color: "#555", marginBottom: 6 }}>
                  Proforma Invoice Theme
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  {PI_THEMES.map((t) => (
                    <button
                      key={t.id}
                      onClick={() => selectPiTheme(t.id)}
                      title={`Use "${t.name}" for the Proforma Invoice preview & PDF`}
                      style={{
                        padding: "8px 10px",
                        fontSize: 11.5,
                        fontWeight: 600,
                        textAlign: "left",
                        border: piThemeId === t.id ? "2px solid #1e3a8a" : "1px solid #d4d4d4",
                        borderRadius: 8,
                        background: piThemeId === t.id ? "#eff6ff" : "#fff",
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                      }}
                    >
                      <span style={{ display: "flex", borderRadius: 4, overflow: "hidden", border: "1px solid #ddd", flexShrink: 0 }}>
                        <span style={{ width: 14, height: 18, background: t.swatch[0] }} />
                        <span style={{ width: 14, height: 18, background: t.swatch[1] }} />
                      </span>
                      <span style={{ lineHeight: 1.25 }}>{t.name}</span>
                      {piThemeId === t.id && <span style={{ marginLeft: "auto", color: "#1e3a8a", fontWeight: 800 }}>✓</span>}
                    </button>
                  ))}
                </div>
              </>
            ) : isSOMode ? (
              <>
                <div style={{ fontSize: 11, fontWeight: 700, color: "#555", marginBottom: 6 }}>
                  Sales Order Theme
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  {SO_THEMES.map((t) => (
                    <button
                      key={t.id}
                      onClick={() => selectSoTheme(t.id)}
                      title={`Use "${t.name}" for the Sales Order preview & PDF`}
                      style={{
                        padding: "8px 10px",
                        fontSize: 11.5,
                        fontWeight: 600,
                        textAlign: "left",
                        border: soThemeId === t.id ? "2px solid #065f46" : "1px solid #d4d4d4",
                        borderRadius: 8,
                        background: soThemeId === t.id ? "#ecfdf5" : "#fff",
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                      }}
                    >
                      <span style={{ display: "flex", borderRadius: 4, overflow: "hidden", border: "1px solid #ddd", flexShrink: 0 }}>
                        <span style={{ width: 14, height: 18, background: t.swatch[0] }} />
                        <span style={{ width: 14, height: 18, background: t.swatch[1] }} />
                      </span>
                      <span style={{ lineHeight: 1.25 }}>{t.name}</span>
                      {soThemeId === t.id && <span style={{ marginLeft: "auto", color: "#065f46", fontWeight: 800 }}>✓</span>}
                    </button>
                  ))}
                </div>
              </>
            ) : isPOMode ? (
              <>
                <div style={{ fontSize: 11, fontWeight: 700, color: "#555", marginBottom: 6 }}>
                  Purchase Order Theme
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  {PO_THEMES.map((t) => (
                    <button
                      key={t.id}
                      onClick={() => selectPoTheme(t.id)}
                      title={`Use "${t.name}" for the Purchase Order preview & PDF`}
                      style={{
                        padding: "8px 10px",
                        fontSize: 11.5,
                        fontWeight: 600,
                        textAlign: "left",
                        border: poThemeId === t.id ? "2px solid #991b1b" : "1px solid #d4d4d4",
                        borderRadius: 8,
                        background: poThemeId === t.id ? "#fef2f2" : "#fff",
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                      }}
                    >
                      <span style={{ display: "flex", borderRadius: 4, overflow: "hidden", border: "1px solid #ddd", flexShrink: 0 }}>
                        <span style={{ width: 14, height: 18, background: t.swatch[0] }} />
                        <span style={{ width: 14, height: 18, background: t.swatch[1] }} />
                      </span>
                      <span style={{ lineHeight: 1.25 }}>{t.name}</span>
                      {poThemeId === t.id && <span style={{ marginLeft: "auto", color: "#991b1b", fontWeight: 800 }}>✓</span>}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#555", marginBottom: 6 }}>
              Invoice Theme
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 14 }}>
              {INVOICE_THEMES.map((t) => (
                <button
                  key={t.id}
                  onClick={() => selectInvoiceTheme(t.id)}
                  title={`Use "${t.name}" for the invoice preview & PDF`}
                  style={{
                    padding: "8px 10px",
                    fontSize: 11.5,
                    fontWeight: 600,
                    textAlign: "left",
                    border: invoiceThemeId === t.id ? "2px solid #1a4fa0" : "1px solid #d4d4d4",
                    borderRadius: 8,
                    background: invoiceThemeId === t.id ? "#eef4fc" : "#fff",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <span style={{ display: "flex", borderRadius: 4, overflow: "hidden", border: "1px solid #ddd", flexShrink: 0 }}>
                    <span style={{ width: 14, height: 18, background: t.swatch[0] }} />
                    <span style={{ width: 14, height: 18, background: t.swatch[1] }} />
                  </span>
                  <span style={{ lineHeight: 1.25 }}>{t.name}</span>
                  {invoiceThemeId === t.id && <span style={{ marginLeft: "auto", color: "#1a4fa0", fontWeight: 800 }}>✓</span>}
                </button>
              ))}
            </div>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#555", marginBottom: 6 }}>
              Packing List Theme
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              {PACKING_THEMES.map((t) => (
                <button
                  key={t.id}
                  onClick={() => selectPackingTheme(t.id)}
                  title={`Use "${t.name}" for the packing list preview & PDF`}
                  style={{
                    padding: "8px 10px",
                    fontSize: 11.5,
                    fontWeight: 600,
                    textAlign: "left",
                    border: packingThemeId === t.id ? "2px solid #1a4fa0" : "1px solid #d4d4d4",
                    borderRadius: 8,
                    background: packingThemeId === t.id ? "#eef4fc" : "#fff",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <span style={{ display: "flex", borderRadius: 4, overflow: "hidden", border: "1px solid #ddd", flexShrink: 0 }}>
                    <span style={{ width: 14, height: 18, background: t.swatch[0] }} />
                    <span style={{ width: 14, height: 18, background: t.swatch[1] }} />
                  </span>
                  <span style={{ lineHeight: 1.25 }}>{t.name}</span>
                  {packingThemeId === t.id && <span style={{ marginLeft: "auto", color: "#1a4fa0", fontWeight: 800 }}>✓</span>}
                </button>
              ))}
            </div>
            <div style={{ fontSize: 10.5, color: "#888", marginTop: 10, lineHeight: 1.5 }}>
              The preview &amp; downloaded PDF update instantly. <b>Classic</b> remains the default theme — nothing about it has changed.
            </div>
              </>
            )}
          </Section>

          <Section title="Header">
            {/* Password Unlock Box for Dimensions */}
            {logo || signature || stamp ? (
              sizeLock ? (
                <div style={{ marginBottom: 12, border: "1px solid #d4d4d4", borderRadius: 6, padding: 8, background: "#fafafa" }}>
                  <label style={{ fontSize: 10.5, color: "#555", fontWeight: 700, display: "block", marginBottom: 4 }}>🔒 Unlock Dimensions to Edit:</label>
                  <input
                    type="password"
                    value={sizePw}
                    onChange={(e) => {
                      setSizePw(e.target.value);
                      if (e.target.value === "abcd") {
                        setSizeLock(false);
                        showToast("Dimensions unlocked!");
                      }
                    }}
                    placeholder="Enter password 'abcd'"
                    style={{
                      display: "block",
                      width: "100%",
                      padding: "4px 6px",
                      fontSize: 12,
                      border: "1px solid #d4d4d4",
                      borderRadius: 4,
                      outline: "none",
                      boxSizing: "border-box",
                    }}
                  />
                </div>
              ) : (
                <div style={{ marginBottom: 12, display: "flex", justifyContent: "space-between", alignItems: "center", border: "1px solid #c8e6c9", borderRadius: 6, padding: "6px 8px", background: "#e8f5e9" }}>
                  <span style={{ fontSize: 11, color: "#2e7d32", fontWeight: 700 }}>🔓 Dimensions Unlocked</span>
                  <button onClick={() => { setSizeLock(true); setSizePw(""); }} style={{ fontSize: 10, background: "#fff", border: "1px solid #d4d4d4", borderRadius: 4, padding: "2px 6px", cursor: "pointer" }}>Lock</button>
                </div>
              )
            ) : null}

            {/* Logo Row */}
            <div style={{ display: "flex", gap: 8, marginBottom: logo ? 6 : 10 }}>
              <button
                onClick={() => {
                  const saved = loadList("easyinvoice_logos");
                  if (saved.length > 0) { setImgSelector("logo"); setImgPw(""); }
                  else logoInput.current.click();
                }}
                style={{
                  flex: 1,
                  padding: "8px 6px",
                  fontSize: 12,
                  border: "1px dashed #999",
                  borderRadius: 6,
                  background: "#fafafa",
                }}
              >
                {logo ? "Change logo" : "+ Add logo"}
              </button>
              {logo && (
                <button
                  onClick={() => { setLogo(null); localStorage.removeItem(_uid + "_easyinvoice_selectedLogo"); }}
                  style={{
                    padding: "8px 10px",
                    fontSize: 12,
                    border: "1px solid #d4d4d4",
                    borderRadius: 6,
                    background: "#fff",
                  }}
                >
                  Remove
                </button>
              )}
              <input
                ref={logoInput}
                type="file"
                accept="image/*"
                style={{ display: "none" }}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  const dataUrl = await handleImage(file, setLogo, "logo");
                  if (dataUrl) {
                    try { localStorage.setItem(_uid + "_easyinvoice_selectedLogo", dataUrl); } catch (err) { console.warn(err); }
                  }
                }}
              />
            </div>
            {logo && (
              <div style={{ padding: "8px", border: "1px solid #e8e8e8", borderRadius: 6, marginBottom: 12, background: "#fafafa", opacity: sizeLock ? 0.75 : 1 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: "#555", marginBottom: 6 }}>Logo Dimensions (mm):</div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, marginBottom: 4 }}>
                  <span style={{ width: 12 }}>W:</span>
                  <input type="range" min="10" max="150" value={logoWidth} disabled={sizeLock} onChange={(e) => {
                    const val = parseFloat(e.target.value);
                    setLogoWidth(val);
                    localStorage.setItem(_uid + "_easyinvoice_logoWidth", val);
                  }} style={{ flex: 1, height: 4, cursor: sizeLock ? "not-allowed" : "pointer" }} />
                  <span style={{ width: 30, textAlign: "right", fontWeight: 600 }}>{logoWidth}</span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11 }}>
                  <span style={{ width: 12 }}>H:</span>
                  <input type="range" min="5" max="80" value={logoHeight} disabled={sizeLock} onChange={(e) => {
                    const val = parseFloat(e.target.value);
                    setLogoHeight(val);
                    localStorage.setItem(_uid + "_easyinvoice_logoHeight", val);
                  }} style={{ flex: 1, height: 4, cursor: sizeLock ? "not-allowed" : "pointer" }} />
                  <span style={{ width: 30, textAlign: "right", fontWeight: 600 }}>{logoHeight}</span>
                </div>
              </div>
            )}

            {/* Signature Row */}
            <div style={{ display: "flex", gap: 8, marginBottom: signature ? 6 : 10 }}>
              <button
                onClick={() => {
                  const saved = loadList("easyinvoice_signatures");
                  if (saved.length > 0) { setImgSelector("signature"); setImgPw(""); }
                  else sigInput.current.click();
                }}
                style={{
                  flex: 1,
                  padding: "8px 6px",
                  fontSize: 12,
                  border: "1px dashed #999",
                  borderRadius: 6,
                  background: "#fafafa",
                }}
              >
                {signature ? "Change signature/stamp" : "+ Add signature/stamp"}
              </button>
              {signature && (
                <button
                  onClick={() => { setSignature(null); localStorage.removeItem(_uid + "_easyinvoice_selectedSignature"); }}
                  style={{
                    padding: "8px 10px",
                    fontSize: 12,
                    border: "1px solid #d4d4d4",
                    borderRadius: 6,
                    background: "#fff",
                  }}
                >
                  Remove
                </button>
              )}
              <input
                ref={sigInput}
                type="file"
                accept="image/*"
                style={{ display: "none" }}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  const dataUrl = await handleImage(file, setSignature, "signature");
                  if (dataUrl) {
                    try { localStorage.setItem(_uid + "_easyinvoice_selectedSignature", dataUrl); } catch (err) { console.warn(err); }
                  }
                }}
              />
            </div>
            {signature && (
              <div style={{ padding: "8px", border: "1px solid #e8e8e8", borderRadius: 6, marginBottom: 12, background: "#fafafa", opacity: sizeLock ? 0.75 : 1 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: "#555", marginBottom: 6 }}>Signature Dimensions (mm):</div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, marginBottom: 4 }}>
                  <span style={{ width: 12 }}>W:</span>
                  <input type="range" min="10" max="100" value={sigWidth} disabled={sizeLock} onChange={(e) => {
                    const val = parseFloat(e.target.value);
                    setSigWidth(val);
                    localStorage.setItem(_uid + "_easyinvoice_sigWidth", val);
                  }} style={{ flex: 1, height: 4, cursor: sizeLock ? "not-allowed" : "pointer" }} />
                  <span style={{ width: 30, textAlign: "right", fontWeight: 600 }}>{sigWidth}</span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11 }}>
                  <span style={{ width: 12 }}>H:</span>
                  <input type="range" min="5" max="60" value={sigHeight} disabled={sizeLock} onChange={(e) => {
                    const val = parseFloat(e.target.value);
                    setSigHeight(val);
                    localStorage.setItem(_uid + "_easyinvoice_sigHeight", val);
                  }} style={{ flex: 1, height: 4, cursor: sizeLock ? "not-allowed" : "pointer" }} />
                  <span style={{ width: 30, textAlign: "right", fontWeight: 600 }}>{sigHeight}</span>
                </div>
              </div>
            )}

            {/* Stamp Row */}
            <div style={{ display: "flex", gap: 8, marginBottom: stamp ? 6 : 10 }}>
              <button
                onClick={() => {
                  const saved = loadList("easyinvoice_stamps");
                  if (saved.length > 0) { setImgSelector("stamp"); setImgPw(""); }
                  else stampInput.current.click();
                }}
                style={{
                  flex: 1,
                  padding: "8px 6px",
                  fontSize: 12,
                  border: "1px dashed #999",
                  borderRadius: 6,
                  background: "#fafafa",
                }}
              >
                {stamp ? "Change stamp" : "+ Add stamp"}
              </button>
              {stamp && (
                <button
                  onClick={() => { setStamp(null); localStorage.removeItem(_uid + "_easyinvoice_selectedStamp"); }}
                  style={{
                    padding: "8px 10px",
                    fontSize: 12,
                    border: "1px solid #d4d4d4",
                    borderRadius: 6,
                    background: "#fff",
                  }}
                >
                  Remove
                </button>
              )}
              <input
                ref={stampInput}
                type="file"
                accept="image/*"
                style={{ display: "none" }}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  const dataUrl = await handleImage(file, setStamp, "stamp");
                  if (dataUrl) {
                    try { localStorage.setItem(_uid + "_easyinvoice_selectedStamp", dataUrl); } catch (err) { console.warn(err); }
                  }
                }}
              />
            </div>
            {stamp && (
              <div style={{ padding: "8px", border: "1px solid #e8e8e8", borderRadius: 6, marginBottom: 10, background: "#fafafa", opacity: sizeLock ? 0.75 : 1 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: "#555", marginBottom: 6 }}>Stamp Dimensions (mm):</div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, marginBottom: 4 }}>
                  <span style={{ width: 12 }}>W:</span>
                  <input type="range" min="10" max="100" value={stampWidth} disabled={sizeLock} onChange={(e) => {
                    const val = parseFloat(e.target.value);
                    setStampWidth(val);
                    localStorage.setItem(_uid + "_easyinvoice_stampWidth", val);
                  }} style={{ flex: 1, height: 4, cursor: sizeLock ? "not-allowed" : "pointer" }} />
                  <span style={{ width: 30, textAlign: "right", fontWeight: 600 }}>{stampWidth}</span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11 }}>
                  <span style={{ width: 12 }}>H:</span>
                  <input type="range" min="5" max="60" value={stampHeight} disabled={sizeLock} onChange={(e) => {
                    const val = parseFloat(e.target.value);
                    setStampHeight(val);
                    localStorage.setItem(_uid + "_easyinvoice_stampHeight", val);
                  }} style={{ flex: 1, height: 4, cursor: sizeLock ? "not-allowed" : "pointer" }} />
                  <span style={{ width: 30, textAlign: "right", fontWeight: 600 }}>{stampHeight}</span>
                </div>
              </div>
            )}

            <div style={{ marginTop: 12, padding: "8px", border: "1px solid #e8e8e8", borderRadius: 6, background: "#fafafa" }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: "#555", marginBottom: 6 }}>
                {isPIMode || isSOMode || isPOMode || isPackingMode ? "Document Heading:" : "Invoice Heading:"}
              </div>
              <div style={{ marginBottom: 6 }}>
                {isPackingMode ? (
                  <input
                    type="text"
                    disabled
                    value="PACKING LIST"
                    style={{ display: "block", width: "100%", padding: "5px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 4, boxSizing: "border-box", background: "#eee", cursor: "not-allowed" }}
                  />
                ) : isPOMode || isSOMode || isPIMode ? (
                  <input
                    type="text"
                    value={titleText}
                    onChange={(e) => setTitleText(e.target.value)}
                    placeholder={isPIMode ? "PROFORMA INVOICE" : isSOMode ? "SALES ORDER" : "PURCHASE ORDER"}
                    style={{ display: "block", width: "100%", padding: "5px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 4, boxSizing: "border-box" }}
                  />
                ) : (
                  <>
                    <select
                      value={["COMMERCIAL INVOICE", "INVOICE", "TAX INVOICE", "PROFORMA INVOICE"].includes(titleText) ? titleText : "CUSTOM"}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val !== "CUSTOM") {
                          setTitleText(val);
                          localStorage.setItem(_uid + "_easyinvoice_titleText", val);
                        } else {
                          setTitleText("");
                          localStorage.setItem(_uid + "_easyinvoice_titleText", "");
                        }
                      }}
                      style={{ display: "block", width: "100%", padding: "5px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 4, outline: "none", boxSizing: "border-box" }}
                    >
                      <option value="COMMERCIAL INVOICE">COMMERCIAL INVOICE</option>
                      <option value="INVOICE">INVOICE</option>
                      <option value="TAX INVOICE">TAX INVOICE</option>
                      <option value="PROFORMA INVOICE">PROFORMA INVOICE</option>
                      <option value="CUSTOM">Custom Heading...</option>
                    </select>
                    {!["COMMERCIAL INVOICE", "INVOICE", "TAX INVOICE", "PROFORMA INVOICE"].includes(titleText) ? (
                      <input
                        type="text"
                        value={titleText}
                        onChange={(e) => {
                          setTitleText(e.target.value);
                          localStorage.setItem(_uid + "_easyinvoice_titleText", e.target.value);
                        }}
                        placeholder="Enter custom heading"
                        style={{ display: "block", width: "100%", marginTop: 4, padding: "5px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 4, boxSizing: "border-box" }}
                      />
                    ) : null}
                  </>
                )}
              </div>

              <div style={{ display: "flex", gap: 4, marginBottom: 6 }}>
                <button
                  disabled={sizeLock}
                  onClick={() => { setTitleAlign("left"); localStorage.setItem(_uid + "_easyinvoice_titleAlign", "left"); }}
                  style={{ flex: 1, padding: "4px", fontSize: 10, fontWeight: 600, border: "1px solid #d4d4d4", borderRadius: 4, background: titleAlign === "left" ? "#1c1c1c" : "#fff", color: titleAlign === "left" ? "#fff" : "#333", cursor: sizeLock ? "not-allowed" : "pointer" }}
                >Left</button>
                <button
                  disabled={sizeLock}
                  onClick={() => { setTitleAlign("center"); localStorage.setItem(_uid + "_easyinvoice_titleAlign", "center"); }}
                  style={{ flex: 1, padding: "4px", fontSize: 10, fontWeight: 600, border: "1px solid #d4d4d4", borderRadius: 4, background: titleAlign === "center" ? "#1c1c1c" : "#fff", color: titleAlign === "center" ? "#fff" : "#333", cursor: sizeLock ? "not-allowed" : "pointer" }}
                >Center</button>
                <button
                  disabled={sizeLock}
                  onClick={() => { setTitleAlign("right"); localStorage.setItem(_uid + "_easyinvoice_titleAlign", "right"); }}
                  style={{ flex: 1, padding: "4px", fontSize: 10, fontWeight: 600, border: "1px solid #d4d4d4", borderRadius: 4, background: titleAlign === "right" ? "#1c1c1c" : "#fff", color: titleAlign === "right" ? "#fff" : "#333", cursor: sizeLock ? "not-allowed" : "pointer" }}
                >Right</button>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, marginBottom: 4, opacity: sizeLock ? 0.75 : 1 }}>
                <span style={{ width: 40 }}>Size:</span>
                <input type="range" min="8" max="32" value={titleFontSize} disabled={sizeLock} onChange={(e) => {
                  const val = parseFloat(e.target.value);
                  setTitleFontSize(val);
                  localStorage.setItem(_uid + "_easyinvoice_titleFontSize", val);
                }} style={{ flex: 1, height: 4, cursor: sizeLock ? "not-allowed" : "pointer" }} />
                <span style={{ width: 25, textAlign: "right", fontWeight: 600 }}>{titleFontSize}</span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, marginBottom: 4, opacity: sizeLock ? 0.75 : 1 }}>
                <span style={{ width: 40 }}>Move X:</span>
                <input type="range" min="-100" max="100" value={titleXOffset} disabled={sizeLock} onChange={(e) => {
                  const val = parseFloat(e.target.value);
                  setTitleXOffset(val);
                  localStorage.setItem(_uid + "_easyinvoice_titleXOffset", val);
                }} style={{ flex: 1, height: 4, cursor: sizeLock ? "not-allowed" : "pointer" }} />
                <span style={{ width: 25, textAlign: "right", fontWeight: 600 }}>{titleXOffset}</span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, opacity: sizeLock ? 0.75 : 1 }}>
                <span style={{ width: 40 }}>Move Y:</span>
                <input type="range" min="-20" max="20" value={titleYOffset} disabled={sizeLock} onChange={(e) => {
                  const val = parseFloat(e.target.value);
                  setTitleYOffset(val);
                  localStorage.setItem(_uid + "_easyinvoice_titleYOffset", val);
                }} style={{ flex: 1, height: 4, cursor: sizeLock ? "not-allowed" : "pointer" }} />
                <span style={{ width: 25, textAlign: "right", fontWeight: 600 }}>{titleYOffset}</span>
              </div>
            </div>
          </Section>

          {/* Image selector modal (password-protected) */}
          {imgSelector && (() => {
            const keyMap = { logo: "easyinvoice_logos", signature: "easyinvoice_signatures", stamp: "easyinvoice_stamps" };
            const setterMap = { logo: setLogo, signature: setSignature, stamp: setStamp };
            const storageMap = { logo: "easyinvoice_selectedLogo", signature: "easyinvoice_selectedSignature", stamp: "easyinvoice_selectedStamp" };
            const inputMap = { logo: logoInput, signature: sigInput, stamp: stampInput };
            const savedImages = loadList(keyMap[imgSelector]);
            const setter = setterMap[imgSelector];
            const storageKey = storageMap[imgSelector];
            return (
              <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", zIndex: 3000, display: "flex", alignItems: "center", justifyContent: "center" }}
                onClick={() => setImgSelector(null)}>
                <div onClick={(e) => e.stopPropagation()} style={{ background: "#fff", borderRadius: 12, padding: 24, maxWidth: 520, width: "90%", maxHeight: "80vh", overflow: "auto" }}>
                  <h3 style={{ margin: "0 0 12px", fontSize: 16, fontWeight: 800 }}>Select {imgSelector}</h3>
                  <div style={{ marginBottom: 12 }}>
                    <label style={{ fontSize: 11, color: "#6b6b6b", fontWeight: 600 }}>Password</label>
                    <input type="password" value={imgPw} onChange={(e) => setImgPw(e.target.value)}
                      style={{ display: "block", width: "100%", marginTop: 3, padding: "6px 8px", fontSize: 13, border: "1px solid #d4d4d4", borderRadius: 5, outline: "none", fontFamily: "inherit", boxSizing: "border-box" }}
                      placeholder="Enter password" />
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                    {savedImages.map((img) => (
                      <div key={img.id} style={{ border: "1px solid #e8e8e8", borderRadius: 8, padding: 8, textAlign: "center", cursor: "pointer" }}
                        onClick={() => {
                          if (imgPw !== "abcd") { alert("Wrong password"); return; }
                          setter(img.dataUrl);
                          try { localStorage.setItem(_uid + "_" + storageKey, img.dataUrl); } catch (err) { console.warn(err); }
                          setImgSelector(null);
                          showToast(`${imgSelector} selected permanently!`);
                        }}>
                        <img src={img.dataUrl} alt={img.name} style={{ maxWidth: "100%", maxHeight: 80, objectFit: "contain", marginBottom: 4 }} />
                        <div style={{ fontSize: 10, color: "#888" }}>{img.name}</div>
                      </div>
                    ))}
                  </div>
                  <button onClick={() => { setImgSelector(null); inputMap[imgSelector].current.click(); }}
                    style={{ marginTop: 12, padding: "8px 16px", fontSize: 12, border: "1px dashed #999", borderRadius: 6, background: "#fafafa", width: "100%", cursor: "pointer" }}>
                    Or upload a new image
                  </button>
                </div>
              </div>
            );
          })()}

          {isPIMode ? (
            <Section title="Proforma Invoice Details">
              {field("Invoice No", meta.invoiceNo, (v) => setMeta({ ...meta, invoiceNo: v }), "e.g. PI/GC/192/26-27")}
              {dateField("Issue Date", meta.date, (v) => setMeta({ ...meta, date: v }))}
              <div style={{ display: "flex", gap: 8 }}>
                <div style={{ flex: 1 }}>
                  {field("Currency", meta.currency, (v) => setMeta({ ...meta, currency: v.toUpperCase() }), "SAR", true, "dl-currency")}
                </div>
                <div style={{ flex: 1 }}>
                  {field("Qty Unit", piDetails.qtyUnit, (v) => setPiDetails({ ...piDetails, qtyUnit: v }), "MTS", true, "dl-qtyUnits")}
                </div>
              </div>
              {field("Rate Unit Label (optional)", piDetails.rateUnit, (v) => setPiDetails({ ...piDetails, rateUnit: v }), `${(meta.currency || "SAR").toUpperCase()} / MT`)}
              {textArea("Amount In Words (optional override)", meta.amountInWords, (v) => setMeta({ ...meta, amountInWords: v }), "", "Auto-calculated if left blank")}
            </Section>
          ) : isSOMode ? (
            <Section title="Sales Order Details">
              {field("SO Number", meta.invoiceNo, (v) => setMeta({ ...meta, invoiceNo: v }), "e.g. SO-00125")}
              {dateField("SO Date", meta.date, (v) => setMeta({ ...meta, date: v }))}
              {field("Customer PO No.", meta.refNo || "", (v) => setMeta({ ...meta, refNo: v }), "e.g. PO-9981")}
              {dateField("Customer PO Date", meta.poDate || "", (v) => setMeta({ ...meta, poDate: v }))}
              <div style={{ display: "flex", gap: 8 }}>
                <div style={{ flex: 1 }}>
                  {field("Currency", meta.currency, (v) => setMeta({ ...meta, currency: v.toUpperCase() }), "USD", true, "dl-currency")}
                </div>
                <div style={{ flex: 1 }}>
                  {field("Qty Unit", soDetails.qtyUnit, (v) => setSoDetails({ ...soDetails, qtyUnit: v }), "MTS", true, "dl-qtyUnits")}
                </div>
              </div>
              {field("Unit Rate Label (optional)", soDetails.rateUnit, (v) => setSoDetails({ ...soDetails, rateUnit: v }), `${(meta.currency || "USD").toUpperCase()}/MT`)}
              {textArea("Amount In Words (optional override)", meta.amountInWords, (v) => setMeta({ ...meta, amountInWords: v }), "", "Auto-calculated if left blank")}
            </Section>
          ) : isPOMode ? (
            <Section title="Purchase Order Details">
              {field("PO Number", meta.invoiceNo, (v) => setMeta({ ...meta, invoiceNo: v }), "e.g. 00878")}
              {dateField("PO Date", meta.date, (v) => setMeta({ ...meta, date: v }))}
              {field("Ref. PI No.", meta.refNo || "", (v) => setMeta({ ...meta, refNo: v }), "e.g. PI/GC/192/26-27")}
              {dateField("Ref. PI Date", meta.poDate || "", (v) => setMeta({ ...meta, poDate: v }))}
              <div style={{ display: "flex", gap: 8 }}>
                <div style={{ flex: 1 }}>
                  {field("Currency", meta.currency, (v) => setMeta({ ...meta, currency: v.toUpperCase() }), "SAR", true, "dl-currency")}
                </div>
                <div style={{ flex: 1 }}>
                  {field("Qty Unit", poDetails.qtyUnit, (v) => setPoDetails({ ...poDetails, qtyUnit: v }), "MTS", true, "dl-qtyUnits")}
                </div>
              </div>
              {field("Unit Rate Label (optional)", poDetails.rateUnit, (v) => setPoDetails({ ...poDetails, rateUnit: v }), `${(meta.currency || "SAR").toUpperCase()}/MT`)}
              {textArea("Amount In Words (optional override)", meta.amountInWords, (v) => setMeta({ ...meta, amountInWords: v }), "", "Auto-calculated if left blank")}
            </Section>
          ) : (
          <Section title="Invoice details">
            {field(isPackingMode ? "Packing Ref No" : "Invoice No", meta.invoiceNo, (v) =>
              setMeta({ ...meta, invoiceNo: v })
            )}
            {field("Ref Number", meta.refNo || "", (v) =>
              setMeta({ ...meta, refNo: v })
            )}
            {dateField("Date", meta.date, (v) =>
              setMeta({ ...meta, date: v })
            )}
            {field("Supplier PO", meta.supplierPo, (v) =>
              setMeta({ ...meta, supplierPo: v })
            )}
            {dateField("PO Date", meta.poDate, (v) =>
              setMeta({ ...meta, poDate: v })
            )}
            {field("Transport Type", meta.transportType, (v) =>
              setMeta({ ...meta, transportType: v })
            )}
            {field("Driver / Vessel No", meta.driverVessel, (v) =>
              setMeta({ ...meta, driverVessel: v })
            )}
            {textArea("Loading At", meta.loadingAt, (v) =>
              setMeta({ ...meta, loadingAt: v })
            , "dl-loading")}
            {textArea("Final Destination", meta.finalDestination, (v) =>
              setMeta({ ...meta, finalDestination: v })
            , "dl-finalDest")}
            {textArea("Packing", meta.packing, (v) =>
              setMeta({ ...meta, packing: v })
            )}
            {textArea("Payment Terms", meta.paymentTerms, (v) =>
              setMeta({ ...meta, paymentTerms: v })
            , "dl-paymentTerms")}
            {field("Currency", meta.currency, (v) => {
              const upperV = v.toUpperCase();
              const matched = dlCurrencies.find(c => 
                (typeof c === "string" ? c : c.code)?.toUpperCase() === upperV
              );
              const sub = matched && typeof matched === "object" ? matched.subunit : (meta.subunit || "CENTS");
              setMeta({ ...meta, currency: v, subunit: sub });
            }, "", true, "dl-currency")}
            {field("Currency Subunit (e.g. Fils, Cent, Paisa)", meta.subunit || "", (v) =>
              setMeta({ ...meta, subunit: v })
            , "e.g. Cents", true)}
            {textArea("Amount In Words", meta.amountInWords, (v) =>
              setMeta({ ...meta, amountInWords: v })
            , "", autoWords)}
          </Section>
          )}

          <Section title={isPIMode || isSOMode ? "Our Company (Seller)" : isPOMode ? "Our Company (Buyer)" : "Seller"}>
            {field("Name", seller.name, (v) =>
              setSeller({ ...seller, name: v })
            , "", false, null, true)}
            {field("Address line 1", seller.addr1, (v) =>
              setSeller({ ...seller, addr1: v })
            , "", false, null, true)}
            {field("Address line 2", seller.addr2, (v) =>
              setSeller({ ...seller, addr2: v })
            , "", false, null, true)}
            {field("TRN No", seller.trn, (v) =>
              setSeller({ ...seller, trn: v })
            , "", false, null, true)}
            {field("Contact", seller.contact, (v) =>
              setSeller({ ...seller, contact: v })
            , "", false, null, true)}
            {field("Email", seller.email, (v) =>
              setSeller({ ...seller, email: v })
            , "", false, null, true)}
          </Section>

          <Section title={isPIMode ? "Invoice To (Buyer)" : isSOMode ? "Buyer / Customer" : isPOMode ? "Vendor / Supplier" : "Buyer / Consignee"}>
            <CustomerDropdown value={buyer.name} onChange={(v) => setBuyer({ ...buyer, name: v })}
              onSelect={(c) => setBuyer(partyFrom(c))}
              onAddNew={() => { const btn = document.querySelector('button[title="Menu"]'); if(btn) btn.click(); setTimeout(() => { document.querySelectorAll('button').forEach(b => { if(b.textContent.includes('Manage Customers')) b.click(); }); }, 100); }} />
            {field("Address line 1", buyer.addr1, (v) =>
              setBuyer({ ...buyer, addr1: v })
            )}
            {field("Address line 2", buyer.addr2, (v) =>
              setBuyer({ ...buyer, addr2: v })
            )}
            {taxField(
              resolveTaxType(buyer),
              buyer.taxLabel || "",
              taxNumber(buyer),
              (type) => {
                const currentVal = taxNumber(buyer);
                setBuyer({
                  ...buyer,
                  taxType: type,
                  taxLabel: type === CUSTOM_TAX_TYPE ? buyer.taxLabel || "" : "",
                  trn: type === "TRN" ? currentVal : "",
                  gst: type === "TRN" ? "" : currentVal,
                });
              },
              (label) => setBuyer({ ...buyer, taxLabel: label }),
              (val) => {
                const type = resolveTaxType(buyer);
                const isTrn = type === "TRN";
                setBuyer({
                  ...buyer,
                  taxType: type,
                  trn: isTrn ? val : "",
                  gst: isTrn ? "" : val,
                });
              }
            )}
            {field("PAN", buyer.pan, (v) => setBuyer({ ...buyer, pan: v }))}
            {field("Contact", buyer.contact, (v) =>
              setBuyer({ ...buyer, contact: v })
            )}
            {field("Email", buyer.email, (v) =>
              setBuyer({ ...buyer, email: v })
            )}
          </Section>

          {!isPOMode && !isSOMode && !isPIMode && (
          <Section title="Notify Party">
            <CustomerDropdown value={notifyParty.name} onChange={(v) => setNotifyParty({ ...notifyParty, name: v })}
              onSelect={(c) => setNotifyParty(partyFrom(c))}
              onAddNew={() => { const btn = document.querySelector('button[title="Menu"]'); if(btn) btn.click(); setTimeout(() => { document.querySelectorAll('button').forEach(b => { if(b.textContent.includes('Manage Customers')) b.click(); }); }, 100); }} />
            {field("Address line 1", notifyParty.addr1, (v) =>
              setNotifyParty({ ...notifyParty, addr1: v })
            )}
            {field("Address line 2", notifyParty.addr2, (v) =>
              setNotifyParty({ ...notifyParty, addr2: v })
            )}
            {taxField(
              resolveTaxType(notifyParty),
              notifyParty.taxLabel || "",
              taxNumber(notifyParty),
              (type) => {
                const currentVal = taxNumber(notifyParty);
                setNotifyParty({
                  ...notifyParty,
                  taxType: type,
                  taxLabel: type === CUSTOM_TAX_TYPE ? notifyParty.taxLabel || "" : "",
                  trn: type === "TRN" ? currentVal : "",
                  gst: type === "TRN" ? "" : currentVal,
                });
              },
              (label) => setNotifyParty({ ...notifyParty, taxLabel: label }),
              (val) => {
                const type = resolveTaxType(notifyParty);
                const isTrn = type === "TRN";
                setNotifyParty({
                  ...notifyParty,
                  taxType: type,
                  trn: isTrn ? val : "",
                  gst: isTrn ? "" : val,
                });
              }
            )}
            {field("PAN", notifyParty.pan, (v) => setNotifyParty({ ...notifyParty, pan: v }))}
            {field("Email", notifyParty.email, (v) =>
              setNotifyParty({ ...notifyParty, email: v })
            )}
            {field("Contact", notifyParty.contact, (v) =>
              setNotifyParty({ ...notifyParty, contact: v })
            )}
          </Section>
          )}

          {!isPOMode && !isSOMode && !isPIMode && !isPackingMode && (
            <Section title="Marks and Numbers">
              {containers.length === 0 && (
                <div style={{ fontSize: 11, color: "#888", marginBottom: 8, fontStyle: "italic" }}>
                  No containers added. Leave empty if no container marks are required.
                </div>
              )}
              {containers.map((c, i) => (
                <div key={i} style={{ border: "1px solid #e8e8e8", borderRadius: 6, padding: 8, marginBottom: 8, background: "#fafafa" }}>
                  <div style={{ display: "flex", gap: 6 }}>
                    <div style={{ flex: 1 }}>
                      {field(`Container No (${i + 1})`, c.containerNo || "", (v) => {
                        const next = [...containers];
                        next[i] = { ...next[i], containerNo: v };
                        setContainers(next);
                        localStorage.setItem(_uid + "_easyinvoice_containers", JSON.stringify(next));
                      }, "e.g. MRSU9998798", true)}
                    </div>
                    <div style={{ flex: 1 }}>
                      {field(`Seal No (${i + 1})`, c.sealNo || "", (v) => {
                        const next = [...containers];
                        next[i] = { ...next[i], sealNo: v };
                        setContainers(next);
                        localStorage.setItem(_uid + "_easyinvoice_containers", JSON.stringify(next));
                      }, "e.g. ML-AE88786688", true)}
                    </div>
                  </div>
                  <button
                    onClick={() => {
                      const next = containers.filter((_, idx) => idx !== i);
                      setContainers(next);
                      localStorage.setItem(_uid + "_easyinvoice_containers", JSON.stringify(next));
                    }}
                    style={{ fontSize: 11, color: "#b3261e", background: "none", border: "none", padding: "2px 0", marginTop: 2, cursor: "pointer", fontWeight: 600 }}
                  >
                    ✕ Remove Container
                  </button>
                </div>
              ))}
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  onClick={() => {
                    const next = [...containers, { containerNo: "", sealNo: "" }];
                    setContainers(next);
                    localStorage.setItem(_uid + "_easyinvoice_containers", JSON.stringify(next));
                  }}
                  style={{ flex: 1, padding: "8px", fontSize: 12, border: "1px dashed #999", borderRadius: 6, background: "#fff", cursor: "pointer", fontWeight: 600 }}
                >
                  + Add Container
                </button>
                {containers.length > 0 && (
                  <button
                    onClick={() => {
                      setContainers([]);
                      localStorage.setItem(_uid + "_easyinvoice_containers", JSON.stringify([]));
                    }}
                    style={{ padding: "8px 12px", fontSize: 12, border: "1px solid #e0e0e0", borderRadius: 6, background: "#fff", color: "#b3261e", cursor: "pointer" }}
                    title="Remove all containers"
                  >
                    Clear All
                  </button>
                )}
              </div>
            </Section>
          )}


          {isPIMode ? (
            <>
              <Section title="Items / Particulars">
                {items.map((it, i) => (
                  <div key={i} style={{ border: "1px solid #e8e8e8", borderRadius: 6, padding: 8, marginBottom: 8 }}>
                    {textArea("Description", it.description, (v) => updateItem(i, "description", v), "dl-itemNames", "e.g. Plastic Scrap")}
                    <div style={{ display: "flex", gap: 6 }}>
                      <div style={{ flex: 1 }}>
                        {field(`Qty (${piDetails.qtyUnit || "MTS"})`, it.qty, (v) => updateItem(i, "qty", v), "100.00", true)}
                      </div>
                      <div style={{ flex: 1 }}>
                        {field(`Rate (${(meta.currency || "SAR").toUpperCase()})`, it.rate, (v) => updateItem(i, "rate", v), "1,400.00", true)}
                      </div>
                    </div>
                    {items.length > 1 && (
                      <button
                        onClick={() => removeItem(i)}
                        style={{ marginTop: 4, fontSize: 11, color: "#b3261e", background: "none", border: "none", padding: 0, cursor: "pointer" }}
                      >
                        ✕ Remove item
                      </button>
                    )}
                  </div>
                ))}
                <button
                  onClick={addItem}
                  style={{ width: "100%", padding: "7px", fontSize: 12, fontWeight: 600, background: "#f4f4f2", border: "1px dashed #bdbdbd", borderRadius: 6, cursor: "pointer" }}
                >
                  + Add Item
                </button>
              </Section>

              <Section title={`Terms & Instructions (${piTerms.length})`}>
                {piTerms.map((term, idx) => (
                  <div key={idx} style={{ display: "flex", gap: 6, alignItems: "flex-start", marginBottom: 6 }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: "#6b7280", paddingTop: 7, minWidth: 18 }}>
                      {idx + 1}.
                    </span>
                    <input
                      type="text"
                      value={term}
                      onChange={(e) => {
                        const next = [...piTerms];
                        next[idx] = e.target.value;
                        setPiTerms(next);
                      }}
                      style={{ flex: 1, padding: "6px 8px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 5, outline: "none" }}
                    />
                    <button
                      onClick={() => setPiTerms(piTerms.filter((_, i) => i !== idx))}
                      style={{ padding: "5px 8px", fontSize: 11, color: "#b3261e", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 5, cursor: "pointer" }}
                      title="Remove term"
                    >
                      ✕
                    </button>
                  </div>
                ))}
                <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                  <button
                    onClick={() => setPiTerms([...piTerms, ""])}
                    style={{ flex: 1, padding: "7px", fontSize: 12, fontWeight: 600, background: "#f4f4f2", border: "1px dashed #bdbdbd", borderRadius: 6, cursor: "pointer" }}
                  >
                    + Add Term
                  </button>
                  <button
                    onClick={() => setPiTerms(DEFAULT_PI_TERMS)}
                    style={{ padding: "7px 10px", fontSize: 11, fontWeight: 600, background: "#fff", border: "1px solid #d4d4d4", borderRadius: 6, cursor: "pointer" }}
                    title="Reset to default PI terms"
                  >
                    ↺ Defaults
                  </button>
                </div>
              </Section>

              <Section title="Bank Details">
                {dlBanks && dlBanks.length > 0 && (
                  <div style={{ marginBottom: 10 }}>
                    <label style={{ fontSize: 11, color: "#6b6b6b", fontWeight: 600 }}>Quick Fill from Saved Banks</label>
                    <select
                      onChange={(e) => {
                        const idx = e.target.value;
                        if (idx !== "") {
                          const selected = dlBanks[idx];
                          setPiBank({
                            bankName: selected.bankName || "",
                            bankAddress: selected.address || "",
                            accountNo: selected.accNo || "",
                            swiftCode: selected.swift || "",
                            iban: selected.iban || "",
                          });
                        }
                      }}
                      style={{ display: "block", width: "100%", marginTop: 3, padding: "7px 8px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 5, outline: "none", background: "#fff" }}
                    >
                      <option value="">-- Choose Saved Bank --</option>
                      {dlBanks.map((bk, idx) => (
                        <option key={idx} value={idx}>{bk.bankName} ({bk.iban || bk.accNo})</option>
                      ))}
                    </select>
                  </div>
                )}
                {field("Bank", piBank.bankName, (v) => setPiBank({ ...piBank, bankName: v }), "e.g. RIYAD BANK")}
                {textArea("Address", piBank.bankAddress, (v) => setPiBank({ ...piBank, bankAddress: v }), "", "Branch / City / Country")}
                {field("Account No.", piBank.accountNo, (v) => setPiBank({ ...piBank, accountNo: v }), "e.g. SA59 2000 ...")}
                {field("SWIFT Code", piBank.swiftCode, (v) => setPiBank({ ...piBank, swiftCode: v }), "e.g. RIBLSARI")}
                {field("IBAN", piBank.iban, (v) => setPiBank({ ...piBank, iban: v }), "e.g. SA59 2000 ...")}
              </Section>
            </>
          ) : isSOMode ? (
            <>
              <Section title="Shipment &amp; Delivery Details">
                {field("Delivery Terms", soDetails.deliveryTerms, (v) => setSoDetails({ ...soDetails, deliveryTerms: v }), "e.g. CIF Nhava Sheva")}
                {field("Port of Loading", soDetails.portOfLoading, (v) => setSoDetails({ ...soDetails, portOfLoading: v }), "e.g. Jebel Ali", false, "dl-loading")}
                {field("Port of Discharge", soDetails.portOfDischarge, (v) => setSoDetails({ ...soDetails, portOfDischarge: v }), "e.g. Mundra", false, "dl-finalDest")}
                {field("Origin", soDetails.origin, (v) => setSoDetails({ ...soDetails, origin: v }), "e.g. UAE", false, "dl-origins")}
                {field("Shipment", soDetails.shipment, (v) => setSoDetails({ ...soDetails, shipment: v }), "e.g. 2 × 40 ft HC Containers")}
              </Section>

              <Section title="Order Particulars">
                {items.map((it, i) => (
                  <div key={i} style={{ border: "1px solid #e8e8e8", borderRadius: 6, padding: 8, marginBottom: 8 }}>
                    {textArea("Description of Goods", it.description, (v) => updateItem(i, "description", v), "dl-itemNames", "e.g. Aluminum Scrap")}
                    <div style={{ display: "flex", gap: 6 }}>
                      <div style={{ flex: 1 }}>
                        {field(`Qty (${soDetails.qtyUnit || "MTS"})`, it.qty, (v) => updateItem(i, "qty", v), "50.00", true)}
                      </div>
                      <div style={{ flex: 1 }}>
                        {field(`Unit Rate (${(meta.currency || "USD").toUpperCase()})`, it.rate, (v) => updateItem(i, "rate", v), "1,850.00", true)}
                      </div>
                    </div>
                    {items.length > 1 && (
                      <button
                        onClick={() => removeItem(i)}
                        style={{ marginTop: 4, fontSize: 11, color: "#b3261e", background: "none", border: "none", padding: 0, cursor: "pointer" }}
                      >
                        ✕ Remove item
                      </button>
                    )}
                  </div>
                ))}
                <button
                  onClick={addItem}
                  style={{ width: "100%", padding: "7px", fontSize: 12, fontWeight: 600, background: "#f4f4f2", border: "1px dashed #bdbdbd", borderRadius: 6, cursor: "pointer" }}
                >
                  + Add Item
                </button>
              </Section>

              <Section title={`Terms & Conditions (${soTerms.length})`}>
                {soTerms.map((term, idx) => (
                  <div key={idx} style={{ display: "flex", gap: 6, alignItems: "flex-start", marginBottom: 6 }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: "#6b7280", paddingTop: 7, minWidth: 18 }}>
                      {idx + 1}.
                    </span>
                    <input
                      type="text"
                      value={term}
                      onChange={(e) => {
                        const next = [...soTerms];
                        next[idx] = e.target.value;
                        setSoTerms(next);
                      }}
                      style={{ flex: 1, padding: "6px 8px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 5, outline: "none" }}
                    />
                    <button
                      onClick={() => setSoTerms(soTerms.filter((_, i) => i !== idx))}
                      style={{ padding: "5px 8px", fontSize: 11, color: "#b3261e", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 5, cursor: "pointer" }}
                      title="Remove term"
                    >
                      ✕
                    </button>
                  </div>
                ))}
                <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                  <button
                    onClick={() => setSoTerms([...soTerms, ""])}
                    style={{ flex: 1, padding: "7px", fontSize: 12, fontWeight: 600, background: "#f4f4f2", border: "1px dashed #bdbdbd", borderRadius: 6, cursor: "pointer" }}
                  >
                    + Add Term
                  </button>
                  <button
                    onClick={() => setSoTerms(DEFAULT_SO_TERMS)}
                    style={{ padding: "7px 10px", fontSize: 11, fontWeight: 600, background: "#fff", border: "1px solid #d4d4d4", borderRadius: 6, cursor: "pointer" }}
                    title="Reset to default SO terms"
                  >
                    ↺ Defaults
                  </button>
                </div>
              </Section>

              <Section title="Seller Bank Details">
                {dlBanks && dlBanks.length > 0 && (
                  <div style={{ marginBottom: 10 }}>
                    <label style={{ fontSize: 11, color: "#6b6b6b", fontWeight: 600 }}>Quick Fill from Saved Banks</label>
                    <select
                      onChange={(e) => {
                        const idx = e.target.value;
                        if (idx !== "") {
                          const selected = dlBanks[idx];
                          setSoBank({
                            bankName: selected.bankName || "",
                            bankAddress: selected.address || "",
                            accountNo: selected.iban || selected.accNo || "",
                            swiftCode: selected.swift || "",
                          });
                        }
                      }}
                      style={{ display: "block", width: "100%", marginTop: 3, padding: "7px 8px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 5, outline: "none", background: "#fff" }}
                    >
                      <option value="">-- Choose Saved Bank --</option>
                      {dlBanks.map((bk, idx) => (
                        <option key={idx} value={idx}>{bk.bankName} ({bk.iban || bk.accNo})</option>
                      ))}
                    </select>
                  </div>
                )}
                {field("Bank Name", soBank.bankName, (v) => setSoBank({ ...soBank, bankName: v }), "e.g. EMIRATES NBD")}
                {textArea("Bank Address", soBank.bankAddress, (v) => setSoBank({ ...soBank, bankAddress: v }), "", "Branch / City / Country")}
                {field("Account No. / IBAN", soBank.accountNo, (v) => setSoBank({ ...soBank, accountNo: v }), "e.g. AE12 0260 ...")}
                {field("SWIFT Code", soBank.swiftCode, (v) => setSoBank({ ...soBank, swiftCode: v }), "e.g. EBILAEAD")}
              </Section>
            </>
          ) : isPOMode ? (
            <>
              <Section title="Shipment &amp; Delivery Details">
                {field("Delivery Terms", poDetails.deliveryTerms, (v) => setPoDetails({ ...poDetails, deliveryTerms: v }), "e.g. CNF Karachi")}
                {field("Port of Loading", poDetails.portOfLoading, (v) => setPoDetails({ ...poDetails, portOfLoading: v }), "e.g. Jeddah", false, "dl-loading")}
                {field("Port of Discharge", poDetails.portOfDischarge, (v) => setPoDetails({ ...poDetails, portOfDischarge: v }), "e.g. Karachi", false, "dl-finalDest")}
                {field("Origin", poDetails.origin, (v) => setPoDetails({ ...poDetails, origin: v }), "e.g. Saudi Arabia", false, "dl-origins")}
                {field("Shipment", poDetails.shipment, (v) => setPoDetails({ ...poDetails, shipment: v }), "e.g. 4 × 40 ft HC Containers")}
              </Section>

              <Section title="Order Particulars">
                {items.map((it, i) => (
                  <div key={i} style={{ border: "1px solid #e8e8e8", borderRadius: 6, padding: 8, marginBottom: 8 }}>
                    {textArea("Description of Goods", it.description, (v) => updateItem(i, "description", v), "dl-itemNames", "e.g. Plastic Scrap")}
                    <div style={{ display: "flex", gap: 6 }}>
                      <div style={{ flex: 1 }}>
                        {field(`Qty (${poDetails.qtyUnit || "MTS"})`, it.qty, (v) => updateItem(i, "qty", v), "100.00", true)}
                      </div>
                      <div style={{ flex: 1 }}>
                        {field(`Unit Rate (${(meta.currency || "SAR").toUpperCase()})`, it.rate, (v) => updateItem(i, "rate", v), "1,400.00", true)}
                      </div>
                    </div>
                    {items.length > 1 && (
                      <button
                        onClick={() => removeItem(i)}
                        style={{ marginTop: 4, fontSize: 11, color: "#b3261e", background: "none", border: "none", padding: 0, cursor: "pointer" }}
                      >
                        ✕ Remove item
                      </button>
                    )}
                  </div>
                ))}
                <button
                  onClick={addItem}
                  style={{ width: "100%", padding: "7px", fontSize: 12, fontWeight: 600, background: "#f4f4f2", border: "1px dashed #bdbdbd", borderRadius: 6, cursor: "pointer" }}
                >
                  + Add Item
                </button>
              </Section>

              <Section title={`Terms & Instructions (${poTerms.length})`}>
                {poTerms.map((term, idx) => (
                  <div key={idx} style={{ display: "flex", gap: 6, alignItems: "flex-start", marginBottom: 6 }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: "#6b7280", paddingTop: 7, minWidth: 18 }}>
                      {idx + 1}.
                    </span>
                    <input
                      type="text"
                      value={term}
                      onChange={(e) => {
                        const next = [...poTerms];
                        next[idx] = e.target.value;
                        setPoTerms(next);
                      }}
                      style={{ flex: 1, padding: "6px 8px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 5, outline: "none" }}
                    />
                    <button
                      onClick={() => setPoTerms(poTerms.filter((_, i) => i !== idx))}
                      style={{ padding: "5px 8px", fontSize: 11, color: "#b3261e", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 5, cursor: "pointer" }}
                      title="Remove term"
                    >
                      ✕
                    </button>
                  </div>
                ))}
                <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                  <button
                    onClick={() => setPoTerms([...poTerms, ""])}
                    style={{ flex: 1, padding: "7px", fontSize: 12, fontWeight: 600, background: "#f4f4f2", border: "1px dashed #bdbdbd", borderRadius: 6, cursor: "pointer" }}
                  >
                    + Add Term
                  </button>
                  <button
                    onClick={() => setPoTerms(DEFAULT_PO_TERMS)}
                    style={{ padding: "7px 10px", fontSize: 11, fontWeight: 600, background: "#fff", border: "1px solid #d4d4d4", borderRadius: 6, cursor: "pointer" }}
                    title="Reset to default PO terms"
                  >
                    ↺ Defaults
                  </button>
                </div>
              </Section>

              <Section title="Supplier Bank Details">
                {dlBanks && dlBanks.length > 0 && (
                  <div style={{ marginBottom: 10 }}>
                    <label style={{ fontSize: 11, color: "#6b6b6b", fontWeight: 600 }}>Quick Fill from Saved Banks</label>
                    <select
                      onChange={(e) => {
                        const idx = e.target.value;
                        if (idx !== "") {
                          const selected = dlBanks[idx];
                          setPoBank({
                            bankName: selected.bankName || "",
                            bankAddress: selected.address || "",
                            accountNo: selected.iban || selected.accNo || "",
                            swiftCode: selected.swift || "",
                          });
                        }
                      }}
                      style={{ display: "block", width: "100%", marginTop: 3, padding: "7px 8px", fontSize: 12, border: "1px solid #d4d4d4", borderRadius: 5, outline: "none", background: "#fff" }}
                    >
                      <option value="">-- Choose Saved Bank --</option>
                      {dlBanks.map((bk, idx) => (
                        <option key={idx} value={idx}>{bk.bankName} ({bk.iban || bk.accNo})</option>
                      ))}
                    </select>
                  </div>
                )}
                {field("Bank Name", poBank.bankName, (v) => setPoBank({ ...poBank, bankName: v }), "e.g. RIYAD BANK")}
                {textArea("Bank Address", poBank.bankAddress, (v) => setPoBank({ ...poBank, bankAddress: v }), "", "Branch / City / Country")}
                {field("Account No. / IBAN", poBank.accountNo, (v) => setPoBank({ ...poBank, accountNo: v }), "e.g. SA59 2000 ...")}
                {field("SWIFT Code", poBank.swiftCode, (v) => setPoBank({ ...poBank, swiftCode: v }), "e.g. RIBLSARI")}
              </Section>
            </>
          ) : isPackingMode ? (
            <Section title="Packing Details">
              {packingItems.map((it, i) => (
                <div key={i} style={{ border: "1px solid #e8e8e8", borderRadius: 6, padding: 8, marginBottom: 8 }}>
                  {textArea("Container & Seal No.", it.containerSeal || "", (v) => updatePackingItem(i, "containerSeal", v), "", "e.g. 1 x 40\" HC\nCONT : REGU 511023 0\nSL : AEDXB260622")}
                  {field("Type of Packing", it.typeOfPacking || "", (v) => updatePackingItem(i, "typeOfPacking", v), "e.g. 37 JUMBO BAGS", true)}
                  {textArea("Description of Goods", it.descriptionOfGoods || "", (v) => updatePackingItem(i, "descriptionOfGoods", v), "", "e.g. PC BOTTLE REGRIND\nHSN CODE : 39074000")}
                  <div style={{ display: "flex", gap: 6 }}>
                    <div style={{ flex: 1 }}>
                      {field("Gross Wt (MTS)", it.grossWeight || "", (v) => updatePackingItem(i, "grossWeight", v), "", true)}
                    </div>
                    <div style={{ flex: 1 }}>
                      {field("Tare Wt (MTS)", it.tareWeight || "", (v) => updatePackingItem(i, "tareWeight", v), "", true)}
                    </div>
                    <div style={{ flex: 1 }}>
                      {field("Net Wt (MTS)", it.netWeight || "", (v) => updatePackingItem(i, "netWeight", v), "", true)}
                    </div>
                  </div>
                  {packingItems.length > 1 && (
                    <button
                      onClick={() => removePackingItem(i)}
                      style={{ fontSize: 11, color: "#b3261e", background: "none", border: "none", padding: 0, marginTop: 2 }}
                    >
                      Remove row
                    </button>
                  )}
                </div>
              ))}
              <button
                onClick={addPackingItem}
                style={{ width: "100%", padding: "8px", fontSize: 12, border: "1px dashed #999", borderRadius: 6, background: "#fafafa" }}
              >
                + Add packing item
              </button>
              <div style={{ marginTop: 10 }}>
                {field("Origin of Goods", meta.originOfGoods, (v) => setMeta({ ...meta, originOfGoods: v }), "", true, "dl-origins")}
              </div>
            </Section>
          ) : (
            <Section title="Items Details">
              {items.map((it, i) => (
                <div
                  key={i}
                  style={{
                    border: "1px solid #e8e8e8",
                    borderRadius: 6,
                    padding: 8,
                    marginBottom: 8,
                  }}
                >
                  {field(
                    `Material Description (row ${i + 1})`,
                    it.description,
                    (v) => updateItem(i, "description", v),
                    "",
                    true,
                    "dl-itemNames"
                  )}
                  <div style={{ display: "flex", gap: 6 }}>
                    <div style={{ flex: 1 }}>
                      {field("Qty", it.qty, (v) => updateItem(i, "qty", v), "", true)}
                    </div>
                    <div style={{ flex: 1 }}>
                      {field("Rate", it.rate, (v) => updateItem(i, "rate", v), "", true)}
                    </div>
                    <div style={{ flex: 1 }}>
                      {field("Per", it.per, (v) => updateItem(i, "per", v), "", true, "dl-qtyUnits")}
                    </div>
                  </div>
                  {items.length > 1 && (
                    <button
                      onClick={() => removeItem(i)}
                      style={{
                        fontSize: 11,
                        color: "#b3261e",
                        background: "none",
                        border: "none",
                        padding: 0,
                        marginTop: 2,
                      }}
                    >
                      Remove row
                    </button>
                  )}
                </div>
              ))}
              <button
                onClick={addItem}
                style={{
                  width: "100%",
                  padding: "8px",
                  fontSize: 12,
                  border: "1px dashed #999",
                  borderRadius: 6,
                  background: "#fafafa",
                }}
              >
                + Add line item
              </button>
              <div style={{ marginTop: 10 }}>
                {field("Origin of Goods", meta.originOfGoods, (v) =>
                  setMeta({ ...meta, originOfGoods: v })
                , "", true, "dl-origins")}
                <div style={{ display: "flex", gap: 8 }}>
                  <div style={{ flex: 1 }}>
                    {field("VAT %", String(vatPercent), setVatPercent, "", true)}
                  </div>
                  <div style={{ flex: 1 }}>
                    {field("Advance %", String(advancePercent), setAdvancePercent, "", true)}
                  </div>
                </div>
              </div>
            </Section>
          )}

          {!isPOMode && !isSOMode && !isPIMode && !isPackingMode && (
            <Section title="Bank details">
              {dlBanks && dlBanks.length > 0 && (
                <div style={{ marginBottom: 12 }}>
                  <label style={{ fontSize: 11, color: "#6b6b6b", fontWeight: 600 }}>Select Saved Bank</label>
                  <select 
                    onChange={(e) => {
                      const idx = e.target.value;
                      if (idx !== "") {
                        const selected = dlBanks[idx];
                        setBank({
                          accName: selected.accName || "",
                          bankName: selected.bankName || "",
                          accNo: selected.accNo || "",
                          iban: selected.iban || "",
                          swift: selected.swift || "",
                          address: selected.address || "",
                        });
                      }
                    }}
                    style={{ display: "block", width: "100%", marginTop: 3, padding: "7px 8px", fontSize: 13, border: "1px solid #d4d4d4", borderRadius: 5, outline: "none", background: "#fff", fontFamily: "inherit" }}
                  >
                    <option value="">-- Choose a Saved Bank --</option>
                    {dlBanks.map((bk, idx) => (
                      <option key={idx} value={idx}>{bk.bankName} ({bk.accNo})</option>
                    ))}
                  </select>
                </div>
              )}
              {field("Account Name", bank.accName, (v) =>
                setBank({ ...bank, accName: v })
              )}
              {field("Bank Name", bank.bankName, (v) =>
                setBank({ ...bank, bankName: v })
              )}
              {field("Account No", bank.accNo, (v) =>
                setBank({ ...bank, accNo: v })
              )}
              {field("IBAN No", bank.iban, (v) =>
                setBank({ ...bank, iban: v })
              )}
              {field("Swift No", bank.swift, (v) =>
                setBank({ ...bank, swift: v })
              )}
              {field("Address", bank.address, (v) =>
                setBank({ ...bank, address: v })
              )}
            </Section>
          )}

          {editingIndex !== null ? (
            <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
              <button
                onClick={isPIMode ? handleUpdatePI : isSOMode ? handleUpdateSO : isPOMode ? handleUpdatePO : isPackingMode ? handleUpdatePackingList : handleUpdateInvoice}
                style={{ flex: 1, padding: "10px", fontSize: 12, fontWeight: 700, color: "#fff", background: isPIMode ? "#1e3a8a" : isSOMode ? "#065f46" : isPOMode ? "#991b1b" : "#1a4fa0", border: "none", borderRadius: 7, cursor: "pointer" }}
              >
                🔄 Update {isPIMode ? "PI" : isSOMode ? "SO" : isPOMode ? "PO" : isPackingMode ? "Packing" : "Invoice"}
              </button>
              <button
                onClick={isPIMode ? handleSavePI : isSOMode ? handleSaveSO : isPOMode ? handleSavePO : isPackingMode ? handleSavePackingList : () => {
                  const data = { seller, buyer, notifyParty, containers, meta, bank, items, vatPercent: parseFloat(vatPercent) || 0, advancePercent: parseFloat(advancePercent) || 0, logo, signature, stamp, titleText };
                  const saved = saveToHistory(data);
                  setHistory(loadHistory());
                  showToast(saved ? "Saved as new Invoice!" : "Duplicate invoice/ref no — not saved");
                  setShowPackingPrompt(true);
                }}
                style={{ flex: 1, padding: "10px", fontSize: 12, fontWeight: 600, color: "#1c1c1c", background: "#fff", border: "1px solid #1c1c1c", borderRadius: 7, cursor: "pointer" }}
              >
                💾 Save As New
              </button>
            </div>
          ) : (
            <button
              onClick={isPIMode ? handleSavePI : isSOMode ? handleSaveSO : isPOMode ? handleSavePO : isPackingMode ? handleSavePackingList : () => {
                const data = { seller, buyer, notifyParty, containers, meta, bank, items, vatPercent: parseFloat(vatPercent) || 0, advancePercent: parseFloat(advancePercent) || 0, logo, signature, stamp, titleText };
                const saved = saveToHistory(data);
                setHistory(loadHistory());
                showToast(saved ? "Invoice saved!" : "Duplicate invoice/ref no — not saved");
                setShowPackingPrompt(true);
              }}
              style={{ width: "100%", padding: "10px", fontSize: 12, fontWeight: 600, color: "#1c1c1c", background: "#fff", border: "1px solid #1c1c1c", borderRadius: 7, marginTop: 4, cursor: "pointer" }}>
              💾 Save {isPIMode ? "Proforma Invoice" : isSOMode ? "Sales Order" : isPOMode ? "Purchase Order" : isPackingMode ? "Packing List" : "Invoice"}
            </button>
          )}
          <button
            onClick={isPIMode ? handleDownloadPI : isSOMode ? handleDownloadSO : isPOMode ? handleDownloadPO : isPackingMode ? handleDownloadPackingList : downloadPDF}
            disabled={pdfBusy}
            style={{
              width: "100%",
              padding: "12px",
              fontSize: 13,
              fontWeight: 700,
              color: "#fff",
              background: pdfBusy ? "#8a8a8a" : isPIMode ? "#1e3a8a" : isSOMode ? "#065f46" : isPOMode ? "#991b1b" : "#1c1c1c",
              border: "none",
              borderRadius: 7,
              marginTop: 6,
            }}
          >
            {pdfBusy ? "Generating PDF…" : `⬇ Download ${isPIMode ? "Proforma Invoice" : isSOMode ? "Sales Order" : isPOMode ? "Purchase Order" : isPackingMode ? "Packing List" : "PDF"}`}
          </button>
          <button
            onClick={() => window.print()}
            style={{
              width: "100%",
              padding: "10px",
              fontSize: 12,
              fontWeight: 600,
              color: "#1c1c1c",
              background: "#fff",
              border: "1px solid #d4d4d4",
              borderRadius: 7,
              marginTop: 8,
            }}
          >
            🖨 Print / Save as PDF (browser)
          </button>
          {pdfError && (
            <div
              style={{
                fontSize: 11,
                color: "#b3261e",
                marginTop: 8,
                lineHeight: 1.4,
              }}
            >
              {pdfError}
            </div>
          )}
        </div>

        {/* ========== INVOICE PREVIEW ========== */}
        <div className="print-area-wrapper">
          <div
            ref={invoiceRef}
            className="print-area"
          style={{
            background: "#fff",
            padding: 28,
            fontFamily: "Arial, Helvetica, sans-serif",
            color: "#000",
            boxShadow: "0 1px 3px rgba(0,0,0,0.08)",
            borderRadius: 4,
            maxWidth: 900,
            containerType: "inline-size",
          }}
        >
          {isPIMode ? (
            <ActivePiThemePreview
              seller={seller}
              buyer={buyer}
              meta={meta}
              piDetails={piDetails}
              items={items}
              piTerms={piTerms}
              piBank={piBank}
              logo={logo}
              signature={signature}
              stamp={stamp}
              logoWidth={logoWidth}
              logoHeight={logoHeight}
              sigWidth={sigWidth}
              sigHeight={sigHeight}
              stampWidth={stampWidth}
              stampHeight={stampHeight}
              titleText={titleText}
            />
          ) : isSOMode ? (
            <ActiveSoThemePreview
              seller={seller}
              buyer={buyer}
              meta={meta}
              soDetails={soDetails}
              items={items}
              soTerms={soTerms}
              soBank={soBank}
              logo={logo}
              signature={signature}
              stamp={stamp}
              logoWidth={logoWidth}
              logoHeight={logoHeight}
              sigWidth={sigWidth}
              sigHeight={sigHeight}
              stampWidth={stampWidth}
              stampHeight={stampHeight}
              titleText={titleText}
            />
          ) : isPOMode ? (
            <ActivePoThemePreview
              seller={seller}
              buyer={buyer}
              meta={meta}
              poDetails={poDetails}
              items={items}
              poTerms={poTerms}
              poBank={poBank}
              logo={logo}
              signature={signature}
              stamp={stamp}
              logoWidth={logoWidth}
              logoHeight={logoHeight}
              sigWidth={sigWidth}
              sigHeight={sigHeight}
              stampWidth={stampWidth}
              stampHeight={stampHeight}
              titleText={titleText}
            />
          ) : !isPackingMode && invoiceThemeId !== "classic" ? (
            <ActiveInvoiceThemePreview
              seller={seller}
              buyer={buyer}
              notifyParty={notifyParty}
              containers={containers}
              meta={meta}
              items={items}
              bank={bank}
              vatPercent={vatPercent}
              advancePercent={advancePercent}
              logo={logo}
              signature={signature}
              stamp={stamp}
              logoWidth={logoWidth}
              logoHeight={logoHeight}
              sigWidth={sigWidth}
              sigHeight={sigHeight}
              stampWidth={stampWidth}
              stampHeight={stampHeight}
              titleText={titleText}
              titleFontSize={titleFontSize}
              titleAlign={titleAlign}
              titleXOffset={titleXOffset}
              titleYOffset={titleYOffset}
            />
          ) : (
            <>
          {/* Top: logo + title */}
          <div
            style={{
              display: "flex",
              alignItems: "flex-start",
              marginBottom: 14,
              position: "relative",
              minHeight: `${Math.max(logoHeight, 14) * 0.476}cqw`,
            }}
          >
            <div
              style={{
                width: "50%",
                height: `${logoHeight * 0.476}cqw`,
                display: "flex",
                alignItems: "center",
              }}
            >
              {logo ? (
                <img
                  src={logo}
                  alt="logo"
                  style={{
                    width: `${logoWidth * 0.476}cqw`,
                    height: `${logoHeight * 0.476}cqw`,
                    objectFit: "contain",
                  }}
                />
              ) : (
                <div
                  style={{
                    fontSize: "4.5cqw",
                    fontWeight: 800,
                    color: seller.name ? "#000" : "#ccc",
                  }}
                >
                  {seller.name || "YOUR COMPANY"}
                </div>
              )}
            </div>
            <div
              style={{
                position: "absolute",
                top: `${titleYOffset * 0.476}cqw`,
                left: titleAlign === "left" ? "0" : "auto",
                right: titleAlign === "right" ? "0" : "auto",
                width: "100%",
                textAlign: titleAlign,
                transform: `translateX(${titleXOffset * 0.476}cqw)`,
                fontSize: `${titleFontSize * 0.168}cqw`,
                fontWeight: 800,
                letterSpacing: 0.5,
                pointerEvents: "none",
              }}
            >
              {isPackingMode ? "PACKING LIST" : (titleText || "INVOICE")}
            </div>
          </div>

          {/* Seller + Meta */}
          <table style={{ width: "100%", borderCollapse: "collapse", marginBottom: 0 }}>
            <tbody>
              <tr>
                <td
                  style={td({ width: "50%", border: "none" })}
                >
                  <div
                    style={{
                      display: "inline-block",
                      fontSize: 11,
                      fontWeight: 700,
                      fontStyle: "italic",
                      marginBottom: 2,
                      background: "#e9e9e9",
                      padding: "3px 6px",
                      borderRadius: 2,
                    }}
                  >
                    SELLER
                  </div>
                  <table style={{ width: "100%", borderCollapse: "collapse", borderRadius: 3 }}>
                    <tbody>
                      {seller.name && (
                        <tr>
                          <td style={tdn({ fontWeight: 700 })}>{seller.name}</td>
                        </tr>
                      )}
                      {seller.addr1 && (
                        <tr>
                          <td style={tdn()}>{seller.addr1}</td>
                        </tr>
                      )}
                      {seller.addr2 && (
                        <tr>
                          <td style={tdn()}>{seller.addr2}</td>
                        </tr>
                      )}
                      {seller.trn && (
                        <tr>
                          <td style={tdn()}>TRN NO : {seller.trn}</td>
                        </tr>
                      )}
                      {seller.contact && (
                        <tr>
                          <td style={tdn()}>CONTACT : {seller.contact}</td>
                        </tr>
                      )}
                      {seller.email && (
                        <tr>
                          <td style={tdn()}>EMAIL : {seller.email}</td>
                        </tr>
                      )}
                      {Array.from({ length: Math.max(0, 8 - [seller.name, seller.addr1, seller.addr2, seller.trn, seller.contact, seller.email].filter(Boolean).length) }).map((_, i) => (
                        <tr key={`s${i}`}>
                          <td style={tdn()}>&nbsp;</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </td>
                <td
                  style={td({
                    border: "none",
                    width: "50%",
                    verticalAlign: "top",
                  })}
                >
                  <table style={{ width: "100%", borderCollapse: "collapse" }}>
                    <tbody>
                      <tr>
                        <td
                          style={td({
                            fontWeight: 700,
                            background: "#e9e9e9",
                          })}
                        >
                          INVOICE NO
                        </td>
                        <td
                          style={td({
                            fontWeight: 700,
                            background: "#e9e9e9",
                          })}
                        >
                          DATE
                        </td>
                      </tr>
                      <tr>
                        <td style={td({ textAlign: "center" })}>
                          {meta.invoiceNo}
                        </td>
                        <td style={td({ textAlign: "center" })}>
                          {fmtDate(meta.date)}
                        </td>
                      </tr>
                      <tr>
                        <td
                          style={td({
                            fontWeight: 700,
                            background: "#e9e9e9",
                          })}
                        >
                          SUPPLIER PO
                        </td>
                        <td
                          style={td({
                            fontWeight: 700,
                            background: "#e9e9e9",
                          })}
                        >
                          PO DATE
                        </td>
                      </tr>
                      <tr>
                        <td style={td({ textAlign: "center" })}>
                          {meta.supplierPo}
                        </td>
                        <td style={td({ textAlign: "center" })}>
                          {fmtDate(meta.poDate)}
                        </td>
                      </tr>
                      <tr>
                        <td
                          style={td({
                            fontWeight: 700,
                            background: "#e9e9e9",
                          })}
                        >
                          TRANSPORT TYPE
                        </td>
                        <td
                          style={td({
                            fontWeight: 700,
                            background: "#e9e9e9",
                          })}
                        >
                          DRIVER /VESSEL NO
                        </td>
                      </tr>
                      <tr>
                        <td style={td({ textAlign: "center" })}>
                          {meta.transportType}
                        </td>
                        <td style={td({ textAlign: "center" })}>
                          {meta.driverVessel}
                        </td>
                      </tr>
                      <tr>
                        <td
                          style={td({
                            fontWeight: 700,
                            background: "#e9e9e9",
                          })}
                        >
                          LOADING AT
                        </td>
                        <td
                          style={td({
                            fontWeight: 700,
                            background: "#e9e9e9",
                          })}
                        >
                          FINAL DESTINATION
                        </td>
                      </tr>
                      <tr>
                        <td style={td({ textAlign: "center" })}>
                          {inlineJoin(meta.loadingAt)}
                        </td>
                        <td style={td({ textAlign: "center" })}>
                          {inlineJoin(meta.finalDestination)}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </td>
              </tr>
            </tbody>
          </table>

          {/* Buyer + Misc */}
          <table style={{ width: "100%", borderCollapse: "collapse", marginTop: 0 }}>
            <tbody>
              <tr>
                <td
                  style={td({
                    width: "50%",
                    border: "none",
                    verticalAlign: "top",
                    padding: 0,
                  })}
                >
                  <div
                    style={{
                      display: "inline-block",
                      fontSize: 11,
                      fontWeight: 700,
                      fontStyle: "italic",
                      marginBottom: 2,
                      marginTop: 0,
                      background: "#e9e9e9",
                      padding: "3px 6px",
                      borderRadius: 2,
                    }}
                  >
                    BUYER / CONSIGNEE
                  </div>
                  <table style={{ width: "100%", borderCollapse: "collapse", borderRadius: 3 }}>
                    <tbody>
                      {buyer.name && (
                        <tr>
                          <td style={tdn({ fontWeight: 700 })}>{buyer.name}</td>
                        </tr>
                      )}
                      {buyer.addr1 && (
                        <tr>
                          <td style={tdn()}>{buyer.addr1}</td>
                        </tr>
                      )}
                      {buyer.addr2 && (
                        <tr>
                          <td style={tdn()}>{buyer.addr2}</td>
                        </tr>
                      )}
                      {hasTaxInfo(buyer) && (
                        <tr>
                          <td style={tdn()}>{taxText(buyer, "     ")}</td>
                        </tr>
                      )}
                      {buyer.contact && (
                        <tr>
                          <td style={tdn()}>CONTACT : {buyer.contact}</td>
                        </tr>
                      )}
                      {buyer.email && (
                        <tr>
                          <td style={tdn()}>EMAIL : {buyer.email}</td>
                        </tr>
                      )}
                      {Array.from({ length: Math.max(0, 8 - [buyer.name, buyer.addr1, buyer.addr2, hasTaxInfo(buyer), buyer.contact, buyer.email].filter(Boolean).length) }).map((_, i) => (
                        <tr key={`b${i}`}>
                          <td style={tdn()}>&nbsp;</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {/* Notify Party under Buyer — always shown */}
                  <div
                    style={{
                      display: "inline-block",
                      fontSize: 11,
                      fontWeight: 700,
                      fontStyle: "italic",
                      marginBottom: 2,
                      marginTop: 0,
                      background: "#e9e9e9",
                      padding: "3px 6px",
                      borderRadius: 2,
                    }}
                  >
                    NOTIFY PARTY
                  </div>
                  <table style={{ width: "100%", borderCollapse: "collapse", borderRadius: 3 }}>
                    <tbody>
                      {notifyParty.name && notifyParty.name !== "—" && (
                        <tr>
                          <td style={tdn({ fontWeight: 700 })}>{notifyParty.name}</td>
                        </tr>
                      )}
                      {notifyParty.addr1 && (
                        <tr>
                          <td style={tdn()}>{notifyParty.addr1}</td>
                        </tr>
                      )}
                      {notifyParty.addr2 && (
                        <tr>
                          <td style={tdn()}>{notifyParty.addr2}</td>
                        </tr>
                      )}
                      {hasTaxInfo(notifyParty) && (
                        <tr>
                          <td style={tdn()}>{taxText(notifyParty, "     ")}</td>
                        </tr>
                      )}
                      {notifyParty.email && (
                        <tr>
                          <td style={tdn()}>EMAIL : {notifyParty.email}</td>
                        </tr>
                      )}
                      {notifyParty.contact && (
                        <tr>
                          <td style={tdn()}>CONTACT : {notifyParty.contact}</td>
                        </tr>
                      )}
                      {!Object.values(notifyParty).some((v) => v && v.trim()) && (
                        <tr>
                          <td style={tdn({ fontStyle: "italic", color: "#888" })}>SAME AS CONSIGNEE</td>
                        </tr>
                      )}
                      {Array.from({
                        length: Math.max(0, 8 - [
                          notifyParty.name && notifyParty.name !== "—",
                          notifyParty.addr1,
                          notifyParty.addr2,
                          (hasTaxInfo(notifyParty)),
                          notifyParty.email,
                          notifyParty.contact,
                          !Object.values(notifyParty).some((v) => v && v.trim()),
                        ].filter(Boolean).length),
                      }).map((_, i) => (
                        <tr key={`np${i}`}>
                          <td style={tdn()}>&nbsp;</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </td>
                <td
                  style={td({
                    width: "50%",
                    border: "none",
                    verticalAlign: "top",
                    padding: 0,
                  })}
                >
                  <table style={{ width: "100%", borderCollapse: "collapse" }}>
                    <tbody>
                      <tr>
                        <td
                          style={td({
                            fontWeight: 700,
                            background: "#e9e9e9",
                          })}
                        >
                          PACKING
                        </td>
                      </tr>
                      <tr>
                        <td style={td()}>
                          {inlineJoin(meta.packing)}
                        </td>
                      </tr>
                      <tr>
                        <td
                          style={td({
                            fontWeight: 700,
                            background: "#e9e9e9",
                          })}
                        >
                          PAYMENT TERMS
                        </td>
                      </tr>
                      <tr>
                        <td style={td({ whiteSpace: "pre-line" })}>
                          {meta.paymentTerms}
                        </td>
                      </tr>
                      <tr>
                        <td style={td({ fontWeight: 700, background: "#e9e9e9" })}>
                          ORIGIN OF GOODS
                        </td>
                      </tr>
                      <tr>
                        <td style={td({ whiteSpace: "pre-line" })}>
                          {meta.originOfGoods}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </td>
              </tr>
            </tbody>
          </table>

          {/* Line items table */}
          <table
            style={{
              width: "100%",
              borderCollapse: "collapse",
              marginTop: 4,
            }}
          >
            <thead>
              {isPackingMode ? (
                <tr>
                  <td style={td({ fontWeight: 700, background: "#e9e9e9", textAlign: "center", width: "6%" })}>
                    SR.
                  </td>
                  <td style={td({ fontWeight: 700, background: "#e9e9e9", textAlign: "center", width: "25%" })}>
                    CONTAINER & SEAL NO.
                  </td>
                  <td style={td({ fontWeight: 700, background: "#e9e9e9", textAlign: "center", width: "20%" })}>
                    TYPE OF PACKING
                  </td>
                  <td style={td({ fontWeight: 700, background: "#e9e9e9", textAlign: "center" })}>
                    DESCRIPTION OF GOODS
                  </td>
                  <td style={td({ fontWeight: 700, background: "#e9e9e9", textAlign: "center", width: "22%" })}>
                    QUANTITY (MTS)
                  </td>
                </tr>
              ) : (
                <tr>
                  <td style={td({ fontWeight: 700, background: "#e9e9e9", textAlign: "center", width: "6%" })}>
                    SR.
                  </td>
                  <td style={td({ fontWeight: 700, background: "#e9e9e9", textAlign: "center" })}>
                    MATERIAL DESCRIPTION
                  </td>
                  <td style={td({ fontWeight: 700, background: "#e9e9e9", textAlign: "center", width: "10%" })}>
                    QTY
                  </td>
                  <td style={td({ fontWeight: 700, background: "#e9e9e9", textAlign: "center", width: "10%" })}>
                    RATE
                  </td>
                  <td style={td({ fontWeight: 700, background: "#e9e9e9", textAlign: "center", width: "8%" })}>
                    PER
                  </td>
                  <td style={td({ fontWeight: 700, background: "#e9e9e9", textAlign: "center", width: "14%" })}>
                    AMOUNT
                  </td>
                </tr>
              )}
            </thead>
            <tbody>
              {isPackingMode ? (
                <>
                  {packingItems.map((it, i) => (
                    <tr key={i}>
                      <td style={td({ textAlign: "center" })}>{i + 1}</td>
                      <td style={td({ whiteSpace: "pre-line" })}>{it.containerSeal}</td>
                      <td style={td({ whiteSpace: "pre-line" })}>{it.typeOfPacking}</td>
                      <td style={td({ whiteSpace: "pre-line" })}>{it.descriptionOfGoods}</td>
                      <td style={td({ textAlign: "right" })}>
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10 }}><span>Gross:</span><span>{parseFloat(it.grossWeight || 0).toFixed(3)}</span></div>
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10 }}><span>Tare:</span><span>{parseFloat(it.tareWeight || 0).toFixed(3)}</span></div>
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, borderTop: "1px solid #ddd", marginTop: 2, paddingTop: 1, fontWeight: "bold" }}><span>Net:</span><span>{parseFloat(it.netWeight || 0).toFixed(3)}</span></div>
                      </td>
                    </tr>
                  ))}
                  {Array.from({ length: Math.max(0, 5 - packingItems.length) }).map((_, i) => (
                    <tr key={"blank_pack" + i}>
                      <td style={td()}>&nbsp;</td>
                      <td style={td()}></td>
                      <td style={td()}></td>
                      <td style={td()}></td>
                      <td style={td()}></td>
                    </tr>
                  ))}
                  <tr>
                    <td style={td({ fontWeight: 700, textAlign: "center", background: "#e9e9e9" })} colSpan={4}>
                      TOTAL WEIGHT (MTS)
                    </td>
                    <td style={td({ fontWeight: 700, textAlign: "right", background: "#e9e9e9" })}>
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10 }}><span>Gross:</span><span>{packingItems.reduce((s, it) => s + (parseFloat(it.grossWeight) || 0), 0).toFixed(3)}</span></div>
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10 }}><span>Tare:</span><span>{packingItems.reduce((s, it) => s + (parseFloat(it.tareWeight) || 0), 0).toFixed(3)}</span></div>
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, borderTop: "1px solid #888", marginTop: 2, paddingTop: 1, fontWeight: "bold" }}><span>Net:</span><span>{packingItems.reduce((s, it) => s + (parseFloat(it.netWeight) || 0), 0).toFixed(3)}</span></div>
                    </td>
                  </tr>
                </>
              ) : (
                <>
                  {items.map((it, i) => {
                    const amt = (parseFloat(it.qty) || 0) * (parseFloat(it.rate) || 0);
                    return (
                      <tr key={i}>
                        <td style={td({ textAlign: "center" })}>{i + 1}</td>
                        <td style={td()}>{it.description}</td>
                        <td style={td({ textAlign: "right" })}>{it.qty}</td>
                        <td style={td({ textAlign: "right" })}>{it.rate}</td>
                        <td style={td({ textAlign: "center" })}>{it.per}</td>
                        <td style={td({ textAlign: "right" })}>
                          {amt ? money(amt) : ""}
                        </td>
                      </tr>
                    );
                  })}
                  {Array.from({ length: blankRows }).map((_, i) => (
                    <tr key={"blank" + i}>
                      <td style={td()}>&nbsp;</td>
                      <td style={td()}></td>
                      <td style={td()}></td>
                      <td style={td()}></td>
                      <td style={td()}></td>
                      <td style={td()}></td>
                    </tr>
                  ))}
                  <tr>
                    <td style={td({ fontWeight: 700, textAlign: "center", background: "#e9e9e9" })} colSpan={2}>
                      TOTAL
                    </td>
                    <td style={td({ fontWeight: 700, textAlign: "right", background: "#e9e9e9" })}>
                      {totalQty ? totalQty.toFixed(3) : ""}
                    </td>
                    <td style={td({ background: "#e9e9e9" })}></td>
                    <td style={td({ fontWeight: 700, textAlign: "center", background: "#e9e9e9" })}>
                      {meta.currency}
                    </td>
                    <td style={td({ fontWeight: 700, textAlign: "right", background: "#e9e9e9" })}>
                      {money(subtotal)}
                    </td>
                  </tr>
                </>
              )}
            </tbody>
          </table>

          {/* Amount in words + totals (Only in invoice mode) */}
          {!isPackingMode && (
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                marginTop: 10,
                border: BORDER,
                borderRadius: 3,
              }}
            >
              <tbody>
                <tr>
                  {/* Left: MARKS & NO. + AMOUNT IN WORDS */}
                  <td
                    style={{
                      width: "55%",
                      padding: 0,
                      verticalAlign: "top",
                      border: "none",
                    }}
                  >
                    <table style={{ width: "100%", borderCollapse: "collapse" }}>
                      <tbody>
                        {hasContainers && (
                          <>
                            <tr>
                              <td style={{ fontWeight: 700, background: "#e9e9e9", padding: "3px 6px", fontSize: 10.5, border: "none" }}>
                                MARKS & NO.
                              </td>
                            </tr>
                            {enteredContainers.map((c, idx) => (
                              <tr key={idx}>
                                <td style={{ padding: "3px 6px", fontSize: 10.5, border: "none", borderBottom: idx === enteredContainers.length - 1 ? BORDER : "none" }}>
                                  {c.containerNo && `CONT NO: ${c.containerNo}`}
                                  {c.containerNo && c.sealNo && ", "}
                                  {c.sealNo && `SEAL NO: ${c.sealNo}`}
                                </td>
                              </tr>
                            ))}
                          </>
                        )}
                        <tr>
                          <td style={{ fontWeight: 700, background: "#e9e9e9", padding: "3px 6px", fontSize: 10.5, border: "none" }}>
                            AMOUNT IN WORDS
                          </td>
                        </tr>
                        <tr>
                          <td style={{ padding: "3px 6px", fontSize: 10.5, minWidth: 0, height: 40, border: "none", verticalAlign: "top" }}>
                            {meta.amountInWords || autoWords}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </td>
                  {/* Right: Amount Balance Calculation box */}
                  <td
                    style={{
                      width: "45%",
                      padding: 0,
                      verticalAlign: "top",
                      border: "none",
                      borderLeft: BORDER,
                    }}
                  >
                    <table style={{ width: "100%", borderCollapse: "collapse" }}>
                      <tbody>
                        {[
                          ["VAT @ " + vatPercent + "%", vatAmount ? money(vatAmount) : "-", false, false],
                          ["TOTAL INCL VAT", money(totalInclVat), true, false],
                          ["ADVANCE " + advancePercent + "%", money(advanceAmt), false, false],
                          ["BALANCE", money(balance), true, true],
                        ].map(([label, value, bold, isBalance], i) => (
                          <tr key={label} style={{ borderBottom: i < 3 ? BORDER : "none" }}>
                            <td
                              style={{
                                padding: "3px 6px",
                                fontSize: isBalance ? 10 : 10.5,
                                fontWeight: bold ? "bold" : "normal",
                                border: "none",
                                color: isBalance ? "#1a4fa0" : "#000",
                              }}
                            >
                              {label}
                            </td>
                            <td
                              style={{
                                padding: "3px 6px",
                                fontSize: isBalance ? 10 : 10.5,
                                fontWeight: bold ? "bold" : "normal",
                                textAlign: "right",
                                border: "none",
                                color: isBalance ? "#1a4fa0" : "#000",
                              }}
                            >
                              {value}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </td>
                </tr>
              </tbody>
            </table>
          )}

          {/* Bank details + Signature (Bank details only in invoice mode, Signature in both) */}
          <table
            style={{
              width: "100%",
              borderCollapse: "collapse",
              marginTop: 10,
              border: BORDER,
              borderRadius: 3,
            }}
          >
            <tbody>
              <tr>
                <td
                  style={{
                    width: "55%",
                    padding: 0,
                    verticalAlign: "top",
                    border: "none",
                  }}
                >
                  {!isPackingMode && (
                    <table style={{ width: "100%", borderCollapse: "collapse" }}>
                      <tbody>
                        <tr>
                          <td style={{ fontWeight: 700, padding: "5px 6px", fontSize: 10.5, border: "none" }}>
                            BANK DETAILS
                          </td>
                        </tr>
                        <tr>
                          <td style={{ padding: "5px 6px", fontSize: 10.5, border: "none" }}>
                            ACC NAME : <b>{bank.accName}</b>
                          </td>
                        </tr>
                        <tr>
                          <td style={{ padding: "5px 6px", fontSize: 10.5, border: "none" }}>BANK NAME : {bank.bankName}</td>
                        </tr>
                        <tr>
                          <td style={{ padding: "5px 6px", fontSize: 10.5, border: "none" }}>ACC NO : {bank.accNo}</td>
                        </tr>
                        <tr>
                          <td style={{ padding: "5px 6px", fontSize: 10.5, border: "none" }}>IBAN NO : {bank.iban}</td>
                        </tr>
                        <tr>
                          <td style={{ padding: "5px 6px", fontSize: 10.5, border: "none" }}>SWIFT NO : {bank.swift}</td>
                        </tr>
                        <tr>
                          <td style={{ padding: "5px 6px", fontSize: 10.5, border: "none" }}>ADDRESS : {bank.address}</td>
                        </tr>
                      </tbody>
                    </table>
                  )}
                </td>
                <td
                  style={{
                    width: "45%",
                    padding: "5px 6px",
                    verticalAlign: "bottom",
                    textAlign: "center",
                    border: "none",
                    borderLeft: BORDER,
                  }}
                >
                  <div style={{ fontSize: 11, marginBottom: 4 }}>FOR</div>
                  <div style={{ fontWeight: 700, marginBottom: 8 }}>
                    {seller.name}
                  </div>
                  <div
                    style={{
                      display: "flex",
                      gap: 8,
                      justifyContent: "center",
                      alignItems: "center",
                      minHeight: 60,
                      flexWrap: "wrap",
                    }}
                  >
                    {signature && (
                      <img src={signature} alt="signature" style={{ width: `${sigWidth * 0.476}cqw`, height: `${sigHeight * 0.476}cqw`, objectFit: "contain" }} />
                    )}
                    {stamp && (
                      <img src={stamp} alt="stamp" style={{ width: `${stampWidth * 0.476}cqw`, height: `${stampHeight * 0.476}cqw`, objectFit: "contain" }} />
                    )}
                    {!signature && !stamp && (
                      <div style={{ fontSize: 10, color: "#ccc" }}>—</div>
                    )}
                  </div>
                  <div style={{ fontSize: 10, marginTop: 4 }}>
                    AUTH SIGNATORY
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
            </>
          )}
        </div>
      </div>
      </div>
      )}
    </div>
  );
}

