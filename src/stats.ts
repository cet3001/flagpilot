// stats.ts - deterministic experiment statistics for FlagPilot.
// Two-proportion analysis over exposure/conversion counters per variant.

export interface VariantCounts {
  name: string;
  exposures: number;
  conversions: number;
}

export interface VariantStats {
  name: string;
  exposures: number;
  conversions: number;
  rate: number;
  liftVsControl: number | null; // relative lift, e.g. 0.18 = +18%
  probBeatsControl: number | null; // Bayesian P(variant > control)
  pValue: number | null; // two-proportion z-test vs control
}

function erf(x: number): number {
  // Abramowitz-Stegun 7.1.26
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-ax * ax);
  return sign * y;
}

export function normalCdf(z: number): number {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

export function twoProportionZ(a: VariantCounts, b: VariantCounts): number | null {
  const n1 = a.exposures, n2 = b.exposures;
  if (n1 < 2 || n2 < 2) return null;
  const p1 = a.conversions / n1, p2 = b.conversions / n2;
  const pooled = (a.conversions + b.conversions) / (n1 + n2);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2));
  if (se === 0) return p1 === p2 ? 1 : 0;
  const z = (p2 - p1) / se;
  // two-sided p-value
  return 2 * (1 - normalCdf(Math.abs(z)));
}

// Bayesian P(B > A) for binomial rates with uniform priors, exact closed form
// via the beta-binomial integral summed over integer outcomes.
export function probBeats(control: VariantCounts, variant: VariantCounts): number | null {
  if (control.exposures < 1 || variant.exposures < 1) return null;
  const aA = control.conversions + 1, bA = control.exposures - control.conversions + 1;
  const aB = variant.conversions + 1, bB = variant.exposures - variant.conversions + 1;
  // Sum_{i=0}^{aB-1} B(aA+i, bA+bB) / ((bB+i) * B(1+i, bB) * B(aA, bA))
  let total = 0;
  for (let i = 0; i < aB; i++) {
    total += Math.exp(
      logBeta(aA + i, bA + bB) - Math.log(bB + i) - logBeta(1 + i, bB) - logBeta(aA, bA)
    );
  }
  return Math.min(1, Math.max(0, total));
}

function logBeta(a: number, b: number): number {
  return logGamma(a) + logGamma(b) - logGamma(a + b);
}

function logGamma(x: number): number {
  // Lanczos approximation
  const g = 7;
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (x < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  }
  x -= 1;
  let a = c[0];
  for (let i = 1; i < g + 2; i++) a += c[i] / (x + i);
  const t = x + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

export function analyze(control: VariantCounts, variants: VariantCounts[]): VariantStats[] {
  const out: VariantStats[] = [];
  const cRate = control.exposures > 0 ? control.conversions / control.exposures : 0;
  out.push({
    name: control.name,
    exposures: control.exposures,
    conversions: control.conversions,
    rate: cRate,
    liftVsControl: null,
    probBeatsControl: null,
    pValue: null,
  });
  for (const v of variants) {
    const vRate = v.exposures > 0 ? v.conversions / v.exposures : 0;
    out.push({
      name: v.name,
      exposures: v.exposures,
      conversions: v.conversions,
      rate: vRate,
      liftVsControl: cRate > 0 ? (vRate - cRate) / cRate : null,
      probBeatsControl: probBeats(control, v),
      pValue: twoProportionZ(control, v),
    });
  }
  return out;
}
