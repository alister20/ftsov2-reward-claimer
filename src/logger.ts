type Level = "debug" | "info" | "warn" | "error";

const ORDER: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };

function currentLevel(): Level {
  const raw = (process.env.LOG_LEVEL || "info").toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") {
    return raw;
  }
  return "info";
}

function stamp(): string {
  return new Date().toISOString();
}

function emit(level: Level, args: unknown[]): void {
  if (ORDER[level] < ORDER[currentLevel()]) {
    return;
  }
  const prefix = `[${stamp()}] ${level.toUpperCase().padEnd(5)}`;
  const sink = level === "error" ? console.error : console.log;
  sink(prefix, ...args);
}

export const log = {
  debug: (...a: unknown[]) => emit("debug", a),
  info: (...a: unknown[]) => emit("info", a),
  warn: (...a: unknown[]) => emit("warn", a),
  error: (...a: unknown[]) => emit("error", a),
};

export function hyperlink(text: string, url: string): string {
  if (process.env.NO_HYPERLINKS === "1" || !process.stdout.isTTY) {
    return `${text} (${url})`;
  }
  return `]8;;${url}${text}]8;;`;
}
