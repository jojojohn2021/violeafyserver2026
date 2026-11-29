import type { AIHealthBenefit } from '../types';

/**
 * Shared structured builders for Section 3:
 * 1. Health Benefits (6 numbered titled points: "Title: Description")
 * 2. Nutritional Information (FSSAI Nutritional Facts table: Serving Size, Serving per pack,
 *    per 100 g, per serving, %RDA (per serve) across the 11 standard nutrient rows + RDA footnote)
 * 3. Safety Precautions (Important + titled bullet points + closing disclaimer)
 */

export interface NutritionalFactRow {
  nutrient: string;
  indent?: 0 | 1 | 2;
  per100g: string;
  perServing: string;
  rdaPerServe: string;
}

export interface NutritionalFactsTable {
  servingSize: string;
  servingPerPack: string;
  rows: NutritionalFactRow[];
  footnote: string;
}

export const DEFAULT_NUTRITIONAL_FOOTNOTE =
  '*The % of RDA (Recommended Dietary Allowance) calculated on the basis of 2000 Kcal energy requirement for an average adult.';

const NUTRIENT_INDENT_MAP: Record<string, 0 | 1 | 2> = {
  'energy (kcal)': 0,
  'total fat (g)': 0,
  'saturated fat (g)': 1,
  'trans fat (g) #nmt': 1,
  'cholesterol (mg)': 0,
  'sodium (mg)': 0,
  'total carbohydrates (g)': 0,
  'dietary fiber (g)': 1,
  'total sugar (g)': 1,
  'added sugar (g)': 2,
  'protein (g)': 0,
};

function isAmlaProduct(productName: string): boolean {
  return /\b(amla|nellikk?a|amalaki|gooseberry)\b/i.test(productName);
}

function isSweetOrCandyProduct(productName: string): boolean {
  return /\b(sweet|candy|sugar|coated|honey|jaggery|murabba)\b/i.test(productName);
}

function isHouseholdProduct(productName: string): boolean {
  return /cleaner|detergent|repellent|dishwash|handwash|perfume|floor/i.test(productName);
}

function isOilOrGheeProduct(productName: string): boolean {
  return /\b(oil|ghee|butter)\b/i.test(productName) && !/\bchips\b/i.test(productName);
}

function isChipsOrSnackProduct(productName: string): boolean {
  return /\b(chips|roasted|fryums|mixture|murukku|snack|namkeen|crackers)\b/i.test(productName);
}

function isNutOrSeedProduct(productName: string): boolean {
  return /\b(almond|cashew|pistachio|walnut|peanut|badam|kaju|nut|flax|chia|sesame|pumpkin seed|sunflower seed)\b/i.test(
    productName
  );
}

function isGrainOrFlourProduct(productName: string): boolean {
  return /\b(flour|atta|rice|millet|ragi|oats|puttu|podi|grain|dal|lentil|pulses|chana|moong)\b/i.test(
    productName
  );
}

function formatNum(n: number): string {
  return Number.isFinite(n) ? n.toFixed(2) : '0.00';
}

