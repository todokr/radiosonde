export interface SpanRecord {
  event: "start" | "end";
  trace: string;
  span: string;
  parent?: string;
  name: string;
  scope: string;
  /** A call to a database or another service. */
  client?: true;
  /** Handles an incoming request or message. */
  server?: true;
  /** Epoch milliseconds. Only on `end`. */
  start?: number;
  ms?: number;
  error?: boolean;
}

export interface RecordedSpan extends Omit<SpanRecord, "event"> {
  ended: boolean;
}
