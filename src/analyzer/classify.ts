import type { Category, FunctionInfo } from "../types.js";

/** Packages whose calls do not leave the process. Everything else counts as an external interaction only with a matching name or layer. */
export const IO_PACKAGES =
  /^(pg|pg-.*|postgres|mysql2?|mongodb|mongoose|redis|ioredis|@redis\/.*|knex|typeorm|drizzle-orm|sequelize|@prisma\/.*|\.prisma|better-sqlite3|sqlite3|axios|got|undici|node-fetch|ky|fetch|stripe|nodemailer|@sendgrid\/.*|@aws-sdk\/.*|aws-sdk|@google-cloud\/.*|@azure\/.*|amqplib|kafkajs|bullmq|bull|@grpc\/.*|openai|@anthropic-ai\/.*|@slack\/.*|node:(fs|http|https|http2|net|tls|dgram|dns|child_process).*)$/;

const words = (f: FunctionInfo): string =>
  `${f.file.replace(/\.[cm]?[jt]sx?$/, "")}/${f.className ?? ""}`.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();

const SSR_ENTRY = /^(loader|action|GET|POST|PUT|PATCH|DELETE|getServerSideProps)$/;

/** Category from structure and naming. A starting point for the LLM, and the whole answer for the `static` provider. */
export function classify(f: FunctionInfo): Category {
  const w = words(f);
  const leaf = f.name.split(".").at(-1)!;
  if (f.routes.length || (f.exported && SSR_ENTRY.test(leaf))) return "entry_point";
  if (f.className && /\b(controller|resolver)\b/.test(w)) return "entry_point";
  if (/\b(handler|consumer|listener)s?(\/|$)/.test(w) && f.exported) return "entry_point";
  if (f.externals.some((p) => IO_PACKAGES.test(p))) return "external_interaction";
  if (/\b(repository|repositories|repo|dao|gateway|client|adapter)\b/.test(w) && (f.async || f.calls.length)) return "external_interaction";
  if (/\b(util|utils|helper|helpers|lib|format|formatter)\b/.test(w)) return "utility";
  if (/\b(service|services|usecase|usecases|use case|use-case|interactor|command|workflow|job|jobs)\b/.test(w) && (f.async || f.calls.length >= 2))
    return "business_operation";
  if (f.async && f.calls.length >= 2) return "business_operation";
  if (f.complexity >= 5 || /\b(domain|policy|policies|rules?|pricing)\b/.test(w)) return "domain_logic";
  return "utility";
}