function buildRowsFromPer100g(params: {
  servingSizeGrams: number;
  packSizeGrams: number;
  energy: number;
  totalFat: number;
  saturatedFat: number;
  transFatText?: string;
  cholesterolText?: string;
  sodiumMg: number;
  totalCarbs: number;
  dietaryFiber: number;
  totalSugar: number;
  addedSugar: number;
  protein: number;
}): NutritionalFactsTable {
  const factor = params.servingSizeGrams / 100;
  const perServingVal = (v: number) => v * factor;

  const totalFatServe = perServingVal(params.totalFat);
  const satFatServe = perServingVal(params.saturatedFat);
  const sodiumServe = perServingVal(params.sodiumMg);
  const carbsServe = perServingVal(params.totalCarbs);
  const fiberServe = perServingVal(params.dietaryFiber);
  const sugarServe = perServingVal(params.totalSugar);
  const addedSugarServe = perServingVal(params.addedSugar);
  const proteinServe = perServingVal(params.protein);

  const servingPerPackNum = params.packSizeGrams / params.servingSizeGrams;
  const servingPerPack = `Approx ${Number(servingPerPackNum.toFixed(1))}`;

  const transPer100 = params.transFatText || '<0.1';
  const transServe =
    transPer100.startsWith('<') && Number.isFinite(Number(transPer100.slice(1)))
      ? `<${Number((Number(transPer100.slice(1)) * factor).toFixed(2))}`
      : formatNum(perServingVal(Number(transPer100) || 0));

  const cholPer100 = params.cholesterolText || '<1.0';
  const cholServe =
    cholPer100.startsWith('<') && Number.isFinite(Number(cholPer100.slice(1)))
      ? `<${Number((Number(cholPer100.slice(1)) * factor).toFixed(2))}`
      : formatNum(perServingVal(Number(cholPer100) || 0));

  return {
    servingSize: `${params.servingSizeGrams}g`,
    servingPerPack,
    rows: [
      {
        nutrient: 'Energy (kcal)',
        indent: 0,
        per100g: formatNum(params.energy),
        perServing: formatNum(perServingVal(params.energy)),
        rdaPerServe: '-',
      },
      {
        nutrient: 'Total Fat (g)',
        indent: 0,
        per100g: formatNum(params.totalFat),
        perServing: formatNum(totalFatServe),
        rdaPerServe: formatNum((totalFatServe / 78) * 100),
      },
      {
        nutrient: 'Saturated fat (g)',
        indent: 1,
        per100g: formatNum(params.saturatedFat),
        perServing: formatNum(satFatServe),
        rdaPerServe: formatNum((satFatServe / 20) * 100),
      },
      {
        nutrient: 'Trans Fat (g) #NMT',
        indent: 1,
        per100g: transPer100,
        perServing: transServe,
        rdaPerServe: '-',
      },
      {
        nutrient: 'Cholesterol (mg)',
        indent: 0,
        per100g: cholPer100,
        perServing: cholServe,
        rdaPerServe: '-',
      },
      {
        nutrient: 'Sodium (mg)',
        indent: 0,
        per100g: formatNum(params.sodiumMg),
        perServing: formatNum(sodiumServe),
        rdaPerServe: formatNum((sodiumServe / 2300) * 100),
      },
      {
        nutrient: 'Total Carbohydrates (g)',
        indent: 0,
        per100g: formatNum(params.totalCarbs),
        perServing: formatNum(carbsServe),
        rdaPerServe: formatNum((carbsServe / 275) * 100),
      },
      {
        nutrient: 'Dietary fiber (g)',
        indent: 1,
        per100g: formatNum(params.dietaryFiber),
        perServing: formatNum(fiberServe),
        rdaPerServe: formatNum((fiberServe / 30) * 100),
      },
      {
        nutrient: 'Total sugar (g)',
        indent: 1,
        per100g: formatNum(params.totalSugar),
        perServing: formatNum(sugarServe),
        rdaPerServe: formatNum((sugarServe / 50) * 100),
      },
      {
        nutrient: 'Added Sugar (g)',
        indent: 2,
        per100g: formatNum(params.addedSugar),
        perServing: formatNum(addedSugarServe),
        rdaPerServe: formatNum((addedSugarServe / 50) * 100),
      },
      {
        nutrient: 'Protein (g)',
        indent: 0,
        per100g: formatNum(params.protein),
        perServing: formatNum(proteinServe),
        rdaPerServe: formatNum((proteinServe / 50) * 100),
      },
    ],
    footnote: DEFAULT_NUTRITIONAL_FOOTNOTE,
  };
}

