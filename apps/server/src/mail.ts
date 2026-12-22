// SMTP mailer for the Node host (plan task 11): implements the Mailer
// port (the subset of Cloudflare's send_email binding notify.ts and the
// password-reset path call) over any SMTP relay. Provider-neutral: the
// host, port and credentials come from env, and with no SMTP_HOST the
// mailer is simply absent — notifications then skip exactly as they do
// on a Worker without an EMAIL binding.
//
//   SMTP_HOST, SMTP_PORT (587), SMTP_USER, SMTP_PASS,
//   SMTP_SECURE=1 for implicit TLS (465; default: STARTTLS when offered)

import nodemailer from "nodemailer";
import type { Mailer } from "../../worker/src/platform.ts";

type Address = string | { name: string; email: string };

function fmt(a: Address | Address[] | undefined): string | string[] | undefined {
  if (a === undefined) return undefined;
  if (Array.isArray(a)) return a.map((x) => (typeof x === "string" ? x : `"${x.name.replace(/"/g, "")}" <${x.email}>`));
  return typeof a === "string" ? a : `"${a.name.replace(/"/g, "")}" <${a.email}>`;
}

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
}

export function smtpConfigFromEnv(env: Record<string, string | undefined>): SmtpConfig | null {
  const host = env.SMTP_HOST?.trim();
  if (!host) return null;
  const secure = env.SMTP_SECURE === "1";
  const port = Number(env.SMTP_PORT ?? (secure ? 465 : 587));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`invalid SMTP_PORT: ${env.SMTP_PORT}`);
  return { host, port, secure, user: env.SMTP_USER || undefined, pass: env.SMTP_PASS || undefined };
}

// `transport` is injectable for tests (nodemailer's JSON/stream transports).
export function smtpMailer(cfg: SmtpConfig, transport?: nodemailer.Transporter): Mailer {
  const t =
    transport ??
    nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      requireTLS: !cfg.secure && cfg.port !== 25,
      auth: cfg.user ? { user: cfg.user, pass: cfg.pass ?? "" } : undefined,
    });
  return {
    async send(message) {
      const info: unknown = await t.sendMail({
        from: fmt(message.from) as string,
        to: fmt(message.to),
        cc: fmt(message.cc),
        bcc: fmt(message.bcc),
        replyTo: fmt(message.replyTo) as string | undefined,
        subject: message.subject,
        text: message.text,
        html: message.html,
        headers: message.headers,
      });
      return info;
    },
  };
}
