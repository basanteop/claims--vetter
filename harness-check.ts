// @ts-nocheck
import './harness-globals';
import * as fs from 'node:fs';
import {
  normalizeUploadedNhisXml,
  parseAndVetNhisXml,
  fixAllDiscrepanciesInXml,
  buildConsolidatedXml,
  convertCanonicalBatchToFlatClaimsXml,
  countXmlClaims,
  extractFixedClaimsOnlyXml,
} from './src/services/vettingEngine';
import { DEFAULT_PDF_VETTING_RULES, ATTACHED_NHIS_XML_BATCH } from './src/data/sampleNhisData';

const AUG = 'C:\\Users\\IT PC 2\\Downloads\\NHIS_CLA2610151000456.xml';
const PART = 'C:\\Users\\IT PC 2\\Downloads\\NHIS_CLA2610151000456_part_1_part_2.xml';

const TARGET_BREAKDOWN: Record<string, number> = {
  // NHIS-R03 target = 57: 77 pre-corruption baseline minus 19 sequential-refill
  // repeat-course flags removed 2026-10-29 (a repeat oral course is no longer
  // flagged when its start date falls after the earlier course's start+duration)
  // and minus 1 same-date line that had been double-flagged by both checks.
  // NHIS-R11 target = 9: 29 pre-change flags minus the 20 removed by the
  // strength-aware expected-quantity calculation (2026-11-02) — expected units
  // now = ceil(dose / unit strength) x frequency x duration for the spec'd
  // drugs (AMOXICCA1/CEFUROTA2/CLARITCA1 250mg, CIPROFIN1 200mg, CLINDAIN1
  // 300mg): CLA-233211's 112 tablets = 4 x 14 x 2 is correct supply.
  'NHIS-R14': 37, 'NHIS-R03': 57, 'NHIS-R04': 77,
  // NHIS-R11 target = 18: 9 + 9 new Artesunate injection over-supply flags
  // (ARTESUIN3 x7, ARTESUIN1 x1, ARTESUIN2 x1 — qty 3-4 vs strength-adjusted
  // expected 1; NHIA May 2026 "30 vials instead of 3"). Diclofenac Gel /
  // Hydrocortisone extensions measured 0 hits on the August file.
  'NHIS-R11': 18, 'NHIS-R10': 76,
  'NHIS-R19': 22, 'NHIS-R05': 65, 'NHIS-R09': 357,
  // NHIS-R13 target = 74: 1 methyldopa + 68 antibiotic-without-infection
  // (NHIA Mar/Jul 2026 — flagged once per claim) + 4 Metformin without
  // E08–E13 diabetes dx + 1 antimalarial without malaria dx (NHIA Feb 2026).
  'NHIS-R13': 74, 'NHIS-R01': 17,
  // NHIS-R07 target = 457: 1077 pre-corruption baseline minus 505 visits
  // absorbed by the structured programme allowances (2026-10-28/30: back pain 81,
  // post-surgery follow-up 72, CVA/stroke 54, cerebral palsy 35, extremity
  // joint pain 25, fractures 6, head & spinal cord injury 3, burns 1, change of
  // dressing 236, change of catheter 1), plus 2 flags newly in scope after
  // NHIS-R06 stopped swallowing the OPDC06A+OPDC02A members (2026-11-02),
  // minus 117 absorbed by the five new chronic-diagnosis allowances
  // (2026-11-14: myalgia 52, spondylosis 29, delayed milestone 10, Erb palsy
  // 24, osteoarthritis 3 — 118 claim matches, one claim carries two groups).
  // NHIS-R06 target = 0: no longer flags OPDC06A + OPDC02A (Antenatal
  // Screening) — legitimate multiple attendance per auditor instruction.
  'NHIS-R12': 1, 'NHIS-R02': 12, 'NHIS-R16': 2, 'NHIS-R07': 457,
  // NHIS-R18 target = 16: month-grouping bug fix (Dec 2026) had 0 impact on
  // the all-August file — every member's ANC visits fall in the same month.
  'NHIS-R18': 16,
  'NHIS-R06': 0,
  // NHIS-R17 target = 10: 3 identical-G-DRG duplicates + 7 new incompatible
  // same-date G-DRG flags (first claim of the date stands; OPDC06A+OPDC02A
  // exempt — NHIA Jan 2026 DUPLICATION OF CLAIMS).
  'NHIS-R17': 10,
  // NHIS-R15 target = 7: 3 MEDI03A→MEDI02A simple-diabetes + 1 MEDI30A→MEDI31A
  // pneumonia + 3 PAED38C→PAED39C sepsis/UTI wrong-tariff pairs (NHIA Feb–Jul
  // 2026 reports; PAED37C/PAED06C malaria pairs measured 0 hits).
  'NHIS-R15': 7,
  // NHIS-R20 target = 1: new MULTIPLE POSTNATAL VISIT rule (NHIA Mar 2026 —
  // 1 claim affected, GHS 12).
  'NHIS-R20': 1,
};

function diffMap(actual: Record<string, number>, target: Record<string, number>): string[] {
  const out: string[] = [];
  const keys = new Set([...Object.keys(actual), ...Object.keys(target)]);
  for (const k of Array.from(keys).sort()) {
    const a = actual[k] || 0;
    const t = target[k] || 0;
    if (a !== t) out.push(`${k}: actual=${a} target=${t} delta=${a - t}`);
  }
  return out;
}

function breakdownOf(result: any): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of result.ruleBreakdown) out[r.ruleCode] = r.affectedClaimsCount;
  return out;
}

function perRuleDisc(result: any): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of result.discrepancies) out[d.ruleCode] = (out[d.ruleCode] || 0) + 1;
  return out;
}

function main(): void {
  // ---------- Stage 1: August baseline ----------
  const augRaw = fs.readFileSync(AUG, 'utf8');
  const augNorm = normalizeUploadedNhisXml(augRaw, 'NHIS_CLA2610151000456.xml');
  const augClaims = countXmlClaims(augNorm);
  const vet = parseAndVetNhisXml(augNorm, DEFAULT_PDF_VETTING_RULES);

  console.log('=== AUGUST ===');
  console.log('claims:', vet.parsedClaimsCount, '(countXmlClaims:', augClaims + ') target: 5712');
  console.log('flags:', vet.discrepancies.length, '(unique flagged claims:', vet.flaggedClaimsCount + ') target: 1306');
  const bd = breakdownOf(vet);
  const prd = perRuleDisc(vet);
  console.log('breakdown affectedClaims:', JSON.stringify(bd));
  console.log('breakdown discrepancyCounts:', JSON.stringify(prd));
  const d1 = diffMap(bd, TARGET_BREAKDOWN);
  const d2 = diffMap(prd, TARGET_BREAKDOWN);
  console.log('diff vs target (affectedClaims):', d1.length ? d1.join('\n  ') : 'EXACT MATCH');
  console.log('diff vs target (discrepancyCounts):', d2.length ? d2.join('\n  ') : 'EXACT MATCH');
}

try {
  main();
} catch (err: any) {
  console.error('HARNESS ERROR:', err?.stack || err);
  process.exitCode = 1;
}