export function buildStructuredNutritionalFactsTable(productName: string): NutritionalFactsTable {
  const cleanName = String(productName || 'This product').trim();

  if (isOilOrGheeProduct(cleanName)) {
    return buildRowsFromPer100g({
      servingSizeGrams: 15,
      packSizeGrams: 500,
      energy: 899.0,
      totalFat: 99.8,
      saturatedFat: 14.5,
      sodiumMg: 0.0,
      totalCarbs: 0.0,
      dietaryFiber: 0.0,
      totalSugar: 0.0,
      addedSugar: 0.0,
      protein: 0.0,
    });
  }

  if (isChipsOrSnackProduct(cleanName)) {
    return buildRowsFromPer100g({
      servingSizeGrams: 30,
      packSizeGrams: 250,
      energy: 518.0,
      totalFat: 28.4,
      saturatedFat: 18.2,
      sodiumMg: 210.0,
      totalCarbs: 62.5,
      dietaryFiber: 5.4,
      totalSugar: 2.8,
      addedSugar: 0.0,
      protein: 3.1,
    });
  }

  if (isAmlaProduct(cleanName)) {
    const sweet = isSweetOrCandyProduct(cleanName);
    return buildRowsFromPer100g({
      servingSizeGrams: 20,
      packSizeGrams: 200,
      energy: sweet ? 324.0 : 258.0,
      totalFat: 0.5,
      saturatedFat: 0.1,
      sodiumMg: 12.0,
      totalCarbs: sweet ? 78.5 : 59.4,
      dietaryFiber: sweet ? 6.2 : 14.8,
      totalSugar: sweet ? 56.0 : 12.5,
      addedSugar: sweet ? 44.0 : 0.0,
      protein: 1.8,
    });
  }

  if (isNutOrSeedProduct(cleanName)) {
    return buildRowsFromPer100g({
      servingSizeGrams: 30,
      packSizeGrams: 250,
      energy: 579.0,
      totalFat: 49.9,
      saturatedFat: 3.8,
      sodiumMg: 1.0,
      totalCarbs: 21.6,
      dietaryFiber: 12.5,
      totalSugar: 4.4,
      addedSugar: 0.0,
      protein: 21.2,
    });
  }

  if (isGrainOrFlourProduct(cleanName)) {
    return buildRowsFromPer100g({
      servingSizeGrams: 60,
      packSizeGrams: 500,
      energy: 364.0,
      totalFat: 1.8,
      saturatedFat: 0.38,
      sodiumMg: 5.93,
      totalCarbs: 74.2,
      dietaryFiber: 10.5,
      totalSugar: 2.1,
      addedSugar: 0.0,
      protein: 12.4,
    });
  }

  // Default for spices, botanicals, herbs, powders & natural foods
  return buildRowsFromPer100g({
    servingSizeGrams: 10,
    packSizeGrams: 100,
    energy: 325.0,
    totalFat: 4.2,
    saturatedFat: 0.9,
    sodiumMg: 24.0,
    totalCarbs: 64.8,
    dietaryFiber: 18.6,
    totalSugar: 3.2,
    addedSugar: 0.0,
    protein: 8.4,
  });
}

export function serializeNutritionalFactsTable(table: NutritionalFactsTable): string {
  const lines: string[] = [
    'Nutritional Facts',
    `Serving Size: ${table.servingSize || '30g'} | Serving per pack: ${table.servingPerPack || 'Approx 10'}`,
    'Nutrient\tper 100 g\tper serving\t%RDA (per serve)',
  ];

  for (const row of table.rows) {
    const indentSpaces = row.indent === 2 ? '    ' : row.indent === 1 ? '  ' : '';
    lines.push(
      `${indentSpaces}${row.nutrient.trim()}\t${row.per100g || '-'}\t${row.perServing || '-'}\t${row.rdaPerServe || '-'}`
    );
  }

  lines.push('');
  lines.push(table.footnote || DEFAULT_NUTRITIONAL_FOOTNOTE);
  return lines.join('\n');
}

