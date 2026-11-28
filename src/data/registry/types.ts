import type { ReactNode } from "react";
import type { MetricSnapshot } from "../../lib/metrics";
import type { GvpRef, K8sObject } from "../../lib/api";

export interface Col {
  id: string;
  title: string;
  width?: string;
  grow?: boolean;
  sort?: (o: K8sObject, extra: RenderExtra) => string | number;
  render: (o: K8sObject, extra: RenderExtra) => ReactNode;
}

export interface RenderExtra {
  nodeMetricSnapshot?: MetricSnapshot;
  podMetrics?: Map<string, { cpu: number; mem: number }>;
  nodeMetrics?: Map<string, { cpu: number; mem: number }>;
}

export interface ResDef {
  key: string;
  title: string;
  gvp: GvpRef;
  cols: Col[];
  searchText?: (o: K8sObject) => string;
}
