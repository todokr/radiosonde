export interface SpanRecord {
  event: "start" | "end";
  trace: string;
  span: string;
  parent?: string;
  name: string;
  scope: string;
  /** Epoch milliseconds. Only on `end`. */
  start?: number;
  ms?: number;
  error?: boolean;
}

export interface RecordedSpan extends Omit<SpanRecord, "event"> {
  ended: boolean;
}