export function parseNutritionalFactsTable(
  text: string | undefined,
  productName: string
): NutritionalFactsTable {
  const fallback = buildStructuredNutritionalFactsTable(productName);
  if (!text || !text.trim()) {
    return fallback;
  }

  const lines = text.split(/\r?\n/);
  let servingSize = fallback.servingSize;
  let servingPerPack = fallback.servingPerPack;
  let footnote = fallback.footnote;
  const parsedRows: NutritionalFactRow[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (/^nutritional\s+facts$/i.test(trimmed)) continue;

    if (/^serving\s*size\s*:/i.test(trimmed)) {
      const sizeMatch = trimmed.match(/serving\s*size\s*:\s*([^|]+)/i);
      const packMatch = trimmed.match(/serving\s*per\s*pack\s*:\s*(.+)$/i);
      if (sizeMatch) servingSize = sizeMatch[1].trim();
      if (packMatch) servingPerPack = packMatch[1].trim();
      continue;
    }

    if (/^nutrient\s*\t/i.test(trimmed) || /^per\s*100\s*g/i.test(trimmed)) continue;

    if (trimmed.startsWith('*') || /recommended\s+dietary\s+allowance/i.test(trimmed)) {
      footnote = trimmed;
      continue;
    }

    const parts = rawLine.split('\t');
    if (parts.length >= 4) {
      const rawName = parts[0];
      const leadingSpaces = rawName.length - rawName.trimStart().length;
      const cleanNutrient = rawName.trim();
      const mappedIndent = NUTRIENT_INDENT_MAP[cleanNutrient.toLowerCase()];
      const indent: 0 | 1 | 2 =
        mappedIndent !== undefined
          ? mappedIndent
          : leadingSpaces >= 4
          ? 2
          : leadingSpaces >= 2
          ? 1
          : 0;

      parsedRows.push({
        nutrient: cleanNutrient,
        indent,
        per100g: (parts[1] || '').trim() || '-',
        perServing: (parts[2] || '').trim() || '-',
        rdaPerServe: (parts[3] || '').trim() || '-',
      });
    }
  }

  if (parsedRows.length === 0) {
    return fallback;
  }

  return {
    servingSize,
    servingPerPack,
    rows: parsedRows,
    footnote,
  };
}

export function buildStructuredHealthBenefits(productName: string): AIHealthBenefit[] {
  const cleanName = String(productName || 'This product').trim();
  if (isHouseholdProduct(cleanName)) {
    return [];
  }

  if (isAmlaProduct(cleanName)) {
    return [
      {
        claim:
          'Rich in antioxidants: Amla contains polyphenols, flavonoids and other antioxidant compounds that help protect cells against oxidative stress.',
        evidence_level: 'nutritional',
        reference_ids: ['REF-1'],
        review_status: 'pending_review',
      },
      {
        claim:
          'Supports immunity: Amla naturally contains vitamin C, although drying and processing can significantly reduce its content.',
        evidence_level: 'nutritional',
        reference_ids: ['REF-1'],
        review_status: 'pending_review',
      },
      {
        claim:
          'Digestive health: Traditionally used to support digestion. Its fibre content may help maintain bowel regularity.',
        evidence_level: 'traditional_use',
        reference_ids: ['REF-1', 'REF-2'],
        review_status: 'pending_review',
      },
      {
        claim:
          'Heart health: Amla polyphenols have been studied for their potential role in supporting healthy cholesterol and cardiovascular health.',
        evidence_level: 'preliminary_study',
        reference_ids: ['REF-1'],
        review_status: 'pending_review',
      },
      {
        claim:
          'Skin and hair health: Its antioxidant nutrients contribute to general skin and tissue health.',
        evidence_level: 'traditional_use',
        reference_ids: ['REF-1'],
        review_status: 'pending_review',
      },
      {
        claim:
          'Traditional Ayurvedic use: Amla is traditionally used as a rejuvenating fruit (Rasayana) in Ayurveda.',
        evidence_level: 'traditional_use',
        reference_ids: ['REF-1', 'REF-2'],
        review_status: 'pending_review',
      },
    ];
  }

  return [
    {
      claim: `Rich in antioxidants: ${cleanName} naturally contains polyphenols, flavonoids and botanical antioxidant compounds that help protect cells against oxidative stress.`,
      evidence_level: 'nutritional',
      reference_ids: ['REF-1'],
      review_status: 'pending_review',
    },
    {
      claim: `Supports immunity: ${cleanName} provides natural phytonutrients and micronutrients that support everyday immune resilience as part of a balanced diet.`,
      evidence_level: 'nutritional',
      reference_ids: ['REF-1'],
      review_status: 'pending_review',
    },
    {
      claim: `Digestive health: Traditionally used to support healthy digestion. Its natural dietary fibre and aromatic compounds may help maintain bowel regularity.`,
      evidence_level: 'traditional_use',
      reference_ids: ['REF-1', 'REF-2'],
      review_status: 'pending_review',
    },
    {
      claim: `Heart and metabolic health: Plant polyphenols in ${cleanName} have been studied for their potential role in supporting healthy lipid balance and cardiovascular wellness.`,
      evidence_level: 'preliminary_study',
      reference_ids: ['REF-1'],
      review_status: 'pending_review',
    },
    {
      claim: `Skin and tissue health: Its natural antioxidant nutrients and trace minerals contribute to general skin, hair and tissue health.`,
      evidence_level: 'traditional_use',
      reference_ids: ['REF-1'],
      review_status: 'pending_review',
    },
    {
      claim: `Traditional Ayurvedic use: ${cleanName} is traditionally valued in Ayurveda and Indian culinary heritage for supporting everyday vitality and seasonal balance.`,
      evidence_level: 'traditional_use',
      reference_ids: ['REF-1', 'REF-2'],
      review_status: 'pending_review',
    },
  ];
}

