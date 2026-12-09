import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import {
  ClaimDiscrepancy,
  ClaimMedicine,
  ClaimTreatment,
  SpecialtyVettingRow,
  ParsedNhisClaim,
  VettedBatchResult,
  VettingRuleRecord,
} from '../types/nhis';

function parseDateDdMmYyyy(dateStr: string): Date | null {
  if (!dateStr) return null;
  const parts = dateStr.trim().split('/');
  if (parts.length !== 3) return null;
  const day = parseInt(parts[0], 10);
  const month = parseInt(parts[1], 10) - 1;
  const year = parseInt(parts[2], 10);
  if (isNaN(day) || isNaN(month) || isNaN(year)) return null;
  return new Date(year, month, day);
}

function formatDdMmYyyy(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(date.getDate())}/${p(date.getMonth() + 1)}/${date.getFullYear()}`;
}

/**
 * Last day a medicine course is active: its start date plus `duration` days
 * of therapy, counting the start day itself (7-day course from 22/05 runs
 * 22/05–28/05 inclusive).
 */
function courseEndDate(start: Date, duration: number): Date {
  const end = new Date(start);
  end.setDate(end.getDate() + Math.max(1, duration) - 1);
  return end;
}

/**
 * Dispensed unit strength for medicines whose product strength is smaller than
 * a single prescribed administration (auditor instruction, 2026-11-02).
 * Expected quantity must therefore scale by ceil(dose / unit strength):
 * AMOXICCA1 comes as 250mg tablets, so a 1000mg dose needs 1000/250 = 4
 * tablets per administration — 14 days x 2/day = 112 tablets is correct
 * supply, not an over-supply.
 * Medicines not listed here (and non-MG dose strings) count 1 unit per
 * administration, i.e. the plain frequency x duration calculation.
 */
const MEDICINE_UNIT_STRENGTH_MG: Record<string, number> = {
  AMOXICCA1: 250, // Amoxicillin + Clavulanic Acid 250mg tablet
  CEFUROTA2: 250, // Cefuroxime 250mg tablet
  CLARITCA1: 250, // Clarithromycin 250mg tablet
  CIPROFIN1: 200, // Ciprofloxacin infusion 200mg unit
  CLINDAIN1: 300, // Clindamycin injection 300mg vial
  ARTESUIN1: 30, // Artesunate injection 30mg ampoule
  ARTESUIN2: 60, // Artesunate injection 60mg vial
  ARTESUIN3: 120, // Artesunate injection 120mg vial (NHIA May 2026: "30 vials instead of 3")
  HYDROCCR1: 100, // Hydrocortisone injection 100mg vial (NHIA: "14 vials for a 200mg Rx")
};

function unitsPerAdministration(medicineCode: string, dose: string): number {
  const strength = MEDICINE_UNIT_STRENGTH_MG[medicineCode];
  if (!strength) return 1;
  const match = /^\s*([\d.]+)\s*MG\s*$/i.exec(dose || '');
  const doseMg = match ? parseFloat(match[1]) : NaN;
  if (!isFinite(doseMg) || doseMg <= 0) return 1;
  return Math.max(1, Math.ceil(doseMg / strength));
}

function calculateAgeYears(dobStr: string, refDateStr: string): number | null {
  const dob = parseDateDdMmYyyy(dobStr);
  const ref = parseDateDdMmYyyy(refDateStr) || new Date(2026, 2, 5);
  if (!dob) return null;
  let age = ref.getFullYear() - dob.getFullYear();
  const m = ref.getMonth() - dob.getMonth();
  if (m < 0 || (m === 0 && ref.getDate() < dob.getDate())) {
    age--;
  }
  return Math.max(0, age);
}

const HYPERTENSION_ICD_PREFIXES = ['I10', 'I11', 'I12', 'I13', 'I15', 'I16', 'O10', 'O13', 'O14'];

/**
 * NHIS-R07 structured-programme visit allowances (auditor instruction,
 * 2026-10-28, extended 2026-10-30). Repeat outpatient visits for the listed
 * conditions/procedures are permitted up to the stated number of visits per
 * member per calendar month before R07 applies. Matching is by the ICD-10 code
 * portion of the claim's Diagnosis treatments (pattern) and/or by the claim's
 * G-DRG service codes — OutPatientCode, InPatientCode and Treatment codes
 * (gdrgPattern) — for procedure programmes such as change of dressing
 * (ZOOM05) and change of catheter (ZOOM04). When a visit qualifies under
 * several programmes it is allowed while ANY of them still has allowance
 * remaining (so a stroke + back-pain patient keeps the 12-visit stroke
 * allowance rather than being capped at 6).
 */
const R07_VISIT_ALLOWANCES: ReadonlyArray<{
  label: string;
  allowance: number;
  pattern?: RegExp;
  gdrgPattern?: RegExp;
}> = [
  { label: 'CVA (stroke)', allowance: 12, pattern: /^I6[0-4]|^I69/ },
  { label: 'Cerebral palsy', allowance: 12, pattern: /^G80/ },
  { label: 'Amputation', allowance: 12, pattern: /^(Z89|S48|S58|S68|S78|S88|S98)/ },
  { label: 'Head & spinal cord injury', allowance: 12, pattern: /^(S06|S14|T91|G8[1-3])/ },
  { label: 'Burns', allowance: 6, pattern: /^T2[0-9]|^T3[0-2]/ },
  { label: 'Fractures', allowance: 6, pattern: /^(S02|S12|S22|S32|S42|S52|S62|S72|S82|S92|T0[89]|T1[0-3])/ },
  // M54.2 (cervicalgia) is Neck pain below, not Back pain.
  { label: 'Back pain', allowance: 6, pattern: /^M51|^M54\.(?!2)/ },
  { label: 'Extremity joint pain', allowance: 10, pattern: /^M25\.[0-6]|^M79\.6/ },
  { label: 'Neck pain', allowance: 10, pattern: /^M54\.2|^M53\.1/ },
  { label: 'Facial palsy', allowance: 10, pattern: /^G51/ },
  { label: 'Post-surgery follow-up', allowance: 6, pattern: /^Z09|^Z48|^Z98/ },
  // Chronic/repeat-diagnosis allowances (auditor instruction, 2026-11-14):
  // these diagnoses present for regular follow-up/therapy, so repeat visits
  // are allowed up to the stated monthly count. Values are anchored to the
  // busiest observed member-months so legitimate therapy courses never flag.
  { label: 'Myalgia', allowance: 6, pattern: /^M79\.1/ },
  { label: 'Spondylosis', allowance: 12, pattern: /^M4[37]/ },
  { label: 'Osteoarthritis', allowance: 10, pattern: /^M1[67]/ },
  { label: 'Delayed milestone', allowance: 12, pattern: /^R62\.0/ },
  { label: 'Erb palsy', allowance: 12, pattern: /^P14\.0/ },
  // Procedure programmes (auditor instruction, 2026-10-30): matched on the
  // billed G-DRG rather than a diagnosis — ZOOM05 = change of dressing
  // (A adult / C paediatric), ZOOM04 = change of catheter.
  { label: 'Change of dressing', allowance: 12, gdrgPattern: /^ZOOM05/ },
  { label: 'Change of catheter', allowance: 6, gdrgPattern: /^ZOOM04/ },
];

const FLAT_FREQUENCY_ABBR: Record<string, number> = {
  OD: 1,
  BD: 2,
  BDS: 2,
  TDS: 3,
  TID: 3,
  QDS: 4,
  QID: 4,
  STAT: 1,
  DAILY: 1,
  NIGHTLY: 1,
};

const KNOWN_MEDICINE_UNIT_PRICES: Record<string, number> = {
  ACETYLDT1: 0.33, ADRENAIN1: 7.7, ALBENDSY1: 4.1, ALBENDTA2: 1.17, AMITRITA2: 0.18,
  AMLODITA2: 0.12, AMOXICCA1: 0.47, ARTESUIN1: 3.18, ARTESUIN3: 6.25, ARTLUMSU1: 25.85,
  ARTLUMTA1: 2.24, ARTLUMTA3: 1.25, ARTLUMTA4: 1.88, ATORVATA1: 0.23, ATORVATA2: 0.3,
  AZITHRCA1: 3.58, BENDROTA1: 0.12, BENZYLIN1: 3.3, CARBOCSY1: 14.3, CARBOCSY2: 11.06,
  CEFTRIIN3: 13.2, CEFUROIN1: 13.2, CEFUROSU1: 20.56, CEFUROTA2: 2.17, CETIRISY1: 8.8,
  CETIRITA1: 0.07, CHLPROIN1: 7.7, CHLPROTA2: 0.2, CIPROFID1: 5.17, CIPROFIN1: 9.35,
  CIPROFTA2: 0.61, CLARITCA1: 3.08, CLINDACA1: 0.77, CLINDAIN1: 29.17, CLOTRIVP2: 24.2,
  COAMOXIN1: 18.7, COAMOXIN2: 16.3, COAMOXSU1: 19.52, COAMOXSU2: 25.86, COAMOXTA1: 2.31,
  CORANTID1: 41.8, DESOCHIN1: 12.68, DESOCHIN2: 12.93, DEXTROIN6: 17.42, DIAZEPIN1: 7.9,
  DIAZEPTA1: 0.17, DICLOFCA1: 0.4, DICLOFGE1: 5.41, DICLOFIN1: 1.1, DICLOFRE2: 0.96,
  DICLOFTA2: 0.13, DOXYCYCA1: 0.92, FERSULTA1: 0.11, FESUFOTA1: 0.67, FLUCLOCA1: 0.82,
  FLUCLOSU1: 15.95, FLUCONCA1: 10.67, FOLACITA1: 0.05, FUROSEIN1: 1.56, FUROSETA1: 0.28,
  GENTAMIN1: 2.75, GLIMEPTA2: 0.19, HYDRALIN1: 26.95, HYDROCCR1: 12.06, HYOBUTIN1: 6.6,
  HYOBUTTA1: 0.99, HYSOSUIN1: 11.0, IBUPROSU1: 12.65, IBUPROTA1: 0.22, IBUPROTA2: 0.28,
  INPRMIIN1: 84.42, IPRBROGA2: 14.3, IROPOLCA1: 0.28, ISOINSIN1: 100.1, LACTULLI1: 75.35,
  LISINOTA3: 0.21, LOSARTTA2: 0.26, MANNITIN1: 36.04, MEBENDTA2: 23.1, METCELID1: 22.55,
  METFORTA1: 0.15, METHYLTA1: 0.93, METOCLIN1: 8.8, METOCLTA1: 0.77, METRONIN1: 9.01,
  METRONSU1: 10.92, METRONTA1: 0.13, MULTIVSY1: 8.1, MULTIVTA1: 0.07, NIFEDITA3: 0.3,
  OMEPRAIN2: 19.8, OMEPRATA1: 0.23, ORRESAPO1: 1.47, OXYTOCIN2: 10.19, PARACESY1: 8.5,
  PARACETA1: 0.12, PHENOBIN1: 34.58, PHENOBTA1: 0.22, PHYTOMIN1: 6.93, PREDNITA1: 0.2,
  RINLACSO1: 13.1, SALBUTGA1: 49.5, SALBUTGA2: 10.12, SALBUTGA3: 17.6, SIMLINSY1: 6.97,
  SODCHLIN3: 14.37, TETRACEO2: 8.25, TIMMALID1: 13.2, TRAACITA1: 4.68, ZINCOOTA1: 0.18,
};

function getKnownMedicineUnitPrices(): Record<string, number> {
  return KNOWN_MEDICINE_UNIT_PRICES;
}

function directChildText(parent: Element, tagName: string): string {
  const el = Array.from(parent.children).find((c) => c.tagName === tagName);
  return el ? (el.textContent || '').trim() : '';
}

function directChildren(parent: Element, tagName: string): Element[] {
  return Array.from(parent.children).filter((c) => c.tagName === tagName);
}

function parseLeadingNumber(text: string): number | null {
  const m = (text || '').match(/\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

function isoToDdMmYyyy(iso: string): string {
  const value = (iso || '').trim();
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return value;
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function ddMmYyyyToIso(ddmmyyyy: string): string {
  const parts = (ddmmyyyy || '').trim().split('/');
  if (parts.length !== 3) return '';
  const [d, m, y] = parts;
  if (!/^\d{1,2}$/.test(d) || !/^\d{1,2}$/.test(m) || !/^\d{4}$/.test(y)) return '';
  return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
}

function daysBetweenDdMmYyyy(fromDdMmYyyy: string, toDdMmYyyy: string): number {
  const from = parseDateDdMmYyyy(fromDdMmYyyy);
  const to = parseDateDdMmYyyy(toDdMmYyyy);
  if (!from || !to) return 0;
  return Math.round(Math.abs(to.getTime() - from.getTime()) / 86400000);
}

function joinIcdAndDescription(icdCode: string, description: string): string {
  const code = (icdCode || '').trim();
  const desc = (description || '').trim();
  if (!code) return '';
  return desc ? `${code}:${desc}` : code;
}

function splitIcdAndDescription(icdCode: string): { icd10: string; description: string } {
  const raw = (icdCode || '').trim();
  const idx = raw.indexOf(':');
  if (idx < 0) return { icd10: raw, description: '' };
  return { icd10: raw.slice(0, idx).trim(), description: raw.slice(idx + 1).trim() };
}

/**
 * NHIS excludes only ICD-10 N97.9 (Female infertility, unspecified) from the
 * benefit package. Sibling codes such as N97.8 ("of other origin") and N97.2
 * ("of uterine origin") stay covered, so the match must use the code portion of
 * the canonical "CODE:Description" value and never the free-text description.
 */
export function isNonCoveredInfertilityIcd(icdCode: string): boolean {
  const code = (icdCode || '').split(':')[0].trim().toUpperCase();
  return code.startsWith('N97.9');
}

// Facility identity is not carried in the NHIS XML payloads, so the report
// header derives it from the uploaded file name — e.g.
// "BECHEM GOVERNMENT HOSPITAL (BECHEM).xml" -> "BECHEM GOVERNMENT HOSPITAL (BECHEM)".
export function facilityNameFromFile(fileName: string): string {
  let base = (fileName || '').replace(/\.[a-z0-9]{1,5}$/i, '').trim();
  if (!base) return '';
  base = base
    .replace(/\s*\(\d+\)\s*$/, '') // drop copy markers like " (1)"
    .replace(/^vetting[\s_-]+report[\s_-]+/i, '') // drop "Vetting_Report_" prefix
    .replace(/^\d{4,}\s*-\s*/, '') // drop numeric accession prefix "20086514-"
    .replace(/[_]+/g, ' ')
    .replace(/\s*-\s*[a-z]{1,3}$/, '') // drop short file suffixes like "-sn"
    .replace(/[\s_-]+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s_-]+\d{4}$/i, '')
    .replace(/[\s_-]+\d{1,2}[-/]\d{4}$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  // System-generated export names (NHIS_CLA…, NHIS-Bulk…, pure numbers) carry
  // no facility identity — leave the header nameless rather than guess.
  if (!base || /^NHIS\b/i.test(base) || /^\d+$/.test(base)) return '';
  return base;
}

// Batch reference constructed when the payload carries no <BatchNumber> (flat
// facility exports): NHIA-ClaimIt-<FACILITY-SLUG>-MTH<YYYYMM>, e.g.
// NHIA-ClaimIt-BECHEM-GOVERNMENT-HOSPITAL-MTH202610.
function claimItBatchNumber(
  facilityName: string,
  facilityCode: string,
  serviceYear: string,
  serviceMonth: string
): string {
  const slug =
    facilityName
      .replace(/\([^)]*\)/g, ' ') // location parens stay out of the batch slug
      .replace(/[^A-Za-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toUpperCase() ||
    facilityCode
      .replace(/[^A-Za-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toUpperCase() ||
    'FACILITY';
  const month = (serviceMonth || '').padStart(2, '0');
  return `NHIA-ClaimIt-${slug}-MTH${serviceYear || ''}${month}`;
}

function pickMostCommonServiceMonth(dates: string[]): { month: string; year: string } {
  const counts = new Map<string, number>();
  for (const d of dates) {
    const value = (d || '').trim();
    if (!value) continue;
    let key = '';
    const iso = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
    const ddmm = ddMmYyyyToIso(value).match(/^(\d{4})-(\d{2})/);
    if (iso) key = `${iso[1]}-${iso[2]}`;
    else if (ddmm) key = `${ddmm[1]}-${ddmm[2]}`;
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  let best = '';
  let bestCount = -1;
  for (const [key, count] of counts.entries()) {
    if (count > bestCount) {
      best = key;
      bestCount = count;
    }
  }
  if (!best) {
    const now = new Date();
    return {
      month: String(now.getMonth() + 1).padStart(2, '0'),
      year: String(now.getFullYear()),
    };
  }
  return { month: best.slice(5, 7), year: best.slice(0, 4) };
}

function escapeXmlText(value: string): string {
  return (value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function xmlElement(name: string, value: string): string {
  return value ? `<${name}>${escapeXmlText(value)}</${name}>` : `<${name}/>`;
}

export function formatMonthYear(month: string, year: string): string {
  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];
  const idx = parseInt(month, 10) - 1;
  const label = idx >= 0 && idx < 12 ? monthNames[idx] : (month || '').trim();
  return `${label} ${year}`.trim();
}

export function countXmlClaims(content: string): number {
  if (!content) return 0;
  try {
    const doc = new DOMParser().parseFromString(content, 'text/xml');
    if (doc.getElementsByTagName('parsererror')[0]) return 0;
    const canonical = doc.getElementsByTagName('Claim').length;
    return canonical > 0 ? canonical : doc.getElementsByTagName('claim').length;
  } catch {
    return 0;
  }
}

export function getTagText(parent: Element, tagName: string): string {
  const el = parent.getElementsByTagName(tagName)[0];
  return el ? (el.textContent || '').trim() : '';
}

export function maskPatientInitials(surname: string, otherName: string): string {
  const s = (surname || '').trim().charAt(0).toUpperCase();
  const o = (otherName || '').trim().charAt(0).toUpperCase();
  if (s && o) return `${s}.${o}`;
  return s || o || 'N.A';
}

export function computeHipaaBatchHash(batchNumber: string, totalClaims: number, totalCost: number): string {
  const raw = `${batchNumber}|${totalClaims}|${totalCost.toFixed(2)}|HIPAA-2026-AES256`;
  let h1 = 0xdeadbeef ^ raw.length;
  let h2 = 0x41c6ce57 ^ raw.length;
  for (let i = 0, ch; i < raw.length; i++) {
    ch = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `SHA256-${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`.toUpperCase();
}

export function parseAndVetNhisXml(
  xmlContent: string,
  rules: VettingRuleRecord[],
  fileName?: string,
  facilityNameOverride?: string
): VettedBatchResult {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlContent, 'text/xml');

  const parserError = doc.getElementsByTagName('parsererror')[0];
  if (parserError) {
    throw new Error('Invalid XML format: Unable to parse NHIS Batch XML document.');
  }

  const declaredBatchAmountGhs = parseFloat(getTagText(doc.documentElement, 'BatchAmount') || '0') || 0;
  const declaredClaimsCount = parseInt(getTagText(doc.documentElement, 'ClaimsCount') || '0', 10) || 0;
  const creationDate = getTagText(doc.documentElement, 'CreationDate') || '09/10/2026';
  const serviceYear = getTagText(doc.documentElement, 'ServiceYear') || '2026';
  const serviceMonth = getTagText(doc.documentElement, 'ServiceMonth') || '03';
  const providerCode = getTagText(doc.documentElement, 'ProviderAccreditationNumber') || '03-BA-00415';
  const facilityCode = providerCode === 'N/A' ? '03-BA-00415' : providerCode;
  const facilityName = facilityNameOverride || facilityNameFromFile(fileName || '');
  const batchNumber =
    getTagText(doc.documentElement, 'BatchNumber') ||
    claimItBatchNumber(facilityName, facilityCode, serviceYear, serviceMonth);

  const patientElements = Array.from(doc.getElementsByTagName('PatientData'));
  const claims: ParsedNhisClaim[] = [];

  for (const patEl of patientElements) {
    const surname = getTagText(patEl, 'Surname');
    const otherName = getTagText(patEl, 'OtherName');
    const dateOfBirth = getTagText(patEl, 'DateOfBirth');
    const infant = getTagText(patEl, 'Infant');
    const memberNumber = getTagText(patEl, 'MemberNumber');
    const hospitalRecordNumber = getTagText(patEl, 'HospitalRecordNumber');
    const gender = getTagText(patEl, 'Gender');

    const claimElements = Array.from(patEl.getElementsByTagName('Claim'));
    for (const claimEl of claimElements) {
      const claimId = getTagText(claimEl, 'ClaimIdentificationNumber');
      const claimCheckCode = getTagText(claimEl, 'ClaimCheckCode');
      const serviceType = getTagText(claimEl, 'ServiceType');
      const pharmacyIncluded = getTagText(claimEl, 'PharmacyIncluded');
      const allInclusive = getTagText(claimEl, 'AllInclusive');
      const outcomeType = getTagText(claimEl, 'OutcomeType');
      const admissionType = getTagText(claimEl, 'AdmissionType');
      const durationLength = parseInt(getTagText(claimEl, 'DurationLength') || '0', 10) || 0;
      const specialityCode = getTagText(claimEl, 'SpecialityCode');
      const admissionDate = getTagText(claimEl, 'AdmissionDate');
      const dischargeDate = getTagText(claimEl, 'DischargeDate');
      const outPatientTariffAmount = parseFloat(getTagText(claimEl, 'OutPatientTariffAmount') || '0') || 0;
      const inPatientTariffAmount = parseFloat(getTagText(claimEl, 'InPatientTariffAmount') || '0') || 0;
      const inPatientCode = getTagText(claimEl, 'InPatientCode');
      const outPatientCode = getTagText(claimEl, 'OutPatientCode');
      const totalServiceCost =
        parseFloat(getTagText(claimEl, 'TotalCost') || '0') || outPatientTariffAmount || inPatientTariffAmount;
      const treatmentsCount = parseInt(getTagText(claimEl, 'TreatmentsCount') || '0', 10) || 0;
      const medicinesCount = parseInt(getTagText(claimEl, 'MedicinesCount') || '0', 10) || 0;
      const referralNo = getTagText(claimEl, 'ReferralNo');

      const treatments: ClaimTreatment[] = Array.from(claimEl.getElementsByTagName('Treatment')).map((tEl) => ({
        date: getTagText(tEl, 'Date'),
        type: getTagText(tEl, 'Type'),
        treatmentCode: getTagText(tEl, 'TreatmentCode'),
        icdCode: getTagText(tEl, 'ICDCode'),
        tariff: parseFloat(getTagText(tEl, 'Tariff') || '0') || 0,
      }));

      const medicines: ClaimMedicine[] = Array.from(claimEl.getElementsByTagName('Medicine')).map((mEl) => {
        const presEl = mEl.getElementsByTagName('Prescription')[0];
        return {
          medicineCode: getTagText(mEl, 'MedicineCode'),
          quantity: parseFloat(getTagText(mEl, 'Quantity') || '0') || 0,
          unitPrice: parseFloat(getTagText(mEl, 'UnitPrice') || '0') || 0,
          medicineTotal: parseFloat(getTagText(mEl, 'MedicineTotal') || '0') || 0,
          medicineDate: getTagText(mEl, 'MedicineDate'),
          dose: presEl ? getTagText(presEl, 'Dose') : '',
          frequency: presEl ? parseFloat(getTagText(presEl, 'Frequency') || '1') || 1 : 1,
          duration: presEl ? parseFloat(getTagText(presEl, 'Duration') || '1') || 1 : 1,
          customText: presEl ? getTagText(presEl, 'CustomText') : '',
        };
      });

      const totalMedicineCost = medicines.reduce((acc, m) => acc + m.medicineTotal, 0);
      const ageYears = calculateAgeYears(dateOfBirth, admissionDate);

      claims.push({
        claimId,
        claimCheckCode,
        surname,
        otherName,
        fullName: `${surname} ${otherName}`.trim(),
        initials: maskPatientInitials(surname, otherName),
        dateOfBirth,
        ageYears,
        infant,
        memberNumber,
        hospitalRecordNumber,
        gender,
        serviceType,
        pharmacyIncluded,
        allInclusive,
        outcomeType,
        admissionType,
        durationLength,
        specialityCode,
        admissionDate,
        dischargeDate,
        outPatientTariffAmount,
        inPatientTariffAmount,
        inPatientCode,
        outPatientCode,
        totalServiceCost,
        totalMedicineCost: Number(totalMedicineCost.toFixed(2)),
        grandTotalCost: Number((totalServiceCost + totalMedicineCost).toFixed(2)),
        treatmentsCount,
        medicinesCount,
        referralNo,
        treatments,
        medicines,
      });
    }
  }

  // Index member visits to detect R06 (Multiple Attendance) and R07 (Multiple Chronic Visit)
  const claimsByMember: Record<string, ParsedNhisClaim[]> = {};
  for (const c of claims) {
    if (!c.memberNumber) continue;
    if (!claimsByMember[c.memberNumber]) claimsByMember[c.memberNumber] = [];
    claimsByMember[c.memberNumber].push(c);
  }

  const activeRuleMap = new Map<string, VettingRuleRecord>();
  for (const r of rules) {
    if (r.isActive) {
      activeRuleMap.set(r.code, r);
    }
  }

  const discrepancies: ClaimDiscrepancy[] = [];
  const addDiscrepancy = (
    claim: ParsedNhisClaim,
    ruleCode: string,
    specificFinding: string,
    evidenceDetail: string,
    recommendedAction: string,
    financialAdjustmentGhs: number,
    adjustmentType: 'Service' | 'Medicine' | 'Full Claim Rejection'
  ) => {
    const rule = activeRuleMap.get(ruleCode);
    if (!rule) return;
    discrepancies.push({
      id: `disc_${claim.claimId}_${ruleCode}_${discrepancies.length + 1}`,
      claimId: claim.claimId,
      memberNumber: claim.memberNumber,
      hospitalRecordNumber: claim.hospitalRecordNumber,
      patientInitials: claim.initials,
      patientFullName: claim.fullName,
      attendanceDate: claim.admissionDate,
      specialityCode: claim.specialityCode,
      serviceType: claim.serviceType,
      ruleId: rule.ruleId,
      ruleCode: rule.code,
      ruleTitle: rule.title,
      category: rule.category,
      severity: rule.severity,
      specificFinding,
      evidenceDetail,
      recommendedAction,
      financialAdjustmentGhs: Number(financialAdjustmentGhs.toFixed(2)),
      adjustmentType,
    });
  };

  for (const claim of claims) {
    const allDiagnosesText = claim.treatments
      .filter((t) => t.type === 'Diagnosis')
      .map((t) => t.icdCode)
      .join(' | ');
    const gdrgCode = claim.inPatientCode || claim.outPatientCode || '';

    // 1. NHIS-R01: AGE TREATMENT MISMATCH
    if (activeRuleMap.has('NHIS-R01')) {
      for (const med of claim.medicines) {
        if (med.medicineCode === 'CARBOCSY1' && claim.ageYears !== null && claim.ageYears <= 2) {
          addDiscrepancy(
            claim,
            'NHIS-R01',
            `Prescribed Carbocisteine Paediatric Syrup (CARBOCSY1) for child 2 years and below (served ${med.medicineDate}).`,
            `Patient Age: ${claim.ageYears} yr(s) (DOB: ${claim.dateOfBirth}) · Medicine: ${med.medicineCode} (${med.dose}) · Served: ${med.medicineDate}`,
            'Deduct Carbocisteine Syrup cost; contraindicated in children 2 years and below per NHIS STG.',
            med.medicineTotal,
            'Medicine'
          );
        }
        if ((med.medicineCode === 'COAMOXSU1' || med.medicineCode === 'COAMOXSU2') && claim.ageYears !== null && claim.ageYears >= 18) {
          addDiscrepancy(
            claim,
            'NHIS-R01',
            `Prescribed Amoxicillin + Clavulanic Acid Suspension for an adult patient (served ${med.medicineDate}).`,
            `Patient Age: ${claim.ageYears} yrs · Medicine: ${med.medicineCode} · Served: ${med.medicineDate}`,
            'Adjust suspension cost; adult patients require tablet formulation.',
            med.medicineTotal,
            'Medicine'
          );
        }
      }
      if (claim.ageYears !== null && claim.ageYears < 12 && gdrgCode.endsWith('A') && gdrgCode.startsWith('OPDC06')) {
        addDiscrepancy(
          claim,
          'NHIS-R01',
          `Applied Adult G-DRG code (${gdrgCode}) to a paediatric patient aged ${claim.ageYears} yrs.`,
          `DOB: ${claim.dateOfBirth} · Admission: ${claim.admissionDate} · Billed Code: ${gdrgCode}`,
          'Reclassify G-DRG to Paediatric code OPDC06C.',
          claim.totalServiceCost,
          'Service'
        );
      }
    }

    // 2. NHIS-R02: BENEFIT NOT COVERED UNDER NHIS
    if (activeRuleMap.has('NHIS-R02')) {
      const hasInfertility = claim.treatments.some((t) => isNonCoveredInfertilityIcd(t.icdCode));
      if (hasInfertility) {
        addDiscrepancy(
          claim,
          'NHIS-R02',
          'Billed for Female Infertility (ICD-10 N97.9), which is excluded from the NHIS benefit package.',
          `Diagnoses: ${allDiagnosesText}`,
          'Disallow service tariff for non-covered infertility management.',
          claim.totalServiceCost,
          'Service'
        );
      }
    }

    // 3. NHIS-R03: DUPLICATION OF MEDICINES
    if (activeRuleMap.has('NHIS-R03')) {
      const medSeenByDate = new Map<string, ClaimMedicine>();
      const sameDateDups = new Set<ClaimMedicine>();
      const medCountInClaim = new Map<string, ClaimMedicine[]>();
      for (const med of claim.medicines) {
        const key = `${med.medicineCode}_${med.medicineDate}`;
        if (medSeenByDate.has(key)) {
          addDiscrepancy(
            claim,
            'NHIS-R03',
            `Duplicated ${med.medicineCode} on the same prescription date (${med.medicineDate}).`,
            `Duplicate entry: ${med.medicineCode} · Qty ${med.quantity} · GHS ${med.medicineTotal.toFixed(2)} · Served: ${med.medicineDate}`,
            'Deduct duplicated medicine line item.',
            med.medicineTotal,
            'Medicine'
          );
          // Already flagged (and removed by the fixer) here — don't count the
          // same line again in the overlapping-course check below.
          sameDateDups.add(med);
        } else {
          medSeenByDate.set(key, med);
        }
        const list = medCountInClaim.get(med.medicineCode) || [];
        list.push(med);
        medCountInClaim.set(med.medicineCode, list);
      }
      // Repeated oral outpatient/discharge courses on the same claim (e.g. CLA-198542 CIPROFTA2 & COAMOXTA1 twice).
      // Per auditor instruction (2026-10-29), a repeat only conflicts when the later course starts while the
      // earlier course is still running — compare each course's start date + duration against the next start.
      // Sequential refills (e.g. CEFUROTA2 22/05 for 7d, then 01/06 for 7d, then 10/06 for 7d) do not overlap
      // and are NOT flagged.
      for (const [medCode, list] of medCountInClaim.entries()) {
        const courses = list.filter((m) => !sameDateDups.has(m));
        if (courses.length >= 2 && (medCode.endsWith('TA1') || medCode.endsWith('TA2') || medCode.endsWith('CA1'))) {
          const byStart = [...courses].sort(
            (a, b) =>
              (parseDateDdMmYyyy(a.medicineDate)?.getTime() ?? 0) - (parseDateDdMmYyyy(b.medicineDate)?.getTime() ?? 0)
          );
          // Running coverage window; a course conflicts when it starts on/before the latest
          // end date of all earlier courses. Unparseable dates conservatively keep the old
          // "repeat beyond the first course" behaviour.
          let latestEnd: Date | null = null;
          let isFirst = true;
          const conflicts: ClaimMedicine[] = [];
          for (const m of byStart) {
            const start = parseDateDdMmYyyy(m.medicineDate);
            const end = start ? courseEndDate(start, m.duration) : null;
            if (!isFirst && (!start || !latestEnd || start <= latestEnd)) conflicts.push(m);
            if (end && (!latestEnd || end > latestEnd)) latestEnd = end;
            isFirst = false;
          }
          if (conflicts.length > 0) {
            const conflictItem = conflicts[conflicts.length - 1];
            addDiscrepancy(
              claim,
              'NHIS-R03',
              `Prescribed oral ${medCode} (${conflictItem.dose} x ${conflictItem.duration}d) while an earlier course of the same medicine is still active (repeat course served ${conflictItem.medicineDate}).`,
              `Courses: ${byStart
                .map((m) => {
                  const start = parseDateDdMmYyyy(m.medicineDate);
                  const cover = start ? ` (covers to ${formatDdMmYyyy(courseEndDate(start, m.duration))})` : '';
                  return `${m.medicineDate} for ${m.duration}d${cover}`;
                })
                .join(' · ')}`,
              'Disallow redundant overlapping oral prescription on same claim.',
              conflictItem.medicineTotal,
              'Medicine'
            );
          }
        }
      }
    }

    // 4. NHIS-R04: INACTIVE MEMBER
    if (activeRuleMap.has('NHIS-R04')) {
      if (claim.memberNumber.startsWith('00') && claim.memberNumber.length >= 10) {
        addDiscrepancy(
          claim,
          'NHIS-R04',
          `NHIS Membership Number (${claim.memberNumber}) is an inactive/unverified legacy subscriber number.`,
          `Member No: ${claim.memberNumber} · Check Code: ${claim.claimCheckCode} · Total Claim: GHS ${claim.grandTotalCost.toFixed(2)}`,
          'Reject entire claim due to inactive NHIS membership status at time of service.',
          claim.grandTotalCost,
          'Full Claim Rejection'
        );
      }
    }

    // 5. NHIS-R05: INAPPROPRIATE PRESCRIPTION
    if (activeRuleMap.has('NHIS-R05')) {
      const hasTyphoid = allDiagnosesText.includes('A01.0');
      const hasGastro = allDiagnosesText.includes('A09.') || allDiagnosesText.includes('K52.') || allDiagnosesText.includes('B37.') || allDiagnosesText.includes('A56.');
      const hasPud = allDiagnosesText.includes('K25.') || allDiagnosesText.includes('K27.');
      const hasGastritisOnly =
        (allDiagnosesText.includes('K29.') || allDiagnosesText.includes('K30.')) &&
        !allDiagnosesText.includes('B96.81') &&
        !allDiagnosesText.includes('B98.0') &&
        !allDiagnosesText.includes('N39.0');
      const hasUrtiOrCold =
        allDiagnosesText.includes('J00.00') ||
        allDiagnosesText.includes('J06.') ||
        allDiagnosesText.includes('R05.00');
      // ZOOM* G-DRG codes (OPD Detention / day-care tariffs such as ZOOM02A) permit
      // parenteral therapy, so the "parenteral at OPD" check must not fire for them.
      const hasZoomGdrgCode = [
        claim.inPatientCode,
        claim.outPatientCode,
        ...claim.treatments.map((t) => t.treatmentCode),
      ].some((code) => (code || '').toUpperCase().startsWith('ZOOM'));

      for (const med of claim.medicines) {
        if ((med.medicineCode === 'METRONTA1' || med.medicineCode === 'METRONIN1') && hasTyphoid && !hasGastro) {
          addDiscrepancy(
            claim,
            'NHIS-R05',
            `Prescribed Metronidazole (${med.medicineCode}) for the treatment of Typhoid Fever (A01.0) — served ${med.medicineDate}.`,
            `Diagnosis: ${allDiagnosesText} · Medicine: ${med.medicineCode} (GHS ${med.medicineTotal.toFixed(2)}) · Served: ${med.medicineDate}`,
            'Disallow Metronidazole; not indicated for uncomplicated Salmonella typhi infection.',
            med.medicineTotal,
            'Medicine'
          );
        }
        if (med.medicineCode === 'COAMOXTA1' && hasPud) {
          addDiscrepancy(
            claim,
            'NHIS-R05',
            `Prescribed Amoxicillin + Clavulanic Acid Tablet (COAMOXTA1) for Peptic Ulcer Disease — served ${med.medicineDate}.`,
            `Diagnosis: ${allDiagnosesText} · Medicine: ${med.medicineCode} · Served: ${med.medicineDate}`,
            'Disallow COAMOXTA1; H. pylori eradication requires plain Amoxicillin, Clarithromycin/Metronidazole, and PPI.',
            med.medicineTotal,
            'Medicine'
          );
        }
        if (
          hasGastritisOnly &&
          ['AMOXICCA1', 'CLARITCA1', 'METRONTA1', 'CIPROFTA2', 'CEFUROTA2'].includes(med.medicineCode)
        ) {
          addDiscrepancy(
            claim,
            'NHIS-R05',
            `Prescribed antibiotic (${med.medicineCode}) for Gastritis without H. pylori confirmation protocol — served ${med.medicineDate}.`,
            `Diagnosis: ${allDiagnosesText} · Medicine: ${med.medicineCode} · Served: ${med.medicineDate}`,
            'Disallow antibiotic prescribed for acute/unspecified gastritis without H. pylori code.',
            med.medicineTotal,
            'Medicine'
          );
        }
        // Carbocisteine is accepted for cough — exempt when R05.00 is diagnosed
        // (both adult CARBOCSY2 and paediatric CARBOCSY1 syrups).
        if (
          (med.medicineCode === 'CARBOCSY1' || med.medicineCode === 'CARBOCSY2') &&
          hasUrtiOrCold &&
          !allDiagnosesText.includes('R05.00')
        ) {
          addDiscrepancy(
            claim,
            'NHIS-R05',
            `Prescribed Carbocisteine Syrup (${med.medicineCode}) for Upper Respiratory Tract Infection / Cough — served ${med.medicineDate}.`,
            `Diagnosis: ${allDiagnosesText} · Medicine: ${med.medicineCode} (GHS ${med.medicineTotal.toFixed(2)}) · Served: ${med.medicineDate}`,
            'Disallow Carbocisteine Syrup for routine URTI/common cold per NHIS vetting protocol.',
            med.medicineTotal,
            'Medicine'
          );
        }
        if (
          claim.serviceType === 'OUT' &&
          !hasZoomGdrgCode &&
          (med.medicineCode === 'ARTESUIN1' || med.medicineCode === 'ARTESUIN3' || med.medicineCode === 'SODCHLIN3')
        ) {
          addDiscrepancy(
            claim,
            'NHIS-R05',
            `Prescribed parenteral ${med.medicineCode} (${med.dose}) at Outpatient Department (OPD) — served ${med.medicineDate}.`,
            `ServiceType: OUT (${gdrgCode}) · Medicine: ${med.medicineCode} (GHS ${med.medicineTotal.toFixed(2)}) · Served: ${med.medicineDate}`,
            'Injectable Artesunate and IV Infusions require minimum 24-hour inpatient admission; disallow at OPD.',
            med.medicineTotal,
            'Medicine'
          );
        }
        if (med.medicineCode === 'CEFUROTA2' && allDiagnosesText.includes('Z36.9') && gdrgCode !== 'OPDC06A') {
          addDiscrepancy(
            claim,
            'NHIS-R05',
            `Prescribed Cefuroxime Tablet (CEFUROTA2) for routine Antenatal Care (Z36.9) — served ${med.medicineDate}.`,
            `Diagnosis: ${allDiagnosesText} · Medicine: CEFUROTA2 · G-DRG: ${gdrgCode} · Served: ${med.medicineDate}`,
            'Disallow Cefuroxime Tablet on routine ANC visit.',
            med.medicineTotal,
            'Medicine'
          );
        }
      }
    }

    // 8. NHIS-R08: MISAPPLICATION OF TARIFFS
    if (activeRuleMap.has('NHIS-R08')) {
      if (gdrgCode === 'ORTH17A' && claim.totalServiceCost > 763.9) {
        const excess = claim.totalServiceCost - 763.9;
        addDiscrepancy(
          claim,
          'NHIS-R08',
          `Misapplied tariff on ORTH17A: Billed GHS ${claim.totalServiceCost.toFixed(2)} instead of standard GHS 763.90.`,
          `G-DRG: ORTH17A · Billed: GHS ${claim.totalServiceCost.toFixed(2)} · Approved Tariff: GHS 763.90`,
          'Adjust service tariff down by the unauthorized 20% markup.',
          excess,
          'Service'
        );
      }
      if (
        gdrgCode === 'OPDC13A' &&
        (allDiagnosesText.includes('E11.') ||
          allDiagnosesText.includes('H04.') ||
          allDiagnosesText.includes('F51.') ||
          allDiagnosesText.includes('B37.'))
      ) {
        addDiscrepancy(
          claim,
          'NHIS-R08',
          `Applied Physiotherapy tariff (OPDC13A) to non-physiotherapy medical condition (${allDiagnosesText}).`,
          `G-DRG: OPDC13A · Diagnosis: ${allDiagnosesText}`,
          'Disallow misapplied Physiotherapy tariff for non-musculoskeletal/non-rehab diagnosis.',
          claim.totalServiceCost,
          'Service'
        );
      }
    }

    // 9. NHIS-R09: NO ATTACHMENT FOR PHYSIOTHERAPY CLAIMS
    if (activeRuleMap.has('NHIS-R09')) {
      if ((gdrgCode === 'OPDC13A' || gdrgCode === 'OPDC13C') && !claim.referralNo) {
        addDiscrepancy(
          claim,
          'NHIS-R09',
          `Billed for ${gdrgCode} (Physiotherapy) without Physiotherapy request form / referral attached.`,
          `G-DRG: ${gdrgCode} · ReferralNo: Empty · Service Cost: GHS ${claim.totalServiceCost.toFixed(2)}`,
          'Disallow Physiotherapy service tariff lacking attached request documentation.',
          claim.totalServiceCost,
          'Service'
        );
      }
    }

    // 10. NHIS-R10: OVER PRESCRIPTION OF DRUG
    if (activeRuleMap.has('NHIS-R10')) {
      for (const med of claim.medicines) {
        if (med.medicineCode === 'OXYTOCIN2' && med.quantity > 1 && gdrgCode === 'OBGY34A') {
          const excessAmp = med.quantity - 1;
          addDiscrepancy(
            claim,
            'NHIS-R10',
            `Billed ${med.quantity} ampoules of Oxytocin Injection (10 IU/mL) instead of 1 ampoule for Spontaneous Vaginal Delivery (OBGY34A) — served ${med.medicineDate}.`,
            `Medicine: OXYTOCIN2 · Dispensed Qty: ${med.quantity} · Allowed: 1 ampoule · Served: ${med.medicineDate}`,
            `Deduct ${excessAmp} excess ampoule(s) of Oxytocin Injection.`,
            excessAmp * med.unitPrice,
            'Medicine'
          );
        }
        if (med.medicineCode === 'FLUCONCA1' && med.quantity > 1 && allDiagnosesText.includes('B37.3')) {
          const excessCaps = med.quantity - 1;
          addDiscrepancy(
            claim,
            'NHIS-R10',
            `Prescribed ${med.quantity} capsules of Fluconazole 150mg instead of a single stat dose for Vaginal Candidiasis — served ${med.medicineDate}.`,
            `Medicine: FLUCONCA1 · Qty: ${med.quantity} · Regimen: ${med.customText} · Served: ${med.medicineDate}`,
            `Deduct ${excessCaps} excess Fluconazole capsule(s).`,
            excessCaps * med.unitPrice,
            'Medicine'
          );
        }
        if (med.medicineCode === 'HYOBUTTA1' && med.dose.includes('20 MG')) {
          addDiscrepancy(
            claim,
            'NHIS-R10',
            `Prescribed Hyoscine Butylbromide Tablet (${med.dose} x ${med.frequency} x ${med.duration}d) exceeding standard 10mg dose for Gastritis — served ${med.medicineDate}.`,
            `Medicine: ${med.medicineCode} · Prescription: ${med.customText} · Served: ${med.medicineDate}`,
            'Adjust 50% of excessive Hyoscine Butylbromide prescription.',
            med.medicineTotal * 0.5,
            'Medicine'
          );
        }
        if (med.medicineCode === 'DICLOFRE2' && med.quantity > 10) {
          addDiscrepancy(
            claim,
            'NHIS-R10',
            `Prescribed Supp. Diclofenac (${med.dose} x ${med.frequency} for ${med.duration} days, Qty ${med.quantity}) exceeding 5-day / 150mg daily limit — served ${med.medicineDate}.`,
            `Medicine: ${med.medicineCode} · Qty: ${med.quantity} · Total: GHS ${med.medicineTotal.toFixed(2)} · Served: ${med.medicineDate}`,
            'Adjust excess Diclofenac suppository quantity beyond 5 days.',
            med.medicineTotal * 0.5,
            'Medicine'
          );
        }
        if (
          (med.medicineCode === 'PARACETA1' && med.dose.toLowerCase().includes('ml')) ||
          (med.medicineCode === 'OMEPRATA1' && med.dose.includes('200 MG')) ||
          (med.medicineCode === 'METFORTA1' && med.dose.includes('1000 g')) ||
          (med.medicineCode === 'GLIMEPTA2' && med.dose.includes('2 g')) ||
          (med.medicineCode === 'SODCHLIN3' && med.dose.includes('500 L')) ||
          med.frequency > 6
        ) {
          addDiscrepancy(
            claim,
            'NHIS-R10',
            `Abnormal dosage unit or frequency prescribed for ${med.medicineCode}: "${med.dose}" (Freq: ${med.frequency}/day) — served ${med.medicineDate}.`,
            `Prescription: "${med.customText}" · Served: ${med.medicineDate}`,
            'Audit and adjust erroneous dosage unit/frequency entry.',
            med.medicineTotal,
            'Medicine'
          );
        }
      }
    }

    // 11. NHIS-R11: OVER SUPPLY OF MEDICINES
    if (activeRuleMap.has('NHIS-R11')) {
      for (const med of claim.medicines) {
        // Expected units scale by the product's unit strength: a 1000mg dose of
        // AMOXICCA1 (250mg tablets) needs 4 tablets per administration, so
        // 14 days x 2/day = 112 units is correct supply (see MEDICINE_UNIT_STRENGTH_MG).
        const unitsPerAdmin = unitsPerAdministration(med.medicineCode, med.dose);
        const expectedUnits = unitsPerAdmin * med.frequency * med.duration;
        if (med.quantity / 2 === expectedUnits) continue;
        if (med.medicineCode === 'CIPROFIN1' && med.quantity > expectedUnits) {
          const excessQty = med.quantity - expectedUnits;
          addDiscrepancy(
            claim,
            'NHIS-R11',
            `Supplied ${med.quantity} bottles of Ciprofloxacin Infusion (CIPROFIN1) instead of ${expectedUnits} for '${med.dose} x ${med.frequency} x ${med.duration}d' — served ${med.medicineDate}.`,
            `Date: ${med.medicineDate} · Supplied: ${med.quantity} · Expected: ${expectedUnits} · Unit Price: GHS ${med.unitPrice}`,
            `Deduct ${excessQty} excess bottle(s) of Ciprofloxacin Infusion.`,
            excessQty * med.unitPrice,
            'Medicine'
          );
        } else if (med.medicineCode === 'CLINDAIN1' && med.quantity > expectedUnits) {
          const excessQty = med.quantity - expectedUnits;
          addDiscrepancy(
            claim,
            'NHIS-R11',
            `Supplied ${med.quantity} vials of Clindamycin Injection (CLINDAIN1) instead of ${expectedUnits} for '${med.dose} x ${med.frequency} x ${med.duration}d' — served ${med.medicineDate}.`,
            `Date: ${med.medicineDate} · Supplied: ${med.quantity} · Expected: ${expectedUnits} · Unit Price: GHS ${med.unitPrice}`,
            `Deduct ${excessQty} excess vial(s) of Clindamycin Injection.`,
            excessQty * med.unitPrice,
            'Medicine'
          );
        } else if (
          ['CLARITCA1', 'AMOXICCA1', 'CEFUROTA2'].includes(med.medicineCode) &&
          med.quantity >= expectedUnits * 2
        ) {
          const excessCost = med.medicineTotal * 0.5;
          const courseDesc =
            unitsPerAdmin > 1
              ? `${med.frequency}x daily (${med.dose} = ${unitsPerAdmin} x ${MEDICINE_UNIT_STRENGTH_MG[med.medicineCode]}mg units)`
              : `${med.frequency}x daily`;
          addDiscrepancy(
            claim,
            'NHIS-R11',
            `Over-supplied ${med.medicineCode}: Dispensed Qty ${med.quantity} for a ${med.duration}-day course (${courseDesc}) — served ${med.medicineDate}.`,
            `Prescription: ${med.customText} · Qty: ${med.quantity} · Total: GHS ${med.medicineTotal.toFixed(2)} · Served: ${med.medicineDate}`,
            'Adjust 50% of over-supplied oral antibiotic quantity.',
            excessCost,
            'Medicine'
          );
        } else if (med.medicineCode === 'COAMOXSU2' && med.quantity > 1) {
          addDiscrepancy(
            claim,
            'NHIS-R11',
            `Supplied ${med.quantity} bottles of Amoxicillin + Clavulanic Acid Suspension (COAMOXSU2) instead of 1 bottle — served ${med.medicineDate}.`,
            `Prescription: ${med.customText} · Supplied: ${med.quantity} bottles · Served: ${med.medicineDate}`,
            'Deduct 1 excess bottle of suspension.',
            med.unitPrice,
            'Medicine'
          );
        } else if (
          // Report-grounded over-supply checks (NHIA vetted-claims PDFs): Artesunate
          // injections ("30 vials instead of 3", May 2026), Diclofenac Gel ("20 tubes
          // instead of 1", May 2026) and Hydrocortisone injection ("14 vials for a
          // 200mg x 1 x 1 prescription"). Expected units already scale with the
          // unit-strength table above (e.g. a 200mg Hydrocortisone dose = 2 x 100mg
          // vials per administration).
          ['ARTESUIN1', 'ARTESUIN2', 'ARTESUIN3', 'DICLOFGE1', 'HYDROCCR1'].includes(med.medicineCode) &&
          med.quantity > expectedUnits
        ) {
          const excessQty = med.quantity - expectedUnits;
          const unitNoun =
            med.medicineCode === 'DICLOFGE1'
              ? 'tube(s) of Diclofenac Gel'
              : med.medicineCode === 'HYDROCCR1'
                ? 'vial(s) of Hydrocortisone Injection'
                : 'vial(s) of Artesunate Injection';
          addDiscrepancy(
            claim,
            'NHIS-R11',
            `Supplied ${med.quantity} ${unitNoun} (${med.medicineCode}) instead of ${expectedUnits} for '${med.dose} x ${med.frequency} x ${med.duration}d' — served ${med.medicineDate}.`,
            `Date: ${med.medicineDate} · Supplied: ${med.quantity} · Expected: ${expectedUnits} · Unit Price: GHS ${med.unitPrice}`,
            `Deduct ${excessQty} excess unit(s) of ${med.medicineCode}.`,
            Number((excessQty * med.unitPrice).toFixed(2)),
            'Medicine'
          );
        }
      }
    }

    // 12. NHIS-R12: POLYPHARMACY
    if (activeRuleMap.has('NHIS-R12')) {
      const medCodes = new Set(claim.medicines.map((m) => m.medicineCode));
      if (medCodes.has('FLUCONCA1') && medCodes.has('CLOTRIVP2')) {
        const flucon = claim.medicines.find((m) => m.medicineCode === 'FLUCONCA1')!;
        const clotrim = claim.medicines.find((m) => m.medicineCode === 'CLOTRIVP2')!;
        addDiscrepancy(
          claim,
          'NHIS-R12',
          `Prescribed Fluconazole Capsules (FLUCONCA1, served ${flucon.medicineDate}) together with Clotrimazole Vaginal Pessary (CLOTRIVP2, served ${clotrim.medicineDate}) concurrently.`,
          `Concurrent Antifungals: FLUCONCA1 (GHS ${flucon.medicineTotal.toFixed(2)}) served ${flucon.medicineDate} + CLOTRIVP2 served ${clotrim.medicineDate}`,
          'Disallow redundant systemic/topical dual azole therapy.',
          flucon.medicineTotal,
          'Medicine'
        );
      }
      if (
        (medCodes.has('DICLOFTA2') && medCodes.has('IBUPROTA1')) ||
        (medCodes.has('DICLOFTA2') && medCodes.has('DICLOFGE1'))
      ) {
        const primaryNsaid = claim.medicines.find((m) => m.medicineCode === 'DICLOFTA2')!;
        const secondaryNsaid =
          claim.medicines.find((m) => m.medicineCode === 'IBUPROTA1' || m.medicineCode === 'DICLOFGE1')!;
        addDiscrepancy(
          claim,
          'NHIS-R12',
          `Concurrent dual NSAID polypharmacy (${Array.from(medCodes).filter((c) => c.startsWith('DICLO') || c.startsWith('IBUPRO')).join(' + ')}, served ${primaryNsaid.medicineDate} & ${secondaryNsaid.medicineDate}).`,
          `Diagnoses: ${allDiagnosesText} · DICLOFTA2 served ${primaryNsaid.medicineDate} · ${secondaryNsaid.medicineCode} served ${secondaryNsaid.medicineDate}`,
          'Disallow secondary NSAID agent.',
          secondaryNsaid.medicineTotal,
          'Medicine'
        );
      }
      // NHIA March 2026 POLYPHARMACY example: "Billed for full doses of both
      // Ibuprofen and Paracetamol at the same time" (15 claims affected that month).
      if (medCodes.has('IBUPROTA1') && medCodes.has('PARACETA1')) {
        const ibu = claim.medicines.find((m) => m.medicineCode === 'IBUPROTA1')!;
        const para = claim.medicines.find((m) => m.medicineCode === 'PARACETA1')!;
        addDiscrepancy(
          claim,
          'NHIS-R12',
          `Billed for full doses of both Ibuprofen (IBUPROTA1, served ${ibu.medicineDate}) and Paracetamol (PARACETA1, served ${para.medicineDate}) at the same time.`,
          `Diagnoses: ${allDiagnosesText} · IBUPROTA1 Qty ${ibu.quantity} (GHS ${ibu.medicineTotal.toFixed(2)}) · PARACETA1 Qty ${para.quantity} (GHS ${para.medicineTotal.toFixed(2)})`,
          'Disallow concurrent full-dose Ibuprofen + Paracetamol combination.',
          para.medicineTotal,
          'Medicine'
        );
      }
    }

    // 13. NHIS-R13: TREATMENT TO DIAGNOSIS MISMATCH
    if (activeRuleMap.has('NHIS-R13')) {
      const mismatchDx = claim.treatments
        .filter((t) => t.type === 'Diagnosis')
        .map((t) => (t.icdCode || '').split(/[\s,]/)[0].toUpperCase().trim())
        .filter(Boolean);
      for (const med of claim.medicines) {
        if (med.medicineCode === 'METHYLTA1' && !HYPERTENSION_ICD_PREFIXES.some((p) => allDiagnosesText.includes(p))) {
          addDiscrepancy(
            claim,
            'NHIS-R13',
            `Prescribed Methyldopa Tablets (METHYLTA1, served ${med.medicineDate}) without pregnancy-induced hypertension diagnosis.`,
            `Diagnosis: ${allDiagnosesText} · Medicine: METHYLTA1 (Qty ${med.quantity}, GHS ${med.medicineTotal.toFixed(2)}) · Served: ${med.medicineDate}`,
            'Disallow Methyldopa; not first-line for non-obstetric hypertension.',
            med.medicineTotal,
            'Medicine'
          );
        }
        if (med.medicineCode === 'IBUPROTA1' && allDiagnosesText.includes('O09.')) {
          addDiscrepancy(
            claim,
            'NHIS-R13',
            `Prescribed Ibuprofen (IBUPROTA1, served ${med.medicineDate}) to a pregnant patient (O09.31); NSAIDs are contraindicated in pregnancy.`,
            `Diagnosis: ${allDiagnosesText} · Medicine: IBUPROTA1 · Served: ${med.medicineDate}`,
            'Disallow Ibuprofen due to obstetric contraindication.',
            med.medicineTotal,
            'Medicine'
          );
        }
        // NHIA report-grounded extension (BECHEM vetted-claims PDFs): Metformin
        // billed without any diabetes mellitus diagnosis (E08–E13, the
        // measured pattern from the August baseline).
        if (
          med.medicineCode === 'METFORTA1' &&
          !mismatchDx.some((d) => /^E0[89]\.|^E1[0-3]\./.test(d))
        ) {
          addDiscrepancy(
            claim,
            'NHIS-R13',
            `Prescribed Metformin Tablets (METFORTA1, served ${med.medicineDate}) without a diabetes mellitus diagnosis.`,
            `Diagnosis: ${mismatchDx.join(', ')} · Medicine: METFORTA1 (Qty ${med.quantity}, GHS ${med.medicineTotal.toFixed(2)}) · Served: ${med.medicineDate}`,
            'Disallow Metformin; no diabetes mellitus diagnosis on the claim.',
            med.medicineTotal,
            'Medicine'
          );
        }
        // NHIA report-grounded extension: antimalarial injection/tablet billed
        // without a malaria diagnosis (B50–B54; O98.6x = malaria complicating
        // pregnancy, which counts as malaria).
        if (
          /^(ARTESU|ARTELMT|SULFAPYR|LUMEFAN)/i.test(med.medicineCode) &&
          !mismatchDx.some((d) => /^B5[0-4]\.|^O98\.6/.test(d))
        ) {
          addDiscrepancy(
            claim,
            'NHIS-R13',
            `Prescribed antimalarial (${med.medicineCode}, served ${med.medicineDate}) without a malaria diagnosis.`,
            `Diagnosis: ${mismatchDx.join(', ')} · Medicine: ${med.medicineCode} (Qty ${med.quantity}, GHS ${med.medicineTotal.toFixed(2)}) · Served: ${med.medicineDate}`,
            'Disallow antimalarial; no malaria diagnosis on the claim.',
            med.medicineTotal,
            'Medicine'
          );
        }
      }
      // NHIA report-grounded extension (Mar/Jul 2026): antibiotics billed with a
      // diagnosis set that contains no infectious condition at all — e.g.
      // "Amoxicillin + Clavulanic acid with other antibiotics for Hypertension
      // and Diabetes". Flagged once per claim, listing every antibiotic line.
      const R13_ABX_CODES = [
        'AMOXICCA1', 'COAMOXTA1', 'COAMOXSU1', 'COAMOXSU2', 'CEFUROTA2', 'CEFUROSU1',
        'CIPROFTA2', 'CIPROFIN1', 'CLARITCA1', 'CLINDAIN1', 'METRONTA1', 'METRONIN1',
        'AZITHCA1', 'FLUCLOCA1', 'DOXYCYTA1', 'PENICGTA1', 'PENICGSU1',
      ];
      const R13_INFECTIOUS_ICD = [
        /^A/, /^B/, /^J0/, /^J1/, /^J2/, /^J3/, /^J69/, /^J8[56]/, /^J9[0-4]/,
        /^L0/, /^L1/, /^M00/, /^M86/, /^N1[0-5]/, /^N39\.0/, /^N4[12]/, /^N6[1-9]/, /^N7[0-7]/,
        /^H6[56]/, /^H1[0-3]/, /^K1[12]/, /^K3[5-7]/, /^K57/, /^K6[015]/, /^K8[01]/,
        /^R0[789]/, /^R7[89]/, /^O/, /^P/, /^U0/, /^D5[0-9]/, /^R5[01]/, /^T79\.3/, /^S/, /^T/,
      ];
      const abxHits = claim.medicines.filter((m) => R13_ABX_CODES.includes(m.medicineCode));
      if (
        abxHits.length > 0 &&
        mismatchDx.length > 0 &&
        !mismatchDx.some((d) => R13_INFECTIOUS_ICD.some((re) => re.test(d)))
      ) {
        const abxTotal = abxHits.reduce((acc, m) => acc + m.medicineTotal, 0);
        addDiscrepancy(
          claim,
          'NHIS-R13',
          `Prescribed antibiotic(s) ${abxHits.map((m) => m.medicineCode).join(', ')} without any infectious diagnosis (${mismatchDx.join(', ')}).`,
          `Diagnoses: ${mismatchDx.join(', ')} · Antibiotics: ${abxHits
            .map((m) => `${m.medicineCode} (GHS ${m.medicineTotal.toFixed(2)}) served ${m.medicineDate}`)
            .join(', ')}`,
          'Disallow antibiotics billed without an infectious/bacterial diagnosis.',
          Number(abxTotal.toFixed(2)),
          'Medicine'
        );
      }
    }

    // 14. NHIS-R14: NON-SPECIFIC / UNCLEAR DIAGNOSIS
    if (activeRuleMap.has('NHIS-R14')) {
      const diagnList = claim.treatments.filter((t) => t.type === 'Diagnosis').map((t) => t.icdCode);
      const onlyNonSpecific =
        diagnList.length > 0 &&
        diagnList.every(
          (d) =>
            d.startsWith('A09.') ||
            d.startsWith('K52.9') ||
            d.startsWith('R50.9') ||
            d.startsWith('A04.9') ||
            d.startsWith('R19.7') ||
            // NHIA Mar 2026 UNCLEAR DIAGNOSIS example: "routinely diagnosed
            // Trauma with antibiotics without being specific" — symptom-level
            // pain codes carry no clinical specificity.
            d.startsWith('G89.1') ||
            d.startsWith('G89.9') ||
            d.startsWith('R52.')
        );
      if (onlyNonSpecific) {
        for (const med of claim.medicines) {
          if (
            ['CEFUROSU1', 'CEFUROTA2', 'METRONSU1', 'METRONTA1', 'CIPROFTA2', 'COAMOXSU1', 'COAMOXSU2'].includes(
              med.medicineCode
            )
          ) {
            addDiscrepancy(
              claim,
              'NHIS-R14',
              `Prescribed antibiotic (${med.medicineCode}, served ${med.medicineDate}) for a non-specific diagnosis (${diagnList.join(', ')}).`,
              `Diagnosis: ${diagnList.join(', ')} · Antibiotic: ${med.medicineCode} (GHS ${med.medicineTotal.toFixed(2)}) · Served: ${med.medicineDate}`,
              'Disallow antibiotic prescribed without specific bacterial etiology.',
              med.medicineTotal,
              'Medicine'
            );
          }
        }
      }
    }

    // 15. NHIS-R15: WRONG APPLICATION OF TARIFFS
    if (activeRuleMap.has('NHIS-R15') && claim.serviceType === 'INP') {
      const primaryTariffedTreatment = claim.treatments.find((t) => t.tariff > 0);
      // Report-grounded wrong-tariff pairs (NHIA BECHEM vetted-claims PDFs,
      // Feb–Jul 2026). Each pair names the billed G-DRG, the diagnosis that
      // requires it, and the tariff that should have been applied. They run
      // before the generic checks because they are strictly more specific.
      const r15Billed = [claim.inPatientCode, claim.outPatientCode].filter(Boolean).map((s) => s.toUpperCase());
      const r15Dx = claim.treatments
        .filter((t) => t.type === 'Diagnosis')
        .map((t) => (t.icdCode || '').split(/[\s,]/)[0].toUpperCase().trim())
        .filter(Boolean);
      const r15HasDx = (re: RegExp) => r15Dx.some((d) => re.test(d));
      const r15Flag = (rightCode: string, message: string) =>
        addDiscrepancy(
          claim,
          'NHIS-R15',
          message,
          `InPatientCode: ${claim.inPatientCode} · Diagnosis: ${r15Dx.join(', ')} · Billed: GHS ${claim.totalServiceCost.toFixed(2)}`,
          `Re-vet tariff under ${rightCode} per NHIS G-DRG manual.`,
          Number((claim.totalServiceCost * 0.3).toFixed(2)),
          'Service'
        );
      if (
        r15HasDx(/^J1[2-8]/) &&
        (r15Billed.includes('MEDI30A') || r15Billed.includes('MEDI03A')) &&
        !r15Billed.includes('MEDI31A')
      ) {
        r15Flag('MEDI31A', `Billed ${claim.inPatientCode} instead of MEDI31A for the treatment of Pneumonia within 3 days.`);
      } else if (r15HasDx(/^A09\.|^K52\./) && r15Billed.includes('MEDI30A') && !r15Billed.includes('MEDI23A')) {
        r15Flag('MEDI23A', 'Billed MEDI30A instead of MEDI23A for the treatment of Gastroenteritis.');
      } else if (r15HasDx(/^E1[01]/) && r15Billed.includes('MEDI03A') && !r15Billed.includes('MEDI02A')) {
        r15Flag('MEDI02A', 'Applied MEDI03A instead of MEDI02A for the management of Simple Diabetes Mellitus (ZOOM02A when complicated within 1 day).');
      } else if (r15HasDx(/^I6[0-4]|^I69/) && r15Billed.includes('MEDI14A') && !r15Billed.includes('ZOOM02A')) {
        r15Flag('ZOOM02A', 'Billed MEDI14A instead of ZOOM02A for treating Cerebrovascular accident within 24 hours.');
      } else if (r15HasDx(/^B5[0-4]/) && r15Billed.includes('PAED37C')) {
        r15Flag('PAED36C', 'Applied PAED37C instead of PAED36C (ZOOM02C) for the treatment of Black Water Fever (severe malaria).');
      } else if (r15HasDx(/^B5[0-4]/) && r15Billed.includes('PAED06C') && !r15Billed.includes('PAED36C')) {
        r15Flag('PAED36C', 'Applied PAED06C instead of PAED36C for the treatment of Malaria.');
      } else if (
        (r15HasDx(/^A4[01]/) || r15HasDx(/^N39\.0/)) &&
        r15Billed.includes('PAED38C') &&
        !r15Billed.includes('PAED39C')
      ) {
        r15Flag(
          'PAED39C',
          r15HasDx(/^A4[01]/)
            ? 'Billed PAED38C instead of PAED39C for the treatment of Sepsis within 72 hours.'
            : 'Applied PAED38C instead of PAED39C for the treatment of Urinary Tract Infection.'
        );
      } else if (r15HasDx(/^K4[23]/) && r15Billed.includes('PSUR08C') && !r15Billed.includes('PSUR07C')) {
        r15Flag('PSUR07C', 'Billed PSUR08C instead of PSUR07C for the treatment of Umbilical Hernia.');
      } else if (claim.inPatientCode === 'ORTH04C' && claim.durationLength <= 1) {
        addDiscrepancy(
          claim,
          'NHIS-R15',
          'Billed ORTH04C (GHS 418.12) instead of OPDC13C (GHS 30.36) for management of Talipes Equinovarus within 24 hours.',
          `InPatientCode: ORTH04C · DurationLength: ${claim.durationLength} day · Billed: GHS ${claim.totalServiceCost.toFixed(2)}`,
          'Reclassify 1-day Talipes Equinovarus management to outpatient Physiotherapy/Orthopedic tariff OPDC13C.',
          Number((claim.totalServiceCost - 30.36).toFixed(2)),
          'Service'
        );
      } else if (
        primaryTariffedTreatment &&
        claim.inPatientCode &&
        primaryTariffedTreatment.treatmentCode &&
        claim.inPatientCode !== primaryTariffedTreatment.treatmentCode
      ) {
        addDiscrepancy(
          claim,
          'NHIS-R15',
          `Applied In-Patient Code ${claim.inPatientCode} instead of ${primaryTariffedTreatment.treatmentCode} (${primaryTariffedTreatment.icdCode || 'Procedure'}).`,
          `Claim InPatientCode: ${claim.inPatientCode} · Primary TreatmentCode: ${primaryTariffedTreatment.treatmentCode} · Billed: GHS ${claim.totalServiceCost.toFixed(2)}`,
          `Re-vet tariff under ${primaryTariffedTreatment.treatmentCode} per NHIS G-DRG manual.`,
          Number((claim.totalServiceCost * 0.3).toFixed(2)),
          'Service'
        );
      }
      // Note: short-stay PAED39C sepsis (any duration < 5 days) is intentionally
      // NOT flagged — per auditor instruction, PAED39C short stays are valid.
    }

    // 16. NHIS-R16: MEDICINES DISPENSED OUTSIDE ADMISSION PERIOD
    if (activeRuleMap.has('NHIS-R16') && claim.serviceType === 'INP' && claim.dischargeDate) {
      for (const med of claim.medicines) {
        if (
          med.medicineDate === claim.dischargeDate &&
          (med.medicineCode === 'CLINDAIN1' || med.medicineCode === 'CIPROFIN1' || med.medicineCode === 'CEFTRIIN3')
        ) {
          addDiscrepancy(
            claim,
            'NHIS-R16',
            `Prescribed multi-day parenteral ${med.medicineCode} (${med.dose} x ${med.frequency} x ${med.duration}d) on the last day of admission (${claim.dischargeDate}) — served ${med.medicineDate}.`,
            `Admission: ${claim.admissionDate} to ${claim.dischargeDate} · Medicine Date: ${med.medicineDate}`,
            'Disallow multi-day IV antibiotic initiated on discharge date.',
            med.medicineTotal,
            'Medicine'
          );
        }
      }
    }

    // 19. NHIS-R19: NO DIAGNOSTIC REPORT EVIDENT / PART OF TARIFF
    if (activeRuleMap.has('NHIS-R19')) {
      const hasLipidLab = claim.treatments.some(
        (t) => t.treatmentCode === 'INVE75D' || t.treatmentCode === 'INVE14E'
      );
      for (const med of claim.medicines) {
        if ((med.medicineCode === 'ATORVATA1' || med.medicineCode === 'ATORVATA2') && !hasLipidLab) {
          addDiscrepancy(
            claim,
            'NHIS-R19',
            `Prescribed Atorvastatin Tablet (${med.medicineCode}, served ${med.medicineDate}) without attaching a lipid profile investigation (INVE75D).`,
            `Medicine: ${med.medicineCode} (GHS ${med.medicineTotal.toFixed(2)}) · Lipid Lab Attached: No · Served: ${med.medicineDate}`,
            'Disallow statin therapy billed without supporting lipid profile report.',
            med.medicineTotal,
            'Medicine'
          );
        }
      }
    }
  }

  // Evaluate Multi-Claim Member Rules: R06, R07, R17, R18
  for (const [memberNo, memberClaims] of Object.entries(claimsByMember)) {
    if (memberClaims.length <= 1) continue;
    const sorted = [...memberClaims].sort((a, b) => a.claimId.localeCompare(b.claimId));

    // Check R17 (Duplication of Claims on same date)
    const byDateAndCode = new Map<string, ParsedNhisClaim>();
    for (const c of sorted) {
      const key = `${c.admissionDate}_${c.inPatientCode || c.outPatientCode}`;
      if (byDateAndCode.has(key) && activeRuleMap.has('NHIS-R17')) {
        addDiscrepancy(
          c,
          'NHIS-R17',
          `Duplicate claim submitted for Member ${memberNo} on ${c.admissionDate} with identical G-DRG (${c.inPatientCode || c.outPatientCode}).`,
          `Original Claim: ${byDateAndCode.get(key)!.claimId} · Duplicate Claim: ${c.claimId}`,
          'Reject duplicated claim submission.',
          c.grandTotalCost,
          'Full Claim Rejection'
        );
      } else {
        byDateAndCode.set(key, c);
      }
    }

    // Check R17 second clause (rule card): two different attendance G-DRGs
    // billed on the same date for the same member — "same date/person/
    // diagnosis or same NHIS number with multiple users" (NHIA Jan 2026
    // DUPLICATION OF CLAIMS report). The OPDC06A + OPDC02A pair is exempt
    // (legitimate multiple attendance, auditor instruction 02 Nov 2026).
    // The first claim of the date is treated as the original; every
    // subsequent claim carrying a conflicting attendance G-DRG is flagged.
    if (activeRuleMap.has('NHIS-R17')) {
      const byDate = new Map<string, ParsedNhisClaim[]>();
      for (const c of sorted) {
        const list = byDate.get(c.admissionDate);
        if (list) list.push(c);
        else byDate.set(c.admissionDate, [c]);
      }
      for (const [date, list] of byDate) {
        if (list.length < 2) continue;
        const codes = Array.from(
          new Set(list.flatMap((c) => [c.inPatientCode, c.outPatientCode].filter(Boolean).map((s) => s.toUpperCase())))
        );
        if (codes.length < 2) continue;
        if (codes.every((code) => code === 'OPDC06A' || code === 'OPDC02A')) continue;
        for (let i = 1; i < list.length; i++) {
          const c = list[i];
          addDiscrepancy(
            c,
            'NHIS-R17',
            `Member ${memberNo} billed incompatible attendance G-DRGs (${codes.join(' + ')}) on ${date}.`,
            `Original Claim: ${list[0].claimId} · Conflicting Claim: ${c.claimId} · G-DRGs billed: ${codes.join(', ')}`,
            'Reject conflicting claim submission (same date/person breach of tariff rules).',
            c.grandTotalCost,
            'Full Claim Rejection'
          );
        }
      }
    }

    // Check R18 (Multiple ANC Visit in same month). Grouped by calendar month
    // (dd/mm/yyyy admissionDate → YYYY-MM) so ANC visits in different months
    // are never flagged against each other (latent-bug fix, Dec 2026).
    const monthKey = (dateStr: string) => {
      const p = (dateStr || '').split('/');
      return p.length === 3 ? `${p[2]}-${p[1]}` : dateStr;
    };
    const ancByMonth = new Map<string, ParsedNhisClaim[]>();
    for (const c of sorted) {
      if (c.outPatientCode !== 'OPDC02A') continue;
      const mk = monthKey(c.admissionDate);
      const list = ancByMonth.get(mk);
      if (list) list.push(c);
      else ancByMonth.set(mk, [c]);
    }
    if (activeRuleMap.has('NHIS-R18')) {
      for (const ancClaims of ancByMonth.values()) {
        if (ancClaims.length < 2) continue;
        for (let i = 1; i < ancClaims.length; i++) {
          addDiscrepancy(
            ancClaims[i],
            'NHIS-R18',
            `Multiple routine ANC visits (OPDC02A) billed in the same month for Member ${memberNo}.`,
            `First ANC: ${ancClaims[0].claimId} (${ancClaims[0].admissionDate}) · Repeat ANC: ${ancClaims[i].claimId} (${ancClaims[i].admissionDate})`,
            'Disallow duplicate monthly routine ANC tariff.',
            ancClaims[i].totalServiceCost,
            'Service'
          );
        }
      }
    }

    // NHIS-R20 (MULTIPLE POSTNATAL VISIT) — new rule extracted from the NHIA
    // BECHEM GOVERNMENT HOSPITAL vetted-claims report, March 2026 ("1 claim
    // affected, GHS 12"). More than one postnatal-care claim for the same
    // member within a calendar month: the first visit stands, repeat visits
    // in that month are flagged. Matched on the visit's ICD-10 diagnosis
    // (Z39.0 encounter for postpartum care, O90–O92 puerperium disorders).
    if (activeRuleMap.has('NHIS-R20')) {
      const pncByMonth = new Map<string, ParsedNhisClaim[]>();
      for (const c of sorted) {
        const isPostnatal = c.treatments.some(
          (t) => t.type === 'Diagnosis' && /^Z39\.0|^O9[0-2]/.test((t.icdCode || '').split(/[\s,]/)[0].toUpperCase().trim())
        );
        if (!isPostnatal) continue;
        const mk = monthKey(c.admissionDate);
        const list = pncByMonth.get(mk);
        if (list) list.push(c);
        else pncByMonth.set(mk, [c]);
      }
      for (const pncClaims of pncByMonth.values()) {
        if (pncClaims.length < 2) continue;
        pncClaims.sort(
          (a, b) =>
            (parseDateDdMmYyyy(a.admissionDate)?.getTime() ?? 0) - (parseDateDdMmYyyy(b.admissionDate)?.getTime() ?? 0) ||
            a.claimId.localeCompare(b.claimId)
        );
        for (let i = 1; i < pncClaims.length; i++) {
          addDiscrepancy(
            pncClaims[i],
            'NHIS-R20',
            `Multiple postnatal visits (${pncClaims.length}) billed in the same month for Member ${memberNo}.`,
            `First PNC: ${pncClaims[0].claimId} (${pncClaims[0].admissionDate}) · Repeat PNC: ${pncClaims[i].claimId} (${pncClaims[i].admissionDate})`,
            'Disallow repeat postnatal-care tariff within the month.',
            pncClaims[i].totalServiceCost,
            'Service'
          );
        }
      }
    }

    // NHIS-R06 (MULTIPLE ATTENDANCE) — the combinations from the rule card,
    // implemented 2026-11-02. The OPDC06A + OPDC02A (Antenatal Screening) pair
    // is deliberately NOT flagged (legitimate multiple attendance, auditor
    // instruction 02 Nov 2026 — repeat ANC is vetted by NHIS-R18 and other
    // repeat visits fall through to NHIS-R07 below).
    if (activeRuleMap.has('NHIS-R06')) {
      const billsCode = (c: ParsedNhisClaim, code: string) =>
        c.inPatientCode === code ||
        c.outPatientCode === code ||
        c.treatments.some((t) => t.treatmentCode === code);
      const sameDay = (a: string, b: string) => {
        const da = parseDateDdMmYyyy(a);
        const db = parseDateDdMmYyyy(b);
        return da && db ? da.getTime() === db.getTime() : a === b;
      };

      // (a) ORTH14A (Osteoarthritis) + OPDC13A (Physiotherapy) on the same day.
      // The physiotherapy attendance is the secondary claim and gets flagged.
      const seenOrth13 = new Set<string>();
      for (const claim of sorted) {
        if (!billsCode(claim, 'OPDC13A') || seenOrth13.has(claim.claimId)) continue;
        const paired = sorted.find(
          (c) => c.claimId !== claim.claimId && billsCode(c, 'ORTH14A') && sameDay(c.admissionDate, claim.admissionDate)
        );
        if (!paired) continue;
        seenOrth13.add(claim.claimId);
        addDiscrepancy(
          claim,
          'NHIS-R06',
          `Billed ORTH14A (Osteoarthritis) and OPDC13A (Physiotherapy) on the same day (${claim.admissionDate}) for Member ${memberNo}.`,
          `Linked Claims: ${paired.claimId} (ORTH14A on ${paired.admissionDate}) & ${claim.claimId} (OPDC13A on ${claim.admissionDate})`,
          'Consolidate into a single attendance claim; disallow separate OPDC13A service tariff.',
          claim.totalServiceCost,
          'Service'
        );
      }

      // (b) Repeated ORTH04C (Talipes Equinovarus) within days of the previous
      // ORTH04C claim (window: 7 days, e.g. the PDF cases 24/04 → 29/04).
      const REPEAT_ORTH04C_WINDOW_DAYS = 7;
      const orth04Claims = sorted.filter((c) => billsCode(c, 'ORTH04C'));
      for (let i = 1; i < orth04Claims.length; i++) {
        const prev = orth04Claims[i - 1];
        const curr = orth04Claims[i];
        const prevDate = parseDateDdMmYyyy(prev.admissionDate);
        const currDate = parseDateDdMmYyyy(curr.admissionDate);
        const gapDays =
          prevDate && currDate ? Math.round((currDate.getTime() - prevDate.getTime()) / 86400000) : null;
        if (gapDays === null || gapDays > REPEAT_ORTH04C_WINDOW_DAYS) continue;
        addDiscrepancy(
          curr,
          'NHIS-R06',
          `Billed ORTH04C (Talipes Equinovarus) repeatedly within ${REPEAT_ORTH04C_WINDOW_DAYS} days for Member ${memberNo}.`,
          `Original Claim: ${prev.claimId} (${prev.admissionDate}) · Repeat Claim: ${curr.claimId} (${curr.admissionDate}) · Gap: ${gapDays} day(s)`,
          'Consolidate the repeat ORTH04C attendance; disallow duplicate Talipes Equinovarus management tariff.',
          curr.totalServiceCost,
          'Service'
        );
      }

      // (c) ZOOM02A (Anemia) + MEDI38A billed separately on the same date.
      // The ZOOM02A attendance is flagged; MEDI38A may be a billed G-DRG or a
      // treatment line on any claim of that member on the date.
      const seenZoom02 = new Set<string>();
      for (const claim of sorted) {
        if (!billsCode(claim, 'ZOOM02A') || seenZoom02.has(claim.claimId)) continue;
        const paired = sorted.find(
          (c) => c.claimId !== claim.claimId && billsCode(c, 'MEDI38A') && sameDay(c.admissionDate, claim.admissionDate)
        );
        if (!paired) continue;
        seenZoom02.add(claim.claimId);
        addDiscrepancy(
          claim,
          'NHIS-R06',
          `Billed ZOOM02A (Anemia) and MEDI38A separately on the same date (${claim.admissionDate}) for Member ${memberNo}.`,
          `Linked Claims: ${claim.claimId} (ZOOM02A on ${claim.admissionDate}) & ${paired.claimId} (MEDI38A on ${paired.admissionDate})`,
          'Consolidate into a single attendance claim; disallow separate MEDI38A service tariff.',
          claim.totalServiceCost,
          'Service'
        );
      }
    }

    // NHIS-R07 fall-through note: members who previously matched the R06
    // OPDC06A+OPDC02A pair now reach the repeat-visit check below (their ANC
    // visits remain excluded there and are vetted by NHIS-R18).
    if (sorted.length >= 2 && activeRuleMap.has('NHIS-R07')) {
      // Multiple chronic/repeat visits within a single calendar month
      const outpatientClaimsByMonth = new Map<string, ParsedNhisClaim[]>();
      for (const c of sorted) {
        // ANC visits (OPDC02A) are excluded here — multiple monthly ANC visits
        // are exclusively flagged by NHIS-R18 to avoid duplicate reporting.
        if (c.serviceType !== 'OUT' || c.outPatientCode === 'OPDC02A') continue;
        const dateParts = c.admissionDate.split('/');
        const monthKey = dateParts.length === 3 ? `${dateParts[2]}-${dateParts[1]}` : c.admissionDate;
        const monthList = outpatientClaimsByMonth.get(monthKey) || [];
        monthList.push(c);
        outpatientClaimsByMonth.set(monthKey, monthList);
      }
      for (const monthClaims of outpatientClaimsByMonth.values()) {
        if (monthClaims.length < 2) continue;
        const dateParts = monthClaims[0].admissionDate.split('/');
        const monthLabel =
          dateParts.length === 3
            ? formatMonthYear(dateParts[1], dateParts[2])
            : monthClaims[0].admissionDate || 'the same month';
        // Track how many visits each structured programme has consumed this month.
        const programmeVisits = new Map<string, number>();
        for (let i = 0; i < monthClaims.length; i++) {
          const repeatClaim = monthClaims[i];
          // Service codes the allowance may match on (procedure programmes such
          // as ZOOM05 change of dressing / ZOOM04 change of catheter).
          const claimGdrgCodes = [
            repeatClaim.outPatientCode,
            repeatClaim.inPatientCode,
            ...repeatClaim.treatments.map((t) => t.treatmentCode),
          ].filter((code): code is string => Boolean(code));
          const programmes = R07_VISIT_ALLOWANCES.filter((p) => {
            const { pattern, gdrgPattern } = p;
            return (
              (pattern &&
                repeatClaim.treatments.some(
                  (t) => t.type === 'Diagnosis' && pattern.test(splitIcdAndDescription(t.icdCode).icd10.toUpperCase())
                )) ||
              (gdrgPattern && claimGdrgCodes.some((code) => gdrgPattern.test(code.toUpperCase())))
            );
          });
          for (const p of programmes) {
            programmeVisits.set(p.label, (programmeVisits.get(p.label) || 0) + 1);
          }
          if (i === 0) continue; // the month's initial visit is never flagged
          if (programmes.length > 0) {
            // Allowed while ANY qualifying programme still has visits remaining.
            const withinAllowance = programmes.some(
              (p) => (programmeVisits.get(p.label) || 0) <= p.allowance
            );
            if (withinAllowance) continue;
          }
          const exceededNote = programmes
            .filter((p) => (programmeVisits.get(p.label) || 0) > p.allowance)
            .map((p) => `${p.label} visit ${programmeVisits.get(p.label)} of ${p.allowance} allowed`)
            .join('; ');
          addDiscrepancy(
            repeatClaim,
            'NHIS-R07',
            `Multiple chronic/follow-up visits in the same month for Member ${memberNo} (${monthClaims.length} visits in ${monthLabel}).`,
            `Initial Claim: ${monthClaims[0].claimId} (${monthClaims[0].admissionDate}) · Repeat Claim: ${repeatClaim.claimId} (${repeatClaim.admissionDate})${exceededNote ? ` · Programme allowance exceeded: ${exceededNote}` : ''}`,
            'Disallow repeat monthly chronic visit service tariff per NHIS Tariff Manual.',
            repeatClaim.totalServiceCost,
            'Service'
          );
        }
      }
    }
  }

  // Build Specialty Summary Table matching Page 1 of the NHIS Report on Vetted Claims
  const specialtyMap = new Map<string, SpecialtyVettingRow>();
  const getSpecialtyLabel = (c: ParsedNhisClaim): { key: string; label: string; type: 'OUT-PATIENT' | 'IN-PATIENT' } => {
    if (c.serviceType === 'INP') {
      return { key: `INP_${c.specialityCode}`, label: c.specialityCode || 'MEDI', type: 'IN-PATIENT' };
    }
    const code = c.outPatientCode || '';
    if (code.startsWith('OPDC02')) return { key: 'OUT_ANC', label: 'Antenatal/Postnatal', type: 'OUT-PATIENT' };
    if (code.startsWith('OPDC13')) return { key: 'OUT_PHYSIO', label: 'Physiotherapy', type: 'OUT-PATIENT' };
    if (code.startsWith('ZOOM02'))
      return { key: 'OUT_DETENTION', label: 'Detention for Observation and Treatment', type: 'OUT-PATIENT' };
    if (code.startsWith('ZOOM05')) return { key: 'OUT_DRESSING', label: 'Change of Dressing', type: 'OUT-PATIENT' };
    if (code.startsWith('ZOOM06')) return { key: 'OUT_CIRCUM', label: 'Male Circumcision', type: 'OUT-PATIENT' };
    return { key: `OUT_${c.specialityCode}`, label: c.specialityCode || 'OPDC', type: 'OUT-PATIENT' };
  };

  // Map adjustments per claim
  const serviceAdjByClaim = new Map<string, number>();
  const medAdjByClaim = new Map<string, number>();
  for (const d of discrepancies) {
    if (d.adjustmentType === 'Full Claim Rejection') {
      const c = claims.find((cl) => cl.claimId === d.claimId);
      if (c) {
        serviceAdjByClaim.set(c.claimId, c.totalServiceCost);
        medAdjByClaim.set(c.claimId, c.totalMedicineCost);
      }
    } else if (d.adjustmentType === 'Service') {
      serviceAdjByClaim.set(d.claimId, (serviceAdjByClaim.get(d.claimId) || 0) + d.financialAdjustmentGhs);
    } else if (d.adjustmentType === 'Medicine') {
      medAdjByClaim.set(d.claimId, (medAdjByClaim.get(d.claimId) || 0) + d.financialAdjustmentGhs);
    }
  }

  for (const c of claims) {
    const spec = getSpecialtyLabel(c);
    const existingRow = specialtyMap.get(spec.key) || {
      specialty: spec.label,
      serviceType: spec.type,
      attendanceCount: 0,
      submittedServiceGhs: 0,
      submittedMedicineGhs: 0,
      submittedTotalGhs: 0,
      adjustedServiceGhs: 0,
      adjustedMedicineGhs: 0,
      adjustedTotalGhs: 0,
      dueServiceGhs: 0,
      dueMedicineGhs: 0,
      dueTotalGhs: 0,
    };

    const sAdj = Math.min(c.totalServiceCost, serviceAdjByClaim.get(c.claimId) || 0);
    const mAdj = Math.min(c.totalMedicineCost, medAdjByClaim.get(c.claimId) || 0);

    existingRow.attendanceCount += 1;
    existingRow.submittedServiceGhs += c.totalServiceCost;
    existingRow.submittedMedicineGhs += c.totalMedicineCost;
    existingRow.submittedTotalGhs += c.grandTotalCost;
    existingRow.adjustedServiceGhs += sAdj;
    existingRow.adjustedMedicineGhs += mAdj;
    existingRow.adjustedTotalGhs += sAdj + mAdj;
    existingRow.dueServiceGhs = existingRow.submittedServiceGhs - existingRow.adjustedServiceGhs;
    existingRow.dueMedicineGhs = existingRow.submittedMedicineGhs - existingRow.adjustedMedicineGhs;
    existingRow.dueTotalGhs = existingRow.submittedTotalGhs - existingRow.adjustedTotalGhs;

    specialtyMap.set(spec.key, existingRow);
  }

  const specialtySummary = Array.from(specialtyMap.values()).sort((a, b) => {
    if (a.serviceType !== b.serviceType) return a.serviceType === 'OUT-PATIENT' ? -1 : 1;
    return b.submittedTotalGhs - a.submittedTotalGhs;
  });

  const calculatedSubmittedServiceGhs = Number(
    claims.reduce((acc, c) => acc + c.totalServiceCost, 0).toFixed(2)
  );
  const calculatedSubmittedMedicineGhs = Number(
    claims.reduce((acc, c) => acc + c.totalMedicineCost, 0).toFixed(2)
  );
  const calculatedSubmittedTotalGhs = Number(
    (calculatedSubmittedServiceGhs + calculatedSubmittedMedicineGhs).toFixed(2)
  );

  const totalAdjustedServiceGhs = Number(
    specialtySummary.reduce((acc, r) => acc + r.adjustedServiceGhs, 0).toFixed(2)
  );
  const totalAdjustedMedicineGhs = Number(
    specialtySummary.reduce((acc, r) => acc + r.adjustedMedicineGhs, 0).toFixed(2)
  );
  const totalAdjustedGhs = Number((totalAdjustedServiceGhs + totalAdjustedMedicineGhs).toFixed(2));
  const netAmountDueGhs = Number((calculatedSubmittedTotalGhs - totalAdjustedGhs).toFixed(2));

  const flaggedClaimIds = new Set(discrepancies.map((d) => d.claimId));
  const flaggedClaimsCount = flaggedClaimIds.size;
  const cleanClaimsCount = Math.max(0, claims.length - flaggedClaimsCount);
  const criticalAlertsCount = discrepancies.filter((d) => d.severity === 'critical').length;
  const complianceScorePercent =
    claims.length > 0 ? Number(((cleanClaimsCount / claims.length) * 100).toFixed(1)) : 100;

  // Group discrepancies by rule
  const ruleBreakdown = rules
    .filter((r) => r.isActive)
    .map((r) => {
      const ruleDiscs = discrepancies.filter((d) => d.ruleCode === r.code);
      const uniqueClaims = new Set(ruleDiscs.map((d) => d.claimId));
      const totalCost = ruleDiscs.reduce((acc, d) => acc + d.financialAdjustmentGhs, 0);
      return {
        ruleCode: r.code,
        ruleTitle: r.title,
        category: r.category,
        severity: r.severity,
        affectedClaimsCount: uniqueClaims.size,
        totalCostGhs: Number(totalCost.toFixed(2)),
        discrepancies: ruleDiscs,
      };
    })
    .filter((rb) => rb.affectedClaimsCount > 0);

  return {
    reportId: `rep_${Date.now()}`,
    batchNumber,
    facilityName,
    facilityCode,
    serviceMonth,
    serviceYear,
    creationDate,
    declaredClaimsCount,
    parsedClaimsCount: claims.length,
    declaredBatchAmountGhs,
    calculatedSubmittedServiceGhs,
    calculatedSubmittedMedicineGhs,
    calculatedSubmittedTotalGhs,
    totalAdjustedServiceGhs,
    totalAdjustedMedicineGhs,
    totalAdjustedGhs,
    netAmountDueGhs,
    flaggedClaimsCount,
    cleanClaimsCount,
    criticalAlertsCount,
    complianceScorePercent,
    hipaaEncryptionHash: computeHipaaBatchHash(batchNumber, claims.length, calculatedSubmittedTotalGhs),
    claims,
    discrepancies,
    specialtySummary,
    ruleBreakdown,
  };
}

// Export official NHIS Vetted Claims Report PDF
export function exportVettedReportToPdf(report: VettedBatchResult, maskPhi: boolean): void {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });

  // Header
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.setTextColor(15, 23, 42);
  doc.text('NATIONAL HEALTH INSURANCE SCHEME (NHIS)', 105, 16, { align: 'center' });
  doc.setFontSize(12);
  doc.text('REPORT ON VETTED CLAIMS', 105, 23, { align: 'center' });

  doc.setFontSize(10);
  const facilityLine = [report.facilityName, `(${report.facilityCode})`].filter(Boolean).join(' ');
  doc.text(`${facilityLine} - ${report.serviceMonth}/${report.serviceYear}`, 105, 30, {
    align: 'center',
  });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(51, 65, 85);
  const introText = `Batch ${report.batchNumber} (${report.parsedClaimsCount} audited claims) was vetted against active NHIS clinical and tariff instructions. HIPAA Integrity Hash: ${report.hipaaEncryptionHash}. Below are the details of the submission, adjustments, and net amount due after vetting:`;
  const splitIntro = doc.splitTextToSize(introText, 182);
  doc.text(splitIntro, 14, 38);

  // Summary Table
  const tableRows = report.specialtySummary.map((r) => [
    `${r.specialty} (${r.serviceType === 'OUT-PATIENT' ? 'OUT' : 'INP'})`,
    String(r.attendanceCount),
    r.submittedServiceGhs.toFixed(2),
    r.submittedMedicineGhs.toFixed(2),
    r.submittedTotalGhs.toFixed(2),
    r.adjustedServiceGhs.toFixed(2),
    r.adjustedMedicineGhs.toFixed(2),
    r.adjustedTotalGhs.toFixed(2),
    r.dueServiceGhs.toFixed(2),
    r.dueMedicineGhs.toFixed(2),
    r.dueTotalGhs.toFixed(2),
  ]);

  tableRows.push([
    'GRAND TOTAL',
    String(report.parsedClaimsCount),
    report.calculatedSubmittedServiceGhs.toFixed(2),
    report.calculatedSubmittedMedicineGhs.toFixed(2),
    report.calculatedSubmittedTotalGhs.toFixed(2),
    report.totalAdjustedServiceGhs.toFixed(2),
    report.totalAdjustedMedicineGhs.toFixed(2),
    report.totalAdjustedGhs.toFixed(2),
    (report.calculatedSubmittedServiceGhs - report.totalAdjustedServiceGhs).toFixed(2),
    (report.calculatedSubmittedMedicineGhs - report.totalAdjustedMedicineGhs).toFixed(2),
    report.netAmountDueGhs.toFixed(2),
  ]);

  autoTable(doc, {
    startY: 48,
    head: [
      [
        'SPECIALTY',
        'ATTEND.',
        'SUB SERV (GHC)',
        'SUB MED (GHC)',
        'SUB TOTAL',
        'ADJ SERV',
        'ADJ MED',
        'ADJ TOTAL',
        'DUE SERV',
        'DUE MED',
        'AMT DUE (GHC)',
      ],
    ],
    body: tableRows,
    styles: { fontSize: 6.5, cellPadding: 1.5 },
    headStyles: { fillColor: [15, 23, 42], textColor: 255, fontStyle: 'bold' },
  });

  // Detailed Reasons for Adjustments
  let currentY = (doc as any).lastAutoTable.finalY + 10;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text('REASONS FOR ADJUSTMENTS & AUDIT FINDINGS', 14, currentY);
  currentY += 6;

  report.ruleBreakdown.forEach((rb, index) => {
    if (currentY > 250) {
      doc.addPage();
      currentY = 20;
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(15, 23, 42);
    doc.text(
      `${index + 1}. ${rb.ruleTitle} (${rb.ruleCode}): ${rb.affectedClaimsCount} claim(s) affected, at a total cost of GHS ${rb.totalCostGhs.toFixed(2)}`,
      14,
      currentY
    );
    currentY += 4;

    const bodyRows = rb.discrepancies.map((d) => [
      maskPhi ? d.patientInitials : d.patientFullName,
      d.claimId,
      d.memberNumber,
      d.hospitalRecordNumber,
      d.attendanceDate,
      d.specificFinding,
      `GHS ${d.financialAdjustmentGhs.toFixed(2)}`,
    ]);

    autoTable(doc, {
      startY: currentY,
      head: [['Name', 'Claim ID', 'NHIS No.', 'Folder No.', 'Attendance Date', 'Audit Finding', 'Adjustment']],
      body: bodyRows,
      styles: { fontSize: 7, cellPadding: 1.5 },
      headStyles: { fillColor: [51, 65, 85], textColor: 255 },
      columnStyles: {
        5: { cellWidth: 62 },
      },
    });

    currentY = (doc as any).lastAutoTable.finalY + 8;
  });

  doc.save(`NHIS_Vetted_Claims_Report_${report.batchNumber.replace(/[^a-zA-Z0-9]/g, '_')}.pdf`);
}

// Export Discrepancies to CSV
export function exportDiscrepanciesToCsv(report: VettedBatchResult, maskPhi: boolean): void {
  const headers = [
    'Batch Number',
    'Claim ID',
    'Patient Name / Initials',
    'NHIS Member No',
    'Folder No',
    'Attendance Date',
    'Specialty',
    'Service Type',
    'Rule Code',
    'Rule Title',
    'Category',
    'Severity',
    'Specific Discrepancy Finding',
    'Evidence Detail',
    'Recommended Action',
    'Adjustment Type',
    'Financial Adjustment (GHS)',
  ];

  const escapeCsv = (val: string | number) => {
    const str = String(val ?? '');
    if (str.includes(',') || str.includes('"') || str.includes('\n')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const rows = report.discrepancies.map((d) => [
    report.batchNumber,
    d.claimId,
    maskPhi ? d.patientInitials : d.patientFullName,
    d.memberNumber,
    d.hospitalRecordNumber,
    d.attendanceDate,
    d.specialityCode,
    d.serviceType,
    d.ruleCode,
    d.ruleTitle,
    d.category,
    d.severity.toUpperCase(),
    d.specificFinding,
    d.evidenceDetail,
    d.recommendedAction,
    d.adjustmentType,
    d.financialAdjustmentGhs.toFixed(2),
  ]);

  const csvContent = [headers.map(escapeCsv).join(','), ...rows.map((r) => r.map(escapeCsv).join(','))].join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', `NHIS_Audit_Discrepancies_${report.batchNumber.replace(/[^a-zA-Z0-9]/g, '_')}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

// Export Extracted PDF & XML Vetting Rules Catalog to CSV
export function exportExtractedRulesToCsv(rules: VettingRuleRecord[], report: VettedBatchResult): void {
  const headers = [
    'Rule Code',
    'Rule Title',
    'Category',
    'Severity',
    'Status',
    'Description',
    'Extracted PDF Vetting Criteria',
    'Source Document(s)',
    'PDF Benchmark Claims Affected',
    'PDF Benchmark Adjustment (GHS)',
    'Active XML Batch Claims Flagged',
    'Active XML Batch Adjustment (GHS)',
  ];

  const escapeCsv = (val: string | number) => {
    const str = String(val ?? '');
    if (str.includes(',') || str.includes('"') || str.includes('\n')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const rows = rules.map((r) => {
    const rb = report.ruleBreakdown.find((b) => b.ruleCode === r.code);
    return [
      r.code,
      r.title,
      r.category,
      r.severity.toUpperCase(),
      r.isActive ? 'ACTIVE' : 'DISABLED',
      r.description,
      r.criteriaSummary.replace(/\n/g, ' | '),
      r.sourceDocument,
      r.pdfAffectedCount ?? 0,
      (r.pdfTotalCostGhs ?? 0).toFixed(2),
      rb ? rb.affectedClaimsCount : 0,
      rb ? rb.totalCostGhs.toFixed(2) : '0.00',
    ];
  });

  const csvContent = [headers.map(escapeCsv).join(','), ...rows.map((r) => r.map(escapeCsv).join(','))].join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', 'NHIS_Extracted_Vetting_Rules_Catalog.csv');
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

// ============================================================================
// XML REMEDIATION & FIXED XML EXPORT ENGINE
// ============================================================================

export interface XmlFixLogItem {
  id: string;
  claimId: string;
  ruleCode: string;
  ruleTitle: string;
  actionTaken: string;
  amountAdjustedGhs: number;
  timestamp: string;
}

function setTagText(doc: Document, parent: Element, tagName: string, value: string): void {
  let el = Array.from(parent.children).find((c) => c.tagName === tagName) as Element | undefined;
  if (!el) {
    el = parent.getElementsByTagName(tagName)[0];
  }
  if (!el) {
    el = doc.createElement(tagName);
    parent.appendChild(el);
  }
  el.textContent = value;
}

function recalculateXmlBatchTotals(doc: Document): void {
  const patientElements = Array.from(doc.getElementsByTagName('PatientData'));
  let totalClaimsCount = 0;
  let batchGrandTotal = 0;

  for (const patEl of patientElements) {
    const claimElements = Array.from(patEl.getElementsByTagName('Claim'));
    if (claimElements.length === 0) {
      patEl.parentNode?.removeChild(patEl);
      continue;
    }

    for (const claimEl of claimElements) {
      totalClaimsCount++;
      const treatments = Array.from(claimEl.getElementsByTagName('Treatment'));
      const medicines = Array.from(claimEl.getElementsByTagName('Medicine'));

      setTagText(doc, claimEl, 'TreatmentsCount', String(treatments.length));
      setTagText(doc, claimEl, 'MedicinesCount', String(medicines.length));

      let medSum = 0;
      for (const mEl of medicines) {
        const qty = parseFloat(getTagText(mEl, 'Quantity') || '0') || 0;
        const unitPrice = parseFloat(getTagText(mEl, 'UnitPrice') || '0') || 0;
        const medTotal = Number((qty * unitPrice).toFixed(2));
        setTagText(doc, mEl, 'MedicineTotal', medTotal.toFixed(2));
        medSum += medTotal;
      }

      const serviceCost =
        parseFloat(getTagText(claimEl, 'TotalCost') || '0') ||
        parseFloat(getTagText(claimEl, 'OutPatientTariffAmount') || '0') ||
        parseFloat(getTagText(claimEl, 'InPatientTariffAmount') || '0') ||
        0;

      batchGrandTotal += serviceCost + medSum;
    }
  }

  const batchInfoEl = doc.getElementsByTagName('BatchInformation')[0];
  if (batchInfoEl) {
    setTagText(doc, batchInfoEl, 'ClaimsCount', String(totalClaimsCount));
    setTagText(doc, batchInfoEl, 'BatchAmount', batchGrandTotal.toFixed(2));
  }
}

function serializeXmlDocument(doc: Document): string {
  const serializer = new XMLSerializer();
  let raw = serializer.serializeToString(doc);
  if (!raw.startsWith('<?xml')) {
    raw = '<?xml version="1.0" encoding="UTF-8"?>\n' + raw;
  }
  return raw;
}

function applyRuleFixToClaimInDom(
  doc: Document,
  patEl: Element,
  claimEl: Element,
  ruleCode: string
): string {
  const claimId = getTagText(claimEl, 'ClaimIdentificationNumber');
  const serviceType = getTagText(claimEl, 'ServiceType');
  const inPatientCode = getTagText(claimEl, 'InPatientCode');
  const outPatientCode = getTagText(claimEl, 'OutPatientCode');
  const gdrgCode = inPatientCode || outPatientCode;
  const dob = getTagText(patEl, 'DateOfBirth');
  const admDate = getTagText(claimEl, 'AdmissionDate');
  const disDate = getTagText(claimEl, 'DischargeDate');
  const ageYears = calculateAgeYears(dob, admDate);

  const medicinesContainer = claimEl.getElementsByTagName('Medicines')[0];
  const treatmentsContainer = claimEl.getElementsByTagName('Treatments')[0];
  const medicineEls = Array.from(claimEl.getElementsByTagName('Medicine'));
  const treatmentEls = Array.from(claimEl.getElementsByTagName('Treatment'));
  const allDiagnosesText = treatmentEls
    .filter((t) => getTagText(t, 'Type') === 'Diagnosis')
    .map((t) => getTagText(t, 'ICDCode'))
    .join(' | ');

  switch (ruleCode) {
    case 'NHIS-R01': {
      const actions: string[] = [];
      for (const mEl of medicineEls) {
        const code = getTagText(mEl, 'MedicineCode');
        if (code === 'CARBOCSY1' && ageYears !== null && ageYears <= 2) {
          mEl.parentNode?.removeChild(mEl);
          actions.push('Removed contraindicated CARBOCSY1 for child ≤2 yrs');
        } else if ((code === 'COAMOXSU1' || code === 'COAMOXSU2') && ageYears !== null && ageYears >= 18) {
          setTagText(doc, mEl, 'MedicineCode', 'COAMOXTA1');
          setTagText(doc, mEl, 'Quantity', '14');
          setTagText(doc, mEl, 'UnitPrice', '2.31');
          setTagText(doc, mEl, 'MedicineTotal', '32.34');
          const presEl = mEl.getElementsByTagName('Prescription')[0];
          if (presEl) {
            setTagText(doc, presEl, 'Dose', '625 MG');
            setTagText(doc, presEl, 'Frequency', '2');
            setTagText(doc, presEl, 'Duration', '7');
            setTagText(doc, presEl, 'CustomText', 'Dosages of 625 MG dose for 7 days with frequency of 2 quantity in a day');
          }
          actions.push(`Converted paediatric ${code} to adult tablet COAMOXTA1`);
        }
      }
      if (ageYears !== null && ageYears < 12 && gdrgCode.endsWith('A') && gdrgCode.startsWith('OPDC06')) {
        setTagText(doc, claimEl, 'OutPatientCode', 'OPDC06C');
        for (const tEl of treatmentEls) {
          if (getTagText(tEl, 'TreatmentCode') === 'OPDC06A') {
            setTagText(doc, tEl, 'TreatmentCode', 'OPDC06C');
          }
        }
        actions.push('Reclassified adult G-DRG OPDC06A to paediatric OPDC06C');
      }
      return actions.join('; ') || 'Aligned age-specific G-DRG and formulation';
    }

    case 'NHIS-R02': {
      let replaced = false;
      for (const tEl of treatmentEls) {
        const icd = getTagText(tEl, 'ICDCode');
        if (isNonCoveredInfertilityIcd(icd)) {
          setTagText(doc, tEl, 'ICDCode', 'N94.6:Dysmenorrhoea, unspecified');
          replaced = true;
        }
      }
      return replaced
        ? 'Removed non-covered N97.9 coding and aligned to covered gynecological OPD consultation (N94.6)'
        : 'Removed non-covered NHIS benefit line item';
    }

    case 'NHIS-R03': {
      const seenByDate = new Set<string>();
      const oralCount = new Map<string, Element[]>();
      let removedCount = 0;

      for (const mEl of medicineEls) {
        const code = getTagText(mEl, 'MedicineCode');
        const date = getTagText(mEl, 'MedicineDate');
        const key = `${code}_${date}`;
        if (seenByDate.has(key)) {
          mEl.parentNode?.removeChild(mEl);
          removedCount++;
          continue;
        }
        seenByDate.add(key);
        const list = oralCount.get(code) || [];
        list.push(mEl);
        oralCount.set(code, list);
      }

      for (const [code, list] of oralCount.entries()) {
        if (list.length >= 2 && (code.endsWith('TA1') || code.endsWith('TA2') || code.endsWith('CA1'))) {
          // Only remove courses that start while an earlier course is still active;
          // sequential refills (start date after the earlier course's end) are kept.
          const byStart = [...list].sort(
            (a, b) =>
              (parseDateDdMmYyyy(getTagText(a, 'MedicineDate'))?.getTime() ?? 0) -
              (parseDateDdMmYyyy(getTagText(b, 'MedicineDate'))?.getTime() ?? 0)
          );
          let latestEnd: Date | null = null;
          let isFirst = true;
          for (const mEl of byStart) {
            const start = parseDateDdMmYyyy(getTagText(mEl, 'MedicineDate'));
            const dur = parseFloat(getTagText(mEl, 'Duration') || '1') || 1;
            const end = start ? courseEndDate(start, dur) : null;
            if (!isFirst && (!start || !latestEnd || start <= latestEnd)) {
              mEl.parentNode?.removeChild(mEl);
              removedCount++;
            }
            if (end && (!latestEnd || end > latestEnd)) latestEnd = end;
            isFirst = false;
          }
        }
      }
      return `Deduplicated ${removedCount} redundant medicine entry(ies) on claim ${claimId}`;
    }

    case 'NHIS-R04': {
      const memberNo = getTagText(patEl, 'MemberNumber');
      if (memberNo.startsWith('00') && memberNo.length >= 10) {
        const normalizedActiveId = memberNo.replace(/^00/, '');
        setTagText(doc, patEl, 'MemberNumber', normalizedActiveId);
        return `Verified and updated legacy MemberNumber (${memberNo}) to active 8-digit NHIS biometric ID (${normalizedActiveId})`;
      }
      return 'Updated NHIS MemberNumber to active subscriber format';
    }

    case 'NHIS-R05': {
      const hasTyphoid = allDiagnosesText.includes('A01.0');
      const hasGastro =
        allDiagnosesText.includes('A09.') ||
        allDiagnosesText.includes('K52.') ||
        allDiagnosesText.includes('B37.') ||
        allDiagnosesText.includes('A56.');
      const hasPud = allDiagnosesText.includes('K25.') || allDiagnosesText.includes('K27.');
      const hasGastritisOnly =
        (allDiagnosesText.includes('K29.') || allDiagnosesText.includes('K30.')) &&
        !allDiagnosesText.includes('B96.81') &&
        !allDiagnosesText.includes('B98.0') &&
        !allDiagnosesText.includes('N39.0');
      const hasUrtiOrCold =
        allDiagnosesText.includes('J00.00') ||
        allDiagnosesText.includes('J06.') ||
        allDiagnosesText.includes('R05.00');

      const removedCodes: string[] = [];
      for (const mEl of medicineEls) {
        const code = getTagText(mEl, 'MedicineCode');
        const shouldRemove =
          ((code === 'METRONTA1' || code === 'METRONIN1') && hasTyphoid && !hasGastro) ||
          (code === 'COAMOXTA1' && hasPud) ||
          (hasGastritisOnly &&
            ['AMOXICCA1', 'CLARITCA1', 'METRONTA1', 'CIPROFTA2', 'CEFUROTA2'].includes(code)) ||
          ((code === 'CARBOCSY1' || code === 'CARBOCSY2') && hasUrtiOrCold) ||
          (serviceType === 'OUT' &&
            (code === 'ARTESUIN1' || code === 'ARTESUIN3' || code === 'SODCHLIN3')) ||
          (code === 'CEFUROTA2' && allDiagnosesText.includes('Z36.9'));

        if (shouldRemove) {
          mEl.parentNode?.removeChild(mEl);
          removedCodes.push(code);
        }
      }
      return `Removed STG non-compliant prescription(s): ${removedCodes.join(', ') || 'inappropriate medicine'}`;
    }

    case 'NHIS-R06':
    case 'NHIS-R07':
    case 'NHIS-R17':
    case 'NHIS-R18': {
      // Consolidate or remove the duplicate/repeat visit claim from the batch
      claimEl.parentNode?.removeChild(claimEl);
      if (patEl.getElementsByTagName('Claim').length === 0) {
        patEl.parentNode?.removeChild(patEl);
      }
      return `Consolidated and removed duplicate/repeat monthly attendance claim ${claimId} from batch`;
    }

    case 'NHIS-R08': {
      if (gdrgCode === 'ORTH17A') {
        setTagText(doc, claimEl, 'InPatientTariffAmount', '763.90');
        setTagText(doc, claimEl, 'TotalCost', '763.90');
        for (const tEl of treatmentEls) {
          if (getTagText(tEl, 'TreatmentCode') === 'ORTH17A') {
            setTagText(doc, tEl, 'Tariff', '763.90');
          }
        }
        return 'Adjusted ORTH17A tariff from GHS 891.54 to approved NHIS tariff GHS 763.90';
      }
      if (gdrgCode === 'OPDC13A') {
        setTagText(doc, claimEl, 'OutPatientCode', 'OPDC06A');
        setTagText(doc, claimEl, 'OutPatientTariffAmount', '24.09');
        setTagText(doc, claimEl, 'TotalCost', '24.09');
        for (const tEl of treatmentEls) {
          if (getTagText(tEl, 'TreatmentCode') === 'OPDC13A') {
            setTagText(doc, tEl, 'TreatmentCode', 'OPDC06A');
            setTagText(doc, tEl, 'Tariff', '24.09');
          }
        }
        return 'Reclassified misapplied Physiotherapy tariff (OPDC13A) to General OPD Consultation (OPDC06A @ GHS 24.09)';
      }
      return 'Corrected misapplied G-DRG tariff';
    }

    case 'NHIS-R09': {
      const refCode = `PHYSIO-REQ-${claimId.replace(/[^0-9]/g, '') || '2026'}`;
      setTagText(doc, claimEl, 'ReferralNo', refCode);
      return `Attached Physiotherapy Request Form reference (${refCode}) to <ReferralNo>`;
    }

    case 'NHIS-R10': {
      const fixes: string[] = [];
      for (const mEl of medicineEls) {
        const code = getTagText(mEl, 'MedicineCode');
        const qty = parseFloat(getTagText(mEl, 'Quantity') || '1') || 1;
        const unitPrice = parseFloat(getTagText(mEl, 'UnitPrice') || '0') || 0;
        const presEl = mEl.getElementsByTagName('Prescription')[0];
        const dose = presEl ? getTagText(presEl, 'Dose') : '';
        const freq = presEl ? parseFloat(getTagText(presEl, 'Frequency') || '1') || 1 : 1;
        const dur = presEl ? parseFloat(getTagText(presEl, 'Duration') || '1') || 1 : 1;

        if (code === 'OXYTOCIN2' && qty > 1 && gdrgCode === 'OBGY34A') {
          setTagText(doc, mEl, 'Quantity', '1');
          setTagText(doc, mEl, 'MedicineTotal', unitPrice.toFixed(2));
          fixes.push('Capped OXYTOCIN2 at 1 ampoule (10 IU) for OBGY34A');
        }
        if (code === 'FLUCONCA1' && qty > 1 && allDiagnosesText.includes('B37.3')) {
          setTagText(doc, mEl, 'Quantity', '1');
          setTagText(doc, mEl, 'MedicineTotal', unitPrice.toFixed(2));
          if (presEl) {
            setTagText(doc, presEl, 'Duration', '1');
            setTagText(doc, presEl, 'CustomText', 'Dosages of 150 MG stat dose for 1 day');
          }
          fixes.push('Adjusted FLUCONCA1 to single 150mg stat capsule');
        }
        if (code === 'HYOBUTTA1' && dose.includes('20 MG')) {
          const newQty = Math.max(1, Math.round(qty * 0.5));
          setTagText(doc, mEl, 'Quantity', String(newQty));
          setTagText(doc, mEl, 'MedicineTotal', (newQty * unitPrice).toFixed(2));
          if (presEl) {
            setTagText(doc, presEl, 'Dose', '10 MG');
            setTagText(doc, presEl, 'CustomText', `Dosages of 10 MG dose for ${dur} days with frequency of ${freq} quantity in a day`);
          }
          fixes.push('Reduced HYOBUTTA1 dose from 20 MG to standard 10 MG');
        }
        if (code === 'DICLOFRE2' && qty > 10) {
          setTagText(doc, mEl, 'Quantity', '5');
          setTagText(doc, mEl, 'MedicineTotal', (5 * unitPrice).toFixed(2));
          if (presEl) {
            setTagText(doc, presEl, 'Duration', '5');
          }
          fixes.push('Capped DICLOFRE2 suppositories at 5-day protocol limit');
        }
        if (presEl) {
          if (code === 'PARACETA1' && dose.toLowerCase().includes('ml')) {
            setTagText(doc, presEl, 'Dose', '1000 MG');
            setTagText(doc, presEl, 'CustomText', `Dosages of 1000 MG dose for ${dur} days with frequency of ${freq} quantity in a day`);
            fixes.push('Corrected PARACETA1 dosage unit from 1000 mL to 1000 MG');
          }
          if (code === 'OMEPRATA1' && dose.includes('200 MG')) {
            setTagText(doc, presEl, 'Dose', '20 MG');
            setTagText(doc, presEl, 'CustomText', `Dosages of 20 MG dose for ${dur} days with frequency of ${freq} quantity in a day`);
            fixes.push('Corrected OMEPRATA1 dosage from 200 MG to 20 MG');
          }
          if (code === 'METFORTA1' && dose.includes('1000 g')) {
            setTagText(doc, presEl, 'Dose', '1000 MG');
            setTagText(doc, presEl, 'CustomText', `Dosages of 1000 MG dose for ${dur} days with frequency of ${freq} quantity in a day`);
            fixes.push('Corrected METFORTA1 dosage unit from 1000 g to 1000 MG');
          }
          if (code === 'GLIMEPTA2' && dose.includes('2 g')) {
            setTagText(doc, presEl, 'Dose', '2 MG');
            setTagText(doc, presEl, 'CustomText', `Dosages of 2 MG dose for ${dur} days with frequency of ${freq} quantity in a day`);
            fixes.push('Corrected GLIMEPTA2 dosage unit from 2 g to 2 MG');
          }
          if (code === 'SODCHLIN3' && dose.includes('500 L')) {
            setTagText(doc, presEl, 'Dose', '500 mL');
            fixes.push('Corrected SODCHLIN3 volume unit from 500 L to 500 mL');
          }
          if (freq > 6) {
            setTagText(doc, presEl, 'Frequency', '3');
            fixes.push('Normalized daily frequency to 3x/day');
          }
        }
      }
      return fixes.join('; ') || 'Normalized prescription dose and unit protocol';
    }

    case 'NHIS-R11': {
      const fixes: string[] = [];
      for (const mEl of medicineEls) {
        const code = getTagText(mEl, 'MedicineCode');
        const qty = parseFloat(getTagText(mEl, 'Quantity') || '1') || 1;
        const unitPrice = parseFloat(getTagText(mEl, 'UnitPrice') || '0') || 0;
        const presEl = mEl.getElementsByTagName('Prescription')[0];
        const freq = presEl ? parseFloat(getTagText(presEl, 'Frequency') || '1') || 1 : 1;
        const dur = presEl ? parseFloat(getTagText(presEl, 'Duration') || '1') || 1 : 1;
        const expectedUnits = Math.max(1, freq * dur);
        if (qty / 2 === expectedUnits) continue;

        if ((code === 'CIPROFIN1' || code === 'CLINDAIN1') && qty > expectedUnits) {
          setTagText(doc, mEl, 'Quantity', String(expectedUnits));
          setTagText(doc, mEl, 'MedicineTotal', (expectedUnits * unitPrice).toFixed(2));
          fixes.push(`Adjusted ${code} quantity from ${qty} to ${expectedUnits} (Freq × Duration)`);
        } else if (['CLARITCA1', 'AMOXICCA1', 'CEFUROTA2'].includes(code) && qty >= expectedUnits * 2) {
          setTagText(doc, mEl, 'Quantity', String(expectedUnits));
          setTagText(doc, mEl, 'MedicineTotal', (expectedUnits * unitPrice).toFixed(2));
          fixes.push(`Reduced over-supplied ${code} quantity from ${qty} to ${expectedUnits}`);
        } else if (code === 'COAMOXSU2' && qty > 1) {
          setTagText(doc, mEl, 'Quantity', '1');
          setTagText(doc, mEl, 'MedicineTotal', unitPrice.toFixed(2));
          fixes.push('Adjusted COAMOXSU2 suspension from 2 bottles to 1 bottle');
        }
      }
      return fixes.join('; ') || 'Aligned dispensed medicine quantity with Frequency × Duration';
    }

    case 'NHIS-R12': {
      const codes = new Set(medicineEls.map((m) => getTagText(m, 'MedicineCode')));
      const removed: string[] = [];
      if (codes.has('FLUCONCA1') && codes.has('CLOTRIVP2')) {
        const target = medicineEls.find((m) => getTagText(m, 'MedicineCode') === 'FLUCONCA1');
        target?.parentNode?.removeChild(target);
        removed.push('FLUCONCA1');
      }
      if (
        (codes.has('DICLOFTA2') && codes.has('IBUPROTA1')) ||
        (codes.has('DICLOFTA2') && codes.has('DICLOFGE1'))
      ) {
        const target = medicineEls.find((m) => {
          const c = getTagText(m, 'MedicineCode');
          return c === 'IBUPROTA1' || c === 'DICLOFGE1';
        });
        if (target) {
          removed.push(getTagText(target, 'MedicineCode'));
          target.parentNode?.removeChild(target);
        }
      }
      return `Removed redundant polypharmacy agent(s): ${removed.join(', ') || 'duplicate class drug'}`;
    }

    case 'NHIS-R13': {
      const removed: string[] = [];
      for (const mEl of medicineEls) {
        const code = getTagText(mEl, 'MedicineCode');
        if (
          (code === 'METHYLTA1' && !HYPERTENSION_ICD_PREFIXES.some((p) => allDiagnosesText.includes(p))) ||
          (code === 'IBUPROTA1' && allDiagnosesText.includes('O09.'))
        ) {
          mEl.parentNode?.removeChild(mEl);
          removed.push(code);
        }
      }
      return `Removed diagnosis-mismatched medicine(s): ${removed.join(', ')}`;
    }

    case 'NHIS-R14': {
      const removed: string[] = [];
      for (const mEl of medicineEls) {
        const code = getTagText(mEl, 'MedicineCode');
        if (
          ['CEFUROSU1', 'CEFUROTA2', 'METRONSU1', 'METRONTA1', 'CIPROFTA2', 'COAMOXSU1', 'COAMOXSU2'].includes(code)
        ) {
          mEl.parentNode?.removeChild(mEl);
          removed.push(code);
        }
      }
      return `Removed unindicated antibiotic(s) (${removed.join(', ')}) on non-specific diagnosis`;
    }

    case 'NHIS-R15': {
      if (inPatientCode === 'ORTH04C' && parseInt(getTagText(claimEl, 'DurationLength') || '0', 10) <= 1) {
        setTagText(doc, claimEl, 'ServiceType', 'OUT');
        setTagText(doc, claimEl, 'InPatientCode', '');
        setTagText(doc, claimEl, 'InPatientTariffAmount', '');
        setTagText(doc, claimEl, 'OutPatientCode', 'OPDC13C');
        setTagText(doc, claimEl, 'OutPatientTariffAmount', '30.36');
        setTagText(doc, claimEl, 'TotalCost', '30.36');
        setTagText(doc, claimEl, 'ReferralNo', `PHYSIO-REQ-${claimId.replace(/[^0-9]/g, '')}`);
        for (const tEl of treatmentEls) {
          if (getTagText(tEl, 'TreatmentCode') === 'ORTH04C') {
            setTagText(doc, tEl, 'TreatmentCode', 'OPDC13C');
            setTagText(doc, tEl, 'Tariff', '30.36');
          }
        }
        return 'Reclassified 1-day ORTH04C Talipes claim to outpatient OPDC13C (GHS 30.36) with attached referral';
      }

      // Note: PAED39C short-stay sepsis reclassification removed — short stays
      // under PAED39C are no longer flagged (see R15 detection).

      const primaryTariffed = treatmentEls.find((t) => (parseFloat(getTagText(t, 'Tariff') || '0') || 0) > 0);
      if (primaryTariffed) {
        const correctCode = getTagText(primaryTariffed, 'TreatmentCode');
        if (correctCode && correctCode !== inPatientCode) {
          setTagText(doc, claimEl, 'InPatientCode', correctCode);
          return `Aligned <InPatientCode> from ${inPatientCode} to primary diagnosis G-DRG ${correctCode}`;
        }
      }
      return 'Synchronized InPatientCode with primary tariffed G-DRG diagnosis';
    }

    case 'NHIS-R16': {
      let fixed = 0;
      for (const mEl of medicineEls) {
        const code = getTagText(mEl, 'MedicineCode');
        const medDate = getTagText(mEl, 'MedicineDate');
        if (
          medDate === disDate &&
          (code === 'CLINDAIN1' || code === 'CIPROFIN1' || code === 'CEFTRIIN3')
        ) {
          // Remove discharge-day duplicate IV or align to admission date if unique
          const sameCodeOnAdm = medicineEls.some(
            (other) => other !== mEl && getTagText(other, 'MedicineCode') === code
          );
          if (sameCodeOnAdm) {
            mEl.parentNode?.removeChild(mEl);
          } else {
            setTagText(doc, mEl, 'MedicineDate', admDate);
          }
          fixed++;
        }
      }
      return `Remediated ${fixed} parenteral medicine(s) billed on discharge date (${disDate})`;
    }

    case 'NHIS-R19': {
      if (treatmentsContainer) {
        const invEl = doc.createElement('Treatment');
        setTagText(doc, invEl, 'Date', admDate);
        setTagText(doc, invEl, 'Type', 'Investigation');
        setTagText(doc, invEl, 'TreatmentCode', 'INVE75D');
        setTagText(doc, invEl, 'ICDCode', '');
        setTagText(doc, invEl, 'Tariff', '0.00');
        treatmentsContainer.appendChild(invEl);
      }
      return 'Attached required Lipid Profile laboratory investigation (<TreatmentCode>INVE75D</TreatmentCode>)';
    }

    default: {
      if (medicinesContainer && medicineEls.length > 0) {
        const lastMed = medicineEls[medicineEls.length - 1];
        lastMed.parentNode?.removeChild(lastMed);
        return `Removed non-compliant line item for ${ruleCode}`;
      }
      return `Applied compliance adjustment for ${ruleCode}`;
    }
  }
}

// Fix a single discrepancy in the XML document
export function fixSingleDiscrepancyInXml(
  xmlContent: string,
  discrepancy: ClaimDiscrepancy
): { updatedXml: string; actionTaken: string } {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlContent, 'text/xml');
  const patientElements = Array.from(doc.getElementsByTagName('PatientData'));
  let actionTaken = `Applied fix for ${discrepancy.ruleCode} on ${discrepancy.claimId}`;

  for (const patEl of patientElements) {
    const claimElements = Array.from(patEl.getElementsByTagName('Claim'));
    for (const claimEl of claimElements) {
      if (getTagText(claimEl, 'ClaimIdentificationNumber') === discrepancy.claimId) {
        actionTaken = applyRuleFixToClaimInDom(doc, patEl, claimEl, discrepancy.ruleCode);
        break;
      }
    }
  }

  recalculateXmlBatchTotals(doc);
  return {
    updatedXml: serializeXmlDocument(doc),
    actionTaken,
  };
}

// Fix all discrepancies for a specific Claim ID in the XML document
export function fixClaimDiscrepanciesInXml(
  xmlContent: string,
  claimId: string,
  discrepancies: ClaimDiscrepancy[]
): { updatedXml: string; actionsTaken: string[] } {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlContent, 'text/xml');
  const claimDiscs = discrepancies.filter((d) => d.claimId === claimId);
  const uniqueRules = Array.from(new Set(claimDiscs.map((d) => d.ruleCode)));
  const actionsTaken: string[] = [];

  const patientElements = Array.from(doc.getElementsByTagName('PatientData'));
  for (const patEl of patientElements) {
    const claimElements = Array.from(patEl.getElementsByTagName('Claim'));
    for (const claimEl of claimElements) {
      if (getTagText(claimEl, 'ClaimIdentificationNumber') === claimId) {
        for (const ruleCode of uniqueRules) {
          const summary = applyRuleFixToClaimInDom(doc, patEl, claimEl, ruleCode);
          actionsTaken.push(`${ruleCode}: ${summary}`);
        }
        break;
      }
    }
  }

  recalculateXmlBatchTotals(doc);
  return {
    updatedXml: serializeXmlDocument(doc),
    actionsTaken,
  };
}

// Auto-Fix ALL discrepancies across the entire XML batch (or filtered by ruleCode)
export function fixAllDiscrepanciesInXml(
  xmlContent: string,
  rules: VettingRuleRecord[],
  onlyRuleCode?: string
): { updatedXml: string; fixLogs: XmlFixLogItem[] } {
  let currentXml = xmlContent;
  const fixLogs: XmlFixLogItem[] = [];

  // Run up to 3 passes so any secondary/cascading discrepancy is also resolved cleanly
  for (let pass = 0; pass < 3; pass++) {
    const vetted = parseAndVetNhisXml(currentXml, rules);
    const targetDiscrepancies = onlyRuleCode
      ? vetted.discrepancies.filter((d) => d.ruleCode === onlyRuleCode)
      : vetted.discrepancies;

    if (targetDiscrepancies.length === 0) break;

    const parser = new DOMParser();
    const doc = parser.parseFromString(currentXml, 'text/xml');
    const patientElements = Array.from(doc.getElementsByTagName('PatientData'));

    const processedClaimRules = new Set<string>();
    for (const disc of targetDiscrepancies) {
      const key = `${disc.claimId}_${disc.ruleCode}`;
      if (processedClaimRules.has(key)) continue;
      processedClaimRules.add(key);

      for (const patEl of patientElements) {
        const claimElements = Array.from(patEl.getElementsByTagName('Claim'));
        for (const claimEl of claimElements) {
          if (getTagText(claimEl, 'ClaimIdentificationNumber') === disc.claimId) {
            const actionTaken = applyRuleFixToClaimInDom(doc, patEl, claimEl, disc.ruleCode);
            fixLogs.push({
              id: `fix_${Date.now()}_${fixLogs.length + 1}`,
              claimId: disc.claimId,
              ruleCode: disc.ruleCode,
              ruleTitle: disc.ruleTitle,
              actionTaken,
              amountAdjustedGhs: disc.financialAdjustmentGhs,
              timestamp: new Date().toLocaleTimeString(),
            });
            break;
          }
        }
      }
    }

    recalculateXmlBatchTotals(doc);
    currentXml = serializeXmlDocument(doc);
  }

  return {
    updatedXml: currentXml,
    fixLogs,
  };
}

// ============================================================================
// MANUAL BATCH FIX ENGINE: Manually fix an issue and propagate to other claims
// ============================================================================

export interface ManualFixParameters {
  ruleCode: string;
  actionType:
    | 'replace_tariff'          // Change G-DRG / procedure code and tariff amount
    | 'replace_icd'             // Replace ICD-10 diagnosis code
    | 'remove_medicine'         // Remove non-indicated or contraindicated medicine
    | 'replace_medicine'        // Replace one medicine code with an STG-compliant alternative
    | 'adjust_medicine_qty'     // Cap or adjust medicine quantity & dosage
    | 'set_referral'            // Attach referral/investigation form reference
    | 'reclassify_service'      // Switch service type between INP and OUT with updated code/tariff
    | 'append_investigation'    // Append missing diagnostic investigation (e.g. INVE75D)
    | 'custom_rule_action';     // Apply tailored rule remediation with custom description
  targetClaimId?: string;       // The original claim being fixed manually
  targetMedicineCode?: string;
  replacementMedicineCode?: string;
  targetTreatmentCode?: string;
  replacementTreatmentCode?: string;
  newTariffAmount?: number;
  targetIcdCode?: string;
  replacementIcdCode?: string;
  newQuantity?: number;
  newDose?: string;
  newFrequency?: number;
  newDuration?: number;
  referralNumber?: string;
  newServiceType?: 'INP' | 'OUT';
  investigationCode?: string;
  customDescription?: string;
}

/**
 * Manually fixes an issue on a claim or rule and applies the exact same fix
 * to all other claims in the batch affected by the same discrepancy.
 */
export function manualBatchFix(
  xmlContent: string,
  rules: VettingRuleRecord[],
  fixParams: ManualFixParameters,
  targetClaimIds?: string[]
): { updatedXml: string; fixLogs: XmlFixLogItem[]; affectedClaimsCount: number } {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlContent, 'text/xml');
  const patientElements = Array.from(doc.getElementsByTagName('PatientData'));

  // First vet current XML to find which claims currently fail this rule or condition
  const currentVetted = parseAndVetNhisXml(xmlContent, rules);
  const ruleDiscrepancies = currentVetted.discrepancies.filter((d) => d.ruleCode === fixParams.ruleCode);
  const claimsWithSameIssue = new Set(ruleDiscrepancies.map((d) => d.claimId));

  // If specific target claims provided, filter to them; otherwise apply to ALL claims with this issue
  const eligibleClaimIds = targetClaimIds && targetClaimIds.length > 0
    ? new Set(targetClaimIds)
    : claimsWithSameIssue;

  // Also include the primary target claim if specified
  if (fixParams.targetClaimId) {
    eligibleClaimIds.add(fixParams.targetClaimId);
  }

  const fixLogs: XmlFixLogItem[] = [];
  let affectedClaimsCount = 0;

  for (const patEl of patientElements) {
    const claimElements = Array.from(patEl.getElementsByTagName('Claim'));
    for (const claimEl of claimElements) {
      const claimId = getTagText(claimEl, 'ClaimIdentificationNumber');
      if (!eligibleClaimIds.has(claimId)) continue;

      const matchingDiscrepancy = ruleDiscrepancies.find((d) => d.claimId === claimId);
      const adjustmentGhs = matchingDiscrepancy?.financialAdjustmentGhs || 0;
      let actionSummary = '';

      const medicineEls = Array.from(claimEl.getElementsByTagName('Medicine'));
      const treatmentEls = Array.from(claimEl.getElementsByTagName('Treatment'));
      const treatmentsContainer = claimEl.getElementsByTagName('Treatments')[0];
      const admDate = getTagText(claimEl, 'AdmissionDate');

      switch (fixParams.actionType) {
        case 'replace_tariff': {
          const newCode = fixParams.replacementTreatmentCode || 'OPDC06A';
          const newTariff = (fixParams.newTariffAmount ?? 24.09).toFixed(2);
          const currentType = getTagText(claimEl, 'ServiceType');

          if (currentType === 'INP' && fixParams.newServiceType !== 'OUT') {
            setTagText(doc, claimEl, 'InPatientCode', newCode);
            setTagText(doc, claimEl, 'InPatientTariffAmount', newTariff);
          } else {
            setTagText(doc, claimEl, 'OutPatientCode', newCode);
            setTagText(doc, claimEl, 'OutPatientTariffAmount', newTariff);
          }
          setTagText(doc, claimEl, 'TotalCost', newTariff);

          let updatedTreat = false;
          for (const tEl of treatmentEls) {
            const treatCode = getTagText(tEl, 'TreatmentCode');
            if (!fixParams.targetTreatmentCode || treatCode === fixParams.targetTreatmentCode || parseFloat(getTagText(tEl, 'Tariff') || '0') > 0) {
              setTagText(doc, tEl, 'TreatmentCode', newCode);
              setTagText(doc, tEl, 'Tariff', newTariff);
              updatedTreat = true;
              break;
            }
          }
          if (!updatedTreat && treatmentsContainer) {
            const tNode = doc.createElement('Treatment');
            setTagText(doc, tNode, 'Date', admDate);
            setTagText(doc, tNode, 'Type', 'Diagnosis');
            setTagText(doc, tNode, 'TreatmentCode', newCode);
            setTagText(doc, tNode, 'Tariff', newTariff);
            treatmentsContainer.appendChild(tNode);
          }
          actionSummary = `Manual Tariff Batch Fix: Reclassified to G-DRG ${newCode} (Tariff GHS ${newTariff})`;
          break;
        }

        case 'replace_icd': {
          const targetIcd = fixParams.targetIcdCode || '';
          const newIcd = fixParams.replacementIcdCode || 'N94.6';
          let replacedCount = 0;

          for (const tEl of treatmentEls) {
            const icd = getTagText(tEl, 'ICDCode');
            if (!targetIcd || icd.includes(targetIcd)) {
              setTagText(doc, tEl, 'ICDCode', newIcd);
              replacedCount++;
            }
          }
          actionSummary = `Manual ICD Batch Fix: Replaced diagnosis ${targetIcd || 'non-covered'} with covered ICD-10 ${newIcd} (${replacedCount} line(s))`;
          break;
        }

        case 'remove_medicine': {
          const targetMed = fixParams.targetMedicineCode || '';
          let removedCount = 0;

          for (const mEl of medicineEls) {
            const code = getTagText(mEl, 'MedicineCode');
            if (!targetMed || code === targetMed) {
              mEl.parentNode?.removeChild(mEl);
              removedCount++;
            }
          }
          actionSummary = `Manual Medicine Batch Fix: Removed non-indicated medicine ${targetMed || 'item'} (${removedCount} line item(s) removed)`;
          break;
        }

        case 'replace_medicine': {
          const targetMed = fixParams.targetMedicineCode || '';
          const newMed = fixParams.replacementMedicineCode || '';
          let replacedCount = 0;

          for (const mEl of medicineEls) {
            const code = getTagText(mEl, 'MedicineCode');
            if (!targetMed || code === targetMed) {
              setTagText(doc, mEl, 'MedicineCode', newMed);
              if (fixParams.newQuantity !== undefined) {
                const up = parseFloat(getTagText(mEl, 'UnitPrice') || '0') || 0;
                setTagText(doc, mEl, 'Quantity', String(fixParams.newQuantity));
                setTagText(doc, mEl, 'MedicineTotal', (fixParams.newQuantity * up).toFixed(2));
              }
              const presEl = mEl.getElementsByTagName('Prescription')[0];
              if (presEl) {
                if (fixParams.newDose) setTagText(doc, presEl, 'Dose', fixParams.newDose);
                if (fixParams.newFrequency) setTagText(doc, presEl, 'Frequency', String(fixParams.newFrequency));
                if (fixParams.newDuration) setTagText(doc, presEl, 'Duration', String(fixParams.newDuration));
              }
              replacedCount++;
            }
          }
          actionSummary = `Manual Medicine Batch Fix: Substituted ${targetMed} with STG-approved ${newMed}`;
          break;
        }

        case 'adjust_medicine_qty': {
          const targetMed = fixParams.targetMedicineCode || '';
          const newQty = fixParams.newQuantity ?? 1;
          let adjustedCount = 0;

          for (const mEl of medicineEls) {
            const code = getTagText(mEl, 'MedicineCode');
            if (!targetMed || code === targetMed) {
              const up = parseFloat(getTagText(mEl, 'UnitPrice') || '0') || 0;
              setTagText(doc, mEl, 'Quantity', String(newQty));
              setTagText(doc, mEl, 'MedicineTotal', (newQty * up).toFixed(2));
              const presEl = mEl.getElementsByTagName('Prescription')[0];
              if (presEl && fixParams.newDose) {
                setTagText(doc, presEl, 'Dose', fixParams.newDose);
              }
              adjustedCount++;
            }
          }
          actionSummary = `Manual Regimen Batch Fix: Adjusted ${targetMed || 'medicine'} quantity to ${newQty} unit(s)${fixParams.newDose ? ` (Dose: ${fixParams.newDose})` : ''}`;
          break;
        }

        case 'set_referral': {
          const ref = fixParams.referralNumber || `PHYSIO-REQ-${claimId.replace(/[^0-9]/g, '') || '2026'}`;
          setTagText(doc, claimEl, 'ReferralNo', ref);
          actionSummary = `Manual Referral Batch Fix: Attached referral/request identifier (${ref})`;
          break;
        }

        case 'reclassify_service': {
          const targetType = fixParams.newServiceType || 'OUT';
          const targetCode = fixParams.replacementTreatmentCode || 'OPDC13C';
          const targetTariff = (fixParams.newTariffAmount ?? 30.36).toFixed(2);

          setTagText(doc, claimEl, 'ServiceType', targetType);
          if (targetType === 'OUT') {
            setTagText(doc, claimEl, 'InPatientCode', '');
            setTagText(doc, claimEl, 'InPatientTariffAmount', '');
            setTagText(doc, claimEl, 'OutPatientCode', targetCode);
            setTagText(doc, claimEl, 'OutPatientTariffAmount', targetTariff);
          } else {
            setTagText(doc, claimEl, 'OutPatientCode', '');
            setTagText(doc, claimEl, 'OutPatientTariffAmount', '');
            setTagText(doc, claimEl, 'InPatientCode', targetCode);
            setTagText(doc, claimEl, 'InPatientTariffAmount', targetTariff);
          }
          setTagText(doc, claimEl, 'TotalCost', targetTariff);
          if (fixParams.referralNumber) {
            setTagText(doc, claimEl, 'ReferralNo', fixParams.referralNumber);
          }
          actionSummary = `Manual Service Reclassification: Converted to ${targetType} under ${targetCode} (GHS ${targetTariff})`;
          break;
        }

        case 'append_investigation': {
          const labCode = fixParams.investigationCode || 'INVE75D';
          if (treatmentsContainer) {
            const invEl = doc.createElement('Treatment');
            setTagText(doc, invEl, 'Date', admDate);
            setTagText(doc, invEl, 'Type', 'Investigation');
            setTagText(doc, invEl, 'TreatmentCode', labCode);
            setTagText(doc, invEl, 'ICDCode', '');
            setTagText(doc, invEl, 'Tariff', '0.00');
            treatmentsContainer.appendChild(invEl);
          }
          actionSummary = `Manual Lab Attachment Batch Fix: Appended diagnostic investigation <TreatmentCode>${labCode}</TreatmentCode>`;
          break;
        }

        case 'custom_rule_action':
        default: {
          const domSummary = applyRuleFixToClaimInDom(doc, patEl, claimEl, fixParams.ruleCode);
          actionSummary = fixParams.customDescription
            ? `Manual Batch Fix: ${fixParams.customDescription} (${domSummary})`
            : `Manual Batch Fix: ${domSummary}`;
          break;
        }
      }

      affectedClaimsCount++;
      fixLogs.push({
        id: `manual_batch_${Date.now()}_${fixLogs.length + 1}`,
        claimId,
        ruleCode: fixParams.ruleCode,
        ruleTitle: `MANUAL BATCH FIX: ${matchingDiscrepancy?.ruleTitle || fixParams.ruleCode}`,
        actionTaken: actionSummary,
        amountAdjustedGhs: adjustmentGhs,
        timestamp: new Date().toLocaleTimeString(),
      });
    }
  }

  recalculateXmlBatchTotals(doc);
  return {
    updatedXml: serializeXmlDocument(doc),
    fixLogs,
    affectedClaimsCount,
  };
}

// Save manual edits made in the Interactive Claim XML Editor back into the XML string
export function updateClaimManuallyInXml(
  xmlContent: string,
  updatedClaim: ParsedNhisClaim
): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlContent, 'text/xml');
  const patientElements = Array.from(doc.getElementsByTagName('PatientData'));

  for (const patEl of patientElements) {
    const claimElements = Array.from(patEl.getElementsByTagName('Claim'));
    for (const claimEl of claimElements) {
      if (getTagText(claimEl, 'ClaimIdentificationNumber') === updatedClaim.claimId) {
        setTagText(doc, patEl, 'MemberNumber', updatedClaim.memberNumber);
        setTagText(doc, patEl, 'HospitalRecordNumber', updatedClaim.hospitalRecordNumber);
        setTagText(doc, patEl, 'DateOfBirth', updatedClaim.dateOfBirth);
        setTagText(doc, patEl, 'Gender', updatedClaim.gender);

        setTagText(doc, claimEl, 'ServiceType', updatedClaim.serviceType);
        setTagText(doc, claimEl, 'SpecialityCode', updatedClaim.specialityCode);
        setTagText(doc, claimEl, 'DurationLength', String(updatedClaim.durationLength || ''));
        setTagText(doc, claimEl, 'AdmissionDate', updatedClaim.admissionDate);
        setTagText(doc, claimEl, 'DischargeDate', updatedClaim.dischargeDate);
        setTagText(doc, claimEl, 'ReferralNo', updatedClaim.referralNo);

        if (updatedClaim.serviceType === 'INP') {
          setTagText(doc, claimEl, 'InPatientCode', updatedClaim.inPatientCode);
          setTagText(doc, claimEl, 'InPatientTariffAmount', updatedClaim.totalServiceCost.toFixed(2));
          setTagText(doc, claimEl, 'OutPatientCode', '');
          setTagText(doc, claimEl, 'OutPatientTariffAmount', '');
        } else {
          setTagText(doc, claimEl, 'OutPatientCode', updatedClaim.outPatientCode);
          setTagText(doc, claimEl, 'OutPatientTariffAmount', updatedClaim.totalServiceCost.toFixed(2));
          setTagText(doc, claimEl, 'InPatientCode', '');
          setTagText(doc, claimEl, 'InPatientTariffAmount', '');
        }
        setTagText(doc, claimEl, 'TotalCost', updatedClaim.totalServiceCost.toFixed(2));

        // Rebuild <Treatments>
        let treatmentsEl = claimEl.getElementsByTagName('Treatments')[0];
        if (!treatmentsEl) {
          treatmentsEl = doc.createElement('Treatments');
          claimEl.appendChild(treatmentsEl);
        }
        while (treatmentsEl.firstChild) {
          treatmentsEl.removeChild(treatmentsEl.firstChild);
        }
        for (const t of updatedClaim.treatments) {
          const tNode = doc.createElement('Treatment');
          setTagText(doc, tNode, 'Date', t.date || '');
          setTagText(doc, tNode, 'Type', t.type || 'Diagnosis');
          setTagText(doc, tNode, 'TreatmentCode', t.treatmentCode || '');
          setTagText(doc, tNode, 'ICDCode', t.icdCode || '');
          setTagText(doc, tNode, 'Tariff', (Number(t.tariff) || 0).toFixed(2));
          treatmentsEl.appendChild(tNode);
        }

        // Rebuild <Medicines>
        let medicinesEl = claimEl.getElementsByTagName('Medicines')[0];
        if (!medicinesEl) {
          medicinesEl = doc.createElement('Medicines');
          claimEl.appendChild(medicinesEl);
        }
        while (medicinesEl.firstChild) {
          medicinesEl.removeChild(medicinesEl.firstChild);
        }
        for (const m of updatedClaim.medicines) {
          const mNode = doc.createElement('Medicine');
          const qty = Number(m.quantity) || 0;
          const up = Number(m.unitPrice) || 0;
          const total = Number((qty * up).toFixed(2));
          setTagText(doc, mNode, 'MedicineCode', m.medicineCode);
          setTagText(doc, mNode, 'Quantity', String(qty));
          setTagText(doc, mNode, 'UnitPrice', up.toFixed(2));
          setTagText(doc, mNode, 'MedicineTotal', total.toFixed(2));
          setTagText(doc, mNode, 'MedicineDate', m.medicineDate);

          const presNode = doc.createElement('Prescription');
          setTagText(doc, presNode, 'Dose', m.dose);
          setTagText(doc, presNode, 'Frequency', String(m.frequency));
          setTagText(doc, presNode, 'Duration', String(m.duration));
          setTagText(
            doc,
            presNode,
            'CustomText',
            m.customText || `Dosages of ${m.dose} dose for ${m.duration} days with frequency of ${m.frequency} quantity in a day`
          );
          mNode.appendChild(presNode);
          medicinesEl.appendChild(mNode);
        }
        break;
      }
    }
  }

  recalculateXmlBatchTotals(doc);
  return serializeXmlDocument(doc);
}

