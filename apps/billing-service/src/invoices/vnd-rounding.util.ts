export const VND_ROUNDING_ADJUSTMENT_UNIT = 'Điều chỉnh làm tròn VNĐ';

export interface VndInvoiceLineInput {
  servicePriceId: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  amount: number;
}

export interface VndFinalizedInvoiceLine {
  servicePriceId: string | null;
  quantity: number;
  unit: string;
  unitPrice: number;
  amount: number;
}

export function roundVndAmount(value: number): number {
  if (!Number.isFinite(value)) {
    return value;
  }
  const sign = value < 0 ? -1 : 1;
  const normalized = sign * Number((Math.abs(value) + 1e-12).toFixed(2));
  return Object.is(normalized, -0) ? 0 : normalized;
}

export function roundVndHalfUp(value: number): number {
  if (!Number.isFinite(value)) {
    return NaN;
  }
  const scaled = Number((value + 1e-9).toFixed(6));
  return Math.floor(scaled + 0.5);
}

export function isVndRoundingAdjustmentLine(line: {
  servicePriceId?: string | null;
  unit?: string | null;
}): boolean {
  return !line.servicePriceId && line.unit === VND_ROUNDING_ADJUSTMENT_UNIT;
}

export function finalizeVndInvoiceLines(items: VndInvoiceLineInput[]): {
  lines: VndFinalizedInvoiceLine[];
  rawSubtotal: number;
  roundingDelta: number;
  total: number;
} {
  const lines: VndFinalizedInvoiceLine[] = items.map((item) => ({
    servicePriceId: item.servicePriceId,
    quantity: roundVndAmount(item.quantity),
    unit: item.unit,
    unitPrice: roundVndAmount(item.unitPrice),
    amount: roundVndAmount(item.amount),
  }));

  const rawSubtotal = roundVndAmount(
    lines.reduce((sum, item) => sum + item.amount, 0),
  );
  const total = roundVndHalfUp(rawSubtotal);
  const roundingDelta = roundVndAmount(total - rawSubtotal);

  if (roundingDelta !== 0) {
    lines.push({
      servicePriceId: null,
      quantity: 1,
      unit: VND_ROUNDING_ADJUSTMENT_UNIT,
      unitPrice: roundingDelta,
      amount: roundingDelta,
    });
  }

  return { lines, rawSubtotal, roundingDelta, total };
}
