import pino from "pino";
import { config } from "./config.js";

export const log = pino({
  level: config.logLevel,
  transport: process.stdout.isTTY ? { target: "pino-pretty", options: { ignore: "pid,hostname" } } : undefined,
});

// Baileys is very chatty; only surface its warnings.
export const baileysLog = log.child({ module: "whatsapp" }, { level: "warn" });

// The WhatsApp encryption library prints whole sessions, private keys included, to the console. Keep them out of the logs.
const signalNoise = /^(Closing session|Opening session|Removing old closed session|Closing open session|Session already|Migrating session|Decrypted message with closed session)/;
for (const level of ["log", "info", "warn"] as const) {
  const write = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    if (typeof args[0] === "string" && signalNoise.test(args[0])) return;
    write(...args);
  };
}
