export declare const PERF_BUDGETS: Readonly<{
  initialJsGzipDeltaMaxBytes: number;
  p95RegressionMaxPct: number;
  idleRssRegressionMaxPct: number;
}>;
export declare const REQUIRED_DEVICES: readonly string[];
export declare const REQUIRED_NEGATIVE_MATRIX: readonly string[];
export interface PerfSnapshot {
  initialJsGzipBytes: number;
  p95Ms: number;
  idleRssBytes: number;
}
export interface DeviceResult {
  status: "pass" | "fail" | "pending" | string;
  source?: string;
  os?: string;
  notes?: string;
}
export declare function evaluatePerformanceGate(
  baseline?: Partial<PerfSnapshot>,
  after?: Partial<PerfSnapshot>,
  budgets?: typeof PERF_BUDGETS
): {
  ok: boolean;
  violations: string[];
  metrics: {
    initialJsGzipDeltaBytes: number | null;
    p95RegressionPct: number | null;
    idleRssRegressionPct: number | null;
  };
};
export declare function evaluateDeviceGate(results?: Record<string, DeviceResult>): {
  ok: boolean;
  missing: string[];
  unverified: string[];
  failed: string[];
};
export declare function evaluateNegativeMatrix(matrix?: Record<string, string>): {
  ok: boolean;
  missing: string[];
  failed: string[];
};
export declare function evaluateReleaseGate(report?: {
  baseline?: Partial<PerfSnapshot>;
  after?: Partial<PerfSnapshot>;
  budgets?: typeof PERF_BUDGETS;
  devices?: Record<string, DeviceResult>;
  negativeMatrix?: Record<string, string>;
}): {
  ok: boolean;
  holdRelease: boolean;
  performance: ReturnType<typeof evaluatePerformanceGate>;
  devices: ReturnType<typeof evaluateDeviceGate>;
  negativeMatrix: ReturnType<typeof evaluateNegativeMatrix>;
};