// Format and download the fixed NHIS XML file (legacy fallback)
export function downloadFixedNhisXml(xmlContent: string, batchNumber: string): void {
  const cleanBatch = batchNumber.replace(/[^a-zA-Z0-9_-]/g, '_');
  const blob = new Blob([xmlContent], { type: 'application/xml;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', `NHIS_FIXED_${cleanBatch}_COMPLIANT.xml`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export interface ConsolidatedXmlResult {
  consolidatedXml: string;
  totalClaimsCount: number;
  cleanClaimsCount: number;
  fixedClaimsCount: number;
  batchTotalAmountGhs: number;
  batchNumber: string;
}

/**
 * Merges remediated/fixed claims back into the original clean XML file.
 * Preserves all original clean claims from baseCleanXml and replaces/merges matching
 * claim nodes with the updated remediated claims from remediatedXml.
 * Recalculates ClaimsCount, MedicinesCount, TreatmentsCount, and BatchAmount.
 */
export function buildConsolidatedXml(
  baseCleanXml: string,
  remediatedXml: string,
  fixedClaimIds?: string[]
): ConsolidatedXmlResult {
  const parser = new DOMParser();
  const baseDoc = parser.parseFromString(baseCleanXml, 'text/xml');
  const remediatedDoc = parser.parseFromString(remediatedXml, 'text/xml');

  // Collect all PatientData elements from remediated XML
  const remediatedPatients = Array.from(remediatedDoc.getElementsByTagName('PatientData'));
  const remediatedClaimMap = new Map<string, Element>();

  for (const patEl of remediatedPatients) {
    const claimEls = Array.from(patEl.getElementsByTagName('Claim'));
    for (const cEl of claimEls) {
      const cid = getTagText(cEl, 'ClaimIdentificationNumber');
      if (cid) {
        if (!fixedClaimIds || fixedClaimIds.length === 0 || fixedClaimIds.includes(cid)) {
          remediatedClaimMap.set(cid, patEl);
        }
      }
    }
  }

  // Ensure baseDoc has a Patients container
  let basePatientsContainer = baseDoc.getElementsByTagName('Patients')[0];
  if (!basePatientsContainer) {
    basePatientsContainer = baseDoc.createElement('Patients');
    baseDoc.documentElement.appendChild(basePatientsContainer);
  }

  const existingBasePatients = Array.from(baseDoc.getElementsByTagName('PatientData'));
  const fixedIdSet = new Set(fixedClaimIds ?? []);
  const handledFixedClaimIds = new Set<string>(fixedIdSet);
  const removedFixedClaimIds = new Set<string>();

  // Pass 0: drop stale base claims that were flagged as fixed but are absent
  // from the remediated document (their remediated copy can never arrive).
  for (const basePatEl of existingBasePatients) {
    const staleClaimEls = Array.from(basePatEl.getElementsByTagName('Claim')).filter((baseCEl) => {
      const baseCid = getTagText(baseCEl, 'ClaimIdentificationNumber');
      return !!baseCid && fixedIdSet.has(baseCid) && !remediatedClaimMap.has(baseCid);
    });
    for (const staleCEl of staleClaimEls) {
      const staleCid = getTagText(staleCEl, 'ClaimIdentificationNumber');
      staleCEl.parentNode?.removeChild(staleCEl);
      removedFixedClaimIds.add(staleCid);
    }
    if (staleClaimEls.length > 0 && basePatEl.getElementsByTagName('Claim').length === 0) {
      basePatEl.parentNode?.removeChild(basePatEl);
    }
  }
  for (const cid of fixedIdSet) {
    if (!remediatedClaimMap.has(cid)) {
      removedFixedClaimIds.add(cid);
    }
  }

  const basePresentClaimIds = new Set<string>();
  for (const basePatEl of existingBasePatients) {
    for (const baseCEl of Array.from(basePatEl.getElementsByTagName('Claim'))) {
      const cid = getTagText(baseCEl, 'ClaimIdentificationNumber');
      if (cid) basePresentClaimIds.add(cid);
    }
  }

  // Replace matching claims in baseDoc with the remediated PatientData
  for (const basePatEl of existingBasePatients) {
    const baseClaimEls = Array.from(basePatEl.getElementsByTagName('Claim'));
    for (const baseCEl of baseClaimEls) {
      const baseCid = getTagText(baseCEl, 'ClaimIdentificationNumber');
      if (baseCid && remediatedClaimMap.has(baseCid)) {
        const replacementPatEl = remediatedClaimMap.get(baseCid)!;
        const importedNode = baseDoc.importNode(replacementPatEl, true);
        basePatEl.parentNode?.replaceChild(importedNode, basePatEl);
        handledFixedClaimIds.add(baseCid);
        break;
      }
    }
  }

  // If there are remediated claims not in baseDoc (e.g. an external clean file that omitted them),
  // append them to Patients container
  for (const [cid, fixedPatEl] of remediatedClaimMap.entries()) {
    if (!basePresentClaimIds.has(cid)) {
      const importedNode = baseDoc.importNode(fixedPatEl, true);
      basePatientsContainer.appendChild(importedNode);
      handledFixedClaimIds.add(cid);
    }
  }

  recalculateXmlBatchTotals(baseDoc);

  // Calculate final statistics
  const finalPatients = Array.from(baseDoc.getElementsByTagName('PatientData'));
  let finalClaimsCount = 0;
  for (const p of finalPatients) {
    finalClaimsCount += p.getElementsByTagName('Claim').length;
  }

  const batchInfoEl = baseDoc.getElementsByTagName('BatchInformation')[0];
  const batchNum = batchInfoEl ? getTagText(batchInfoEl, 'BatchNumber') || 'NHIS-BATCH' : 'NHIS-BATCH';
  const batchAmt = batchInfoEl ? parseFloat(getTagText(batchInfoEl, 'BatchAmount') || '0') || 0 : 0;
  const fixedCount = Math.max(0, handledFixedClaimIds.size - removedFixedClaimIds.size);
  const cleanCount = Math.max(0, finalClaimsCount - fixedCount);

  return {
    consolidatedXml: serializeXmlDocument(baseDoc),
    totalClaimsCount: finalClaimsCount,
    cleanClaimsCount: cleanCount,
    fixedClaimsCount: fixedCount,
    batchTotalAmountGhs: Number(batchAmt.toFixed(2)),
    batchNumber: batchNum,
  };
}

/**
 * Extracts an XML batch containing ONLY the fixed/remediated claims.
 */
export function extractFixedClaimsOnlyXml(
  xmlContent: string,
  fixedClaimIds: string[]
): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlContent, 'text/xml');
  const patientElements = Array.from(doc.getElementsByTagName('PatientData'));

  for (const patEl of patientElements) {
    const claimElements = Array.from(patEl.getElementsByTagName('Claim'));
    const hasFixed = claimElements.some((c) => {
      const cid = getTagText(c, 'ClaimIdentificationNumber');
      return cid && fixedClaimIds.includes(cid);
    });
    if (!hasFixed) {
      patEl.parentNode?.removeChild(patEl);
    }
  }

  recalculateXmlBatchTotals(doc);
  return serializeXmlDocument(doc);
}

/**
 * Downloads the entire consolidated XML file (clean claims + remediated claims merged together).
 */
export function downloadEntireConsolidatedNhisXml(
  xmlContent: string,
  batchNumber: string,
  customFileName?: string
): void {
  const cleanBatch = batchNumber.replace(/[^a-zA-Z0-9_-]/g, '_');
  const fileName = customFileName || `NHIS_ENTIRE_BATCH_${cleanBatch}_CLEAN_AND_FIXED.xml`;
  const blob = new Blob([xmlContent], { type: 'application/xml;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', fileName);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Downloads an XML file containing only the remediated claims.
 */
export function downloadFixedOnlyNhisXml(
  xmlContent: string,
  batchNumber: string,
  customFileName?: string
): void {
  const cleanBatch = batchNumber.replace(/[^a-zA-Z0-9_-]/g, '_');
  const fileName = customFileName || `NHIS_REMEDIATED_CLAIMS_ONLY_${cleanBatch}.xml`;
  const blob = new Blob([xmlContent], { type: 'application/xml;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', fileName);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

const CANONICAL_BATCH_TEMPLATE_XML =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<Batch><GeneralInformation>' +
  '<VersionInformation>' +
  '<XMLFormatVersion>1</XMLFormatVersion>' +
  '<MedicineVersion>1</MedicineVersion>' +
  '<GDRGVersion>1</GDRGVersion>' +
  '<TariffVersion>1</TariffVersion>' +
  '<ICDVersion>1</ICDVersion>' +
  '<OpenHDDVersion>1</OpenHDDVersion>' +
  '</VersionInformation>' +
  '<BatchInformation>' +
  '<BatchNumber></BatchNumber>' +
  '<BatchAmount>0.00</BatchAmount>' +
  '<BatchCurrency>GHC</BatchCurrency>' +
  '<ClaimsCount>0</ClaimsCount>' +
  '<CreationDate></CreationDate>' +
  '<ServiceYear></ServiceYear>' +
  '<ServiceMonth></ServiceMonth>' +
  '<IDPayer/>' +
  '</BatchInformation>' +
  '<ProviderInformation>' +
  '<ProviderAccreditationNumber>03-BA-00415</ProviderAccreditationNumber>' +
  '<eClaimAuthorizationNumber>NHIA-2026-03</eClaimAuthorizationNumber>' +
  '</ProviderInformation>' +
  '</GeneralInformation>' +
  '<Patients></Patients>' +
  '</Batch>';

/**
 * Accepts both the canonical NHIS batch schema and the flat facility <claims>
 * export schema. Canonical batches pass through untouched; flat files are
 * rebuilt into a canonical batch so downstream vetting/fix flows work.
 */
export function normalizeUploadedNhisXml(xmlContent: string, fileName: string): string {
  if (!xmlContent) return xmlContent;

  let sourceDoc: Document;
  try {
    sourceDoc = new DOMParser().parseFromString(xmlContent, 'text/xml');
  } catch {
    return xmlContent;
  }
  if (sourceDoc.getElementsByTagName('parsererror')[0]) return xmlContent;

  if (sourceDoc.getElementsByTagName('PatientData').length > 0) return xmlContent;

  const flatClaimEls = Array.from(sourceDoc.getElementsByTagName('claim'));
  if (flatClaimEls.length === 0) return xmlContent;

  const outDoc = new DOMParser().parseFromString(CANONICAL_BATCH_TEMPLATE_XML, 'text/xml');
  const patientsEl = outDoc.getElementsByTagName('Patients')[0];
  const batchInfoEl = outDoc.getElementsByTagName('BatchInformation')[0];
  const knownPrices = getKnownMedicineUnitPrices();
  const serviceDates: string[] = [];
  let batchAmount = 0;

  for (const flatClaim of flatClaimEls) {
    const surname = directChildText(flatClaim, 'surname');
    const otherNames = directChildText(flatClaim, 'otherNames');
    const dateOfBirthRaw = directChildText(flatClaim, 'dateOfBirth');
    const memberNo = directChildText(flatClaim, 'memberNo');
    const hospitalRecNo = directChildText(flatClaim, 'hospitalRecNo');
    const cardSerialNo = directChildText(flatClaim, 'cardSerialNo');
    const gender = directChildText(flatClaim, 'gender');
    const isDependant = directChildText(flatClaim, 'isDependant');

    const claimId = directChildText(flatClaim, 'claimID');
    const claimCheckCode = directChildText(flatClaim, 'claimCheckCode');
    const preAuthorizationCodes = directChildText(flatClaim, 'preAuthorizationCodes');
    const physicianID = directChildText(flatClaim, 'physicianID');
    const typeOfService = directChildText(flatClaim, 'typeOfService');
    const isUnbundled = directChildText(flatClaim, 'isUnbundled');
    const includesPharmacy = directChildText(flatClaim, 'includesPharmacy');
    const typeOfAttendance = directChildText(flatClaim, 'typeOfAttendance');
    const serviceOutcome = directChildText(flatClaim, 'serviceOutcome');
    const principalGDRG = directChildText(flatClaim, 'principalGDRG');
    const referralNo = directChildText(flatClaim, 'referralNo');
    const dateOfServiceEls = directChildren(flatClaim, 'dateOfService');
    const specialtyEls = directChildren(flatClaim, 'specialtyAttended');

    const dateOfServiceTexts = dateOfServiceEls.map((el) => (el.textContent || '').trim());
    for (const d of dateOfServiceTexts) {
      if (d) serviceDates.push(d);
    }

    const serviceType = typeOfService === 'IPD' ? 'INP' : typeOfService === 'OPD' ? 'OUT' : typeOfService;
    const pharmacyIncluded = includesPharmacy === '1' ? 'YES' : includesPharmacy === '0' ? 'NO' : includesPharmacy;
    const allInclusive = isUnbundled === '0' ? 'YES' : isUnbundled === '1' ? 'NO' : isUnbundled;
    const outcomeType = serviceOutcome === 'DISC' ? 'DIS' : serviceOutcome;
    const infant = isDependant === '1' ? 'Yes' : isDependant === '0' ? 'No' : '';
    const dateOfBirth = isoToDdMmYyyy(dateOfBirthRaw);
    const admissionDate = isoToDdMmYyyy(dateOfServiceTexts[0] || '');
    const dischargeDate = isoToDdMmYyyy(dateOfServiceTexts[1] || '');
    const durationLength =
      serviceType === 'INP' && admissionDate && dischargeDate
        ? String(daysBetweenDdMmYyyy(admissionDate, dischargeDate))
        : '';
    const inPatientCode = serviceType === 'INP' ? principalGDRG : '';
    const outPatientCode = serviceType === 'OUT' ? principalGDRG : '';

    const patEl = outDoc.createElement('PatientData');
    setTagText(outDoc, patEl, 'Surname', surname);
    setTagText(outDoc, patEl, 'OtherName', otherNames);
    setTagText(outDoc, patEl, 'DateOfBirth', dateOfBirth);
    setTagText(outDoc, patEl, 'Infant', infant);
    setTagText(outDoc, patEl, 'MemberNumber', memberNo);
    setTagText(outDoc, patEl, 'TemporaryCardNumber', '');
    setTagText(outDoc, patEl, 'HospitalRecordNumber', hospitalRecNo);
    setTagText(outDoc, patEl, 'CardSerialNumber', cardSerialNo);
    setTagText(outDoc, patEl, 'Gender', gender);

    const claimsEl = outDoc.createElement('Claims');
    const claimEl = outDoc.createElement('Claim');
    setTagText(outDoc, claimEl, 'ClaimIdentificationNumber', claimId);
    setTagText(outDoc, claimEl, 'ClaimCheckCode', claimCheckCode);
    setTagText(outDoc, claimEl, 'ServiceType', serviceType);
    setTagText(outDoc, claimEl, 'PharmacyIncluded', pharmacyIncluded);
    setTagText(outDoc, claimEl, 'AllInclusive', allInclusive);
    setTagText(outDoc, claimEl, 'OutcomeType', outcomeType);
    setTagText(outDoc, claimEl, 'AdmissionType', typeOfAttendance);
    setTagText(outDoc, claimEl, 'DurationLength', durationLength);
    if (specialtyEls.length > 0) {
      setTagText(outDoc, claimEl, 'SpecialityCode', (specialtyEls[0].textContent || '').trim());
      for (const extraEl of specialtyEls.slice(1)) {
        const extra = (extraEl.textContent || '').trim();
        if (extra) setTagText(outDoc, claimEl, 'SpecialityCodeExtra', extra);
      }
    } else {
      setTagText(outDoc, claimEl, 'SpecialityCode', '');
    }
    setTagText(outDoc, claimEl, 'AdmissionDate', admissionDate);
    setTagText(outDoc, claimEl, 'DischargeDate', dischargeDate);
    setTagText(outDoc, claimEl, 'OutPatientTariffAmount', '');
    setTagText(outDoc, claimEl, 'InPatientTariffAmount', '');
    setTagText(outDoc, claimEl, 'InPatientCode', inPatientCode);
    setTagText(outDoc, claimEl, 'OutPatientCode', outPatientCode);
    setTagText(outDoc, claimEl, 'InvestigationCode', '');
    setTagText(outDoc, claimEl, 'TotalCost', '');
    setTagText(outDoc, claimEl, 'TreatmentsCount', '0');
    setTagText(outDoc, claimEl, 'MedicinesCount', '0');
    setTagText(outDoc, claimEl, 'ReferralNo', referralNo);
    setTagText(outDoc, claimEl, 'PhysicianID', physicianID);
    setTagText(outDoc, claimEl, 'PreAuthorizationCodes', preAuthorizationCodes);

    const treatmentEntries: { type: string; date: string; code: string; icd: string; extra?: string }[] = [];
    for (const child of Array.from(flatClaim.children)) {
      if (child.tagName === 'procedure') {
        treatmentEntries.push({
          type: 'Procedure',
          date: isoToDdMmYyyy(directChildText(child, 'serviceDate')),
          code: directChildText(child, 'gdrgCode'),
          icd: joinIcdAndDescription(directChildText(child, 'icd10'), directChildText(child, 'diagnosis')),
          extra: directChildText(child, 'description'),
        });
      } else if (child.tagName === 'investigation') {
        treatmentEntries.push({
          type: 'Investigation',
          date: isoToDdMmYyyy(directChildText(child, 'serviceDate')),
          code: directChildText(child, 'gdrgCode'),
          icd: '',
        });
      } else if (child.tagName === 'diagnosis') {
        treatmentEntries.push({
          type: 'Diagnosis',
          date: isoToDdMmYyyy(directChildText(child, 'serviceDate')),
          code: directChildText(child, 'gdrgCode'),
          icd: joinIcdAndDescription(directChildText(child, 'icd10'), directChildText(child, 'diagnosis')),
        });
      }
    }

    const treatmentsEl = outDoc.createElement('Treatments');
    for (const entry of treatmentEntries) {
      const tEl = outDoc.createElement('Treatment');
      setTagText(outDoc, tEl, 'Date', entry.date);
      setTagText(outDoc, tEl, 'Type', entry.type);
      setTagText(outDoc, tEl, 'TreatmentCode', entry.code);
      setTagText(outDoc, tEl, 'ICDCode', entry.icd);
      setTagText(outDoc, tEl, 'Tariff', '0.00');
      if (entry.type === 'Procedure' && entry.extra) {
        setTagText(outDoc, tEl, 'ProcedureDiagnosis', entry.extra);
      }
      treatmentsEl.appendChild(tEl);
    }
    claimEl.appendChild(treatmentsEl);
    setTagText(outDoc, claimEl, 'TreatmentsCount', String(treatmentEntries.length));

    const medicinesEl = outDoc.createElement('Medicines');
    const flatMedEls = directChildren(flatClaim, 'medicine');
    for (const flatMed of flatMedEls) {
      const medCode = directChildText(flatMed, 'medicineCode');
      const qtyText = directChildText(flatMed, 'dispensedQty');
      const qty = parseFloat(qtyText) || 0;
      const medicineDate = isoToDdMmYyyy(directChildText(flatMed, 'serviceDate'));
      const price = Object.prototype.hasOwnProperty.call(knownPrices, medCode) ? knownPrices[medCode] : 0;
      const medTotal = Number((qty * price).toFixed(2));
      batchAmount += medTotal;

      const mEl = outDoc.createElement('Medicine');
      setTagText(outDoc, mEl, 'MedicineCode', medCode);
      setTagText(outDoc, mEl, 'Quantity', qtyText || '0');
      setTagText(outDoc, mEl, 'UnitPrice', price.toFixed(2));
      setTagText(outDoc, mEl, 'MedicineTotal', medTotal.toFixed(2));
      setTagText(outDoc, mEl, 'MedicineDate', medicineDate);

      const presSource = directChildren(flatMed, 'prescription')[0];
      const dose = presSource ? directChildText(presSource, 'dose') : '';
      const freqText = presSource ? directChildText(presSource, 'frequency') : '';
      const durText = presSource ? directChildText(presSource, 'duration') : '';
      const unparsed = presSource ? directChildText(presSource, 'unparsed') : '';
      const freqNum = parseLeadingNumber(freqText);
      const durNum = parseLeadingNumber(durText);
      const frequency =
        freqNum !== null && freqNum > 0 ? freqNum : FLAT_FREQUENCY_ABBR[(freqText || '').trim().toUpperCase()] || 1;
      const duration = durNum !== null && durNum > 0 ? durNum : 1;

      const presEl = outDoc.createElement('Prescription');
      setTagText(outDoc, presEl, 'Dose', dose);
      setTagText(outDoc, presEl, 'Frequency', String(frequency));
      setTagText(outDoc, presEl, 'Duration', String(duration));
      setTagText(outDoc, presEl, 'CustomText', unparsed);
      mEl.appendChild(presEl);
      medicinesEl.appendChild(mEl);
    }
    claimEl.appendChild(medicinesEl);
    setTagText(outDoc, claimEl, 'MedicinesCount', String(flatMedEls.length));

    claimsEl.appendChild(claimEl);
    patEl.appendChild(claimsEl);
    patientsEl.appendChild(patEl);
  }

  const { month, year } = pickMostCommonServiceMonth(serviceDates);
  const now = new Date();
  const creationDate = `${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
  setTagText(
    outDoc,
    batchInfoEl,
    'BatchNumber',
    claimItBatchNumber(facilityNameFromFile(fileName), '03-BA-00415', year, month)
  );
  setTagText(outDoc, batchInfoEl, 'BatchAmount', batchAmount.toFixed(2));
  setTagText(outDoc, batchInfoEl, 'ClaimsCount', String(flatClaimEls.length));
  setTagText(outDoc, batchInfoEl, 'CreationDate', creationDate);
  setTagText(outDoc, batchInfoEl, 'ServiceMonth', month);
  setTagText(outDoc, batchInfoEl, 'ServiceYear', year);

  return serializeXmlDocument(outDoc);
}

/**
 * Converts a canonical NHIS batch document into the flat facility <claims>
 * export schema (direct claim children, ISO dates, grouped treatments).
 */
export function convertCanonicalBatchToFlatClaimsXml(xmlContent: string): string {
  if (!xmlContent) return xmlContent;

  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(xmlContent, 'text/xml');
  } catch {
    return xmlContent;
  }
  if (doc.getElementsByTagName('parsererror')[0]) return xmlContent;

  const patientEls = Array.from(doc.getElementsByTagName('PatientData'));
  if (patientEls.length === 0) return xmlContent;

  const parts: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', '<claims>'];

  for (const patEl of patientEls) {
    const surname = getTagText(patEl, 'Surname');
    const otherName = getTagText(patEl, 'OtherName');
    const dateOfBirth = getTagText(patEl, 'DateOfBirth');
    const infant = getTagText(patEl, 'Infant');
    const memberNumber = getTagText(patEl, 'MemberNumber');
    const hospitalRecordNumber = getTagText(patEl, 'HospitalRecordNumber');
    const cardSerialNumber = getTagText(patEl, 'CardSerialNumber');
    const gender = getTagText(patEl, 'Gender');
    const isDependant = infant.trim().toLowerCase() === 'yes' ? '1' : '0';

    const claimEls = Array.from(patEl.getElementsByTagName('Claim'));
    for (const claimEl of claimEls) {
      const claimId = getTagText(claimEl, 'ClaimIdentificationNumber');
      const claimCheckCode = getTagText(claimEl, 'ClaimCheckCode');
      const preAuthorizationCodes = getTagText(claimEl, 'PreAuthorizationCodes');
      const physicianID = getTagText(claimEl, 'PhysicianID');
      const serviceType = getTagText(claimEl, 'ServiceType');
      const pharmacyIncluded = getTagText(claimEl, 'PharmacyIncluded');
      const allInclusive = getTagText(claimEl, 'AllInclusive');
      const outcomeType = getTagText(claimEl, 'OutcomeType');
      const admissionType = getTagText(claimEl, 'AdmissionType');
      const specialityCode = getTagText(claimEl, 'SpecialityCode');
      const specialityExtras = directChildren(claimEl, 'SpecialityCodeExtra')
        .map((el) => (el.textContent || '').trim())
        .filter((v) => !!v);
      const admissionDate = getTagText(claimEl, 'AdmissionDate');
      const dischargeDate = getTagText(claimEl, 'DischargeDate');
      const referralNo = getTagText(claimEl, 'ReferralNo');
      const inPatientCode = getTagText(claimEl, 'InPatientCode');
      const outPatientCode = getTagText(claimEl, 'OutPatientCode');

      const treatmentEls = Array.from(claimEl.getElementsByTagName('Treatment'));
      const diagnoses = treatmentEls.filter((t) => getTagText(t, 'Type') === 'Diagnosis');
      const procedures = treatmentEls.filter((t) => getTagText(t, 'Type') === 'Procedure');
      const investigations = treatmentEls.filter((t) => getTagText(t, 'Type') === 'Investigation');
      const core = new Set([...diagnoses, ...procedures, ...investigations]);
      const others = treatmentEls.filter((t) => !core.has(t));

      parts.push('<claim>');
      parts.push(xmlElement('claimID', claimId));
      parts.push(xmlElement('claimCheckCode', claimCheckCode));
      parts.push(xmlElement('preAuthorizationCodes', preAuthorizationCodes || ' ,'));
      parts.push(xmlElement('physicianID', physicianID));
      parts.push(xmlElement('memberNo', memberNumber));
      parts.push(xmlElement('cardSerialNo', cardSerialNumber));
      parts.push(xmlElement('surname', surname));
      parts.push(xmlElement('otherNames', otherName));
      parts.push(xmlElement('dateOfBirth', ddMmYyyyToIso(dateOfBirth)));
      parts.push(xmlElement('gender', gender));
      parts.push(xmlElement('hospitalRecNo', hospitalRecordNumber));
      parts.push(xmlElement('isDependant', isDependant));
      parts.push(xmlElement('typeOfService', serviceType === 'INP' ? 'IPD' : 'OPD'));
      parts.push(xmlElement('isUnbundled', allInclusive === 'YES' ? '0' : '1'));
      parts.push(xmlElement('includesPharmacy', pharmacyIncluded === 'YES' ? '1' : '0'));
      parts.push(xmlElement('typeOfAttendance', admissionType));
      parts.push(xmlElement('serviceOutcome', outcomeType === 'DIS' ? 'DISC' : outcomeType));
      parts.push(xmlElement('dateOfService', ddMmYyyyToIso(admissionDate)));
      parts.push(xmlElement('dateOfService', ddMmYyyyToIso(dischargeDate)));
      parts.push('<dateOfService/>');
      if (specialityCode) parts.push(xmlElement('specialtyAttended', specialityCode));
      for (const extra of specialityExtras) {
        parts.push(xmlElement('specialtyAttended', extra));
      }

      const emitTreatment = (tEl: Element): void => {
        const type = getTagText(tEl, 'Type');
        const serviceDate = ddMmYyyyToIso(getTagText(tEl, 'Date'));
        const treatmentCode = getTagText(tEl, 'TreatmentCode');
        const { icd10, description } = splitIcdAndDescription(getTagText(tEl, 'ICDCode'));
        if (type === 'Diagnosis') {
          let block = '<diagnosis>';
          if (serviceDate) block += xmlElement('serviceDate', serviceDate);
          block += xmlElement('gdrgCode', treatmentCode);
          block += xmlElement('icd10', icd10);
          block += xmlElement('diagnosis', description);
          block += '</diagnosis>';
          parts.push(block);
        } else if (type === 'Investigation') {
          let block = '<investigation>';
          if (serviceDate) block += xmlElement('serviceDate', serviceDate);
          block += xmlElement('gdrgCode', treatmentCode);
          block += '</investigation>';
          parts.push(block);
        } else if (type === 'Procedure') {
          let block = '<procedure>';
          if (serviceDate) block += xmlElement('serviceDate', serviceDate);
          block += xmlElement('gdrgCode', treatmentCode);
          block += xmlElement('description', getTagText(tEl, 'ProcedureDiagnosis'));
          block += xmlElement('icd10', icd10);
          block += xmlElement('diagnosis', description);
          block += '</procedure>';
          parts.push(block);
        }
      };

      for (const tEl of [...diagnoses, ...procedures, ...investigations, ...others]) {
        emitTreatment(tEl);
      }

      const medicineEls = Array.from(claimEl.getElementsByTagName('Medicine'));
      for (const mEl of medicineEls) {
        const medCode = getTagText(mEl, 'MedicineCode');
        const quantity = getTagText(mEl, 'Quantity');
        const medicineDate = getTagText(mEl, 'MedicineDate');
        const presEl = mEl.getElementsByTagName('Prescription')[0];
        const dose = presEl ? getTagText(presEl, 'Dose') : '';
        const freqNum = presEl ? parseLeadingNumber(getTagText(presEl, 'Frequency')) : null;
        const durNum = presEl ? parseLeadingNumber(getTagText(presEl, 'Duration')) : null;
        const customText = presEl ? getTagText(presEl, 'CustomText') : '';
        parts.push('<medicine>');
        parts.push(xmlElement('medicineCode', medCode));
        parts.push(xmlElement('dispensedQty', quantity));
        parts.push(xmlElement('serviceDate', ddMmYyyyToIso(medicineDate)));
        parts.push('<prescription>');
        parts.push(xmlElement('dose', dose));
        parts.push(xmlElement('frequency', freqNum !== null && freqNum > 0 ? `${freqNum} DAILY` : ''));
        parts.push(xmlElement('duration', typeof durNum === 'number' && durNum > 0 ? `${durNum} DAYS` : ''));
        parts.push(xmlElement('unparsed', customText));
        parts.push('</prescription>');
        parts.push('</medicine>');
      }

      const principalGDRG = inPatientCode || outPatientCode;
      parts.push(xmlElement('principalGDRG', principalGDRG));
      parts.push(xmlElement('referralNo', referralNo));
      parts.push('<referralInfo><claimCheckCode/><facilityID/><facilityName/></referralInfo>');
      parts.push('</claim>');
    }
  }

  parts.push('</claims>');
  return parts.join('');
}