export function buildStructuredNutritionalInformation(productName: string): string {
  const cleanName = String(productName || 'This product').trim();
  if (isHouseholdProduct(cleanName)) {
    return 'Not applicable for household care products.';
  }
  return serializeNutritionalFactsTable(buildStructuredNutritionalFactsTable(cleanName));
}

export function buildStructuredSafetyPrecautionsText(productName: string): string {
  const cleanName = String(productName || 'This product').trim();
  if (isHouseholdProduct(cleanName)) {
    return [
      'Important',
      '- External use only: Keep out of reach of children and pets.',
      '- Eye and skin contact: Avoid direct contact with eyes; rinse thoroughly with water if contact occurs.',
      '- Storage: Store tightly closed away from heat and food items.',
    ].join('\n');
  }

  if (isAmlaProduct(cleanName)) {
    return [
      'Important',
      '- Diabetes: Sweet-coated amla can contain considerable added sugar. People with diabetes should limit portions and check the nutrition label.',
      '- Excessive consumption: May cause stomach discomfort, acidity or loose stools in some people.',
      '- Blood-thinning medicines: Amla extracts may affect platelet activity. People taking anticoagulant or antiplatelet medicines should consult their doctor before regular medicinal use.',
      '- Blood sugar medication: Amla may influence blood glucose; monitor levels if consuming it regularly alongside diabetes medication.',
      '- Dental health: Frequent consumption of sugary, acidic candy can contribute to tooth decay.',
      '- Pregnancy and breastfeeding: Normal food quantities are different from concentrated medicinal supplements; seek medical advice before using high-dose amla preparations.',
      'These precautions are particularly relevant to concentrated extracts and supplements, not necessarily occasional food consumption',
    ].join('\n');
  }

  const sweetProduct = isSweetOrCandyProduct(cleanName);
  return [
    'Important',
    `- Diabetes: ${sweetProduct ? `${cleanName} can contain considerable added sugar. People with diabetes should limit portions and check the nutrition label.` : `Monitor portion sizes and check the nutrition label if you are managing blood glucose levels.`}`,
    `- Excessive consumption: May cause stomach discomfort, acidity or loose stools in some people.`,
    `- Blood-thinning medicines: Concentrated botanical extracts may interact with platelet activity. People taking anticoagulant or antiplatelet medicines should consult their doctor before regular medicinal use.`,
    `- Blood sugar medication: Regular high-dose consumption may influence blood glucose; monitor levels if taking diabetes medication.`,
    `- Allergies & sensitivities: Check the ingredient label for potential botanical allergens before use.`,
    `- Pregnancy and breastfeeding: Normal food quantities are different from concentrated medicinal supplements; seek medical advice before using high-dose ${cleanName} preparations.`,
    'These precautions are particularly relevant to concentrated extracts and supplements, not necessarily occasional food consumption',
  ].join('\n');
}

export function safetyPrecautionsTextToLines(text: string): string[] {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function formatSafetyPrecautionsArrayToText(
  lines: string[] | undefined,
  productName: string
): string {
  if (Array.isArray(lines) && lines.length > 0) {
    const joined = lines.join('\n').trim();
    if (/^Important\b/i.test(joined) || lines.some((l) => l.trim().startsWith('- '))) {
      return joined;
    }
    return joined;
  }
  return buildStructuredSafetyPrecautionsText(productName);
}
